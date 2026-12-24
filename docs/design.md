# mini-harness 设计文档

> 定位：这份文档回答「**为什么这么设计**」。每个模块先讲 DeepSeek Harness（下称 DSH）怎么设计，
> 再讲我们这版怎么设计、差在哪、为什么差，并附架构图 / 流程图与依赖关系。
>
> 与现有文档的分工：`notes/*.md` 记录**施工过程**（一步步怎么踩过来的），本文件是**设计结论**；
> `dsh-architecture.md` 是 DSH 源码的完整拆解，本文件只引用与本项目相关的那部分。

---

## 1. 设计原则

三条原则决定了后面所有取舍，先摆出来：

1. **append-only 日志是地基。** 一切历史（用户说了啥、模型回了啥、工具干了啥、何时压缩过）都只追加、不删改。
   「模型此刻看到什么」永远是**从日志算出来的一个视图**，而不是另一份独立状态。
2. **内核必须能离线测。** `runTurn` 只依赖注入进来的对象（`Session`、`CompleteFn`、`ToolRegistry`），
   不直接 import 网络层。于是 7 个测试全离线、不花一分钱 API 费。
3. **单一进程、零依赖、依赖方向单向。** 内核不依赖 UI，适配层不依赖内核；只允许「上层依赖下层」。

> 诚实声明（第 3 条原则的由来）：第 1 条是 DSH 的做法，我们照抄，因为它能表达「已派发但结果未知」；
> 第 2、3 条是因为**我们在学**，故意把每件事做得小、可替换、可测，而不是因为它性能更好。

---

## 2. 总体架构与目录

### 2.1 分层与依赖关系

实线 = 运行时依赖（真正 import）；虚线 = 只 import 类型（擦除后不产生 import）。

```mermaid
flowchart TB
  subgraph entry["入口层（装配 + 交互）"]
    MAIN["main.ts<br/>CLI 子命令 / 依赖装配"]
    REPL["ui/repl.ts<br/>终端交互"]
  end
  subgraph core["内核层（纯逻辑，可离线测）"]
    LOOP["loop/agent.ts<br/>runTurn：一个回合"]
    SESSION["session.ts<br/>会话 / 投影"]
    TOOLS["tools/types.ts + builtin.ts<br/>工具注册与执行"]
  end
  subgraph io["适配层（与外界打交道）"]
    LLM["llm/client.ts + sse.ts + deepseek.ts<br/>DeepSeek SSE 流"]
    JOURNAL["journal.ts<br/>JSONL 落盘"]
  end
  subgraph base["基座（类型 + 配置）"]
    TYPES["types.ts<br/>事件 / 消息类型"]
    CONFIG["config.ts<br/>配置加载"]
  end

  MAIN --> REPL
  MAIN --> LOOP
  MAIN --> SESSION
  MAIN --> TOOLS
  MAIN --> CONFIG
  MAIN --> LLM

  REPL -.-> LOOP
  REPL -.-> SESSION

  LOOP -.-> SESSION
  LOOP -.-> LLM
  LOOP -.-> TYPES
  LOOP --> TOOLS

  SESSION --> JOURNAL
  SESSION --> TYPES
  TOOLS --> TYPES
  LLM --> TYPES
  LLM --> CONFIG
  JOURNAL --> TYPES
```

读这张图的三个要点：

- **`loop/agent.ts` 没有任何实线**（除了指向 `tools/types.ts` 的一条）：它只 import 类型，
  运行时依赖全靠 `RunTurnDeps` 注入。这就是「内核可离线测」的机制来源——测试给它一个假模型，
  它完全不知道真模型长什么样。
- **`session.ts` 不 import 网络层**：它只依赖 `journal.ts`（落盘）和 `types.ts`。
  历史怎么存、模型怎么发，是两件被刻意分开的事。
- **`main.ts` 是唯一同时认识所有层的地方**：它负责把 `Session`、`streamChat`、`ToolRegistry`
  组装起来塞进 `runTurn`。以后要换模型、换 UI，只改 `main.ts`，内核一行不动。

### 2.2 目录树

```
mini-harness/
├── src/
│   ├── main.ts            # 入口：子命令解析 + 依赖装配
│   ├── types.ts           # 事件 / 消息 / 工具调用的类型（基座）
│   ├── config.ts          # 读 env + ~/.mini-harness/config.json
│   ├── journal.ts         # Journal：JSONL 只追加日志
│   ├── session.ts         # Session：append/events/derive/replay
│   ├── loop/
│   │   └── agent.ts       # runTurn：一个 turn 的事件循环
│   ├── llm/
│   │   ├── client.ts      # Delta / StreamResult / LlmError 契约
│   │   ├── sse.ts         # 字节流 → SSE 帧
│   │   └── deepseek.ts    # 帧 → Delta → Block，请求/响应组装
│   ├── tools/
│   │   ├── types.ts       # ToolSpec / Tool / ToolRegistry
│   │   └── builtin.ts     # readTool（M0 唯一工具）
│   └── ui/
│       └── repl.ts        # 终端交互（/show /replay /help、Ctrl-C）
├── scripts/
│   ├── seed.ts            # 造示例会话
│   ├── smoke.ts           # 联网冒烟（逐字打印 + usage + 首字延迟）
│   └── debug-turn.ts      # 调 runTurn 的放大镜（假模型跑一个 turn）
└── test/
    ├── journal.test.ts    # 日志：seq / 落盘 / 坏行
    ├── session.test.ts    # 投影：collectCoverage / projectSurface / derive
    ├── sse.test.ts        # 切帧
    ├── deepseek.test.ts   # 拼块 / 归并
    └── agent.test.ts      # runTurn 事件顺序（7 个，离线）
```

### 2.3 DSH 四层对照

DSH 是四层，我们只有「一个扁平的 src/」。对照如下：

```mermaid
flowchart LR
  subgraph DSH["DSH 四层"]
    direction TB
    D1["cordis 内核<br/>DI / 插件 / 热更新"]
    D2["核心能力包<br/>session / llm / tools /<br/>agent-loop / compaction / subagent"]
    D3["适配策略包<br/>llm-deepseek / executor-native /<br/>sandbox-policy / persistence-jsonl"]
    D4["入口<br/>dsh-web / headless / sdk / acp"]
    D1 --> D2 --> D3 --> D4
  end
  subgraph OURS["mini-harness"]
    direction TB
    O1["基座：types / config"]
    O2["内核：session / journal / loop / tools"]
    O3["适配：llm / jsonl 落盘"]
    O4["入口：main / repl"]
    O1 --> O2 --> O3 --> O4
  end
```

最大的区别不在「分几层」，而在**包与包怎么通信**：

- DSH 靠 cordis 的 **ctx 能力注入**：`session` 包只声明「我需要 `ctx.llm`」，不 import `llm` 包；
  运行时由内核把能力塞进来。好处是包可以任意插拔、热更新，代价是一套复杂的 DI 框架。
- 我们靠 **函数参数注入**（`RunTurnDeps`）和普通 import。好处是三行代码能看懂，代价是换实现要改装配点。
  对第一周的 MVP，这是正确的取舍；DI 框架的价值在你有几十个可插拔插件时才兑现。

---

## 3. 日志模块设计

### 3.1 DSH 怎么设计

DSH 的 session 就是一个**append-only 事件日志**（`@deepseek-ai/dsh-session/lib/index.js`）：

- 事件分两类：**surface 事件**（会进模型上下文）和 **log-only 事件**（只记录，模型看不到）。
  只有 5 种类型能进 surface：`system/message`、`developer/message`、`user/message`、
  `assistant/message`、`tool/result`（`SURFACE_EVENT_TYPES`，`:157`）。
- 每条 surface 事件**必须**带 `surfaceOp` 标记，它只有两种：
  - `'append'`：把这条追加进模型上下文；
  - `{ op: 'replace', start, end }`：既追加自己，又把 `start..end` 这些 seq 从上下文里藏起来（压缩用）。
- append 时**当场校验**：surface 类型缺 `surfaceOp` 直接抛错，log-only 类型多带了也抛错（`:302-312`）。
- 「模型看到什么」由 `deriveMessages()` 从日志**现算**出来（增量缓存，`:1681`），而不是另存一份 messages 数组。
- 压缩不在日志里删任何东西，而是追加一条 `compaction/summary` + 一条带 `replace` 的 `user/message`，
  把被遮蔽的原话「藏」起来。

### 3.2 我们怎么设计

照抄了 DSH 的核心思想，砍掉了我们第一周用不上的部分：

| DSH | mini-harness |
|---|---|
| `SURFACE_EVENT_TYPES` 5 种，含 system/developer | 4 种：`user/message`、`assistant/message`、`tool/result`、`compaction/summary` |
| system 提示词也是 surface 事件，可回放 | system 提示词不进日志，每次由代码重算 |
| `surfaceOp` 校验在 append 里 | 同款运行时守卫（见 3.3） |
| `deriveMessages()` 增量缓存 | `projectSurface()` 每次全量重算（会话还小，不优化） |

关键差异只有一处值得展开：**system 提示词不进日志**。DSH 把它存成 `system/message` 事件，
好处是「提示词变更也可回放」；我们每次重算，代价是改提示词后，旧会话看到的是**新**提示词而不是当时那版。
第一周接受这个简化——审计「当时到底喂了什么」不是 MVP 的目标。

### 3.3 append 流程（含运行时守卫）

```mermaid
flowchart TD
  A["调用 append(input)"] --> B{"input.type ∈ SURFACE_TYPES ?"}
  B -- 是 --> C{"input.surfaceOp 存在 ?"}
  C -- 否 --> X1["抛错：surface 事件必须带 surfaceOp"]
  C -- 是 --> D["seq = lastSeq + 1<br/>ts = now"]
  B -- 否 --> E{"input.surfaceOp 存在 ?"}
  E -- 是 --> X2["抛错：log-only 事件不该带 surfaceOp"]
  E -- 否 --> D
  D --> F["appendFileSync 同步落盘"]
  F --> G["push 进内存数组"]
  G --> H["返回完整事件"]
```

为什么要这道运行时守卫：Node 直接跑 `.ts` 只擦类型、**不做类型检查**。漏写 `surfaceOp` 不会报错，
只会在 `derive()` 里被当 log-only 悄悄丢掉——模型「看不见用户消息」却查无实据。
所以 `journal.ts:78` 的 `append` 在落盘前先拦一道，把「静默坏数据」变成「当场抛错」。
这条守卫我们和 DSH 不约而同，因为「漏字段」是这类设计的唯一死法。

### 3.4 derive 投影流程

「模型看到什么」是**算出来**的，不是存出来的。`session.derive()` = `toProviderMessages(projectSurface(events))`：

```mermaid
flowchart TD
  EV["events()：全部事件（含 log-only 和被遮蔽的）"] --> COV["collectCoverage()：<br/>把每条 replace 的 [start..end] 收集成<br/>Map&lt;seq, seq&gt;（后写覆盖先写）"]
  COV --> FILT["filter：有 surfaceOp 且 seq ∉ covered"]
  FILT --> SORT["sort：按 positionOf(e)，再按 seq 兜底"]
  SORT --> MSG["toProviderMessages()：<br/>转成 provider 无关的消息"]
  MSG --> OUT["ProviderMessage[]"]
```

这里唯一的坑是 **`positionOf`**：`compaction/summary` 在日志里 seq 最大，但语义上它属于被它遮蔽的区间的起点。
排序键必须是 `positionOf(e)`（普通事件 = 自己的 seq，遮蔽事件 = 它的 `start`），否则模型会读到「先结论、后前情」。
对应测试名就叫「摘要排在它遮蔽区间的起点，而不是日志末尾」。

### 3.5 关键差异一句话总结

DSH 和我们都把「一份事实（日志）+ 现算视图（投影）」作为会话的唯一真相；
主流项目（LangChain 系、多数产品）则维护「一份 messages 数组 + 另存完整历史」两份状态。
两者的真正区别不是丢不丢数据，而是**两份状态会漂移** vs **一份事实现算**。
判断口诀：需不需要区分「没发生」和「发生了但没结果」——需要，就选日志 + 投影。
（完整四方案对比见 `notes/event-log.md` §7。）

---

## 4. 对话 loop 设计

### 4.1 DSH 怎么设计

DSH 的 agent-loop（`@deepseek-ai/dsh-agent-loop/lib/index.js`）：

- `turn()`（`:724`）管「一轮」，`step()`（`:833`）管「一步」。一个 turn = 若干 step，直到模型不再要工具。
- 每步：`step/start` → `preStep` 决策 → 调模型（流式）→ `assistant/message`（带 usage、stream）→
  有工具调用就 `ctx.tools.execute(...)` → 结果以 `tool/result` 追加 → `step/end`；
  一轮结束写 `turn/end { turn, reason }`。
- 工具调用**并发**执行：`maxParallelToolCalls` 默认 10（`:1309`），独占调用成屏障、并行调用走有界滚动池，
  结果按模型给的顺序提交。
- 失败语义靠「日志里有没有 `tool/call`」区分三种：还没派发就取消 / 已派发但结果未知 / 已执行完成。
- 取消时已生成的内容以 `interrupted: true` 落盘，`turn/end` 记 `aborted`。

### 4.2 我们怎么设计

按「一次对话 → 多次对话 → 循环对话」的正常开发顺序，分两步：

**M0（已交付）= 单步纯文本对话**。`loop/agent.ts:runTurn` 只做一次模型调用，没有任何循环：

```
turn/start { turn }
user/message { text }            ← surfaceOp:'append'
step/start { turn, step: 1 }
assistant/message { blocks, usage? }
step/end { turn, step: 1 }
turn/end { turn, reason: 'completed' }
```

**M1（目标）= 加工具循环**，长成下面这个完整形态。工具执行、多步循环、`max-steps` 都在 M1 做：

```
turn/start { turn }
user/message { text }
┌─ step/start { turn, step }
│  assistant/message { blocks, usage? }
│  若有工具调用：每个调用先 tool/call（执行前落盘）→ 执行 → tool/result { callId, ok, output }
└─ step/end { turn, step }
继续的条件：还有工具调用，或 finishReason === 'length'（被 max_tokens 截断）
turn/end { turn, reason }
```

核心仍是 `loop/agent.ts:runTurn`，依赖全注入（`CompleteFn` / `Session` / `ToolRegistry`）。

### 4.3 一个 turn 的状态机（M1 目标）

> M0 只走最左边那条「一次对话」路径：turn_start → user_message → step_start → ask_model →
> append_assistant → finish → turn_end。下面的分支（工具、截断续写、步数上限）是 M1/M2 加进去的。

```mermaid
stateDiagram-v2
  [*] --> turn_start
  turn_start --> user_message
  user_message --> step_start
  step_start --> ask_model
  ask_model --> append_assistant
  append_assistant --> judge
  judge --> exec_tools: 有工具调用
  exec_tools --> step_end
  judge --> finish: 无工具 & 完成
  judge --> finish_blocked: content_filter
  step_end --> step_start: 还有工具 / length 截断
  step_end --> finish_max: 步数用尽
  finish --> turn_end
  finish_blocked --> turn_end
  finish_max --> turn_end
  turn_end --> [*]
```

四个结束原因对应四种「模型为什么停」：`completed`（说完了）、`blocked`（被内容策略拦）、
`max-steps`（工具调用停不下来，设防）、`aborted`（被 Ctrl-C 打断）。`error` 和 `max-tokens` 在 M2 补。

### 4.4 失败语义对照（为什么 tool/call 要在 tool/result 之前）

| 情形 | DSH | mini-harness |
|---|---|---|
| 工具抛错 | 变成 `Error: ...` 结果，不结束 turn | 同款：`ToolRegistry.run` 永不抛 |
| 派发前取消 | 无 `tool/call`，直接 `aborted` | 同款 |
| 已派发、结果未知 | 有 `tool/call`、无 `tool/result` | 同款（靠事件顺序表达） |

这一列的核心是：**`tool/call` 必须在执行前落盘**。否则进程崩溃后，你无法区分「这个工具根本没开始」
和「开始了但结果没来得及记」。这是 M1 就要立下的规矩，M2 做取消/恢复时全靠它。

### 4.5 为什么 runTurn 能离线测

```mermaid
flowchart LR
  TEST["test/agent.test.ts<br/>假 CompleteFn + 真 Session(临时目录)"] --> RUN["runTurn(deps, input)"]
  REAL["main.ts 装配<br/>真 streamChat + 真 Session"] --> RUN
  RUN --> S["deps.session.append / derive"]
  RUN --> C["deps.complete(messages)"]
  RUN --> T["deps.tools.run(call)"]
```

`runTurn` 不知道也不关心 `deps.complete` 是真是假——它只认 `CompleteFn` 这个签名。
所以测试给一个「按剧本返回」的假模型，就能验证全部事件顺序；真实联网只在 `main.ts` 里发生一次。
这是「内核可离线测」原则的直接落地，也是后面 M1–M8 每个模块的模板。

---

## 5. 工具模块设计（M1）

工具模块已独立成文：[docs/tools-design.md](./tools-design.md)。

它覆盖：工具定义与注册、**参数校验（模型给的参数不可信）**、执行流水线、并发判定（`isConcurrencySafe` 谓词）、失败语义，以及主流项目（OpenAI / Anthropic / LangChain / Vercel AI SDK / DSH）的方案对照 + 面试速查。

参数校验是本模块的面试重点：模型逐 token 采样，schema 是软约束；硬保证只有 constrained decoding（OpenAI/Anthropic 的 `strict`），否则客户端必须校验。我们用 `validate(schema, args)` 客户端校验，校验失败变成结果喂回模型（而非抛错）。

---

## 6. 权限模块设计（M3）

### 6.1 DSH 怎么设计（`dsh-sandbox-policy`）

DSH 的权限不是「允许/拒绝工具列表」，而是**文件沙箱**：一个粗粒度的「文件能改到什么程度」的开关。

三种模式（`SANDBOX_MODES`）：

- `read-only`：任何操作都不能修改文件。
- `workspace-write`：只能修改 session 工作区（cwd）内的文件。
- `danger-full-access`：不限制文件修改。

核心是 `SandboxPolicyService`，每次工具调用前 `resolve()` 解析出 `{ mode, workspaceRoot }`：

- `workspaceRoot` 就是 session 的 cwd（`workspace-write` 的边界）。
- 模式优先级：提权批准 > 会话的 `sandbox/mode` 事件 > 部署默认。
- 切模式 = append 一条 `sandbox/mode` 事件（log-only），靠投影恢复，重启不丢。

四个配套机制：

1. **政策投影进 system prompt**（`renderPolicyContext`）：把当前模式用一句话告诉模型（你现在 DSH 里看到的 "Current DSH file policy: workspace-write…" 就是它），让它提前知道边界、别去撞墙。
2. **工具后端执行 enforcement**：bash/fs 工具每次调用前读 resolve 的结果，被拒时返回 `[sandbox: file access denied under <mode> mode]` 这个 marker——**不抛错**，让模型知道这是政策拒绝、别重试。
3. **提权（escalation）**：工具调用可带 `sandbox_permissions + justification` 请求临时升级模式，走审批（无审批服务则降级 deny）。
4. **真 OS 沙箱**：bash 命令跑在受限环境（sandbox-exec/seatbelt），文件系统层面拦截，命令内部的每次写操作都被检查。

### 6.2 我们怎么设计

学它的「三模式 + 执行前检查 + 拒绝标记」，但**不做 OS 沙箱**——用应用层逻辑检查代替。

**模块职责**：

- `src/sandbox.ts`：纯函数模块，零业务依赖（只 `node:path`）。
  - `SandboxMode`：三种模式类型。
  - `isInside(absPath, root)`：判断绝对路径是否在 root 内。
  - `checkWrite(mode, absPath, root)`：写文件前的检查。
  - `checkBash(mode)`：bash 命令级的粗检查。
  - `denyMarker(mode)`：`[sandbox: file access denied under <mode> mode]`。
- `builtin.ts` 的 `writeTool(cwd, mode)` / `bashTool(cwd, mode)`：构造时注入 mode，execute 里先 check 再执行。
- `readTool(cwd)`：不变（三种模式都允许读）。
- `main.ts`：注册工具时传 mode（默认 `workspace-write`，可从配置读）。

**依赖图**：

```mermaid
graph LR
  main["main.ts"] -->|"writeTool(cwd, mode)"| builtin["builtin.ts"]
  builtin -->|"checkWrite / checkBash / denyMarker"| sandbox["sandbox.ts"]
  sandbox --> path["node:path"]
```

实线 = 运行时 import。`sandbox.ts` 是纯函数、零依赖，所以能像 schema.ts 一样独立离线测。

### 6.3 enforcement 流程

三种模式对各类操作的放行规则：

- `read-only`：read 允许；write（任何路径）拒绝；bash 拒绝（bash 可能写文件）。
- `workspace-write`：read 允许；write 工作区内允许、区外拒绝；bash 允许（信任模型——我们没 OS 沙箱，拦不住命令内部的写）。
- `danger-full-access`：全部允许。

`writeTool` 流程：`resolve(path)` 得到绝对路径 → `checkWrite(mode, abs, cwd)` → 拒绝则 `return denyMarker(mode) + reason`（**返回，不抛错**——模型看到 marker 会换方案，而不是当成工具 bug 重试）。

`bashTool` 流程：`checkBash(mode)` → `read-only` 拒绝并返回 marker。

拒绝标记带一句原因，让模型知道怎么调整（例：`[sandbox: file access denied under workspace-write mode]（目标在 workspace 之外：/etc/hosts）`）。

### 6.4 关键差异一句话总结

DSH 是**真 OS 沙箱**（命令内部的每次写都被文件系统拦截，所以 bash 也能精确执法）；我们是**应用层检查**（只有 writeTool 能精确查路径，bash 只能「read-only 全拒」的粗检查，workspace-write 下 bash 实际拦不住）。安全等级差一个量级，但换来零基建、可教学、纯函数可测。M3 先做这份「诚实版」，提权审批 + 政策投影进提示词留到 M7。

---

## 7. 尚未进入本文的模块

以下模块已列入 `mvp-week-plan.md` 的 M2–M8 路线，等做进去再补进本文件：

- **M2 崩溃安全**：工具三态合成（abort 后未派发调用 skip 合成结果）、`interrupted` 落盘、`--resume` 补 turn/end。（错误收尾核心已做，这三件挂起待「会话恢复」主题）
- **M4 上下文压缩**：`compaction/start` 锁 → 摘要 → `replace` 遮蔽，拒绝变大的摘要。
- **M5 Skill / M6 MCP**：渐进披露、JSON-RPC over stdio。
- **M7 提示词**：section 注册表 + 运行时上下文每步重算。

每做进一个模块，就回到本文件补一节「DSH 怎么设计 / 我们怎么设计 + 图」。
