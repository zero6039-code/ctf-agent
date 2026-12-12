use tauri::{AppHandle, Manager};
mod secure_config;
mod interactive;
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
    // 强制注入 WSLg 兼容变量，防止无边框+最新Mesa驱动导致死锁
    // SAFETY: 在主线程初始化 Tauri 之前设置环境变量，此时无其他线程在并发读取环境
    unsafe {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        std::env::set_var("LIBGL_ALWAYS_SOFTWARE", "1");
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
        interactive::connect_start,
        interactive::connect_send,
        interactive::connect_recv,
        interactive::connect_stop,
        interactive::gdb::debug_start,
        interactive::gdb::debug_exec,
        interactive::gdb::debug_continue,
        interactive::gdb::debug_step,
        interactive::gdb::debug_stop,
            commands::lessons::log_security_event,
            commands::ai::call_ai_agent,
            commands::ai::summarize_text,
            commands::lessons::load_lessons,
            commands::lessons::save_lessons,
            commands::sandbox::sandbox_exec,
            commands::sandbox::classify_command,
            commands::sandbox::sandbox_destroy,
            load_app_config,
            save_app_config,
            commands::search::web_search,
            commands::search_kb::search_kb, commands::search_kb::promote_lesson_to_kb,
            commands::lesson_embeddings::load_lesson_embeddings,
            commands::lesson_embeddings::save_lesson_embeddings,
            commands::lesson_embeddings::clear_lesson_embeddings,
            commands::trace::append_trace,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
