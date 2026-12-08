//! Tauri 命令：前端唯一入口。没有 HTTP、没有 SSE —— 全部走 IPC。

use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::agent;
use crate::session;
use crate::state::{AppState, ApprovalDecision};
use crate::types::*;

#[derive(Serialize)]
pub struct Bootstrap {
    settings: Settings,
    sessions: Vec<SessionSummary>,
    workspace: String,
    data_dir: String,
    version: String,
}

#[tauri::command]
pub fn bootstrap(state: State<'_, Arc<AppState>>) -> Bootstrap {
    let settings = state.settings.lock().unwrap().clone();
    Bootstrap {
        sessions: session::list(),
        workspace: settings.workspace.clone().unwrap_or_default(),
        data_dir: state.data_dir().to_string_lossy().to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        settings,
    }
}

#[tauri::command]
pub fn get_settings(state: State<'_, Arc<AppState>>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
pub fn set_settings(state: State<'_, Arc<AppState>>, settings: Settings) -> Result<Settings, String> {
    state.save_settings(settings.clone()).map_err(|e| e.to_string())?;
    Ok(settings)
}

#[tauri::command]
pub fn list_sessions(state: State<'_, Arc<AppState>>) -> Vec<SessionSummary> {
    let mut all: Vec<SessionSummary> = state
        .sessions
        .lock()
        .unwrap()
        .values()
        .map(SessionSummary::from)
        .collect();
    all.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    all
}

#[tauri::command]
pub fn create_session(
    state: State<'_, Arc<AppState>>,
    workspace: Option<String>,
) -> Session {
    let ws = workspace.unwrap_or_else(|| {
        state
            .settings
            .lock()
            .unwrap()
            .workspace
            .clone()
            .unwrap_or_else(|| ".".into())
    });
    state.create_session(ws)
}

#[tauri::command]
pub fn load_session(state: State<'_, Arc<AppState>>, id: String) -> Option<Session> {
    state.session(&id)
}

#[tauri::command]
pub fn delete_session(state: State<'_, Arc<AppState>>, id: String) -> Result<(), String> {
    state.delete_session(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rename_session(
    state: State<'_, Arc<AppState>>,
    id: String,
    title: String,
) -> Result<(), String> {
    state.mutate_session(&id, |s| s.title = title);
    crate::state::persist(&state.inner().clone(), &id);
    Ok(())
}

#[tauri::command]
pub fn set_session_mode(
    state: State<'_, Arc<AppState>>,
    id: String,
    mode: SessionMode,
) -> Result<(), String> {
    state.mutate_session(&id, |s| s.mode = mode);
    crate::state::persist(&state.inner().clone(), &id);
    Ok(())
}

#[tauri::command]
pub fn set_session_approval(
    state: State<'_, Arc<AppState>>,
    id: String,
    approval: ApprovalMode,
) -> Result<(), String> {
    state.mutate_session(&id, |s| s.approval = approval);
    crate::state::persist(&state.inner().clone(), &id);
    Ok(())
}

#[tauri::command]
pub fn set_session_workspace(
    state: State<'_, Arc<AppState>>,
    id: String,
    workspace: String,
) -> Result<(), String> {
    state.mutate_session(&id, |s| s.workspace = workspace);
    crate::state::persist(&state.inner().clone(), &id);
    Ok(())
}

/// 发一条消息，立刻返回；进度通过 `veyra-event` 事件流推给前端。
#[tauri::command]
pub async fn send_message(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    session_id: String,
    text: String,
) -> Result<(), String> {
    let inner = state.inner().clone();
    if text.trim().is_empty() {
        return Err("消息是空的".into());
    }
    tokio::spawn(async move {
        agent::run_turn(app, inner, session_id, text).await;
    });
    Ok(())
}

#[tauri::command]
pub fn abort_turn(state: State<'_, Arc<AppState>>, session_id: String) -> bool {
    state.abort(&session_id)
}

#[tauri::command]
pub fn resolve_approval(
    state: State<'_, Arc<AppState>>,
    call_id: String,
    approved: bool,
    feedback: Option<String>,
    always: Option<bool>,
) -> Result<(), String> {
    state
        .resolve_approval(
            &call_id,
            ApprovalDecision {
                approved,
                feedback,
                always: always.unwrap_or(false),
            },
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn resolve_ask(
    state: State<'_, Arc<AppState>>,
    call_id: String,
    answers: Vec<String>,
) -> Result<(), String> {
    state.resolve_ask(&call_id, answers).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_tools() -> Vec<ToolSchema> {
    crate::tools::schemas()
}

#[tauri::command]
pub fn workspace_tree(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    path: Option<String>,
) -> Result<Vec<DirEntryInfo>, String> {
    let session = state.session(&session_id).ok_or("会话不存在")?;
    let root = std::path::PathBuf::from(&session.workspace);
    let target = match path {
        Some(p) if !p.trim().is_empty() => crate::tools::resolve(&root, &p).map_err(|e| e.to_string())?,
        _ => root.clone(),
    };

    let mut out = Vec::new();
    let entries = std::fs::read_dir(&target).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if matches!(name.as_str(), "node_modules" | ".git" | "target" | "dist" | ".next") {
            continue;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let rel_path = crate::tools::rel(&root, &entry.path());
        out.push(DirEntryInfo {
            name,
            path: rel_path,
            is_dir,
        });
    }
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    Ok(out)
}

#[derive(Serialize)]
pub struct DirEntryInfo {
    name: String,
    path: String,
    is_dir: bool,
}

#[tauri::command]
pub fn read_workspace_file(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    path: String,
) -> Result<String, String> {
    let session = state.session(&session_id).ok_or("会话不存在")?;
    let root = std::path::PathBuf::from(&session.workspace);
    let abs = crate::tools::resolve(&root, &path).map_err(|e| e.to_string())?;
    let meta = std::fs::metadata(&abs).map_err(|e| e.to_string())?;
    if meta.len() > 2 * 1024 * 1024 {
        return Err("文件太大（>2MB），不在这里预览".into());
    }
    std::fs::read_to_string(&abs).map_err(|e| format!("读不了（可能不是 UTF-8）：{e}"))
}
