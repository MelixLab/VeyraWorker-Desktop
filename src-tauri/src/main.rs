//! VeyraWorker —— Tauri 2 外壳。
//!
//! 结构对齐原版 Electron 版：
//!   React 渲染层（desktop/src，原样保留）
//!        │  window.veyra.request / 事件流
//!        ▼
//!   Tauri 外壳（本文件 + bridge.rs + sidecar.rs）
//!        │  HTTP + SSE
//!        ▼
//!   Node agent server（src/server，原样保留）
//!
//! 目标是把原项目完整搬到 Tauri 上跑通，再逐个模块剥离。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod cloud;
mod media;
mod native;
mod settings;
mod sidecar;
mod store;
mod text_cut;
mod updater;

use std::sync::Arc;

use bridge::Bridge;

fn main() {
    // 先把 Node 后端拉起来；起不来也要开窗，让前端显示错误而不是黑屏
    let mut sidecar_failure: Option<String> = None;
    let bridge = match sidecar::start() {
        Ok(server) => {
            eprintln!("agent server 就绪：{}", server.url());
            Some(Arc::new(Bridge {
                server,
                client: reqwest::Client::builder()
                    .user_agent(&format!("VeyraWorker-Tauri/{}", env!("CARGO_PKG_VERSION")))
                    .timeout(std::time::Duration::from_secs(600))
                    .build()
                    .unwrap_or_default(),
            }))
        }
        Err(err) => {
            eprintln!("agent server 启动失败：{err}");
            sidecar_failure = Some(err.to_string());
            None
        }
    };

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        /*
         * 壁纸 / 字体走自定义协议：veyra-media://wallpaper/<文件名>
         *
         * 以前前端拼的是 veyra-media://，但这个协议从来没注册过 ——
         * 所以导入壁纸即使文件复制成功，界面上也是一片空白（URL 无法解析）。
         * 这里注册两条路径，工作目录固定在数据目录内，避免任何路径穿越。
         */
        .register_uri_scheme_protocol("veyra-media", |_app, request| {
            media::serve_media(request.uri().path())
        })
        // 关闭窗口：quit = 直接退出；tray = 收进托盘；ask = 交给前端弹确认框
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                use tauri::Emitter;
                let action = store::load_settings()
                    .get("closeAction")
                    .and_then(|value| value.as_str())
                    .unwrap_or("ask")
                    .to_string();
                match action.as_str() {
                    "quit" => {}
                    "tray" => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    _ => {
                        api.prevent_close();
                        let _ = window.emit("veyra-close-request", ());
                    }
                }
            }
        });

    // 把失败原因也交给前端：否则界面只会看到 Tauri 的 state not managed
    if let Some(reason) = sidecar_failure {
        builder = builder.manage(bridge::SidecarError(reason));
    }

    if let Some(bridge) = bridge {
        builder = builder.manage(bridge);
    }

    builder
        .invoke_handler(tauri::generate_handler![
            bridge::veyra_request,
            bridge::veyra_bridge_info,
            bridge::veyra_asset_url,
            bridge::veyra_restart_server,
            native::veyra_window,
            native::veyra_window_state,
            native::veyra_open_external,
            native::veyra_check_update,
            media::veyra_pick_files,
            media::veyra_import_wallpapers,
            media::veyra_remove_wallpaper,
            media::veyra_save_wallpaper_thumbnail,
            media::veyra_import_font,
            media::veyra_list_fonts,
            native::veyra_download_update,
            native::veyra_open_installer,
            native::veyra_current_version,
            native::veyra_open_path,
            native::veyra_open_in_browser,
            native::veyra_notify,
            native::veyra_close_respond,
            native::veyra_show_in_folder,
            native::veyra_open_with_app,
            native::veyra_workspace_exists,
            native::veyra_pick_workspace,
            native::veyra_pick_folders,
            native::veyra_pick_file,
            settings::veyra_get_settings,
            settings::veyra_save_settings,
            settings::veyra_get_ui_state,
            settings::veyra_save_ui_state,
            settings::veyra_save_providers,
            settings::veyra_save_plugins_state,
            settings::veyra_save_hooks_settings,
            settings::veyra_save_preferences,
            settings::veyra_data_dir,
            settings::veyra_storage_usage,
            settings::veyra_term_list,
            settings::veyra_term_create,
            settings::veyra_term_attach,
            settings::veyra_term_write,
            settings::veyra_term_resize,
            settings::veyra_term_kill,
            settings::veyra_open_hooks_file,
            cloud::veyra_cloud_status,
            cloud::veyra_cloud_login,
            cloud::veyra_cloud_logout,
            cloud::veyra_cloud_models,
            cloud::veyra_sync_cloud_providers,
            cloud::veyra_account,
            cloud::veyra_signin_status,
            cloud::veyra_signin,
            cloud::veyra_routes,
            cloud::veyra_routes_refresh,
            cloud::veyra_routes_pin,
            cloud::veyra_routes_wait,
            cloud::veyra_routes_add,
            cloud::veyra_routes_remove,
        ])
        .setup(|app| {
            let _ = setup_tray(app);
            native::register_toast_identity();
            // 窗口起来之后开始把 SSE 事件转发到前端
            use tauri::Manager;
            if let Some(bridge) = app.try_state::<Arc<Bridge>>() {
                let server = bridge.server.clone();
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    forward_events(server, handle);
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Tauri 启动失败");
}

/// 托盘：左键单击唤回主窗口；右键菜单提供显示 / 新建对话 / 退出。
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    use tauri::Emitter;

    let show = MenuItem::with_id(app, "tray-show", "显示主窗口", true, None::<&str>)?;
    let new_chat = MenuItem::with_id(app, "tray-new-chat", "新建对话", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", "退出 VeyraWorker", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&show, &new_chat, &PredefinedMenuItem::separator(app)?, &quit],
    )?;

    let mut builder = TrayIconBuilder::new()
        .tooltip("VeyraWorker")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray-show" => native::show_main_window(app),
            "tray-new-chat" => {
                native::show_main_window(app);
                let _ = app.emit("veyra-tray-new-session", ());
            }
            "tray-quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // 左键单击：唤回窗口（双击系统会再触发一次，重复 show 无害）
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                native::show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// 订阅后端 `/event` 的 SSE，逐条转发成 Tauri 事件。
///
/// 断线自动重连（1 秒退避），并用 `Last-Event-ID` 续传，行为对齐原版主进程。
fn forward_events(server: Arc<sidecar::ServerHandle>, app: tauri::AppHandle) {
    use tauri::Emitter;

    let client = reqwest::Client::new();
    let mut last_event_id: Option<String> = None;

    loop {
        let url = format!("{}/event", server.url());
        let mut req = client
            .get(&url)
            .header("authorization", format!("Bearer {}", server.token()))
            .header("accept", "text/event-stream");
        if let Some(id) = &last_event_id {
            req = req.header("last-event-id", id);
        }

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build();

        let Ok(rt) = rt else {
            std::thread::sleep(std::time::Duration::from_secs(1));
            continue;
        };

        rt.block_on(async {
            match req.send().await {
                Ok(resp) if resp.status().is_success() => {
                    use futures_util::StreamExt;
                    let mut stream = resp.bytes_stream();
                    let mut buf = String::new();

                    while let Some(chunk) = stream.next().await {
                        let Ok(chunk) = chunk else { break };
                        buf.push_str(&String::from_utf8_lossy(&chunk));

                        while let Some(idx) = buf.find("\n\n") {
                            let raw = buf[..idx].to_string();
                            buf = buf[idx + 2..].to_string();

                            let mut data = Vec::new();
                            let mut id = None;
                            for line in raw.lines() {
                                if let Some(rest) = line.strip_prefix("data:") {
                                    data.push(rest.trim_start());
                                } else if let Some(rest) = line.strip_prefix("id:") {
                                    id = Some(rest.trim().to_string());
                                }
                            }
                            if let Some(id) = id {
                                last_event_id = Some(id);
                            }
                            if data.is_empty() {
                                continue;
                            }
                            let joined = data.join("\n");
                            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&joined) {
                                let _ = app.emit("veyra-event", value);
                            }
                        }
                    }
                }
                _ => {}
            }
        });

        /*
         * 断线后先确认后端还活着：node 进程可能已经崩了（读管道线程
         * panic 导致子进程阻塞、被系统回收等）。在这里自愈，比等用户
         * 发现「所有工具都超时」再手动重启要早得多。
         */
        if !server.is_alive() {
            eprintln!("[event] 后端进程已退出，尝试自动重启");
            server.ensure_alive();
        }

        std::thread::sleep(std::time::Duration::from_secs(1));
    }
}