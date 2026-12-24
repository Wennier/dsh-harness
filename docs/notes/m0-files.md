# M0 第 2 步：每个文件是干什么的

> 这份文件回答一个问题：**`src/llm/` 下面这几个东西，为什么长这样、各自负责什么。**
> 它比注释长、比源码短。读的顺序：本文件 → `test/sse.test.ts` → `src/llm/sse.ts` 的注释。

## 先看整条管道

```
DeepSeek 服务器
   │  HTTP 响应体：一串字节（不是 JSON，是文本流）
   ▼
parseSSE()          ← 只负责「切帧」：字节 → 一个个 data: 的 payload 字符串
   ▼
streamDeltas()      ← 只负责「翻译」：payload 字符串 → Delta（语义碎片）
   ▼
accumulate()        ← 只负责「拼回去」：Delta 流 → Block[]（完整内容）
   ▼
loop（还没写）       ← 拿着 Block[] 决定：继续调工具，还是结束这一轮
```

三层各管一件事，所以每层都能单独测。**换 provider 时只该改中间那层**（理想情况，见 `m0.md` §3 的第 1 条问题）。

## src/config.ts

**解决什么问题**：配置从哪儿读、读不到怎么办。只有这一个文件碰 `process.env`。

**设计**：
- 顺序是 env → `~/.mini-harness/config.json` → 默认值；配置文件坏掉当成空配置，不阻塞启动。
- 缺 key **立刻抛**，不等到请求时才 401——错误越早暴露越便宜。
- `baseUrl` 去掉末尾斜杠，否则拼出来是 `https://api.deepseek.com//chat/completions`。

**你要改的**：不用改。

## src/llm/client.ts

**解决什么问题**：loop 和 provider 之间的**合同**。loop 只 import 这个文件，永远不 import `deepseek.ts`。

**设计**：
- `Delta` 是流式返回的最小语义单位，五种：`text` / `reasoning` / `tool-call-delta` / `usage` / `done`。
- `tool-call-delta` 之所以带 `index`，是因为一次响应可以有多个工具调用，它们的参数碎片**交错**到达；`id`/`name` 是可选的，因为只有第一片带。
- `StreamResult` 是这一轮的最终产物：`blocks` + `usage` + `finishReason`。注意 `tool_calls` 也是个 finish 原因——它不是"结束"，loop 看到它要去执行工具。
- `LlmError.code` 是稳定契约（`AUTH` / `RATE_LIMIT` / …），`message` 只给人看。loop 里只允许判断 code。

**你要改的**：不用改。

## src/llm/sse.ts

**解决什么问题**：网络给你的不是"事件"，是**任意切分的字节**。一次 `read()` 可能拿到半个事件、三个半事件，甚至把一个中文字的 3 个字节切开。

**设计**：
- `readChunks()` 已实现：显式 `getReader()` + `finally releaseLock()`。比 `for await (const x of body)` 多几行，但出错时能确定锁被释放。
- `parseSSE()` **空着**，契约写在注释里。6 条规则里两条最容易踩：
  1. 用 `split('\n\n')` 一把梭会把"还没收完的半帧"也切出来——必须把最后一段留在 buffer 里。
  2. `TextDecoder` 不加 `{ stream: true }`，被切开的中文会变成 `�`。
- 它**不认识 JSON**，也不知道 DeepSeek。换 Anthropic 时，这层要换掉（因为对方用 `event:` 行而不是 `data:` 行）。

**7 个测试分别测什么**（`test/sse.test.ts`）：
1. 一个 chunk 两个事件 —— 最基本的正确性
2. 事件跨 chunk 切开 —— 缓冲区逻辑
3. 注释行 / 空帧被忽略 —— keep-alive 不污染数据
4. CRLF 行尾 —— 真实服务会混用
5. `[DONE]` 之后停止 —— 别把后面的字节也解析了
6. 中文被切成两半 —— 增量解码
7. 流结束没有结尾空行 —— 有些服务不发

## src/llm/deepseek.ts

**解决什么问题**：DeepSeek 的 JSON 长什么样 + 怎么把碎片拼回完整内容。**只有这个文件知道 provider 细节。**

四个函数，三个已实现：

- `toWireMessages()` —— 内部消息 → wire 格式。两个细节：assistant 带工具调用时，`content` 可能是空字符串但**必须保留**（否则工具调用上下文断开）；tool 消息必须带 `tool_call_id`。
- `toDeltas()` —— 一个 SSE 帧 → 若干 Delta。顺序固定：content → reasoning → tool_calls → finish_reason → usage。之所以返回数组，是因为一帧里可能同时有内容和结束原因。
- `streamDeltas()` —— 帧流 → Delta 流，坏 JSON 的帧跳过。
- `accumulate()` —— **空着，你写**。契约在注释里，核心三件事：按 `index` 归并参数碎片；`id`/`name` 只取第一次出现的；结束时统一 `JSON.parse`，失败落 `{}` 但保留 `argsRaw`。
- `streamChat()` —— 胶水：发请求、检查状态码、拼管道。两个细节：`stream_options:{include_usage:true}` 不带就永远收不到 usage；`onDelta` 用 `tap` 生成器做旁路观察，不改变数据流。

**5 个测试**（`test/deepseek.test.ts` 的 accumulate 组）：文本合并 / reasoning 与 text 分块保序 / 两工具参数交错归并 / 非法 JSON 不抛 / 空流不报错。

## scripts/smoke.ts

**解决什么问题**：单测能证明"解析逻辑对"，不能证明"真的能连上 DeepSeek"。这个脚本不打任何断言，只给你看两样东西：逐字流式输出、`usage` 与**首字延迟**。

区别很重要：单测测的是**代码**，冒烟测的是**链路**。M2 之后你会想要更多这种脚本。

**需要**：`export DEEPSEEK_API_KEY=sk-...`。

## 第三步新增的文件（turn 循环）

### src/tools/types.ts

**解决什么问题**：模型只会说「我要调用 read，参数是 {path:"a.ts"}」，它不知道什么是函数。
这个文件定义工具在 harness 里的样子：名字、给模型看的描述、参数 schema、一个真正执行的函数。

`ToolRegistry.run()` 有一条铁律：**永远返回 `{ok, output}`，永远不抛**。工具炸了、工具名不存在，
都变成 `ok:false` 的结果交还给模型——因为工具失败是模型要处理的信息，不是进程要崩的理由。
这条规矩在 M1 做并发和超时时会继续用。

### src/tools/builtin.ts

**解决什么问题**：M0 只需要一个工具来证明闭环成立。选 `read` 是因为它只读、无副作用、输出大，
刚好能暴露「输出太长要截断」这个真实问题。

关键设计：行号前缀（模型引用代码位置要用）、`offset/limit`（大文件分段读）、`MAX_OUTPUT = 30000`
截断。它自己不做权限判断——那是 M3 的事。

### src/loop/agent.ts

**解决什么问题**：这是整个 harness 的心脏。一个 turn 里：问模型、拿到工具调用、执行、把结果再喂回去、
判断什么时候停。

**只有函数体是空的**——类型、依赖注入（`complete` 是注入的假模型，所以测试离线）、事件顺序契约
都写好了。为什么不让你自己想接口：接口想错了，后面 M1–M7 全要返工；循环逻辑想错了，只是一次
调试。**留给你的是判断，不是猜谜。**

### src/ui/repl.ts

**解决什么问题**：把 `runTurn` 的结果画到终端上，把 Ctrl-C 变成 `AbortSignal`，把 `/show` 之类的
命令变成动作。刻意不含任何 agent 逻辑——UI 换掉（以后做 Web）不影响内核。

### test/agent.test.ts

7 个用例，全部离线。断言的只有事件顺序，不断言"回答了啥"——因为内容由模型决定，顺序由你决定。
其中三个用例专门测边界：步数用尽、工具抛错、取消。这三条是「demo 能跑」和「能天天用」的分界线。

## scripts/debug-turn.ts（调试用，不属于产品代码）

**解决什么问题**：测试只告诉你「第 5 条断言挂了」，但你需要看见**每一次模型请求收到了什么消息**。
这个脚本用假模型跑一个 turn，然后打印三块东西：每次请求的消息列表、完整事件日志（带 ▸/◆/空格 标记）、
最后 `derive()` 的结果。

三个场景：`text` / `tool`（默认）/ `abort`。改文件顶部的 `responses` 就能试别的分支。
它不是测试的替代品——测试防回归，这个用来定位。
