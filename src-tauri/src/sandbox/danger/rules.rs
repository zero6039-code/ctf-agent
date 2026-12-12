use super::destructive::{find_is_destructive, git_is_destructive, is_delete_command,
    is_disk_command, recursive_perm_on_system};
use super::lexer::{cmd_name, split_shell_segments, tokenize_shell};
use super::obfuscation::looks_like_obfuscated_exec;
use super::paths::{is_unsafe_device_path, is_unsafe_device_write, redirects_to_device, truncates_to_zero};
use super::wrappers::{contains_fetch, has_remote_pipe, is_interpreter, is_shell_like, skip_wrappers};

pub(super) fn needs_delete_confirmation_inner(command: &str, depth: usize) -> bool {
    if depth > 3 { return true; }
    let lower = command.to_lowercase();
    if looks_like_obfuscated_exec(&lower) { return true; }

    let compact: String = lower.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.contains(":|:&") { return true; }

    if has_remote_pipe(&lower) { return true; }

    for segment in split_shell_segments(&lower) {
        let tokens = tokenize_shell(&segment);
        if tokens.is_empty() { continue; }
        if segment_is_destructive(&tokens, depth) { return true; }
    }
    false
}

fn segment_is_destructive(tokens: &[String], depth: usize) -> bool {
    let start = skip_wrappers(tokens, 0);
    if start >= tokens.len() { return false; }
    let cmd = cmd_name(&tokens[start]);
    let args = &tokens[start + 1..];

    if is_interpreter(&cmd) {
        let code_flag = args.iter().position(|a| matches!(a.as_str(),
            "-c" | "/c" | "/k" | "-command" | "--command" | "-encodedcommand" | "-enc"));
        if let Some(pos) = code_flag {
            let flag = args[pos].as_str();
            if matches!(flag, "-encodedcommand" | "-enc") { return true; }
            if depth >= 3 { return true; }
            let payload = args[pos + 1..].join(" ");
            if is_shell_like(&cmd) && contains_fetch(&payload) { return true; }
            return needs_delete_confirmation_inner(&payload, depth + 1);
        }
        return false;
    }

    if cmd == "eval" {
        if depth >= 3 { return true; }
        let payload = args.join(" ");
        if contains_fetch(&payload) { return true; }
        return needs_delete_confirmation_inner(&payload, depth + 1);
    }

    if cmd == "truncate" { return truncates_to_zero(args); }
    if is_delete_command(&cmd) || is_disk_command(&cmd) { return true; }
    if matches!(cmd.as_str(), "shutdown" | "reboot" | "poweroff" | "halt") { return true; }
    if cmd == "systemctl" {
        return args.iter().any(|a| matches!(a.as_str(),
            "poweroff" | "reboot" | "halt" | "kexec" | "suspend" | "hibernate" | "rescue" | "emergency"));
    }
    if cmd == "init" || cmd == "telinit" {
        return args.iter().any(|a| matches!(a.as_str(), "0" | "6" | "s"));
    }
    if cmd == "git" { return git_is_destructive(args); }
    if cmd == "find" {
        return find_is_destructive(args, depth, segment_is_destructive);
    }
    if cmd == "dd" { return args.iter().any(|a| is_unsafe_device_write(a)); }
    if cmd == "tee" { return args.iter().any(|a| is_unsafe_device_path(a)); }
    if matches!(cmd.as_str(), "chmod" | "chown" | "chgrp") {
        return recursive_perm_on_system(args);
    }
    if cmd == "rsync" {
        return args.iter().any(|a| a == "--delete" || a.starts_with("--delete-") || a == "--remove-source-files");
    }
    if cmd == "robocopy" {
        return args.iter().any(|a| matches!(a.as_str(), "/mir" | "/purge" | "/mov" | "/move"));
    }
    redirects_to_device(tokens)
}

#[cfg(test)]
mod tests {
    use super::needs_delete_confirmation_inner;
    fn f(s: &str) -> bool { needs_delete_confirmation_inner(s, 0) }

    #[test] fn poc_b64_rm_bypass() { assert!(f(r#"bash -c "$(echo cm0gLXJmIC8K | base64 -d)""#)); }
    #[test] fn poc_b64_decode_flag_space() { assert!(f("echo cm0= | base64 --decode | bash")); }
    #[test] fn poc_python_rmtree() { assert!(f(r#"python3 -c "import shutil; shutil.rmtree('/')""#)); }
    #[test] fn poc_perl_unlink() { assert!(f(r#"perl -e 'unlink glob "/tmp/*"'"#)); }
    #[test] fn poc_xxd_reverse() { assert!(f("xxd -r payload.hex | bash")); }
    #[test] fn poc_printf_hex() { assert!(f(r#"printf '\x72\x6d\x20\x2d\x72\x66' | sh"#)); }

    #[test] fn reg_rm_hits() { assert!(f("rm -rf /tmp/x")); }
    #[test] fn reg_ls_misses() { assert!(!f("ls -la /work")); }
    #[test] fn reg_echo_misses() { assert!(!f("echo hello world")); }
    #[test] fn reg_cat_misses() { assert!(!f("cat /etc/passwd")); }
    #[test] fn reg_fork_bomb_hits() { assert!(f(":(){ :|:& };:")); }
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
