use crate::models::RateLimitPayload;

fn header_u64(res: &reqwest::Response, name: &str) -> Option<u64> {
    res.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
}

fn parse_duration_ms(raw: &str) -> Option<u64> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    let split = text.find(|c: char| c.is_alphabetic()).unwrap_or(text.len());
    let (num, unit) = text.split_at(split);
    let value: f64 = num.trim().parse().ok()?;
    let unit = unit.trim().to_ascii_lowercase();
    let ms = if unit.starts_with("ms") {
        value
    } else if unit.starts_with('m') {
        value * 60_000.0
    } else {
        value * 1_000.0
    };
    Some(ms.max(0.0) as u64)
}

pub fn rate_limit_payload(
    res: &reqwest::Response,
    agent_id: &str,
    session_id: &str,
    api_key: &str,
) -> RateLimitPayload {
    let reset_ms = res
        .headers()
        .get("x-ratelimit-reset-tokens")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_duration_ms)
        .or_else(|| header_u64(res, "retry-after").map(|s| s.saturating_mul(1000)));
    let reset_req_ms = res
        .headers()
        .get("x-ratelimit-reset-requests")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_duration_ms);
    RateLimitPayload {
        agent_id: agent_id.to_string(),
        session_id: session_id.to_string(),
        api_key: api_key.to_string(),
        limit_tokens: header_u64(res, "x-ratelimit-limit-tokens"),
        remaining_tokens: header_u64(res, "x-ratelimit-remaining-tokens"),
        limit_requests: header_u64(res, "x-ratelimit-limit-requests"),
        remaining_requests: header_u64(res, "x-ratelimit-remaining-requests"),
        reset_ms,
        reset_req_ms,
    }
}
