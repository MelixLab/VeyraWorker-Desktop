//! 自动更新：查 GitHub Release → 下载安装包 → 交给系统安装。
//!
//! 为什么不直接用 tauri-plugin-updater：它要求每个 Release 附带签名文件
//! （.sig），而且要先把私钥签进 CI。这里发布流程是「手动在 GitHub 发一个
//! Release、传一个安装包」，用官方插件反而会一直报「签名不匹配」。
//! 所以自己查 API：拿到 tag 和 assets，比版本号，把安装包下载到临时目录，
//! 再调系统打开 —— 跟用户在浏览器里点下载再双击安装是一样的效果。
//!
//! 版本号比较按 semver：用户会发 v2.0.1 / 2.1.0 这类格式，也允许带后缀。

use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

/// 仓库坐标：跟 AboutSection 里的 REPO_URL 保持一致
const OWNER: &str = "MelixLab";
const REPO: &str = "VeyraWorker-Desktop";
/// 下载/查询超时：给 30 秒，代理慢的时候也不至于干等
const TIMEOUT_SECS: u64 = 30;

#[derive(Debug, Clone, Serialize)]
pub struct UpdateAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub version: String,
    pub name: String,
    /// 发布页地址
    pub url: String,
    #[serde(rename = "publishedAt")]
    pub published_at: String,
    pub notes: String,
    pub assets: Vec<UpdateAsset>,
    /// 当前平台可用的安装包（没有说明这次发布没带安装包）
    pub asset: Option<UpdateAsset>,
    /// 是否有比当前更新的版本
    pub available: bool,
    /// 当前本地版本
    pub current: String,
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(concat!("VeyraWorker-Updater/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(TIMEOUT_SECS))
        .build()
        .unwrap_or_default()
}

/// 当前版本：编译期写进二进制的 package version
pub fn current_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// 去掉前缀 v / V，只留数字和后缀，便于比较
fn normalize(version: &str) -> String {
    version
        .trim()
        .trim_start_matches(['v', 'V'])
        .trim()
        .to_string()
}

/// semver 比较：a > b 返回 greater
fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let parse = |v: &str| -> Vec<u64> {
        normalize(v)
            // 预发布后缀（-beta.1）先切掉：这里是「要不要提示更新」，
            // 后缀比较意义不大，按主版本号判更符合直觉
            .split(['-', '+'])
            .next()
            .unwrap_or("")
            .split('.')
            .map(|part| part.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let left = parse(a);
    let right = parse(b);
    for i in 0..left.len().max(right.len()) {
        let l = left.get(i).copied().unwrap_or(0);
        let r = right.get(i).copied().unwrap_or(0);
        match l.cmp(&r) {
            std::cmp::Ordering::Equal => continue,
            other => return other,
        }
    }
    std::cmp::Ordering::Equal
}

/// 当前平台该挑哪个安装包
fn platform_matches(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    #[cfg(target_os = "windows")]
    {
        lower.ends_with(".exe") || lower.ends_with(".msi")
    }
    #[cfg(target_os = "macos")]
    {
        lower.ends_with(".dmg")
    }
    #[cfg(target_os = "linux")]
    {
        lower.ends_with(".appimage") || lower.ends_with(".deb")
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = lower;
        false
    }
}

/// 从 assets 里挑最合适的安装包
fn pick_asset(assets: &[UpdateAsset]) -> Option<UpdateAsset> {
    let candidates: Vec<&UpdateAsset> = assets
        .iter()
        .filter(|a| platform_matches(&a.name))
        .collect();
    if candidates.is_empty() {
        return None;
    }

    // 打分而不是「第一个命中即返回」：msi 和 setup 的文件名里都带 x64，
    // 顺序稍有不同就会挑错。setup.exe 是用户最省事的那个，权重最高。
    let score = |name: &str| -> u32 {
        let l = name.to_ascii_lowercase();
        let mut s = 0;
        if l.contains("setup") {
            s += 100;
        }
        if l.contains("installer") {
            s += 60;
        }
        if l.contains("x64") || l.contains("amd64") {
            s += 10;
        }
        if l.ends_with(".exe") {
            s += 5;
        }
        s
    };

    candidates
        .iter()
        .max_by_key(|a| score(&a.name))
        .map(|a| (*a).clone())
}

/// 查最新发布。`prerelease` 为真时按「用户主动检查更新」处理：
/// 连预发布也算上；自动检查只认正式版。
pub async fn check(include_prerelease: bool) -> Result<UpdateInfo, String> {
    let url = format!("https://api.github.com/repos/{OWNER}/{REPO}/releases?per_page=10");
    let resp = client()
        .get(&url)
        .header("accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("连接 GitHub 失败：{e}"))?;

    if resp.status() == 404 {
        return Err(format!("仓库 {OWNER}/{REPO} 不存在或未发布任何版本"));
    }
    if !resp.status().is_success() {
        return Err(format!("GitHub 返回 {}", resp.status()));
    }

    let list: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析发布列表失败：{e}"))?;
    let Some(releases) = list.as_array() else {
        return Err("发布列表格式异常".to_string());
    };

    let current = current_version();

    // 只挑「打了 tag 的」发布，按版本号取最大，不依赖 GitHub 的排序
    let mut best: Option<UpdateInfo> = None;
    for release in releases {
        if release.get("draft").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        if !include_prerelease && release.get("prerelease").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        let tag = release.get("tag_name").and_then(|v| v.as_str()).unwrap_or("");
        if tag.is_empty() {
            continue;
        }
        let assets: Vec<UpdateAsset> = release
            .get("assets")
            .and_then(|v| v.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|a| {
                        Some(UpdateAsset {
                            name: a.get("name")?.as_str()?.to_string(),
                            url: a
                                .get("browser_download_url")
                                .or_else(|| a.get("url"))?
                                .as_str()?
                                .to_string(),
                            size: a.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        let info = UpdateInfo {
            version: normalize(tag),
            name: release
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or(tag)
                .to_string(),
            url: release
                .get("html_url")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            published_at: release
                .get("published_at")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            notes: release
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            asset: pick_asset(&assets),
            assets,
            available: compare_versions(tag, &current) == std::cmp::Ordering::Greater,
            current: current.clone(),
        };

        // 同一版本可能发了多个 release，取版本号最大的那个
        match &best {
            Some(prev) => {
                if compare_versions(&info.version, &prev.version) == std::cmp::Ordering::Greater {
                    best = Some(info);
                }
            }
            None => best = Some(info),
        }
    }

    best.ok_or_else(|| format!("{OWNER}/{REPO} 还没有发布任何版本"))
}

/// 下载安装包到临时目录，返回本地路径。
pub async fn download(url: &str, file_name: &str) -> Result<PathBuf, String> {
    let safe_name = sanitize_file_name(file_name);
    if safe_name.is_empty() {
        return Err("安装包文件名为空".to_string());
    }
    let dir = std::env::temp_dir().join("veyraworker-updates");
    std::fs::create_dir_all(&dir).map_err(|e| format!("建临时目录失败：{e}"))?;
    let target = dir.join(&safe_name);

    // 客户端传给 canvas 的地址是 GitHub 的；私库才需要 token，这里都是公开仓库
    let resp = client()
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败：HTTP {}", resp.status()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取安装包失败：{e}"))?;
    if bytes.is_empty() {
        return Err("下载到的文件是空的".to_string());
    }
    std::fs::write(&target, &bytes).map_err(|e| format!("写入安装包失败：{e}"))?;
    Ok(target)
}

/// 只留文件名本身，去掉任何路径分隔符，防止 `../` 之类的穿越
fn sanitize_file_name(name: &str) -> String {
    name.rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect::<String>()
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cmp::Ordering;

    #[test]
    fn compare_basic() {
        assert_eq!(compare_versions("v2.0.1", "2.0.0"), Ordering::Greater);
        assert_eq!(compare_versions("2.0.0", "v2.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("2.0.0", "2.0.1"), Ordering::Less);
        assert_eq!(compare_versions("v2.1", "2.0.9"), Ordering::Greater);
        assert_eq!(compare_versions("v3", "2.99.99"), Ordering::Greater);
    }

    #[test]
    fn compare_with_suffix() {
        // 预发布后缀按主版本号比，避免把 2.0.0-beta 当成比 2.0.0 新
        assert_eq!(compare_versions("v2.0.0-beta.1", "2.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("v2.0.1-beta", "2.0.0"), Ordering::Greater);
    }

    #[test]
    fn normalize_strips_prefix() {
        assert_eq!(normalize("v2.0.0"), "2.0.0");
        assert_eq!(normalize("V2.0.0"), "2.0.0");
        assert_eq!(normalize(" 2.0.0 "), "2.0.0");
    }

    #[test]
    fn sanitize_blocks_traversal() {
        assert_eq!(sanitize_file_name("../../evil.exe"), "evil.exe");
        assert_eq!(sanitize_file_name("C:\\tmp\\setup.exe"), "setup.exe");
        assert_eq!(sanitize_file_name("a/b/c.exe"), "c.exe");
        assert_eq!(sanitize_file_name(""), "");
    }

    #[test]
    fn pick_prefers_setup() {
        let assets = vec![
            UpdateAsset {
                name: "VeyraWorker_2.0.1_x64_en-US.msi".into(),
                url: "u1".into(),
                size: 1,
            },
            UpdateAsset {
                name: "VeyraWorker_2.0.1_x64-setup.exe".into(),
                url: "u2".into(),
                size: 2,
            },
        ];
        let picked = pick_asset(&assets);
        if cfg!(target_os = "windows") {
            assert_eq!(picked.map(|a| a.name), Some("VeyraWorker_2.0.1_x64-setup.exe".to_string()));
        }
    }
}