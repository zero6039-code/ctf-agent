use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Message {
    pub role: String,
    pub content: String,
}

#[derive(Serialize)]
pub struct ApiRequest {
    pub model: String,
    pub messages: Vec<Message>,
    pub temperature: f32,
    pub max_tokens: u32,
    pub stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_options: Option<StreamOptions>,
}

#[derive(Serialize)]
pub struct StreamOptions {
    pub include_usage: bool,
}

#[derive(Deserialize, Debug, Clone)]
pub struct DeltaMessage {
    pub content: Option<String>,
    pub reasoning_content: Option<String>,
}

impl Default for DeltaMessage {
    fn default() -> Self {
        Self { content: None, reasoning_content: None }
    }
}

#[derive(Deserialize, Debug, Clone, Default)]
pub struct ApiChoice {
    #[serde(default)]
    pub delta: DeltaMessage,
}

#[derive(Deserialize, Serialize, Debug, Clone, Default)]
pub struct ApiUsage {
    #[serde(default)]
    pub prompt_tokens: u32,
    #[serde(default)]
    pub completion_tokens: u32,
    #[serde(default)]
    pub total_tokens: u32,
}

#[derive(Deserialize, Debug, Clone, Default)]
pub struct GroqExt {
    #[serde(default)]
    pub usage: Option<ApiUsage>,
}

#[derive(Deserialize, Debug, Default)]
pub struct ApiResponse {
    #[serde(default)]
    pub choices: Vec<ApiChoice>,
    #[serde(default)]
    pub usage: Option<ApiUsage>,
    #[serde(default)]
    pub x_groq: Option<GroqExt>,
}

#[derive(Clone, Serialize)]
pub struct RateLimitPayload {
    pub agent_id: String,
    pub session_id: String,
    pub api_key: String,
    pub limit_tokens: Option<u64>,
    pub remaining_tokens: Option<u64>,
    pub reset_ms: Option<u64>,
}

#[derive(Clone, Serialize)]
pub struct StreamPayload {
    pub agent_id: String,
    pub session_id: String,
    pub content: String,
    pub reasoning: String,
    pub done: bool,
}

#[derive(Clone, Serialize)]
pub struct ToolLogPayload {
    pub agent_id: String,
    pub session_id: String,
    pub stream: String,
    pub chunk: String,
    pub done: bool,
    pub exit_code: Option<i32>,
}
