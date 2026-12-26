use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet};

use gix::bstr::ByteSlice;
use gix::ObjectId;
use serde::Serialize;
use serde_json::{json, Value};

use crate::protocol::{check_repo_supported, EngineError};

const MAX_GRAPH_LIMIT: usize = 2000;
const MAX_TOPO_WALK_COMMITS: usize = 50_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RefBadge {
    #[serde(rename = "type")]
    ref_type: &'static str,
    name: String,
    full_ref: String,
}

fn ref_type_priority(ref_type: &str) -> u8 {
    match ref_type {
        "head" => 0,
        "branch" => 1,
        "remote" => 2,
        "tag" => 3,
        _ => 4,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CommitPayload {
    sha: String,
    short_sha: String,
    parents: Vec<String>,
    refs: Vec<RefBadge>,
    author_name: String,
    author_email: String,
    timestamp: i64,
    subject: String,
}

struct CommitNode {
    id: ObjectId,
    parents: Vec<ObjectId>,
    commit_time: i64,
    author_name: String,
    author_email: String,
    author_time: i64,
    subject: String,
}

#[derive(Eq, PartialEq)]
struct HeapItem {
    time: i64,
    seq: usize,
    id: ObjectId,
}

impl Ord for HeapItem {
    fn cmp(&self, other: &Self) -> Ordering {
        self.time
            .cmp(&other.time)
            .then_with(|| other.seq.cmp(&self.seq))
    }
}

impl PartialOrd for HeapItem {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn extract_subject(message_raw: &gix::bstr::BStr) -> String {
    let text = message_raw.to_str_lossy();
    text.lines().next().unwrap_or("").trim_end_matches('\r').to_string()
}

fn build_ref_decorations(
    repo: &gix::Repository,
) -> Result<(HashMap<ObjectId, Vec<RefBadge>>, Vec<ObjectId>), EngineError> {
    let mut map: HashMap<ObjectId, Vec<RefBadge>> = HashMap::new();
    let mut all_tips: Vec<ObjectId> = Vec::new();
    let mut head_branch_full: Option<String> = None;

    if let Ok(head) = repo.head() {
        if !head.is_unborn() {
            let head_ref_full = head.referent_name().map(|n| n.as_bstr().to_string());
            if let Ok(Some(id)) = head.try_into_peeled_id() {
                let oid = id.detach();
                if let Some(full) = head_ref_full {
                    let short = full
                        .strip_prefix("refs/heads/")
                        .unwrap_or(full.as_str())
                        .to_string();
                    head_branch_full = Some(full.clone());
                    map.entry(oid).or_default().push(RefBadge {
                        ref_type: "head",
                        name: short,
                        full_ref: full,
                    });
                } else {
                    map.entry(oid).or_default().push(RefBadge {
                        ref_type: "head",
                        name: "HEAD".to_string(),
                        full_ref: "HEAD".to_string(),
                    });
                }
                all_tips.push(oid);
            }
        }
    }

    let refs = repo
        .references()
        .map_err(|err| EngineError::fallback(format!("references failed: {err}")))?;

    for (prefix, ref_type, strip_prefix) in [
        ("refs/heads/", "branch", "refs/heads/"),
        ("refs/remotes/", "remote", "refs/remotes/"),
        ("refs/tags/", "tag", "refs/tags/"),
    ] {
        let iter = refs
            .prefixed(prefix)
            .map_err(|err| EngineError::fallback(format!("refs.prefixed failed: {err}")))?;
        for r_res in iter {
            let mut reference = match r_res {
                Ok(r) => r,
                Err(err) => return Err(EngineError::fallback(format!("ref iter failed: {err}"))),
            };
            let full = reference.name().as_bstr().to_string();
            if full.ends_with("/HEAD") {
                continue;
            }
            let Ok(peeled_id) = reference.peel_to_id() else {
                continue;
            };
            let oid = peeled_id.detach();
            // Skip duplicate branch badge when HEAD symbolically points to this branch
            if ref_type == "branch" && head_branch_full.as_deref() == Some(full.as_str()) {
                continue;
            }
            let short = full
                .strip_prefix(strip_prefix)
                .unwrap_or(full.as_str())
                .to_string();
            map.entry(oid).or_default().push(RefBadge {
                ref_type,
                name: short,
                full_ref: full,
            });
            all_tips.push(oid);
        }
    }

    for badges in map.values_mut() {
        badges.sort_by(|a, b| {
            ref_type_priority(a.ref_type)
                .cmp(&ref_type_priority(b.ref_type))
                .then_with(|| a.name.cmp(&b.name))
        });
    }

    Ok((map, all_tips))
}

fn collect_subgraph_topo(
    repo: &gix::Repository,
    tips: Vec<ObjectId>,
) -> Result<Vec<CommitNode>, EngineError> {
    let mut unique_tips = Vec::new();
    let mut seen_tips = HashSet::new();
    for tip in tips {
        if seen_tips.insert(tip) {
            unique_tips.push(tip);
        }
    }
    if unique_tips.is_empty() {
        return Ok(Vec::new());
    }

    let walk = repo
        .rev_walk(unique_tips.clone())
        .all()
        .map_err(|err| EngineError::fallback(format!("rev_walk init failed: {err}")))?;

    let mut nodes: HashMap<ObjectId, CommitNode> = HashMap::new();
    let mut order_seen: Vec<ObjectId> = Vec::new();

    for item in walk {
        let info = item.map_err(|err| EngineError::fallback(format!("rev_walk step failed: {err}")))?;
        let id = info.id;
        if nodes.contains_key(&id) {
            continue;
        }
        if nodes.len() >= MAX_TOPO_WALK_COMMITS {
            return Err(EngineError::fallback("commit graph exceeds topo walk cap"));
        }
        let commit = repo
            .find_commit(id)
            .map_err(|err| EngineError::fallback(format!("find_commit failed: {err}")))?;
        let parents: Vec<ObjectId> = commit.parent_ids().map(|p| p.detach()).collect();
        let author = commit
            .author()
            .map_err(|err| EngineError::fallback(format!("commit.author failed: {err}")))?;
        let committer = commit
            .committer()
            .map_err(|err| EngineError::fallback(format!("commit.committer failed: {err}")))?;
        let author_name = author.name.to_str_lossy().to_string();
        let author_email = author.email.to_str_lossy().to_string();
        let author_time = author.time().map(|t| t.seconds).unwrap_or(0);
        let commit_time = committer.time().map(|t| t.seconds).unwrap_or(author_time);
        let subject = extract_subject(commit.message_raw_sloppy());

        order_seen.push(id);
        nodes.insert(
            id,
            CommitNode {
                id,
                parents,
                commit_time,
                author_name,
                author_email,
                author_time,
                subject,
            },
        );
    }

    // Kahn's topological sort prioritizing newest commit_time so every child precedes all parents
    let mut in_degree: HashMap<ObjectId, usize> = HashMap::with_capacity(nodes.len());
    for id in nodes.keys() {
        in_degree.insert(*id, 0);
    }
    for node in nodes.values() {
        for parent in &node.parents {
            if let Some(deg) = in_degree.get_mut(parent) {
                *deg += 1;
            }
        }
    }

    let mut heap = BinaryHeap::new();
    let mut seq = 0usize;
    for id in &order_seen {
        if in_degree.get(id).copied().unwrap_or(0) == 0 {
            let time = nodes.get(id).map(|n| n.commit_time).unwrap_or(0);
            heap.push(HeapItem { time, seq, id: *id });
            seq += 1;
        }
    }

    let mut ordered = Vec::with_capacity(nodes.len());
    while let Some(item) = heap.pop() {
        if let Some(node) = nodes.remove(&item.id) {
            for parent in &node.parents {
                if let Some(deg) = in_degree.get_mut(parent) {
                    *deg = deg.saturating_sub(1);
                    if *deg == 0 {
                        if let Some(parent_node) = nodes.get(parent) {
                            heap.push(HeapItem {
                                time: parent_node.commit_time,
                                seq,
                                id: *parent,
                            });
                            seq += 1;
                        }
                    }
                }
            }
            ordered.push(node);
        }
    }

    Ok(ordered)
}

pub fn handle_commit_graph(params: &Value) -> Result<Value, EngineError> {
    let repo_cwd = params
        .get("repoCwd")
        .and_then(|v| v.as_str())
        .ok_or_else(|| EngineError::fallback("missing repoCwd"))?;
    let scope = params
        .get("scope")
        .and_then(|v| v.as_str())
        .unwrap_or("auto");
    let raw_limit = params
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(150) as usize;
    let limit = raw_limit.max(1).min(MAX_GRAPH_LIMIT);
    let is_unborn = params
        .get("isUnborn")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let upstream = params.get("upstream").and_then(|v| v.as_str());

    if scope == "auto" && is_unborn {
        return Ok(json!({
            "scope": scope,
            "limit": limit,
            "hasMore": false,
            "reachedSoftLimit": false,
            "commits": []
        }));
    }

    let repo = gix::open(repo_cwd)
        .map_err(|err| EngineError::fallback(format!("gix::open failed: {err}")))?;
    check_repo_supported(&repo)?;
    if repo.is_shallow().unwrap_or(true) {
        return Err(EngineError::fallback("shallow repository graph"));
    }

    let (ref_map, all_tips) = build_ref_decorations(&repo)?;

    let tips = if scope == "all" {
        all_tips
    } else {
        let mut auto_tips = Vec::new();
        if let Ok(head) = repo.head() {
            if !head.is_unborn() {
                if let Ok(Some(id)) = head.try_into_peeled_id() {
                    auto_tips.push(id.detach());
                }
            }
        }
        if let Some(up) = upstream {
            let full_remote = if up.starts_with("refs/") {
                up.to_string()
            } else {
                format!("refs/remotes/{up}")
            };
            if let Ok(mut r) = repo.find_reference(full_remote.as_str()) {
                if let Ok(id) = r.peel_to_id() {
                    auto_tips.push(id.detach());
                }
            }
        }
        auto_tips
    };

    if tips.is_empty() {
        return Ok(json!({
            "scope": scope,
            "limit": limit,
            "hasMore": false,
            "reachedSoftLimit": false,
            "commits": []
        }));
    }

    let ordered = collect_subgraph_topo(&repo, tips)?;
    let has_more = ordered.len() > limit;
    let commits: Vec<CommitPayload> = ordered
        .into_iter()
        .take(limit)
        .map(|node| {
            let sha = node.id.to_hex().to_string();
            let short_sha = sha.chars().take(7).collect();
            let parents = node.parents.iter().map(|p| p.to_hex().to_string()).collect();
            let refs = ref_map.get(&node.id).cloned().unwrap_or_default();
            CommitPayload {
                sha,
                short_sha,
                parents,
                refs,
                author_name: node.author_name,
                author_email: node.author_email,
                timestamp: node.author_time,
                subject: node.subject,
            }
        })
        .collect();

    Ok(json!({
        "scope": scope,
        "limit": limit,
        "hasMore": has_more,
        "reachedSoftLimit": limit >= MAX_GRAPH_LIMIT,
        "commits": commits
    }))
}

pub fn handle_last_commits(params: &Value) -> Result<Value, EngineError> {
    let repo_cwd = params
        .get("repoCwd")
        .and_then(|v| v.as_str())
        .ok_or_else(|| EngineError::fallback("missing repoCwd"))?;
    let oids = params
        .get("oids")
        .and_then(|v| v.as_array())
        .ok_or_else(|| EngineError::fallback("missing oids"))?;

    let repo = gix::open(repo_cwd)
        .map_err(|err| EngineError::fallback(format!("gix::open failed: {err}")))?;
    check_repo_supported(&repo)?;

    let mut out = serde_json::Map::new();
    for item in oids {
        let Some(hex) = item.as_str() else {
            continue;
        };
        let Ok(oid) = ObjectId::from_hex(hex.as_bytes()) else {
            continue;
        };
        let Ok(commit) = repo.find_commit(oid) else {
            continue;
        };
        let author_time = commit
            .author()
            .ok()
            .and_then(|a| a.time().ok())
            .map(|t| t.seconds);
        let subject = extract_subject(commit.message_raw_sloppy());
        out.insert(
            hex.to_string(),
            json!({
                "lastCommitSubject": if subject.is_empty() { Value::Null } else { Value::String(subject) },
                "lastCommitTime": author_time
            }),
        );
    }

    Ok(json!({ "commits": out }))
}
