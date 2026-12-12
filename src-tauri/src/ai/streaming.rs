use futures_util::StreamExt;
use tauri::{AppHandle, Emitter};

use crate::models::{ApiResponse, ApiUsage, StreamPayload, ToolCall};

fn emit_chunk(
    app: &AppHandle,
    agent_id: &str,
    session_id: &str,
    content: String,
    reasoning: String,
    done: bool,
) {
    let _ = app.emit(
        "stream_chunk",
        StreamPayload {
            agent_id: agent_id.to_string(),
            session_id: session_id.to_string(),
            content,
            reasoning,
            done,
            tool_calls: None,
        },
    );
}

fn emit_tool_calls(app: &AppHandle, agent_id: &str, session_id: &str, tool_calls: &[ToolCall]) {
    if tool_calls.is_empty() {
        return;
    }
    let _ = app.emit(
        "stream_chunk",
        StreamPayload {
            agent_id: agent_id.to_string(),
            session_id: session_id.to_string(),
            content: String::new(),
            reasoning: String::new(),
            done: false,
            tool_calls: Some(tool_calls.to_vec()),
        },
    );
}

pub struct StreamOutcome {
    pub usage: Option<ApiUsage>,
    pub finish_reason: Option<String>,
}

/// 非流式响应：一次性把完整内容作为单个 chunk 发出，再发 tool_calls 与 done。
pub fn emit_full_completion(
    app: &AppHandle,
    agent_id: &str,
    session_id: &str,
    content: &str,
    reasoning: &str,
    tool_calls: Option<&[ToolCall]>,
) {
    if !content.is_empty() || !reasoning.is_empty() {
        emit_chunk(
            app,
            agent_id,
            session_id,
            content.to_string(),
            reasoning.to_string(),
            false,
        );
    }
    if let Some(calls) = tool_calls {
        emit_tool_calls(app, agent_id, session_id, calls);
    }
    emit_chunk(app, agent_id, session_id, String::new(), String::new(), true);
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn take_event(buffer: &mut Vec<u8>) -> Option<String> {
    let lf = find_subsequence(buffer, b"\n\n");
    let crlf = find_subsequence(buffer, b"\r\n\r\n");
    let (pos, delim) = match (lf, crlf) {
        (Some(l), Some(c)) => if c < l { (c, 4) } else { (l, 2) },
        (Some(l), None) => (l, 2),
        (None, Some(c)) => (c, 4),
        (None, None) => return None,
    };
    let event: Vec<u8> = buffer.drain(..pos + delim).collect();
    Some(String::from_utf8_lossy(&event[..pos]).to_string())
}

fn handle_event(
    event: &str,
    app: &AppHandle,
    agent_id: &str,
    session_id: &str,
    observed_usage: &mut Option<ApiUsage>,
    tool_acc: &mut Vec<ToolCall>,
    finish_reason: &mut Option<String>,
) {
    for line in event.lines() {
        let line = line.trim_end_matches('\r');
        let Some(payload) = line.strip_prefix("data:") else { continue; };
        let json_str = payload.trim();
        if json_str.is_empty() || json_str == "[DONE]" {
            continue;
        }
        let Ok(api_res) = serde_json::from_str::<ApiResponse>(json_str) else { continue; };

        let usage = api_res
            .usage
            .clone()
            .or_else(|| api_res.x_groq.as_ref().and_then(|g| g.usage.clone()));
        if let Some(u) = usage {
            if u.total_tokens > 0 {
                *observed_usage = Some(u);
            }
        }

        if let Some(choice) = api_res.choices.first() {
            if let Some(r) = choice.finish_reason.as_deref() {
                if !r.is_empty() { *finish_reason = Some(r.to_string()); }
            }
            if let Some(tcs) = choice.delta.tool_calls.as_ref() {
                for tc in tcs {
                    while tool_acc.len() <= tc.index {
                        tool_acc.push(ToolCall::default());
                    }
                    let slot = &mut tool_acc[tc.index];
                    if let Some(id) = tc.id.as_ref() {
                        if !id.is_empty() {
                            slot.id = id.clone();
                        }
                    }
                    if let Some(t) = tc.call_type.as_ref() {
                        if !t.is_empty() {
                            slot.call_type = t.clone();
                        }
                    }
                    if let Some(n) = tc.function.name.as_ref() {
                        if !n.is_empty() && !slot.function.name.ends_with(n) {
                            slot.function.name.push_str(n);
                        }
                    }
                    if let Some(a) = tc.function.arguments.as_ref() {
                        slot.function.arguments.push_str(a);
                    }
                }
            }
            let content = choice.delta.content.clone().unwrap_or_default();
            let reasoning = choice.delta.reasoning_content.clone().unwrap_or_default();
            if !content.is_empty() || !reasoning.is_empty() {
                emit_chunk(app, agent_id, session_id, content, reasoning, false);
            }
        }
    }
}

pub async fn stream_chat_completion(
    app: &AppHandle,
    agent_id: &str,
    session_id: &str,
    res: reqwest::Response,
) -> StreamOutcome {
    let mut stream = res.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    let mut observed_usage: Option<ApiUsage> = None;
    let mut tool_acc: Vec<ToolCall> = Vec::new();
    let mut finish_reason: Option<String> = None;

    loop {
        // 空闲读超时：120s 无任何帧就中止，防止供应商断网后 Agent 串行锁永不释放。
        let next = tokio::time::timeout(std::time::Duration::from_secs(120), stream.next()).await;
        let chunk_result = match next {
            Ok(Some(r)) => r,
            Ok(None) => break,
            Err(_) => {
                println!("Stream idle timeout (>120s without data), aborting to release agent lock");
                break;
            }
        };
        match chunk_result {
            Ok(bytes) => {
                buffer.extend_from_slice(&bytes);
                while let Some(event) = take_event(&mut buffer) {
                    handle_event(&event, app, agent_id, session_id, &mut observed_usage, &mut tool_acc, &mut finish_reason);
                }
            }
            Err(e) => {
                println!("Stream error: {}", e);
                break;
            }
        }
    }

    if !buffer.is_empty() {
        let event = String::from_utf8_lossy(&buffer).to_string();
        handle_event(&event, app, agent_id, session_id, &mut observed_usage, &mut tool_acc, &mut finish_reason);
    }

    emit_tool_calls(app, agent_id, session_id, &tool_acc);
    emit_chunk(app, agent_id, session_id, String::new(), String::new(), true);
    StreamOutcome { usage: observed_usage, finish_reason }
}
