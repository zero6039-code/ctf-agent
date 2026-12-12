
pub(super) fn is_unsafe_device_path(p: &str) -> bool {
    let p = p.trim_matches(|c| c == '\'' || c == '"');
    if p.starts_with("/dev/fd/") {
        return false;
    }
    if !p.starts_with("/dev/") {
        return false;
    }
    !matches!(
        p,
        "/dev/null" | "/dev/zero" | "/dev/stdout" | "/dev/stderr"
            | "/dev/random" | "/dev/urandom" | "/dev/tty"
    )
}

pub(super) fn is_unsafe_device_write(t: &str) -> bool {
    t.strip_prefix("of=").map(is_unsafe_device_path).unwrap_or(false)
}

pub(super) fn redirects_to_device(tokens: &[String]) -> bool {
    for (i, t) in tokens.iter().enumerate() {
        if let Some(pos) = t.find('>') {
            let rest = t[pos + 1..].trim_start_matches('>');
            if !rest.is_empty() {
                if is_unsafe_device_path(rest) { return true; }
            } else if let Some(next) = tokens.get(i + 1) {
                if is_unsafe_device_path(next) { return true; }
            }
        }
    }
    false
}

pub(super) fn truncates_to_zero(args: &[String]) -> bool {
    for (i, a) in args.iter().enumerate() {
        if a == "-s" || a == "--size" {
            return args.get(i + 1).map(|v| v == "0" || v == "+0").unwrap_or(false);
        }
        if let Some(v) = a.strip_prefix("--size=") { return v == "0"; }
        if let Some(v) = a.strip_prefix("-s") { if !v.is_empty() { return v == "0"; } }
    }
    false
}

pub(super) fn is_system_path(p: &str) -> bool {
    let trimmed = p.trim_end_matches('/');
    let p = if trimmed.is_empty() { "/" } else { trimmed };
    if p == "/" || p == "/*" { return true; }
    ["/etc", "/usr", "/bin", "/sbin", "/boot", "/lib", "/lib64", "/dev", "/proc",
     "/sys", "/var", "/root", "/opt", "/srv", "/run"]
        .iter()
        .any(|sys| p == *sys || p.starts_with(&format!("{}/", sys)))
}
