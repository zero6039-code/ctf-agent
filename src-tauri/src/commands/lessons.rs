use tauri::{AppHandle, Manager};

use crate::secure_config;

const MAX_LESSONS_BYTES: usize = 256 * 1024;
const MAX_LESSONS_COUNT: usize = 300;

fn lessons_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let mut dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法获取配置目录: {}", e))?;
    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {}", e))?;
    }
    dir.push("lessons.json");
    Ok(dir)
}

/// 读取跨会话经验库（与 config.json 同目录，沿用同一套加密 envelope）。
#[tauri::command]
pub fn load_lessons(app: AppHandle) -> Result<Option<String>, String> {
    let path = lessons_path(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(&path).map_err(|e| format!("读取经验库失败: {}", e))?;
    if let Some(envelope) = secure_config::as_envelope(&content) {
        return secure_config::decrypt(&app, &envelope).map(Some);
    }
    // 旧版/异常明文：先返回，下次保存自动加密。
    Ok(Some(content))
}

/// 保存经验库：校验 JSON 结构与容量上限，原子写 + 加密，防止半写损坏。
#[tauri::command]
pub fn save_lessons(app: AppHandle, content: String) -> Result<(), String> {
    if content.len() > MAX_LESSONS_BYTES {
        return Err("经验库超过 256KB，已拒绝写入".into());
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&content).map_err(|e| format!("经验库不是合法 JSON: {}", e))?;
    let count = parsed
        .get("lessons")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    if count > MAX_LESSONS_COUNT {
        return Err("经验条目过多，已拒绝写入".into());
    }
    let path = lessons_path(&app)?;
    let payload = secure_config::encrypt(&app, &content)?;
    secure_config::atomic_write(&path, payload.as_bytes())
}

/// 安全事件审计日志（JSONL 追加写）；用于追踪经验库人工审批等敏感动作。
#[tauri::command]
pub fn log_security_event(app: AppHandle, kind: String, payload: String) -> Result<(), String> {
    let mut dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法获取配置目录: {}", e))?;
    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {}", e))?;
    }
    dir.push("security_events.jsonl");
    use std::io::Write;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let line = format!("{}\t{}\t{}\n", ts, kind, payload);
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&dir)
        .map_err(|e| format!("打开安全事件文件失败: {}", e))?;
    f.write_all(line.as_bytes())
        .map_err(|e| format!("写入安全事件失败: {}", e))
}
