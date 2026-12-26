use gix::bstr::ByteSlice;
use gix::status::{index_worktree, tree_index, Item, Submodule, UntrackedFiles};
use serde::Serialize;
use serde_json::Value;

use crate::protocol::{check_repo_supported, count_stash_entries, normalize_rel_path, EngineError};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfoPayload {
    pub head_oid: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub is_unborn: bool,
    pub is_detached: bool,
    pub stash_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeEntryPayload {
    pub path: String,
    pub orig_path: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub untracked: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesPayload {
    pub conflicted: Vec<ChangeEntryPayload>,
    pub staged: Vec<ChangeEntryPayload>,
    pub unstaged: Vec<ChangeEntryPayload>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusPayload {
    pub branch_info: BranchInfoPayload,
    pub changes: ChangesPayload,
}

fn count_unique_reachable(
    repo: &gix::Repository,
    tip: gix::ObjectId,
    hide: gix::ObjectId,
) -> Result<usize, EngineError> {
    let walk = repo
        .rev_walk([tip])
        .with_hidden([hide])
        .all()
        .map_err(|err| EngineError::fallback(format!("rev_walk failed: {err}")))?;
    let mut count = 0usize;
    for item in walk {
        match item {
            Ok(_) => count += 1,
            Err(err) => return Err(EngineError::fallback(format!("rev_walk item failed: {err}"))),
        }
    }
    Ok(count)
}

fn conflict_code_from_stages(has_base: bool, has_ours: bool, has_theirs: bool) -> &'static str {
    match (has_base, has_ours, has_theirs) {
        (false, true, true) => "AA",
        (true, false, false) => "DD",
        (true, true, false) => "UD",
        (true, false, true) => "DU",
        (false, true, false) => "AU",
        (false, false, true) => "UA",
        _ => "UU",
    }
}

fn resolve_upstream_info(repo: &gix::Repository, branch_short: Option<&str>) -> Option<(String, Option<gix::ObjectId>)> {
    let short_name = branch_short?;
    let full_branch = format!("refs/heads/{short_name}");
    let head_ref = repo.find_reference(full_branch.as_str()).ok()?;
    let tracking_name = head_ref
        .remote_tracking_ref_name(gix::remote::Direction::Fetch)?
        .ok()?;
    let tracking_full = tracking_name.as_bstr().to_str().ok()?.to_string();
    let upstream_short = tracking_full
        .strip_prefix("refs/remotes/")
        .unwrap_or(tracking_full.as_str())
        .to_string();
    let upstream_oid = repo
        .find_reference(tracking_full.as_str())
        .ok()
        .and_then(|mut r| r.peel_to_id().ok())
        .map(|id| id.detach());
    Some((upstream_short, upstream_oid))
}

fn format_dirwalk_path(raw: &gix::bstr::BStr, is_dir: bool) -> String {
    let mut s = normalize_rel_path(raw.to_str_lossy().as_ref());
    if is_dir && !s.ends_with('/') {
        s.push('/');
    }
    s
}

pub fn compute_status(worktree_path: &str, max_entries: usize) -> Result<StatusPayload, EngineError> {
    let repo = gix::open(worktree_path)
        .map_err(|err| EngineError::fallback(format!("gix::open failed: {err}")))?;
    check_repo_supported(&repo)?;

    if repo.is_bare() {
        return Err(EngineError::fallback("bare repository"));
    }

    let head = repo
        .head()
        .map_err(|err| EngineError::fallback(format!("repo.head failed: {err}")))?;

    let is_detached = head.is_detached();
    let is_unborn = head.is_unborn();
    let branch_short = head
        .referent_name()
        .and_then(|name| name.shorten().to_str().ok().map(|s| s.to_string()));
    let head_oid_obj = if is_unborn {
        None
    } else {
        head.try_into_peeled_id()
            .map_err(|err| EngineError::fallback(format!("head peel failed: {err}")))?
            .map(|id| id.detach())
    };
    let head_oid = head_oid_obj.map(|id| id.to_hex().to_string());

    let (upstream, upstream_oid) = if !is_detached {
        match resolve_upstream_info(&repo, branch_short.as_deref()) {
            Some((name, oid)) => (Some(name), oid),
            None => (None, None),
        }
    } else {
        (None, None)
    };

    let (ahead, behind) = match (head_oid_obj, upstream_oid) {
        (Some(h), Some(u)) if h == u => (0, 0),
        (Some(h), Some(u)) => {
            if repo.is_shallow().unwrap_or(true) {
                return Err(EngineError::fallback("shallow repository ahead/behind"));
            }
            let a = count_unique_reachable(&repo, h, u)?;
            let b = count_unique_reachable(&repo, u, h)?;
            (a, b)
        }
        _ => (0, 0),
    };

    let stash_count = count_stash_entries(repo.common_dir());

    let mut conflicted = Vec::new();
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut entry_count = 0usize;
    let mut truncated = false;

    let status_platform = repo
        .status(gix::progress::Discard)
        .map_err(|err| EngineError::fallback(format!("repo.status init failed: {err}")))?
        .untracked_files(UntrackedFiles::Collapsed)
        .index_worktree_submodules(Submodule::Given {
            ignore: gix::submodule::config::Ignore::All,
            check_dirty: false,
        })
        .tree_index_track_renames(tree_index::TrackRenames::AsConfigured);

    let iter = status_platform
        .into_iter(Vec::<gix::bstr::BString>::new())
        .map_err(|err| EngineError::fallback(format!("repo.status iter failed: {err}")))?;

    for item_res in iter {
        let item = item_res.map_err(|err| EngineError::fallback(format!("status item failed: {err}")))?;

        match item {
            Item::TreeIndex(change) => {
                if entry_count >= max_entries {
                    truncated = true;
                    break;
                }
                match change {
                    gix::diff::index::Change::Addition { location, .. } => {
                        staged.push(ChangeEntryPayload {
                            path: normalize_rel_path(location.to_str_lossy().as_ref()),
                            orig_path: None,
                            status: "A".to_string(),
                            untracked: None,
                        });
                        entry_count += 1;
                    }
                    gix::diff::index::Change::Deletion { location, .. } => {
                        staged.push(ChangeEntryPayload {
                            path: normalize_rel_path(location.to_str_lossy().as_ref()),
                            orig_path: None,
                            status: "D".to_string(),
                            untracked: None,
                        });
                        entry_count += 1;
                    }
                    gix::diff::index::Change::Modification {
                        location,
                        previous_entry_mode,
                        entry_mode,
                        ..
                    } => {
                        let status_code = if previous_entry_mode != entry_mode
                            && (previous_entry_mode == gix::index::entry::Mode::SYMLINK
                                || entry_mode == gix::index::entry::Mode::SYMLINK)
                        {
                            "T"
                        } else {
                            "M"
                        };
                        staged.push(ChangeEntryPayload {
                            path: normalize_rel_path(location.to_str_lossy().as_ref()),
                            orig_path: None,
                            status: status_code.to_string(),
                            untracked: None,
                        });
                        entry_count += 1;
                    }
                    gix::diff::index::Change::Rewrite {
                        source_location,
                        location,
                        copy,
                        ..
                    } => {
                        staged.push(ChangeEntryPayload {
                            path: normalize_rel_path(location.to_str_lossy().as_ref()),
                            orig_path: Some(normalize_rel_path(source_location.to_str_lossy().as_ref())),
                            status: if copy { "C" } else { "R" }.to_string(),
                            untracked: None,
                        });
                        entry_count += 1;
                    }
                }
            }
            Item::IndexWorktree(iw_item) => match iw_item {
                index_worktree::Item::Modification {
                    rela_path,
                    status,
                    ..
                } => {
                    if entry_count >= max_entries {
                        truncated = true;
                        break;
                    }
                    match status {
                        gix::status::plumbing::index_as_worktree::EntryStatus::Conflict {
                            summary: _,
                            entries,
                        } => {
                            let code = conflict_code_from_stages(
                                entries[0].is_some(),
                                entries[1].is_some(),
                                entries[2].is_some(),
                            );
                            conflicted.push(ChangeEntryPayload {
                                path: normalize_rel_path(rela_path.to_str_lossy().as_ref()),
                                orig_path: None,
                                status: code.to_string(),
                                untracked: None,
                            });
                            entry_count += 1;
                        }
                        gix::status::plumbing::index_as_worktree::EntryStatus::Change(change) => {
                            let code = match change {
                                gix::status::plumbing::index_as_worktree::Change::Removed => "D",
                                gix::status::plumbing::index_as_worktree::Change::Type { .. } => "T",
                                _ => "M",
                            };
                            unstaged.push(ChangeEntryPayload {
                                path: normalize_rel_path(rela_path.to_str_lossy().as_ref()),
                                orig_path: None,
                                status: code.to_string(),
                                untracked: Some(false),
                            });
                            entry_count += 1;
                        }
                        gix::status::plumbing::index_as_worktree::EntryStatus::NeedsUpdate(_)
                        | gix::status::plumbing::index_as_worktree::EntryStatus::IntentToAdd => {}
                    }
                }
                index_worktree::Item::DirectoryContents { entry, .. } => {
                    if entry.status == gix::dir::entry::Status::Untracked {
                        if entry_count >= max_entries {
                            truncated = true;
                            break;
                        }
                        let is_dir = matches!(
                            entry.disk_kind,
                            Some(gix::dir::entry::Kind::Directory)
                        );
                        unstaged.push(ChangeEntryPayload {
                            path: format_dirwalk_path(entry.rela_path.as_bstr(), is_dir),
                            orig_path: None,
                            status: "U".to_string(),
                            untracked: Some(true),
                        });
                        entry_count += 1;
                    }
                }
                index_worktree::Item::Rewrite { .. } => {
                    // 工作区未暂存重命名回退至 CLI 以确保与 porcelain=v2 行为一致
                    return Err(EngineError::fallback("index-worktree rewrite item"));
                }
            },
        }
    }

    conflicted.sort_by(|a, b| a.path.cmp(&b.path));
    staged.sort_by(|a, b| a.path.cmp(&b.path));
    unstaged.sort_by(|a, b| a.path.cmp(&b.path));

    Ok(StatusPayload {
        branch_info: BranchInfoPayload {
            head_oid,
            branch: if is_detached { None } else { branch_short },
            upstream,
            ahead,
            behind,
            is_unborn,
            is_detached,
            stash_count,
        },
        changes: ChangesPayload {
            conflicted,
            staged,
            unstaged,
            truncated,
        },
    })
}

pub fn handle_status(params: &Value) -> Result<Value, EngineError> {
    let worktree_path = params
        .get("worktreePath")
        .and_then(|v| v.as_str())
        .ok_or_else(|| EngineError::fallback("missing worktreePath"))?;
    let max_entries = params
        .get("maxEntries")
        .and_then(|v| v.as_u64())
        .map(|v| v as usize)
        .unwrap_or(5000);

    let payload = compute_status(worktree_path, max_entries)?;
    serde_json::to_value(payload).map_err(|err| EngineError::fallback(format!("serialize failed: {err}")))
}
