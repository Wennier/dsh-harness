# Day 1 参考答案

> 先自己写完再对照。看懂了不算会，写出来才算。

---

## 1. `collectCoverage`

```ts
export function collectCoverage(events: readonly Event[]): Map<Seq, Seq> {
  const covered = new Map<Seq, Seq>();
  for (const e of events) {
    const op = e.surfaceOp;
    // log-only 事件的 surfaceOp 类型是 undefined，这里一并排除
    if (op !== undefined && typeof op === 'object') {
      // 闭区间：start 和 end 自己也算被遮蔽
      for (let s = op.start; s <= op.end; s++) covered.set(s, e.seq);
    }
  }
  return covered;
}
```

四个细节：

- `typeof op === 'object'` 一步同时排除了 `undefined` 和字符串 `'append'`。写 `op.op === 'replace'` 也行，但类型收窄更费劲。
- **闭区间** `s <= op.end`。写成 `<` 会让你丢掉区间的最后一条——那种 bug 表现为"压缩之后模型忘了最后一轮对话"，极难定位。
- **不用 `Map.set` 判断谁赢**：后写的覆盖先写的，天然满足"后出现者赢"。这正好符合直觉——最后一次压缩应该说了算。
- **不删数组**。删了就没法回放，也没法 fork 到压缩前。

## 2. `projectSurface`

```ts
export function projectSurface(events: readonly Event[]): SurfaceEvent[] {
  const covered = collectCoverage(events);
  return events
    .filter((e): e is SurfaceEvent => e.surfaceOp !== undefined && !covered.has(e.seq))
    .sort((a, b) => positionOf(a) - positionOf(b) || a.seq - b.seq);
}
```

三个细节：

- `e.surfaceOp !== undefined` 这个条件本身就完成了类型收窄（因为 `LogEvent` 的该字段类型是 `undefined`），显式写 `(e): e is SurfaceEvent` 只是为了让 `.filter()` 返回 `SurfaceEvent[]` 而不是 `Event[]`。
- **遮蔽者不会被自己过滤掉**：`covered` 里存的是它遮蔽的**区间**，不含它自己的 seq。
- `positionOf(a) - positionOf(b) || a.seq - b.seq`：先按位置排，位置相同再按 seq。`||` 在两数相等时才退到右操作数，这是 JS 里常见但容易看漏的写法。

## 3. 最容易踩的三个坑

### 坑一：按 `seq` 排序

这是本题唯一的"设计陷阱"。看这个例子：

```
#0022 ◆ compaction 遮蔽 #3..#15      ← seq 最大
#0018 ▸ user 「再帮我加一个 TODO」
```

按 seq 排，摘要在最后 → 模型读到"新问题 → 新回答 → 很久以前的一段摘要"，时间线是乱的。
按 `positionOf` 排，摘要落在 position 3 → 模型读到"摘要（前情）→ 新问题"，正确。

**一般化的说法**：日志顺序是**写入顺序**，不是**语义顺序**。压缩是个"事后操作"，它产生的事件在语义上属于过去。

### 坑二：忘记排除 log-only

`tool/call`、`turn/start` 这些没有 `surfaceOp`。如果只按 `type` 过滤，很容易把 `tool/call` 也放进上下文——模型会看到重复的工具调用。

### 坑三：以为 `derive()` 是"读取 messages"

不是。`derive()` 每次都从事件重算。这意味着：

- 改一行投影逻辑，历史会话的视图立刻变了（调试利器，也意味着**投影逻辑必须稳定**）；
- 反过来，只要日志完整，你永远可以从头重建出任何时刻的视图。

## 4. 跑通之后应该看到什么

```bash
$ npm run seed
已生成会话 20261127-062245-64cf

$ node src/main.ts show 20261127-062245-64cf
模型此刻会看到 4 条消息：

── user
<compacted_history>
用户要求把 package.json 的 version 改成 0.2.0 并跑测试。已读取 package.json 与 test/session.test.ts，用 edit 改了 1 处，bash 跑 node --test 共 19 个测试全部通过。
</compacted_history>

── user
再帮我加一个 TODO 列表工具

── assistant  [1 个工具调用]
好，先看看 tools 目录…

── tool (call_5)
Error: aborted before dispatch
```

对比 `replay` 的 22 条事件：13 条被遮蔽、4 条 log-only 被剔除，剩下 4 条。
**日志 22 条，视图 4 条**——这就是"事件溯源"的全部魔力，也是后面所有能力的来源。
