use tauri::{AppHandle, Emitter};

use crate::ai::ratelimit::rate_limit_payload;
use crate::ai::streaming::stream_chat_completion;
use crate::models::{ApiRequest, ApiUsage, Message, StreamOptions};

#[tauri::command]
pub async fn call_ai_agent(
    app: AppHandle,
    agent_id: String,
    session_id: String,
    api_key: String,
    base_url: String,
    model: String,
    messages: Vec<Message>,
) -> Result<Option<ApiUsage>, String> {
    if api_key.trim().is_empty() {
        return Err("请先在左下角设置中填入 API Key".into());
    }

    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| format!("创建 HTTP Client 失败: {}", e))?;

    let clean_base = base_url.trim_end_matches('/');
    let url = format!("{}/chat/completions", clean_base);

    let make_body = |with_usage: bool| ApiRequest {
        model: model.clone(),
        messages: messages.clone(),
        temperature: 0.6,
        max_tokens: 4096,
        stream: true,
        stream_options: if with_usage {
            Some(StreamOptions { include_usage: true })
        } else {
            None
        },
    };

    let send = |with_usage: bool| {
        client
            .post(&url)
            .header("Authorization", format!("Bearer {}", api_key))
            .header("Content-Type", "application/json")
            .json(&make_body(with_usage))
            .send()
    };

    let mut res = send(true).await.map_err(|e| format!("网络请求失败: {}", e))?;

    if matches!(res.status().as_u16(), 400 | 422) {
        let first_error = res.text().await.unwrap_or_default();
        res = match send(false).await {
            Ok(retry) => retry,
            Err(e) => return Err(format!("网络请求失败: {}（首次 400：{}）", e, first_error)),
        };
    }

    let _ = app.emit(
        "rate_limit",
        rate_limit_payload(&res, &agent_id, &session_id, &api_key),
    );

    if !res.status().is_success() {
        let error_text = res.text().await.unwrap_or_default();
        return Err(format!("API 返回错误: {}", error_text));
    }

    let observed_usage =
        stream_chat_completion(&app, &agent_id, &session_id, res).await;
    Ok(observed_usage)
}
