use tauri::{AppHandle, Manager};
mod secure_config;
mod models;
mod sandbox;
mod commands;
mod ai;
mod search;

fn config_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let mut dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法获取配置目录: {}", e))?;
    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {}", e))?;
    }
    dir.push("config.json");
    Ok(dir)
}

#[tauri::command]
fn load_app_config(app: AppHandle) -> Result<Option<String>, String> {
    let path = config_path(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(&path).map_err(|e| format!("读取配置失败: {}", e))?;
    if let Some(envelope) = secure_config::as_envelope(&content) {
        return secure_config::decrypt(&app, &envelope).map(Some);
    }
    if let Ok(payload) = secure_config::encrypt(&app, &content) {
        let _ = secure_config::atomic_write(&path, payload.as_bytes());
    }
    Ok(Some(content))
}

#[tauri::command]
fn save_app_config(app: AppHandle, content: String) -> Result<(), String> {
    let path = config_path(&app)?;
    if content.trim().is_empty() {
        return Err("配置内容为空".into());
    }
    let payload = if secure_config::as_envelope(&content).is_some() {
        content
    } else {
        secure_config::encrypt(&app, &content)?
    };
    secure_config::atomic_write(&path, payload.as_bytes())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 纯原生 Wayland 模式，不作任何环境变量干预
    // 让 WebKitGTK 直接通过 text-input-v3 协议对接系统输入法
    
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            commands::ai::call_ai_agent,
            commands::ai::summarize_text,
            commands::lessons::load_lessons,
            commands::lessons::save_lessons,
            commands::sandbox::sandbox_exec,
            commands::sandbox::sandbox_destroy,
            load_app_config,
            save_app_config,
            commands::search::web_search,
            commands::search_kb::search_kb
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
