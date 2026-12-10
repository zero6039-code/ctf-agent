// 沙盒硬约束：执行前用正则拦截"明知不可用"的工具/库，省掉一轮真实往返。
// 注意：这是启发式，不替代沙盒隔离。prompts.ts 保留同清单，改动时两处同步。

export type SandboxTools = { available: string[]; banned: string[] };

export const DEFAULT_SANDBOX_TOOLS: SandboxTools = {
  available: ["nmap","nc","ncat","telnet","proxychains","curl","wget","git","jq","python3","pip3",
    "gobuster","ffuf","dirb","nikto","sqlmap","hydra","john","hashcat","tcpdump",
    "dig","whois","ssh","docker"],
  banned: ["masscan","rustscan","socat","feroxbuster","msfconsole","searchsploit",
    "tshark","dnsutils","smbclient","ftp"],
};

// Python 3.13+ 移除 telnetlib；兼容 `import os, telnetlib` 与 `from telnetlib import ...`
const BANNED_PY_IMPORTS: [RegExp, string][] = [
  [/\bimport\s+(?:[\w.]+\s*,\s*)*telnetlib\b/, "telnetlib 在当前 Python 版本已移除；请改用 socket + select 手写 IAC 协商，或使用已确认可用的 nc。"],
  [/\bfrom\s+telnetlib\b/, "telnetlib 在当前 Python 版本已移除；请改用 socket + select 手写 IAC 协商，或使用已确认可用的 nc。"],
];

export function violatesSandboxPolicy(cmd: string, tools: SandboxTools = DEFAULT_SANDBOX_TOOLS): string | null {
  for (const [re, msg] of BANNED_PY_IMPORTS) {
    if (re.test(cmd)) return msg;
  }
  for (const tool of tools.banned) {
    const re = new RegExp(`(^|[\\s;&|])${tool}\\b`, "i");
    if (!re.test(cmd)) continue;
    // 豁免：curl/wget 走 ftp:// 协议不算调用 ftp 客户端
    if (tool === "ftp" && /ftp:\/\//i.test(cmd)) continue;
    return `${tool} 未安装/不可用，请改用工具清单里已确认可用的替代方案。`;
  }
  return null;
}
