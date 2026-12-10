use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Deserialize, Serialize, Clone)]
pub struct KbItem {
    pub id: String,
    pub cat: String,
    pub desc: String,
    pub when: String,
}

// 分词：ASCII 按非字母数字切；CJK 字符按 2-gram 切，避免整句 contains 命中率过低
fn tokenize(q: &str) -> Vec<String> {
    let lower = q.to_lowercase();
    let mut terms: Vec<String> = Vec::new();
    let mut ascii_buf = String::new();
    let mut cjk: Vec<char> = Vec::new();

    for c in lower.chars() {
        if c.is_ascii_alphanumeric() {
            ascii_buf.push(c);
        } else {
            if ascii_buf.len() >= 2 { terms.push(std::mem::take(&mut ascii_buf)); } else { ascii_buf.clear(); }
            if !c.is_ascii() && !c.is_whitespace() { cjk.push(c); }
        }
    }
    if ascii_buf.len() >= 2 { terms.push(ascii_buf); }

    match cjk.len() {
        0 => {}
        1 => terms.push(cjk[0].to_string()),
        _ => for w in cjk.windows(2) { terms.push(w.iter().collect()); },
    }
    terms
}

#[tauri::command]
pub fn search_kb(app: tauri::AppHandle, query: String) -> Result<Vec<KbItem>, String> {
    let path = app.path().resource_dir().unwrap().join("resources/kb.json");
    let data = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let mut list: Vec<KbItem> = serde_json::from_str(&data).unwrap_or_default();
    // 合并用户可写 KB（promote_lesson_to_kb 写入）；lesson 来源降权由调用方处理
    if let Ok(dir) = app.path().app_data_dir() {
        let up = dir.join("user_kb.json");
        if let Ok(s) = std::fs::read_to_string(&up) {
            if let Ok(mut u) = serde_json::from_str::<Vec<KbItem>>(&s) { list.append(&mut u); }
        }
    }

    let terms = tokenize(&query);
    if terms.is_empty() { return Ok(vec![]); }

    let mut scored: Vec<(i32, KbItem)> = list.into_iter().map(|item| {
        let cat = item.cat.to_lowercase();
        let desc = item.desc.to_lowercase();
        let when = item.when.to_lowercase();
        let score: i32 = terms.iter().map(|t| {
            let mut s = 0;
            if cat.contains(t.as_str()) { s += 10; }
            if desc.contains(t.as_str()) { s += 5; }
            if when.contains(t.as_str()) { s += 2; }
            s
        }).sum();
        (score, item)
    }).filter(|(s, _)| *s > 0).collect();

    scored.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(scored.into_iter().take(5).map(|(_, item)| item).collect())
}

#[tauri::command]
pub fn promote_lesson_to_kb(app: tauri::AppHandle, item: KbItem) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("user_kb.json");
    let mut items: Vec<KbItem> = std::fs::read_to_string(&path).ok()
        .and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    if !items.iter().any(|x| x.desc == item.desc && x.cat == item.cat) {
        items.push(item);
        std::fs::write(&path, serde_json::to_string_pretty(&items).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
