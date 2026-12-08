//! 原生能力命令：窗口控制、文件选择、打开外部程序。
//!
//! 这些在原版是 Electron 主进程的 ipcMain 处理器，Tauri 里对应成命令。

use tauri::{AppHandle, Manager, WebviewWindow};

#[tauri::command]
pub async fn veyra_window(app: AppHandle, action: String) -> Result<(), String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("主窗口不存在".into());
    };

    match action.as_str() {
        "minimize" => window.minimize().map_err(|e| e.to_string()),
        "toggle-maximize" => {
            let maximized = window.is_maximized().unwrap_or(false);
            if maximized {
                window.unmaximize().map_err(|e| e.to_string())
            } else {
                window.maximize().map_err(|e| e.to_string())
            }
        }
        "close" => window.close().map_err(|e| e.to_string()),
        "start-drag" => window.start_dragging().map_err(|e| e.to_string()),
        // end-drag 由系统接管，无需处理
        "end-drag" => Ok(()),
        other => Err(format!("未知窗口动作：{other}")),
    }
}

#[derive(serde::Serialize)]
pub struct WindowState {
    maximized: bool,
    focused: bool,
    width: u32,
    height: u32,
}

#[tauri::command]
pub fn veyra_window_state(app: AppHandle) -> WindowState {
    let Some(window) = app.get_webview_window("main") else {
        return WindowState {
            maximized: false,
            focused: false,
            width: 0,
            height: 0,
        };
    };

    let size = window.inner_size().unwrap_or_default();
    WindowState {
        maximized: window.is_maximized().unwrap_or(false),
        focused: window.is_focused().unwrap_or(false),
        width: size.width,
        height: size.height,
    }
}

#[tauri::command]
pub async fn veyra_open_external(app: AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

/// 查更新：GitHub Release → 比版本号 → 挑当前平台的安装包。
///
/// `manual` 区分两种场景：用户点「检查更新」时连预发布也算（他主动想看），
/// 启动时的静默检查只认正式版，免得把 beta 推给所有人。
#[tauri::command]
pub async fn veyra_check_update(manual: Option<bool>) -> Result<serde_json::Value, String> {
    let info = crate::updater::check(manual.unwrap_or(false)).await?;
    serde_json::to_value(info).map_err(|e| e.to_string())
}

/// 下载安装包到临时目录，返回本地路径
#[tauri::command]
pub async fn veyra_download_update(url: String, file_name: String) -> Result<String, String> {
    let path = crate::updater::download(&url, &file_name).await?;
    Ok(path.to_string_lossy().to_string())
}

/// 打开已下载的安装包（交给系统执行）
#[tauri::command]
pub async fn veyra_open_installer(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

/// 当前版本号（前端显示用）
#[tauri::command]
pub fn veyra_current_version() -> String {
    crate::updater::current_version()
}

#[tauri::command]
pub async fn veyra_open_path(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

/// 在资源管理器里定位文件
#[tauri::command]
pub async fn veyra_show_in_folder(path: String) -> Result<(), String> {
    let target = std::path::PathBuf::from(&path);
    let arg = if target.is_file() {
        format!("/select,{}", target.display())
    } else {
        target.display().to_string()
    };

    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(arg)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err("当前平台暂未实现".into())
    }
}

/// 用指定程序打开文件（原版「打开方式」）
#[tauri::command]
pub async fn veyra_open_with_app(app: AppHandle, payload: serde_json::Value) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let path = payload
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or("缺少 path")?;
    let app_id = payload.get("app").and_then(|v| v.as_str());
    app.opener()
        .open_path(path, app_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn veyra_workspace_exists(path: String) -> bool {
    std::path::Path::new(&path).is_dir()
}

/// 目录选择器（工作区 / 数据目录 / worktree 根都用它）
#[tauri::command]
pub async fn veyra_pick_workspace(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("选择目录")
        .pick_folder(move |folder| {
            let _ = tx.send(folder);
        });

    let picked = rx.recv().map_err(|e| e.to_string())?;
    Ok(picked.map(|p| p.to_string()))
}

#[tauri::command]
pub async fn veyra_pick_folders(app: AppHandle) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("选择文件夹")
        .pick_folders(move |folders| {
            let _ = tx.send(folders);
        });

    let picked = rx.recv().map_err(|e| e.to_string())?;
    Ok(picked
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string())
        .collect())
}

#[tauri::command]
pub async fn veyra_pick_file(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("选择文件")
        .pick_file(move |file| {
            let _ = tx.send(file);
        });

    let picked = rx.recv().map_err(|e| e.to_string())?;
    Ok(picked.map(|p| p.to_string()))
}

/// 供未来扩展：把窗口句柄交给需要它的命令
#[allow(dead_code)]
fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}