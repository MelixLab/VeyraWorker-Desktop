//! OpenAI Chat Completions 协议（兼容 DeepSeek / Kimi / 通义 / OpenRouter 等）。

use anyhow::anyhow;
use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedSender;

use super::{client, endpoint, ensure_ok, openai_tools, read_sse, ChatRequest, StreamChunk};
use crate::types::{Block, Msg, ProviderConfig, Role, Usage};

fn build_messages(system: &str, messages: &[Msg]) -> Vec<Value> {
    let mut out = Vec::new();
    if !system.is_empty() {
        out.push(json!({ "role": "system", "content": system }));
    }

    for m in messages {
        match m.role {
            Role::User => {
                let text = m.plain_text();
                if !text.is_empty() {
                    out.push(json!({ "role": "user", "content": text }));
                }
            }
            Role::Assistant => {
                let mut text = String::new();
                let mut calls = Vec::new();
                for b in &m.blocks {
                    match b {
                        Block::Text { text: t } => text.push_str(t),
                        Block::ToolUse { id, name, input } => calls.push(json!({
                            "id": id,
                            "type": "function",
                            "function": {
                                "name": name,
                                "arguments": input.to_string(),
                            }
                        })),
                        _ => {}
                    }
                }
                if text.is_empty() && calls.is_empty() {
                    continue;
                }
                let mut msg = json!({ "role": "assistant" });
                msg["content"] = if text.is_empty() { Value::Null } else { json!(text) };
                if !calls.is_empty() {
                    msg["tool_calls"] = json!(calls);
                }
                out.push(msg);
            }
            Role::Tool => {
                for b in &m.blocks {
                    if let Block::ToolResult {
                        id,
                        ok,
                        output,
                        ..
                    } = b
                    {
                        let prefix = if *ok { "" } else { "[工具失败] " };
                        out.push(json!({
                            "role": "tool",
                            "tool_call_id": id,
                            "content": format!("{prefix}{output}"),
                        }));
                    }
                }
            }
        }
    }
    out
}

pub async fn stream(
    cfg: &ProviderConfig,
    req: ChatRequest,
    tx: UnboundedSender<StreamChunk>,
) -> anyhow::Result<()> {
    let url = endpoint(&cfg.base_url, "/v1/chat/completions");

    let mut body = json!({
        "model": cfg.model,
        "messages": build_messages(&req.system, &req.messages),
        "stream": true,
        "stream_options": { "include_usage": true },
        "max_tokens": req.max_tokens,
    });
    if !req.tools.is_empty() {
        body["tools"] = json!(openai_tools(&req.tools));
    }
    if let Some(temp) = cfg.temperature {
        body["temperature"] = json!(temp);
    }
    if let Some(effort) = cfg.reasoning.as_deref() {
        if matches!(effort, "low" | "medium" | "high") {
            body["reasoning_effort"] = json!(effort);
        }
    }

    let resp = client()
        .post(&url)
        .header("authorization", format!("Bearer {}", cfg.api_key))
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .json(&body)
        .send()
        .await
        .map_err(|e| anyhow!("请求 {url} 失败：{e}"))?;
    let resp = ensure_ok(resp).await?;

    struct ToolBuf {
        id: String,
        name: String,
        args: String,
    }
    let mut tools: Vec<ToolBuf> = Vec::new();
    let mut usage = Usage::default();
    let mut fail: Option<String> = None;

    read_sse(resp, |_event, data| {
        let v: Value = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(_) => return Ok(()),
        };

        if let Some(err) = v.get("error") {
            fail = Some(
                err.get("message")
                    .and_then(|x| x.as_str())
                    .unwrap_or("OpenAI 流式错误")
                    .to_string(),
            );
            return Ok(());
        }

        if let Some(u) = v.get("usage").filter(|u| u.is_object()) {
            usage.input = u.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0);
            usage.output = u
                .get("completion_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            usage.cache_read = u
                .pointer("/prompt_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
        }

        let Some(choice) = v.pointer("/choices/0") else {
            return Ok(());
        };
        let delta = &choice["delta"];

        if let Some(t) = delta.get("reasoning_content").and_then(|x| x.as_str()) {
            if !t.is_empty() {
                let _ = tx.send(StreamChunk::Thinking(t.to_string()));
            }
        } else if let Some(t) = delta.get("reasoning").and_then(|x| x.as_str()) {
            if !t.is_empty() {
                let _ = tx.send(StreamChunk::Thinking(t.to_string()));
            }
        }
        if let Some(t) = delta.get("content").and_then(|x| x.as_str()) {
            if !t.is_empty() {
                let _ = tx.send(StreamChunk::Text(t.to_string()));
            }
        }

        if let Some(calls) = delta.get("tool_calls").and_then(|x| x.as_array()) {
            for call in calls {
                let index = call.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                while tools.len() <= index {
                    tools.push(ToolBuf {
                        id: String::new(),
                        name: String::new(),
                        args: String::new(),
                    });
                }
                let slot = &mut tools[index];
                if let Some(id) = call.get("id").and_then(|x| x.as_str()) {
                    if !id.is_empty() {
                        slot.id = id.to_string();
                    }
                }
                if let Some(name) = call.pointer("/function/name").and_then(|x| x.as_str()) {
                    if !name.is_empty() {
                        slot.name = name.to_string();
                    }
                }
                if let Some(args) = call.pointer("/function/arguments").and_then(|x| x.as_str()) {
                    slot.args.push_str(args);
                }
            }
        }
        Ok(())
    })
    .await?;

    if let Some(msg) = fail {
        anyhow::bail!(msg);
    }

    for (i, buf) in tools.into_iter().enumerate() {
        if buf.name.is_empty() {
            continue;
        }
        let input: Value = if buf.args.trim().is_empty() {
            json!({})
        } else {
            match serde_json::from_str(&buf.args) {
                Ok(v) => v,
                Err(_) => json!({ "__raw": buf.args }),
            }
        };
        let id = if buf.id.is_empty() {
            format!("call_{i}")
        } else {
            buf.id
        };
        let _ = tx.send(StreamChunk::ToolUse {
            id,
            name: buf.name,
            input,
        });
    }

    let _ = tx.send(StreamChunk::Usage(usage));
    Ok(())
}
