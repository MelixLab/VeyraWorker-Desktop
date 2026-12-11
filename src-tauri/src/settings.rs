//! 设置 / 界面状态命令：原版是 Electron 主进程里的 ipcMain.handle，这里对应成 Tauri 命令。

use serde_json::Value;
use std::sync::Arc;
use tauri::State;

use crate::store;

#[tauri::command]
pub fn veyra_get_settings() -> Value {
    store::load_settings()
}

#[tauri::command]
pub fn veyra_save_settings(settings: Value) -> Result<Value, String> {
    // 前端保存时可能只带了一部分 providers（旧版 ui-state 未加载完就写回），
    // 直接用它的数组会覆盖掉磁盘上已有的模型。这里按 id 合并：保留磁盘有、前端没带的。
    let mut next = settings.clone();
    let existing = store::load_settings();

    let existing_providers = existing
        .get("providers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let incoming = next
        .get("providers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    if !existing_providers.is_empty() {
        let incoming_ids: Vec<String> = incoming
            .iter()
            .filter_map(|p| p.get("id").and_then(|v| v.as_str()).map(str::to_string))
            .collect();

        // 前端没带 providers，或数量少于磁盘：把磁盘上缺的那些补回去
        if incoming.len() < existing_providers.len() {
            let mut merged = incoming.clone();
            for provider in &existing_providers {
                let id = provider.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if !incoming_ids.iter().any(|x| x == id) {
                    merged.push(provider.clone());
                }
            }
            if let Some(obj) = next.as_object_mut() {
                obj.insert("providers".into(), Value::Array(merged));
            }
        }
    }

    store::save_settings(&next).map_err(|e| e.to_string())?;
    Ok(next)
}

#[tauri::command]
pub fn veyra_get_ui_state() -> Value {
    store::load_ui_state()
}

/// 原版是 patch 语义：传进来的字段合并进已有状态
#[tauri::command]
pub fn veyra_save_ui_state(patch: Value) -> Result<Value, String> {
    let mut current = store::load_ui_state();
    if let (Some(target), Value::Object(incoming)) = (current.as_object_mut(), &patch) {
        for (key, value) in incoming {
            target.insert(key.clone(), value.clone());
        }
    }
    store::save_ui_state(&current).map_err(|e| e.to_string())?;
    Ok(current)
}

/// 服务商列表写在 settings.providers，成功返回完整设置。
///
/// 原版保存后会重启 server，通过 VEYRA_PROVIDERS 环境变量把列表交给内核。
/// 这里不重启：直接调 server 的 `PUT /config/providers` 热更新，会话不中断。
#[tauri::command]
pub async fn veyra_save_providers(
    payload: Value,
    bridge: State<'_, Arc<crate::bridge::Bridge>>,
) -> Result<Value, String> {
    let mut settings = store::load_settings();

    // 关键：前端偶尔只带一条「空壳」记录（name/baseUrl/model 都被兜底成空串），
    // 直接覆盖会把磁盘上完整的 17 个云端模型全冲掉。这里按 id 合并：
    // 前端没带的补回来，前端带来的空字段用磁盘值兜底。
    if let Some(incoming) = payload.get("providers").and_then(|v| v.as_array()) {
        let existing = settings
            .get("providers")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let mut merged: Vec<Value> = Vec::new();
        for item in incoming {
            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let old = existing
                .iter()
                .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(id));

            let mut next = item.clone();
            if let (Some(obj), Some(prev)) = (next.as_object_mut(), old) {
                // 云端模型是只读托管：以磁盘记录为准，但两条铁律：
                //   1. enabled 是用户唯一能改的，必须以前端传来的为准；
                //   2. 磁盘上的空串字段不许覆盖前端的非空值（否则刚同步到的
                //      model/baseUrl 会被空壳冲掉，整页因此崩掉）。
                if id.starts_with("lingxi:") {
                    let wanted_enabled = obj.get("enabled").cloned();
                    let mut incoming_obj = obj.clone();
                    if let Some(prev_obj) = prev.as_object() {
                        for (key, prev_val) in prev_obj {
                            let prev_empty =
                                prev_val.as_str().map(|s| s.is_empty()).unwrap_or(false);
                            let incoming_has = incoming_obj
                                .get(key)
                                .and_then(|v| v.as_str())
                                .map(|s| !s.is_empty())
                                .unwrap_or(false);
                            if prev_empty && incoming_has {
                                // 磁盘是空壳、前端有真值 → 保留前端的
                                continue;
                            }
                            incoming_obj.insert(key.clone(), prev_val.clone());
                        }
                    }
                    match wanted_enabled {
                        Some(v) => {
                            incoming_obj.insert("enabled".into(), v);
                        }
                        None => {
                            if let Some(enabled) = prev.get("enabled") {
                                incoming_obj.insert("enabled".into(), enabled.clone());
                            }
                        }
                    }
                    merged.push(Value::Object(incoming_obj));
                    continue;
                }

                // 空字符串字段用磁盘上的值兜底
                for field in ["name", "baseUrl", "model", "protocol", "apiKey"] {
                    let empty = obj
                        .get(field)
                        .and_then(|v| v.as_str())
                        .map(|s| s.is_empty())
                        .unwrap_or(true);
                    if empty {
                        if let Some(keep) = prev.get(field) {
                            if keep.as_str().map(|s| !s.is_empty()).unwrap_or(false) {
                                obj.insert(field.into(), keep.clone());
                            }
                        }
                    }
                }
                // 模型被兜底成 "meow" 这类占位值时，也用磁盘的真实模型名
                let placeholder = obj
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(|m| m == "meow")
                    .unwrap_or(false);
                if placeholder {
                    if let Some(real) = prev.get("model") {
                        obj.insert("model".into(), real.clone());
                    }
                }
                // 云端模型的关键字段一律以磁盘为准（用户不可编辑）
                if id.starts_with("lingxi:") {
                    for field in ["contextWindow", "maxTokens", "inputModalities", "displayName"] {
                        if let Some(keep) = prev.get(field) {
                            obj.insert(field.into(), keep.clone());
                        }
                    }
                }
            }
            merged.push(next);
        }

        // 前端没带但磁盘有的（这次请求只改了一部分），补回去
        let incoming_ids: Vec<String> = incoming
            .iter()
            .filter_map(|p| p.get("id").and_then(|v| v.as_str()).map(str::to_string))
            .collect();
        for provider in &existing {
            let id = provider.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if !incoming_ids.iter().any(|x| x == id) {
                merged.push(provider.clone());
            }
        }

        if let Some(obj) = settings.as_object_mut() {
            obj.insert("providers".into(), Value::Array(merged));
        }
    }
    if let Some(id) = payload.get("providerId") {
        if let Some(obj) = settings.as_object_mut() {
            obj.insert("providerId".into(), id.clone());
        }
    }

    /*
     * providerId 必须指向真实存在的模型：指向幽灵 id 时前端解析不到
     * activeProvider，会在渲染阶段直接抛错白屏。这里兜底修正。
     *
     * 但**只有在本次确实提交了 providerId 时才修**。
     * 否则每次改个无关偏好（思考强度、开关）都会跑一遍这段 —— 一旦磁盘上的
     * providerId 因为历史原因失效，就会在这条「不相关的保存」里被悄悄换成
     * 列表第一个（通常就是免费模型）。用户看到的就是「我调个强度，模型自己
     * 跳到免费的去了」。
     */
    if payload.get("providerId").is_some() {
        let providers = settings
            .get("providers")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let current = settings
            .get("providerId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let exists = providers
            .iter()
            .any(|p| p.get("id").and_then(|v| v.as_str()) == Some(current.as_str()));
        if !exists {
            let fallback = providers
                .iter()
                .find(|p| {
                    p.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true)
                })
                .or_else(|| providers.first())
                .and_then(|p| p.get("id"))
                .cloned()
                .unwrap_or(Value::String(String::new()));
            eprintln!("[settings] providerId 指向不存在的模型，已回落到 {fallback}");
            if let Some(obj) = settings.as_object_mut() {
                obj.insert("providerId".into(), fallback);
            }
        }
    }

    // 先热更新后端，失败也要把设置落盘（下次启动仍生效）
    let hot_providers = settings
        .get("providers")
        .cloned()
        .unwrap_or(Value::Array(Vec::new()));
    let hot_body = serde_json::json!({
        "providers": hot_providers,
        "providerId": payload.get("providerId").cloned().unwrap_or(Value::Null),
    });

    let url = format!("{}/config/providers", bridge.server.url());
    match bridge
        .client
        .put(&url)
        .header("authorization", format!("Bearer {}", bridge.server.token()))
        .json(&hot_body)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            eprintln!("[settings] provider 热更新成功");
        }
        other => {
            eprintln!("[settings] provider 热更新失败：{other:?}");
        }
    }

    store::save_settings(&settings).map_err(|e| e.to_string())?;
    Ok(settings)
}

#[tauri::command]
pub fn veyra_save_plugins_state(payload: Value) -> Result<Value, String> {
    let mut settings = store::load_settings();
    if let Some(disabled) = payload.get("disabled") {
        if let Some(obj) = settings.as_object_mut() {
            obj.insert("plugins".into(), serde_json::json!({ "disabled": disabled }));
        }
    }
    store::save_settings(&settings).map_err(|e| e.to_string())?;
    Ok(settings)
}

#[tauri::command]
pub fn veyra_save_hooks_settings(payload: Value) -> Result<Value, String> {
    let mut settings = store::load_settings();
    if let Some(obj) = settings.as_object_mut() {
        obj.insert("hooks".into(), payload);
    }
    store::save_settings(&settings).map_err(|e| e.to_string())?;
    Ok(settings)
}

/// `providers` 的**按 id 浅合并**（偏好保存专用）。
///
/// 这是「切模型 / 改思考强度之后模型列表变成一条空壳」的根因：
/// 前端 `saveProviderPrefs` 只传要改的那几个字段
/// （`[{ id, enabled }]`、`[{ id, reasoningEffort }]`），如果这里整块覆盖，
/// 磁盘上的 `model` / `baseUrl` / `apiKey` 全被抹掉，回执再写回 React state，
/// 于是 `activeProvider.model` 变 undefined，模型图标那行
/// `model.trim()` 直接抛错白屏。
///
/// 规则：
///  - 同 id：逐字段合并，**入参里的值优先**（含 `null`，因为清空思考强度就是传 null）；
///    入参没带的字段一律保留磁盘值；
///  - 新 id：整条追加（用户新建的模型走这条路）；
///  - 磁盘有、入参没带的：原样保留（这次请求只改了一部分）。
fn merge_provider_prefs(existing: &[Value], incoming: &[Value]) -> Vec<Value> {
    let mut merged: Vec<Value> = existing.to_vec();

    for item in incoming {
        let Some(incoming_obj) = item.as_object() else {
            continue;
        };
        let id = incoming_obj
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if id.is_empty() {
            continue;
        }

        match merged
            .iter_mut()
            .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(id.as_str()))
            .and_then(|p| p.as_object_mut())
        {
            Some(target) => {
                for (key, value) in incoming_obj {
                    target.insert(key.clone(), value.clone());
                }
            }
            None => merged.push(item.clone()),
        }
    }

    merged
}

#[tauri::command]
pub fn veyra_save_preferences(payload: Value) -> Result<Value, String> {
    let mut settings = store::load_settings();
    if let (Some(obj), Value::Object(incoming)) = (settings.as_object_mut(), &payload) {
        for (key, value) in incoming {
            // providers 是数组，必须按 id 合并，绝不能整块覆盖（见 merge_provider_prefs）
            if key == "providers" {
                if let Some(items) = value.as_array() {
                    let existing = obj
                        .get("providers")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    obj.insert(
                        "providers".into(),
                        Value::Array(merge_provider_prefs(&existing, items)),
                    );
                }
                continue;
            }
            obj.insert(key.clone(), value.clone());
        }
    }
    store::save_settings(&settings).map_err(|e| e.to_string())?;
    Ok(settings)
}

/// 数据目录位置（设置页展示用）
#[tauri::command]
pub fn veyra_data_dir() -> String {
    store::data_dir().to_string_lossy().to_string()
}

// ------------------------------------------------------------ 存储占用统计
//
// 对应原版 Electron 的 meow:storage-usage。前端 StorageSection 读的是
// { path, total, categories: { chats, subagents, archived, worktrees, other } }，
// 少一个字段就会在渲染时读 undefined 崩掉整页，所以这里必须完整返回。

/// 递归累加目录体积；跳过不存在的路径，任何 IO 错误当 0 处理。
fn dir_size(root: &std::path::Path) -> u64 {
    let mut total: u64 = 0;
    let entries = match std::fs::read_dir(root) {
        Ok(e) => e,
        Err(_) => return 0,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.is_dir() {
            total = total.saturating_add(dir_size(&path));
        } else if meta.is_file() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

/// 目录体积但排除若干子树：其他类别的统计要扣掉会话和工作树。
fn dir_size_excluding(root: &std::path::Path, skip: &[std::path::PathBuf]) -> u64 {
    let mut total: u64 = 0;
    let entries = match std::fs::read_dir(root) {
        Ok(e) => e,
        Err(_) => return 0,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if skip.iter().any(|s| *s == path) {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.is_dir() {
            total = total.saturating_add(dir_size(&path));
        } else if meta.is_file() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

/// 设置 → 存储：按类别统计本机占用（字节）。
#[tauri::command]
pub fn veyra_storage_usage(_force: Option<bool>) -> serde_json::Value {
    let data_dir = store::data_dir();
    // 会话实际落在 <data_dir>/agent/sessions（和 server.ts 的 DEFAULT_SESSIONS_DIR 一致），
    // 不是 <data_dir>/sessions —— 早先按后者统计，永远读到空目录，整页都算成「其他」。
    let agent_root = data_dir.join("agent");
    let session_root = agent_root.join("sessions");
    let worktree_root = data_dir.join("worktrees");

    // 归档只是设置里的路径列表，文件仍留在 sessions 下，按列表归到「已归档」
    let settings = store::load_settings();
    let archived: std::collections::HashSet<String> = settings
        .get("archivedSessions")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();

    let mut chats: u64 = 0;
    let mut subagents: u64 = 0;
    let mut archived_bytes: u64 = 0;

    if let Ok(entries) = std::fs::read_dir(&session_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.is_dir() {
                let size = dir_size(&path);
                if name == "subagents" {
                    subagents = subagents.saturating_add(size);
                } else {
                    chats = chats.saturating_add(size);
                }
                continue;
            }
            let size = meta.len();
            let key = path.to_string_lossy().to_string();
            if archived.contains(&key) {
                archived_bytes = archived_bytes.saturating_add(size);
            } else {
                chats = chats.saturating_add(size);
            }
        }
    }

    let worktrees = dir_size(&worktree_root);
    let other = dir_size_excluding(&data_dir, &[session_root.clone(), worktree_root.clone()]);
    let total = chats
        .saturating_add(subagents)
        .saturating_add(archived_bytes)
        .saturating_add(worktrees)
        .saturating_add(other);

    serde_json::json!({
        "path": data_dir.to_string_lossy().to_string(),
        "total": total,
        "categories": {
            "chats": chats,
            "subagents": subagents,
            "archived": archived_bytes,
            "worktrees": worktrees,
            "other": other,
        }
    })
}

// ---------------------------------------------------------------- 终端占位
//
// node-pty 跑在 Node 后端里，Tauri 侧暂时只提供空实现，保证前端调用不断。

#[tauri::command]
pub fn veyra_term_list() -> Vec<serde_json::Value> {
    Vec::new()
}

#[tauri::command]
pub fn veyra_term_create(_payload: serde_json::Value) -> serde_json::Value {
    serde_json::json!({ "id": "" })
}

#[tauri::command]
pub fn veyra_term_attach(_term_id: String) -> serde_json::Value {
    serde_json::json!({ "ok": false })
}

#[tauri::command]
pub fn veyra_term_write(_payload: serde_json::Value) -> serde_json::Value {
    serde_json::json!({ "ok": false })
}

#[tauri::command]
pub fn veyra_term_resize(_payload: serde_json::Value) -> serde_json::Value {
    serde_json::json!({ "ok": false })
}

#[tauri::command]
pub fn veyra_term_kill(_term_id: String) -> serde_json::Value {
    serde_json::json!({ "ok": false })
}

#[tauri::command]
pub fn veyra_open_hooks_file(layer: String) -> serde_json::Value {
    serde_json::json!({
        "ok": false,
        "error": format!("Tauri 版暂未接入 hooks 文件定位（{layer}）")
    })
}
#[cfg(test)]
mod tests {
    use super::merge_provider_prefs;
    use serde_json::json;

    /// 回归：`saveProviderPrefs({providers:[{id,enabled}]})` 只带两个字段，
    /// 合并后 model/baseUrl/apiKey 必须还在，否则模型图标渲染会 model.trim() 崩。
    #[test]
    fn prefs_merge_keeps_untouched_fields() {
        let existing = vec![json!({
            "id": "lingxi:hy4flash-free",
            "name": "凌汐云端",
            "model": "hy4flash-free",
            "baseUrl": "http://node/v1",
            "apiKey": "tok",
            "enabled": true,
        })];
        let incoming = vec![json!({ "id": "lingxi:hy4flash-free", "enabled": false })];

        let merged = merge_provider_prefs(&existing, &incoming);
        assert_eq!(merged.len(), 1, "不能因为只传一条就丢掉其它字段");
        let p = &merged[0];
        assert_eq!(p["enabled"], json!(false), "入参优先");
        assert_eq!(p["model"], json!("hy4flash-free"), "model 必须保留");
        assert_eq!(p["baseUrl"], json!("http://node/v1"), "baseUrl 必须保留");
        assert_eq!(p["apiKey"], json!("tok"), "apiKey 必须保留");
        assert_eq!(p["name"], json!("凌汐云端"));
    }

    /// 思考强度允许显式传 null 清空，不能被当成「没带这个字段」。
    #[test]
    fn prefs_merge_allows_explicit_null() {
        let existing = vec![json!({ "id": "a", "model": "m", "reasoningEffort": "high" })];
        let incoming = vec![json!({ "id": "a", "reasoningEffort": null })];
        let merged = merge_provider_prefs(&existing, &incoming);
        assert!(merged[0]["reasoningEffort"].is_null(), "null 要能覆盖掉旧值");
        assert_eq!(merged[0]["model"], json!("m"), "其它字段不受影响");
    }

    /// 磁盘有、入参没带的模型必须原样保留（只改一个模型不能删掉其它 11 个）。
    #[test]
    fn prefs_merge_keeps_absent_providers() {
        let existing = vec![
            json!({ "id": "a", "model": "ma" }),
            json!({ "id": "b", "model": "mb" }),
            json!({ "id": "c", "model": "mc" }),
        ];
        let incoming = vec![json!({ "id": "b", "enabled": true })];
        let merged = merge_provider_prefs(&existing, &incoming);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0]["id"], json!("a"));
        assert_eq!(merged[1]["enabled"], json!(true));
        assert_eq!(merged[1]["model"], json!("mb"));
        assert_eq!(merged[2]["id"], json!("c"));
    }

    /// 新模型（磁盘上没有）整条追加；没有 id 的脏数据直接忽略，不污染列表。
    #[test]
    fn prefs_merge_appends_new_and_skips_junk() {
        let existing = vec![json!({ "id": "a", "model": "ma" })];
        let incoming = vec![
            json!({ "id": "new", "model": "mn" }),
            json!({ "enabled": true }),
            json!("不是对象"),
        ];
        let merged = merge_provider_prefs(&existing, &incoming);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[1]["id"], json!("new"));
        assert_eq!(merged[1]["model"], json!("mn"));
    }
}
