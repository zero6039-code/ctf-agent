use std::process::Stdio;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::time::{timeout, Duration};

use crate::models::ToolLogPayload;
use crate::sandbox::danger::Classification;
use crate::sandbox::{
    container_name, ensure_session_container, run_docker,
};

#[derive(serde::Serialize)]
pub struct SandboxOutcome {
    pub status: String,
    pub reason: Option<String>,
}

#[tauri::command]
pub fn classify_command(command: String) -> Classification {
    crate::sandbox::danger::classify_command(&command)
}

#[tauri::command]
pub async fn sandbox_exec(
    app: AppHandle,
    agent_id: String,
    session_id: String,
    command: String,
    timeout_secs: Option<u64>,
    workspace_host_path: Option<String>,
    allow_delete: Option<bool>,
    unsandboxed_ack: Option<bool>,
    exec_mode: Option<String>,
    docker_network: Option<String>,
) -> Result<SandboxOutcome, String> {
    let cmd_text = command.trim().to_string();
    if cmd_text.is_empty() {
        return Err("命令为空".into());
    }

    if crate::sandbox::danger::needs_delete_confirmation(&cmd_text) && !allow_delete.unwrap_or(false) {
        return Ok(SandboxOutcome {
            status: "needs_confirm".into(),
            reason: Some("该命令可能删除文件或破坏系统，请先确认。".into()),
        });
    }

    let mode = exec_mode.unwrap_or_else(|| "docker".to_string()).to_lowercase();
    if mode != "docker" && !unsandboxed_ack.unwrap_or(false) {
        return Err("UNSANDBOXED_MODE_REQUIRES_ACK: wsl/windows 模式会直接操作宿主机，请先在设置中勾选知悉风险并确认。".into());
    }
    let network = docker_network.unwrap_or_else(|| "bridge".to_string()).to_lowercase();
    let timeout_ms = timeout_secs.unwrap_or(120).clamp(10, 600) * 1000;

    let (mut child, label) = match mode.as_str() {
        "docker" => {
            let name =
                ensure_session_container(&session_id, workspace_host_path.as_deref(), &network).await?;
            let mut c = Command::new("docker");
            c.args(["exec", &name, "sh", "-lc", &cmd_text])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            (
                c.spawn()
                    .map_err(|e| format!("启动 docker exec 失败: {}", e))?,
                format!("[sandbox/docker] container={} exec: {}", name, cmd_text),
            )
        }
        "wsl" => {
            let mut c = Command::new("wsl.exe");
            c.args(["-e", "bash", "-lc", &cmd_text])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            (
                c.spawn().map_err(|e| format!("启动 wsl.exe 失败: {}", e))?,
                format!("[sandbox/wsl] bash -lc: {}", cmd_text),
            )
        }
        "windows" => {
            let mut c = Command::new("powershell.exe");
            c.args(["-NoProfile", "-Command", &cmd_text])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            (
                c.spawn()
                    .map_err(|e| format!("启动 powershell.exe 失败: {}", e))?,
                format!("[sandbox/windows] powershell: {}", cmd_text),
            )
        }
        _ => return Err(format!("不支持的执行模式: {}（可选 docker/wsl/windows）", mode)),
    };

    let _ = app.emit("tool_log", ToolLogPayload {
        agent_id: agent_id.clone(),
        session_id: session_id.clone(),
        stream: "status".into(),
        chunk: label,
        done: false,
        exit_code: None,
    });

    let stdout = child.stdout.take().ok_or("无法捕获 stdout")?;
    let stderr = child.stderr.take().ok_or("无法捕获 stderr")?;

    let app_out = app.clone();
    let agent_out = agent_id.clone();
    let session_out = session_id.clone();
    let out_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let _ = app_out.emit("tool_log", ToolLogPayload {
                agent_id: agent_out.clone(),
                session_id: session_out.clone(),
                stream: "stdout".into(),
                chunk: line,
                done: false,
                exit_code: None,
            });
        }
    });

    let app_err = app.clone();
    let agent_err = agent_id.clone();
    let session_err = session_id.clone();
    let err_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let _ = app_err.emit("tool_log", ToolLogPayload {
                agent_id: agent_err.clone(),
                session_id: session_err.clone(),
                stream: "stderr".into(),
                chunk: line,
                done: false,
                exit_code: None,
            });
        }
    });

    let wait_result = timeout(Duration::from_millis(timeout_ms), child.wait()).await;

    let exit_code = match wait_result {
        Ok(Ok(status)) => status.code().unwrap_or(-1),
        Ok(Err(e)) => {
            let _ = out_task.await;
            let _ = err_task.await;
            return Err(format!("等待命令结束失败: {}", e));
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = out_task.await;
            let _ = err_task.await;
            let _ = app.emit("tool_log", ToolLogPayload {
                agent_id: agent_id.clone(),
                session_id: session_id.clone(),
                stream: "status".into(),
                chunk: format!("[sandbox] 命令超时（{}s），已终止", timeout_ms / 1000),
                done: true,
                exit_code: Some(124),
            });
            return Err(format!("沙盒命令执行超时（{}s，模式={}）。可能是命令卡住/扫描范围过大/目标网络不可达（若是 HTB 内网目标，请检查 WSL/VPN 路由）", timeout_ms / 1000, mode));
        }
    };

    let _ = out_task.await;
    let _ = err_task.await;

    let _ = app.emit("tool_log", ToolLogPayload {
        agent_id: agent_id.clone(),
        session_id: session_id.clone(),
        stream: "status".into(),
        chunk: format!("[sandbox] exit_code={}", exit_code),
        done: true,
        exit_code: Some(exit_code),
    });

    Ok(SandboxOutcome { status: "ok".into(), reason: None })
}

#[tauri::command]
pub async fn sandbox_destroy(session_id: String) -> Result<String, String> {
    let name = container_name(&session_id);
    let out = run_docker(&["rm", "-f", &name]).await?;
    if out.status.success() {
        Ok(format!("已清理容器 {}", name))
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if err.contains("No such container") {
            return Ok(format!("容器 {} 不存在（无需清理）", name));
        }
        Err(format!("清理容器失败: {}", err))
    }
}
