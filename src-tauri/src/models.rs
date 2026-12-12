use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Message {
    pub role: String,
    #[serde(default)]
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ToolCallFunction {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub arguments: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ToolCall {
    #[serde(default)]
    pub id: String,
    #[serde(default = "default_tool_type", rename = "type")]
    pub call_type: String,
    #[serde(default)]
    pub function: ToolCallFunction,
}

fn default_tool_type() -> String { "function".to_string() }

impl Default for ToolCall {
    fn default() -> Self {
        Self { id: String::new(), call_type: default_tool_type(), function: ToolCallFunction::default() }
    }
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_format: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Serialize)]
pub struct StreamOptions {
    pub include_usage: bool,
}

#[derive(Deserialize, Debug, Clone, Default)]
pub struct DeltaToolFunction {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub arguments: Option<String>,
}

#[derive(Deserialize, Debug, Clone, Default)]
pub struct DeltaToolCall {
    #[serde(default)]
    pub index: usize,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default, rename = "type")]
    pub call_type: Option<String>,
    #[serde(default)]
    pub function: DeltaToolFunction,
}

#[derive(Deserialize, Debug, Clone)]
pub struct DeltaMessage {
    pub content: Option<String>,
    pub reasoning_content: Option<String>,
    #[serde(default)]
    pub tool_calls: Option<Vec<DeltaToolCall>>,
}

impl Default for DeltaMessage {
    fn default() -> Self {
        Self { content: None, reasoning_content: None, tool_calls: None }
    }
}

#[derive(Deserialize, Debug, Clone, Default)]
pub struct ApiChoice {
    #[serde(default)]
    pub delta: DeltaMessage,
    #[serde(default)]
    #[allow(dead_code)]
    pub finish_reason: Option<String>,
}

// 非流式响应：choices[].message
#[derive(Deserialize, Debug, Clone, Default)]
pub struct ApiMessage {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub reasoning_content: Option<String>,
    #[serde(default)]
    pub tool_calls: Option<Vec<ToolCall>>,
}

#[derive(Deserialize, Debug, Clone, Default)]
pub struct ApiFullChoice {
    #[serde(default)]
    pub message: ApiMessage,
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

#[derive(Deserialize, Debug, Default)]
pub struct ApiFullResponse {
    #[serde(default)]
    pub choices: Vec<ApiFullChoice>,
    #[serde(default)]
    pub usage: Option<ApiUsage>,
    #[serde(default)]
    pub x_groq: Option<GroqExt>,
}

#[derive(Clone, Serialize)]
pub struct RateLimitPayload {
    pub agent_id: String,
    pub session_id: String,
    pub key_id: String,
    pub limit_tokens: Option<u64>,
    pub remaining_tokens: Option<u64>,
    pub limit_requests: Option<u64>,
    pub remaining_requests: Option<u64>,
    pub reset_ms: Option<u64>,
    pub reset_req_ms: Option<u64>,
}

#[derive(Clone, Serialize)]
pub struct StreamPayload {
    pub agent_id: String,
    pub session_id: String,
    pub content: String,
    pub reasoning: String,
    pub done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
}

#[derive(Clone, Serialize)]
pub struct DebugEventPayload {
    pub session_id: String,
    pub agent_id: String,
    pub bin_id: String,
    pub reason: String,   // 完整的 *stopped 行，模型/UI 都可用
}

#[derive(Clone, Serialize)]
pub struct InteractiveOutputPayload {
    pub session_id: String,
    pub agent_id: String,
    pub conn_id: String,
    pub chunk: String,
    pub bytes: usize,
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

#[derive(Clone, Serialize)]
pub struct SummarizeResult {
    pub content: String,
    pub usage: Option<ApiUsage>,
}
