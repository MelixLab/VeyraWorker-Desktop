//! 壁纸与字体导入：开系统文件选择框 → 复制进数据目录 → 返回新文件名。
//!
//! 为什么放在 Rust 侧：webview 里的 `<input type=file>` 拿到的是浏览器沙箱
//! 里的 blob，没法直接落到用户数据目录，重启后还会失效。这里走系统对话框
//! 拿真实路径，复制一份进来，界面只用记文件名。

use std::path::{Path, PathBuf};

use tauri::Manager;

/// 允许导入的图片扩展名
const IMAGE_EXT: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"];
/// 允许导入的视频扩展名
const VIDEO_EXT: &[&str] = &["mp4", "webm", "mov", "m4v"];
/// 允许导入的字体扩展名
const FONT_EXT: &[&str] = &["ttf", "otf", "woff", "woff2"];

fn wallpapers_dir() -> PathBuf {
    let dir = crate::store::data_dir().join("wallpapers");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn fonts_dir() -> PathBuf {
    let dir = crate::store::data_dir().join("fonts");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn ext_of(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// 只留文件名本身，去掉路径与非法字符，防止 `..` 穿越
fn safe_file_name(name: &str) -> String {
    name.rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect::<String>()
        .trim()
        .to_string()
}

/// 目标已存在时加序号，不覆盖用户之前导入的同名文件
fn unique_target(dir: &Path, file_name: &str) -> PathBuf {
    let candidate = dir.join(file_name);
    if !candidate.exists() {
        return candidate;
    }
    let path = Path::new(file_name);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    for index in 1..1000 {
        let name = if ext.is_empty() {
            format!("{stem}-{index}")
        } else {
            format!("{stem}-{index}.{ext}")
        };
        let next = dir.join(&name);
        if !next.exists() {
            return next;
        }
    }
    dir.join(file_name)
}

/// 开系统文件选择框，返回绝对路径列表。
///
/// `kind` 决定过滤哪些扩展名；`multiple` 决定能否多选。用户取消时返回空数组
/// （不是错误 —— 取消是正常操作，不该弹报错）。
#[tauri::command]
pub async fn veyra_pick_files(
    app: tauri::AppHandle,
    kind: String,
    multiple: Option<bool>,
) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let exts: Vec<&str> = match kind.as_str() {
        "video" => VIDEO_EXT.to_vec(),
        "font" => FONT_EXT.to_vec(),
        _ => IMAGE_EXT.to_vec(),
    };
    let label = match kind.as_str() {
        "video" => "视频",
        "font" => "字体",
        _ => "图片",
    };

    let mut dialog = app.dialog().file();
    dialog = dialog.add_filter(label, &exts);
    if multiple.unwrap_or(false) {
        dialog = dialog.add_filter("所有文件", &["*"]);
    }

    // 对话框是阻塞的，扔到阻塞线程池里跑，别卡住 async runtime
    let picked = tauri::async_runtime::spawn_blocking(move || {
        if multiple.unwrap_or(false) {
            dialog.blocking_pick_files()
        } else {
            dialog.blocking_pick_file().map(|p| vec![p])
        }
    })
    .await
    .map_err(|e| format!("打开文件选择框失败：{e}"))?;

    let Some(paths) = picked else {
        return Ok(Vec::new());
    };

    Ok(paths
        .into_iter()
        .filter_map(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().to_string())
        .collect())
}

/// 把选中的壁纸复制进数据目录，返回可用的条目。
#[tauri::command]
pub async fn veyra_import_wallpapers(
    paths: Vec<String>,
) -> Result<serde_json::Value, String> {
    let dir = wallpapers_dir();
    let mut imported = Vec::new();

    for raw in paths {
        let src = PathBuf::from(&raw);
        if !src.is_file() {
            continue;
        }
        let ext = ext_of(&src);
        let allowed = IMAGE_EXT.contains(&ext.as_str()) || VIDEO_EXT.contains(&ext.as_str());
        if !allowed {
            continue;
        }
        let file_name = safe_file_name(
            src.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("wallpaper"),
        );
        if file_name.is_empty() {
            continue;
        }
        let target = unique_target(&dir, &file_name);
        if std::fs::copy(&src, &target).is_err() {
            continue;
        }
        let size = std::fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        let kind = if VIDEO_EXT.contains(&ext.as_str()) {
            "video"
        } else {
            "image"
        };
        imported.push(serde_json::json!({
            "fileName": target.file_name().and_then(|n| n.to_str()).unwrap_or(""),
            "kind": kind,
            "size": size,
        }));
    }

    Ok(serde_json::json!({ "imported": imported }))
}

/// 删除一张壁纸
#[tauri::command]
pub fn veyra_remove_wallpaper(file_name: String) -> Result<serde_json::Value, String> {
    let name = safe_file_name(&file_name);
    if name.is_empty() {
        return Ok(serde_json::json!({ "ok": false, "error": "文件名为空" }));
    }
    let path = wallpapers_dir().join(&name);
    if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
    Ok(serde_json::json!({ "ok": true }))
}

/// 保存缩略图：界面把 canvas 转出的 dataURL 传上来，落成 <名字>.thumb.png
#[tauri::command]
pub fn veyra_save_wallpaper_thumbnail(
    file_name: String,
    data_url: String,
) -> Result<serde_json::Value, String> {
    let name = safe_file_name(&file_name);
    if name.is_empty() || data_url.is_empty() {
        return Ok(serde_json::json!({ "ok": false }));
    }
    // data:image/png;base64,xxxx
    let payload = data_url
        .split_once(',')
        .map(|(_, v)| v)
        .unwrap_or(data_url.as_str());
    let Ok(bytes) = base64_decode(payload) else {
        return Ok(serde_json::json!({ "ok": false, "error": "缩略图解码失败" }));
    };
    let stem = Path::new(&name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("thumb");
    let target = wallpapers_dir().join(format!("{stem}.thumb.png"));
    match std::fs::write(&target, bytes) {
        Ok(_) => Ok(serde_json::json!({ "ok": true })),
        Err(e) => Ok(serde_json::json!({ "ok": false, "error": e.to_string() })),
    }
}

/// 服务 veyra-media:// 请求。
///
/// 路径形如 `/<kind>/<文件名>`，kind 只允许 wallpaper / fonts / thumb。
/// 文件名一律走 safe_file_name 清洗，且最终路径必须落在数据目录之内 ——
/// 自定义协议暴露给整个 webview，不能让它读到任意文件。
pub fn serve_media(path: &str) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::Response;

    let bad = |msg: &str| {
        Response::builder()
            .status(404)
            .header("content-type", "text/plain; charset=utf-8")
            .body(msg.as_bytes().to_vec())
            .unwrap_or_default()
    };

    // 去掉前导 /，拆成 kind + 文件名（文件名里可能有子目录，一律拍平）
    let trimmed = path.trim_start_matches('/');
    let (kind, rest) = match trimmed.split_once('/') {
        Some((k, r)) => (k, r),
        None => return bad("bad media path"),
    };
    let file_name = safe_file_name(rest);
    if file_name.is_empty() {
        return bad("empty file name");
    }

    let dir = match kind {
        "wallpaper" => wallpapers_dir(),
        "fonts" | "font" => fonts_dir(),
        _ => return bad("unknown media kind"),
    };

    let target = dir.join(&file_name);
    // 双保险：规范化后必须仍在目录内
    let Ok(canonical) = target.canonicalize() else {
        return bad("not found");
    };
    let Ok(base) = dir.canonicalize() else {
        return bad("not found");
    };
    if !canonical.starts_with(&base) {
        return bad("forbidden");
    }

    let Ok(bytes) = std::fs::read(&canonical) else {
        return bad("read failed");
    };

    let mime = match ext_of(&canonical).as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "m4v" => "video/x-m4v",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    };

    Response::builder()
        .status(200)
        .header("content-type", mime)
        .header("cache-control", "no-cache")
        .header("access-control-allow-origin", "*")
        .body(bytes)
        .unwrap_or_default()
}

/// 极简 base64 解码（不引第三方库，只处理缩略图这种小数据）
fn base64_decode(input: &str) -> Result<Vec<u8>, ()> {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut lookup = [255u8; 256];
    for (i, &c) in TABLE.iter().enumerate() {
        lookup[c as usize] = i as u8;
    }

    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for &b in bytes {
        if b == b'=' || b == b'\n' || b == b'\r' || b == b' ' {
            continue;
        }
        let v = lookup[b as usize];
        if v == 255 {
            return Err(());
        }
        buf = (buf << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Ok(out)
}

/// 导入字体：复制进 <数据目录>/fonts，返回 family 名与访问 URL
#[tauri::command]
pub async fn veyra_import_font(path: String) -> Result<serde_json::Value, String> {
    let src = PathBuf::from(&path);
    if !src.is_file() {
        return Ok(serde_json::json!({ "ok": false, "error": "文件不存在" }));
    }
    let ext = ext_of(&src);
    if !FONT_EXT.contains(&ext.as_str()) {
        return Ok(serde_json::json!({ "ok": false, "error": "不支持的字体格式" }));
    }
    let file_name = safe_file_name(
        src.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("font"),
    );
    let dir = fonts_dir();
    let target = unique_target(&dir, &file_name);
    if std::fs::copy(&src, &target).is_err() {
        return Ok(serde_json::json!({ "ok": false, "error": "复制字体失败" }));
    }
    // family 用文件名（不含扩展名）—— 界面按这个值写 font-family
    let family = target
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("custom")
        .to_string();
    Ok(serde_json::json!({
        "ok": true,
        "family": family,
        "fileName": target.file_name().and_then(|n| n.to_str()).unwrap_or(""),
    }))
}

/// 列出已导入的字体
#[tauri::command]
pub fn veyra_list_fonts() -> Result<serde_json::Value, String> {
    let dir = fonts_dir();
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if !FONT_EXT.contains(&ext_of(&path).as_str()) {
                continue;
            }
            out.push(serde_json::json!({
                "family": path.file_stem().and_then(|s| s.to_str()).unwrap_or(""),
                "fileName": path.file_name().and_then(|n| n.to_str()).unwrap_or(""),
            }));
        }
    }
    Ok(serde_json::json!(out))
}

// 让 AppHandle 的 trait 在文件作用域里可见（部分版本需要）
#[allow(unused_imports)]
use tauri::Manager as _;