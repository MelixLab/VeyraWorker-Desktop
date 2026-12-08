//! 命令执行：前台跑、超时转后台、后台任务管理。
//!
//! 设计取舍：
//! - 到点不杀进程，转成后台任务把 job id 还给模型（长任务照样能跟）；
//! - 输出按行采集，ANSI 色码在采集层就洗掉，避免污染上下文；
//! - 退出码如实上报，非 0 一律 `ok = false`。

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::Command;

use super::{ok, Ctx};
use crate::types::ToolOutcome;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobState {
    Running,
    Exited(i32),
    Failed(String),
}

impl JobState {
    fn label(&self) -> String {
        match self {
            JobState::Running => "running".into(),
            JobState::Exited(0) => "exited(0)".into(),
            JobState::Exited(code) => format!("exited({code})"),
            JobState::Failed(e) => format!("failed({e})"),
        }
    }
}

pub struct JobHandle {
    pub id: String,
    pub command: String,
    pub pid: u32,
    pub buffer: Arc<Mutex<String>>,
    pub state: Arc<Mutex<JobState>>,
    pub started: Instant,
}

#[derive(Default)]
pub struct Jobs {
    inner: Mutex<HashMap<String, Arc<JobHandle>>>,
    seq: AtomicU32,
}

/// 洗掉 ANSI 控制序列
pub fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // ESC [ ... 终结符
            if chars.peek() == Some(&'[') {
                chars.next();
                for c2 in chars.by_ref() {
                    if c2.is_ascii_alphabetic() || c2 == 'm' {
                        break;
                    }
                }
                continue;
            }
            continue;
        }
        if c == '\r' {
            continue;
        }
        out.push(c);
    }
    out
}

fn pump<R>(reader: R, buffer: Arc<Mutex<String>>)
where
    R: AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut lines = BufReader::new(reader).lines();
        loop {
            match lines.next_line().await {
                Ok(Some(line)) => {
                    let clean = strip_ansi(&line);
                    let mut guard = buffer.lock().unwrap();
                    guard.push_str(&clean);
                    guard.push('\n');
                    if guard.len() > 400_000 {
                        // 按 char 边界截断：中文占 3 字节，按字节硬切会 panic，
                        // 而这里一 panic 就没人读命令管道，命令进程会永久阻塞。
                        let tail = crate::text_cut::tail_bytes(&guard, 200_000).to_string();
                        *guard = format!("[输出过长，已丢弃前面的部分]\n{tail}");
                    }
                }
                Ok(None) => break,
                Err(_) => break,
            }
        }
    });
}

impl Jobs {
    pub async fn spawn(&self, command: &str, cwd: &std::path::Path) -> anyhow::Result<Arc<JobHandle>> {
        let mut child = spawn_shell(command, cwd)?;

        let pid = child.id().unwrap_or(0);
        let buffer = Arc::new(Mutex::new(String::new()));
        if let Some(stdout) = child.stdout.take() {
            pump(stdout, buffer.clone());
        }
        if let Some(stderr) = child.stderr.take() {
            pump(stderr, buffer.clone());
        }

        let id = format!(
            "job-{}-{}",
            self.seq.fetch_add(1, Ordering::SeqCst) + 1,
            chrono::Utc::now().format("%H%M%S")
        );
        let state = Arc::new(Mutex::new(JobState::Running));
        let handle = Arc::new(JobHandle {
            id: id.clone(),
            command: command.to_string(),
            pid,
            buffer: buffer.clone(),
            state: state.clone(),
            started: Instant::now(),
        });

        self.inner.lock().unwrap().insert(id, handle.clone());

        // 等待进程退出并写状态
        tokio::spawn(async move {
            match child.wait().await {
                Ok(status) => {
                    let code = status.code().unwrap_or(-1);
                    // 给采集任务一点时间把尾巴读完
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    *state.lock().unwrap() = JobState::Exited(code);
                }
                Err(e) => {
                    *state.lock().unwrap() = JobState::Failed(e.to_string());
                }
            }
        });

        Ok(handle)
    }

    pub fn get(&self, id: &str) -> Option<Arc<JobHandle>> {
        self.inner.lock().unwrap().get(id).cloned()
    }

    pub fn list(&self) -> Vec<Arc<JobHandle>> {
        let mut all: Vec<_> = self.inner.lock().unwrap().values().cloned().collect();
        all.sort_by_key(|j| j.started);
        all
    }

    pub async fn wait(&self, id: &str, timeout_ms: u64) -> bool {
        let Some(job) = self.get(id) else {
            return false;
        };
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            if *job.state.lock().unwrap() != JobState::Running {
                // 收尾时再等一小会儿，确保尾部输出到齐
                tokio::time::sleep(Duration::from_millis(60)).await;
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    }

    pub fn kill(&self, id: &str) -> anyhow::Result<()> {
        let job = self.get(id).ok_or_else(|| anyhow!("没有这个 job：{id}"))?;
        if *job.state.lock().unwrap() != JobState::Running {
            bail!("job {id} 已经结束了");
        }
        kill_pid(job.pid)?;
        *job.state.lock().unwrap() = JobState::Exited(-1);
        Ok(())
    }
}

fn spawn_shell(command: &str, cwd: &std::path::Path) -> anyhow::Result<tokio::process::Child> {
    #[cfg(windows)]
    {
        let script = format!(
            "$ErrorActionPreference='Continue'; \
             try {{ [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 }} catch {{}}; \
             $ProgressPreference='SilentlyContinue';\n{command}"
        );
        let build = |program: &str| {
            let mut cmd = Command::new(program);
            cmd.arg("-NoLogo")
                .arg("-NoProfile")
                .arg("-NonInteractive")
                .arg("-Command")
                .arg(&script)
                .current_dir(cwd)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            cmd
        };
        // 优先 PowerShell 7，没装就回落到 Windows PowerShell 5.1
        match build("pwsh").spawn() {
            Ok(child) => Ok(child),
            Err(_) => build("powershell")
                .spawn()
                .map_err(|e| anyhow!("启动 PowerShell 失败：{e}")),
        }
    }
    #[cfg(not(windows))]
    {
        Command::new("sh")
            .arg("-lc")
            .arg(command)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| anyhow!("启动 shell 失败：{e}"))
    }
}

fn kill_pid(pid: u32) -> anyhow::Result<()> {
    if pid == 0 {
        return Ok(());
    }
    #[cfg(windows)]
    {
        std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .output()?;
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .output()?;
    }
    Ok(())
}

fn tail(text: &str, max_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars {
        return text.to_string();
    }
    format!(
        "[只显示尾部 {max_chars} 字符]\n{}",
        chars[chars.len() - max_chars..].iter().collect::<String>()
    )
}

// ---------------------------------------------------------------- 工具入口

pub async fn run_command(input: &Value, ctx: &Ctx<'_>) -> anyhow::Result<ToolOutcome> {
    let command = input
        .get("command")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("缺少 command 参数"))?
        .to_string();
    if command.trim().is_empty() {
        bail!("command 是空的");
    }

    let timeout_ms = input
        .get("timeout_ms")
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
        .unwrap_or(120_000)
        .clamp(1_000, 600_000) as u64;
    let background = input
        .get("background")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let job = ctx.jobs.spawn(&command, &ctx.workspace).await?;

    if background {
        return Ok(ok(format!(
            "已在后台启动：{}\n命令：{}\n用 job output / job wait 取输出",
            job.id,
            tail(&command, 200)
        )));
    }

    let finished = ctx.jobs.wait(&job.id, timeout_ms).await;
    let output = job.buffer.lock().unwrap().clone();
    let state = job.state.lock().unwrap().clone();

    if !finished {
        return Ok(ok(format!(
            "命令仍在运行，已转成后台任务：{}\n等待 {}ms 未结束，用 job wait {} 继续等，或 job kill {} 终止\n\n已有输出：\n{}",
            job.id,
            timeout_ms,
            job.id,
            job.id,
            tail(&output, 4000)
        )));
    }

    let (status_text, success) = match &state {
        JobState::Exited(0) => ("退出码 0".to_string(), true),
        JobState::Exited(code) => (format!("退出码 {code}"), false),
        JobState::Failed(e) => (format!("启动失败：{e}"), false),
        JobState::Running => ("仍在运行".into(), false),
    };

    let body = if output.trim().is_empty() {
        "(没有输出)".to_string()
    } else {
        tail(&output, 30_000)
    };
    Ok(ToolOutcome {
        ok: success,
        output: format!("{status_text}\n\n{body}"),
        truncated: output.chars().count() > 30_000,
        changes: Vec::new(),
    })
}

pub async fn job_tool(input: &Value, ctx: &Ctx<'_>) -> anyhow::Result<ToolOutcome> {
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("缺少 action 参数"))?;
    let id = input.get("id").and_then(Value::as_str).map(str::to_string);

    match action {
        "list" => {
            let all = ctx.jobs.list();
            if all.is_empty() {
                return Ok(ok("没有后台任务"));
            }
            let mut lines = Vec::new();
            for job in all {
                let state = job.state.lock().unwrap().clone();
                let lines_count = job.buffer.lock().unwrap().lines().count();
                lines.push(format!(
                    "{}  [{}]  {}s  {} 行输出  $ {}",
                    job.id,
                    state.label(),
                    job.started.elapsed().as_secs(),
                    lines_count,
                    tail(&job.command, 80)
                ));
            }
            Ok(ok(lines.join("\n")))
        }
        "output" | "wait" | "kill" => {
            let id = id.ok_or_else(|| anyhow!("{action} 需要 id 参数"))?;
            let job = ctx
                .jobs
                .get(&id)
                .ok_or_else(|| anyhow!("没有这个 job：{id}"))?;

            if action == "kill" {
                ctx.jobs.kill(&id)?;
                return Ok(ok(format!("已终止 {id}")));
            }

            if action == "wait" {
                let timeout_ms = input
                    .get("timeout_ms")
                    .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
                    .unwrap_or(60_000)
                    .clamp(1_000, 300_000) as u64;
                let finished = ctx.jobs.wait(&id, timeout_ms).await;
                let state = job.state.lock().unwrap().clone();
                let output = job.buffer.lock().unwrap().clone();
                let head = if finished {
                    format!("{id} 已结束：{}", state.label())
                } else {
                    format!("{id} 仍在运行（已等 {timeout_ms}ms）")
                };
                return Ok(ToolOutcome {
                    ok: matches!(state, JobState::Exited(0)),
                    output: format!("{head}\n\n{}", tail(&output, 30_000)),
                    truncated: true,
                    changes: Vec::new(),
                });
            }

            let state = job.state.lock().unwrap().clone();
            let output = job.buffer.lock().unwrap().clone();
            Ok(ToolOutcome {
                ok: true,
                output: format!("{}  [{}]\n\n{}", id, state.label(), tail(&output, 30_000)),
                truncated: output.chars().count() > 30_000,
                changes: Vec::new(),
            })
        }
        other => bail!("不认识的 action：{other}（可选 list/output/wait/kill）"),
    }
}
