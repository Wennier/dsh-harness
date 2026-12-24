# 日志事件是怎么工作的

> **方案定位：少数派（M0 级别）。** 主流是「完整历史 + messages 数组」两份状态；
> 我们采用「单一 append-only 日志 + 投影」，与 DSH、OpenHands SDK 同类。详见第 7 节。
>
> 这份文档解释 `mini-harness/src/` 里 `types.ts` / `journal.ts` / `session.ts` 三份代码。
> 目标：你读完之后，能指着任意一行日志说出"它会不会进模型上下文、为什么"。
>
> 正文使用代码和 DSH 里的**官方术语**（surface、投影、replace、log-only……），
> 因为这些词你在源码、issue、别人的文章里都会反复遇到，换掉反而对不上号。
> 看不懂时先回第 1 节查表。每个术语第一次出现处，也会带一句人话注解。

---

## 0. 一句话

**一个会话就是一个 `.jsonl` 文件**：每行一条事件，append-only —— 只往后加，从不改前面的行。

要跟模型说话时，程序把整个文件从头读一遍，当场**投影**（project / derive，意思是：
按固定规则从日志算出当前视图）出"模型现在该看到哪些消息"。

压缩上下文时**不删除**任何东西，只在文件末尾追加一条 `replace` 事件，
内容是："第 3 到第 15 条已经被这段摘要代替了，别再发给模型。"

就这三句话。下面全是它的后果。

---

## 1. 术语表

先扫一眼，不用背。读正文卡住时回来查。

| 官方术语                                    | 人话                                    | 代码位置                                    |
| --------------------------------------- | ------------------------------------- | --------------------------------------- |
| **surface 事件**                          | 会进模型上下文的事件                            | `types.ts:54`                           |
| **log-only 事件**                         | 只记录、不发送的事件（回放/审计用）                    | `types.ts:90`                           |
| **surfaceOp**                           | 每条事件上的"处置标记"，三态：append / replace / 没有 | `types.ts:40`                           |
| `surfaceOp: 'append'`                   | 正常往对话里加一条                             | —                                       |
| `surfaceOp: {op:'replace', start, end}` | 盖住旧的 [start, end]，用我代替                | —                                       |
| **replace / 遮蔽**                        | 不删原文，只声明"这段不再发给模型"                    | `collectCoverage()`                     |
| **投影（project / derive）**                | 按规则从日志算出当前视图                          | `projectSurface()` / `Session.derive()` |
| **positionOf**                          | 这条事件在**对话**里的位置（≠ 它在**文件**里的位置）       | `session.ts:189`                        |
| **产生式（generated）** 视图                   | 即"投影结果"，相对"原始日志"而言                    | `replay()` 是日志视图，`derive()` 是产生视图       |
| **append-only**                         | 只往后加，不改前面的行                           | `journal.ts`                            |
| **闭区间**                                 | `start` 和 `end` 本身也算在内                | `collectCoverage()`                     |
| **compaction（压缩）**                      | 用一段摘要替换掉一段历史，以省 context               | `compaction/summary` 事件                 |
| **fold**                                | 顺着事件一条条累加出某个状态（DSH 用它算 surface）       | DSH `foldSurface`                       |

一个记忆法：**日志是"事实"，投影是"看法"。** 事实只有一份，看法可以有很多种
（给模型的、给人回放的、给审计的），随时现算。

---

## 2. 先看一个真实会话

这是 `sessions/20261127-062245-64cf.jsonl` 的回放（`node src/main.ts replay <id>`）：

```
#0001 · session created  cwd=.../mini-harness  model=deepseek-chat
#0002 · --- turn 1 start ---
#0003 ▸ user  「把 package.json 里的 version 改成 0.2.0，然后跑一下测试」
#0004 ▸ assistant  11 字 · 2 个工具调用  · 1200+86 tok  「我先看一下这两个文件。」
#0005 ·   call read({"path":"package.json"})
#0006 ·   call read({"path":"test/session.test.ts"})
#0007 ▸ ✓ result  { "name": "mini-harness", "version": "0.1.0" }
#0008 ▸ ✓ result  import { test } from "node:test"; ...
#0009 ▸ assistant  16 字 · 1 个工具调用  · 1800+62 tok  「找到了，改一下 version。」
#0010 ·   call edit({"path":"package.json"})
#0011 ▸ ✓ result  已修改 1 处
#0012 ▸ assistant  10 字 · 1 个工具调用  · 2100+40 tok  「改好了，现在跑测试。」
#0013 ·   call bash({"command":"node --test"})
#0014 ▸ ✓ result  # tests 19 # pass 19 # fail 0
#0015 ▸ assistant  29 字 · 0 个工具调用  · 2300+28 tok  「19 个测试全部通过，version 已改成 0.2.0。」
#0016 · --- turn 1 end (completed) ---
#0017 · --- turn 2 start ---
#0018 ▸ user  「再帮我加一个 TODO 列表工具」
#0019 ▸ assistant  15 字 · 1 个工具调用  · 2500+18 tok  (interrupted)  「好，先看看 tools 目录…」
#0020 ▸ ✗ result  Error: aborted before dispatch
#0021 · --- turn 2 end (aborted) ---
#0022 ◆ compaction  遮蔽 #3..#15  2400→180 tok  「用户要求把 package.json 的 version 改成 0.2.0 并跑测试…」
```

左列是 `seq`，即事件编号，从 1 开始，永不复用。
中间那个符号是**标记**，只有三种，先记住它：

| 标记 | 含义 | 进不进模型上下文 |
|---|---|---|
| `·` | log-only 事件 | 不进 |
| `▸` | surface 事件，append | 进 |
| `◆` | surface 事件，replace | 进（但它代表的内容不是它自己） |

注意 `#0022`：它在文件里是**最后**一条，但它代表的是 `#3..#15` 那一段内容。
这个"位置错位"是整套设计里最反直觉的一点，第 5 节专门讲。

---

## 3. 为什么不直接存一个 messages 数组

绝大多数人第一次写 agent 都这么存：

```jsonc
// 内存里
messages = [
  { role: 'user', content: '把 version 改成 0.2.0' },
  { role: 'assistant', content: '我先看一下', tool_calls: [...] },
  { role: 'tool', content: '{ "version": "0.1.0" }' },
  ...
]
// 每轮结束，JSON.stringify(messages) 覆盖写盘
```

能跑。但四个需求一上来就撑不住：

**① 压缩之后想反悔。** 数组存法里，压缩 = 把前 15 条换成一条摘要，原文就没了。
可实际上你经常需要：看看当时模型到底读了什么文件、把压缩阈值调大重来一次、
或者怀疑是摘要写坏了导致后面胡言乱语。原文一删，这些全做不了。
用 `replace` 就都能做：原文一直在，换个规则重新投影即可。

**② 中断时要表达"半截"。** 用户在模型输出到一半时按了 Ctrl-C。
已经显示在屏幕上的那半句话不能丢（用户看见了），但它又不是一条完整的回复。
数组里只有"整条消息"，没有地方放这种中间状态；日志里可以加一条 `assistant/stream`。

**③ 出事了要复盘。** 工具调用发出去了、进程崩了、结果没回来。
第二天你想知道"到底发过没有"——如果日志里只有"工具结果"这一类记录，
"没有结果"和"没有调用"就分不清了，而这两种情况的处理方式完全相反。

**④ 同一个会话，不同的人要看不同的东西。** 模型只需要看对话（`derive()`）；
你要看的是完整时间线（`replay()`）；审计要的是"当时到底喂了什么"（按当时规则重投影）。
一份数组只能服务一个视图 —— 这正是"事实 / 看法"分离的理由。

代价也说清楚：每次启动要读全文件（会话大了会慢，所以后面要加索引）；
文件只增不减（所以要有归档）；代码多了一层转换（就是 `derive()`）。

---

## 4. 一条事件长什么样

打开 `sessions/*.jsonl`，每行是一个 JSON 对象。共同部分只有两个字段：

```jsonc
{ "seq": 3, "ts": "2026-11-27T06:22:45.123Z", ...其余字段 }
```

- `seq`：编号，由 `Journal.append()` 自动分配，等于"当前最大编号 + 1"。
- `ts`：写入时刻，UTC 的 ISO 字符串。**存 UTC、显示时转本地**，否则回放里全是差 8 小时的时间。

除这两个之外，每条事件还有 `type`、`data`，以及决定性的 `surfaceOp`。

### `surfaceOp` 决定一切

```ts
type SurfaceOp = 'append' | { op: 'replace'; start: Seq; end: Seq };
// 第三种是：这个字段根本不存在
```

| `surfaceOp` | 人话 | 效果 |
|---|---|---|
| `'append'` | 正常说了一句话 | 进模型上下文 |
| `{ op:'replace', start:3, end:15 }` | 把第 3~15 条盖住，用我代替 | 自己进，被它覆盖的不进 |
| 没有这个字段 | 只是内部记录（log-only） | 不进 |

代码里用类型强制了这件事（`src/types.ts:54` 与 `:90`）：
surface 事件类型**必须**写 `surfaceOp`，忘了处理遮蔽就编译不过；
log-only 事件类型写成 `surfaceOp?: undefined`，想误填也填不进去。

---

## 5. 遮蔽（replace）：为什么不删，而是"盖住"

`replace` 的行为是：

> 不修改任何已有事件，只追加一条新事件，声明"我覆盖某段编号"。

第 22 条就是这么一个东西：

```jsonc
{
  "seq": 22,
  "type": "compaction/summary",
  "surfaceOp": { "op": "replace", "start": 3, "end": 15 },
  "data": { "summary": "用户要求把 version 改成 0.2.0 并跑测试。已读取…", "covered": [3,15], ... }
}
```

四条规则，全在 `collectCoverage()` 里实现：

1. **区间是闭区间。** `start` 和 `end` 自己也算被盖。`3..15` 盖 13 条，不是 12 条。

   这是最容易写错的地方（差一条，症状极其隐蔽：模型会看到半句被截断的话）。
2. **只有** `replace` **才盖别人。** `'append'` 谁也不盖。
3. **后写的赢。** 同一段被盖两次，以最后一次为准。`Map.set` 天然就是这个语义。
4. **用** `seq` **当键，不用数组下标。** 一旦用 `splice` 真删元素，

   后面的区间引用就全错位了 —— 压缩两次之后就乱了。`seq` 永不变，位置永远稳定。

**为什么不删？** 因为"删"是单向的，而"盖"是可逆的：

- 想看原文：读日志，它还在。
- 想换一种压缩方式重来：加一条新的 replace 覆盖同一段即可。
- 怀疑摘要写坏了：再压一次，把这条摘要也盖掉。
- 审计"当时喂了什么"：按当时的规则重投影一遍就是。

代价是文件只增不减，所以 DSH 有归档机制，我们第一周先不管。

---

## 6. 投影（derive）：算出"模型现在看到什么"

这三步就是 `Session.derive()` 的全部内容（`src/session.ts:113`），一行调用链：

```ts
derive() {
  return toProviderMessages(projectSurface(this.events()));
}
```

拆开看：

```
全部事件（日志 = 事实）
  │  projectSurface()  第 1、2 步：挑出可见的，并且排好顺序
  ▼
可见的 surface 事件（有序）
  │  toProviderMessages()  第 3 步：翻译成 provider 认识的消息格式
  ▼
[{role:'user',...}, {role:'assistant',...}, ...]（视图 = 看法）
```

### 第 1 步：去掉 log-only 的

`surfaceOp` 不存在的，全部扔掉：`session/created`、`turn/start`、`step/start`、
`tool/call`、`assistant/stream`、`error`……

### 第 2 步：去掉被盖住的

用 `collectCoverage()` 得到一张表：`{ 3→22, 4→22, …, 15→22 }`，
再把这些 `seq` 从候选里去掉。注意**盖人的那一条要留下**，它自己就是新内容。

### 第 3 步：排序 —— 这一步有坑

直觉上应该按 `seq` 排，因为日志本来就是按时间写的。但第 22 条是反例：

| | 日志顺序 | 投影后的顺序 |
|---|---|---|
| 第 3 条 | user「把 version 改成 0.2.0」 | — 被盖住 |
| … | … | — 被盖住 |
| 第 15 条 | assistant「已经改成 0.2.0 了」 | — 被盖住 |
| 第 22 条 | 摘要（seq 最大） | **排在最前面**，它是第 3~15 条的替身 |
| 第 18 条 | user「再加一个 TODO 工具」 | 排第二 |

如果按 `seq` 排，模型先读到的是"用户要求把 version 改成 0.2.0 并跑测试"这条
**总结**，然后才是"再加一个 TODO 工具"。这个例子里看着还行。但如果第 18 条之后
又有 20 轮对话，而摘要被排到了所有对话**后面**，模型就会先看到最近 20 轮的细节、
再看到"前面那些事我总结一下" —— 时间线直接颠倒，它会以为总结里的事发生在
最近这 20 轮之后。

所以排序键不是 `seq`，是"这条内容在对话里的位置"：

```ts
positionOf(e) = (surfaceOp 是 replace) ? surfaceOp.start : e.seq
```

- 正常事件：位置就是自己的 `seq`。
- replace 事件：位置是**它盖住的那段的起点**。

`positionOf()` 已经在 `src/session.ts:189` 写好了，附了注释。
`projectSurface()` 里你只需要用它当排序键，再在位置相同时按 `seq` 升序兜底。

### 投影的产物：`toProviderMessages`

拿第 2 节那个会话跑一遍，得到 4 条消息：

```jsonc
[
  { role: 'user',      content: '<compacted_history>\n用户要求把 version 改成…\n</compacted_history>' },
  { role: 'user',      content: '再帮我加一个 TODO 列表工具' },
  { role: 'assistant', content: '好，先看看 tools 目录…', toolCalls: [ … ] },
  { role: 'tool',      toolCallId: '…', content: 'Error: aborted before dispatch' }
]
```

三个细节：

1. **摘要被包成一条 user 消息。** 大多数 provider 协议里历史只有 user / assistant / tool

   三种角色，没有"系统摘要"这个位置。用 `<compacted_history>` 标签包起来，
    是告诉模型"这是别人替你总结的，不是用户刚说的话"—— 不加标签，
    模型容易把它当成新指令去执行。
2. **空 assistant 消息被跳过。** 连接刚建立就被中断时会产生一条既没文字也没调用的

   assistant 消息，provider 通常会直接报 400。
3. **中断的消息仍然保留**（带 `interrupted: true`）。用户已经看见的内容不能凭空消失，

   否则下一轮模型会认为"我刚才什么都没说"，然后重复一遍。

---

## 7. 这套方案在行业里算什么位置

> **方案定位：少数派。** 主流是「两份状态」——一份完整历史存起来，一份 messages 数组发给模型；
> 压缩就是裁剪要发的那份，库里的原文不动。我们和 DSH 走的是「一份日志 + 现算视图」。

### 四种做法

| | 做法 | 谁在用 | 压缩时怎么做 | 原文在哪 | 实现成本 |
|---|---|---|---|---|---|
| **A** | 只存 messages 数组，压缩直接覆盖 | 小项目、demo、大多数教程 | 数组里换成摘要，整份写回 | **没了** | 最低 |
| **B** | messages 数组 + 另存完整历史 | 大多数：LangChain/LangGraph 系、多数聊天产品、不少开源 agent | 只裁剪要发的那份 | 数据库/文件里 | 低（但要维护两份状态一致） |
| **C** | 单一 append-only 事件流，投影出视图 | 少数：[DSH](../../docs/dsh-architecture.md)、[OpenHands SDK](https://docs.openhands.dev/sdk/arch/condenser)（事件流 + Condenser 派生 View）、本项目 | 追加一条取代/压缩事件，投影时跳过被盖的 | 日志里，**永远是原文** | 高（多一层，且有 positionOf 这类反直觉规则） |
| **D** | 会话状态放服务端 | OpenAI Responses API 的 `previous_response_id`、Assistants threads | 服务端自己裁 | 服务端 | 最低（但不可审计、换不了供应商） |

**B 和 C 的真正区别不是"丢不丢数据"**（B 只要另存就不丢），而是：

- B 要维护**两份状态**，并且保证"我发给模型的"和"我存下的"对得上。时间一长，
  两份会漂移——最常见的事故是"回放出来的对话和当时模型看到的不是同一份"。
- C 只有**一份事实**，视图现算。代价是每次都要算，且规则必须自洽。

### 我们为什么选 C

1. **C 能表达 B 表达不了的状态。** "中断时已显示半句话"（`assistant/stream`）、
   "调用已派发但结果未知"（`tool/call` 有了、`tool/result` 没有）——这两个是 agent
   特有的状态，不是聊天应用特有的。B 的 messages 数组里没有位置放它们。
2. **压缩可逆。** 阈值调大重来、怀疑摘要写坏了再压一次、审计"当时到底喂了什么"，
   在 C 里都是"换个规则重投影"，在 A 里做不了，在 B 里要改库。
3. **学习价值最高。** 用 B 你永远不会遇到"排序键不能是 `seq`"这种问题，而它恰恰是
   harness 最容易埋雷的地方。既然目标是学内核，就该选那个把问题暴露出来的方案。
4. **诚实的理由：** 我们选 C，不是因为它更优，是因为 DSH 用它、而我们在学 DSH。
   如果目标是三周内上线一个产品，我会先建议 B。

### C 带来的具体问题（不是抽象代价）

- **`list` 会变慢**：没有索引，几百个会话后要把每个文件全读一遍才知道有几条。
- **规则必须自洽**：`positionOf`、闭区间、后写赢——任何一条写错，症状都出现在很远的地方
  （通常是"模型开始胡言乱语"，而不是报错）。
- **文件只增不减**：要配归档，否则磁盘会慢慢吃掉。
- **没有增量缓存**：每次全量重算，长会话会卡。

### 什么时候该选 B 而不是 C

一句话判断：**你需不需要区分"没发生"和"发生了但没结果"？**

- 不需要（普通聊天、问答机器人）→ 选 B，省一半代码。
- 需要（会调工具、会改文件的 agent）→ C 的额外成本是值得付的。

---

## 8. 哪些事件是 log-only，为什么还要记

| 事件 | 为什么不进上下文 | 记它是为了什么 |
|---|---|---|
| `turn/start` `turn/end` | 模型不需要知道"这是第几轮" | 恢复时判断上一轮是正常结束还是崩了（`reason`） |
| `step/start` `step/end` | 同上，一次用户请求会拆成多步 | 调试"它在第几步开始跑偏" |
| `tool/call` | 模型自己发的调用，它记得 | **关键**：区分"没调用"和"调用了但结果丢了" |
| `assistant/stream` | 流式草稿，还没定稿 | 进程崩了之后，能知道用户已经看到多少 |
| `error` | 内部错误 | 复盘、统计失败率 |
| `session/created` | 元信息 | 找会话、知道 cwd 和模型 |

`tool/call` 这条最值得说。只用"工具结果"一种事件时，有两种情况长得一模一样：
"模型没要求调用" 和 "调用了、进程崩了、结果丢了"。前者应该继续；
后者如果重试同一个操作，可能会把文件改两遍。分开记，才能区分处理：

- 有 `tool/call`、没有 `tool/result` → 结果未知（DSH 叫 `TOOL_OUTCOME_UNKNOWN`），
需要向用户确认，不能自动重试。
- 两个都没有 → 从没发生（`ABORTED_BEFORE_DISPATCH`），安全。

---

## 9. 写盘的三个细节

`journal.ts` 只有 89 行，但每一条都有原因。

**① 同步写。** `appendFileSync`，写完才返回。理由是：一条事件没落盘就等于没发生。
如果攒一批再写，内存里的历史和磁盘上的历史就会分叉 —— 崩一次，模型看到过的东西
就再也拼不回来了。性能上，一条几 KB，一次写微秒级，这个场景不值得优化。

**② 坏行跳过，不整体失败。** 逐行 `JSON.parse`，解析失败就把行号记进 `badLines`，
继续读下一行。磁盘满、断电、两个进程同时写，都可能造成半行 JSON。
"整个会话打不开"比"丢了最后一条"严重得多。

**③** `seq` **必须严格递增。** 读到 `seq` 不大于前一条的行，也当坏行处理。
否则 `positionOf` 和排序的假设全崩，而且报错会出现在很远的地方，极难定位。

---

## 10. 这一层的代价（诚实清单）

- **文件线性增长。** 没有索引，`Session.list()` 要把每个文件全读一遍。
几百个会话之后 `list` 会明显变慢 —— 到时候加一个小索引文件（只存 id/时间/条数）。
- **只支持单进程写。** 没有文件锁。两个进程同时写同一个会话，`seq` 会撞。（第一周不管。）
- `system` **提示词没进日志。** 每次由代码重算，所以"改提示词后，历史会话看到的是新提示词"。
DSH 把提示词也当成 surface 事件存，能完整回放"当时喂了什么"。我们的简化在调提示词时
会让你误判 A/B 效果 —— 知道这个坑，别拿旧会话比较新旧提示词就行。
- `derive()` **每次全量重投影。** 会话长到几万条时会明显卡。DSH 做了增量缓存
（`deriveMessages` 的缓存），我们第一周不做，等测出问题再说 —— 但你现在就该知道
它会在哪里出问题。

---

## 11. 现在去做什么（已完成）

打开 `src/session.ts`，两个 `throw` 就是待办：

- `collectCoverage()`（第 147 行）—— 第 5 节的四条规则。
- `projectSurface()`（第 172 行）—— 第 6 节的三步。

验收标准写在 `test/session.test.ts` 里，跑 `node --test`。
四个关于 `projectSurface` 的测试里，最后一个（"摘要排在它遮蔽区间的起点"）
就是唯一的坑。如果你写成了按 `seq` 排，它会红。

跑通之后 `node src/main.ts show 20261127-062245-64cf` 应该输出第 6 节末尾那 4 条消息。

## 12. 为什么不用 AG-UI 协议的格式

[AG-UI](https://docs.ag-ui.com/concepts/architecture) 是 agent 后端和前端之间的标准事件协议：run 级别有 `RUN_STARTED` / `RUN_FINISHED`，文本有 `TEXT_MESSAGE_START` / `CONTENT` / `END`，工具调用有 `TOOL_CALL_START` / `ARGS` / `END` / `RESULT`，状态同步有 `STATE_SNAPSHOT` / `STATE_DELTA` / `MESSAGES_SNAPSHOT`。名字和我们的 `assistant/message`、`tool/result` 很像，所以这个问题很自然。

**它们不在同一层。** AG-UI 是**传输协议**：客户端发 `RunAgentInput(threadId, runId)`，服务端回一串事件，用来把 agent 的进度渲染到界面上。我们的 `SurfaceEvent` 是**本地持久化格式**：一个进程、一个 jsonl 文件、要求能回放、能遮蔽、能二次压缩。前者面向"屏幕刷新"，后者面向"审计与重算"。

具体到四个不能互换的地方：

1. **AG-UI 没有"遮蔽一段历史"的原语。** 它同步状态靠 `MESSAGES_SNAPSHOT`（整份消息重发）或 `STATE_DELTA`（对共享状态打补丁）。我们的压缩需要的是"在 seq 空间里把 X..Y 摘掉、换成一个摘要节点"——这正是 §5 的 replace。用 snapshot 表达压缩，每次压缩都要复制整份历史，且**看不到被压缩掉的是什么**。
2. **它的事件粒度是 delta，不是消息。** `TEXT_MESSAGE_CONTENT` 每个 token 一条。那种东西适合渲染，不适合落盘：一次 3000 token 的回复会变成 3000 行日志。
3. **它没有 log-only 事件。** 我们的 `tool/call`（已派发、结果还没回来）、`turn/start`、`step/start` 是"已派发但结果未知"能成立的前提。AG-UI 的 `TOOL_CALL_START` 是给 UI 画进度条的，run 结束就结束，没有"这次 run 崩了、上次调用还悬着"的可持久表达。
4. **它的生命周期单位是 run，我们是 turn/step。** 一个会话里多个 run 之间的历史，AG-UI 交给客户端自己拼（`threadId` 只是标签）；我们的 seq 是全局单调的，跨 turn 连续。

**那如果以后要做 Web UI 呢？** 恰恰应该用它——在**边缘**做一层适配：`derive()` 得到 messages，再翻译成 `RUN_STARTED` → `TEXT_MESSAGE_*` → `TOOL_CALL_*` → `RUN_FINISHED`；全量重连时发一次 `MESSAGES_SNAPSHOT`。这正好是"一份事实、多种视图"的用处：AG-UI 是我们的一个投影结果，不是我们的存储格式。

**代价（诚实版）**：CopilotKit 之类现成前端接不进来，多前端场景要多写一层适配；好处是核心不被别人的协议版本绑住。如果这是个产品、第一版就要 React 界面，我会"内部用这套日志 + 对外说 AG-UI"，而不是二选一。

