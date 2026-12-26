use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Deserialize)]
pub struct Request {
    pub id: u64,
    #[serde(default)]
    pub v: Option<u32>,
    pub op: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub fallback: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Response {
    pub fn ok(id: u64, data: Value) -> Self {
        Self {
            id,
            ok: true,
            fallback: false,
            data: Some(data),
            error: None,
        }
    }

    pub fn fallback(id: u64, reason: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            fallback: true,
            data: None,
            error: Some(reason.into()),
        }
    }
}

#[derive(Debug)]
pub enum EngineError {
    Fallback(String),
}

impl EngineError {
    pub fn fallback(msg: impl Into<String>) -> Self {
        Self::Fallback(msg.into())
    }
}

pub fn count_stash_entries(git_common_dir: &std::path::Path) -> usize {
    let stash_log = git_common_dir.join("logs").join("refs").join("stash");
    match std::fs::read_to_string(stash_log) {
        Ok(content) => content.lines().filter(|line| !line.trim().is_empty()).count(),
        Err(_) => 0,
    }
}

pub fn check_repo_supported(repo: &gix::Repository) -> Result<(), EngineError> {
    if repo.object_hash() != gix::hash::Kind::Sha1 {
        return Err(EngineError::fallback("non-sha1 repository"));
    }
    if let Some(work_dir) = repo.workdir() {
        if work_dir.join(".gitmodules").exists() {
            return Err(EngineError::fallback("submodule repository"));
        }
    }
    let config = repo.config_snapshot();
    if config.boolean("core.sparseCheckout").unwrap_or(false) {
        return Err(EngineError::fallback("sparse-checkout repository"));
    }
    if config.boolean("core.sparseCheckoutCone").unwrap_or(false) {
        return Err(EngineError::fallback("sparse-checkout cone repository"));
    }
    if config.boolean("extensions.worktreeConfig").unwrap_or(false) {
        return Err(EngineError::fallback("worktreeConfig extension repository"));
    }
    Ok(())
}

pub fn normalize_rel_path(raw: &str) -> String {
    raw.replace('\\', "/")
}
