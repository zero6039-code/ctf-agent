use crate::search::{decode_basic_entities, extract_attr, normalize_ddg_link, strip_html_tags};

const DDG_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

// DDG 反爬页特征；命中即视为失败，不再当"成功但无结果"放过。
fn is_blocked_page(html: &str) -> bool {
    let lower = html.to_lowercase();
    [
        "anomaly",
        "challenge-form",
        "captcha",
        "unusual traffic",
        "detected unusual",
    ]
    .iter()
    .any(|k| lower.contains(k))
}

async fn fetch_html(client: &reqwest::Client, url: &str) -> Result<String, String> {
    let resp = client
        .get(url)
        .header("User-Agent", DDG_UA)
        .header("Accept", "text/html,application/xhtml+xml")
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await
        .map_err(|e| format!("请求失败: {}", e))?;
    let status = resp.status();
    // 202 是 DDG challenge 的典型状态，is_success() 会误判
    if !status.is_success() || status.as_u16() == 202 {
        return Err(format!("HTTP {}", status));
    }
    let html = resp
        .text()
        .await
        .map_err(|e| format!("读取响应失败: {}", e))?;
    if is_blocked_page(&html) {
        return Err("触发反爬验证（captcha/anomaly）".into());
    }
    Ok(html)
}

fn parse_ddg(html: &str, max_items: usize) -> Vec<String> {
    let mut results = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut pos = 0usize;
    while let Some(rel) = html[pos..].find("result__a") {
        let marker = pos + rel;
        let tag_start = html[..marker].rfind("<a").unwrap_or(marker);
        let Some(tag_end_rel) = html[tag_start..].find('>') else {
            pos = marker + 9;
            continue;
        };
        let tag_end = tag_start + tag_end_rel;
        let tag = &html[tag_start..=tag_end];
        let href_raw = extract_attr(tag, "href").unwrap_or_default();
        let text_start = tag_end + 1;
        let Some(text_end_rel) = html[text_start..].find("</a>") else {
            pos = text_start;
            continue;
        };
        let title_raw = &html[text_start..text_start + text_end_rel];
        let title = decode_basic_entities(&strip_html_tags(title_raw))
            .trim()
            .to_string();
        let link = normalize_ddg_link(&href_raw);
        if !title.is_empty()
            && (link.starts_with("http://") || link.starts_with("https://"))
            && !seen.contains(&link)
        {
            let snippet_window_start = text_start + text_end_rel;
            let snippet_window_end = (snippet_window_start + 1200).min(html.len());
            let window = &html[snippet_window_start..snippet_window_end];
            let snippet = if let Some(srel) = window.find("result__snippet") {
                let sidx = snippet_window_start + srel;
                if let Some(gt_rel) = html[sidx..].find('>') {
                    let sstart = sidx + gt_rel + 1;
                    let send = html[sstart..]
                        .find("</")
                        .map(|x| sstart + x)
                        .unwrap_or((sstart + 300).min(html.len()));
                    decode_basic_entities(&strip_html_tags(&html[sstart..send]))
                        .trim()
                        .to_string()
                } else {
                    String::new()
                }
            } else {
                String::new()
            };
            seen.insert(link.clone());
            if snippet.is_empty() {
                results.push(format!("{}. {}\n{}", results.len() + 1, title, link));
            } else {
                results.push(format!(
                    "{}. {}\n{}\n{}",
                    results.len() + 1,
                    title,
                    link,
                    snippet
                ));
            }
            if results.len() >= max_items {
                break;
            }
        }
        pos = text_start + text_end_rel + 4;
    }
    if results.is_empty() {
        let mut p = 0usize;
        while let Some(a_rel) = html[p..].find("<a") {
            let a_start = p + a_rel;
            let Some(a_tag_end_rel) = html[a_start..].find('>') else {
                break;
            };
            let a_tag_end = a_start + a_tag_end_rel;
            let tag = &html[a_start..=a_tag_end];
            let href_raw = extract_attr(tag, "href").unwrap_or_default();
            let text_start = a_tag_end + 1;
            let Some(text_end_rel) = html[text_start..].find("</a>") else {
                p = text_start;
                continue;
            };
            let title = decode_basic_entities(&strip_html_tags(
                &html[text_start..text_start + text_end_rel],
            ))
            .trim()
            .to_string();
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
                if results.len() >= max_items {
                    break;
                }
            }
            p = text_start + text_end_rel + 4;
        }
    }
    results
}

// 真实降级端点：需要环境变量 BRAVE_SEARCH_API_KEY（免费额度可用）。
async fn brave_search(
    client: &reqwest::Client,
    q: &str,
    limit: usize,
) -> Result<Vec<String>, String> {
    let key = std::env::var("BRAVE_SEARCH_API_KEY")
        .map_err(|_| "BRAVE_SEARCH_API_KEY 未配置".to_string())?;
    let url = format!(
        "https://api.search.brave.com/res/v1/web/search?q={}&count={}",
        urlencoding::encode(q),
        limit
    );
    let resp = client
        .get(&url)
        .header("Accept", "application/json")
        .header("X-Subscription-Token", key)
        .send()
        .await
        .map_err(|e| format!("Brave 请求失败: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("Brave HTTP {}", resp.status()));
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Brave 读取失败: {}", e))?;
    let v: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("Brave JSON 解析失败: {}", e))?;
    let arr = v
        .get("web")
        .and_then(|w| w.get("results"))
        .and_then(|r| r.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for item in arr.iter().take(limit) {
        let title = item
            .get("title")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim();
        let url = item
            .get("url")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim();
        let desc = item
            .get("description")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim();
        if title.is_empty() || url.is_empty() {
            continue;
        }
        let cleaned = decode_basic_entities(&strip_html_tags(desc))
            .trim()
            .to_string();
        if cleaned.is_empty() {
            out.push(format!("{}. {}\n{}", out.len() + 1, title, url));
        } else {
            out.push(format!(
                "{}. {}\n{}\n{}",
                out.len() + 1,
                title,
                url,
                cleaned
            ));
        }
    }
    if out.is_empty() {
        Err("Brave 无结果".into())
    } else {
        Ok(out)
    }
}

// Tavily 官方 API：对 Agent 场景原生返回 LLM-ready 摘要，免费 1000 credits/月。
async fn tavily_search(
    client: &reqwest::Client,
    q: &str,
    limit: usize,
) -> Result<Vec<String>, String> {
    let key = std::env::var("TAVILY_API_KEY").map_err(|_| "TAVILY_API_KEY 未配置".to_string())?;
    let payload = serde_json::json!({
        "api_key": key,
        "query": q,
        "search_depth": "advanced",
        "max_results": limit,
        "include_answer": false,
    });
    let resp = client
        .post("https://api.tavily.com/search")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Tavily 请求失败: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("Tavily HTTP {}", resp.status()));
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Tavily 读取失败: {}", e))?;
    let v: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("Tavily JSON 解析失败: {}", e))?;
    let arr = v
        .get("results")
        .and_then(|r| r.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for item in arr.iter().take(limit) {
        let title = item
            .get("title")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim();
        let url = item
            .get("url")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim();
        let content = item
            .get("content")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim();
        if title.is_empty() || url.is_empty() {
            continue;
        }
        let cleaned = decode_basic_entities(&strip_html_tags(content))
            .trim()
            .to_string();
        if cleaned.is_empty() {
            out.push(format!("{}. {}\n{}", out.len() + 1, title, url));
        } else {
            out.push(format!(
                "{}. {}\n{}\n{}",
                out.len() + 1,
                title,
                url,
                cleaned
            ));
        }
    }
    if out.is_empty() {
        Err("Tavily 无结果".into())
    } else {
        Ok(out)
    }
}
#[tauri::command]
pub async fn web_search(query: String, limit: Option<usize>) -> Result<String, String> {
    let q = query.trim().to_string();
    if q.is_empty() {
        return Err("搜索关键词不能为空".into());
    }
    let max_items = limit.unwrap_or(5).clamp(1, 8);
    // 不再 no_proxy：遵循系统代理，避免受限网络下直连超时
    let client = reqwest::Client::builder()
        .build()
        .map_err(|e| format!("创建 HTTP Client 失败: {}", e))?;

    let endpoints = vec![
        format!(
            "https://html.duckduckgo.com/html/?q={}",
            urlencoding::encode(&q)
        ),
        format!("https://duckduckgo.com/html/?q={}", urlencoding::encode(&q)),
        format!(
            "https://lite.duckduckgo.com/lite/?q={}",
            urlencoding::encode(&q)
        ),
    ];

    // [patched] provider-first：官方 API 优先，DDG 抓取仅作兜底
    let mut ddg_errs: Vec<String> = Vec::new();
    let mut provider_errors: Vec<String> = Vec::new();

    // 1) 官方 API（Tavily > Brave），按环境变量是否存在决定
    if std::env::var("TAVILY_API_KEY").is_ok() {
        match tavily_search(&client, &q, max_items).await {
            Ok(results) => {
                return Ok(format!(
                    "搜索关键词: {}（Tavily）\n\n{}",
                    q,
                    results.join("\n\n")
                ))
            }
            Err(e) => provider_errors.push(format!("Tavily: {}", e)),
        }
    }
    if std::env::var("BRAVE_SEARCH_API_KEY").is_ok() {
        match brave_search(&client, &q, max_items).await {
            Ok(results) => {
                return Ok(format!(
                    "搜索关键词: {}（Brave）\n\n{}",
                    q,
                    results.join("\n\n")
                ))
            }
            Err(e) => provider_errors.push(format!("Brave: {}", e)),
        }
    }

    // 2) DDG 抓取兜底（原逻辑不变）
    for url in endpoints {
        match fetch_html(&client, &url).await {
            Ok(html) => {
                let results = parse_ddg(&html, max_items);
                if !results.is_empty() {
                    return Ok(format!("搜索关键词: {}\n\n{}", q, results.join("\n\n")));
                }
                ddg_errs.push(format!("{}: 未解析到结果", url));
            }
            Err(e) => ddg_errs.push(format!("{}: {}", url, e)),
        }
    }

    Err(format!(
        "联网搜索失败。\n官方 API: {}\nDDG 兜底: {}\n建议：配置 TAVILY_API_KEY（推荐，免费 1000 次/月，Agent 友好）或 BRAVE_SEARCH_API_KEY；或在沙盒内用 curl/wget 直接访问目标页。",
        if provider_errors.is_empty() { "未配置任何 API key".to_string() } else { provider_errors.join(" | ") },
        ddg_errs.join(" | ")
    ))
}
