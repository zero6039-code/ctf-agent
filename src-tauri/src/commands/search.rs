use crate::search::{decode_basic_entities, extract_attr, normalize_ddg_link, strip_html_tags};

#[tauri::command]
pub async fn web_search(query: String, limit: Option<usize>) -> Result<String, String> {
    let q = query.trim().to_string();
    if q.is_empty() {
        return Err("搜索关键词不能为空".into());
    }
    let max_items = limit.unwrap_or(5).clamp(1, 8);
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| format!("创建 HTTP Client 失败: {}", e))?;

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
