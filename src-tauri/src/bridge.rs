//! `window.veyra` 桥：把前端的 IPC 调用转成本地 HTTP 请求。
//!
//! 原版里 `api()` 只做一件事：`window.veyra.request(path, init)` → 主进程注入
//! Bearer token 后转发给 agent server，返回 `{ok, status, body}`。
//! 这里保持完全相同的契约，所以前端 `desktop/src` 一行都不用改。

use std::sync::Arc;

use tauri::{AppHandle, Manager, State};

use crate::sidecar::ServerHandle;

pub struct Bridge {
    pub server: Arc<ServerHandle>,
    pub client: reqwest::Client,
}

/// 后端启动失败时留下的原因：前端据此给出可读提示，而不是 Tauri 的
/// 「state not managed for field bridge」这种内部错误。
pub struct SidecarError(pub String);

/// 读后端启动失败原因（没失败过就是空串）
pub fn sidecar_error(app: &AppHandle) -> String {
    app.try_state::<SidecarError>()
        .map(|s| s.0.clone())
        .unwrap_or_default()
}

#[derive(serde::Serialize)]
pub struct ApiResult {
    ok: bool,
    status: u16,
    body: serde_json::Value,
}

/// 前端传过来的 fetch 风格 init
#[derive(serde::Deserialize, Default)]
pub struct RequestInit {
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    headers: Option<serde_json::Value>,
    #[serde(default)]
    body: Option<String>,
}

fn headers_to_map(value: &serde_json::Value) -> Vec<(String, String)> {
    match value {
        serde_json::Value::Object(map) => map
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
            .collect(),
        serde_json::Value::Array(items) => items
            .iter()
            .filter_map(|pair| {
                let arr = pair.as_array()?;
                Some((
                    arr.first()?.as_str()?.to_string(),
                    arr.get(1)?.as_str()?.to_string(),
                ))
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// 发一次请求；连不上就拉起后端并重试一次。
///
/// 为什么需要它：node 后端不是不会死。历史上最隐蔽的一条是读 stderr 的
/// 线程因为按字节切 UTF-8 字符串 panic，管道没人读之后 node 在写日志时
/// 永久阻塞，整个后端再也应答不了 —— 用户只能手动重启。
/// 那种崩法在「下次请求失败」时才暴露，所以这里顺手自愈，别让用户自己发现。
async fn send_with_heal(
    bridge: Arc<Bridge>,
    path: &str,
    method: &str,
    headers: &[(String, String)],
    raw_body: Option<Vec<u8>>,
) -> Result<reqwest::Response, String> {
    let first = send_once(&bridge, path, method, headers, raw_body.clone()).await;
    match first {
        Ok(resp) => Ok(resp),
        Err(err) => {
            /*
             * 请求报错（连接被拒 / 超时）不一定代表进程死了：
             * 最常见的是「进程活着但事件循环卡死」—— 连接能建立、请求发得出去，
             * 但永远收不到响应，reqwest 一直等到超时才报错。
             *
             * 光靠 ensure_alive 没用：它只看进程在不在，进程还在就直接返回 true，
             * 于是不会重启，用户就卡在那儿。这里补一道健康探测：
             * 探不通就把卡死的实例杀掉重起。
             */
            eprintln!("[bridge] 请求失败，检查后端是否还能响应：{err}");
            let healthy = bridge.server.is_responsive();
            if !healthy {
                eprintln!("[bridge] 后端无响应（可能已卡死），尝试重启");
            }
            if !bridge.server.ensure_alive() {
                return Err(format!("请求后端失败，且自动重启未成功：{err}"));
            }
            if !healthy {
                /*
                 * 进程活着但探不通：ensure_alive 会认为「还活着」直接返回 true，
                 * 什么都没做。这种情况必须强制重启，否则后面每个请求都会再卡一遍。
                 */
                bridge.server.force_restart();
            }
            send_once(&bridge, path, method, headers, raw_body)
                .await
                .map_err(|e| format!("请求后端失败（已重启后端）：{e}"))
        }
    }
}

async fn send_once(
    bridge: &Bridge,
    path: &str,
    method: &str,
    headers: &[(String, String)],
    raw_body: Option<Vec<u8>>,
) -> Result<reqwest::Response, String> {
    // url 与 token 每次都重新读：后端自愈换过地址也能指向新实例
    // Never attach the desktop management bearer to a renderer-selected origin.
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') {
        return Err("Expected a local sidecar route".to_string());
    }
    let url = format!("{}{}", bridge.server.url(), path);

    let mut req = match method {
        "POST" => bridge.client.post(&url),
        "PUT" => bridge.client.put(&url),
        "PATCH" => bridge.client.patch(&url),
        "DELETE" => bridge.client.delete(&url),
        "HEAD" => bridge.client.head(&url),
        _ => bridge.client.get(&url),
    };

    // 鉴权由主进程注入，前端永远看不到 token
    req = req.header("authorization", format!("Bearer {}", bridge.server.token()));

    for (key, value) in headers.iter() {
        // 不让前端覆盖鉴权头
        if key.eq_ignore_ascii_case("authorization") || key.eq_ignore_ascii_case("host") {
            continue;
        }
        req = req.header(key, value);
    }

    if let Some(body) = raw_body {
        req = req.body(body);
    }

    req.send().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn veyra_request(
    app: AppHandle,
    path: String,
    init: Option<RequestInit>,
) -> Result<ApiResult, String> {
    let bridge = match app.try_state::<Arc<Bridge>>() {
        Some(b) => b,
        None => {
            let reason = sidecar_error(&app);
            return Err(if reason.is_empty() {
                "后端还没就绪（agent server 未启动）。请稍后重试；若一直如此，说明安装目录缺少 node.exe 或 dist/。"
                    .to_string()
            } else {
                format!("后端启动失败：{reason}")
            });
        }
    };
    /* 拿一份 Arc 便于闭包里跨 await 持有；State 本身借用生命周期不满足 */
    let bridge: Arc<Bridge> = Arc::clone(&bridge);
    let init = init.unwrap_or_default();

    let method = init
        .method
        .unwrap_or_else(|| "GET".to_string())
        .to_uppercase();

    /* 请求体先留下原始字节：连接失败要重试，String 会被 reqwest 吃掉 */
    let raw_body: Option<Vec<u8>> = init
        .body
        .as_ref()
        .filter(|b| !b.is_empty())
        .map(|b| b.as_bytes().to_vec());

    let header_pairs: Vec<(String, String)> = init
        .headers
        .as_ref()
        .map(headers_to_map)
        .unwrap_or_default();

    let mut resp = send_with_heal(
        bridge.clone(),
        &path,
        &method,
        &header_pairs,
        raw_body.clone(),
    )
    .await?;

    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();

    // 后端大多数路由回 JSON；非 JSON（导出 HTML、资源流）原样包成字符串
    let body = match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(value) => value,
        Err(_) => serde_json::Value::String(text),
    };

    Ok(ApiResult {
        ok: (200..300).contains(&status),
        status,
        body,
    })
}

/// 前端读一次启动信息：server 地址、版本、是否亚克力窗口
#[derive(serde::Serialize)]
pub struct BridgeInfo {
    url: String,
    version: String,
    acrylic: bool,
    /// 给 <img>/<iframe> 的 query token 用（后端允许这类路由用它等价鉴权）
    token: String,
}

#[tauri::command]
pub fn veyra_bridge_info(bridge: State<'_, Arc<Bridge>>) -> BridgeInfo {
    BridgeInfo {
        url: bridge.server.url(),
        version: bridge.server.version(),
        acrylic: false,
        token: bridge.server.token(),
    }
}

/// 会话图片等资源的绝对 URL（原版带 query token，这里由前端直接请求 + 桥注入头）
#[tauri::command]
pub fn veyra_asset_url(
    bridge: State<'_, Arc<Bridge>>,
    file: String,
) -> Option<String> {
    if file.trim().is_empty() {
        return None;
    }
    let encoded = urlencode(&file);
    Some(format!("{}/session/asset?path={}", bridge.server.url(), encoded))
}

fn urlencode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(*byte as char)
            }
            b' ' => out.push_str("%20"),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// 让前端能主动重启后端（设置改完、崩溃恢复）
#[tauri::command]
pub fn veyra_restart_server(app: AppHandle) -> Result<(), String> {
    let app = app.clone();
    std::thread::spawn(move || {
        let bridge = app.state::<Arc<Bridge>>();
        bridge.server.stop();
        // 手动重启也沿用原端口/token，否则前端 assetUrl 缓存立刻失效（图片全碎）
        let old_url = bridge.server.url();
        let old_token = bridge.server.token();
        let old_port = old_url.rsplit(':').next().map(|s| s.to_string());
        match crate::sidecar::restart_with(old_port, Some(old_token)) {
            Ok(server) => {
                let next = Arc::new(Bridge {
                    server,
                    client: bridge.client.clone(),
                });
                app.manage(next);
            }
            Err(err) => eprintln!("重启后端失败：{err}"),
        }
    });
    Ok(())
}