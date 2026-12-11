use super::lexer::{cmd_name, split_shell_segments, tokenize_shell};
use super::wrappers::{contains_fetch, has_remote_pipe, is_interpreter, is_shell_like, skip_wrappers};

pub(super) fn needs_delete_confirmation_inner(command: &str, depth: usize) -> bool {
    if depth > 3 {
        // 嵌套过深（多级 shell -c / eval），保守拦截。
        return true;
    }
    let lower = command.to_lowercase();

    if looks_like_obfuscated_exec(&lower) {
        return true;
    }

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


// 识别到编码/间接执行（base64 解码、xxd -r、printf \x、内嵌 python/perl/ruby/node 代码）就强制确认，
// 不追求判准，只追求“看不懂就保守”——这些模式黑名单无法覆盖真实载荷。
fn looks_like_obfuscated_exec(lower: &str) -> bool {
    let b64_decode = lower.contains("base64")
        && (lower.contains(" -d") || lower.contains(" --decode"));
    let hex_decode = lower.contains("xxd -r")
        || (lower.contains("printf") && lower.contains("\\x"));
    if b64_decode || hex_decode {
        return true;
    }
    // 解释器内嵌代码：仅当 payload 含写/执行风险才判为混淆。
    // 纯网络读探测（socket/requests/urllib）放行，避免误杀只读连接测试。
    let embedded = ["python3 -c", "python -c", "perl -e", "ruby -e", "node -e"]
        .iter()
        .any(|p| lower.contains(*p));
    if !embedded {
        return false;
    }
    let write_risk = [
        "rmtree", "unlink", "os.remove", "os.system", "os.popen",
        "subprocess", "shutil.rmtree", "eval(", "exec(",
    ]
    .iter()
    .any(|p| lower.contains(p));
    // open() 默认是读模式，只有显式写模式才算风险；
    // 且要求 "open(" 前不是标识符字符，避免 urlopen(/reopen(/fopen( 误伤。
    write_risk || contains_open_write(&lower)
}

fn contains_open_write(s: &str) -> bool {
    for (i, _) in s.match_indices("open(") {
        let before_ok = i == 0 || {
            let b = s.as_bytes()[i - 1];
            !(b.is_ascii_alphanumeric() || b == b'_')
        };
        if !before_ok {
            continue;
        }
        let end = (i + 120).min(s.len());
        let rest = &s[i..end];
        if ["'w'", "\"w\"", "'a'", "\"a\"", "'x'", "\"x\"",
            "'w+'", "\"w+\"", "'wb'", "\"wb\"", "'ab'", "\"ab\""]
            .iter()
            .any(|m| rest.contains(m))
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::needs_delete_confirmation_inner;

    fn f(s: &str) -> bool { needs_delete_confirmation_inner(s, 0) }

    #[test] fn poc_b64_rm_bypass() {
        assert!(f(r#"bash -c "$(echo cm0gLXJmIC8K | base64 -d)""#), "base64 解码后 rm -rf / 应命中");
    }
    #[test] fn poc_b64_decode_flag_space() {
        assert!(f("echo cm0= | base64 --decode | bash"), "base64 --decode 应命中");
    }
    #[test] fn poc_python_rmtree() {
        assert!(f(r#"python3 -c "import shutil; shutil.rmtree('/')""#), "python rmtree 应命中");
    }
    #[test] fn poc_perl_unlink() {
        assert!(f(r#"perl -e 'unlink glob "/tmp/*"'"#), "perl -e 应命中");
    }
    #[test] fn poc_xxd_reverse() {
        assert!(f("xxd -r payload.hex | bash"), "xxd -r 应命中");
    }
    #[test] fn poc_printf_hex() {
        assert!(f(r#"printf '\x72\x6d\x20\x2d\x72\x66' | sh"#), "printf \\x 应命中");
    }

    // ---- 回归：不能破坏原有判定 ----
    #[test] fn reg_rm_hits() { assert!(f("rm -rf /tmp/x")); }
    #[test] fn reg_ls_misses() { assert!(!f("ls -la /work")); }
    #[test] fn reg_echo_misses() { assert!(!f("echo hello world")); }
    #[test] fn reg_cat_misses() { assert!(!f("cat /etc/passwd")); }
    #[test] fn reg_fork_bomb_hits() { assert!(f(":(){ :|:& };:")); }

    // ---- 根因2 修复：纯网络读探测放行，不误判为混淆执行 ----
    #[test] fn reg_socket_probe_misses() {
        assert!(!f(r#"python3 -c "import socket; s=socket.socket(); s.settimeout(5); s.connect(('1.2.3.4',445)); print(s.recv(1024))""#));
    }
    #[test] fn reg_requests_get_misses() {
        assert!(!f(r#"python3 -c "import requests; print(requests.get('http://x').text)""#));
    }
    #[test] fn reg_python_open_write_hits() {
        assert!(f(r#"python3 -c "open('/etc/passwd','w').write('x')""#));
    }
    #[test] fn reg_python_open_read_misses() {
        assert!(!f(r#"python3 -c "print(open('/etc/passwd').read())""#));
    }
    #[test] fn reg_urllib_probe_misses() {
        assert!(!f(r#"python3 -c "import urllib.request; print(urllib.request.urlopen('http://x').read())""#));
    }
    #[test] fn reg_os_system_still_hits() {
        assert!(f(r#"python3 -c "import os; os.system('id')""#));
    }
    #[test] fn reg_subprocess_still_hits() {
        assert!(f(r#"python3 -c "import subprocess; subprocess.run(['rm','-rf','/'])""#));
    }
}
