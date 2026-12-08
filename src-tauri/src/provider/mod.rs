//! 模型协议层：一份内部消息模型，三个出口。
//!
//! - `anthropic` → `POST {base}/v1/messages`
//! - `openai_chat` → `POST {base}/v1/chat/completions`
//! - `openai_responses` → `POST {base}/v1/responses`
//!
//! 三者的流式增量统一收敛成 [`StreamChunk`]，上层 agent 循环不关心协议差异。

pub mod anthropic;
pub mod openai_chat;
pub mod openai_responses;

use anyhow::{anyhow, bail};
use futures_util::StreamExt;
use tokio::sync::mpsc::UnboundedSender;

use crate::types::{Msg, Protocol, ProviderConfig, ToolSchema, Usage};

/// 流式增量
#[derive(Debug, Clone)]
pub enum StreamChunk {
    Text(String),
    Thinking(String),
    ToolUse {
        id: String,
        name: String,
        input: serde_json::Value,
    },
    Usage(Usage),
}

/// 一次模型调用的入参（与协议无关）
pub struct ChatRequest {
    pub system: String,
    pub messages: Vec<Msg>,
    pub tools: Vec<ToolSchema>,
    pub max_tokens: u32,
}

/// 按协议分派。阻塞到流结束；增量通过 `tx` 推给调用方。
pub async fn stream(
    cfg: &ProviderConfig,
    req: ChatRequest,
    tx: UnboundedSender<StreamChunk>,
) -> anyhow::Result<()> {
    if cfg.api_key.trim().is_empty() {
        bail!("服务商「{}」还没填 API Key，去设置里补一下", cfg.name);
    }
    match cfg.protocol {
        Protocol::Anthropic => anthropic::stream(cfg, req, tx).await,
        Protocol::OpenAiChat => openai_chat::stream(cfg, req, tx).await,
        Protocol::OpenAiResponses => openai_responses::stream(cfg, req, tx).await,
    }
}

// ---------------------------------------------------------------- URL 与鉴权

/// 拼接端点：base 可能已经带 `/v1`，也可能指向 `/anthropic` 这类前缀。
pub fn endpoint(base: &str, suffix: &str) -> String {
    let base = base.trim_end_matches('/');
    if base.ends_with(suffix) {
        return base.to_string();
    }
    if let Some(stripped) = suffix.strip_prefix("/v1") {
        if base.ends_with("/v1") || base.ends_with("/v1beta") {
            return format!("{base}{stripped}");
        }
    }
    format!("{base}{suffix}")
}

pub fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent("VeyraWorker/2.0 (Tauri)")
        .connect_timeout(std::time::Duration::from_secs(20))
        // 长思考不说话时不要让 read timeout 掐断
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .unwrap_or_default()
}

// ---------------------------------------------------------------- SSE

/// 逐事件读取 text/event-stream。`on_event(event_name, data)`。
pub async fn read_sse<F>(resp: reqwest::Response, mut on_event: F) -> anyhow::Result<()>
where
    F: FnMut(&str, &str) -> anyhow::Result<()>,
{
    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        buf.push_str(&String::from_utf8_lossy(&chunk));

        loop {
            // 事件以空行分隔，兼容 \r\n\r\n
            let Some(idx) = find_separator(&buf) else { break };
            let (raw, rest) = buf.split_at(idx);
            let raw = raw.replace("\r\n", "\n");
            let rest_len = if buf[idx..].starts_with("\r\n\r\n") { 4 } else { 2 };
            buf = rest[rest_len..].to_string();

            let mut name = String::new();
            let mut data = Vec::new();
            for line in raw.lines() {
                if let Some(rest) = line.strip_prefix("event:") {
                    name = rest.trim().to_string();
                } else if let Some(rest) = line.strip_prefix("data:") {
                    data.push(rest.trim_start().to_string());
                }
            }
            if data.is_empty() {
                continue;
            }
            let joined = data.join("\n");
            if joined == "[DONE]" {
                continue;
            }
            on_event(&name, &joined)?;
        }
    }
    Ok(())
}

fn find_separator(buf: &str) -> Option<usize> {
    let a = buf.find("\n\n");
    let b = buf.find("\r\n\r\n");
    match (a, b) {
        (Some(x), Some(y)) => Some(x.min(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

/// 非 2xx：把响应体读出来当错误信息，别把 JSON 当 SSE 解析。
pub async fn ensure_ok(resp: reqwest::Response) -> anyhow::Result<reqwest::Response> {
    if resp.status().is_success() {
        return Ok(resp);
    }
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    let detail = extract_error_message(&body).unwrap_or_else(|| body.chars().take(600).collect());
    Err(anyhow!("服务商返回 {status}：{detail}"))
}

fn extract_error_message(body: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    for ptr in ["/error/message", "/error/msg", "/message", "/error"] {
        if let Some(s) = v.pointer(ptr).and_then(|x| x.as_str()) {
            return Some(s.to_string());
        }
    }
    None
}

/// 工具 schema 的 Anthropic 形态
pub fn anthropic_tools(tools: &[ToolSchema]) -> Vec<serde_json::Value> {
    tools
        .iter()
        .map(|t| {
            serde_json::json!({
                "name": t.name,
                "description": t.description,
                "input_schema": t.parameters,
            })
        })
        .collect()
}

/// 工具 schema 的 OpenAI 形态
pub fn openai_tools(tools: &[ToolSchema]) -> Vec<serde_json::Value> {
    tools
        .iter()
        .map(|t| {
            serde_json::json!({
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.parameters,
                }
            })
        })
        .collect()
}

/// 思考档位 → Anthropic thinking budget
pub fn anthropic_thinking(reasoning: Option<&str>) -> Option<u32> {
    match reasoning {
        Some("low") => Some(2048),
        Some("medium") => Some(8192),
        Some("high") => Some(16384),
        _ => None,
    }
}
