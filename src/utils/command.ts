import type { ExecMode } from "../types";

export function buildFailureHint(errText: string, command: string, execMode: ExecMode) {
  const raw = `${errText}\n${command}`;
  const hints: string[] = [];

  const isTimeout = /timeout|超时|\b124\b|timed?\s*out/i.test(raw);
  const hasConnected = /succeeded!?|open\b|connected|established|login:|password:|welcome|escape character/i.test(raw);
  const isInteractive = /\b(nc|ncat|netcat|telnet|ftp|ssh|socat)\b/i.test(command) || /msfconsole|sqlmap.*--os-shell/i.test(command);
  const isSudo = /(^|\s|&&|\|)sudo(\s|$)/.test(command);
  const isNotFound = /not found|command not found|未找到命令|no such file or directory/i.test(raw);
  const isConnRefused = /connection refused/i.test(raw);
  const isUnreachable = /no route|network is unreachable|host is unreachable|100% packet loss|destination host unreachable/i.test(raw);
  const isDns = /name or service not known|temporary failure in name resolution|could not resolve/i.test(raw);

  if (isSudo) {
    hints.push("沙盒通常没有 root/sudo 权限；不要用 sudo，改用不需要提权的命令（nmap 用 -sT，避免 -sS/-O 需要 root 的选项）");
  }
  if (isTimeout && hasConnected && isInteractive) {
    hints.push("命令已连接到目标，但因为是交互式会话且没有后续输入，所以被超时杀死；不要再裸跑 nc/telnet。请用一次性命令：printf 'USER root\\nPASS \\nls\\n' | nc -w 5 host 23，或 python3 -c 用 socket 发送并设置 timeout");
  } else if (isTimeout) {
    hints.push("命令超时（可能扫描范围过大/交互命令卡住/目标服务无响应）");
  }
  if (isConnRefused) hints.push("连接被拒绝（端口关闭或服务未监听）");
  if (isUnreachable) hints.push("目标网络不可达（先确认 VPN/路由/目标 IP 是否正确）");
  if (isDns) hints.push("DNS 解析失败（目标名写错或 DNS 不可用）");
  if (isNotFound) hints.push("命令不存在或未安装；优先用 python3/内置工具替代，缺工具再申请安装");

  // 只有“看起来真像网络不通”时才提示 VPN，避免 nc 已连上却被误导。
  if ((isUnreachable || (isTimeout && !hasConnected && /\b(nmap|ping|curl|wget|nc|ncat|telnet)\b/i.test(command))) && !hasConnected) {
    if (execMode === "wsl") hints.push("当前执行模式是 WSL：若目标是 HTB 内网地址，请确认 WSL 能访问宿主机 OpenVPN Connect 的 VPN 路由；必要时切换 docker/windows 模式或在 WSL 内启动 VPN");
    if (execMode === "docker") hints.push("当前执行模式是 Docker：若使用宿主机 OpenVPN Connect，容器可能访问不到 HTB 内网；可尝试 docker 网络 host 或切换到 wsl 模式");
  }

  return hints.length ? `诊断：${hints.join("；")}` : "诊断：命令执行异常，请根据上面的原始输出判断原因，不要盲目重试同一命令。";
}

/** 命令类型 → 默认超时（秒）。仅在模型未显式声明 timeout_secs 时兜底。 */
export function guessTimeout(command: string): number {
  if (/nmap[^|;]*-p\s*-?\s*1?-|nmap[^|;]*--top-ports\s*(1000|2000|5000)|masscan/i.test(command)) return 600;
  if (/nmap/i.test(command)) return 180;
  if (/gobuster|ffuf|feroxbuster|dirb|sqlmap|hydra/i.test(command)) return 120;
  return 30;
}
