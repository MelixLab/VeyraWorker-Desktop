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

    /// 后端**能响应**吗（不只是进程还在）。
    ///
    /// `is_alive` 只看进程是否存在，但真实故障里最常见的是「进程活着、请求全卡住」：
    /// 事件循环被同步操作占死、管道写满阻塞、内部死锁…… 这时进程状态正常，
    /// 自愈永远不会触发，用户看到的就是「全局卡死、点什么都没反应」。
    pub fn is_responsive(&self) -> bool {
        if !self.is_alive() {
            return false;
        }
        probe_health(&self.url(), &self.token())
    }

    /// 强制重启：**不判断进程是否活着**，直接杀掉重起。
    ///
    /// 专门用于「进程还在但已经卡死」的情况 —— ensure_alive 看到进程活着会直接
    /// 返回 true、什么都不做，这类故障就永远救不回来。
    pub fn force_restart(&self) -> bool {
        // 抢同一把锁，避免和自动重启撞车
        {
            let mut flag = match self.restarting.lock() {
                Ok(f) => f,
                Err(_) => return false,
            };
            if *flag {
                // 已经有人正在重启，等它
                drop(flag);
                for _ in 0..40 {
                    std::thread::sleep(std::time::Duration::from_millis(500));
                    if self.is_responsive() {
                        return true;
                    }
                }
                return false;
            }
            *flag = true;
        }

        let old_url = self.url();
        let old_token = self.token();
        let old_port = old_url.rsplit(':').next().map(|s| s.to_string());

        // 先把卡死的那个收掉，否则端口/资源都还占着
        self.stop();

        let result = restart_with(old_port, Some(old_token));
        if let Ok(mut f) = self.restarting.lock() {
            *f = false;
        }

        match result {
            Ok(next) => {
                if let Some(v) = next.info.lock().ok().map(|g| g.clone()) {
                    if let Ok(mut info) = self.info.lock() {
                        *info = v;
                    }
                }
                if let Some(v) = next.token.lock().ok().map(|g| g.clone()) {
                    if let Ok(mut token) = self.token.lock() {
                        *token = v;
                    }
                }
                if let Ok(mut child) = self.child.lock() {
                    *child = next.child.lock().ok().and_then(|mut c| c.take());
                }
                eprintln!("[sidecar] 后端已强制重启（原实例无响应）：{}", self.url());
                true
            }
            Err(err) => {
                eprintln!("[sidecar] 强制重启失败：{err}");
                false
            }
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

        // 沿用同一端口与 token 自愈：前端缓存的图片 URL / SSE 不会因重启变成死链
        let old_url = self.url();
        let old_token = self.token();
        let old_port = old_url.rsplit(':').next().map(|s| s.to_string());
        let result = restart_with(old_port, Some(old_token));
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
    start_with(None, None)
}

/// 自愈/手动重启时沿用旧的端口与 token：前端缓存的 assetUrl / SSE 地址不会失效。
pub fn restart_with(port: Option<String>, token: Option<String>) -> anyhow::Result<Arc<ServerHandle>> {
    start_with(port, token)
}

fn start_with(reuse_port: Option<String>, reuse_token: Option<String>) -> anyhow::Result<Arc<ServerHandle>> {
    let script = server_script()?;
    let node = node_binary();
    let token = reuse_token.unwrap_or_else(random_token);
    let port = reuse_port.unwrap_or_else(|| "0".to_string());

    let mut cmd = Command::new(&node);
    /*
     * 诊断开关：设 VEYRA_DEBUG_INSPECT=1 时给后端开 Node inspector，
     * 这样卡死时能连上去抓 CPU profile / 堆快照，定位到具体函数。
     * 默认关闭（发布版不该留调试端口）。
     *
     * 注意：--inspect 必须排在脚本路径**之前**，否则会被当成脚本的参数。
     */
    if std::env::var("VEYRA_DEBUG_INSPECT").map(|v| v == "1").unwrap_or(false) {
        cmd.arg("--inspect=9229");
    }
    cmd.arg(&script)
        .env("VEYRA_SERVER_PORT", &port)
        .env("VEYRA_SERVER_TOKEN", &token)
        /*
         * 堆上限 + 主动暴露 GC。
         *
         * 线上现象：多任务跑一会儿，后端内存涨到 3GB，然后请求开始 408 超时、
         * 界面「动画还在动但点什么都没反应」。根因是 V8 堆太大，一次 GC 停顿
         * 就到秒级，主线程被占死；而默认堆上限很高，V8 会一直懒到很晚才回收。
         *
         * 限制到 2GB 有两个作用：
         *  1. 到上限时 V8 会明显更积极回收，而不是放任涨到 3GB+；
         *  2. 万一真泄漏，它会以「堆溢出崩溃」的形式快速失败 —— 崩溃能被自愈机制
         *     捕获并重启，好过慢性卡死让人以为程序死了。
         *
         * expose-gc 让诊断端点能手动触发 GC 看真实占用。
         */
        .env("NODE_OPTIONS", "--max-old-space-size=2048 --expose-gc")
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
        /*
         * 运行期 stderr 同时落盘。
         *
         * 以前只往 err_buf 里堆，而 err_buf 只在「启动失败」时被读一次 ——
         * 运行期后端的 console.error（panic、未捕获异常、内部报错）全被吞掉。
         * 用户遇到「突然卡死 / 闪一堆报错」时，我们手里一条证据都没有，
         * 只能靠猜。这是排查这类问题最大的障碍。
         *
         * 写到 %APPDATA%/VeyraWorker/sidecar.log，只保留最近一次启动的内容，
         * 每行加时间戳，超过 8MB 就截断（避免长期运行把磁盘写满）。
         */
        let log_path = crate::store::data_dir().join("sidecar.log");
        let _ = std::fs::File::create(&log_path); // 每次启动清空，只看本次
        /*
         * 日志**批量缓冲**写盘，不是每行一次 write。
         *
         * 以前每读一行就 `writeln!` 到文件（同步 I/O + 抢同一把锁）。
         * 后端一旦进入「错误风暴」（比如 stderr 写失败触发的 EPIPE 自激环），
         * 每秒几千行，磁盘跟不上 —— 读线程被写盘拖住，stderr 管道迅速填满，
         * node 的下一次 console.error 直接阻塞，主线程彻底停摆。
         *
         * 现场实测就是这个形状：CPU profile 里 consoleCall 23%、
         * defaultPrepareStackTrace 20%、UVException 8%，堆每秒涨 8MB。
         *
         * 改成：读线程只往内存缓冲里塞，另一个线程每 200ms 或攒够 64KB 才真正
         * 写一次盘。读管道永远跟得上，日志最多滞后 200ms。
         */
        let log_file = Arc::new(Mutex::new(
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&log_path)
                .ok(),
        ));
        let log_file_thread = log_file.clone();
        /** 待写盘的日志行（读线程写、刷盘线程取） */
        let pending_log: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let pending_log_writer = pending_log.clone();
        /** 读线程是否已结束：刷盘线程据此决定何时收工，而不是靠「空闲多久」 */
        let reader_done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reader_done_flusher = reader_done.clone();
        std::thread::spawn(move || {
            use std::io::Write as _;
            loop {
                std::thread::sleep(std::time::Duration::from_millis(200));
                let finished = reader_done_flusher.load(std::sync::atomic::Ordering::Relaxed);
                let chunk = {
                    let mut guard = match pending_log_writer.lock() {
                        Ok(g) => g,
                        Err(_) => break,
                    };
                    if guard.is_empty() {
                        /*
                         * 只有「读线程已结束」才收工。
                         *
                         * 以前用「空闲 30 秒就 break」，结果后端启动 30 秒内
                         * 没什么日志时这个线程就永久退出了 —— 之后所有日志都
                         * 只进内存缓冲，sidecar.log 永远停在启动那几行。
                         * 排查时等于全瞎：明明有 EPIPE 也没记录。
                         */
                        if finished {
                            break;
                        }
                        continue;
                    }
                    std::mem::take(&mut *guard)
                };
                if let Ok(mut guard) = log_file_thread.lock() {
                    if let Some(file) = guard.as_mut() {
                        let _ = file.write_all(chunk.as_bytes());
                        let _ = file.flush();
                    }
                }
            }
            // 收尾：把最后剩下的也写掉，别丢
            if let Ok(mut guard) = pending_log_writer.lock() {
                if !guard.is_empty() {
                    let tail = std::mem::take(&mut *guard);
                    if let Ok(mut g) = log_file_thread.lock() {
                        if let Some(file) = g.as_mut() {
                            let _ = file.write_all(tail.as_bytes());
                            let _ = file.flush();
                        }
                    }
                }
            }
        });
        let pending_log_reader = pending_log.clone();
        let reader_done_setter = reader_done.clone();
        std::thread::spawn(move || {
            /*
             * 读 stderr 直到真正 EOF。
             *
             * 以前用 `lines().map_while(Result::ok)` —— 读到**任何**一个错误就
             * 永久停止。之后这个线程再不读管道，Windows 管道缓冲很快填满，
             * node 下一次 console.error 直接得到 EPIPE（写不出去）。
             *
             * 而 node 那边的 uncaughtException 处理器又去写 stderr，于是
             * EPIPE → 异常 → 再写 → 再 EPIPE，形成自激环，把主线程彻底占死。
             * 现场 CPU profile：consoleCall 23% + defaultPrepareStackTrace 20%。
             *
             * 现在改成：任何读错误都只是暂时跳过（连续错太多次才放弃），
             * 保证读管道这件事永不中断，node 永远写得进来。
             */
            use std::io::BufRead as _;
            let mut reader = BufReader::new(stderr);
            let mut line = String::new();
            let mut consecutive_errors = 0u32;
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break, // 真 EOF：对端关了
                    Ok(_) => {
                        consecutive_errors = 0;
                    }
                    Err(_) => {
                        consecutive_errors += 1;
                        // 连续 50 次读失败才认为管道真的没了（约 10 秒）
                        if consecutive_errors > 50 {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(200));
                        continue;
                    }
                }
                let line = line.trim_end_matches(['\r', '\n']).to_string();
                {
                /*
                 * 只往内存缓冲追加，绝不在这里做磁盘 I/O ——
                 * 读管道的速度必须始终快于后端产出的速度。
                 */
                if let Ok(mut guard) = pending_log_reader.lock() {
                    let stamp = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    use std::fmt::Write as _;
                    let _ = writeln!(guard, "[{stamp}] {line}");
                    // 缓冲别无限涨：超过 1MB 就丢掉最旧的一半
                    if guard.len() > 1_000_000 {
                        let keep = crate::text_cut::tail_bytes(&guard, 500_000).to_string();
                        *guard = keep;
                    }
                }
                }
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
                    // 锁中毒也不能退出：读线程一停，node 写 stderr 就 EPIPE，
                    // 进而触发 uncaughtException 自激环。宁可少记几行日志。
                    Err(_) => {
                        std::thread::sleep(std::time::Duration::from_millis(100));
                    }
                }
            }
            // 告诉刷盘线程「不会再有新行了」，它可以落完最后一批收工
            reader_done_setter.store(true, std::sync::atomic::Ordering::Relaxed);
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

/// 轻量健康检查：纯 std TCP，不引入额外依赖、不占 async 运行时。
///
/// 判定标准是「能在超时内收到 HTTP 响应」而不是「进程还在」——
/// 卡死的后端进程状态正常，但请求永远不会返回。
fn probe_health(url: &str, token: &str) -> bool {
    use std::io::{Read, Write};
    use std::net::{TcpStream, ToSocketAddrs};

    let Some(rest) = url.strip_prefix("http://") else {
        return false;
    };
    let host_port = rest.trim_end_matches('/');
    let Ok(mut addrs) = host_port.to_socket_addrs() else {
        return false;
    };
    let Some(addr) = addrs.next() else {
        return false;
    };

    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_secs(3)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(4)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(4)));

    let request = format!(
        "GET /global/health HTTP/1.1\r\nHost: {host_port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    // 只读状态行就够判断了，不必读完 body
    let mut buf = [0u8; 64];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&buf[..n]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

fn parse_ready(line: &str) -> Option<ServerInfo> {
    let trimmed = line.trim();

    // 后端真实输出：`server listening on http://127.0.0.1:PORT`
    if let Some(rest) = trimmed.strip_prefix("server listening on ") {
        let url = rest.trim().to_string();
        if url.starts_with("http://") {
            return Some(ServerInfo {
                url,
                /*
                 * 版本号用编译期写进 exe 的那个（Cargo.toml 的 version）。
                 *
                 * 以前这里写死 "unknown"，于是「关于」页永远显示 vunknown，
                 * 检查更新也拿不到当前版本可比 —— 用户看到的就是
                 * 「版本检查失败 / 永远不知道该不该更新」。
                 * 这行字只是握手输出，本来就不带版本，不该指望它。
                 */
                version: crate::updater::current_version(),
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

#[cfg(test)]
mod tests {
    use super::probe_health;

    /// 端口的「死」有两种：连不上、以及连上了但不响应。
    /// 后者才是「全局卡死」的真相 —— 进程还在，is_alive 返回 true，
    /// 只靠进程存活的判定永远不会触发自愈。
    #[test]
    fn closed_port_is_unresponsive() {
        // 随便找一个极不可能被占用的高位端口
        assert!(!probe_health("http://127.0.0.1:1", "token"));
    }

    #[test]
    fn malformed_url_is_unresponsive() {
        assert!(!probe_health("", "token"));
        assert!(!probe_health("https://example.com", "token")); // 只认 http://
        assert!(!probe_health("http://", "token"));
    }

    /// 真的起一个只会 accept、永不回包的服务：模拟「进程活着但卡死」。
    #[test]
    fn accepts_but_silent_is_unresponsive() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        // 后台线程：接受连接后什么都不回
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if let Ok(s) = stream {
                    // 故意不写任何东西，也不关闭（保持挂起）
                    std::thread::sleep(std::time::Duration::from_secs(30));
                    drop(s);
                }
            }
        });

        // 读超时 4 秒 → 应该判为不健康
        let started = std::time::Instant::now();
        let healthy = probe_health(&format!("http://127.0.0.1:{port}"), "tok");
        assert!(!healthy, "连上但不回包必须判为无响应");
        // 不应该无限等下去
        assert!(
            started.elapsed() < std::time::Duration::from_secs(10),
            "探活必须在超时内返回"
        );
    }

    /// 正常回 200 的服务要判为健康。
    #[test]
    fn http_200_is_responsive() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { continue };
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let _ = s.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"healthy\":true}",
                );
            }
        });

        assert!(probe_health(&format!("http://127.0.0.1:{port}"), "tok"));
    }
}