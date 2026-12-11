use serde::{Deserialize, Serialize};
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

#[derive(Deserialize, Serialize)]
pub struct TraceEvent {
    pub ts: u64,
    pub trace_id: String,
    pub span_id: String,
    pub parent_span_id: Option<String>,
    pub name: String,
    pub status: String,
    pub dur_ms: Option<u64>,
    pub attrs: serde_json::Value,
}

#[tauri::command]
pub async fn append_trace(app: AppHandle, events: Vec<TraceEvent>) -> Result<(), String> {
    if events.is_empty() { return Ok(()); }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("traces");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // 按 UTC 日分文件，避免单文件无限增长
    let day = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() / 86400;
    let path = dir.join(format!("{}.jsonl", day));
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path).map_err(|e| e.to_string())?;
    let mut out = String::new();
    for ev in &events {
        out.push_str(&serde_json::to_string(ev).map_err(|e| e.to_string())?);
        out.push('\n');
    }
    f.write_all(out.as_bytes()).map_err(|e| e.to_string())
}
