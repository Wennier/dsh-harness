# 工具系统设计

本文按项目迭代阶段整理工具系统，只关注四件事：主流项目怎么做、要解决什么问题、本项目如何设计、当前取舍是什么。

```text
工具调用框架 → 超时与取消 → 并发调度
```

---

基于当前版本，并发调度主链路已经基本接通。

## 已完成

### Registry 并发执行

- `isConcurrencySafe(args)` 并发谓词
- 未声明、非严格 `true`、谓词抛错时默认独占
- `read` 标记可并行
- `write`、`bash` 默认独占
- `prepare` 与 `executePrepared` 分离
- 连续 parallel 分组
- exclusive 独占屏障
- `executeBatch`
- 有界滚动并发池
- 默认最大并发数 10
- 支持 `maxParallelToolCalls` 覆盖
- 结果按原始调用顺序返回

### Agent 已接入 Batch

`agent.ts` 已从逐个 `run()` 改为：

```text
executeBatch
  每个调用真正启动时写入 tool/call
→ 按模型顺序写入 tool/result
```

因此真实聊天链路已经会走批量调度。

### 测试已覆盖

- parallel 确实并发
- exclusive 形成屏障
- 结果保持模型顺序
- 最大并发数生效
- fail-closed 生效

当前验证：68 个测试通过，2 个 M2 测试跳过，无 lint 错误。

## 尚未完成

### 1. 取消后仍会继续后续组

用户在 Batch 执行中取消后，当前工具会收到 signal，但 `executeBatch` 仍会遍历后续组。

需要在每组开始前检查：

```ts
if (opts.signal?.aborted) {
  break;
}
```

同时定义未启动调用应该返回什么状态。

### 2. Agent 取消收尾不完整

Batch 结束后没有再次检查 signal。用户取消后可能继续进入下一 step。

需要补：

```text
写完当前必要结果
→ step/end
→ turn/end('aborted')
→ return
```

模型调用期间的 `AbortError` 测试仍处于跳过状态。

### 3. read 并不真正异步

`readTool` 仍使用 `readFileSync`。虽然被标记为 parallel，但同步 I/O 会阻塞事件循环。

应改用：

```ts
node:fs/promises
```

Registry 的并发测试使用异步假工具，所以证明的是调度器正确，不代表当前真实 read 已获得并发收益。

### 4. 错误结果缺少稳定分类

当前只有：

```ts
{ ok, output }
```

还不能区分：

```text
VALIDATION
TIMEOUT
ABORTED
EXECUTION
```

这会影响 Agent 判断应该继续让模型处理，还是直接结束 turn。

### 5. 一个现有错误语义问题

bash 空命令当前直接返回：

```ts
'Error: 缺少 command 参数'
```

Registry 会把正常返回值记成 `ok:true`。应改为抛异常，或返回结构化失败。

### 6. 路径级并发尚未实现

当前所有 write 都全局独占，尚不支持不同文件并行。后续需要资源键和读写锁。

## 下一步建议

优先顺序：

1. 补 Batch 执行后的取消判断
2. 增加精确 `onDispatch/onResult` 日志回调
3. 将 `readTool` 改为异步读取
4. 补 Agent 层并发与取消测试
5. 增加稳定错误码
6. 最后再考虑路径级资源锁



## 第一阶段：工具调用框架

### 主流项目怎么设计

主流 Agent 框架通常把工具系统分成三层：

1. **工具定义**：用 JSON Schema、Zod 或 Pydantic 同时描述模型可见参数和本地输入类型。
2. **统一执行器**：负责查找工具、校验调用、权限判断、执行和错误归一化。
3. **Agent 循环**：只处理 tool call / tool result，不认识具体工具。

模型侧的 strict structured output 可以减少格式错误，但生产系统仍会在本地重新校验。因为模型输出、协议转换和外部工具都不能成为可信边界。

工具失败通常不会直接终止 Agent。执行器把失败转换成结构化结果送回模型，使模型可以修改参数、换工具或向用户解释失败。

### 要解决的核心问题

#### 工具契约

模型需要名称、描述和参数 Schema；本地还需要执行函数、超时和运行上下文。两部分必须分离，否则 Provider 层会与本地实现耦合。

#### 调用输入校验

完整校验不是一次 JSON Schema 检查，而是一条分层流水线：

```text
原始 arguments
  → 语法校验
  → 结构校验
  → 语义校验与规范化
  → 权限 / 策略校验
  → 执行前置条件
  → dispatch
```

- **语法校验**：JSON 是否完整、能否解析。
- **结构校验**：对象形状、required、字段类型是否符合 Schema。
- **语义校验**：路径是否为空、offset 是否为正整数、command 是否有实际内容。
- **权限校验**：当前用户和会话是否允许访问该路径或执行该命令。
- **前置条件**：文件是否存在、目标文本是否唯一、外部服务是否可用。

Schema 只回答“长得对不对”；语义校验回答“值有没有意义”；权限校验回答“当前是否允许”；前置条件回答“此刻是否还能安全执行”。

#### 结果与错误

工具可能不存在、参数非法、执行失败或被拒绝。如果异常直接向上抛，一次工具失败就会结束整个 turn，模型也无法看到失败原因。

执行器需要同时提供：

- 给程序判断的稳定状态或错误码。
- 给模型阅读的文本结果。

#### 日志与多步循环

真实任务通常需要“观察 → 修改 → 验证”。工具结果必须进入下一步模型上下文，调用过程也必须可回放。

```text
assistant/tool-call
  → tool/call
  → execute
  → tool/result
  → 下一 step 重新 derive
```

`tool/call` 在该调用真正启动时落盘，才能区分“没有派发”和“已经派发但结果未知”。

### 本项目方案

模型可见描述与本地执行能力分开：

```ts
type ToolSpec = {
  name: string;
  description: string;
  parameters: JsonSchema;
};

type Tool = ToolSpec & {
  timeoutMs?: number;
  execute(args, ctx): Promise<string>;
};
```

模块职责：

```text
types.ts      工具契约
schema.ts     结构校验
registry.ts   查找、校验、执行、错误归一化
builtin.ts    read / write / bash
agent.ts      tool call / result 循环
main.ts       注册本次会话允许使用的工具
```

Registry 是唯一执行入口：

```text
按名称查找
  → validate
  → 执行工具
  → { ok, output }
```

当前结构校验支持 object、`string | number | boolean` 和 required。语义规则暂时由具体工具处理；权限层尚未实现。

内置工具：

- `read`：分页读取并添加行号，输出最多 30KB。
- `write`：创建或整体覆盖文件。
- `bash`：执行 `/bin/bash -lc`，限制运行时间和输出大小。

Agent 每一步重新 `session.derive()`，把刚写入的工具结果重新喂给模型；`maxSteps` 防止无限调用。

### 设计取舍与边界

- 手写 Schema 是零依赖学习方案，复杂后应换成 Zod、Ajv 或 Pydantic。
- 未知字段当前不报错，字段拼写错误可能被忽略。
- `ToolRunResult` 只有 `{ ok, output }`，还缺少稳定错误码。
- read/write 可访问工作区外路径，bash 没有审批或沙箱。
- 输出截断仍分散在具体工具中。
- 当前版本适合受信任的本地学习环境，不是生产安全边界。

---

## 第二阶段：工具超时与取消

### 主流项目怎么设计

主流执行器通常同时使用 deadline、AbortSignal 和隔离执行环境：

- deadline 决定一次调用最多等待多久。
- AbortSignal 把用户取消和超时传播到底层 I/O。
- `Promise.race` 让调度器及时返回，但不被视为真正取消。
- 子进程使用 `SIGTERM → SIGKILL`，必要时终止整个进程组。
- 无法协作取消的任务放入 Worker、独立进程或容器。

用户取消和工具超时语义不同：超时通常作为工具失败返回模型；用户取消代表调用方要求结束整个 turn。

### 要解决的核心问题

只使用：

```ts
Promise.race([toolPromise, timeoutPromise]);
```

只能停止等待，底层任务可能仍在运行。只传 AbortSignal 也不够，因为工具可能忽略 signal，导致执行器继续等待。

因此需要两个机制：

```text
Promise.race → 保证调度器及时返回
AbortSignal → 尽量停止底层工作
```

还必须区分三种状态：

1. 派发前取消：工具没有开始。
2. 执行中取消：工具已开始，结果可能未知。
3. 执行超时：达到本次调用 deadline。

### 本项目方案

用户级 controller 由 REPL 持有：

```text
Ctrl-C
  → REPL controller.abort()
  → runTurn opts.signal
  ├─ 模型 fetch
  └─ ToolRegistry
```

每次工具调用创建内部 controller，合并用户取消和工具超时：

```text
parentSignal ─┐
              ├─ internal controller ─ ctx.signal
timeout timer ┘
```

`runWithTimeout` 的流程：

```text
检查是否已取消
  → 转发 parent abort
  → 启动 timer
  → race(execution, aborted)
  → 区分完成、超时、取消和异常
  → 清理 timer 与监听器
```

普通工具默认超时 30 秒，bash 使用 10 秒并把 signal 传给 `execFile`。

### 设计取舍与边界

- 忽略 signal 的异步工具会继续运行，但 Registry 不再等待。
- 同步文件 API 和同步死循环无法被 signal 中断。
- bash 目前只保证终止直接子进程，不保证清理孙进程。
- `runTurn` 尚未完整处理模型调用期间的 AbortError 和 interrupted 消息落盘。
- 取消、超时和普通失败还没有稳定错误码。
- 已派发但结果未知的副作用工具不能自动重试。

---

## 第三阶段：工具并发调度

### 主流项目怎么设计

模型 API 只返回多个 tool call，并不负责本地并发安全。Agent Runtime 通常采用两类方案：

**轻量方案**

- 工具声明只读、可并行或独占。
- 明确安全才并行，未知情况默认独占。
- 独占调用作为屏障，切开前后的并行组。
- 使用有界并发池，结果按模型调用顺序提交。

DSH 使用 `isConcurrencySafe(args)` 做保守分类，并用独占屏障和有界滚动池调度。

**成熟方案**

- 工具声明访问的资源键和 read/write 模式。
- 调度器使用资源锁解决文件、数据库记录或外部账户冲突。
- 配合幂等键、取消和重试策略管理副作用。

### 要解决的核心问题

全部串行会浪费多个独立只读调用的等待时间；无条件 `Promise.all` 又会导致 write/write、read/write 或 bash 副作用竞态。

并发完成顺序也不稳定。如果按完成顺序写日志，相同输入会产生不同回放。

### 本项目方案

当前采用 DSH 风格的保守并发模型：

```ts
isConcurrencySafe?: (args) => boolean;
```

```text
返回 true                       → parallel
未声明、返回非 true、判断抛错    → exclusive
```

工具策略：

```text
read  → parallel
write → exclusive
bash  → exclusive
```

完整调度流程：

```text
ToolCall[]
  → prepare：查找、验参、判断执行模式
  → buildGroups：连续 parallel 合并，exclusive 单独成组
  → executeBatch：执行组之间串行
  → runPool：parallel 组内有界并发
  → 按原始 index 返回 ToolRunResult[]
```

设计要点：

- `prepare` 与 `executePrepared` 分离，查找和验参只做一次。
- 连续 parallel 调用组成并行组；每个 exclusive 调用都是独占屏障。
- 组之间严格串行，保证独占调用不会与前后工具重叠。
- parallel 组进入滚动并发池，默认最多同时执行 10 个，可通过 `maxParallelToolCalls` 调整。
- 任一 worker 空闲后立即领取下一项，避免固定分块等待最慢任务。
- 结果按调用原始 index 保存，因此完成顺序不同也不会改变返回顺序。

Agent 已从逐个 `run()` 改为一次 `executeBatch()`：

```text
批量调度执行，每个调用真正启动时写入 tool/call
  → 按模型顺序写入 tool/result
```

当前测试已经覆盖并行重叠、独占屏障、结果保序和最大并发数。

### 设计取舍与边界

当前方案选择“确定性优先”：

- 只有严格返回 `true` 才允许并行，未声明、返回非 true 或谓词抛错都按独占处理。
- Agent 按模型顺序提交结果，而不是按实际完成顺序提交，保证日志和回放稳定。
- `tool/call` 在 `onDispatch` 时落盘，表示该调用已经真正启动。`tool/result` 仍在 batch 结束后按模型顺序写入。

`isConcurrencySafe(args)` 只能判断单次调用，不能表达：

```text
write(a.ts) + write(b.ts) → 可并行
write(a.ts) + write(a.ts) → 必须串行
```

因此第一版让所有 write 独占。需要路径级并发时，再升级为规范化资源键和读写锁：

```text
read/read 同一资源   → 可并行
read/write 同一资源  → 冲突
write/write 同一资源 → 冲突
不同资源             → 可并行
bash                 → 全局独占
```

尚未完成：

- 用户取消后，`executeBatch` 仍可能遍历后续组；应停止派发尚未开始的调用。
- `readTool` 仍使用同步文件 API，虽然被标记为 parallel，但真实文件读取不会有效重叠。
- 精确派发日志需要 `onDispatch` / `onResult` 回调，在每个执行组实际开始和完成时记录。
- 当前只有进程内并发，不处理跨进程锁、外部服务配额和分布式资源冲突。

---

三阶段的演进原则：

```text
先保证调用正确、失败可见、日志可回放
  → 再保证任务可超时、用户可取消
  → 最后在副作用语义稳定后增加并发
```
---
# 异常及处理方案
这里要先把两类结果分开。一类是真正抛出的异常，另一类是模型正常返回的结束原因。当前 `runTurn` 对它们的处理完全不同。

## 当前会遇到的情况

| 情况 | 来源 | 当前处理 |
|---|---|---|
| `AbortError` / `signal.aborted` | 用户按 Ctrl-C，或请求被主动取消 | 写 `turn/end('aborted')`，正常返回，不抛错 |
| `LlmError` | 网络、认证、限流、上下文超限、服务端错误 | 写 `error` 和 `turn/end('error')`，再抛给调用方 |
| `content_filter` | 模型正常返回，但内容触发安全策略 | 保留已生成内容，写 `turn/end('blocked')` |
| `length` | 单次输出达到 token 上限 | 保存当前段并继续下一步；达到步数上限则 `max-tokens` |
| 工具执行失败 | 参数错误、命令失败、工具超时 | 写成 `tool/result { ok:false }`，turn 继续 |
| 工具调用死循环 | 一直返回工具调用 | 达到 `maxSteps` 后写 `turn/end('max-steps')` |

## 什么时候出现

**取消**发生在四个位置：调用模型前、模型请求过程中、模型返回后派发工具前、工具执行过程中。无论在哪一处发现，都应该结束整个 turn，而不是继续下一 step。

**模型异常**只来自 `complete()`。它表示请求本身失败，模型没有给出合法结果，例如：

```text
NETWORK          连不上或连接中断
AUTH             API Key 错误
RATE_LIMIT       触发限流
CONTEXT_OVERFLOW 上下文超限
SERVER           服务端 5xx
BAD_REQUEST      请求历史不合法
```

**`content_filter` 和 `length` 不是异常。** 请求成功返回了 `StreamResult`，只是 `finishReason` 不同。

**工具失败也不是 turn 级异常。** Registry 已经把它转换成结果，模型下一步仍可以修正参数或换工具。

## 当前处理原则

```text
用户取消     → 正常结束，不抛错
模型请求失败 → 先落盘，再抛给 UI
安全过滤     → 正常结束为 blocked
输出截断     → 保存后继续
工具失败     → 返回给模型，不结束 turn
无限工具调用 → max-steps 强制结束
```

核心不变量是：每个 turn 最终只有一个 `turn/end`；用户取消不当成系统错误；模型错误必须先记录再抛出。

## 重试策略

工具重试和模型请求重试解决的都是瞬时故障，但风险不同。工具可能已经改过外部状态，模型请求在成功返回前没有本地副作用，却会发生重复生成和重复计费。

自动重试都放在各自的执行器内部，使用同一份参数，有限次数，指数退避加抖动，等待期间遵守 `AbortSignal`。用户取消不进入重试。`runTurn` 只看到最终结果。

### 工具重试

工具失败多数不是瞬时故障。参数错误、权限拒绝、命令非 0、测试失败，原样再执行一次结果不变。这些要写成 `tool/result` 交给模型，由模型改参数或换工具。那是新的一步，受 `maxSteps` 和重复调用检测约束，不是 harness 偷偷重放。

自动重试只覆盖「可以确定没有生效，并且再执行一次不会造成第二次副作用」：

| 结果状态 | 例子 | 处理 |
|---|---|---|
| 确定没开始 | 派发前就取消、连接还没建立 | 可以自动重试 |
| 确定没生效，且工具幂等 | `read` 读到一半连接断开 | 同一参数、最多 2–3 次、退避后重试 |
| 服务端能去重 | 带幂等键的 HTTP 写入 | 用原来的键重试 |
| 已经开始，结果未知 | 超时、取消、崩溃时已有 `tool/call` 没有 `tool/result` | 不自动重试，记成 outcome unknown |
| 确定失败 | 参数非法、权限拒绝、命令非 0 | 把错误交给模型 |

已派发但结果未知是最危险的状态。`write` 或 `bash` 可能已经改完文件，只是结果没写回日志。再跑一次就会改第二遍。主流运行时把这种情况交给模型先查看外部状态。权限拒绝也不自动重试，而是再向用户申请一次批准。

当前实现没有这层自动重试。工具失败一律变成 `ok: false` 的结果，模型可以在下一步再调用。

### 模型请求重试

模型请求重试放在 `streamChat` 里，不要放进 `runTurn` 的 step 循环。同一次 step 用同一份 `messages` 再发。中间失败的尝试不写 `assistant/message`，也不增加 step。loop 要么拿到 `StreamResult`，要么拿到最后一次 `LlmError`。

它解决的是供应商短暂不可用。断线、429、502 过几秒再发，经常就能成功。认证错误和非法请求再发也不会变对。

| 错误 | 处理 |
|---|---|
| 连接失败、超时，且还没有任何 token | 退避后用同一请求再发 |
| 429 | 遵守 `Retry-After`，没有则指数退避 |
| 500、502、503、529 | 最多 2–3 次，然后失败 |
| 401、403 | 不重试 |
| 400，历史或参数不合法 | 不重试 |
| `CONTEXT_OVERFLOW` | 不进这层重试；先压缩，再发一次更短的请求 |
| `content_filter` | 请求已经成功，不重试 |
| 用户取消 | 停止剩余次数，结束为 `aborted` |
| 流里已经吐出 token 之后断开 | 不再静默重发 |

最后一行是流式请求的分界。一个 token 都还没到，重发对界面没有影响。已经通过 `onDelta` 显示过文字再重发，界面会接出第二段，费用也会记两次。OpenAI 和 Anthropic 的 SDK 都在响应还没开始消费时自动重试，默认大约 2 次，并遵守 `Retry-After`。流已经开始之后的中断抛给调用方。

当前 `LlmError.retryable` 对 `NETWORK`、`RATE_LIMIT`、`SERVER` 为真，表示原样再发可能成功。`streamChat` 仍然失败即抛，`runTurn` 记 `error` 后结束 turn。自动重试循环还没做。

## 主流项目怎么处理

主流 Agent 框架通常也把结果分成三层：

1. **请求失败**：网络、认证、限流、服务端错误。可重试的错误由执行器按退避策略重试；认证和非法请求直接失败。
2. **正常结束原因**：`stop`、`tool_calls`、`length`、`content_filter`。它们不是异常，而是状态机分支。
3. **工具失败**：参数、权限、超时和执行错误都变成 tool result，让模型自行处理。

取消通常使用 `AbortSignal` 贯穿模型请求和工具执行，并视为正常终止。LangChain、Vercel AI SDK 和 OpenAI SDK 都会保留已生成内容，再返回取消或中断状态。

`length` 在生产系统中通常自动续写，但会设置最大续写次数。`content_filter` 会停止当前 turn，而不是重试。上下文超限则进入压缩流程，不与普通服务器错误混在一起。

当前实现已经覆盖了主要收尾分支。还没有做的是可重试错误的自动重试、上下文超限后的压缩，以及流式输出中途取消时保存已显示内容。


# 如何防止死循环
主流项目把死循环分成两种，处理方式不同。一种是工具内部停不下来，一种是模型不停地调用工具。

## 工具内部死循环

例如 `while true; do :; done`，或者一段不看取消信号的同步代码。只在调度器里 `Promise.race` 不够：计时器能让 Agent 不再等待，同一线程里的死循环仍占着进程。取消信号也到不了它。

主流做法是让这段代码跑在 Agent 外面，超时后由外部杀掉：

- **独立进程或 Worker。** 命令放进子进程，不可信代码放进 `worker_threads`。超时后对进程组先 `SIGTERM`，短时间不退再 `SIGKILL`。Worker 则调用 `terminate()`。杀的是外面的执行体，Agent 主线程还在。
- **壁钟时间上限。** 每次工具调用都有 deadline，例如 bash 10 秒。到点就杀，结果记成超时，不把「可能已经执行了一半」的调用自动重试。
- **资源上限。** 沙箱里再用 cgroup、容器或 `ulimit` 限制 CPU、内存和输出大小。死循环如果还在疯狂打印，会先被输出上限截断，而不是撑满内存。
- **不在主线程跑不可信循环。** 同步死循环如果直接跑在 Agent 进程里，连超时计时器都转不动。所以 `read` / `write` 这种短操作可以留在进程内，shell 和任意代码必须隔离。

当前项目的 bash 有 10 秒超时，并能杀掉直接子进程。同步文件工具和孙进程仍不在这套隔离里。

## 模型不停调用工具

模型每次都正常返回，只是永远给出下一个工具调用，或者反复用同一组参数调用同一个工具。单次工具超时拦不住它。

主流运行时会加几道彼此独立的上限：

- **最大步数。** 一次 turn 最多多少步。这里的 `MAX_STEPS` 就是这道上限，用尽后结束为 `max-steps`。LangGraph 的 `recursion_limit`、OpenAI Agents SDK 的 `max_turns` 是同一类。
- **重复调用检测。** 连续几次工具名和参数都相同，就停止并告诉模型「你在重复」。只靠最大步数会把配额全部耗在同一个错误上。
- **整轮预算。** 除了步数，还有整轮的墙钟时间、token 和费用上限。某一步没超时，整轮仍可能因为总预算停止。
- **错误不再自动重试。** 同一种工具失败连续出现若干次后停止再试，把错误交回用户，而不是让模型无限改参数重来。