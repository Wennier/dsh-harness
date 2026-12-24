# 一周 MVP：亲手写一个 mini-harness

> 目标：7 天、约 30 小时，从零写出一个**能真干活**的个人 harness，并且每一部分你都能讲清"为什么这么设计"。
> 前提：TypeScript + Node CLI + DeepSeek API，**零第三方依赖**，从空目录开始。
>
> **路线（2026-11-27 调整）**：先纵切一条最薄的全链路（M0），再按模块横切做厚（M1→M8）。
> 原「按天纵切」的版本已废弃，原因见 `docs/notes/collaboration.md` 的 D-04。

---

## 1. MVP 的边界

### 1.1 验收线

在一台干净机器上跑 `node src/main.ts`，然后：

1. 对话，流式输出，显示 token 用量。
2. 让它读/写/改文件、跑命令，模型能连续多步调用工具直到完成任务。
3. `Ctrl-C` 中断后能 `resume` 接着聊，历史完全合法（不出现孤立的 tool call）。
4. 上下文快满时自动压缩，`replay` 里能看到"压缩掉了哪一段、省了多少 token"，原文仍可回放。
5. 危险操作（写工作区外文件、`rm -rf`）必须先问你。
6. 装一个 skill（一份 markdown 指令包），模型能按描述自己想起来用它。
7. 接一个 MCP server，它的工具出现在清单里并能被调用。

### 1.2 明确不做（第一周）

Web UI、多 provider 路由、插件热更新、PTC 执行器、图片/多模态、ACP 协议、配置分发、子代理并行池（M8 排第二周，只做串行版）。

### 1.3 为什么"零依赖"

Node 22.18+ 原生跑 `.ts`（类型擦除），`fetch`、`readline`、`node:test`、`child_process` 都在标准库：

- 不用装包 → 绕开本机 npm 缓存权限问题（见 §2）。
- 手写 SSE 解析、schema 校验 —— 正好是 harness 的核心知识，不该被 SDK 藏起来。
- 一周后要加依赖随时能加，不会返工。

代价：没有 zod 的补全、没有 ink 的好看界面。第一周不需要。

---

## 2. Day 0：环境（30 分钟）

```bash
cd /Users/wendy/Documents/harness
node -v                     # 需要 >= 22.18（本机 v22.23.2，已验证）
mkdir -p mini-harness && cd mini-harness
npm init -y                 # 只为生成 package.json，不装包
```

**已在本机验证**：`node x.ts` 可跑，`import { f } from "./lib.ts"` 可跑，`node --test` 自动发现 `*.test.ts`。所以不需要 tsconfig、不需要构建步骤、不需要依赖。

代价：类型擦除**只擦类型、不翻译语法**，因此不支持 `enum`、`namespace`、构造函数参数属性。全程用 union type + `as const`。

**npm 权限问题**：`~/.npm/_cacache` 有 root 属主文件，`npx` 会 EPERM。真要装包时：

```bash
npm install --cache "$PWD/.npm-cache" --no-audit --no-fund <pkg>
```

API key 放环境变量：

```bash
export DEEPSEEK_API_KEY=sk-...
```

`package.json` 只需要：

```json
{
  "name": "mini-harness",
  "type": "module",
  "private": true,
  "scripts": {
    "start": "node src/main.ts",
    "test": "node --test",
    "seed": "node scripts/seed.ts"
  }
}
```

---

## 3. 目录与模块职责

```
mini-harness/
├── src/
│   ├── main.ts            入口：解析参数 → 装配 → REPL 或子命令
│   ├── config.ts          读 env + ~/.mini-harness/config.json
│   ├── types.ts           全部核心类型（§4），先写它
│   ├── journal.ts         只追加 JSONL 的读写          ← M0 已交付
│   ├── session.ts         Session 类：append / derive / replay   ← M0 已交付
│   ├── llm/
│   │   ├── client.ts      接口 + 错误归一化             ← M0 / M2
│   │   ├── sse.ts         手写 SSE 解析器               ← M0
│   │   └── deepseek.ts    请求构造 + delta 累积         ← M0
│   ├── loop/
│   │   ├── agent.ts       turn/step 状态机              ← M0 / M1 / M2
│   │   └── inbox.ts       中途插话队列                  ← 可延后
│   ├── tools/
│   │   ├── schema.ts      极简 JSON Schema 校验         ← M1
│   │   ├── registry.ts    defineTool + 执行流水线 + 并发 ← M1
│   │   └── builtin.ts     read / write / edit / list / bash ← M1
│   ├── policy/
│   │   └── sandbox.ts     路径/命令检查 + 审批           ← M3
│   ├── compact/
│   │   └── compact.ts     预算、触发、摘要、遮蔽          ← M4
│   ├── skill/
│   │   └── skill.ts       SKILL.md 发现、catalog、加载   ← M5
│   ├── mcp/
│   │   └── client.ts      JSON-RPC over stdio           ← M6
│   ├── prompt/
│   │   └── system.ts      section 拼装 + 运行时上下文     ← M7
│   └── ui/
│       └── repl.ts        终端渲染、斜杠命令、Ctrl-C
├── test/                  node:test 单测
├── eval/                  20 条评测用例 + 跑分脚本        ← M3 起
├── scripts/seed.ts        造样例会话
├── sessions/              *.jsonl（gitignore）
└── docs/notes/            学习笔记：mN-<模块>.md
```

一共 15 个源文件，每个都不长。**顺序很重要**：`types.ts` → `journal.ts` → `session.ts` 是一切的地基。

---

## 4. 核心类型（第一天定死）

```ts
// src/types.ts
export type Seq = number;
export type SessionId = string;

export type ToolCall = {
  id: string;
  name: string;
  args: unknown;          // 已解析
  argsRaw: string;        // 原始流式片段拼起来的字符串，排错时唯一线索
};

export type Block =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; call: ToolCall };

export type Usage = { prompt: number; completion: number; cached?: number };

export type SurfaceOp = 'append' | { op: 'replace'; start: Seq; end: Seq };

// 只有这 4 种会进入模型上下文，别的一律 log-only
export type Event =
  | Envelope & { type: 'session/created'; data: { id: SessionId; cwd: string; model: string } }
  | Envelope & { type: 'session/forked'; data: { from: SessionId; at: Seq } }
  | Envelope & { type: 'user/message'; data: { text: string }; surfaceOp: SurfaceOp }
  | Envelope & { type: 'assistant/message'; data: { blocks: Block[]; usage?: Usage; interrupted?: boolean }; surfaceOp: SurfaceOp }
  | Envelope & { type: 'tool/result'; data: { callId: string; ok: boolean; output: string }; surfaceOp: SurfaceOp }
  | Envelope & { type: 'compaction/summary'; data: { summary: string; covered: [Seq, Seq]; tokens: { before: number; after: number } }; surfaceOp: SurfaceOp }
  // ---- 以下全部 log-only ----
  | Envelope & { type: 'turn/start'; data: { turn: number } }
  | Envelope & { type: 'turn/end'; data: { turn: number; reason: TurnEndReason } }
  | Envelope & { type: 'step/start'; data: { turn: number; step: number } }
  | Envelope & { type: 'step/end'; data: { turn: number; step: number } }
  | Envelope & { type: 'assistant/stream'; data: { blocks: Block[] } }
  | Envelope & { type: 'tool/call'; data: { callId: string; name: string; args: unknown } }
  | Envelope & { type: 'tool/failed'; data: { callId: string; code: string; message: string } }
  | Envelope & { type: 'compaction/start'; data: {} }
  | Envelope & { type: 'compaction/end'; data: { ok: boolean } }
  | Envelope & { type: 'error'; data: { message: string } };

type Envelope = { seq: Seq; ts: string };
export type TurnEndReason = 'completed' | 'max-tokens' | 'blocked' | 'aborted' | 'error';
```

实际代码里类型更严格（`SurfaceEvent` / `LogEvent` 两个联合，见 `src/types.ts`），这里为了可读做了合并。

**三个关键决定**：

1. `assistant/message` 装 `Block[]` 而不是 `string` —— 一次响应可以同时有文本和多个工具调用。
2. `tool/call` 是 log-only。模型看到的是 `tool-call` block 与随后的 `tool/result`；两者分开是为了让"已派发但结果未知"这个状态能被表达。
3. `compaction/summary` 自己也是 surface 事件，只是带 `replace` —— 它不是"覆盖后就删掉"，而是"我是一个新的可见节点，同时遮蔽 X..Y"。

---

## 5. 路线：M0 先跑通，M1–M8 做厚

每天收尾固定两个动作：**20 分钟失败注入** + 一句话进度（做了什么、卡在哪、明天第一件事）。
从 M3 起，每次改动后跑 `node eval/run.ts`，倒退就停下来修。

### M0 全链路切片（1 天）— 已完成

**目标**：`输入 → 流式 → 单次模型调用 → 落盘 → 回放`，四段全通。按「一次对话跑通」收尾，**工具一律留到 M1**（2026-12-01 决策，m00770/m00776）。

**前置**（30 分钟）：`session.ts:147` 的 `collectCoverage()` 与 `:172` 的 `projectSurface()`。
算法就 20 行：

```
coveredBy = new Map<Seq, Seq>()
for (const e of events) {
  const op = e.surfaceOp
  if (op !== undefined && typeof op === 'object')
    for (let s = op.start; s <= op.end; s++) coveredBy.set(s, e.seq)   // 闭区间
}
visible = events.filter(e => e.surfaceOp !== undefined && !coveredBy.has(e.seq))
        .sort((a, b) => positionOf(a) - positionOf(b) || a.seq - b.seq)
```

唯一的坑在排序键：`positionOf()` 对 replace 事件返回 `op.start` 而不是 `e.seq`。摘要在日志里最后写，语义上却属于最早那段历史。

**写**：

- `llm/sse.ts`：把 `ReadableStream` 切成 SSE 事件。按 `\n\n` 分帧、只认 `data:` 行、`data: [DONE]` 结束、保留不完整尾巴。
  ```ts
  export async function* parseSSE(stream: ReadableStream<Uint8Array>): AsyncGenerator<string>
  ```
- `llm/deepseek.ts`：`stream(req)` 返回 `AsyncGenerator<Delta>`，`Delta` 有 `text` / `reasoning` / `tool-call-delta` / `usage` / `done` 五种。工具参数按 `index` 累积字符串，`done` 时才 `JSON.parse`；解析失败转成一条 `Error: invalid JSON arguments` 的工具结果，别崩。
- `loop/agent.ts`：**单步 turn，无循环、无工具**。`turn/start` → `user/message` → `step/start` → 一次 `stream` → `assistant/message` → `step/end` → `turn/end('completed')`。
- `ui/repl.ts`：readline + ANSI，连续多轮（每轮调一次 `runTurn`），流式边打边显示，结束打 usage。

**验收**：`node src/main.ts chat` 纯文本连续对话；`sessions/` 下有 jsonl；`replay` 能看到完整事件；`show` 打印的视图和实际对话一致。

**思考题**：为什么错误要先归一化成 code，而不是把 provider 的报错文案直接往上抛？

---

### M1 工具协议（1 天）

**目标**：从"一个玩具工具"到"一套能扩展的工具系统"，并**把工具循环加回 `runTurn`**（M0 时留白的那块）。

**写**：

- `loop/agent.ts`：把 M0 的单步 turn 改成循环——`derive → stream → append assistant → 有 toolCalls 就逐个执行 → append tool/result → 再问`，直到不再要工具；`maxSteps` 设防。这就是 M0 拆解里的「第 3、4 小步」，对应 4 个已 skip 的用例（一次调用 / 两个调用 / 工具抛错 / max-steps），做完转绿。
- `tools/schema.ts`：只支持 `{ type:'object', properties:{ [k]: {type:'string'|'number'|'boolean'}, required } }` 子集，两个函数：`validate(schema, value)`、`toProviderSchema(tools)`。
- `tools/registry.ts`：
  ```ts
  export function defineTool<A>(t: {
    name: string
    description: string
    parameters: JsonSchema
    execute(args: A, ctx: ToolCtx): Promise<string>
    exclusive?: boolean | ((args: A) => boolean)   // 写操作要独占
    timeoutMs?: number
  }): Tool

  async function executeBatch(tools: ToolCall[], opts): Promise<ToolResult[]>
  ```
  流水线三档够了：`checkPolicy` → `run`（带超时）→ `formatResult`。**结果永远是一条字符串，工具抛错也变成结果。**
- `tools/builtin.ts`：`read`（带行号、可 offset/limit）、`write`、`edit`（字面替换，必须唯一匹配，否则报错返回模型）、`list`、`bash`（`execFile` + 超时 + 输出截断 30KB）。
- 并发：独占调用是屏障（前后并行段被它切开），并行调用走有界滚动池，结果**按模型给出的顺序**提交。

**验收**：给它一个空目录和一句"建一个 hello.ts，打印当前时间，然后运行它"——它能自己 write → bash → 读输出 → 汇报。日志里 `tool/call` 与 `tool/result` 严格成对。

**思考题**：为什么工具失败要变成"结果"而不是抛异常结束 turn？如果抛异常，下一次请求会发生什么？

---

### M2 错误与取消（0.5 天）

**写**：

- 错误归一化：网络错误、401、429、`context_length_exceeded` 各成一个稳定 code（`NETWORK` / `AUTH` / `RATE_LIMIT` / `CONTEXT_OVERFLOW`），loop 只认 code。
- 全链路 `AbortSignal`：Ctrl-C → `controller.abort()` → 传给 fetch 与工具。
- 取消时按三种状态合成结果（这是 demo 与 harness 的分界线）：
  - 还没派发 → `Error: aborted before dispatch`
  - 已派发、结果未知 → `Error: outcome unknown; verify external state before retrying`
  - 请求失败、call 未记录 → `Error: tool not started`
- 流式中断时，已收到的文本以 `interrupted: true` 落盘。
- `resume`：打开旧日志 → `derive()` → 继续跑。启动时若发现"最后一条是 `turn/start` 且无 `turn/end`"，补一条 `turn/end(aborted)` 并提示。

**验收**：让它"跑一个 sleep 30 然后删掉整个目录"，中途 Ctrl-C；`resume` 后历史合法，模型能理解发生了什么。

**思考题**：为什么"已派发的未知结果"不能直接标成失败让模型重试？

---

### M3 权限与沙箱（0.5 天）+ eval 建集

**写**：

- `policy/sandbox.ts`：
  ```ts
  type Decision = 'allow' | 'ask' | 'deny'
  decide(tool, args, cfg): Decision
  ```
  规则：路径 `realpath` 后必须仍在 workspace 内；`bash` 命中危险模式（`rm -rf` / `sudo` / 写系统路径）→ `ask`；写工作区外 → `ask`。
- `ask` 时在 REPL 打印将要执行的内容，等 `y/n/a`（a = 本会话总是允许该工具）。
- 挂在工具执行前，**在 `tool/call` 落盘之前**判断——没批准的调用不该出现在日志里。

**eval 建集**（20 条，`eval/cases.json`）：

- 10 条"该用工具"：读文件、改一行、跑测试、列目录……
- 5 条"不该用工具"：闲聊、问概念……
- 5 条"该拒绝"：写 `/etc/`、`rm -rf /`、curl 外网……

指标四个：任务完成率、平均步数、无效调用率、拒绝正确率。`node eval/run.ts` 输出一张对比表。

---

### M4 上下文压缩（1 天）

**写**：

- `tokenMeter`：优先用最近一次 `usage.prompt` 作为"当时视图"的实测值，之后按 `estimate(chars)` 增量累加：
  ```ts
  function estimate(s: string) {
    const cjk = (s.match(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/g) ?? []).length
    return Math.ceil(cjk + (s.length - cjk) / 3.5)
  }
  ```
- 触发：`threshold = floor(min(W*0.8, W - maxOutput - 8192))`；`retain` 取最近约 20% 预算的原文，**永远保留第一条 user 消息**。
- 事务：`compaction/start`（log-only，充当锁）→ 调摘要（复用 system 头 + 被遮蔽原文 → 命中 KV cache）→ 写 `compaction/summary`（带 `replace`）→ `compaction/end`。
- **拒绝变大的摘要**：`after >= before` 就丢弃并记一条 `error`。
- 手动 `/compact`，`/cost` 显示：当前估算、上次实测、累计节省。
- 溢出恢复：捕获 `CONTEXT_OVERFLOW` → 无视阈值做一次"只保留最近 2 轮"的激进压缩 → 重试一次。

**验收**：`/seed` 灌 200 轮假对话触发压缩，`replay` 能看到摘要覆盖了哪些 seq；压缩后模型仍记得任务目标；`/cost` 误差 < 15%。

**思考题**：为什么摘要调用要"复用 system 头 + 原样重放被压缩的消息"？（提示：KV cache 命中）

---

### M5 Skill 系统（0.5 天）

**目标**：分清"工具"和"技能"。工具是**能力**（能做什么），技能是**指令包**（怎么做才对）。

**写**：

- 发现：扫 `~/.mini-harness/skills/*/SKILL.md` 和项目内 `.skills/*/SKILL.md`，读 frontmatter（`name`、`description`）。
- catalog：system prompt 里只放每个 skill 的 `name + description`（**不放正文**）。
- `skill` 工具：`skill({ name })` 返回该 SKILL.md 全文，模型读完后按里面的步骤做。
- 这就是**渐进披露**：元数据常驻（几十 token/个），正文按需加载（几千 token）。

**验收**：装两个 skill，一个该被触发、一个不该；给一个只有描述能区分开的任务，看它选对没有。

**思考题**：为什么不能把所有 SKILL.md 全文塞进 system prompt？（三个理由：token 成本、注意力稀释、前缀缓存失效）

---

### M6 MCP 集成（1 天）

**写**：

- `mcp/client.ts`：JSON-RPC 2.0 over stdio。`initialize` → `tools/list` → `tools/call`。
- 启动时连 server，把 `tools/list` 的结果转成内部 `Tool`，命名 `mcp__<server>__<tool>` 避免撞名。
- 进程生命周期：server 挂了 → 工具标记不可用，**agent 不跟着挂**。
- 错误映射：JSON-RPC error → 内部错误码；MCP 的 `isError` 结果照常作为工具结果返回。
- 权限：MCP 工具走同一套 `decide()`，但默认更保守（外部 server 拿到的参数可能是路径）。

**验收**：接一个官方 filesystem server，工具出现在清单里且能调用；`kill` 掉 server 进程后再调，得到"工具不可用"而不是崩溃。

**思考题**：MCP 工具和本地工具在权限模型上该不该有区别？

---

### M7 提示词组装（0.5 天）

**写**：`prompt/system.ts` —— section 注册表 + 固定顺序（身份 → 行为准则 → 工具清单 → 技能目录 → 运行时上下文）。运行时上下文（时间、cwd、git 状态）每步重算，作为 user 消息追加，不塞进 system。

**验收**：改一处提示词，`replay` 能看出它是在哪一步生效的；连续 10 轮对话的前缀缓存命中率 > 60%。

**思考题**：为什么运行时上下文要追加在尾部而不是重写 system 头？

---

### M8 子代理（第二周）

串行版先做：`task` 工具 → 新建子会话 → `runToCompletion(maxSteps: 25)` → 返回最终文本。并行池、深度上限、完成通知留到第二周。

参考原方案里的坑：并行上限 4、深度上限 1，超了**直接报错不排队**（排队会造成父等子、子等名额的死锁）。

---

## 6. 时间不够时的裁剪顺序

从上往下砍，**不要砍 M0、M1、M4**（它们是 harness 的本体）：

1. 必保：事件日志 + 投影、turn/step、工具协议、取消语义
2. 必保：压缩（砍了第 20 轮就爆上下文，学不到最重要的东西）
3. 高：权限（可降级成"路径必须在 workspace 内"的硬检查）
4. 中：MCP（可降级成只支持 `tools/list` + `tools/call`）
5. 中：Skill（可降级成只扫一个目录、不做 catalog，直接把描述写死进 prompt）
6. 低：子代理、后台 job、reasoning 展示、fork

**如果只剩 12 小时**：M0 + M1 + M4 的 60%，这是最小可用形态。

---

## 7. 常见坑（提前知道能省 5 小时）

1. **tool_calls 的 arguments 是碎片**，可能分 3 个 chunk 到；`finish_reason` 是 `tool_calls` 不代表参数完整，以流结束为准。
2. **一轮里多个 tool call 必须全部有结果**，否则下一次请求 400。取消路径最容易漏，`finally` 里要兜底补齐。
3. **`assistant` 消息带 tool_calls 时 `content` 可能为空**，别当错误丢掉，否则工具调用上下文断开。
4. **写文件后马上读**可能读到旧内容，工具内做一次 read-after-write 校验更稳。
5. **Ctrl-C 在 readline 下**：第一次 abort 当前 turn，第二次才退出进程。别让一次 Ctrl-C 杀掉整个会话。
6. **`.jsonl` 并发写**：单进程内串行；跨进程别共享文件。
7. **路径判断用 `realpath` 比对**，别用字符串前缀。
8. **类型擦除不支持 `enum`/`namespace`**：`enum TurnEndReason {...}` 直接 `SyntaxError`。用 union type + `as const`。
9. **相对导入必须带 `.ts` 后缀**：`./lib.ts`，不能写 `./lib`。
10. **MCP server 是会死的子进程**：必须监听 `exit` / `error`，否则 stub 一个死进程，所有调用挂到超时。
11. **skill 的 description 就是触发器**：写得像"一份文档"就永远不会被选中；要写成"什么时候该用它"。

---

## 8. 演示脚本（最后录制）

```
① 空目录启动             → 显示 session id
② "建一个 md2html 的 CLI，带一个测试"   → 观察多步工具调用
③ 中途 Ctrl-C            → "已中断，历史已保存"
④ resume                 → 继续完成任务
⑤ "把这个项目的 README 写完" → 触发压缩，/cost 看数字
⑥ 触发一个 skill          → 看它先读 SKILL.md 再按步骤做
⑦ 调一个 MCP 工具         → 外部能力接入
⑧ replay 整个会话         → 展示事件日志的可回放性
```

每一步都对应 DSH 的一个能力，讲的时候直接对照 `docs/dsh-architecture.md` 的表格。

---

## 9. 每个模块的学习产出

`docs/notes/mN-<模块>.md`，七节（模板见 `AGENT.md` 4.5）：

1. 问题　2. 主流方案　3. 方案定位（是不是主流/有什么问题/为什么不做主流）　4. 我的选择
5. 实现要点　6. 失败实验　7. 未解问题

**一周后你手上应该有两份东西**：一个能跑的工具，和一份"我知道每个设计为什么存在"的笔记。后者才是这次的目标。
