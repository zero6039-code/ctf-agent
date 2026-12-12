use sha2::Digest;
use tauri::{AppHandle, Emitter};

use crate::ai::ratelimit::rate_limit_payload;
use crate::ai::streaming::{emit_full_completion, stream_chat_completion};
use crate::models::{ApiFullResponse, ApiRequest, ApiUsage, Message, StreamOptions, SummarizeResult};

fn host_is_local_or_private(u: &reqwest::Url) -> bool {
    let Some(h) = u.host_str() else { return false };
    let h = h.trim_start_matches('[').trim_end_matches(']');
    if h.eq_ignore_ascii_case("localhost")
        || h.eq_ignore_ascii_case("host.docker.internal")
        || h.ends_with(".local")
    { return true; }
    match h.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(v4)) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        Ok(std::net::IpAddr::V6(v6)) => v6.is_loopback() || v6.is_unique_local() || v6.is_unicast_link_local(),
        Err(_) => false,
    }
}

fn check_base_url(u: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(u).map_err(|e| format!("base_url 解析失败: {e}"))?;
    match url.scheme() {
        "https" => Ok(url),
        "http" if host_is_local_or_private(&url) => Ok(url),
        "http" => Err(format!("base_url 必须使用 https（仅 localhost/内网允许 http）: {url}")),
        s => Err(format!("不支持的 scheme: {s}")),
    }
}

fn build_http_client() -> reqwest::ClientBuilder {
    let b = reqwest::Client::builder();
    if std::env::var("CTF_AGENT_DISABLE_PROXY").ok().as_deref() == Some("1") {
        b.no_proxy()
    } else {
        b
    }
}

fn is_groq(base_url: &str) -> bool {
    base_url.to_ascii_lowercase().contains("api.groq.com")
}

// 推理模型的 reasoning_content 与 content/tool_calls 共用 completion 预算；
// 4096 常被 reasoning 耗尽，导致 content 与 tool_calls 均为空 → 前端反复重试。
// 宽松匹配：误报仅多花 token，漏报才会复现"想了很久没输出"。
fn is_reasoning_model(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    m.contains("reasoning")
        || m.contains("nemotron")
        || m.contains("qwq")
        || m.contains("thinking")
        || m.contains("deepseek-reasoner")
        || m.contains("-r1") || m.ends_with("r1") || m.starts_with("r1")
        || m.starts_with("o1") || m.starts_with("o3") || m.starts_with("o4")
}

fn supports_strict(base_url: &str) -> bool {
    let u = base_url.to_ascii_lowercase();
    u.contains("api.groq.com") || u.contains("api.openai.com")
}

#[derive(Clone, Copy)]
struct Strategy {
    stream: bool,
    with_format: bool,
    with_usage: bool,
    with_tools: bool,
    with_reasoning: bool,
}

#[tauri::command]
pub async fn call_ai_agent(
    app: AppHandle,
    agent_id: String,
    session_id: String,
    api_key: String,
    base_url: String,
    model: String,
    messages: Vec<Message>,
    json_schema: Option<serde_json::Value>,
    tools: Option<serde_json::Value>,
    tool_choice: Option<serde_json::Value>,
    reasoning_effort: Option<String>,
) -> Result<Option<ApiUsage>, String> {
    let _ = check_base_url(&base_url)?;
    if api_key.trim().is_empty() {
        return Err("请先在左下角设置中填入 API Key".into());
    }

    let client = build_http_client()
        .connect_timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| format!("创建 HTTP Client 失败: {}", e))?;

    let clean_base = base_url.trim_end_matches('/');
    let url = format!("{}/chat/completions", clean_base);

    let response_format = json_schema.map(|schema| {
        serde_json::json!({
            "type": "json_schema",
            "json_schema": {
                "name": "agent_action",
                "strict": supports_strict(&base_url),
                "schema": schema
            }
        })
    });

    let has_tools = tools.as_ref().map(|v| !v.is_null()).unwrap_or(false);
    let mut strategies: Vec<Strategy> = Vec::new();
    // 首选原生 tool calling；失败后逐级降级到 json_schema / 纯文本 JSON。
    if has_tools {
        strategies.push(Strategy { stream: true, with_format: false, with_usage: true, with_tools: true, with_reasoning: true });
        strategies.push(Strategy { stream: true, with_format: false, with_usage: false, with_tools: true, with_reasoning: false });
        strategies.push(Strategy { stream: false, with_format: false, with_usage: false, with_tools: true, with_reasoning: false });
    }
    if response_format.is_some() {
        if is_groq(&base_url) {
            // Groq 官方：Structured Outputs 不支持 streaming，必须非流式。
            strategies.push(Strategy { stream: false, with_format: true, with_usage: false, with_tools: false, with_reasoning: false });
        } else {
            strategies.push(Strategy { stream: true, with_format: true, with_usage: true, with_tools: false, with_reasoning: false });
            strategies.push(Strategy { stream: true, with_format: true, with_usage: false, with_tools: false, with_reasoning: false });
        }
    }
    // 旧协议与最终兜底：流式，不带 response_format / tools。
    strategies.push(Strategy { stream: true, with_format: false, with_usage: true, with_tools: false, with_reasoning: false });
    strategies.push(Strategy { stream: true, with_format: false, with_usage: false, with_tools: false, with_reasoning: false });

    let mut last_error = String::new();
    let mut success: Option<(reqwest::Response, Strategy)> = None;

    for strategy in strategies {
        let body = ApiRequest {
            model: model.clone(),
            messages: messages.clone(),
            temperature: 0.6,
            // 只压缩推理模型：reasoning_content 与 content 共用输出额度。
            // 非推理模型保持 4096（max_tokens 是上限不是消耗，改小只增加截断风险）。
            max_tokens: if is_reasoning_model(&model)
                && strategy.with_reasoning
                && reasoning_effort.as_deref() == Some("low")
            { 3072 } else { 4096 },
            stream: strategy.stream,
            stream_options: if strategy.stream && strategy.with_usage {
                Some(StreamOptions { include_usage: true })
            } else {
                None
            },
            response_format: if strategy.with_format {
                response_format.clone()
            } else {
                None
            },
            tools: if strategy.with_tools { tools.clone() } else { None },
            tool_choice: if strategy.with_tools { tool_choice.clone() } else { None },
            reasoning_effort: if strategy.with_reasoning { reasoning_effort.clone() } else { None },
        };

        let attempt = client
            .post(&url)
            .header("Authorization", format!("Bearer {}", api_key))
            .header("Content-Type", "application/json")
            .json(&body)
            .send()
            .await;

        match attempt {
            Ok(res) => {
                let status = res.status();
                if status.is_success() {
                    success = Some((res, strategy));
                    break;
                }
                // 失败响应（含 429）也发 rate_limit，供前端学习限速头。
                // 必须在 text() 消费 res 之前 emit，否则 headers 丢失。
                let mut hasher = sha2::Sha256::new();
                hasher.update(api_key.as_bytes());
                let key_id = hex::encode(&hasher.finalize()[..4]);
                let _ = app.emit(
                    "rate_limit",
                    rate_limit_payload(&res, &agent_id, &session_id, &key_id),
                );
                let body_text = res.text().await.unwrap_or_default();
                last_error = format!("API 返回错误: {}", body_text);
                if matches!(status.as_u16(), 400 | 422) {
                    // 供应商不支持 response_format / stream_options，降级重试。
                    continue;
                }
                return Err(last_error);
            }
            Err(e) => return Err(format!("网络请求失败: {}", e)),
        }
    }

    let (res, used) = success.ok_or_else(|| {
        if last_error.is_empty() {
            "API 请求失败：未知错误".to_string()
        } else {
            last_error
        }
    })?;

    let mut hasher = sha2::Sha256::new();
    hasher.update(api_key.as_bytes());
    let key_id = hex::encode(&hasher.finalize()[..4]);

    let _ = app.emit(
        "rate_limit",
        rate_limit_payload(&res, &agent_id, &session_id, &key_id),
    );

    if used.stream {
        let __out = stream_chat_completion(&app, &agent_id, &session_id, res).await;
        if __out.finish_reason.as_deref() == Some("length") {
            eprintln!("[AI] finish_reason=length: output truncated; raise max_tokens or continue, DO NOT retry original request");
        }
        return Ok(__out.usage);
    }

    // 非流式：解析完整响应，作为单个 chunk 交给前端，再发 done。
    let full = res
        .json::<ApiFullResponse>()
        .await
        .map_err(|e| format!("解析 API 响应失败: {}", e))?;

    let (content, reasoning, tool_calls) = full
        .choices
        .first()
        .map(|c| {
            (
                c.message.content.clone().unwrap_or_default(),
                c.message.reasoning_content.clone().unwrap_or_default(),
                c.message.tool_calls.clone(),
            )
        })
        .unwrap_or_default();

    emit_full_completion(&app, &agent_id, &session_id, &content, &reasoning, tool_calls.as_deref());

    let usage = full
        .usage
        .clone()
        .or_else(|| full.x_groq.as_ref().and_then(|g| g.usage.clone()));
    Ok(usage.filter(|u| u.total_tokens > 0))
}

/// 摘要压缩专用：单次非流式请求，返回文本 + usage。
/// 不复用 call_ai_agent：避免 emit stream_chunk 触发前端完成回调、污染消息流。
#[tauri::command]
pub async fn summarize_text(
    app: AppHandle,
    agent_id: String,
    session_id: String,
    api_key: String,
    base_url: String,
    model: String,
    messages: Vec<Message>,
    max_tokens: Option<u32>,
) -> Result<SummarizeResult, String> {
    let _ = check_base_url(&base_url)?;
    if api_key.trim().is_empty() {
        return Err("请先在左下角设置中填入 API Key".into());
    }
    let client = build_http_client()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("创建 HTTP Client 失败: {}", e))?;
    let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));
    let body = ApiRequest {
        model,
        messages,
        temperature: 0.2,
        max_tokens: max_tokens.unwrap_or(512).clamp(64, 2048),
        stream: false,
        stream_options: None,
        response_format: None,
        tools: None,
        tool_choice: None,
        reasoning_effort: None,
    };
    let res = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("网络请求失败: {}", e))?;
    let mut hasher = sha2::Sha256::new();
    hasher.update(api_key.as_bytes());
    let key_id = hex::encode(&hasher.finalize()[..4]);

    let status = res.status();
    if !status.is_success() {
        // 429 也发事件，retry_after 由 rate_limit_payload 映射进 reset_ms
        let _ = app.emit(
            "rate_limit",
            rate_limit_payload(&res, &agent_id, &session_id, &key_id),
        );
        let body_text = res.text().await.unwrap_or_default();
        return Err(format!("API 返回错误: {}", body_text));
    }

    let _ = app.emit(
        "rate_limit",
        rate_limit_payload(&res, &agent_id, &session_id, &key_id),
    );
    let full = res
        .json::<ApiFullResponse>()
        .await
        .map_err(|e| format!("解析 API 响应失败: {}", e))?;
    let content = full
        .choices
        .first()
        .map(|c| c.message.content.clone().unwrap_or_default())
        .unwrap_or_default();
    let usage = full
        .usage
        .clone()
        .or_else(|| full.x_groq.as_ref().and_then(|g| g.usage.clone()));
    Ok(SummarizeResult {
        content,
        usage: usage.filter(|u| u.total_tokens > 0),
    })
}
