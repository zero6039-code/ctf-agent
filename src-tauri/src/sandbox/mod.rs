pub mod danger;

use std::process::Stdio;
use tokio::process::Command;

pub fn sanitize_session_id(session_id: &str) -> String {
    let mut out: String = session_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    if out.is_empty() {
        out = "default".to_string();
    }
    if out.len() > 40 {
        out.truncate(40);
    }
    out
}

pub fn container_name(session_id: &str) -> String {
    format!("ctf-{}", sanitize_session_id(session_id))
}

pub async fn run_docker(args: &[&str]) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("docker");
    cmd.args(args);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.output()
        .await
        .map_err(|e| format!("执行 docker 失败（请确认 WSL/Docker 可用）: {}", e))
}

pub async fn ensure_session_container(
    session_id: &str,
    workspace_host_path: Option<&str>,
    docker_network: &str,
) -> Result<String, String> {
    let name = container_name(session_id);
    let network = if docker_network == "host" { "host" } else { "bridge" };
    // 挂载语义：
    //   Some(非空路径) → 用户指定路径
    //   Some("")        → 自动持久路径 $HOME/.ctf-agent/workspaces/<sid>（按 session 隔离）
    //   None            → 显式禁用，退回 tmpfs（用户主动选择 / 旧配置缺字段）
    let mount: Option<String> = match workspace_host_path {
        None => None,
        Some(p) if !p.trim().is_empty() => Some(p.trim().to_string()),
        Some(_) => {
            let home = std::env::var("HOME").ok()
                .or_else(|| std::env::var("USERPROFILE").ok())
                .unwrap_or_else(|| "/tmp".to_string());
            let home_trim = home.trim_end_matches(|c| c == '/' || c == '\\');
            let default_path = format!(
                "{}/.ctf-agent/workspaces/{}",
                home_trim,
                sanitize_session_id(session_id)
            );
            // 目录不存在时预先创建，避免 docker -v 因权限错误失败。
            let _ = std::fs::create_dir_all(&default_path);
            Some(default_path)
        }
    };

    let inspect = run_docker(&[
        "inspect",
        "-f",
        "{{.State.Running}}|{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.CapAdd}}",
        &name,
    ])
    .await?;
    if inspect.status.success() {
        let info = String::from_utf8_lossy(&inspect.stdout).trim().to_string();
        let mut parts = info.split('|');
        let running = parts.next().unwrap_or("").trim() == "true";
        let readonly = parts.next().unwrap_or("").trim() == "true";
        let cap_add = parts.next().unwrap_or("").to_lowercase();
        // 有 mount 时要求 dac_override（旧的无权限容器会被重建升级）；
        // 显式 tmpfs（None）视为用户主动选择，不强制重建。
        let hardened = readonly && match &mount {
            Some(_) => cap_add.contains("dac_override"),
            None => true,
        };
        if !hardened {
            let _ = run_docker(&["rm", "-f", &name]).await?;
        } else {
            if running {
                return Ok(name);
            }
            let start = run_docker(&["start", &name]).await?;
            if !start.status.success() {
                return Err(format!(
                    "启动已有容器失败: {}",
                    String::from_utf8_lossy(&start.stderr).trim()
                ));
            }
            return Ok(name);
        }
    }

    let image = "ubuntu:24.04";
    let mut args: Vec<String> = vec![
        "run".into(),
        "-d".into(),
        "--name".into(),
        name.clone(),
        "--cpus".into(),
        "1".into(),
        "--memory".into(),
        "512m".into(),
        "--pids-limit".into(),
        "256".into(),
        "--network".into(),
        network.into(),
        "-w".into(),
        "/work".into(),
        "--cap-drop".into(),
        "ALL".into(),
        "--security-opt".into(),
        "no-new-privileges".into(),
        "--read-only".into(),
        "--tmpfs".into(),
        "/tmp:rw,size=64m".into(),
        "-e".into(),
        "HOME=/tmp".into(),
        "-e".into(),
        "TMPDIR=/tmp".into(),
    ];

    if let Some(p) = mount {
        args.push("--cap-add".into());
        args.push("DAC_OVERRIDE".into());
        args.push("-v".into());
        args.push(format!("{}:/work:rw", p));
    } else {
        args.push("--tmpfs".into());
        args.push("/work:rw,exec,size=512m".into());
    }

    args.push(image.into());
    args.push("sleep".into());
    args.push("infinity".into());

    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let create = run_docker(&arg_refs).await?;
    if !create.status.success() {
        return Err(format!(
            "创建沙盒容器失败: {}",
            String::from_utf8_lossy(&create.stderr).trim()
        ));
    }

    let _ = run_docker(&["exec", &name, "sh", "-lc", "mkdir -p /work"]).await?;
    Ok(name)
}
