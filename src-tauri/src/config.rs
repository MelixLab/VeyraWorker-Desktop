//! 数据目录与设置读写。

use std::fs;
use std::path::PathBuf;

use anyhow::anyhow;

use crate::store;
use crate::types::Settings;

/// 数据目录。统一走 `store::data_dir()`，那里负责目录命名与旧目录迁移，
/// 避免这里再硬编码一份 `VeyraWorker` 导致两套路径分叉。
pub fn data_dir() -> PathBuf {
    store::data_dir()
}

pub fn sessions_dir() -> PathBuf {
    // 会话实际位置与 server.ts 的 DEFAULT_SESSIONS_DIR 对齐：<data>/agent/sessions
    let dir = data_dir().join("agent").join("sessions");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn settings_path() -> PathBuf {
    data_dir().join("settings.json")
}

pub fn load_settings() -> anyhow::Result<Settings> {
    let path = settings_path();
    if !path.exists() {
        return Ok(Settings::default());
    }
    let text = fs::read_to_string(&path)?;
    let settings: Settings = serde_json::from_str(&text).map_err(|e| anyhow!("设置文件损坏：{e}"))?;
    Ok(settings)
}

pub fn save_settings(settings: &Settings) -> anyhow::Result<()> {
    let text = serde_json::to_string_pretty(settings)?;
    atomic_write(&settings_path(), text.as_bytes())
}

/// 先写临时文件再 rename，避免半截文件
pub fn atomic_write(path: &std::path::Path, bytes: &[u8]) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path).map_err(|e| anyhow!("写入 {} 失败：{e}", path.display()))?;
    Ok(())
}