//! Anthropic Messages 协议。

use anyhow::{anyhow, bail};
use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedSender;

use super::{
    anthropic_thinking, anthropic_tools, client, endpoint, ensure_ok, read_sse, ChatRequest,
    StreamChunk,
};
use crate::types::{Block, Msg, ProviderConfig, Role, Usage};

/// 内部消息 → Anthropic messages（同角色合并，tool_result 走 user 角色）
fn build_messages(messages: &[Msg]) -> Vec<Value> {
    let mut out: Vec<(String, Vec<Value>)> = Vec::new();

    for m in messages {
        let (role, blocks) = match m.role {
            Role::User => {
                let mut content = Vec::new();
                for b in &m.blocks {
                    if let Block::Text { text } = b {
                        if !text.is_empty() {
                            content.push(json!({ "type": "text", "text": text }));
                        }
                    }
                }
                if content.is_empty() {
                    continue;
                }
                ("user", content)
            }
            Role::Assistant => {
                let mut content = Vec::new();
                for b in &m.blocks {
                    match b {
                        Block::Text { text } if !text.is_empty() => {
                            content.push(json!({ "type": "text", "text": text }))
                        }
                        Block::ToolUse { id, name, input } => content.push(json!({
                            "type": "tool_use",
                            "id": id,
                            "name": name,
                            "input": input,
                        })),
                        _ => {}
                    }
                }
                if content.is_empty() {
                    continue;
                }
                ("assistant", content)
            }
            Role::Tool => {
                let mut content = Vec::new();
                for b in &m.blocks {
                    if let Block::ToolResult {
                        id,
                        ok,
                        output,
                        ..
                    } = b
                    {
                        let prefix = if *ok { "" } else { "[工具失败] " };
                        content.push(json!({
                            "type": "tool_result",
                            "tool_use_id": id,
                            "content": format!("{prefix}{output}"),
                            "is_error": !*ok,
                        }));
                    }
                }
                if content.is_empty() {
                    continue;
                }
                ("user", content)
            }
        };

        match out.last_mut() {
            Some((last_role, last_blocks)) if last_role == role => last_blocks.extend(blocks),
            _ => out.push((role.to_string(), blocks)),
        }
    }

    out.into_iter()
        .map(|(role, content)| json!({ "role": role, "content": content }))
        .collect()
}

fn build_body(cfg: &ProviderConfig, req: &ChatRequest) -> Value {
    let mut body = json!({
        "model": cfg.model,
        "max_tokens": req.max_tokens,
        "stream": true,
        "messages": build_messages(&req.messages),
    });
    if !req.system.is_empty() {
        body["system"] = json!(req.system);
    }
    if !req.tools.is_empty() {
        body["tools"] = json!(anthropic_tools(&req.tools));
    }
    if let Some(temp) = cfg.temperature {
        body["temperature"] = json!(temp);
    }
    if let Some(budget) = anthropic_thinking(cfg.reasoning.as_deref()) {
        // budget 必须小于 max_tokens
        if req.max_tokens > budget {
            body["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
        }
    }
    body
}

#[derive(Default)]
struct ToolBuf {
    id: String,
    name: String,
    args: String,
}

pub async fn stream(
    cfg: &ProviderConfig,
    req: ChatRequest,
    tx: UnboundedSender<StreamChunk>,
) -> anyhow::Result<()> {
    let url = endpoint(&cfg.base_url, "/v1/messages");
    let body = build_body(cfg, &req);

    let resp = client()
        .post(&url)
        .header("x-api-key", &cfg.api_key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .json(&body)
        .send()
        .await
        .map_err(|e| anyhow!("请求 {url} 失败：{e}"))?;
    let resp = ensure_ok(resp).await?;

    let mut usage = Usage::default();
    let mut tools: Vec<Option<ToolBuf>> = Vec::new();
    let mut fail: Option<String> = None;

    read_sse(resp, |event, data| {
        let v: Value = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(_) => return Ok(()),
        };
        let kind = v
            .get("type")
            .and_then(|x| x.as_str())
            .unwrap_or(event)
            .to_string();

        match kind.as_str() {
            "message_start" => {
                if let Some(u) = v.pointer("/message/usage") {
                    usage.input = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                    usage.cache_read = u
                        .get("cache_read_input_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    usage.cache_write = u
                        .get("cache_creation_input_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                }
            }
            "content_block_start" => {
                let index = v.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                while tools.len() <= index {
                    tools.push(None);
                }
                let cb = &v["content_block"];
                if cb.get("type").and_then(|x| x.as_str()) == Some("tool_use") {
                    let mut buf = ToolBuf {
                        id: cb
                            .get("id")
                            .and_then(|x| x.as_str())
                            .unwrap_or_default()
                            .to_string(),
                        name: cb
                            .get("name")
                            .and_then(|x| x.as_str())
                            .unwrap_or_default()
                            .to_string(),
                        args: String::new(),
                    };
                    // 少数网关会一次性给完整 input
                    if let Some(input) = cb.get("input") {
                        if input.is_object() && input.as_object().map(|o| !o.is_empty()) == Some(true)
                        {
                            buf.args = input.to_string();
                        }
                    }
                    tools[index] = Some(buf);
                }
            }
            "content_block_delta" => {
                let index = v.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let delta = &v["delta"];
                match delta.get("type").and_then(|x| x.as_str()).unwrap_or_default() {
                    "text_delta" => {
                        if let Some(t) = delta.get("text").and_then(|x| x.as_str()) {
                            if !t.is_empty() {
                                let _ = tx.send(StreamChunk::Text(t.to_string()));
                            }
                        }
                    }
                    "thinking_delta" => {
                        if let Some(t) = delta.get("thinking").and_then(|x| x.as_str()) {
                            if !t.is_empty() {
                                let _ = tx.send(StreamChunk::Thinking(t.to_string()));
                            }
                        }
                    }
                    "input_json_delta" => {
                        if let (Some(buf), Some(p)) = (
                            tools.get_mut(index).and_then(|x| x.as_mut()),
                            delta.get("partial_json").and_then(|x| x.as_str()),
                        ) {
                            buf.args.push_str(p);
                        }
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                let index = v.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(Some(buf)) = tools.get_mut(index).map(|slot| slot.take()) {
                    let input: Value = if buf.args.trim().is_empty() {
                        json!({})
                    } else {
                        serde_json::from_str(&buf.args).unwrap_or_else(|_| json!({}))
                    };
                    let _ = tx.send(StreamChunk::ToolUse {
                        id: buf.id,
                        name: buf.name,
                        input,
                    });
                }
            }
            "message_delta" => {
                if let Some(u) = v.get("usage") {
                    usage.output = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                }
            }
            "error" => {
                fail = Some(
                    v.pointer("/error/message")
                        .and_then(|x| x.as_str())
                        .unwrap_or("Anthropic 流式错误")
                        .to_string(),
                );
            }
            _ => {}
        }
        Ok(())
    })
    .await?;

    if let Some(msg) = fail {
        bail!(msg);
    }
    let _ = tx.send(StreamChunk::Usage(usage));
    Ok(())
}
