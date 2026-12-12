pub mod gdb;
use tauri::{Emitter, Manager};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

pub struct TcpSession {
    writer: tokio::net::tcp::OwnedWriteHalf,
    buffer: Arc<Mutex<VecDeque<u8>>>,
    closed: Arc<AtomicBool>,
    last_activity: AtomicU64,
}

static SESSIONS: OnceLock<tokio::sync::Mutex<HashMap<String, TcpSession>>> = OnceLock::new();
fn sessions() -> &'static tokio::sync::Mutex<HashMap<String, TcpSession>> {
    SESSIONS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

#[derive(Serialize)]
pub struct OpenOut { pub conn_id: String, pub banner: String }
#[derive(Serialize)]
pub struct RecvOut { pub data: String, pub bytes: usize, pub timed_out: bool, pub closed: bool }

fn key(sid: &str, aid: &str, conn: &str) -> String { format!("{sid}:{aid}:{conn}") }
fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[tauri::command]
pub async fn connect_start(
    app: tauri::AppHandle,
    session_id: String, agent_id: String, conn_id: String,
    host: String, port: u16, banner_wait_ms: Option<u64>,
) -> Result<OpenOut, String> {
    ensure_idle_reaper();
    let k = key(&session_id, &agent_id, &conn_id);
    if sessions().lock().await.contains_key(&k) {
        return Err(format!("conn_id '{}' 已存在，请先 connect_stop", conn_id));
    }
    let stream = tokio::time::timeout(Duration::from_secs(10), TcpStream::connect((host.as_str(), port)))
        .await.map_err(|_| format!("连接 {}:{} 超时", host, port))?
        .map_err(|e| format!("连接 {}:{} 失败：{}", host, port, e))?;
    let (mut reader, writer) = stream.into_split();
    let buffer = Arc::new(Mutex::new(VecDeque::<u8>::new()));
    let closed = Arc::new(AtomicBool::new(false));

    let (buf2, cl2) = (buffer.clone(), closed.clone());
    let (sid_c, aid_c, cid_c, app_c) = (session_id.clone(), agent_id.clone(), conn_id.clone(), app.clone());
    tauri::async_runtime::spawn(async move {
        let mut tmp = [0u8; 4096];
        loop {
            match reader.read(&mut tmp).await {
                Ok(0) => { cl2.store(true, Ordering::Relaxed); break; }
                Ok(n) => {
                    let bytes = n;
                    let text = String::from_utf8_lossy(&tmp[..n]).to_string();
                    {
                        let mut b = buf2.lock().unwrap();
                        b.extend(&tmp[..n]);
                        while b.len() > 256 * 1024 { b.pop_front(); }
                    }
                    let _ = app_c.emit("interactive_output", crate::models::InteractiveOutputPayload {
                        session_id: sid_c.clone(),
                        agent_id: aid_c.clone(),
                        conn_id: cid_c.clone(),
                        chunk: text,
                        bytes,
                    });
                }
                Err(_) => { cl2.store(true, Ordering::Relaxed); break; }
            }
        }
    });
    sessions().lock().await.insert(
        k.clone(),
        TcpSession { writer, buffer, closed, last_activity: AtomicU64::new(now_ms()) },
    );

    let wait = banner_wait_ms.unwrap_or(300).clamp(0, 5000);
    tokio::time::sleep(Duration::from_millis(wait)).await;
    let banner = drain_buffer(&k).await?;
    Ok(OpenOut { conn_id, banner })
}

async fn drain_buffer(k: &str) -> Result<String, String> {
    let s = sessions().lock().await;
    let sess = s.get(k).ok_or_else(|| "会话不存在".to_string())?;
    sess.last_activity.store(now_ms(), Ordering::Relaxed);
    let mut b = sess.buffer.lock().unwrap();
    let v: Vec<u8> = b.drain(..).collect();
    Ok(String::from_utf8_lossy(&v).to_string())
}

#[tauri::command]
pub async fn connect_send(
    session_id: String, agent_id: String, conn_id: String,
    data: String, append_newline: Option<bool>,
) -> Result<usize, String> {
    let k = key(&session_id, &agent_id, &conn_id);
    let mut payload = data.into_bytes();
    if append_newline.unwrap_or(true) { payload.push(b'\n'); }
    let n = payload.len();
    let mut s = sessions().lock().await;
    let sess = s.get_mut(&k).ok_or_else(|| format!("会话 '{}' 不存在", conn_id))?;
    sess.last_activity.store(now_ms(), Ordering::Relaxed);
    sess.writer.write_all(&payload).await.map_err(|e| format!("发送失败：{}", e))?;
    let _ = sess.writer.flush().await;
    Ok(n)
}

#[tauri::command]
pub async fn connect_recv(
    session_id: String, agent_id: String, conn_id: String, timeout_ms: Option<u64>,
) -> Result<RecvOut, String> {
    let k = key(&session_id, &agent_id, &conn_id);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.unwrap_or(2000).clamp(100, 30_000));
    loop {
        let (data, closed) = {
            let s = sessions().lock().await;
            let sess = s.get(&k).ok_or_else(|| format!("会话 '{}' 不存在", conn_id))?;
            sess.last_activity.store(now_ms(), Ordering::Relaxed);
            let mut b = sess.buffer.lock().unwrap();
            let v: Vec<u8> = b.drain(..).collect();
            (v, sess.closed.load(Ordering::Relaxed))
        };
        if !data.is_empty() {
            let bytes = data.len();
            return Ok(RecvOut { data: String::from_utf8_lossy(&data).to_string(), bytes, timed_out: false, closed });
        }
        if closed { return Ok(RecvOut { data: String::new(), bytes: 0, timed_out: false, closed: true }); }
        if Instant::now() >= deadline { return Ok(RecvOut { data: String::new(), bytes: 0, timed_out: true, closed: false }); }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tauri::command]
pub async fn connect_stop(session_id: String, agent_id: String, conn_id: String) -> Result<(), String> {
    let k = key(&session_id, &agent_id, &conn_id);
    if let Some(mut sess) = sessions().lock().await.remove(&k) {
        let _ = sess.writer.shutdown().await;
    }
    Ok(())
}

static REAPER_STARTED: std::sync::OnceLock<()> = std::sync::OnceLock::new();

pub fn ensure_idle_reaper() {
    REAPER_STARTED.get_or_init(|| {
        tauri::async_runtime::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let now = now_ms();
                let mut s = sessions().lock().await;
                let stale: Vec<String> = s.iter()
                    .filter(|(_, v)| now.saturating_sub(v.last_activity.load(Ordering::Relaxed)) > 300_000)
                    .map(|(k, _)| k.clone()).collect();
                for k in stale { s.remove(&k); }
            }
        });
    });
}
