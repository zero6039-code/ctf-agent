pub fn strip_html_tags(input: &str) -> String {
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

pub fn decode_basic_entities(input: &str) -> String {
    input
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
}

pub fn extract_attr(tag: &str, name: &str) -> Option<String> {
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

pub fn normalize_ddg_link(raw: &str) -> String {
    let link = decode_basic_entities(raw).trim().to_string();
    if link.starts_with("//") {
        return format!("https:{}", link);
    }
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
