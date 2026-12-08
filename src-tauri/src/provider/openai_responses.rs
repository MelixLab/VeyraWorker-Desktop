//! OpenAI Responses 协议（`/v1/responses`）。

use anyhow::anyhow;
use serde_json::{json, Value};
use std::collections::HashMap;
use tokio::sync::mpsc::UnboundedSender;

use super::{client, endpoint, ensure_ok, read_sse, ChatRequest, StreamChunk};
use crate::types::{Block, Msg, ProviderConfig, Role, Usage};

fn build_input(messages: &[Msg]) -> Vec<Value> {
    let mut out = Vec::new();
    for m in messages {
        match m.role {
            Role::User => {
                let text = m.plain_text();
                if !text.is_empty() {
                    out.push(json!({
                        "role": "user",
                        "content": [{ "type": "input_text", "text": text }],
                    }));
                }
            }
            Role::Assistant => {
                let mut text = String::new();
                for b in &m.blocks {
                    match b {
                        Block::Text { text: t } => text.push_str(t),
                        Block::ToolUse { id, name, input } => out.push(json!({
                            "type": "function_call",
                            "call_id": id,
                            "name": name,
                            "arguments": input.to_string(),
                        })),
                        _ => {}
                    }
                }
                if !text.is_empty() {
                    out.push(json!({
                        "role": "assistant",
                        "content": [{ "type": "output_text", "text": text }],
                    }));
                }
            }
            Role::Tool => {
                for b in &m.blocks {
                    if let Block::ToolResult {
                        id, ok, output, ..
                    } = b
                    {
                        let prefix = if *ok { "" } else { "[工具失败] " };
                        out.push(json!({
                            "type": "function_call_output",
                            "call_id": id,
                            "output": format!("{prefix}{output}"),
                        }));
                    }
                }
            }
        }
    }
    out
}

fn build_tools(tools: &[crate::types::ToolSchema]) -> Vec<Value> {
    tools
        .iter()
        .map(|t| {
            json!({
                "type": "function",
                "name": t.name,
                "description": t.description,
                "parameters": t.parameters,
            })
        })
        .collect()
}

pub async fn stream(
    cfg: &ProviderConfig,
    req: ChatRequest,
    tx: UnboundedSender<StreamChunk>,
) -> anyhow::Result<()> {
    let url = endpoint(&cfg.base_url, "/v1/responses");

    let mut body = json!({
        "model": cfg.model,
        "input": build_input(&req.messages),
        "stream": true,
        "max_output_tokens": req.max_tokens,
    });
    if !req.system.is_empty() {
        body["instructions"] = json!(req.system);
    }
    if !req.tools.is_empty() {
        body["tools"] = json!(build_tools(&req.tools));
    }
    if let Some(temp) = cfg.temperature {
        body["temperature"] = json!(temp);
    }
    if let Some(effort) = cfg.reasoning.as_deref() {
        if matches!(effort, "low" | "medium" | "high") {
            body["reasoning"] = json!({ "effort": effort });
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

    struct CallBuf {
        call_id: String,
        name: String,
        args: String,
    }
    let mut calls: HashMap<String, CallBuf> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut usage = Usage::default();
    let mut fail: Option<String> = None;

    read_sse(resp, |event, data| {
        let v: Value = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(_) => return Ok(()),
        };
        let kind = if event.is_empty() {
            v.get("type").and_then(|x| x.as_str()).unwrap_or("")
        } else {
            event
        };

        match kind {
            "response.output_text.delta" => {
                if let Some(d) = v.get("delta").and_then(|x| x.as_str()) {
                    if !d.is_empty() {
                        let _ = tx.send(StreamChunk::Text(d.to_string()));
                    }
                }
            }
            "response.reasoning_summary_text.delta"
            | "response.reasoning_text.delta"
            | "response.reasoning.delta" => {
                if let Some(d) = v.get("delta").and_then(|x| x.as_str()) {
                    if !d.is_empty() {
                        let _ = tx.send(StreamChunk::Thinking(d.to_string()));
                    }
                }
            }
            "response.output_item.added" => {
                if let Some(item) = v.get("item") {
                    if item.get("type").and_then(|x| x.as_str()) == Some("function_call") {
                        let item_id = item
                            .get("id")
                            .and_then(|x| x.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let call_id = item
                            .get("call_id")
                            .and_then(|x| x.as_str())
                            .unwrap_or(&item_id)
                            .to_string();
                        let name = item
                            .get("name")
                            .and_then(|x| x.as_str())
                            .unwrap_or_default()
                            .to_string();
                        if !item_id.is_empty() {
                            order.push(item_id.clone());
                            calls.insert(
                                item_id,
                                CallBuf {
                                    call_id,
                                    name,
                                    args: String::new(),
                                },
                            );
                        }
                    }
                }
            }
            "response.function_call_arguments.delta" => {
                let item_id = v
                    .get("item_id")
                    .and_then(|x| x.as_str())
                    .unwrap_or_default()
                    .to_string();
                if let (Some(buf), Some(d)) = (
                    calls.get_mut(&item_id),
                    v.get("delta").and_then(|x| x.as_str()),
                ) {
                    buf.args.push_str(d);
                }
            }
            "response.output_item.done" => {
                if let Some(item) = v.get("item") {
                    if item.get("type").and_then(|x| x.as_str()) == Some("function_call") {
                        let item_id = item
                            .get("id")
                            .and_then(|x| x.as_str())
                            .unwrap_or_default()
                            .to_string();
                        if let Some(buf) = calls.get_mut(&item_id) {
                            if let Some(args) = item.get("arguments").and_then(|x| x.as_str()) {
                                if buf.args.is_empty() {
                                    buf.args = args.to_string();
                                }
                            }
                            if buf.name.is_empty() {
                                if let Some(name) = item.get("name").and_then(|x| x.as_str()) {
                                    buf.name = name.to_string();
                                }
                            }
                        }
                    }
                }
            }
            "response.completed" | "response.incomplete" => {
                if let Some(u) = v.pointer("/response/usage") {
                    usage.input = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                    usage.output = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                    usage.cache_read = u
                        .pointer("/input_tokens_details/cached_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                }
            }
            "response.failed" => {
                fail = Some(
                    v.pointer("/response/error/message")
                        .and_then(|x| x.as_str())
                        .unwrap_or("Responses 调用失败")
                        .to_string(),
                );
            }
            "error" => {
                fail = Some(
                    v.get("message")
                        .and_then(|x| x.as_str())
                        .unwrap_or("Responses 流式错误")
                        .to_string(),
                );
            }
            _ => {}
        }
        Ok(())
    })
    .await?;

    if let Some(msg) = fail {
        anyhow::bail!(msg);
    }

    for item_id in order {
        let Some(buf) = calls.remove(&item_id) else {
            continue;
        };
        if buf.name.is_empty() {
            continue;
        }
        let input: Value = if buf.args.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&buf.args).unwrap_or_else(|_| json!({ "__raw": buf.args }))
        };
        let _ = tx.send(StreamChunk::ToolUse {
            id: buf.call_id,
            name: buf.name,
            input,
        });
    }

    let _ = tx.send(StreamChunk::Usage(usage));
    Ok(())
}
