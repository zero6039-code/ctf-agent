import type { ExecMode } from "../types";

// 危险命令检测：与 src-tauri/src/lib.rs 中 needs_delete_confirmation 保持同一套规则。
// 按 shell 片段/命令位置匹配，避免 "echo confirm" 之类的误报。
const DELETE_COMMANDS = new Set([
  "rm", "rmdir", "unlink", "shred", "srm", "wipe", "del", "erase", "rd",
  "remove-item", "ri", "clear-content",
]);
const DISK_COMMANDS = new Set([
  "wipefs", "fdisk", "sfdisk", "cfdisk", "gdisk", "sgdisk", "parted",
  "mkswap", "diskpart", "format", "clear-disk",
]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "powershell", "pwsh", "cmd"]);
const INTERPRETERS = new Set([
  ...SHELLS, "python", "python2", "python3", "perl", "ruby", "node", "nodejs",
  "php", "lua", "iex", "wscript", "cscript",
]);
const TRIM_CHARS = "()'\"`{}[],;";

function splitShellSegments(s: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;
  let escaped = false;
  for (const c of s) {
    if (escaped) { current += c; escaped = false; continue; }
    if (c === "\\" && quote !== "'") { escaped = true; current += c; continue; }
    if (quote) {
      current += c;
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') {
      quote = c; current += c;
    } else if (";\n&|()`".includes(c)) {
      if (current.trim()) segments.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  if (current.trim()) segments.push(current);
  return segments;
}

function tokenizeShell(seg: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let escaped = false;
  for (const c of seg) {
    if (escaped) { current += c; escaped = false; continue; }
    if (c === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) {
      if (c === quote) quote = null;
      else current += c;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (/\s/.test(c)) {
      if (current) { tokens.push(current); current = ""; }
    } else {
      current += c;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function basename(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && TRIM_CHARS.includes(s[a])) a++;
  while (b > a && TRIM_CHARS.includes(s[b - 1])) b--;
  const t = s.slice(a, b);
  const idx = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  return idx >= 0 ? t.slice(idx + 1) : t;
}

function stripExe(s: string): string {
  for (const ext of [".exe", ".com", ".bat", ".cmd", ".ps1"]) {
    if (s.endsWith(ext)) return s.slice(0, -ext.length);
  }
  return s;
}

function cmdName(token: string): string {
  return stripExe(basename(token));
}

function isEnvAssignment(t: string): boolean {
  return /^[A-Za-z0-9_]+=/.test(t);
}

function skipOptions(tokens: string[], start: number, valueFlags: string[]): number {
  let i = start;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "-" || !t.startsWith("-")) break;
    const flag = t.split("=")[0];
    const inlineValue = t.includes("=");
    i++;
    if (!inlineValue && valueFlags.includes(flag) && i < tokens.length) i++;
  }
  return i;
}

function skipWrappers(tokens: string[], start: number): number {
  let i = start;
  let guard = 0;
  while (true) {
    if (++guard > 40) return i;
    while (i < tokens.length && isEnvAssignment(tokens[i])) i++;
    if (i >= tokens.length) return i;
    const cmd = cmdName(tokens[i]);
    let next: number;
    switch (cmd) {
      case "sudo": case "doas":
        next = skipOptions(tokens, i + 1, ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-c", "--chdir", "-r", "--role", "-t", "--type", "-d", "--close-from"]);
        break;
      case "env":
        next = skipOptions(tokens, i + 1, ["-u", "--unset", "-c", "--chdir", "-s", "--split-string", "-p", "--path"]);
        break;
      case "nohup": case "time": case "command": case "builtin": case "exec": case "!":
        next = skipOptions(tokens, i + 1, []);
        break;
      case "nice":
        next = skipOptions(tokens, i + 1, ["-n", "--adjustment"]);
        break;
      case "ionice":
        next = skipOptions(tokens, i + 1, ["-c", "--class", "-n", "--classdata", "-p", "--pid", "-u", "--uid"]);
        break;
      case "stdbuf":
        next = skipOptions(tokens, i + 1, ["-i", "-o", "-e", "--input", "--output", "--error"]);
        break;
      case "strace": case "ltrace":
        next = skipOptions(tokens, i + 1, ["-o", "-e", "-p", "-s", "-u", "-a", "-b", "-i", "-x"]);
        break;
      case "timeout": {
        let j = skipOptions(tokens, i + 1, ["-s", "--signal", "-k", "--kill-after"]);
        if (j < tokens.length && !tokens[j].startsWith("-")) j++;
        next = j;
        break;
      }
      case "xargs":
        next = skipOptions(tokens, i + 1, ["-a", "--arg-file", "-d", "--delimiter", "-e", "--eof", "-i", "--replace", "-l", "--max-lines", "-n", "--max-args", "-p", "--max-procs", "-s", "--max-chars", "-j", "--process-slot-var"]);
        break;
      case "busybox":
        next = i + 1;
        break;
      default:
        return i;
    }
    if (next === i) return i;
    i = next;
  }
}

function isInterpreter(cmd: string): boolean {
  return INTERPRETERS.has(cmd) || cmd.startsWith("python3.");
}

function isShellLike(cmd: string): boolean {
  return SHELLS.has(cmd);
}

function containsFetch(s: string): boolean {
  return ["curl", "wget", "iwr", "invoke-webrequest", "invoke-restmethod", "fetch "].some((k) => s.includes(k));
}

function firstCommand(rest: string): string | null {
  const tokens = tokenizeShell(rest);
  const i = skipWrappers(tokens, 0);
  return i < tokens.length ? cmdName(tokens[i]) : null;
}

function hasRemotePipe(lower: string): boolean {
  if (!containsFetch(lower)) return false;
  for (let i = 0; i < lower.length; i++) {
    if (lower[i] !== "|") continue;
    if (lower[i + 1] === "|") { i++; continue; }
    const cmd = firstCommand(lower.slice(i + 1).trimStart());
    if (cmd && isInterpreter(cmd)) return true;
  }
  return false;
}

function isUnsafeDevicePath(p: string): boolean {
  const t = p.replace(/^['"]+|['"]+$/g, "");
  if (t.startsWith("/dev/fd/")) return false;
  if (!t.startsWith("/dev/")) return false;
  return !["/dev/null", "/dev/zero", "/dev/stdout", "/dev/stderr", "/dev/random", "/dev/urandom", "/dev/tty"].includes(t);
}

function redirectsToDevice(tokens: string[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const pos = tokens[i].indexOf(">");
    if (pos < 0) continue;
    const rest = tokens[i].slice(pos + 1).replace(/^>+/, "");
    if (rest) {
      if (isUnsafeDevicePath(rest)) return true;
    } else if (i + 1 < tokens.length && isUnsafeDevicePath(tokens[i + 1])) {
      return true;
    }
  }
  return false;
}

function truncatesToZero(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-s" || a === "--size") return args[i + 1] === "0" || args[i + 1] === "+0";
    if (a.startsWith("--size=")) return a.slice("--size=".length) === "0";
    if (a.startsWith("-s") && a.length > 2) return a.slice(2) === "0";
  }
  return false;
}

function isSystemPath(p: string): boolean {
  const trimmed = p.replace(/\/+$/, "");
  const t = trimmed === "" ? "/" : trimmed;
  if (t === "/" || t === "/*") return true;
  return ["/etc", "/usr", "/bin", "/sbin", "/boot", "/lib", "/lib64", "/dev", "/proc", "/sys", "/var", "/root", "/opt", "/srv", "/run"]
    .some((sys) => t === sys || t.startsWith(`${sys}/`));
}

function recursivePermOnSystem(args: string[]): boolean {
  const recursive = args.some((a) =>
    a === "-r" || a === "--recursive" ||
    (a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("r"))
  );
  if (!recursive) return false;
  return args.filter((a) => !a.startsWith("-")).some(isSystemPath);
}

function gitSubcommand(args: string[]): string | null {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) { i++; continue; }
    return a;
  }
  return null;
}

function findIsDestructive(args: string[], depth: number): boolean {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-delete") return true;
    if (["-exec", "-execdir", "-ok", "-okdir"].includes(args[i])) {
      if (segmentIsDestructive(args.slice(i + 1), depth + 1)) return true;
    }
  }
  return false;
}

function segmentIsDestructive(tokens: string[], depth: number): boolean {
  const start = skipWrappers(tokens, 0);
  if (start >= tokens.length) return false;
  const cmd = cmdName(tokens[start]);
  const args = tokens.slice(start + 1);

  if (isInterpreter(cmd)) {
    const pos = args.findIndex((a) => ["-c", "/c", "/k", "-command", "--command", "-encodedcommand", "-enc"].includes(a));
    if (pos >= 0) {
      const flag = args[pos];
      if (flag === "-encodedcommand" || flag === "-enc") return true;
      if (depth >= 3) return true;
      const payload = args.slice(pos + 1).join(" ");
      if (isShellLike(cmd) && containsFetch(payload)) return true;
      return needsDeleteConfirmationInner(payload, depth + 1);
    }
    return false;
  }

  if (cmd === "eval") {
    if (depth >= 3) return true;
    const payload = args.join(" ");
    if (containsFetch(payload)) return true;
    return needsDeleteConfirmationInner(payload, depth + 1);
  }

  if (cmd === "truncate") return truncatesToZero(args);
  if (DELETE_COMMANDS.has(cmd) || cmd.startsWith("mkfs") || DISK_COMMANDS.has(cmd)) return true;
  if (["shutdown", "reboot", "poweroff", "halt"].includes(cmd)) return true;
  if (cmd === "systemctl") {
    return args.some((a) => ["poweroff", "reboot", "halt", "kexec", "suspend", "hibernate", "rescue", "emergency"].includes(a));
  }
  if (cmd === "init" || cmd === "telinit") {
    return args.some((a) => ["0", "6", "s"].includes(a));
  }
  if (cmd === "git") {
    const sub = gitSubcommand(args);
    if (sub === "clean") return true;
    if (sub === "reset") return args.includes("--hard");
    if (sub === "checkout") return args.includes("--") || args.includes(".");
  }
  if (cmd === "find") return findIsDestructive(args, depth);
  if (cmd === "dd") return args.some((a) => a.startsWith("of=") && isUnsafeDevicePath(a.slice(3)));
  if (cmd === "tee") return args.some(isUnsafeDevicePath);
  if (["chmod", "chown", "chgrp"].includes(cmd)) return recursivePermOnSystem(args);
  if (cmd === "rsync") {
    return args.some((a) => a === "--delete" || a.startsWith("--delete-") || a === "--remove-source-files");
  }
  if (cmd === "robocopy") return args.some((a) => ["/mir", "/purge", "/mov", "/move"].includes(a));
  return redirectsToDevice(tokens);
}

function needsDeleteConfirmationInner(command: string, depth: number): boolean {
  if (depth > 3) return true;
  const lower = command.toLowerCase();
  if (lower.replace(/\s+/g, "").includes(":|:&")) return true;
  if (hasRemotePipe(lower)) return true;
  for (const segment of splitShellSegments(lower)) {
    const tokens = tokenizeShell(segment);
    if (tokens.length && segmentIsDestructive(tokens, depth)) return true;
  }
  return false;
}

export function needsDeleteConfirmation(command: string): boolean {
  return needsDeleteConfirmationInner(command, 0);
}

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
