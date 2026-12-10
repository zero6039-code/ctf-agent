const VERB_PATTERNS: [RegExp, string][] = [
  // 顺序：具体子类型必须先于通用 scan，否则 SMB 定向/全端口/服务探测会被压成同一桶。
  [/-p\s*-|全端口|all[\s-]?ports?/i, "fullport_scan"],
  [/smb-enum-shares|smb-enum-users|smb-os-discovery|共享枚举|smb.?enum/i, "smb_enum"],
  [/\bsqlmap\b|sql\s*注入|sqli/i, "sqli"],
  [/\btelnet\b|\bssh\b|\bftp\b|\bsmb\b|默认凭证|爆破|hydra|login/i, "auth"],
  [/\bgobuster\b|\bffuf\b|\bdirb\b|feroxbuster|目录(扫描|爆破)/i, "dirscan"],
  [/提权|privesc|sudo\s+-l|suid/i, "privesc"],
  [/\bnmap\b|masscan|端口扫描|service.?scan/i, "scan"],  // 兜底
];
const DOMAIN_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:htb|local|com|net|org|io|dev|co|me|xyz|top|cc|cn|uk|de|jp|ru|info|site|online)\b/gi;
const IP_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
export const REDO_RE = /重做|重新验证|重新扫描|redo|re-?scan|reverify|force/i;

// 对 scan 桶按端口集合细分：同目标不同端口集合不应视为同一任务。
// 仅按逗号分段排序，保留 `1-1000` 的范围语义（勿用 split(/[,\-]/) 丢范围）。
function portSignature(t: string): string {
  if (/-p\s*-|全端口|all[\s-]?ports?/i.test(t)) return "allports";
  const m = t.match(/-p\s*([\d,\-]+)/i);
  if (!m) return "";
  return m[1].replace(/\s+/g, "").split(",").filter(Boolean).sort().join(",");
}

export function taskFingerprint(text: string): string | null {
  const t = text.toLowerCase();
  const targets = [...new Set([...(t.match(IP_RE) || []), ...(t.match(DOMAIN_RE) || [])])].sort();
  if (!targets.length) return null;
  const verb = VERB_PATTERNS.find(([re]) => re.test(t))?.[1] || "misc";
  const ports = verb === "scan" ? portSignature(t) : "";
  return `${targets.join(",")}::${verb}${ports ? ":" + ports : ""}`;
}

export function findDuplicateTask(tasks: any[] | undefined, fp: string | null) {
  if (!fp || !tasks) return null;
  return tasks.find((t) => t.fingerprint === fp && (t.status === "done" || t.status === "in_progress")) || null;
}
