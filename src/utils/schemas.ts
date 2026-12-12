// 与 prompts.ts / useAgentRunner.ts 的动作协议一一对应。
// strict:true 要求所有字段出现在 required 中，因此未使用字段由模型输出空字符串 / 空数组。

const LEADER_BATCH_ITEM = {
  type: "object",
  additionalProperties: false,
  properties: {
    to: { type: "string", description: "Worker id；自动分配用 any" },
    goal: { type: "string", description: "相互独立的一步子任务目标（8-400 字）" },
    commands: { type: "array", items: { type: "string" }, description: "1-6 条 shell 命令（仅 run_shell 内容）；debug_*/connect_* 是原生 action，不要放这里，在 goal 里用自然语言描述" },
    done_when: { type: "string", description: "可验收的完成条件（8-300 字）" },
  },
  required: ["to", "goal", "commands", "done_when"],
};

export const LEADER_ACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    thought: { type: "string", description: "2-6 行中文判断，给用户看" },
    action: {
      type: "string",
      enum: ["delegate", "delegate_batch", "plan", "task_update", "web_search", "search_kb", "summary", "message", "request_install"],
    },
    to: { type: "string", description: "delegate 目标 worker id；否则空字符串" },
    task: { type: "string", description: "一句话任务摘要（给人看）；delegate 的结构化内容放 task_goal/task_commands/done_when" },
    task_goal: { type: "string", description: "delegate 的一步目标（8-400 字）；非 delegate 填空字符串" },
    task_commands: { type: "array", items: { type: "string" }, description: "delegate 的具体 shell/python3 命令，1-6 条；非 delegate 用 []" },
    done_when: { type: "string", description: "delegate 的可验收完成条件（8-300 字）；非 delegate 填空字符串" },
    query: { type: "string" },
    content: { type: "string" },
    tasks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string" },
          assignee: { type: "string" },
          notes: { type: "string" },
          commands: { type: "array", items: { type: "string" }, description: "该任务的具体命令，1-6 条；自动派发需要它" },
          done_when: { type: "string", description: "该任务的可验收完成条件" },
        },
        required: ["title", "assignee", "notes", "commands", "done_when"],
      },
    },
    batch: {
      type: "array",
      description: "delegate_batch 的 1-4 个独立子任务；其他动作用 []",
      items: LEADER_BATCH_ITEM,
    },
    task_id: { type: "string" },
    status: { type: "string", enum: ["pending", "in_progress", "blocked", "done", ""] },
    note: { type: "string" },
    tool: { type: "string" },
    reason: { type: "string" },
    command: { type: "string" },
  },
  required: [
    "thought", "action", "to", "task", "task_goal", "task_commands", "done_when",
    "query", "content", "tasks", "batch", "task_id", "status", "note", "tool", "reason", "command",
  ],
};

export const WORKER_ACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    thought: { type: "string", description: "2-5 行中文思考" },
    action: {
      type: "string",
      enum: ["run_shell", "clue", "report", "request_web", "request_install", "message", "claim_task", "search_kb", "inspect_attempt", "connect_start", "connect_send", "connect_recv", "connect_stop", "debug_start", "debug_bp", "debug_continue", "debug_step", "debug_exec", "debug_stop"],
    },
    command: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: "单条命令，或数组（侦察类并行批量，逐条独立执行、失败不阻断）" },
    title: { type: "string" },
    detail: { type: "string" },
    content: { type: "string" },
    outcome: { type: "string", enum: ["success", "failed", "blocked", ""] },
    evidence: { type: "string" },
    next: { type: "string" },
    query: { type: "string" },
    tool: { type: "string" },
    reason: { type: "string" },
    task_id: { type: "string" },
    conn_id: { type: "string" },
    host: { type: "string" },
    port: { anyOf: [{ type: "string" }, { type: "number" }] },
    data: { type: "string" },
    timeout_ms: { anyOf: [{ type: "string" }, { type: "number" }] },
    append_newline: { type: "string", enum: ["true", "false", ""] },
    banner_wait_ms: { anyOf: [{ type: "string" }, { type: "number" }] },
    bin_id: { type: "string" },
    binary: { type: "string" },
    args: { type: "array", items: { type: "string" } },
    location: { type: "string" },
    mi_cmd: { type: "string" },
    count: { anyOf: [{ type: "string" }, { type: "number" }] },
  },
  required: [
    "thought", "action", "command", "title", "detail", "content",
    "outcome", "evidence", "next", "query", "tool", "reason", "task_id",
    "conn_id", "host", "port", "data", "timeout_ms", "append_newline", "banner_wait_ms",
    "bin_id", "binary", "args", "location", "mi_cmd", "count",
  ],
};

// ---- 原生 tool calling 定义（OpenAI function calling 格式） ----
// 与 prompts.ts 的“工具名 = action”约定一致；旧 JSON schema 保留作降级兜底。
export type AgentToolDef = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, any> };
};

const fnTool = (
  name: string,
  description: string,
  properties: Record<string, any>,
  required: string[],
): AgentToolDef => ({
  type: "function",
  function: { name, description, parameters: { type: "object", additionalProperties: false, properties, required } },
});

const S = (description = "") => ({ type: "string", description });
const SS = (description = "") => ({ type: "array", items: { type: "string" }, description });

export const LEADER_TOOLS: AgentToolDef[] = [
  fnTool("delegate", "派一步可验收任务给 Worker。", {
    to: S("Worker id 或名称；不确定用 any"),
    task: S("一句话任务摘要"),
    task_goal: S("这一步要达成的目标（8-400字）"),
    task_commands: SS("1-6 条 shell 命令（仅 run_shell 内容）。debug_*/connect_* 是原生 action，禁止塞入；若任务需要 gdb 调试或 TCP 交互，在 task_goal 里用自然语言说明，Worker 会自行选择原生 action"),
    done_when: S("可验证的完成条件（8-300字）"),
  }, ["to", "task", "task_goal", "task_commands", "done_when"]),
  fnTool("delegate_batch", "一次并行派发最多 4 个相互独立的子任务；有依赖关系时用 delegate。", {
    batch: {
      type: "array",
      description: "1-4 个相互独立的子任务",
      items: LEADER_BATCH_ITEM,
    },
  }, ["batch"]),
  fnTool("plan", "制定任务清单并写入任务板。", {
    tasks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: S(), assignee: S("Worker id/名称，或 any"), notes: S(),
          commands: SS(), done_when: S(),
        },
        required: ["title", "assignee", "notes", "commands", "done_when"],
      },
    },
  }, ["tasks"]),
  fnTool("task_update", "更新任务板上的任务状态。", {
    task_id: S(),
    status: { type: "string", enum: ["pending", "in_progress", "blocked", "done"] },
    note: S(),
  }, ["task_id", "status", "note"]),
  fnTool("search_kb", "检索安全实战经验库，获取最佳实践。", { query: S("搜索关键词，如 Nmap, SQLi, 提权") }, ["query"]),
  fnTool("web_search", "联网查公开资料/文档；禁止直接搜靶机 flag。", { query: S() }, ["query"]),
  fnTool("summary", "向用户输出最终或阶段性中文结论。", { content: S("自然中文结论"), flag: S("拿到 flag 时填原始值（不加引号/多余文字），非必填") }, ["content"]),
  fnTool("message", "普通说明或群聊沟通。", { content: S() }, ["content"]),
  fnTool("request_install", "申请安装缺失工具；系统会向用户弹确认。", {
    tool: S(), reason: S(), command: S(),
  }, ["tool", "reason", "command"]),
];

export const WORKER_TOOLS: AgentToolDef[] = [
  fnTool("search_kb", "检索安全实战经验库，获取最佳实践。", { query: S("搜索关键词，如 Nmap, SQLi, 提权") }, ["query"]),
  fnTool("run_shell", "在沙盒里执行一条命令，自带超时，禁止交互式阻塞。", {
    command: S(),
    timeout_secs: { type: "number", minimum: 10, maximum: 600, description: "命令整体超时秒数（10-600），默认按命令类型推断；全端口扫描可传 300-600，普通探测 30" },
  }, ["command"]),
  fnTool("clue", "把已确认的事实写入共享情报池。", { title: S(), detail: S("命令 + 关键输出"), artifact_path: S("可选；通用工具库路径（如 /work/lib/interact.py）") }, ["title", "detail"]),
  fnTool("inspect_attempt", "按需拉取台账中某次尝试的完整 stdout/stderr。台账只显示尾部片段；需要完整内容时调用。", { attempt_id: S("台账行的 id；与 index_from_latest 二选一"), index_from_latest: S("0=最新一条，1=次新；与 attempt_id 二选一") }, []),
  fnTool("report", "向指挥官汇报结果；只有拿到证据才用 success。", {
    outcome: { type: "string", enum: ["success", "failed", "blocked"] },
    content: S(), evidence: S(), next: S(),
    flag: S("拿到 flag 时填原始值（不加引号/多余文字），非必填"),
  }, ["outcome", "content", "evidence", "next"]),
  fnTool("request_web", "请求指挥官联网搜索。", { query: S() }, ["query"]),
  fnTool("request_install", "申请安装缺失工具。", {
    tool: S(), reason: S(), command: S(),
  }, ["tool", "reason", "command"]),
  fnTool("message", "群聊沟通或求助；不能代替执行/汇报。", { content: S() }, ["content"]),
  fnTool("claim_task", "领取任务板上已有的任务；收到派单时不要使用。", { task_id: S() }, ["task_id"]),
  fnTool("connect_start", "建立并保持 TCP 连接（PWN/MISC 交互服务），返回 banner 后会话常驻。", {
    conn_id: S("连接标识，后续 send/recv/stop 都引用它"),
    host: S(),
    port: { type: "number", minimum: 1, maximum: 65535 },
    banner_wait_ms: { type: "number", minimum: 0, maximum: 5000, description: "建立后等待 banner 的毫秒数，默认 500" },
  }, ["conn_id", "host", "port"]),
  fnTool("connect_send", "向已建立的连接发送数据（默认自动追加换行）。", {
    conn_id: S(),
    data: S("要发送的内容；需要原始字节时用 \\xNN 表达"),
    append_newline: { type: "boolean", description: "默认 true" },
  }, ["conn_id", "data"]),
  fnTool("connect_recv", "非阻塞读取连接输出；超时返回已缓存数据或 timed_out=true。", {
    conn_id: S(),
    timeout_ms: { type: "number", minimum: 100, maximum: 30000, description: "默认 2000" },
  }, ["conn_id"]),
  fnTool("connect_stop", "关闭连接释放资源。", { conn_id: S() }, ["conn_id"]),
  fnTool("debug_start", "启动持久 gdb 会话（WSL 或 Docker 容器内）。返回初始输出。", {
    bin_id: S("调试会话标识，后续 debug_* 引用"),
    binary: S("被调试程序路径（WSL/Docker 内部绝对路径，如 /tmp/pwn 或 /work/pwn）"),
    args: { type: "array", items: { type: "string" }, description: "传给被调试程序的参数，如 [\"127.0.0.1\", \"1337\"]" },
  }, ["bin_id", "binary"]),
  fnTool("debug_bp", "设置断点（等价 -break-insert <location>）。", {
    bin_id: S(), location: S("如 main / *0x401136 / vuln+16"),
  }, ["bin_id", "location"]),
  fnTool("debug_continue", "继续执行直到断点命中/退出/超时。", {
    bin_id: S(), timeout_ms: { type: "number", minimum: 100, maximum: 120000, description: "默认 5000" },
  }, ["bin_id"]),
  fnTool("debug_step", "单步执行 N 次（默认 1）。", {
    bin_id: S(), count: { type: "number", minimum: 1, maximum: 100 },
  }, ["bin_id"]),
  fnTool("debug_exec", "发送任意 gdb MI 命令（如 -data-evaluate-expression $rsp、-exec-interrupt、-stack-list-frames）。", {
    bin_id: S(), mi_cmd: S("完整 MI 命令，带前导 -"),
  }, ["bin_id", "mi_cmd"]),
  fnTool("debug_stop", "关闭 gdb 会话，释放进程。", { bin_id: S() }, ["bin_id"]),
];

