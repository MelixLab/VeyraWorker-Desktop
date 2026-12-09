//! Node agent server 的进程托管：负责启动、握手、重启、退出清理。
//!
//! 原版由 Electron 主进程 `fork(dist/server/server.js)` 起服务，握手走 IPC
//! `process.send({type:"ready", url, version})`。Tauri 里没有 fork 的 IPC 通道，
//! 所以改成：子进程把 ready 信息打到 stdout，父进程逐行扫描拿 url 与 token。

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail};

/// 后端就绪信息
#[derive(Debug, Clone)]
pub struct ServerInfo {
    pub url: String,
    pub version: String,
}

pub struct ServerHandle {
    /// 当前后端地址与 token；进程崩过并自动重启后会换成新值
    info: Mutex<ServerInfo>,
    token: Mutex<String>,
    child: Mutex<Option<Child>>,
    /// 正在重启的标志：避免 SSE 重连线程和请求线程同时拉起两份后端
    restarting: Mutex<bool>,
}

impl ServerHandle {
    pub fn stop(&self) {
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    /// 当前后端 URL（每次读都可能是重启后的新值）
    pub fn url(&self) -> String {
        self.info.lock().map(|g| g.url.clone()).unwrap_or_default()
    }

    /// 当前 token
    pub fn token(&self) -> String {
        self.token.lock().map(|g| g.clone()).unwrap_or_default()
    }

    /// 版本
    pub fn version(&self) -> String {
        self.info.lock().map(|g| g.version.clone()).unwrap_or_default()
    }

    /// 后端进程还活着吗
    pub fn is_alive(&self) -> bool {
        let mut guard = match self.child.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        let Some(child) = guard.as_mut() else {
            return false;
        };
        // try_wait 返回 Some(status) 说明已经退出了
        match child.try_wait() {
            Ok(Some(_)) => false,
            Ok(None) => true,
            Err(_) => false,
        }
    }

    /// 确保后端在线：进程没了就重新拉起，成功返回 true。
    ///
    /// 这是「干着干着整个后端卡死只能手点重启」的兜底 —— 不论上一次是
    /// 崩溃、被系统回收还是别的原因退出，这里都能拉回来，前端只需要重连。
    pub fn ensure_alive(&self) -> bool {
        if self.is_alive() {
            return true;
        }
        /*
         * 只允许一条线程真去重启。别的线程看到是「正在重启」就稍等一下，
         * 等完再判一次存活 —— 直接返回 false 会让调用方误以为自愈失败。
         */
        {
            let mut flag = match self.restarting.lock() {
                Ok(f) => f,
                Err(_) => return false,
            };
            if *flag {
                drop(flag);
                for _ in 0..60 {
                    std::thread::sleep(std::time::Duration::from_millis(500));
                    if self.is_alive() {
                        return true;
                    }
                    let still = self.restarting.lock().map(|g| *g).unwrap_or(false);
                    if !still {
                        break;
                    }
                }
                return self.is_alive();
            }
            *flag = true;
        }

        let result = start();
        let mut flag = self.restarting.lock().ok();
        if let Some(f) = flag.as_mut() {
            **f = false;
        }

        match result {
            Ok(next) => {
                // 换上新地址与 token；旧子进程先收掉，避免留下孤儿
                self.stop();
                let next_info = next.info.lock().ok().map(|g| g.clone());
                let next_token = next.token.lock().ok().map(|g| g.clone());
                let next_child = next.child.lock().ok().and_then(|mut c| c.take());
                if let Some(v) = next_info {
                    if let Ok(mut info) = self.info.lock() {
                        *info = v;
                    }
                }
                if let Some(v) = next_token {
                    if let Ok(mut token) = self.token.lock() {
                        *token = v;
                    }
                }
                if let Ok(mut child) = self.child.lock() {
                    *child = next_child;
                }
                eprintln!("[sidecar] 后端已自动重启：{}", self.url());
                true
            }
            Err(err) => {
                eprintln!("[sidecar] 后端自动重启失败：{err}");
                false
            }
        }
    }
}

impl std::fmt::Debug for ServerHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServerHandle").field("info", &self.info).finish()
    }
}

/// 找 node 可执行文件：优先随包附带，其次系统 PATH 与常见安装位置。
fn node_binary() -> String {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // 1) 随包附带（最理想：解压即用，不依赖用户装 Node）
            for name in ["node.exe", "node"] {
                let candidate = dir.join(name);
                if candidate.exists() {
                    return candidate.to_string_lossy().to_string();
                }
            }
            // 2) 资源目录里也放一份，兼容 Tauri 的 _up_ 映射
            for rel in ["resources/node.exe", "resources/_up_/node.exe"] {
                let candidate = dir.join(rel);
                if candidate.exists() {
                    return candidate.to_string_lossy().to_string();
                }
            }
        }
    }

    // 3) 常见安装位置：PATH 里没有也能找到（用户装了但没加环境变量）
    let mut candidates: Vec<String> = Vec::new();
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(format!("{pf}\\nodejs\\node.exe"));
    }
    if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
        candidates.push(format!("{pf86}\\nodejs\\node.exe"));
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(format!("{local}\\Programs\\nodejs\\node.exe"));
        candidates.push(format!("{local}\\nvs\\nodejs\\node.exe"));
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        candidates.push(format!("{appdata}\\npm\\node.exe"));
    }
    for c in candidates {
        if std::path::Path::new(&c).exists() {
            return c;
        }
    }

    // 4) 最后交给 PATH
    "node".to_string()
}

/// 后端脚本位置：开发态在 <项目>/dist/server/server.js，打包态在资源目录。
fn server_script() -> anyhow::Result<std::path::PathBuf> {
    if let Ok(dir) = std::env::var("VEYRA_DIST_DIR") {
        let p = std::path::PathBuf::from(dir).join("server").join("server.js");
        if p.exists() {
            return Ok(p);
        }
    }

    // 开发态：从可执行文件往上找到工程根
    if let Ok(exe) = std::env::current_exe() {
        let mut dir = exe.parent().map(|p| p.to_path_buf());
        while let Some(current) = dir {
            let candidate = current.join("dist").join("server").join("server.js");
            if candidate.exists() {
                return Ok(candidate);
            }
            dir = current.parent().map(|p| p.to_path_buf());
        }
    }

    // 打包态：Tauri 把资源放在可执行文件旁的 resources/
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let candidate = parent.join("resources").join("server").join("server.js");
            if candidate.exists() {
                return Ok(candidate);
            }
        }
    }

    bail!("找不到 dist/server/server.js，先跑 pnpm build:agent")
}

pub fn random_token() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    format!("{nanos:x}{pid:x}")
}

/// 启动后端并等待握手，超时 60 秒。
pub fn start() -> anyhow::Result<Arc<ServerHandle>> {
    let script = server_script()?;
    let node = node_binary();
    let token = random_token();

    let mut cmd = Command::new(&node);
    cmd.arg(&script)
        .env("VEYRA_SERVER_PORT", "0")
        .env("VEYRA_SERVER_TOKEN", &token)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // 发布版没有控制台：不堵住子进程的窗口就会闪一堆黑框
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    // 冷启动也要带上用户已保存的配置，否则后端没有任何 provider。
    //
    // 首次安装的坑：settings.json 里 providers 是空的，后端就一个模型都没有，
    // 界面上「未配置模型」——别人第一次打开直接不能用。这里在拉起后端之前
    // 先补一次：已登录但没模型，就同步云端列表。
    if let Some(_) = crate::store::read_auth_record().get("access_token") {
        let need_sync = crate::store::read_settings_value()
            .and_then(|s| {
                s.get("providers")
                    .and_then(|p| p.as_array())
                    .map(|arr| arr.is_empty())
            })
            .unwrap_or(true);
        if need_sync {
            // 同步失败不阻塞启动：主站慢的时候让界面先起来，用户能看到重试入口。
            // start() 是同步函数，这里用阻塞运行时跑一次异步同步。
            let _ = tauri::async_runtime::block_on(
                crate::cloud::veyra_sync_cloud_providers_inner(),
            );
        }
    }

    if let Some(settings) = crate::store::read_settings_value() {
        if let Some(providers) = settings.get("providers") {
            cmd.env("VEYRA_PROVIDERS", providers.to_string());
        }
        if let Some(id) = settings.get("providerId").and_then(|v| v.as_str()) {
            if !id.is_empty() {
                cmd.env("VEYRA_PROVIDER_ID", id);
            }
        }
        if let Some(workspace) = settings.get("workspace").and_then(|v| v.as_str()) {
            if !workspace.is_empty() {
                cmd.env("VEYRA_WORKSPACE", workspace);
            }
        }
        // Agent 称呼：冷启动就要带上，否则重启后要等设置页再保存一次才生效
        if let Some(name) = settings.get("agentName").and_then(|v| v.as_str()) {
            if !name.trim().is_empty() {
                cmd.env("VEYRA_AGENT_NAME", name);
            }
        }
        if let Some(name) = settings.get("userName").and_then(|v| v.as_str()) {
            if !name.trim().is_empty() {
                cmd.env("VEYRA_USER_NAME", name);
            }
        }
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| anyhow!("启动 node 失败（{node}）：{e}"))?;

    let stdout = child.stdout.take().ok_or_else(|| anyhow!("拿不到子进程 stdout"))?;
    let stderr = child.stderr.take();

    // stderr 单独收集，启动失败时能给出真实原因
    let err_buf = Arc::new(Mutex::new(String::new()));
    if let Some(stderr) = stderr {
        let buf = err_buf.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                match buf.lock() {
                    Ok(mut guard) => {
                        guard.push_str(&line);
                        guard.push('\n');
                        if guard.len() > 200_000 {
                            /*
                             * 只能按字符边界截断：`String` 用字节下标切片时，
                             * 切点落在多字节字符（中文每个字 3 字节）中间会 panic。
                             *
                             * 这个线程一 panic 就没人读 stderr 管道了，Windows 的
                             * 管道缓冲写满后，node 进程下一次 console.error 会永久
                             * 阻塞 —— 整个后端就此卡死：所有工具调用超时、
                             * /session/abort 连不上，只能重启。
                             * 日志里有大量中文，所以这个坑迟早会踩到。
                             */
                            let tail = crate::text_cut::tail_bytes(&guard, 100_000).to_string();
                            *guard = tail;
                        }
                    }
                    Err(_) => break, // 锁中毒说明别处已崩，这个线程也没必要继续
                }
            }
        });
    }

    let reader = BufReader::new(stdout);
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut info: Option<ServerInfo> = None;
    let mut lines = reader.lines();

    loop {
        let line = match lines.next() {
            Some(Ok(l)) => l,
            Some(Err(_)) | None => break,
        };

        // 后端真实输出：`server listening on http://127.0.0.1:PORT`
        if let Some(parsed) = parse_ready(&line) {
            info = Some(parsed);
            break;
        }
        if Instant::now() > deadline {
            break;
        }
    }

    let info = match info {
        Some(info) => info,
        None => {
            let _ = child.kill();
            let detail = err_buf.lock().unwrap().clone();
            bail!(
                "后端启动失败，60 秒内没有握手。\n{}",
                if detail.trim().is_empty() {
                    "（子进程没有输出 stderr）".to_string()
                } else {
                    detail
                }
            );
        }
    };

    // 握手后继续把 stdout 读空，避免管道写满阻塞子进程
    std::thread::spawn(move || {
        for _ in lines {
            // 丢弃剩余输出
        }
    });

    Ok(Arc::new(ServerHandle {
        info: Mutex::new(info),
        token: Mutex::new(token),
        child: Mutex::new(Some(child)),
        restarting: Mutex::new(false),
    }))
}

fn parse_ready(line: &str) -> Option<ServerInfo> {
    let trimmed = line.trim();

    // 后端真实输出：`server listening on http://127.0.0.1:PORT`
    if let Some(rest) = trimmed.strip_prefix("server listening on ") {
        let url = rest.trim().to_string();
        if url.starts_with("http://") {
            return Some(ServerInfo {
                url,
                version: "unknown".to_string(),
            });
        }
    }

    // 兜底：Electron 版走 process.send 的 JSON 握手
    let value: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("ready") {
        return None;
    }
    Some(ServerInfo {
        url: value.get("url")?.as_str()?.to_string(),
        version: value
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string(),
    })
}