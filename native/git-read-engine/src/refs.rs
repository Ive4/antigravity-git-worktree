use std::collections::{HashMap, HashSet};

use gix::refs::TargetRef;
use serde_json::{json, Value};

use crate::protocol::{check_repo_supported, EngineError};

const COMMON_BASE_BRANCHES: &[&str] = &["main", "master", "develop", "trunk"];

pub fn handle_branches_and_base(params: &Value) -> Result<Value, EngineError> {
    let repo_cwd = params
        .get("repoCwd")
        .and_then(|v| v.as_str())
        .ok_or_else(|| EngineError::fallback("missing repoCwd"))?;

    let remotes: Vec<String> = params
        .get("remotes")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let repo = gix::open(repo_cwd)
        .map_err(|err| EngineError::fallback(format!("gix::open failed: {err}")))?;
    check_repo_supported(&repo)?;

    let refs = repo
        .references()
        .map_err(|err| EngineError::fallback(format!("repo.references failed: {err}")))?;

    let mut local_refs = HashSet::new();
    let mut remote_refs = HashSet::new();
    let mut sym_refs: HashMap<String, String> = HashMap::new();
    let mut oids_by_ref: HashMap<String, String> = HashMap::new();
    let mut local_count = 0usize;
    let mut remote_count = 0usize;

    let collect_prefix = |prefix: &str,
                          is_local: bool,
                          local_refs: &mut HashSet<String>,
                          remote_refs: &mut HashSet<String>,
                          sym_refs: &mut HashMap<String, String>,
                          oids_by_ref: &mut HashMap<String, String>,
                          local_count: &mut usize,
                          remote_count: &mut usize|
     -> Result<(), EngineError> {
        let iter = refs
            .prefixed(prefix)
            .map_err(|err| EngineError::fallback(format!("refs.prefixed failed: {err}")))?;
        for r_res in iter {
            let mut reference = match r_res {
                Ok(r) => r,
                Err(err) => return Err(EngineError::fallback(format!("ref iter failed: {err}"))),
            };
            let full_name = reference.name().as_bstr().to_string();
            if is_local {
                local_refs.insert(full_name.clone());
                *local_count += 1;
            } else {
                remote_refs.insert(full_name.clone());
                if !full_name.ends_with("/HEAD") {
                    *remote_count += 1;
                }
            }
            if let TargetRef::Symbolic(target) = reference.target() {
                sym_refs.insert(full_name.clone(), target.as_bstr().to_string());
            }
            if let Ok(id) = reference.peel_to_id() {
                oids_by_ref.insert(full_name, id.detach().to_hex().to_string());
            }
        }
        Ok(())
    };

    collect_prefix(
        "refs/heads/",
        true,
        &mut local_refs,
        &mut remote_refs,
        &mut sym_refs,
        &mut oids_by_ref,
        &mut local_count,
        &mut remote_count,
    )?;
    collect_prefix(
        "refs/remotes/",
        false,
        &mut local_refs,
        &mut remote_refs,
        &mut sym_refs,
        &mut oids_by_ref,
        &mut local_count,
        &mut remote_count,
    )?;

    let mut ordered_remotes = Vec::with_capacity(remotes.len());
    if remotes.iter().any(|r| r == "origin") {
        ordered_remotes.push("origin".to_string());
    }
    for r in &remotes {
        if r != "origin" {
            ordered_remotes.push(r.clone());
        }
    }

    let resolve_base_ref = |branch_name: &str, preferred_remote: Option<&str>| -> Option<String> {
        if branch_name.is_empty() {
            return None;
        }
        let local_ref = format!("refs/heads/{branch_name}");
        if local_refs.contains(&local_ref) {
            return Some(local_ref);
        }
        if let Some(pref) = preferred_remote {
            let pref_ref = format!("refs/remotes/{pref}/{branch_name}");
            if remote_refs.contains(&pref_ref) {
                return Some(pref_ref);
            }
        }
        for remote in &ordered_remotes {
            let candidate = format!("refs/remotes/{remote}/{branch_name}");
            if remote_refs.contains(&candidate) {
                return Some(candidate);
            }
        }
        None
    };

    let make_json = |base_branch: Option<&str>, base_ref: Option<String>| {
        let base_oid = base_ref
            .as_ref()
            .and_then(|r| oids_by_ref.get(r).cloned());
        json!({
            "branchCounts": {
                "local": local_count,
                "remote": remote_count
            },
            "baseBranch": base_branch,
            "baseRef": base_ref,
            "baseOid": base_oid
        })
    };

    // Steps 1 & 2: origin/HEAD first, then any other remote HEAD symbolic ref
    for remote in &ordered_remotes {
        let head_key = format!("refs/remotes/{remote}/HEAD");
        if let Some(sym_target) = sym_refs.get(&head_key) {
            let prefix = format!("refs/remotes/{remote}/");
            if let Some(branch_name) = sym_target.strip_prefix(&prefix) {
                if let Some(base_ref) = resolve_base_ref(branch_name, Some(remote.as_str())) {
                    return Ok(make_json(Some(branch_name), Some(base_ref)));
                }
            }
        }
    }

    let main_branch: Option<String> = params
        .get("worktrees")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter().find(|wt| {
                wt.get("isMain").and_then(|b| b.as_bool()).unwrap_or(false)
                    && !wt.get("isBare").and_then(|b| b.as_bool()).unwrap_or(false)
            })
        })
        .and_then(|wt| {
            if wt.get("isDetached").and_then(|b| b.as_bool()).unwrap_or(false) {
                return None;
            }
            wt.get("branch")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
        });

    // Step 3: main worktree branch in common defaults
    if let Some(ref mb) = main_branch {
        if COMMON_BASE_BRANCHES.contains(&mb.as_str()) {
            let local_ref = format!("refs/heads/{mb}");
            if local_refs.contains(&local_ref) {
                return Ok(make_json(Some(mb.as_str()), Some(local_ref)));
            }
        }
    }

    // Step 4: local main or master
    if local_refs.contains("refs/heads/main") {
        return Ok(make_json(Some("main"), Some("refs/heads/main".to_string())));
    }
    if local_refs.contains("refs/heads/master") {
        return Ok(make_json(Some("master"), Some("refs/heads/master".to_string())));
    }

    // Step 5: main worktree non-detached branch if present locally
    if let Some(ref mb) = main_branch {
        let local_ref = format!("refs/heads/{mb}");
        if local_refs.contains(&local_ref) {
            return Ok(make_json(Some(mb.as_str()), Some(local_ref)));
        }
    }

    // Step 6: none matched
    Ok(make_json(None, None))
}
