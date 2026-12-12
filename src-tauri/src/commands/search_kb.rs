use serde::{Deserialize, Serialize};
use tauri::Manager;
use std::sync::OnceLock;

#[derive(Deserialize, Serialize, Clone)]
pub struct KbItem {
    pub id: String,
    pub cat: String,
    pub desc: String,
    pub when: String,
}

const MAX_USER_KB: usize = 300;

const COMMON_PORTS: &[&str] = &[
    "21","22","23","25","53","80","110","135","139","143","443","445","993","995",
    "1433","1521","3306","3389","5432","5900","6379","8080","8443","8888","9200","27017",
];
const COMMON_TOOLS: &[&str] = &[
    "nmap","gobuster","dirb","ffuf","nikto","sqlmap","hydra","john","hashcat",
    "msfconsole","msfvenom","smbclient","crackmapexec","impacket","bloodhound",
    "wireshark","tcpdump","gdb","radare2","ghidra","binwalk","exiftool","steghide","zsteg",
];
const COMMON_EXTS: &[&str] = &[
    "pcap","pcapng","zip","tar","gz","pem","key","kdbx","dump","sql","log",
];

// 同义词/别名表：端口、协议、工具名、漏洞类别。
// 命中任一组时，对 doc 侧同组词命中的条目加固定 bonus（不参与 idf，避免稀释原始 token 权重）。
const SYNONYM_GROUPS: &[&[&str]] = &[
    &["smb", "smbclient", "netbios", "445", "139", "cifs"],
    &["rdp", "3389", "mstsc"],
    &["ssh", "22", "openssh", "sshd"],
    &["http", "80", "web"],
    &["https", "443", "tls", "ssl"],
    &["ftp", "21", "vsftpd"],
    &["mysql", "3306"],
    &["postgres", "pgsql", "5432"],
    &["redis", "6379"],
    &["ldap", "389", "636"],
    &["dns", "53", "bind"],
    &["telnet", "23"],
    &["sqli", "sql注入", "sql-injection"],
    &["xss", "跨站", "cross-site"],
    &["lfi", "文件包含", "file-inclusion"],
    &["rce", "远程代码", "remote-code"],
    &["ssrf"],
    &["brute", "bruteforce", "暴力破解"],
    &["privesc", "privilege-escalation", "提权"],
    &["reverse-shell", "revshell", "反弹shell"],
];

// 分词：ASCII 按非字母数字切；CJK 字符按 2-gram 切，避免整句 contains 命中率过低
fn tokenize(q: &str) -> Vec<String> {
    let lower = q.to_lowercase();
    let mut terms: Vec<String> = Vec::new();
    let mut ascii_buf = String::new();
    let mut cjk: Vec<char> = Vec::new();

    for c in lower.chars() {
        if c.is_ascii_alphanumeric() {
            ascii_buf.push(c);
        } else {
            if ascii_buf.len() >= 2 { terms.push(std::mem::take(&mut ascii_buf)); } else { ascii_buf.clear(); }
            if !c.is_ascii() && !c.is_whitespace() { cjk.push(c); }
        }
    }
    if ascii_buf.len() >= 2 { terms.push(ascii_buf); }

    match cjk.len() {
        0 => {}
        1 => terms.push(cjk[0].to_string()),
        _ => for w in cjk.windows(2) { terms.push(w.iter().collect()); },
    }
    terms
}

fn compute_idf(docs: &[(String, String, String)], terms: &[String]) -> Vec<f64> {
    let n = docs.len().max(1) as f64;
    terms.iter().map(|t| {
        let df = docs.iter().filter(|(c, d, w)| {
            c.contains(t.as_str()) || d.contains(t.as_str()) || w.contains(t.as_str())
        }).count() as f64;
        (n / (df + 1.0)).ln() + 1.0
    }).collect()
}

fn synonym_bonus(cat: &str, desc: &str, when: &str, terms: &[String]) -> f64 {
    let mut bonus = 0.0_f64;
    for group in SYNONYM_GROUPS {
        let hit_in_query = group.iter().any(|s| terms.iter().any(|t| t == s));
        if !hit_in_query { continue; }
        let hit_in_doc = group.iter().any(|s| cat.contains(s) || desc.contains(s) || when.contains(s));
        if hit_in_doc { bonus += 3.0; }
    }
    bonus
}

fn trim_user_kb(items: &mut Vec<KbItem>) {
    if items.len() > MAX_USER_KB {
        let drop = items.len() - MAX_USER_KB;
        items.drain(0..drop);
    }
}

#[derive(Default)]
struct PreciseSignals {
    cves: Vec<String>,
    ports: Vec<String>,
    tools: Vec<String>,
    exts: Vec<String>,
}

impl PreciseSignals {
    fn is_empty(&self) -> bool {
        self.cves.is_empty() && self.ports.is_empty() && self.tools.is_empty() && self.exts.is_empty()
    }
}

fn word_contains(hay: &str, needle: &str) -> bool {
    let h = hay.as_bytes(); let n = needle.as_bytes();
    if n.is_empty() || n.len() > h.len() { return false; }
    let mut i = 0;
    while i + n.len() <= h.len() {
        if &h[i..i+n.len()] == n {
            let b = i == 0 || !h[i-1].is_ascii_alphanumeric();
            let a = i + n.len() == h.len() || !h[i+n.len()].is_ascii_alphanumeric();
            if b && a { return true; }
        }
        i += 1;
    }
    false
}

fn extract_cves(lower: &str) -> Vec<String> {
    let b = lower.as_bytes(); let mut out = Vec::new(); let mut i = 0;
    while i + 10 <= b.len() {
        if &b[i..i+4] == b"cve-" && b[i+4..i+8].iter().all(|c| c.is_ascii_digit()) && b[i+8] == b'-' {
            let mut j = i + 9;
            while j < b.len() && b[j].is_ascii_digit() { j += 1; }
            let n = j - i - 9;
            if (4..=7).contains(&n) { out.push(lower[i..j].into()); i = j; continue; }
        }
        i += 1;
    }
    out
}

fn extract_ports(lower: &str) -> Vec<String> {
    let b = lower.as_bytes(); let mut out: Vec<String> = Vec::new(); let mut i = 0;
    while i < b.len() {
        if b[i].is_ascii_digit() {
            let s = i;
            while i < b.len() && b[i].is_ascii_digit() { i += 1; }
            let tok = &lower[s..i];
            let before = s == 0 || !b[s-1].is_ascii_alphanumeric();
            let after = i == b.len() || !b[i].is_ascii_alphanumeric();
            if before && after && COMMON_PORTS.contains(&tok) && !out.iter().any(|x| x == tok) {
                out.push(tok.into());
            }
        } else { i += 1; }
    }
    out
}

fn extract_tools(lower: &str) -> Vec<String> {
    COMMON_TOOLS.iter().filter(|t| word_contains(lower, t)).map(|s| s.to_string()).collect()
}

fn extract_exts(lower: &str) -> Vec<String> {
    let b = lower.as_bytes(); let mut out: Vec<String> = Vec::new(); let mut i = 0;
    while i < b.len() {
        if b[i] == b'.' {
            let s = i + 1; let mut j = s;
            while j < b.len() && b[j].is_ascii_alphanumeric() { j += 1; }
            let n = j - s;
            if (2..=8).contains(&n) {
                let tok = &lower[s..j];
                if COMMON_EXTS.contains(&tok) && !out.iter().any(|x| x == tok) { out.push(tok.into()); }
            }
            i = j.max(i + 1);
        } else { i += 1; }
    }
    out
}

fn extract_precise_signals(q: &str) -> PreciseSignals {
    let lower = q.to_lowercase();
    PreciseSignals {
        cves: extract_cves(&lower),
        ports: extract_ports(&lower),
        tools: extract_tools(&lower),
        exts: extract_exts(&lower),
    }
}

fn precise_bonus(cat: &str, desc: &str, when: &str, s: &PreciseSignals) -> f64 {
    // L2 fix: lowercase 兜底，避免调用方忘 lower 导致大小写敏感漏判
    let cat = cat.to_lowercase();
    let desc = desc.to_lowercase();
    let when = when.to_lowercase();
    let mut b = 0.0;
    for cve in &s.cves {
        if cat.contains(cve.as_str()) || desc.contains(cve.as_str()) || when.contains(cve.as_str()) { b += 20.0; }
    }
    for p in &s.ports {
        if word_contains(&cat, p) || word_contains(&desc, p) || word_contains(&when, p) { b += 8.0; }
    }
    for t in &s.tools {
        if word_contains(&cat, t) || word_contains(&desc, t) || word_contains(&when, t) { b += 8.0; }
    }
    for e in &s.exts {
        let dot = format!(".{}", e);
        if cat.contains(&dot) || desc.contains(&dot) || when.contains(&dot) { b += 3.0; }
    }
    b
}

/// 原子写：先写 .tmp 再 rename，避免半写坏档。
fn write_atomic<P: AsRef<std::path::Path>>(path: P, data: impl AsRef<[u8]>) -> std::io::Result<()> {
    let path = path.as_ref();
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

struct KbIndex {
    items: Vec<KbItem>,
    docs: Vec<(String, String, String)>,
}

static KB: OnceLock<KbIndex> = OnceLock::new();

fn kb_index(app: &tauri::AppHandle) -> Result<&'static KbIndex, String> {
    if let Some(k) = KB.get() { return Ok(k); }
    let dir = app.path().resource_dir().map_err(|e| e.to_string())?;
    let path = dir.join("resources/kb.json");
    let data = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let items: Vec<KbItem> = serde_json::from_str(&data).unwrap_or_default();
    let docs = items.iter()
        .map(|i| (i.cat.to_lowercase(), i.desc.to_lowercase(), i.when.to_lowercase()))
        .collect();
    Ok(KB.get_or_init(|| KbIndex { items, docs }))
}

#[tauri::command]
pub fn search_kb(app: tauri::AppHandle, query: String) -> Result<Vec<KbItem>, String> {
    let base = kb_index(&app)?;
    let mut list = base.items.clone();
    let mut docs = base.docs.clone();

    // 合并用户可写 KB（promote_lesson_to_kb 写入）；user_kb 每次读，避免缓存导致新条目搜不到
    if let Ok(dir) = app.path().app_data_dir() {
        let up = dir.join("user_kb.json");
        if let Ok(s) = std::fs::read_to_string(&up) {
            if let Ok(mut u) = serde_json::from_str::<Vec<KbItem>>(&s) {
                docs.extend(u.iter().map(|i| (i.cat.to_lowercase(), i.desc.to_lowercase(), i.when.to_lowercase())));
                list.append(&mut u);
            }
        }
    }

    let terms = tokenize(&query);
    let signals = extract_precise_signals(&query);
    if terms.is_empty() && signals.is_empty() { return Ok(vec![]); }

    let idf = compute_idf(&docs, &terms);

    let mut scored: Vec<(f64, KbItem)> = list.into_iter().enumerate().map(|(idx, item)| {
        let (cat, desc, when) = &docs[idx];
        let mut score: f64 = 0.0;
        for (i, t) in terms.iter().enumerate() {
            let w = idf[i];
            if cat.contains(t.as_str()) { score += 10.0 * w; }
            if desc.contains(t.as_str()) { score += 5.0 * w; }
            if when.contains(t.as_str()) { score += 2.0 * w; }
        }
        score += synonym_bonus(cat, desc, when, &terms);
        score += precise_bonus(cat, desc, when, &signals);
        (score, item)
    }).filter(|(s, _)| *s > 0.0).collect();

    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    Ok(scored.into_iter().take(5).map(|(_, item)| item).collect())
}

#[tauri::command]
pub fn promote_lesson_to_kb(app: tauri::AppHandle, item: KbItem) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("user_kb.json");
    let mut items: Vec<KbItem> = std::fs::read_to_string(&path).ok()
        .and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    if !items.iter().any(|x| x.desc == item.desc && x.cat == item.cat) {
        items.push(item);
        trim_user_kb(&mut items);
        write_atomic(&path, serde_json::to_string_pretty(&items).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;

    fn item(cat: &str, desc: &str, when: &str) -> KbItem {
        KbItem { id: "t".into(), cat: cat.into(), desc: desc.into(), when: when.into() }
    }

    #[test] fn idf_penalizes_common_terms() {
        let docs = vec![
            ("http".into(), "web server http".into(), "".into()),
            ("http".into(), "http login".into(), "".into()),
            ("smb".into(), "smbclient -N".into(), "".into()),
        ];
        let idf = compute_idf(&docs, &["http".into(), "smbclient".into()]);
        assert!(idf[1] > idf[0], "smbclient idf 应 > http idf, got {:?}", idf);
    }

    #[test] fn synonym_bonus_port_to_tool() {
        let bonus = synonym_bonus("smb", "smbclient -N 可用", "", &["445".to_string()]);
        assert!(bonus > 0.0, "445→smbclient 应命中同义组");
    }

    #[test] fn synonym_bonus_no_false_positive() {
        let bonus = synonym_bonus("http", "web server", "", &["rdp".to_string()]);
        assert_eq!(bonus, 0.0);
    }

    #[test] fn trim_user_kb_caps_and_fifo() {
        let mut v: Vec<KbItem> = (0..MAX_USER_KB + 50)
            .map(|i| item("c", &format!("d{}", i), "")).collect();
        trim_user_kb(&mut v);
        assert_eq!(v.len(), MAX_USER_KB);
        assert_eq!(v.last().unwrap().desc, format!("d{}", MAX_USER_KB + 49));
    }
}

#[cfg(test)]
mod precise_tests {
    use super::*;

    #[test] fn cve_hit() {
        let s = extract_precise_signals("CVE-2021-44228 exploit");
        assert_eq!(s.cves, vec!["cve-2021-44228".to_string()]);
        assert!(precise_bonus("log4j", "CVE-2021-44228 jndi", "", &s) >= 20.0);
    }
    #[test] fn port_exact_not_substring() {
        let s = extract_precise_signals("open 445 port");
        assert_eq!(s.ports, vec!["445".to_string()]);
        assert!(word_contains("port 445", "445"));
        assert!(!word_contains("port 1445", "445"));
    }
    #[test] fn tool_exact() {
        assert!(word_contains("use nmap scan", "nmap"));
        assert!(!word_contains("nmapx fake", "nmap"));
    }
    #[test] fn no_signal_passthrough() {
        let s = extract_precise_signals("list directory");
        assert!(s.is_empty());
        assert_eq!(precise_bonus("smb", "smbclient -N", "", &s), 0.0);
    }
}
