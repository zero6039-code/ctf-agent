use super::lexer::{cmd_name, is_env_assignment, tokenize_shell};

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

pub(super) fn skip_wrappers(tokens: &[String], start: usize) -> usize {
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
                    "-u", "--unset", "-c", "--chdir", "-s", "--split-string", "-p", "--path",
                ],
            ),
            "nohup" | "time" | "command" | "builtin" | "exec" | "!" => {
                skip_options(tokens, i + 1, &[])
            }
            "nice" => skip_options(tokens, i + 1, &["-n", "--adjustment"]),
            "ionice" => skip_options(
                tokens,
                i + 1,
                &["-c", "--class", "-n", "--classdata", "-p", "--pid", "-u", "--uid"],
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
                    "-a", "--arg-file", "-d", "--delimiter", "-e", "--eof", "-i", "--replace",
                    "-l", "--max-lines", "-n", "--max-args", "-p", "--max-procs", "-s",
                    "--max-chars", "-j", "--process-slot-var",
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

pub(super) fn is_interpreter(cmd: &str) -> bool {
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

pub(super) fn is_shell_like(cmd: &str) -> bool {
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

pub(super) fn contains_fetch(s: &str) -> bool {
    ["curl", "wget", "iwr", "invoke-webrequest", "invoke-restmethod", "fetch "]
        .iter()
        .any(|k| s.contains(k))
}

fn first_command(rest: &str) -> Option<String> {
    let tokens = tokenize_shell(rest);
    let i = skip_wrappers(&tokens, 0);
    tokens.get(i).map(|t| cmd_name(t))
}

pub(super) fn has_remote_pipe(lower: &str) -> bool {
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
