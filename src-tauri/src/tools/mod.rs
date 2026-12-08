//! 工具层：schema 声明与执行分派。
//!
//! 约定：
//! - 所有路径都相对工作区解析，越界一律拒绝；
//! - 写类工具返回 `changes`，上层据此累计「本回合改了哪些文件」；
//! - 输出超过 60k 字符时截断（保留头 + 尾），并标记 `truncated`。

pub mod fs_ops;
pub mod shell;

use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use crate::types::{FileChange, ToolOutcome, ToolSchema};
use shell::Jobs;

/// 单次工具调用的上下文
pub struct Ctx<'a> {
    pub workspace: PathBuf,
    pub session_id: String,
    pub call_id: String,
    pub jobs: &'a Jobs,
}

pub const MAX_OUTPUT_CHARS: usize = 60_000;

pub fn schemas() -> Vec<ToolSchema> {
    vec![
        ToolSchema {
            name: "list_dir".into(),
            description: "列出目录里的文件与子目录；自动跳过 node_modules/.git/target 等重型目录。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "相对工作区的路径，缺省为根目录" }
                },
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "read_file".into(),
            description: "读取 UTF-8 文本文件，默认 400 行；返回值带行号前缀，并提示下一次的 offset。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "相对工作区的路径" },
                    "offset": { "type": "integer", "description": "起始行，1 基" },
                    "limit": { "type": "integer", "description": "最多读取行数" }
                },
                "required": ["path"],
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "write_file".into(),
            description: "创建或整体覆写文件。已存在的文件优先用 edit_file/multi_edit（更省 token）。需要审批。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "相对工作区的路径" },
                    "content": { "type": "string", "description": "完整的文件内容" }
                },
                "required": ["path", "content"],
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "edit_file".into(),
            description: "把文件里的 oldString 替换成 newString。容忍 CRLF/LF 与行号前缀漂移；多处匹配且未开 replaceAll 时报错。需要审批。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "相对工作区的路径" },
                    "oldString": { "type": "string", "description": "要被替换的原文" },
                    "newString": { "type": "string", "description": "替换后的文本" },
                    "replaceAll": { "type": "boolean", "description": "替换全部出现处，默认 false" }
                },
                "required": ["path", "oldString", "newString"],
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "multi_edit".into(),
            description: "一次调用应用多处编辑（可跨文件）：一次审批、一次往返。任一编辑失败则整体不写盘。需要审批。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "edits 里没有 path 时的默认目标" },
                    "edits": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "oldString": { "type": "string" },
                                "newString": { "type": "string" },
                                "replaceAll": { "type": "boolean" }
                            },
                            "required": ["oldString", "newString"],
                            "additionalProperties": false
                        }
                    }
                },
                "required": ["edits"],
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "glob".into(),
            description: "按 glob 匹配文件路径，不读内容。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "相对工作区的 glob，如 src/**/*.rs" },
                    "path": { "type": "string", "description": "搜索起点，缺省为工作区根" },
                    "maxResults": { "type": "integer", "description": "最多返回条数，默认 100，上限 500" }
                },
                "required": ["pattern"],
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "grep".into(),
            description: "按正则搜索文件内容，返回 路径:行号: 内容。自动跳过 .git/node_modules/target。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "正则；fixed=true 时按字面量" },
                    "path": { "type": "string", "description": "搜索起点，缺省为工作区根" },
                    "fixed": { "type": "boolean", "description": "按字面量匹配" },
                    "caseSensitive": { "type": "boolean", "description": "区分大小写，默认 true" },
                    "contextLines": { "type": "integer", "description": "上下文行数 0-10" },
                    "maxResults": { "type": "integer", "description": "最多命中数，默认 100，上限 500" }
                },
                "required": ["pattern"],
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "run_command".into(),
            description: "执行 PowerShell 命令并收集输出。退出码非 0 视为失败。超时不会杀掉命令——转成后台任务并返回 job id，用 job wait 继续等。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "要执行的 PowerShell 命令" },
                    "background": { "type": "boolean", "description": "直接在后台任务里跑并立即返回 job id" },
                    "timeout_ms": { "type": "number", "description": "前台等待时长，1000-600000，默认 120000" }
                },
                "required": ["command"],
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "job".into(),
            description: "管理后台任务：list 列出、output 取输出、wait 等结束或超时、kill 终止。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "output", "wait", "kill"], "description": "操作" },
                    "id": { "type": "string", "description": "job id（output/wait/kill 必填）" },
                    "timeout_ms": { "type": "number", "description": "wait 的等待时长，1000-300000，默认 60000" }
                },
                "required": ["action"],
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "update_plan".into(),
            description: "更新任务清单：3 步以上的工作先建清单，开始时置 in_progress，做完立刻 completed。这是用户唯一的进度视图。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "steps": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": { "type": "string" },
                                "status": { "type": "string", "enum": ["pending", "in_progress", "completed", "cancelled"] }
                            },
                            "required": ["title", "status"],
                            "additionalProperties": false
                        }
                    },
                    "explanation": { "type": "string", "description": "一句话说明当前状态" }
                },
                "required": ["steps"],
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "ask_user".into(),
            description: "向用户提出澄清问题并挂起当前回合，等用户选择或作答（答案作为工具结果返回）。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "questions": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "question": { "type": "string" },
                                "header": { "type": "string" },
                                "multiSelect": { "type": "boolean" },
                                "options": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": { "type": "string" },
                                            "description": { "type": "string" }
                                        },
                                        "required": ["label"],
                                        "additionalProperties": false
                                    }
                                }
                            },
                            "required": ["question"],
                            "additionalProperties": false
                        }
                    }
                },
                "required": ["questions"],
                "additionalProperties": false
            }),
        },
        ToolSchema {
            name: "context_status".into(),
            description: "查看当前上下文用量估计（消息条数、字符数、粗略 token 数）。".into(),
            parameters: json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        },
    ]
}

/// 这些工具会改磁盘或执行命令，需要走审批
pub fn is_mutating(name: &str) -> bool {
    matches!(name, "write_file" | "edit_file" | "multi_edit" | "run_command")
}

pub fn is_read_only(name: &str) -> bool {
    matches!(
        name,
        "list_dir" | "read_file" | "glob" | "grep" | "context_status" | "job"
    )
}

/// 把工作区相对路径解析成绝对路径，越界直接拒绝。
pub fn resolve(workspace: &Path, raw: &str) -> anyhow::Result<PathBuf> {
    let raw = raw.trim();
    let candidate = if raw.is_empty() || raw == "." {
        workspace.to_path_buf()
    } else {
        let p = Path::new(raw);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            workspace.join(p)
        }
    };

    // 逻辑归一化，去掉 .. 与 .
    let mut normalized = PathBuf::new();
    for comp in candidate.components() {
        match comp {
            Component::ParentDir => {
                normalized.pop();
            }
            Component::CurDir => {}
            other => normalized.push(other.as_os_str()),
        }
    }

    let ws = normalize_ws(workspace);
    if !normalized.starts_with(&ws) {
        anyhow::bail!("路径越界：{raw} 不在工作区内（{})", ws.display());
    }
    Ok(normalized)
}

fn normalize_ws(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// 相对工作区的显示路径
pub fn rel(workspace: &Path, path: &Path) -> String {
    path.strip_prefix(workspace)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

pub fn truncate_output(mut text: String) -> (String, bool) {
    if text.chars().count() <= MAX_OUTPUT_CHARS {
        return (text, false);
    }
    let chars: Vec<char> = text.chars().collect();
    let head: String = chars[..MAX_OUTPUT_CHARS / 2].iter().collect();
    let tail: String = chars[chars.len() - MAX_OUTPUT_CHARS / 2..].iter().collect();
    text = format!(
        "{head}\n\n...[输出过长，已截断 {} 字符]...\n\n{tail}",
        chars.len() - MAX_OUTPUT_CHARS
    );
    (text, true)
}

pub fn change(path: String, operation: &str, added: i64, removed: i64) -> FileChange {
    FileChange {
        path,
        operation: operation.to_string(),
        added,
        removed,
    }
}

pub fn ok(output: impl Into<String>) -> ToolOutcome {
    let (output, truncated) = truncate_output(output.into());
    ToolOutcome {
        ok: true,
        output,
        truncated,
        changes: Vec::new(),
    }
}

pub fn fail(output: impl Into<String>) -> ToolOutcome {
    let (output, truncated) = truncate_output(output.into());
    ToolOutcome {
        ok: false,
        output,
        truncated,
        changes: Vec::new(),
    }
}

/// 执行一个工具。`update_plan` / `ask_user` 由 agent 层特判，不走这里。
pub async fn execute(name: &str, input: &Value, ctx: &Ctx<'_>) -> ToolOutcome {
    let result = match name {
        "list_dir" => fs_ops::list_dir(input, ctx).await,
        "read_file" => fs_ops::read_file(input, ctx).await,
        "write_file" => fs_ops::write_file(input, ctx).await,
        "edit_file" => fs_ops::edit_file(input, ctx).await,
        "multi_edit" => fs_ops::multi_edit(input, ctx).await,
        "glob" => fs_ops::glob(input, ctx).await,
        "grep" => fs_ops::grep(input, ctx).await,
        "run_command" => shell::run_command(input, ctx).await,
        "job" => shell::job_tool(input, ctx).await,
        other => Err(anyhow::anyhow!("未知工具：{other}")),
    };
    result.unwrap_or_else(|err| fail(format!("{name} 执行失败：{err}")))
}
