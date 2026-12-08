//! 会话读写：一个会话一个 JSON 文件，落盘用原子写。

use std::fs;
use std::path::PathBuf;

use crate::config;
use crate::types::{Session, SessionSummary};

pub fn session_path(id: &str) -> PathBuf {
    config::sessions_dir().join(format!("{id}.json"))
}

pub fn save(session: &Session) -> anyhow::Result<()> {
    let text = serde_json::to_string(session)?;
    config::atomic_write(&session_path(&session.id), text.as_bytes())
}

pub fn load(id: &str) -> anyhow::Result<Session> {
    let text = fs::read_to_string(session_path(id))?;
    Ok(serde_json::from_str(&text)?)
}

pub fn delete(id: &str) -> anyhow::Result<()> {
    let p = session_path(id);
    if p.exists() {
        fs::remove_file(p)?;
    }
    Ok(())
}

/// 列出全部会话，按更新时间倒序。
pub fn list() -> Vec<SessionSummary> {
    let dir = config::sessions_dir();
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        if let Ok(session) = serde_json::from_str::<Session>(&text) {
            out.push(SessionSummary::from(&session));
        }
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    out
}
