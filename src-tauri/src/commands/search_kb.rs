use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Deserialize, Serialize, Clone)]
pub struct KbItem {
    pub id: String,
    pub cat: String,
    pub desc: String,
    pub when: String,
}

#[tauri::command]
pub fn search_kb(app: tauri::AppHandle, query: String) -> Result<Vec<KbItem>, String> {
    let path = app.path().resource_dir().unwrap().join("resources/kb.json");
    let data = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let list: Vec<KbItem> = serde_json::from_str(&data).unwrap_or_default();
    
    let q = query.to_lowercase();
    let mut scored: Vec<(i32, KbItem)> = list.into_iter().map(|item| {
        let mut score = 0;
        if item.cat.to_lowercase().contains(&q) { score += 10; }
        if item.desc.to_lowercase().contains(&q) { score += 5; }
        if item.when.to_lowercase().contains(&q) { score += 2; }
        (score, item)
    }).filter(|(s, _)| *s > 0).collect();
    
    scored.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(scored.into_iter().take(3).map(|(_, item)| item).collect())
}
