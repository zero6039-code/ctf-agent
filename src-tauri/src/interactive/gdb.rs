use tauri::Emitter;
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};

pub struct GdbSession {
    child: Child,
    stdin: ChildStdin,
    lines: Arc<Mutex<VecDeque<String>>>,
    stopped_seq: Arc<AtomicU64>,
    last_stopped: Arc<Mutex<String>>,
    closed: Arc<AtomicBool>,
    last_activity: AtomicU64,
}

static GDB: OnceLock<tokio::sync::Mutex<HashMap<String, GdbSession>>> = OnceLock::new();
fn gdb() -> &'static tokio::sync::Mutex<HashMap<String, GdbSession>> {
    GDB.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}
static GDB_REAPER: OnceLock<()> = OnceLock::new();

#[derive(Serialize)]
pub struct GdbStartOut { pub bin_id: String, pub mode: String, pub initial: String }
#[derive(Serialize)]
pub struct GdbStepOut { pub stopped: bool, pub running: bool, pub closed: bool, pub buffer: String, pub reason: String }

fn gkey(sid: &str, aid: &str, bin: &str) -> String { format!("{sid}:{aid}:{bin}") }
fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn ensure_reaper() {
    GDB_REAPER.get_or_init(|| {
        tauri::async_runtime::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let now = now_ms();
                let mut s = gdb().lock().await;
                let stale: Vec<String> = s.iter()
                    .filter(|(_, v)| now.saturating_sub(v.last_activity.load(Ordering::Relaxed)) > 600_000)
                    .map(|(k, _)| k.clone()).collect();
                for k in stale { s.remove(&k); }
            }
        });
    });
}

async fn drain(k: &str) -> Result<String, String> {
    let s = gdb().lock().await;
    let sess = s.get(k).ok_or_else(|| format!("会话 '{}' 不存在", k))?;
    sess.last_activity.store(now_ms(), Ordering::Relaxed);
    let mut b = sess.lines.lock().unwrap();
    let v: Vec<String> = b.drain(..).collect();
    Ok(v.join("\n"))
}

async fn send(k: &str, mi: &str) -> Result<(), String> {
    let mut s = gdb().lock().await;
    let sess = s.get_mut(k).ok_or_else(|| format!("会话 '{}' 不存在", k))?;
    sess.last_activity.store(now_ms(), Ordering::Relaxed);
    sess.stdin.write_all(mi.as_bytes()).await.map_err(|e| format!("写 gdb stdin 失败: {}", e))?;
    sess.stdin.write_all(b"\n").await.map_err(|e| e.to_string())?;
    sess.stdin.flush().await.map_err(|e| e.to_string())?;
    Ok(())
}

async fn snapshot(k: &str) -> Result<(String, u64, String, bool), String> {
    let s = gdb().lock().await;
    let sess = s.get(k).ok_or_else(|| format!("会话 '{}' 不存在", k))?;
    sess.last_activity.store(now_ms(), Ordering::Relaxed);
    let mut b = sess.lines.lock().unwrap();
    let v: Vec<String> = b.drain(..).collect();
    Ok((v.join("\n"),
        sess.stopped_seq.load(Ordering::Relaxed),
        sess.last_stopped.lock().unwrap().clone(),
        sess.closed.load(Ordering::Relaxed)))
}

async fn wait_stop(k: &str, baseline: u64, timeout_ms: u64) -> Result<GdbStepOut, String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut acc = String::new();
    loop {
        let (buf, seq, stopped, closed) = snapshot(k).await?;
        if !buf.is_empty() {
            acc.push_str(&buf);
            if acc.len() > 12_000 { acc = acc.chars().skip(acc.chars().count() - 12_000).collect(); }
        }
        if closed {
            return Ok(GdbStepOut { stopped: true, running: false, closed: true, buffer: acc, reason: "gdb exited".into() });
        }
        if seq > baseline {
            return Ok(GdbStepOut { stopped: true, running: false, closed: false, buffer: acc, reason: stopped });
        }
        if Instant::now() >= deadline {
            return Ok(GdbStepOut { stopped: false, running: true, closed: false, buffer: acc, reason: "timeout".into() });
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tauri::command]
pub async fn debug_start(
    app: tauri::AppHandle,
    session_id: String, agent_id: String, bin_id: String,
    binary: String, args: Option<Vec<String>>, mode: String,
) -> Result<GdbStartOut, String> {
    ensure_reaper();
    let k = gkey(&session_id, &agent_id, &bin_id);
    if gdb().lock().await.contains_key(&k) {
        // GDB_REUSE: bin_id 已存在时复用，不再报错，避免模型 stop→start 死循环
        eprintln!("[GDB_REUSE] bin_id={} 已存在，复用", bin_id);
        let buf = drain(&k).await.unwrap_or_default();
        return Ok(GdbStartOut { bin_id, mode, initial: format!("[复用了已有会话]\n{}", buf) });
    }
    let mut cmd = match mode.as_str() {
        "wsl" => {
            let mut c = Command::new("wsl.exe");
            c.args(["-e", "bash", "-lc",
                    "exec gdb -q --interpreter=mi2 --args \"$@\"", "--"]);
            c.arg(&binary);
            if let Some(ref a) = args { for x in a { c.arg(x); } }
            c
        }
        "docker" => {
            let name = crate::sandbox::container_name(&session_id);
            let mut c = Command::new("docker");
            c.args(["exec", "-i", &name, "gdb", "-q", "--interpreter=mi2", "--args"]);
            c.arg(&binary);
            if let Some(ref a) = args { for x in a { c.arg(x); } }
            c
        }
        _ => return Err(format!("不支持的 mode: {}（应为 wsl 或 docker）", mode)),
    };
    cmd.stdin(std::process::Stdio::piped())
       .stdout(std::process::Stdio::piped())
       .stderr(std::process::Stdio::piped())
       .kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|e| format!("启动 gdb 失败（mode={}）：{}", mode, e))?;
    let stdin = child.stdin.take().ok_or("gdb stdin 不可用")?;
    let stdout = child.stdout.take().ok_or("gdb stdout 不可用")?;

    let lines = Arc::new(Mutex::new(VecDeque::<String>::new()));
    let stopped_seq = Arc::new(AtomicU64::new(0));
    let last_stopped = Arc::new(Mutex::new(String::new()));
    let closed = Arc::new(AtomicBool::new(false));
    {
        let (l2, s2, st2, c2) = (lines.clone(), stopped_seq.clone(), last_stopped.clone(), closed.clone());
        let (sid_c, aid_c, bid_c, app_c) = (session_id.clone(), agent_id.clone(), bin_id.clone(), app.clone());
        tokio::spawn(async move {
            let mut r = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = r.next_line().await {
                {
                    let mut b = l2.lock().unwrap();
                    b.push_back(line.clone());
                    while b.len() > 2000 { b.pop_front(); }
                }
                if line.starts_with("*stopped") {
                    s2.fetch_add(1, Ordering::Relaxed);
                    let reason = line.clone();
                    *st2.lock().unwrap() = line;
                    let _ = app_c.emit("debug_event", crate::models::DebugEventPayload {
                        session_id: sid_c.clone(),
                        agent_id: aid_c.clone(),
                        bin_id: bid_c.clone(),
                        reason,
                    });
                }
            }
            c2.store(true, Ordering::Relaxed);
        });
    }
    gdb().lock().await.insert(k.clone(), GdbSession {
        child, stdin, lines, stopped_seq, last_stopped, closed,
        last_activity: AtomicU64::new(now_ms()),
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    let initial = drain(&k).await?;
    let low = initial.to_lowercase();
    if low.contains("no such file") || low.contains("^error") || low.contains("cannot access") {
        let _ = gdb().lock().await.remove(&k);
        return Err(format!("gdb 启动失败（binary 可能不存在或不可访问），initial:\n{}", initial));
    }
    Ok(GdbStartOut { bin_id, mode, initial })
}

#[tauri::command]
pub async fn debug_exec(
    session_id: String, agent_id: String, bin_id: String, mi_cmd: String,
) -> Result<GdbStepOut, String> {
    let k = gkey(&session_id, &agent_id, &bin_id);
    send(&k, &mi_cmd).await?;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let (buf, _, stopped, closed) = snapshot(&k).await?;
    Ok(GdbStepOut { stopped: stopped.starts_with("*stopped"), running: false, closed, buffer: buf, reason: stopped })
}

#[tauri::command]
pub async fn debug_continue(
    session_id: String, agent_id: String, bin_id: String, timeout_ms: Option<u64>,
) -> Result<GdbStepOut, String> {
    let k = gkey(&session_id, &agent_id, &bin_id);
    let (baseline, started) = {
        let s = gdb().lock().await;
        let sess = s.get(&k).ok_or("会话不存在")?;
        let started = !sess.last_stopped.lock().unwrap().is_empty()
                   || sess.stopped_seq.load(Ordering::Relaxed) > 0;
        (sess.stopped_seq.load(Ordering::Relaxed), started)
    };
    // 首次：进程未启动 → -exec-run；已跑过 → -exec-continue
    send(&k, if started { "-exec-continue" } else { "-exec-run" }).await?;
    wait_stop(&k, baseline, timeout_ms.unwrap_or(5000).clamp(100, 120_000)).await
}

#[tauri::command]
pub async fn debug_step(
    session_id: String, agent_id: String, bin_id: String, count: Option<u32>,
) -> Result<GdbStepOut, String> {
    let k = gkey(&session_id, &agent_id, &bin_id);
    let n = count.unwrap_or(1).clamp(1, 100);
    let mut acc = String::new();
    for _ in 0..n {
        let baseline = { gdb().lock().await.get(&k).ok_or("会话不存在")?.stopped_seq.load(Ordering::Relaxed) };
        send(&k, "-exec-step").await?;
        let r = wait_stop(&k, baseline, 5000).await?;
        acc.push_str(&r.buffer);
        if acc.len() > 12_000 { acc = acc.chars().skip(acc.chars().count() - 12_000).collect(); }
        if r.running || r.closed {
            return Ok(GdbStepOut { stopped: r.stopped, running: r.running, closed: r.closed, buffer: acc, reason: r.reason });
        }
    }
    Ok(GdbStepOut { stopped: true, running: false, closed: false, buffer: acc, reason: String::new() })
}

#[tauri::command]
pub async fn debug_stop(session_id: String, agent_id: String, bin_id: String) -> Result<(), String> {
    let k = gkey(&session_id, &agent_id, &bin_id);
    let mut s = gdb().lock().await;
    if let Some(mut sess) = s.remove(&k) {
        let _ = sess.stdin.write_all(b"-gdb-exit\n").await;
        let _ = tokio::time::timeout(Duration::from_millis(500), sess.child.wait()).await;
        let _ = sess.child.kill().await;
    }
    Ok(())
}
