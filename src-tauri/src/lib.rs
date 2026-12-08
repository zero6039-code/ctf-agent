use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use futures_util::StreamExt;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::time::{timeout, Duration};

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Message {
    pub role: String,
    pub content: String,
}

#[derive(Serialize)]
struct ApiRequest {
    model: String,
    messages: Vec<Message>,
    temperature: f32,
    max_tokens: u32,
    stream: bool,
}

#[derive(Deserialize, Debug, Clone)]
struct DeltaMessage {
    pub content: Option<String>,
    pub reasoning_content: Option<String>,
}

#[derive(Deserialize, Debug)]
struct ApiChoice {
    delta: DeltaMessage,
}

#[derive(Deserialize, Debug)]
struct ApiResponse {
    choices: Vec<ApiChoice>,
}

#[derive(Clone, Serialize)]
struct StreamPayload {
    pub agent_id: String,
    // 发起本次请求的会话 ID：前端据此把流式内容写回正确的会话，
    // 而不是永远写入当前激活会话（避免后台会话串台）。
    pub session_id: String,
    pub content: String,
    pub reasoning: String,
    pub done: bool,
}

#[derive(Clone, Serialize)]
struct ToolLogPayload {
    pub agent_id: String,
    pub session_id: String,
    pub stream: String, // "stdout" | "stderr" | "status"
    pub chunk: String,
    pub done: bool,
    pub exit_code: Option<i32>,
}

fn sanitize_session_id(session_id: &str) -> String {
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

fn container_name(session_id: &str) -> String {
    format!("ctf-{}", sanitize_session_id(session_id))
}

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
    Ok(Some(content))
}

#[tauri::command]
fn save_app_config(app: AppHandle, content: String) -> Result<(), String> {
    let path = config_path(&app)?;
    std::fs::write(&path, content).map_err(|e| format!("保存配置失败: {}", e))?;
    // config.json 中明文保存了所有 Agent 的 API Key。Unix 上收紧为仅本人可读写（0600），
    // 避免同机其他账号或进程读取。
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)) {
            eprintln!("设置配置权限失败: {}", e);
        }
    }
    Ok(())
}

// 危险命令检测：按 shell 片段/命令位置匹配，避免 "echo confirm" 之类的误报。
// 覆盖删除文件、磁盘/系统破坏、远程脚本直接执行等场景。
fn needs_delete_confirmation(command: &str) -> bool {
    needs_delete_confirmation_inner(command, 0)
}

fn needs_delete_confirmation_inner(command: &str, depth: usize) -> bool {
    if depth > 3 {
        // 嵌套过深（多级 shell -c / eval），保守拦截。
        return true;
    }
    let lower = command.to_lowercase();

    // fork bomb: :(){ :|:& };:
    let compact: String = lower.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.contains(":|:&") {
        return true;
    }

    // curl/wget 管道给解释器直接执行
    if has_remote_pipe(&lower) {
        return true;
    }

    for segment in split_shell_segments(&lower) {
        let tokens = tokenize_shell(&segment);
        if tokens.is_empty() {
            continue;
        }
        if segment_is_destructive(&tokens, depth) {
            return true;
        }
    }
    false
}

fn split_shell_segments(s: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for c in s.chars() {
        if escaped {
            current.push(c);
            escaped = false;
            continue;
        }
        if c == '\\' && quote != Some('\'') {
            escaped = true;
            current.push(c);
            continue;
        }
        match quote {
            Some(q) => {
                current.push(c);
                if c == q {
                    quote = None;
                }
            }
            None => {
                if c == '\'' || c == '"' {
                    quote = Some(c);
                    current.push(c);
                } else if matches!(c, ';' | '\n' | '&' | '|' | '(' | ')' | '`') {
                    if current.trim().is_empty() {
                        current.clear();
                    } else {
                        segments.push(std::mem::take(&mut current));
                    }
                } else {
                    current.push(c);
                }
            }
        }
    }
    if !current.trim().is_empty() {
        segments.push(current);
    }
    segments
}

fn tokenize_shell(seg: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for c in seg.chars() {
        if escaped {
            current.push(c);
            escaped = false;
            continue;
        }
        if c == '\\' && quote != Some('\'') {
            escaped = true;
            continue;
        }
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                } else {
                    current.push(c);
                }
            }
            None => {
                if c == '\'' || c == '"' {
                    quote = Some(c);
                } else if c.is_whitespace() {
                    if !current.is_empty() {
                        tokens.push(std::mem::take(&mut current));
                    }
                } else {
                    current.push(c);
                }
            }
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn basename(s: &str) -> &str {
    let s = s.trim_matches(|c| {
        matches!(
            c,
            '(' | ')' | '\'' | '"' | '`' | '{' | '}' | '[' | ']' | ',' | ';'
        )
    });
    s.rsplit(|c| c == '/' || c == '\\').next().unwrap_or(s)
}

fn strip_exe(s: &str) -> &str {
    for ext in [".exe", ".com", ".bat", ".cmd", ".ps1"] {
        if let Some(stripped) = s.strip_suffix(ext) {
            return stripped;
        }
    }
    s
}

fn cmd_name(token: &str) -> String {
    strip_exe(basename(token)).to_string()
}

fn is_env_assignment(t: &str) -> bool {
    if let Some(eq) = t.find('=') {
        let name = &t[..eq];
        !name.is_empty()
            && !name.contains('/')
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_')
    } else {
        false
    }
}

fn skip_options(tokens: &[String], mut i: usize, value_flags: &[&str]) -> usize {
    while i < tokens.len() {
        let t = &tokens[i];
        if t == "-" || !t.starts_with('-') {
            break;
        }
        let flag = t.split('=').next().unwrap_or(t);
        let inline_value = t.contains('=');
        i += 1;
        if !inline_value && value_flags.contains(&flag) && i < tokens.len() {
            i += 1;
        }
    }
    i
}

fn skip_wrappers(tokens: &[String], start: usize) -> usize {
    let mut i = start;
    let mut guard = 0;
    loop {
        guard += 1;
        if guard > 40 {
            return i;
        }
        while i < tokens.len() && is_env_assignment(&tokens[i]) {
            i += 1;
        }
        if i >= tokens.len() {
            return i;
        }
        let cmd = cmd_name(&tokens[i]);
        let next = match cmd.as_str() {
            "sudo" | "doas" => skip_options(
                tokens,
                i + 1,
                &[
                    "-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-c",
                    "--chdir", "-r", "--role", "-t", "--type", "-d", "--close-from",
                ],
            ),
            "env" => skip_options(
                tokens,
                i + 1,
                &[
                    "-u",
                    "--unset",
                    "-c",
                    "--chdir",
                    "-s",
                    "--split-string",
                    "-p",
                    "--path",
                ],
            ),
            "nohup" | "time" | "command" | "builtin" | "exec" | "!" => {
                skip_options(tokens, i + 1, &[])
            }
            "nice" => skip_options(tokens, i + 1, &["-n", "--adjustment"]),
            "ionice" => skip_options(
                tokens,
                i + 1,
                &[
                    "-c",
                    "--class",
                    "-n",
                    "--classdata",
                    "-p",
                    "--pid",
                    "-u",
                    "--uid",
                ],
            ),
            "stdbuf" => skip_options(
                tokens,
                i + 1,
                &["-i", "-o", "-e", "--input", "--output", "--error"],
            ),
            "strace" | "ltrace" => skip_options(
                tokens,
                i + 1,
                &["-o", "-e", "-p", "-s", "-u", "-a", "-b", "-i", "-x"],
            ),
            "timeout" => {
                let mut j = skip_options(tokens, i + 1, &["-s", "--signal", "-k", "--kill-after"]);
                if j < tokens.len() && !tokens[j].starts_with('-') {
                    j += 1;
                }
                j
            }
            "xargs" => skip_options(
                tokens,
                i + 1,
                &[
                    "-a",
                    "--arg-file",
                    "-d",
                    "--delimiter",
                    "-e",
                    "--eof",
                    "-i",
                    "--replace",
                    "-l",
                    "--max-lines",
                    "-n",
                    "--max-args",
                    "-p",
                    "--max-procs",
                    "-s",
                    "--max-chars",
                    "-j",
                    "--process-slot-var",
                ],
            ),
            "busybox" => i + 1,
            _ => return i,
        };
        if next == i {
            return i;
        }
        i = next;
    }
}

fn is_interpreter(cmd: &str) -> bool {
    matches!(
        cmd,
        "sh" | "bash"
            | "zsh"
            | "dash"
            | "ksh"
            | "fish"
            | "csh"
            | "tcsh"
            | "python"
            | "python2"
            | "python3"
            | "perl"
            | "ruby"
            | "node"
            | "nodejs"
            | "php"
            | "lua"
            | "powershell"
            | "pwsh"
            | "cmd"
            | "iex"
            | "wscript"
            | "cscript"
    ) || cmd.starts_with("python3.")
}

fn is_shell_like(cmd: &str) -> bool {
    matches!(
        cmd,
        "sh" | "bash"
            | "zsh"
            | "dash"
            | "ksh"
            | "fish"
            | "csh"
            | "tcsh"
            | "powershell"
            | "pwsh"
            | "cmd"
    )
}

fn contains_fetch(s: &str) -> bool {
    [
        "curl",
        "wget",
        "iwr",
        "invoke-webrequest",
        "invoke-restmethod",
        "fetch ",
    ]
    .iter()
    .any(|k| s.contains(k))
}

fn first_command(rest: &str) -> Option<String> {
    let tokens = tokenize_shell(rest);
    let i = skip_wrappers(&tokens, 0);
    tokens.get(i).map(|t| cmd_name(t))
}

fn has_remote_pipe(lower: &str) -> bool {
    if !contains_fetch(lower) {
        return false;
    }
    let mut iter = lower.char_indices().peekable();
    while let Some((_, c)) = iter.next() {
        if c != '|' {
            continue;
        }
        if matches!(iter.peek(), Some((_, '|'))) {
            iter.next();
            continue;
        }
        let rest: String = iter.clone().map(|(_, c)| c).collect();
        let rest = rest.trim_start();
        if let Some(cmd) = first_command(rest) {
            if is_interpreter(&cmd) {
                return true;
            }
        }
    }
    false
}

fn is_delete_command(cmd: &str) -> bool {
    matches!(
        cmd,
        "rm" | "rmdir"
            | "unlink"
            | "shred"
            | "srm"
            | "wipe"
            | "del"
            | "erase"
            | "rd"
            | "remove-item"
            | "ri"
            | "clear-content"
    )
}

fn is_disk_command(cmd: &str) -> bool {
    cmd.starts_with("mkfs")
        || matches!(
            cmd,
            "wipefs"
                | "fdisk"
                | "sfdisk"
                | "cfdisk"
                | "gdisk"
                | "sgdisk"
                | "parted"
                | "mkswap"
                | "diskpart"
                | "format"
                | "clear-disk"
        )
}

fn is_unsafe_device_path(p: &str) -> bool {
    let p = p.trim_matches(|c| c == '\'' || c == '"');
    if p.starts_with("/dev/fd/") {
        return false;
    }
    if !p.starts_with("/dev/") {
        return false;
    }
    !matches!(
        p,
        "/dev/null"
            | "/dev/zero"
            | "/dev/stdout"
            | "/dev/stderr"
            | "/dev/random"
            | "/dev/urandom"
            | "/dev/tty"
    )
}

fn is_unsafe_device_write(t: &str) -> bool {
    t.strip_prefix("of=")
        .map(is_unsafe_device_path)
        .unwrap_or(false)
}

fn redirects_to_device(tokens: &[String]) -> bool {
    for (i, t) in tokens.iter().enumerate() {
        if let Some(pos) = t.find('>') {
            let rest = t[pos + 1..].trim_start_matches('>');
            if !rest.is_empty() {
                if is_unsafe_device_path(rest) {
                    return true;
                }
            } else if let Some(next) = tokens.get(i + 1) {
                if is_unsafe_device_path(next) {
                    return true;
                }
            }
        }
    }
    false
}

fn truncates_to_zero(args: &[String]) -> bool {
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "-s" || a == "--size" {
            return args
                .get(i + 1)
                .map(|v| v == "0" || v == "+0")
                .unwrap_or(false);
        }
        if let Some(v) = a.strip_prefix("--size=") {
            return v == "0";
        }
        if let Some(v) = a.strip_prefix("-s") {
            if !v.is_empty() {
                return v == "0";
            }
        }
        i += 1;
    }
    false
}

fn is_system_path(p: &str) -> bool {
    let trimmed = p.trim_end_matches('/');
    let p = if trimmed.is_empty() { "/" } else { trimmed };
    if p == "/" || p == "/*" {
        return true;
    }
    [
        "/etc", "/usr", "/bin", "/sbin", "/boot", "/lib", "/lib64", "/dev", "/proc", "/sys",
        "/var", "/root", "/opt", "/srv", "/run",
    ]
    .iter()
    .any(|sys| p == *sys || p.starts_with(&format!("{}/", sys)))
}

fn recursive_perm_on_system(args: &[String]) -> bool {
    let recursive = args.iter().any(|a| {
        a == "-r"
            || a == "--recursive"
            || (a.starts_with('-') && !a.starts_with("--") && a[1..].chars().any(|c| c == 'r'))
    });
    if !recursive {
        return false;
    }
    args.iter()
        .filter(|a| !a.starts_with('-'))
        .any(|a| is_system_path(a))
}

fn git_subcommand(args: &[String]) -> Option<&str> {
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "-c"
            || a == "-C"
            || a == "--git-dir"
            || a == "--work-tree"
            || a == "--namespace"
            || a == "--config-env"
        {
            i += 2;
            continue;
        }
        if a.starts_with('-') {
            i += 1;
            continue;
        }
        return Some(a);
    }
    None
}

fn find_is_destructive(args: &[String], depth: usize) -> bool {
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-delete" => return true,
            "-exec" | "-execdir" | "-ok" | "-okdir" => {
                let rest = &args[i + 1..];
                if segment_is_destructive(rest, depth + 1) {
                    return true;
                }
            }
            _ => {}
        }
        i += 1;
    }
    false
}

fn segment_is_destructive(tokens: &[String], depth: usize) -> bool {
    let start = skip_wrappers(tokens, 0);
    if start >= tokens.len() {
        return false;
    }
    let cmd = cmd_name(&tokens[start]);
    let args = &tokens[start + 1..];

    if is_interpreter(&cmd) {
        let code_flag = args.iter().position(|a| {
            matches!(
                a.as_str(),
                "-c" | "/c" | "/k" | "-command" | "--command" | "-encodedcommand" | "-enc"
            )
        });
        if let Some(pos) = code_flag {
            let flag = args[pos].as_str();
            if matches!(flag, "-encodedcommand" | "-enc") {
                return true;
            }
            if depth >= 3 {
                return true;
            }
            let payload = args[pos + 1..].join(" ");
            if is_shell_like(&cmd) && contains_fetch(&payload) {
                return true;
            }
            return needs_delete_confirmation_inner(&payload, depth + 1);
        }
        return false;
    }

    if cmd == "eval" {
        if depth >= 3 {
            return true;
        }
        let payload = args.join(" ");
        if contains_fetch(&payload) {
            return true;
        }
        return needs_delete_confirmation_inner(&payload, depth + 1);
    }

    if cmd == "truncate" {
        return truncates_to_zero(args);
    }
    if is_delete_command(&cmd) || is_disk_command(&cmd) {
        return true;
    }
    if matches!(cmd.as_str(), "shutdown" | "reboot" | "poweroff" | "halt") {
        return true;
    }
    if cmd == "systemctl" {
        return args.iter().any(|a| {
            matches!(
                a.as_str(),
                "poweroff" | "reboot" | "halt" | "kexec" | "suspend" | "hibernate" | "rescue"
                    | "emergency"
            )
        });
    }
    if cmd == "init" || cmd == "telinit" {
        return args.iter().any(|a| matches!(a.as_str(), "0" | "6" | "s"));
    }
    if cmd == "git" {
        match git_subcommand(args) {
            Some("clean") => return true,
            Some("reset") => return args.iter().any(|a| a == "--hard"),
            Some("checkout") => return args.iter().any(|a| a == "--" || a == "."),
            _ => {}
        }
    }
    if cmd == "find" {
        return find_is_destructive(args, depth);
    }
    if cmd == "dd" {
        return args.iter().any(|a| is_unsafe_device_write(a));
    }
    if cmd == "tee" {
        return args.iter().any(|a| is_unsafe_device_path(a));
    }
    if matches!(cmd.as_str(), "chmod" | "chown" | "chgrp") {
        return recursive_perm_on_system(args);
    }
    if cmd == "rsync" {
        return args
            .iter()
            .any(|a| a == "--delete" || a.starts_with("--delete-") || a == "--remove-source-files");
    }
    if cmd == "robocopy" {
        return args
            .iter()
            .any(|a| matches!(a.as_str(), "/mir" | "/purge" | "/mov" | "/move"));
    }
    redirects_to_device(tokens)
}

async fn run_docker(args: &[&str]) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("docker");
    cmd.args(args);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.output().await.map_err(|e| format!("执行 docker 失败（请确认 WSL/Docker 可用）: {}", e))
}

async fn ensure_session_container(
    session_id: &str,
    workspace_host_path: Option<&str>,
    docker_network: &str,
) -> Result<String, String> {
    let name = container_name(session_id);
    let network = if docker_network == "host" { "host" } else { "bridge" };

    // Check if container exists
    let inspect = run_docker(&["inspect", "-f", "{{.State.Running}}", &name]).await?;
    if inspect.status.success() {
        let running = String::from_utf8_lossy(&inspect.stdout).trim().to_string();
        if running == "true" {
            return Ok(name);
        }
        // exists but stopped -> start
        let start = run_docker(&["start", &name]).await?;
        if !start.status.success() {
            return Err(format!(
                "启动已有容器失败: {}",
                String::from_utf8_lossy(&start.stderr).trim()
            ));
        }
        return Ok(name);
    }

    // Create new container (per session). No host mount by default.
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
    ];

    if let Some(host_path) = workspace_host_path {
        let p = host_path.trim();
        if !p.is_empty() {
            // Only mount when explicitly provided (dedicated workspace).
            args.push("-v".into());
            args.push(format!("{}:/work", p));
        }
    }

    // Keep container alive; commands run via docker exec.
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

    // Prepare /work when no mount is used.
    let _ = run_docker(&["exec", &name, "sh", "-lc", "mkdir -p /work"]).await?;
    Ok(name)
}

#[tauri::command]
async fn sandbox_exec(
    app: AppHandle,
    agent_id: String,
    session_id: String,
    command: String,
    timeout_secs: Option<u64>,
    workspace_host_path: Option<String>,
    allow_delete: Option<bool>,
    exec_mode: Option<String>,
    docker_network: Option<String>,
) -> Result<(), String> {
    let cmd_text = command.trim().to_string();
    if cmd_text.is_empty() {
        return Err("命令为空".into());
    }

    if needs_delete_confirmation(&cmd_text) && !allow_delete.unwrap_or(false) {
        return Err("DELETE_CONFIRMATION_REQUIRED: 该命令可能删除文件或破坏系统，请先确认。".into());
    }

    let mode = exec_mode.unwrap_or_else(|| "docker".to_string()).to_lowercase();
    let network = docker_network.unwrap_or_else(|| "bridge".to_string()).to_lowercase();
    let timeout_ms = timeout_secs.unwrap_or(120).max(1) * 1000;

    let (mut child, label) = match mode.as_str() {
        "docker" => {
            let name = ensure_session_container(&session_id, workspace_host_path.as_deref(), &network).await?;
            let mut c = Command::new("docker");
            c.args(["exec", &name, "sh", "-lc", &cmd_text])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            (c.spawn().map_err(|e| format!("启动 docker exec 失败: {}", e))?, format!("[sandbox/docker] container={} exec: {}", name, cmd_text))
        }
        "wsl" => {
            // Run directly in WSL Linux env (reuses your local tools; better for VPN-routed workflows in many setups)
            let mut c = Command::new("wsl.exe");
            c.args(["-e", "bash", "-lc", &cmd_text])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            (c.spawn().map_err(|e| format!("启动 wsl.exe 失败: {}", e))?, format!("[sandbox/wsl] bash -lc: {}", cmd_text))
        }
        "windows" => {
            let mut c = Command::new("powershell.exe");
            c.args(["-NoProfile", "-Command", &cmd_text])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            (c.spawn().map_err(|e| format!("启动 powershell.exe 失败: {}", e))?, format!("[sandbox/windows] powershell: {}", cmd_text))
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

    Ok(())
}

#[tauri::command]
async fn sandbox_destroy(session_id: String) -> Result<String, String> {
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

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => { in_tag = false; out.push(' '); }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn decode_basic_entities(input: &str) -> String {
    input
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
}

fn extract_attr(tag: &str, name: &str) -> Option<String> {
    // supports href="..." and href='...'
    for quote in ['"', '\''] {
        let key = format!("{}={}", name, quote);
        if let Some(start) = tag.find(&key) {
            let from = start + key.len();
            if let Some(end_rel) = tag[from..].find(quote) {
                return Some(tag[from..from + end_rel].to_string());
            }
        }
    }
    None
}

fn normalize_ddg_link(raw: &str) -> String {
    let link = decode_basic_entities(raw).trim().to_string();
    if link.starts_with("//") {
        return format!("https:{}", link);
    }
    // unwrap DDG redirect: /l/?uddg=<urlencoded>
    if link.contains("duckduckgo.com/l/?") || link.starts_with("/l/?") {
        if let Some(u_pos) = link.find("uddg=") {
            let rest = &link[u_pos + 5..];
            let encoded = rest.split('&').next().unwrap_or(rest);
            let decoded = urlencoding::decode(encoded).unwrap_or_else(|_| encoded.into()).to_string();
            if decoded.starts_with("http://") || decoded.starts_with("https://") {
                return decoded;
            }
        }
    }
    link
}

#[tauri::command]
async fn web_search(query: String, limit: Option<usize>) -> Result<String, String> {
    let q = query.trim().to_string();
    if q.is_empty() {
        return Err("搜索关键词不能为空".into());
    }
    let max_items = limit.unwrap_or(5).clamp(1, 8);
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| format!("创建 HTTP Client 失败: {}", e))?;

    // Try DDG html endpoint first, then lite endpoint as fallback.
    let endpoints = vec![
        format!("https://html.duckduckgo.com/html/?q={}", urlencoding::encode(&q)),
        format!("https://duckduckgo.com/html/?q={}", urlencoding::encode(&q)),
        format!("https://lite.duckduckgo.com/lite/?q={}", urlencoding::encode(&q)),
    ];

    let mut last_err = String::new();
    let mut html = String::new();
    let mut fetched = false;
    for url in endpoints {
        let resp = client
            .get(&url)
            .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36")
            .header("Accept", "text/html,application/xhtml+xml")
            .send()
            .await;
        match resp {
            Ok(r) => {
                if !r.status().is_success() {
                    last_err = format!("搜索请求失败: HTTP {}", r.status());
                    continue;
                }
                match r.text().await {
                    Ok(t) => { html = t; fetched = true; break; }
                    Err(e) => { last_err = format!("读取搜索结果失败: {}", e); continue; }
                }
            }
            Err(e) => { last_err = format!("联网搜索失败: {}", e); continue; }
        }
    }

    if !fetched {
        return Err(if last_err.is_empty() { "联网搜索失败：未知错误".into() } else { last_err });
    }

    let mut results: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut pos = 0usize;
    while let Some(rel) = html[pos..].find("result__a") {
        let marker = pos + rel;
        // backtrack to the opening <a tag
        let tag_start = html[..marker].rfind("<a").unwrap_or(marker);
        let Some(tag_end_rel) = html[tag_start..].find('>') else { pos = marker + 9; continue; };
        let tag_end = tag_start + tag_end_rel;
        let tag = &html[tag_start..=tag_end];

        let href_raw = extract_attr(tag, "href").unwrap_or_default();
        let text_start = tag_end + 1;
        let Some(text_end_rel) = html[text_start..].find("</a>") else { pos = text_start; continue; };
        let title_raw = &html[text_start..text_start + text_end_rel];
        let title = decode_basic_entities(&strip_html_tags(title_raw)).trim().to_string();
        let link = normalize_ddg_link(&href_raw);

        if !title.is_empty() && (link.starts_with("http://") || link.starts_with("https://")) && !seen.contains(&link) {
            // try to capture nearby snippet
            let snippet_window_start = text_start + text_end_rel;
            let snippet_window_end = (snippet_window_start + 1200).min(html.len());
            let window = &html[snippet_window_start..snippet_window_end];
            let snippet = if let Some(srel) = window.find("result__snippet") {
                let sidx = snippet_window_start + srel;
                if let Some(gt_rel) = html[sidx..].find('>') {
                    let sstart = sidx + gt_rel + 1;
                    let send = html[sstart..].find("</").map(|x| sstart + x).unwrap_or((sstart + 300).min(html.len()));
                    decode_basic_entities(&strip_html_tags(&html[sstart..send])).trim().to_string()
                } else { String::new() }
            } else { String::new() };

            seen.insert(link.clone());
            if snippet.is_empty() {
                results.push(format!("{}. {}\n{}", results.len() + 1, title, link));
            } else {
                results.push(format!("{}. {}\n{}\n{}", results.len() + 1, title, link, snippet));
            }
            if results.len() >= max_items { break; }
        }
        pos = text_start + text_end_rel + 4;
    }

    if results.is_empty() {
        // fallback: extract any http links with titles from anchors (lite page shape varies)
        let mut p = 0usize;
        while let Some(a_rel) = html[p..].find("<a") {
            let a_start = p + a_rel;
            let Some(a_tag_end_rel) = html[a_start..].find('>') else { break; };
            let a_tag_end = a_start + a_tag_end_rel;
            let tag = &html[a_start..=a_tag_end];
            let href_raw = extract_attr(tag, "href").unwrap_or_default();
            let text_start = a_tag_end + 1;
            let Some(text_end_rel) = html[text_start..].find("</a>") else { p = text_start; continue; };
            let title = decode_basic_entities(&strip_html_tags(&html[text_start..text_start + text_end_rel])).trim().to_string();
            let link = normalize_ddg_link(&href_raw);
            let lower = link.to_lowercase();
            if !title.is_empty()
                && (link.starts_with("http://") || link.starts_with("https://"))
                && !lower.contains("duckduckgo.com")
                && !lower.contains("duck.com")
                && !seen.contains(&link)
                && title.len() > 6
            {
                seen.insert(link.clone());
                results.push(format!("{}. {}\n{}", results.len() + 1, title, link));
                if results.len() >= max_items { break; }
            }
            p = text_start + text_end_rel + 4;
        }
    }

    if results.is_empty() {
        return Ok(format!("未解析到可用搜索结果（query={}）。建议改用更具体关键词，或在沙盒内用 curl/wget 直接访问目标页面。", q));
    }
    Ok(format!("搜索关键词: {}\n\n{}", q, results.join("\n\n")))
}

#[tauri::command]
async fn call_ai_agent(
    app: AppHandle,
    agent_id: String,
    session_id: String,
    api_key: String,
    base_url: String,
    model: String,
    messages: Vec<Message>,
) -> Result<(), String> {
    if api_key.trim().is_empty() {
        return Err("请先在左下角设置中填入 API Key".into());
    }

    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| format!("创建 HTTP Client 失败: {}", e))?;

    let clean_base = base_url.trim_end_matches('/');
    let url = format!("{}/chat/completions", clean_base);

    let req_body = ApiRequest {
        model,
        messages,
        temperature: 0.6,
        max_tokens: 4096,
        stream: true,
    };

    let res = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&req_body)
        .send()
        .await
        .map_err(|e| format!("网络请求失败: {}", e))?;

    if !res.status().is_success() {
        let error_text = res.text().await.unwrap_or_default();
        return Err(format!("API 返回错误: {}", error_text));
    }

    let mut stream = res.bytes_stream();
    let mut buffer = String::new();

    while let Some(chunk_result) = stream.next().await {
        match chunk_result {
            Ok(bytes) => {
                if let Ok(text) = String::from_utf8(bytes.to_vec()) {
                    buffer.push_str(&text);
                    let normalized = buffer.replace("\r\n", "\n");
                    buffer = normalized;

                    while let Some(pos) = buffer.find("\n\n") {
                        let event = buffer[..pos].to_string();
                        buffer = buffer[pos + 2..].to_string();

                        for line in event.lines() {
                            if line.starts_with("data: ") && line != "data: [DONE]" {
                                let json_str = line.trim_start_matches("data: ").trim();
                                if let Ok(api_res) = serde_json::from_str::<ApiResponse>(json_str) {
                                    if let Some(choice) = api_res.choices.first() {
                                        let content = choice.delta.content.clone().unwrap_or_default();
                                        let reasoning = choice.delta.reasoning_content.clone().unwrap_or_default();
                                        
                                        if !content.is_empty() || !reasoning.is_empty() {
                                            let _ = app.emit("stream_chunk", StreamPayload {
                                                agent_id: agent_id.clone(),
                                                session_id: session_id.clone(),
                                                content,
                                                reasoning,
                                                done: false,
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Err(e) => {
                println!("Stream error: {}", e);
                break;
            }
        }
    }

    let _ = app.emit("stream_chunk", StreamPayload {
        agent_id: agent_id.clone(),
        session_id: session_id.clone(),
        content: "".into(),
        reasoning: "".into(),
        done: true,
    });

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            call_ai_agent,
            sandbox_exec,
            sandbox_destroy,
            load_app_config,
            save_app_config,
            web_search
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
