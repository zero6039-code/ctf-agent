use futures_util::StreamExt;
use tauri::{AppHandle, Emitter};

use crate::models::{ApiResponse, ApiUsage, StreamPayload};

pub async fn stream_chat_completion(
    app: &AppHandle,
    agent_id: &str,
    session_id: &str,
    res: reqwest::Response,
) -> Option<ApiUsage> {
    let mut stream = res.bytes_stream();
    let mut buffer = String::new();
    let mut observed_usage: Option<ApiUsage> = None;

    while let Some(chunk_result) = stream.next().await {
        match chunk_result {
            Ok(bytes) => {
                if let Ok(text) = String::from_utf8(bytes.to_vec()) {
                    buffer.push_str(&text);
                    let normalized = buffer.replace("\r\n", "\n");
                    buffer = normalized;

                    while let Some(pos) = buffer.find("\n\n") {
                        let event = buffer[..pos].to_string();
                        buffer = buffer[pos + 2..].to_string();

                        for line in event.lines() {
                            if line.starts_with("data: ") && line != "data: [DONE]" {
                                let json_str = line.trim_start_matches("data: ").trim();
                                if let Ok(api_res) = serde_json::from_str::<ApiResponse>(json_str) {
                                    let usage = api_res.usage.clone().or_else(|| {
                                        api_res.x_groq.as_ref().and_then(|g| g.usage.clone())
                                    });
                                    if let Some(u) = usage {
                                        if u.total_tokens > 0 {
                                            observed_usage = Some(u);
                                        }
                                    }
                                    if let Some(choice) = api_res.choices.first() {
                                        let content = choice.delta.content.clone().unwrap_or_default();
                                        let reasoning = choice.delta.reasoning_content.clone().unwrap_or_default();

                                        if !content.is_empty() || !reasoning.is_empty() {
                                            let _ = app.emit("stream_chunk", StreamPayload {
                                                agent_id: agent_id.to_string(),
                                                session_id: session_id.to_string(),
                                                content,
                                                reasoning,
                                                done: false,
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Err(e) => {
                println!("Stream error: {}", e);
                break;
            }
        }
    }

    let _ = app.emit("stream_chunk", StreamPayload {
        agent_id: agent_id.to_string(),
        session_id: session_id.to_string(),
        content: "".into(),
        reasoning: "".into(),
        done: true,
    });

    observed_usage
}
