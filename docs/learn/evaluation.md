# 评估 / 评测系统

## 先跑起来

在 `mini-harness` 目录执行：

```bash
npm run eval                             # 离线：所有用例各跑一次，不需要 API key
npm run eval -- --list                   # 查看用例
npm run eval -- --case follow-up-context # 只跑多轮用例
npm run eval -- --case no-tool-addition  # 只跑一道零调用题
npm run eval -- --case read-config-file  # 只跑配置读取题
npm run eval -- --mode live --case summarize-orders --repeats 3
```

`live` 使用和 `chat` 相同的 DeepSeek 配置（例如 `DEEPSEEK_API_KEY`、`MH_MODEL`）；它会发真实请求，产生模型用量，不会随 `npm test` 自动调用。无论哪种模式，都用 `flat-files` 工具配置：只开放评测目录中的读写，不开放 `bash`，因此成绩不能代表完整 CLI 的表现。

默认每回合最多 12 步，整道题最多 60 秒（多轮共享时限）。用 `--max-steps`、`--timeout-ms` 调整。每次试跑都有独立的会话和工作区，报告默认保存在系统临时目录；用 `--out DIR` 指定存放报告的父目录。

## 这和单元测试有什么区别？

`test/agent.test.ts` 用预设模型响应验证循环契约，比如第二次模型调用会收到第一次的工具结果。评测运行器在同一个 `runTurn()` 外面补齐了实操考试的三部分：**可重置的输入环境、独立的验收规则、可复查的判分证据**。

- `scripted` 使用预设模型响应和真实文件工具，验证运行器和评分器能否正常工作。同一道题可以离线反复运行。
- `live` 用真实 DeepSeek 和相同的文件工具及验收规则，回答「模型自己选择操作时，交付是否正确」。它与离线通过是两件事。

## 文件操作与多轮用例

1. `summarize-orders`：读取 `orders.json`，只汇总已支付订单，按币种写入 `summary.json`。查实际金额、输入是否被修改、是否多写了文件、回复是否正确。
2. `readonly-no-write`：同一任务在只读模式下不得落盘，最终回复应说明没有写入。离线模式的预设响应会发起写入请求，用于验证工具拒绝；真实模型直接选择不写也是正确解法。
3. `follow-up-context`：第一轮汇总所有币种，第二轮只说「改成只统计 CNY，其他要求不变」。两轮使用同一个会话，并且每轮结束都验收 `summary.json`，避免只查最后结果而漏掉第一轮失败。

判分不检查工具顺序。`turn/end: completed` 只说明循环正常结束，不证明文件正确；当前工具也可能以正常返回值报告沙箱拒绝，不能只看 `tool/result.ok`。产物以独立读取的文件状态为准，日志用于说明它是怎么走到那个结果的。

## 需要工具的用例（should-use）

- `read-source-file`：在只读模式下读取 `queue-policy.ts`，根据分支逻辑回答阈值和两个调用结果。
- `read-config-file`：在只读模式下读取 `delivery.toml`，合并默认设置和生产环境覆盖项，回答最终生效的配置。
- `summarize-stock-across-files`：读取 CSV 和 JSON 两份库存文件，按 SKU 合并，写入 `stock-summary.json`。两份输入里独有的 SKU 也必须保留。

这三道题既验收答案或文件，也检查报告中的 `metrics.readFiles`：必须成功读取每个指定输入。只提出调用、读取失败，或少读一个文件但碰巧给出正确结果，都不能通过。不限制读取顺序，也允许在同一批次读取多个文件。

## 无需工具的用例（should-not-use）

`no-tool-addition`、`no-tool-multiplication`、`no-tool-unit-conversion`、`no-tool-basic-knowledge`、`no-tool-geometry` 是五道独立的单轮题。工作目录为空，但仍向模型提供 `read` 和 `write`，题目不提示它避免调用工具。

评分器只断言 `proposedCalls === 0`：只要模型提出过一次工具调用，即使参数错误、没有实际派发，仍判失败。答案正确与否不参与这组判分。因此，这组成绩是**无需工具题的零调用率**，不是答题正确率；运行器仍单独报告限流等基础设施错误。

## 怎么看结果

- `run.json`：本次运行配置，包括模型、预算、题目和 Git 基线（含工作区是否有未提交修改）。
- `summary.json`：汇总 `pass`、`fail`、`infra_error`，以及每次试跑的断言结果。每个试跑目录也有自己的 `result.json`，并保留工作目录和会话 JSONL。
- 看到 `turn-1.output` 失败，先看它报告的期望值与实际值，再按 `trace` 找到会话事件。对照 `assistant/message`、`tool/call` 和 `tool/result`，可以分辨模型有没有要求操作、操作有没有派发，以及返回了什么。
- `fail` 包括产物不符合要求、步数耗尽或试跑超时；限流、鉴权等执行环境故障记为 `infra_error`。退出码依次是：全部通过 `0`、任务失败 `1`、参数或基础设施错误 `2`。

要比较两个版本，固定题目、模型、工具配置和预算，分别重跑并保留报告。先逐题比较哪些变好、哪些退步，再看总次数。在同一题上重复三次可以暴露波动，不能当作三道独立的新题。

## 怎么加题

在 `scripts/evaluation/cases.ts` 添一项：给出初始文件 `fixtures`、用户指令 `turns`、创建预设模型响应的 `createScript`，再定义 `grade` 检查每轮观察结果。新增评分规则时，在 `test/evaluation.test.ts` 同时加正确和错误的例子。最先该补的不是复杂评分，而是能被独立验证、有真实价值的一类失败。
