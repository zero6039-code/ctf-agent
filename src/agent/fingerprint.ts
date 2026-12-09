const VERB_PATTERNS: [RegExp, string][] = [
  [/\bnmap\b|masscan|端口扫描|全端口|service.?scan/i, "scan"],
  [/\bsqlmap\b|sql\s*注入|sqli/i, "sqli"],
  [/\btelnet\b|\bssh\b|\bftp\b|\bsmb\b|默认凭证|爆破|hydra|login/i, "auth"],
  [/\bgobuster\b|\bffuf\b|\bdirb\b|feroxbuster|目录(扫描|爆破)/i, "dirscan"],
  [/提权|privesc|sudo\s+-l|suid/i, "privesc"],
];
const DOMAIN_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:htb|local|com|net|org|io|dev|co|me|xyz|top|cc|cn|uk|de|jp|ru|info|site|online)\b/gi;
const IP_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
export const REDO_RE = /重做|重新验证|重新扫描|redo|re-?scan|reverify|force/i;

export function taskFingerprint(text: string): string | null {
  const t = text.toLowerCase();
  const targets = [...new Set([...(t.match(IP_RE) || []), ...(t.match(DOMAIN_RE) || [])])].sort();
  if (!targets.length) return null;
  const verb = VERB_PATTERNS.find(([re]) => re.test(t))?.[1] || "misc";
  return `${targets.join(",")}::${verb}`;
}

export function findDuplicateTask(tasks: any[] | undefined, fp: string | null) {
  if (!fp || !tasks) return null;
  return tasks.find((t) => t.fingerprint === fp && (t.status === "done" || t.status === "in_progress")) || null;
}
