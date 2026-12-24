# DeepSeek Harness 源码拆解：能力 → 设计方案

> 目标读者：准备亲手写一个 harness 的人。
> 结论先行：DSH 不是"一个 agent 程序"，而是**事件溯源内核 + 插件化能力包族**。它的有效逻辑不多，大量代码在处理一件事——**失败之后历史仍然合法**。

---

## 0. 先解决"源码在哪"

DSH 桌面版把代码打在 `app.asar` 里（编译后的 ESM，不是 TS 源码）。本仓库的 `.dsh-src/` 下有两个小工具，可以把任意包解出来读：

```bash
# 列出某目录
node .dsh-src/list.mjs "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar" "dsh/node_modules/@deepseek-ai"

# 解出若干包到本地
node .dsh-src/extract2.mjs "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar" \
  .dsh-src/pkgs "dsh/node_modules/@deepseek-ai/dsh-agent-loop"
```

已解出的核心包在 `.dsh-src/pkgs/dsh/node_modules/@deepseek-ai/`。**下面所有行号都指这个目录下的编译产物**；每个包都带 `README.md`（设计文档，比代码更好读，建议先读 README 再看代码）。

---

## 1. 全局结构：一个内核 + 330 个包

`@deepseek-ai/` 下有 **332 个包**，但类型只有四层：

| 层 | 例子 | 职责 |
|---|---|---|
| 内核 | `cordis`、`cordis-plugin-loader` | 依赖注入、服务生命周期、插件加载、配置热更新 |
| 核心能力 | `dsh-session`、`dsh-llm`、`dsh-tools`、`dsh-agent-loop`、`dsh-compaction-basic`、`dsh-subagent`、`dsh-system-prompt` | 与模型对话必需的最小闭环 |
| 适配/策略 | `dsh-llm-deepseek`、`dsh-tool-executor-native`、`dsh-sandbox-policy`、`dsh-session-persistence-jsonl` | 把核心能力接到具体实现上 |
| 入口/UI | `dsh-web`、`dsh-headless`、`dsh-sdk-*`、`dsh-acp-*`、`dsh-client-ui-*` | CLI / Web / SDK / ACP 四种外壳 |

**关键机制：`ctx` 能力注入。** 包之间不互相 `import` 实现，只声明"我需要 `ctx.tools` / `ctx.llm` / `ctx.sessions`"，由内核按作用域装配（`dsh-tools/README.md` 的 "Design concept"）。好处是同一套 loop 可以跑在 CLI、Web、SDK 里，也能被用户插件替换任意一层；代价是启动链路长、调试要跨很多层。

`dsh` 命令本身只是启动器：`profile` = 有序的 bundle patch 层（`dsh-base` + `dsh-web-app` 等），`cordis.patch.yml` 是用户覆盖层，最后合成为一棵插件树（`dsh/README.md`）。**个人 MVP 不需要这一层**，见 §12。

---

## 2. 会话层：append-only 事件日志 + 表面投影

这是整个系统真正的地基，也是最值得抄的设计。

### 2.1 一条日志，两种事件

`Session.append(type, data, { surfaceOp })`（`dsh-session/lib/index.js:1524`）把**所有**事实写进一条只追加的日志：

- **surface 事件**：会进入模型上下文的，只有 5 种——`system/message`、`developer/message`、`user/message`、`assistant/message`、`tool/result`。它们**必须**带 `surfaceOp`。
- **log-only 事件**：`turn/start`、`step/start`、`request/header`、`assistant/stream`、`tool/call`、`compaction/*`……只用于回放、审计、恢复，不发给模型。

### 2.2 `surfaceOp` 是压缩的关键

```ts
type SurfaceOp = 'append' | { op: 'replace', startSeq: number, endSeq: number }
```

- `append`：追加一个节点。
- `replace`：用新事件**就地遮蔽** `[startSeq, endSeq]` 这段旧节点，并把 `contentGeneration` 加一（`dsh-session/lib/index.js:459-472`）。

`deriveMessages()`（`:1681`）把日志 fold 成模型看到的消息数组，带增量缓存。**被遮蔽的事件不会删除**——所以可以回放、可以审计、可以 fork 到压缩前。

### 2.3 为什么值得抄

- 崩溃恢复：日志最后一条是 `turn/start` 而没有 `turn/end`，就知道这一轮被打断了（`agent-loop` 会补 `interruptedTurnClosers`）。
- 压缩：不删历史，只写一条 `replace`，天然可撤销。
- fork：复制一段前缀 + 一个 `forked` 标记 + 补 `step/end`、`turn/end` 关闭（`dsh-session/README.md` 的 "Fork a session"）。
- 代价：事件类型多、投影逻辑复杂、每次读历史都要 fold（所以要有缓存）。

**MVP 结论：第一天就上事件日志，不要用 `messages: Message[]` 直接存盘。** 后面 resume / compact / fork / subagent 全都靠它。

---

## 3. 模型层：路由 + 适配器 + 归一化失败

`dsh-llm` 只做三件事：

1. **路由**：`{ provider, model, reasoningEffort }` → 找到 adapter。找不到就是 `NO_ADAPTER`。
2. **`prepareCall(config, signal)`**：在发请求**之前**拿到这次调用的能力声明——`stream()`、`systemPromptUpdate`（是否支持把新 system 提示追加在历史里）、`toolUpdate`、`retryPolicy`、`contextWindow`。
3. **归一化**：把各家 SDK 的流式 chunk 压成统一 block（text / reasoning / tool-call / usage），把错误压成 `LlmError` + 稳定 code（`CONTEXT_WINDOW_EXCEEDED` 等，`:172`）。

设计要点：**loop 不认识任何 provider 差异**。能力差异（能不能在历史里追加 system 提示、能不能增量加工具）由 adapter 显式声明，loop 据此选择"重写头部"还是"追加"，从而尽量不打掉 KV cache（见 §7）。

MVP：只接 DeepSeek 一家，但把 `LlmClient` 定义成接口，`stream(request): AsyncIterable<Chunk>`，后面换 baseURL 就能接别家。

---

## 4. 循环层：turn / step 状态机

核心只有两个方法：`turn()`（`dsh-agent-loop/lib/index.js:724`）和 `step()`（`:833`）。

### 4.1 turn = 一次用户输入引发的多步执行

```
append turn/start
loop:
  decision = preStep(target)          // 组装 prompt/tools，可能 reject
  if step === 0 && 没有待处理消息: 结束（completed）
  append step/start
  try:   stepEnd = step(decision)
  catch: 为未完成的 tool call 补错误结果，再抛
  finally: append step/end
  if stepEnd 且 inbox 没有 next-step: 触发 agent/turn-stopping，break
append turn/end { reason: completed | max-tokens | blocked | aborted | error }
```

注意三件事：
- **inbox 也是事件**（`agent/inbox/spliced`）。用户中途插话、工具附加上下文、steering 都走同一条可持久化队列，重启后还在。
- **`turn/end` 一定写**，即使抛错。这就是"历史合法"的底线。
- **没有 turn 预算**：工具调用会继续当前 turn，README 明确说这是已知限制，要限流得自己在 `agent/turn-stopping` 里取消。

### 4.2 step = 一次模型请求（内部可能重试）

```
while (true):
  preparedCall = prepareCall(...)
  commits = systemPrompt.project(...)       // 决定 system 提示追加还是重写
  append user/message（仅首次）
  stream = preparedCall.stream(request)
  for await chunk: live.push(chunk)         // 边流边累积，失败也能落盘
  append assistant/message { content, usage, stream }
  if finish === 'max-tokens': return { kind: 'max-tokens' }   // 继续下一步
  toolCalls = content.filter(tool-call)
  if 没有 toolCalls: return { kind: 'completed' }
  result = await ctx.tools.execute({ calls, signal, agent, log, maxParallelToolCalls, toolSet })
  for (ctx of result.additionalContexts) inbox.splice('next-step', ...)
  return result.concluded ? completed : null   // null = 继续下一步
```

### 4.3 失败与取消的语义（这是精华）

| 情况 | 记录 | 为什么 |
|---|---|---|
| 还没派发就取消 | `ABORTED_BEFORE_DISPATCH` 错误结果 | 让下一次请求看到成对的 tool call / result |
| 已派发但结果未知 | `TOOL_OUTCOME_UNKNOWN` | 提示模型"可能有副作用，先查外部状态" |
| 请求失败，call 未记录 | `TOOL_NOT_STARTED` | 可安全重试 |
| 流式中途取消 | 已生成内容作为 `assistant/message { interrupted: true }` 落盘 | 不丢用户已经看到的文本 |
| tool 抛错 | 变成 `Error: ...` 的**结果**，不结束 turn | 工具失败是常态，不是异常 |

**这是 harness 和 demo 的分水岭**：happy path 200 行，剩下 2000 行都在保证"任何时刻拔电源，历史仍然能重放"。

---

## 5. 工具层：注册表 + 五段流水线 + 可替换执行器

### 5.1 定义

```ts
defineTool({
  name, description,
  parameters: { path: { type: 'string', required: true }, ... },  // 自带 schema DSL
  output: { schema, render(args, value) },
  execute(args, exec) { ... },          // 只能返回声明的 JSON 值
  isConcurrencySafe?(args),             // 决定能不能并行
  timeoutMs?,                           // 声明式，真正超时靠外层策略包
})
```

注册即生效：schema 自动进 system prompt 的工具列表（`ctx.tools.register`）。

### 5.2 执行流水线（`dsh-tools/lib/pipeline.js`）

```
tools/pre-execute  (可扩展：allow / deny / ask)
  → ctx.tools.guard()  (单调守卫：一旦 deny，后面谁也不能翻案)
  → tools/execute      (环绕：超时、重试、指标)
  → tools/post-execute (检查/替换结果、附加 context)
  → finalizeContent
  → tools/result       (只读观察)
```

设计取舍：`pre-execute` **故意不允许改写参数**——否则日志里记录的参数和实际执行的不一致，回放就废了。

### 5.3 并发模型（`pipeline.js:28` / `:80`）

不是 `Promise.all`，而是：

- **独占调用形成屏障**：写文件、跑命令默认独占，前面排队的并行调用必须先排空。
- **并行调用用有界滚动池**：上限 `maxParallelToolCalls`（默认 10）。
- **结果按模型给出的顺序提交**，即使完成顺序不同。
- **开始前重分类**：排在后面的调用如果在轮到自己时才变成独占，就先让当前池排空、自己留到下一个屏障。
- 取消时：停止补充、排空已启动的、给没启动的合成错误结果。

### 5.4 两种执行器

- `native`：模型直接调每个工具。
- `PTC`（programmatic tool calling）：模型只看到 `run_code`，在沙箱里写脚本调 SDK，适合多步数据处理。MVP 不需要。

---

## 6. 上下文预算：计量 → 裁剪 → 摘要 → 遮蔽

### 6.1 一个计价服务

`ctx.tokenMeter` 是唯一的价格来源：给定"日志版本 + 当前 surface"，算出 token。所有决策（何时压缩、保留多少、模型切换后够不够）都问它，避免多处估算漂移。

### 6.2 触发公式（`dsh-compaction-basic/lib/index.js:124-141`）

```
W = contextWindow, O = maxTokens 预留输出, B = headroom（默认 65536）
threshold = floor(min(W * 0.8, W - O - B))
retain    = floor((W - O) * 0.16)   // 最近 16% 原文保留
```

### 6.3 事务化压缩

```
append compaction/start          ← 同步写入，充当锁
  生成摘要（复用 system 头 + 被遮蔽区间原文 + 指令）
  重新校验 surface 稳定
append compaction/summary + 一条 replace 的 user/message
append compaction/end
```

细节：
- **摘要调用复用前缀**：把 system 提示、上次的工具声明、被压缩的消息原样重放，只让最后的指令和输出是新的——这样这次辅助调用本身能命中 KV cache。
- **shrink validation**：摘要如果没让区间变小就拒绝写入。
- **overflow 恢复**：provider 返回 `CONTEXT_WINDOW_EXCEEDED` 时，绕过阈值做一次最大幅度头部压缩，成功后重试。
- 压缩范围**从第一个非 system 节点开始**，system 头永不被遮蔽。

### 6.4 为什么用 replace 而不是删

删了就无法回放，也无法 fork 到压缩前；replace 只是"从当前视图里遮蔽"，日志仍然完整。代价是 derive 要处理区间重叠。

---

## 7. 提示词层：section registry

`dsh-system-prompt` 把提示词拆成**带 order 的 section**：

- `order = -1000`：固定身份（"You are an AI agent powered by DeepSeek Harness."）
- `order = 0`：部署 persona 前缀
- 中间：各工具自己注册的使用说明
- `order = 10200`：persona 后缀
- 运行时上下文（cwd、时间、sandbox 策略）每步重新求值，作为 `user/message` 注入

`toolOrder` 控制工具在 prompt 里的顺序，`'<unlisted-tools>'` 表示"其余按注册顺序"。

**KV cache 友好**是这里的隐藏目标：如果 adapter 支持 `systemPromptUpdate: 'in-history'`，提示词变更就**追加**到历史尾部而不是重写头部，前面整段前缀缓存继续有效；不支持才重写。

---

## 8. 委派层：subagent / workflow / jobs

### 8.1 subagent

三层组合：`dsh-subagent`（服务）+ provider（`spawn` / `fork` / ACP / SDK / Codex / Claude Code）+ `dsh-tool-subagent`（模型看到的工具）。

- 工具**立刻返回子会话 id**，父代理继续干活；子代理完成时收到通知（后台激活）。
- 本地子代理有**持久会话**，可以继续发消息；外部执行器（Claude Code 等）只跑一次。
- 策略：`maxDepth` 默认 1；`maxActiveSubagents` 默认 8，按"激活树"共享名额，满了返回 `ACTIVATION_LIMIT_REACHED` 而不是排队（避免父等子、子等名额的死锁）。
- 子代理继承父的 cwd、权限根、origin；**不继承对话历史**（spawn）或**继承快照**（fork）。

### 8.2 workflow

用脚本编排多个子代理：`agent(prompt, {schema})`、`pipeline(items, ...stages)`、`parallel(thunks)`、`phase(title)`。脚本没有文件/网络权限，只有编排能力——这是有意的隔离。

### 8.3 jobs

bash 工具从一开始就是 job：`run_in_background` 立即返回 id；前台命令超时也转成 job；`job_output` / `job_kill` 收尾。这样"长命令"不需要特殊工具。

---

## 9. 治理层：沙箱 + 审批

- **一种策略管所有副作用**：bash、文件读写、终端共用同一个 `workspace-write` / `danger-full-access` 模式和同一个 workspace 根（`dsh-sandbox-policy`）。
- **默认拒绝，显式升级**：被沙箱拒绝的操作，模型可以带 `sandbox_permissions` + `justification` 重试一次，由**用户**批准；批准是 UI 协议，不是模型自己说了算。
- **审批挂在流水线上**：`tools/pre-execute` 返回 `ask`，由 UI 决定 allow/deny；`guard()` 是单调的，防止后面的监听器把 deny 翻成 allow。

MVP 可以简化成：路径必须在 workspace 内；`bash` 每次询问（可配置 allowlist）；写文件前显示 diff。

---

## 10. 能力 → 设计 对照表

| 能力 | DSH 的做法 | 关键位置 | 为什么这么做 | 你的 MVP |
|---|---|---|---|---|
| 多步执行 | turn/step 状态机，turn 内循环 step | `agent-loop/lib/index.js:724,833` | 一次用户输入可能要调用几十次工具 | 照抄，但去掉 waterfall |
| 会话持久化 | append-only 事件日志 + surface 投影 | `session/lib/index.js:1524,1681` | 可回放、可压缩、可 fork、可恢复 | **必做**，JSONL |
| 压缩 | replace 区间遮蔽，不删事件 | `session/lib/index.js:459` | 保留审计与回放能力 | 照抄，区间简化成 `{start,end}` |
| 压缩触发 | 单一 tokenMeter + 阈值公式 | `compaction-basic/lib/index.js:124` | 多处估算会漂移 | 简化成"字符数/3.5 + 上次 usage" |
| 工具协议 | 类型化 schema + 注册表 + 五段流水线 | `tools/lib/pipeline.js` | 工具失败不能结束 turn | 保留 schema 校验 + pre/post 两个钩子 |
| 并发 | 独占屏障 + 有界池 + 模型序提交 | `tools/lib/pipeline.js:28,80` | 写操作不能并行，结果顺序不能乱 | 只做"读并行、写串行" |
| 取消 | 协作式 AbortSignal + 合成结果 | `agent-loop/lib/index.js:886-920` | 中断后历史仍要合法 | 必做，否则 resume 会坏 |
| 提示词 | section registry + order | `system-prompt` | 多来源拼装且要确定性 | 一个模板函数 + 运行时上下文段 |
| 模型适配 | prepareCall 声明能力 | `llm/lib/index.js` | loop 不感知 provider 差异 | 单 provider，接口留好 |
| 子代理 | 子会话 + 容量/深度策略 | `subagent/README.md` | 隔离上下文、并行探索 | 进程内 spawn，1 层深度 |
| 权限 | 统一 sandbox policy + 审批 | `sandbox-policy` | 默认拒绝、显式升级 | 路径检查 + bash 询问 |
| 扩展性 | cordis 插件 + profile patch | `dsh/README.md` | 任意一层可替换 | **不做**，留 3 个钩子即可 |

---

## 11. 三条贯穿全局的原则

1. **事件溯源**：模型看到的一切都必须先成为日志事件。任何"只在内存里"的状态，都会在崩溃/恢复/压缩时变成 bug。
2. **能力注入**：组件声明依赖，而不是 import 实现。这让 loop 能被四种入口复用，也让测试可以只装配需要的那几层。
3. **缓存友好**：append-only 历史、system 提示追加而非重写、工具声明尽量稳定——每一个设计都在保护 provider 的前缀缓存，因为长对话的成本主要在这里。

---

## 12. 哪些复杂度你可以不要

| DSH 的复杂度 | 来源 | 个人 MVP 是否需要 |
|---|---|---|
| 332 个包 + cordis 生命周期 | 多入口、多 provider、可插拔 | ❌ 单进程、单入口、直接 new |
| profile / bundle / patch 层 | 分发与用户覆盖 | ❌ 一个 `config.ts` 足够 |
| ACP / SDK / Web / Desktop | 产品化 | ❌ CLI |
| PTC 执行器 | 复杂数据流水线 | ❌ native 就够 |
| 图片卸载 / 多模态 | 成本优化 | ❌ 先纯文本 |
| 插件热更新 | 开发体验 | ❌ 重启即可 |
| 精细的 scope / fiber 归属 | 多 agent 同进程 | ⚠️ 用"每会话一个对象"替代 |

**保留**：事件日志、turn/step、工具流水线（简化）、压缩、取消语义、子代理。这五样是"harness"之所以为 harness 的东西。
