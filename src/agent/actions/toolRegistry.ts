// 单一事实来源：可用/禁用工具清单。prompts.ts 与 sandboxPolicy.ts 均从此派生。
export const AVAILABLE_TOOLS = [
  // 通用
  "curl","wget","git","jq","python3","pip3","ssh","tcpdump","dig","whois","docker","proxychains",
  // 扫描/爆破
  "nmap","nc","ncat","telnet","gobuster","ffuf","dirb","nikto","sqlmap","hydra","john","hashcat",
  // SMB/AD 专用（WSL 实测可用）
  "smbclient","rpcclient","enum4linux-ng","nxc","netexec","whatweb","wpscan","medusa",
  "feroxbuster","searchsploit",
  // impacket 系列（命令名带 .py 后缀）
  "smbclient.py","lookupsid.py","samrdump.py","psexec.py","wmiexec.py","secretsdump.py",
  "ntlmrelayx.py","GetUserSPNs.py","GetNPUsers.py","rpcdump.py","mssqlclient.py",
] as const;

export const BANNED_TOOLS = [
  "masscan","rustscan","socat","msfconsole","nuclei","tshark","dnsutils","ftp","lftp","crackmapexec",
] as const;

export const AVAILABLE_PY_LIBS = ["Flask","requests","requests-file"] as const;

export function toolsPromptBlock(): string {
  return [
    `【沙盒环境工具清单（绝对事实）】`,
    `可用工具：${AVAILABLE_TOOLS.join(", ")}。`,
    `不可用工具（禁止申请安装或尝试调用）：${BANNED_TOOLS.join(", ")}。`,
    `Python 库可用：${AVAILABLE_PY_LIBS.join(", ")}。Python 版本 3.14，telnetlib 已移除，禁止 import。`,
    `impacket 系列命令名带 .py 后缀（如 smbclient.py / lookupsid.py / samrdump.py / psexec.py / wmiexec.py / secretsdump.py），不是 impacket-smbclient；不要在 python3 里 import impacket（pipx 隔离，不在系统 python3 里）。`,
    `规则：禁止申请安装上述任何工具；禁止使用不可用工具。shell 命令一律通过 run_shell 执行且必须自带 timeout。
` +
      `debug_start/debug_bp/debug_continue/debug_step/debug_exec/debug_stop（gdb MI 调试）与 connect_start/connect_send/connect_recv/connect_stop（TCP 持久会话）是**系统内建原生 action**，不是 shell 命令、不是外部软件包、**不需要也不允许 request_install**。直接作为 action 名调用（如 {"action":"debug_start","bin_id":"hello","binary":"/tmp/hello"}），绝对不要写进 run_shell 的 command 里，否则 bash 会报 exit=127 command not found。`,
    `交互式远程服务（PWN/MISC）请用 connect_start/connect_send/connect_recv/connect_stop 保持 TCP 会话，不要用 nc 一次性盲发。`,
    `二进制调试（PWN/REV）用 debug_start/debug_bp/debug_continue/debug_step/debug_exec/debug_stop 系列（持久 gdb MI 会话），禁止用 run_shell 里一次性 gdb -batch。`,
  ].join("\n");
}
