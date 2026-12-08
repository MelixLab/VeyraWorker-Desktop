//! Agent 回合循环：一次用户输入 → 流式模型调用 → 工具批次 → 回填 → 直到没有工具调用。
//!
//! 这里只管循环本身。审批、事件广播、落盘都通过 `AppState` 与 `AppHandle` 走。

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, oneshot};

use crate::provider::{self, ChatRequest, StreamChunk};
use crate::state::{self, AppState, ApprovalDecision};
use crate::tools::{self, Ctx};
use crate::types::*;

pub const EVENT_CHANNEL: &str = "veyra-event";

pub fn emit(app: &AppHandle, event: Event) {
    let _ = app.emit(EVENT_CHANNEL, event);
}

fn system_prompt(settings: &Settings, session: &Session) -> String {
    let mut prompt = String::from(
        "你是 VeyraWorker，一个在本机跑起来的编程 Agent。\n\
         工作方式：\n\
         - 需要看代码就先读：read_file / list_dir / grep / glob。不要凭记忆猜文件内容。\n\
         - 改文件：小改用 edit_file，多处改用 multi_edit，只有整体重写才用 write_file。改完不要重复贴全文。\n\
         - 执行命令用 run_command，Windows 上是 PowerShell。长任务可以用 background=true 走后台 job。\n\
         - 三步以上的活先用 update_plan 建清单，开工标 in_progress，做完立刻标 completed。\n\
         - 信息不足且猜错代价高时，用 ask_user 问清楚，别硬猜。\n\
         - 输出用中文，简洁，讲结论和下一步；引用文件写相对于工作区的路径。\n",
    );
    prompt.push_str(&format!("\n当前工作区：{}\n", session.workspace));
    let extra = settings.system_prompt_extra.trim();
    if !extra.is_empty() {
        prompt.push_str("\n补充要求：\n");
        prompt.push_str(extra);
        prompt.push('\n');
    }
    prompt
}

fn pick_provider(settings: &Settings, session: &Session) -> Option<ProviderConfig> {
    if let Some(id) = &session.provider_id {
        if let Some(p) = settings.providers.iter().find(|p| &p.id == id) {
            return Some(p.clone());
        }
    }
    if let Some(id) = &settings.active_provider {
        if let Some(p) = settings.providers.iter().find(|p| &p.id == id) {
            return Some(p.clone());
        }
    }
    settings.providers.first().cloned()
}

/// 审批判定
fn approval_requirement(mode: ApprovalMode, tool: &str) -> ApprovalNeed {
    if !tools::is_mutating(tool) {
        return ApprovalNeed::NotNeeded;
    }
    match mode {
        ApprovalMode::ReadOnly => ApprovalNeed::Forbidden,
        ApprovalMode::Ask => ApprovalNeed::Ask,
        ApprovalMode::Auto => {
            if tool == "run_command" {
                ApprovalNeed::Ask
            } else {
                ApprovalNeed::NotNeeded
            }
        }
        ApprovalMode::Full => ApprovalNeed::NotNeeded,
    }
}

enum ApprovalNeed {
    NotNeeded,
    Ask,
    Forbidden,
}

async fn request_approval(
    app: &AppHandle,
    state: &Arc<AppState>,
    session_id: &str,
    call_id: &str,
    tool: &str,
    input: &Value,
    diff: Option<String>,
    risk: Option<String>,
) -> ApprovalDecision {
    let (tx, rx) = oneshot::channel();
    state
        .approvals
        .lock()
        .unwrap()
        .insert(call_id.to_string(), tx);

    emit(
        app,
        Event::ApprovalRequired {
            session_id: session_id.to_string(),
            call_id: call_id.to_string(),
            tool: tool.to_string(),
            input: input.clone(),
            diff,
            risk,
        },
    );

    match tokio::time::timeout(Duration::from_secs(900), rx).await {
        Ok(Ok(decision)) => decision,
        _ => {
            state.approvals.lock().unwrap().remove(call_id);
            ApprovalDecision {
                approved: false,
                feedback: Some("审批超时，按拒绝处理".into()),
                always: false,
            }
        }
    }
}

/// 命令风险提示：只做提示，不改变审批结果
fn command_risk(command: &str) -> Option<String> {
    let lower = command.to_lowercase();
    let patterns = [
        ("remove-item", "删除文件"),
        ("del ", "删除文件"),
        ("rmdir", "删除目录"),
        ("format-volume", "格式化磁盘"),
        ("git reset --hard", "丢弃未提交改动"),
        ("git clean", "清理未跟踪文件"),
        ("git push --force", "强推远端分支"),
        ("set-executionpolicy", "修改执行策略"),
        ("invoke-expression", "动态执行字符串"),
        ("iex", "动态执行字符串"),
    ];
    for (needle, label) in patterns {
        if lower.contains(needle) {
            return Some(label.to_string());
        }
    }
    None
}

fn summarize_title(text: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    let trimmed: String = line.chars().take(28).collect();
    if trimmed.is_empty() {
        "新会话".into()
    } else {
        trimmed
    }
}

// ---------------------------------------------------------------- 回合

pub async fn run_turn(app: AppHandle, state: Arc<AppState>, session_id: String, user_text: String) {
    let started = Instant::now();
    let turn_id = uuid::Uuid::new_v4().to_string();
    let mut files: Vec<TurnFileStat> = Vec::new();
    let mut abort_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));

    // 标记本轮可中断
    {
        let mut running = state.running.lock().unwrap();
        if running.contains_key(&session_id) {
            emit(
                &app,
                Event::Error {
                    session_id,
                    message: "这一轮还在跑，等它结束或者先中止".into(),
                },
            );
            return;
        }
        running.insert(session_id.clone(), abort_flag.clone());
    }

    let result = run_turn_inner(
        &app,
        &state,
        &session_id,
        &user_text,
        &turn_id,
        &mut files,
        &mut abort_flag,
        started,
    )
    .await;

    state.running.lock().unwrap().remove(&session_id);

    match result {
        Ok(()) => {
            emit(
                &app,
                Event::TurnComplete {
                    session_id: session_id.clone(),
                    status: "completed".into(),
                    turn_id,
                    duration_ms: started.elapsed().as_millis() as u64,
                    files,
                },
            );
        }
        Err(err) => {
            let aborted = abort_flag.load(Ordering::SeqCst);
            emit(
                &app,
                Event::Error {
                    session_id: session_id.clone(),
                    message: err.to_string(),
                },
            );
            emit(
                &app,
                Event::TurnComplete {
                    session_id: session_id.clone(),
                    status: if aborted { "aborted" } else { "failed" }.into(),
                    turn_id,
                    duration_ms: started.elapsed().as_millis() as u64,
                    files,
                },
            );
        }
    }
    let _ = state::persist(&state, &session_id);
}

#[allow(clippy::too_many_arguments)]
async fn run_turn_inner(
    app: &AppHandle,
    state: &Arc<AppState>,
    session_id: &str,
    user_text: &str,
    _turn_id: &str,
    files: &mut Vec<TurnFileStat>,
    abort: &mut Arc<std::sync::atomic::AtomicBool>,
    started: Instant,
) -> anyhow::Result<()> {
    let settings = state.settings.lock().unwrap().clone();
    let mut session = state
        .session(session_id)
        .ok_or_else(|| anyhow!("会话不存在：{session_id}"))?;

    let provider_cfg = pick_provider(&settings, &session)
        .ok_or_else(|| anyhow!("还没配置模型服务商 —— 去右上角设置里加一个"))?;

    // 用户消息入列
    session.messages.push(Msg::text(Role::User, user_text));
    if session.messages.len() <= 1 || session.title == "新会话" {
        session.title = summarize_title(user_text);
        emit(
            app,
            Event::SessionTitle {
                session_id: session_id.to_string(),
                title: session.title.clone(),
            },
        );
    }
    session.updated_at = now();
    state.put_session(session.clone());
    let _ = state::persist(state, session_id);

    emit(
        app,
        Event::MessageStart {
            session_id: session_id.to_string(),
            text: user_text.to_string(),
        },
    );

    let tools = tools::schemas();
    let max_rounds = settings.max_tool_rounds.max(1);

    for round in 0..max_rounds {
        if abort.load(Ordering::SeqCst) {
            bail!("已被用户中止");
        }

        let system = system_prompt(&settings, &session);
        let req = ChatRequest {
            system,
            messages: session.messages.clone(),
            tools: tools.clone(),
            max_tokens: provider_cfg.max_tokens,
        };

        let (tx, mut rx) = mpsc::unbounded_channel::<StreamChunk>();
        let app_for_stream = app.clone();
        let sid = session_id.to_string();
        let pump = tokio::spawn(async move {
            let mut out = (String::new(), String::new(), Vec::<(String, String, Value)>::new(), Usage::default());
            while let Some(chunk) = rx.recv().await {
                match chunk {
                    StreamChunk::Text(t) => {
                        out.0.push_str(&t);
                        emit(
                            &app_for_stream,
                            Event::AssistantDelta {
                                session_id: sid.clone(),
                                delta: t,
                            },
                        );
                    }
                    StreamChunk::Thinking(t) => {
                        out.1.push_str(&t);
                        emit(
                            &app_for_stream,
                            Event::ThinkingDelta {
                                session_id: sid.clone(),
                                delta: t,
                            },
                        );
                    }
                    StreamChunk::ToolUse { id, name, input } => out.2.push((id, name, input)),
                    StreamChunk::Usage(u) => out.3 = u,
                }
            }
            out
        });

        let stream_result = provider::stream(&provider_cfg, req, tx).await;
        let (text, thinking, calls, usage) = pump.await.unwrap_or_default();

        if let Err(err) = stream_result {
            return Err(err);
        }

        // 用量
        if usage.input + usage.output > 0 {
            let mut totals = session.usage.clone();
            totals.input += usage.input;
            totals.output += usage.output;
            totals.cache_read += usage.cache_read;
            totals.cache_write += usage.cache_write;
            totals.requests += 1;
            session.usage = totals;

            emit(
                app,
                Event::Usage {
                    session_id: session_id.to_string(),
                    round_id: format!("{round}"),
                    is_final: true,
                    model: provider_cfg.model.clone(),
                    input_tokens: usage.input,
                    output_tokens: usage.output,
                    cache_read_tokens: usage.cache_read,
                    cache_write_tokens: usage.cache_write,
                },
            );
        }

        emit(
            app,
            Event::MessageComplete {
                session_id: session_id.to_string(),
                text: text.clone(),
                thinking: (!thinking.is_empty()).then(|| thinking.clone()),
                thinking_ms: started.elapsed().as_millis() as u64,
            },
        );

        // 助手消息落库
        let mut blocks: Vec<Block> = Vec::new();
        if !text.is_empty() {
            blocks.push(Block::Text { text: text.clone() });
        }
        for (id, name, input) in &calls {
            blocks.push(Block::ToolUse {
                id: id.clone(),
                name: name.clone(),
                input: input.clone(),
            });
        }
        if !blocks.is_empty() {
            session.messages.push(Msg {
                id: uuid::Uuid::new_v4().to_string(),
                role: Role::Assistant,
                blocks,
                at: now(),
            });
        }

        if calls.is_empty() {
            break;
        }

        // 工具批次
        let mut result_blocks: Vec<Block> = Vec::new();
        for (call_id, tool_name, input) in calls {
            if abort.load(Ordering::SeqCst) {
                bail!("已被用户中止");
            }
            emit(
                app,
                Event::ToolStarted {
                    session_id: session_id.to_string(),
                    call_id: call_id.clone(),
                    tool: tool_name.clone(),
                    input: input.clone(),
                },
            );

            let outcome = handle_tool(
                app,
                state,
                &session,
                session_id,
                &call_id,
                &tool_name,
                &input,
                &settings,
                files,
            )
            .await;

            emit(
                app,
                Event::ToolOutput {
                    session_id: session_id.to_string(),
                    call_id: call_id.clone(),
                    output: outcome.output.clone(),
                    truncated: outcome.truncated,
                },
            );
            emit(
                app,
                Event::ToolFinished {
                    session_id: session_id.to_string(),
                    call_id: call_id.clone(),
                    ok: outcome.ok,
                },
            );

            result_blocks.push(Block::ToolResult {
                id: call_id,
                name: tool_name,
                ok: outcome.ok,
                output: outcome.output,
                truncated: outcome.truncated,
            });
        }

        session.messages.push(Msg {
            id: uuid::Uuid::new_v4().to_string(),
            role: Role::Tool,
            blocks: result_blocks,
            at: now(),
        });

        session.updated_at = now();
        state.put_session(session.clone());
        let _ = state::persist(state, session_id);
    }

    session.updated_at = now();
    state.put_session(session);
    let _ = state::persist(state, session_id);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn handle_tool(
    app: &AppHandle,
    state: &Arc<AppState>,
    session: &Session,
    session_id: &str,
    call_id: &str,
    tool_name: &str,
    input: &Value,
    settings: &Settings,
    files: &mut Vec<TurnFileStat>,
) -> ToolOutcome {
    // 1) 不需要落盘的工具，在这里特判
    match tool_name {
        "update_plan" => {
            let steps: Vec<PlanStep> = input
                .get("steps")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|s| {
                            Some(PlanStep {
                                title: s.get("title")?.as_str()?.to_string(),
                                status: s
                                    .get("status")
                                    .and_then(Value::as_str)
                                    .unwrap_or("pending")
                                    .to_string(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let explanation = input
                .get("explanation")
                .and_then(Value::as_str)
                .map(str::to_string);

            state.mutate_session(session_id, |s| s.plan = steps.clone());
            let _ = state::persist(state, session_id);
            emit(
                app,
                Event::PlanUpdated {
                    session_id: session_id.to_string(),
                    steps: steps.clone(),
                    explanation,
                },
            );
            let done = steps.iter().filter(|s| s.status == "completed").count();
            return ToolOutcome {
                ok: true,
                output: format!("清单已更新：{done}/{} 完成", steps.len()),
                truncated: false,
                changes: Vec::new(),
            };
        }
        "context_status" => {
            let chars: usize = session
                .messages
                .iter()
                .flat_map(|m| &m.blocks)
                .map(|b| match b {
                    Block::Text { text } => text.chars().count(),
                    Block::Thinking { text } => text.chars().count(),
                    Block::ToolUse { input, .. } => input.to_string().chars().count(),
                    Block::ToolResult { output, .. } => output.chars().count(),
                })
                .sum();
            let provider_cfg = pick_provider(settings, session);
            let window = provider_cfg.map(|p| p.context_window).unwrap_or(200_000);
            let approx_tokens = chars / 3;
            return ToolOutcome {
                ok: true,
                output: format!(
                    "消息 {} 条，约 {chars} 字符 ≈ {approx_tokens} tokens\n上下文窗口 {window}，剩余约 {}",
                    session.messages.len(),
                    window.saturating_sub(approx_tokens as u32)
                ),
                truncated: false,
                changes: Vec::new(),
            };
        }
        "ask_user" => {
            let questions: Vec<AskQuestion> = input
                .get("questions")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|q| {
                            Some(AskQuestion {
                                question: q.get("question")?.as_str()?.to_string(),
                                header: q.get("header").and_then(Value::as_str).map(str::to_string),
                                multi_select: q
                                    .get("multiSelect")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false),
                                options: q
                                    .get("options")
                                    .and_then(Value::as_array)
                                    .map(|opts| {
                                        opts.iter()
                                            .filter_map(|o| {
                                                Some(AskOption {
                                                    label: o.get("label")?.as_str()?.to_string(),
                                                    description: o
                                                        .get("description")
                                                        .and_then(Value::as_str)
                                                        .map(str::to_string),
                                                })
                                            })
                                            .collect()
                                    })
                                    .unwrap_or_default(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();

            let (tx, rx) = oneshot::channel();
            state.asks.lock().unwrap().insert(call_id.to_string(), tx);
            emit(
                app,
                Event::AskUser {
                    session_id: session_id.to_string(),
                    call_id: call_id.to_string(),
                    questions,
                },
            );

            return match tokio::time::timeout(Duration::from_secs(900), rx).await {
                Ok(Ok(answers)) => ToolOutcome {
                    ok: true,
                    output: format!("用户回答：\n{}", answers.join("\n")),
                    truncated: false,
                    changes: Vec::new(),
                },
                _ => {
                    state.asks.lock().unwrap().remove(call_id);
                    ToolOutcome {
                        ok: false,
                        output: "用户没有回答（超时）".into(),
                        truncated: false,
                        changes: Vec::new(),
                    }
                }
            };
        }
        _ => {}
    }

    // 2) 审批
    match approval_requirement(session.approval, tool_name) {
        ApprovalNeed::Forbidden => {
            return ToolOutcome {
                ok: false,
                output: "当前是只读模式，写文件和执行命令都被拦下了。需要改动就让用户切到 ask/auto/full。".into(),
                truncated: false,
                changes: Vec::new(),
            };
        }
        ApprovalNeed::Ask => {
            let diff = tools::fs_ops::preview_diff(&session.workspace, tool_name, input);
            let risk = if tool_name == "run_command" {
                input
                    .get("command")
                    .and_then(Value::as_str)
                    .and_then(command_risk)
            } else {
                None
            };

            let decision = request_approval(
                app,
                state,
                session_id,
                call_id,
                tool_name,
                input,
                diff,
                risk,
            )
            .await;

            emit(
                app,
                Event::ApprovalResolved {
                    session_id: session_id.to_string(),
                    call_id: call_id.to_string(),
                    approved: decision.approved,
                    by: "user".into(),
                    feedback: decision.feedback.clone(),
                },
            );

            if !decision.approved {
                let reason = decision
                    .feedback
                    .unwrap_or_else(|| "用户拒绝了这次操作".into());
                return ToolOutcome {
                    ok: false,
                    output: format!("操作被用户拒绝：{reason}。别重试同样的调用，换思路或者先问清楚。"),
                    truncated: false,
                    changes: Vec::new(),
                };
            }
        }
        ApprovalNeed::NotNeeded => {}
    }

    // 3) 真正执行
    let ctx = Ctx {
        workspace: std::path::PathBuf::from(&session.workspace),
        session_id: session_id.to_string(),
        call_id: call_id.to_string(),
        jobs: &state.jobs,
    };
    let outcome = tools::execute(tool_name, input, &ctx).await;

    for change in &outcome.changes {
        emit(
            app,
            Event::FileChanged {
                session_id: session_id.to_string(),
                call_id: Some(call_id.to_string()),
                path: change.path.clone(),
                operation: change.operation.clone(),
                added: change.added,
                removed: change.removed,
            },
        );
        files.push(TurnFileStat {
            path: change.path.clone(),
            added: change.added,
            removed: change.removed,
        });
    }

    outcome
}