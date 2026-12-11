use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Deserialize, Serialize, Clone)]
pub struct EmbedRecord {
    pub id: String,
    #[serde(rename = "contentHash")]
    pub content_hash: String,
    #[serde(rename = "vecB64")]
    pub vec_b64: String,
}

#[derive(Deserialize, Serialize, Clone)]
pub struct EmbedStore {
    pub v: u32,
    pub model: String,
    pub dim: usize,
    pub items: Vec<EmbedRecord>,
}

fn store_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("lesson_embeddings.json"))
}

#[tauri::command]
pub fn load_lesson_embeddings(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let p = store_path(&app)?;
    match std::fs::read_to_string(&p) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn save_lesson_embeddings(app: tauri::AppHandle, content: String) -> Result<(), String> {
    let p = store_path(&app)?;
    let dir = p.parent().ok_or("no parent")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    // 原子写：tmp → rename，避免半写坏档
    let tmp = dir.join("lesson_embeddings.json.tmp");
    std::fs::write(&tmp, &content).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn clear_lesson_embeddings(app: tauri::AppHandle) -> Result<(), String> {
    let p = store_path(&app)?;
    if p.exists() { std::fs::remove_file(&p).map_err(|e| e.to_string())?; }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn store_roundtrip() {
        let store = EmbedStore {
            v: 2,
            model: "text-embedding-3-small".into(),
            dim: 4,
            items: vec![EmbedRecord {
                id: "a".into(),
                content_hash: "deadbeef".into(),
                vec_b64: "AAAAgD8AAABA".into(),
            }],
        };
        let json = serde_json::to_string(&store).unwrap();
        assert!(json.contains("contentHash"));
        assert!(json.contains("vecB64"));
        let back: EmbedStore = serde_json::from_str(&json).unwrap();
        assert_eq!(back.items.len(), 1);
        assert_eq!(back.dim, 4);
    }
}
