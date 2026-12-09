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
    let mount = workspace_host_path.map(str::trim).filter(|p| !p.is_empty());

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
        let hardened = readonly && (mount.is_none() || cap_add.contains("dac_override"));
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
