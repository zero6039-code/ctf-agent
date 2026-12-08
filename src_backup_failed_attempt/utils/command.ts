import type { ExecMode } from "../types";

export function needsDeleteConfirmation(command: string) { 
  const p = command.toLowerCase(); 
  return /(^|[\s;|&])(rm|rmdir|unlink|shred)\b/.test(p) || p.includes(" -delete") || /\bgit\s+clean\b/.test(p); 
}

export function buildFailureHint(errText: string, command: string, execMode: ExecMode) {
  const t = `${errText}\n${command}`.toLowerCase();
  const hints: string[] = [];
  if (t.includes("timeout") || t.includes("超时") || t.includes("124")) hints.push("命令超时（可能扫描范围过大/目标不可达/交互命令卡住）");
  if (t.includes("connection refused") || t.includes("no route") || t.includes("unreachable") || t.includes("timed out") || t.includes("100% packet loss")) hints.push("目标网络不可达（可能是 VPN/路由问题）");
  if (t.includes("name or service not known") || t.includes("temporary failure in name resolution")) hints.push("DNS 解析失败");
  if (t.includes("not found") || t.includes("command not found")) hints.push("命令不存在或未安装");
  if (execMode === "wsl") hints.push("当前执行模式是 WSL：若目标是 HTB 内网地址，请确认 WSL 能访问宿主机 OpenVPN Connect 的 VPN 路由；必要时在设置切换 docker/windows 模式或改用 WSL 内启动 VPN");
  if (execMode === "docker") hints.push("当前执行模式是 Docker：若使用宿主机 OpenVPN Connect，容器可能访问不到 HTB 内网；可尝试 docker 网络 host 或切换到 wsl 模式");
  return hints.length ? `可能原因：${hints.join("；")}` : "可能原因：命令执行异常，请检查命令/网络/目标可达性。";
}
