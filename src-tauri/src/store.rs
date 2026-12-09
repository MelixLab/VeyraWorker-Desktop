//! 设置与界面状态：原版由 Electron 主进程直接读写 JSON 文件，这里复刻同一套。
//!
//! 存放位置：`%APPDATA%/VeyraWorker/settings.json`、`ui-state.json`。
//! 结构上不绑定 schema，整体按 `serde_json::Value` 透传，前端字段增减都不影响。
//!
//! 目录名用 VeyraWorker（本项目自己的名字），不再沿用上游的 VeyraWorker。
//! 老用户首次启动时会把旧目录整个搬过来，见 `migrate_legacy_dir`。

use std::fs;
use std::path::PathBuf;

use serde_json::{json, Value};

/// 上游项目（VeyraWorker）用的数据目录名，仅用于一次性迁移。
const LEGACY_DIR_NAME: &str = "VeyraWorker";
/// 本项目自己的数据目录名。
const APP_DIR_NAME: &str = "VeyraWorker";

/// 数据目录：Windows 是 %APPDATA%/VeyraWorker
///
/// 如果新目录还不存在、旧目录存在，就把旧目录整体改名过来 —— 这样升级后
/// 会话历史、设置、凭据都还在，不用用户手动搬。
pub fn data_dir() -> PathBuf {
    let base = dirs::data_dir().unwrap_or_else(|| PathBuf::from("."));
    let dir = base.join(APP_DIR_NAME);
    let legacy = base.join(LEGACY_DIR_NAME);

    if !dir.exists() && legacy.exists() {
        // rename 在同一卷上是原子的；失败（比如被占用）就退回复制后继续用新目录
        if fs::rename(&legacy, &dir).is_err() {
            let _ = copy_dir_recursive(&legacy, &dir);
        }
    }

    let _ = fs::create_dir_all(&dir);
    dir
}

/// 递归复制目录，用于 rename 失败时的兜底迁移。
fn copy_dir_recursive(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let src = entry.path();
        let dst = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&src, &dst)?;
        } else {
            let _ = fs::copy(&src, &dst);
        }
    }
    Ok(())
}

pub fn settings_path() -> PathBuf {
    data_dir().join("settings.json")
}

pub fn ui_state_path() -> PathBuf {
    data_dir().join("ui-state.json")
}

/// 原版 defaultSettings() 的等价物
pub fn default_settings() -> Value {
    json!({
        "schemaVersion": 2,
        "providers": [],
        "theme": "system",
        "palette": "classic",
        "closeAction": "ask",
        "language": "system",
        "speechStyle": "normal",
        "agentName": "",
        "userName": "",
        "progressPillDismiss": "commit",
        "defaultPermissionMode": "auto",
        "interjectMode": "queue",
        "memoryEnabled": true,
        "selfLearning": false,
        "auxProviderId": Value::Null,
        "islandProviderId": Value::Null,
        "providerFallback": false,
        "proxyMode": "direct",
        "proxyUrl": "",
        "onboardingCompleted": false,
        "archivedSessions": [],
        "projectNames": {},
        "pinnedProjects": [],
        "pinnedConversations": [],
        "conversationOrder": {},
        "removedProjects": [],
        "githubAuth": {},
        "mcpCredentials": {},
        "oauthApps": {},
        "oauthAccounts": {},
        "hooks": { "runMode": "auto", "includeWorkspace": false }
    })
}

fn read_json(path: &PathBuf) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// 先写临时文件再 rename，避免半截文件
pub fn write_json_atomic(path: &PathBuf, value: &Value) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let text = serde_json::to_string_pretty(value)?;
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, text.as_bytes())?;
    fs::rename(&tmp, path)?;
    Ok(())
}

/// 读设置；文件不存在或损坏时回落默认值
pub fn load_settings() -> Value {
    match read_settings_value() {
        Some(mut value) => {
            // 缺字段的老文件补上默认值（浅合并，原版也是这个语义）
            if let (Some(obj), Value::Object(defaults)) = (value.as_object_mut(), default_settings()) {
                for (key, default) in defaults {
                    obj.entry(key).or_insert(default);
                }
            }
            // provider 列表里缺字段会让前端模型图标渲染抛错（model.trim()），
            // 这里按原版 Provider 的必填字符串字段补齐。
            normalize_providers(&mut value);
            value
        }
        None => default_settings(),
    }
}

/// 给每个 provider 补齐前端依赖的字符串字段，避免 undefined.trim() 崩溃
fn normalize_providers(settings: &mut Value) {
    let Some(obj) = settings.as_object_mut() else {
        return;
    };
    let Some(Value::Array(providers)) = obj.get_mut("providers") else {
        return;
    };

    let string_fields = ["id", "name", "model", "baseUrl", "protocol", "providerId"];
    let array_fields = ["models"];
    for provider in providers.iter_mut() {
        let Some(p) = provider.as_object_mut() else {
            continue;
        };

        // 云端模型由云端同步维护，这里一个字段都不许补：
        // 之前的空壳补全会把 model 写成 "meow"、name 写成 ""，
        // 下次保存就把完整的 17 个模型冲成一条空壳。
        let is_cloud = p
            .get("id")
            .and_then(|v| v.as_str())
            .map(|id| id.starts_with("lingxi:"))
            .unwrap_or(false);
        if is_cloud {
            continue;
        }

        for field in string_fields {
            if !p.contains_key(field) || !p[field].is_string() {
                p.insert(field.to_string(), Value::String(String::new()));
            }
        }
        for field in array_fields {
            if !p.contains_key(field) || !p[field].is_array() {
                p.insert(field.to_string(), Value::Array(Vec::new()));
            }
        }
    }
}

/// 读原始设置对象；不存在或损坏返回 None
pub fn read_settings_value() -> Option<Value> {
    read_json(&settings_path())
}

/// 凌汐登录凭据：`%APPDATA%/Veyra/auth.json`
///
/// 界面判断「是否已登录」只看它，不再每次起 node 进程问网络。
pub fn read_auth_record() -> Value {
    let base = dirs::data_dir().unwrap_or_else(|| PathBuf::from("."));
    let path = base.join("Veyra").join("auth.json");
    read_json(&path).unwrap_or_else(|| Value::Object(Default::default()))
}

pub fn save_settings(value: &Value) -> anyhow::Result<()> {
    write_json_atomic(&settings_path(), value)
}

pub fn load_ui_state() -> Value {
    read_json(&ui_state_path()).unwrap_or_else(|| json!({}))
}

pub fn save_ui_state(value: &Value) -> anyhow::Result<()> {
    write_json_atomic(&ui_state_path(), value)
}