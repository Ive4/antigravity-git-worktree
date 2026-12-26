use std::collections::HashMap;

use rayon::prelude::*;
use serde_json::{json, Value};

use crate::status::{compute_status, ChangeEntryPayload};

fn group_priority(group: &str) -> u8 {
    match group {
        "conflicted" => 0,
        "staged" => 1,
        _ => 2,
    }
}

pub fn handle_repos_overview(params: &Value) -> Result<Value, crate::protocol::EngineError> {
    let repos = params
        .get("repos")
        .and_then(|v| v.as_array())
        .ok_or_else(|| crate::protocol::EngineError::fallback("missing repos"))?;
    let max_preview_files = params
        .get("maxPreviewFiles")
        .and_then(|v| v.as_u64())
        .map(|v| (v as usize).clamp(1, 50))
        .unwrap_or(20);
    let max_status_entries = params
        .get("maxStatusEntries")
        .and_then(|v| v.as_u64())
        .map(|v| v as usize)
        .unwrap_or(500);

    let results: Vec<Value> = repos
        .par_iter()
        .map(|repo| {
            let id = repo.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let name = repo.get("name").and_then(|v| v.as_str()).unwrap_or(id);
            let Some(worktree_path) = repo.get("worktreePath").and_then(|v| v.as_str()) else {
                return json!({ "id": id, "fallback": true });
            };

            match compute_status(worktree_path, max_status_entries) {
                Ok(status) => {
                    let branch_info = status.branch_info;
                    let changes = status.changes;

                    let mut unique_order: Vec<String> = Vec::new();
                    let mut unique_map: HashMap<String, (u8, Value)> = HashMap::new();

                    let mut push_entry = |item: &ChangeEntryPayload, group: &str| {
                        let priority = group_priority(group);
                        let is_untracked = group == "unstaged" && item.untracked.unwrap_or(false);
                        let status_str = if group == "conflicted" {
                            "!".to_string()
                        } else if is_untracked {
                            "U".to_string()
                        } else if item.status.is_empty() {
                            "M".to_string()
                        } else {
                            item.status.clone()
                        };
                        let val = json!({
                            "path": item.path,
                            "origPath": item.orig_path,
                            "status": status_str,
                            "group": group,
                            "untracked": is_untracked,
                            "tracked": !is_untracked,
                        });
                        if let Some((existing_prio, existing_val)) = unique_map.get_mut(&item.path) {
                            if priority < *existing_prio {
                                *existing_prio = priority;
                                *existing_val = val;
                            }
                        } else {
                            unique_order.push(item.path.clone());
                            unique_map.insert(item.path.clone(), (priority, val));
                        }
                    };

                    for item in &changes.conflicted {
                        push_entry(item, "conflicted");
                    }
                    for item in &changes.staged {
                        push_entry(item, "staged");
                    }
                    for item in &changes.unstaged {
                        push_entry(item, "unstaged");
                    }

                    let dirty_count = unique_order.len();
                    let preview_files: Vec<Value> = unique_order
                        .iter()
                        .take(max_preview_files)
                        .filter_map(|p| unique_map.get(p).map(|(_, v)| v.clone()))
                        .collect();
                    let untracked_count = changes
                        .unstaged
                        .iter()
                        .filter(|item| item.untracked.unwrap_or(false))
                        .count();
                    let has_upstream = branch_info.upstream.is_some();
                    let ahead = if has_upstream { branch_info.ahead } else { 0 };
                    let behind = if has_upstream { branch_info.behind } else { 0 };

                    json!({
                        "id": id,
                        "name": name,
                        "worktreePath": worktree_path,
                        "isBare": false,
                        "branch": branch_info.branch.or_else(|| repo.get("branch").and_then(|v| v.as_str()).map(|s| s.to_string())),
                        "isDetached": branch_info.is_detached,
                        "headOid": branch_info.head_oid.or_else(|| repo.get("headOid").and_then(|v| v.as_str()).map(|s| s.to_string())),
                        "upstream": branch_info.upstream,
                        "ahead": ahead,
                        "behind": behind,
                        "conflictedCount": changes.conflicted.len(),
                        "stagedCount": changes.staged.len(),
                        "unstagedCount": changes.unstaged.len(),
                        "untrackedCount": untracked_count,
                        "dirtyCount": dirty_count,
                        "hasConflict": !changes.conflicted.is_empty(),
                        "truncated": changes.truncated,
                        "previewFiles": preview_files,
                        "previewTruncated": dirty_count > max_preview_files || changes.truncated,
                        "error": Value::Null
                    })
                }
                Err(_) => json!({ "id": id, "fallback": true }),
            }
        })
        .collect();

    Ok(json!({ "repos": results }))
}
