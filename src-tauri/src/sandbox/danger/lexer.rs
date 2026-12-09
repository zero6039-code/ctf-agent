pub(super) fn split_shell_segments(s: &str) -> Vec<String> {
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

pub(super) fn tokenize_shell(seg: &str) -> Vec<String> {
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

pub(super) fn cmd_name(token: &str) -> String {
    strip_exe(basename(token)).to_string()
}

pub(super) fn is_env_assignment(t: &str) -> bool {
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
