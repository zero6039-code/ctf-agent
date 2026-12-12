pub(super) fn looks_like_obfuscated_exec(lower: &str) -> bool {
    let b64 = lower.contains("base64") && (lower.contains(" -d") || lower.contains(" --decode"));
    let hex = lower.contains("xxd -r") || (lower.contains("printf") && lower.contains("\\x"));
    if (b64 || hex) && executes_decoded_output(lower) { return true; }

    let embedded = ["python3 -c", "python -c", "perl -e", "ruby -e", "node -e"]
        .iter().any(|p| lower.contains(*p));
    if !embedded { return false; }

    let write_risk = [
        "rmtree", "unlink", "os.remove", "os.system", "os.popen",
        "shutil.rmtree", "eval(", "exec(",
    ].iter().any(|p| lower.contains(p));
    let subprocess_risk = lower.contains("subprocess") && has_destructive_arg(lower);
    write_risk || subprocess_risk || contains_open_write(lower)
}

fn executes_decoded_output(lower: &str) -> bool {
    if pipes_into_interpreter(lower) { return true; }
    if lower.contains("$(") || lower.contains('`') { return true; }
    if lower.contains("eval ") { return true; }
    if lower.contains(" -c ") || lower.contains(" -c\"") || lower.contains(" -c'") {
        if lower.contains("bash") || lower.contains("sh ")
            || lower.contains("sh\"") || lower.contains("/sh")
            || lower.contains("zsh") || lower.contains("dash") {
            return true;
        }
    }
    false
}

fn pipes_into_interpreter(lower: &str) -> bool {
    lower.split('|').skip(1).any(|part| {
        let first = part.trim_start().split_whitespace().next().unwrap_or("");
        let name = first.rsplit('/').next().unwrap_or("");
        matches!(name,
            "sh" | "bash" | "zsh" | "dash" | "python" | "python2" | "python3"
                | "perl" | "ruby" | "node" | "nodejs" | "php")
    })
}

fn has_destructive_arg(lower: &str) -> bool {
    let cleaned: String = lower.chars()
        .map(|c| if "[](){}'\",;".contains(c) { ' ' } else { c }).collect();
    cleaned.split_whitespace().any(|w| {
        matches!(w,
            "rm" | "rmdir" | "unlink" | "shred" | "srm" | "wipe"
                | "mkfs" | "fdisk" | "parted" | "mkswap" | "dd"
                | "shutdown" | "reboot" | "poweroff" | "halt")
    })
}

fn contains_open_write(s: &str) -> bool {
    for (i, _) in s.match_indices("open(") {
        let before_ok = i == 0 || {
            let b = s.as_bytes()[i - 1];
            !(b.is_ascii_alphanumeric() || b == b'_')
        };
        if !before_ok { continue; }
        let rest = &s[i..(i + 120).min(s.len())];
        if ["'w'", "\"w\"", "'a'", "\"a\"", "'x'", "\"x\"",
            "'w+'", "\"w+\"", "'wb'", "\"wb\"", "'ab'", "\"ab\""]
            .iter().any(|m| rest.contains(m)) {
            return true;
        }
    }
    false
}
