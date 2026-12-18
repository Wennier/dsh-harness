import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { ExecutionMode, PreparedCall, Tool } from '../src/tools/types.ts';
import type { ToolCall } from '../src/types.ts';

function makeReadTool(): Tool {
  return {
    name: 'read',
    description: '读文件',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '文件路径' } },
      required: ['path'],
    },
    async execute(args) {
      return `读到 ${args.path}`;
    },
  };
}

function makeSlowTool(sleepMs: number, timeoutMs?: number): Tool {
  return {
    name: 'slow',
    description: '慢工具',
    parameters: { type: 'object', properties: {} },
    timeoutMs,
    async execute() {
      await new Promise((r) => setTimeout(r, sleepMs));
      return 'done';
    },
  };
}

test('非法参数被拦截，不执行工具', async () => {
  const reg = new ToolRegistry().register(makeReadTool());
  const r = await reg.run({ id: 'c1', name: 'read', args: { offset: 1 }, argsRaw: '{"offset":1}' }, {});
  assert.equal(r.ok, false);
  assert.match(r.output, /参数不合法/);
});

test('合法参数正常执行', async () => {
  const reg = new ToolRegistry().register(makeReadTool());
  const r = await reg.run({ id: 'c1', name: 'read', args: { path: 'a.ts' }, argsRaw: '{"path":"a.ts"}' }, {});
  assert.equal(r.ok, true);
  assert.equal(r.output, '读到 a.ts');
});

test('未知工具仍然报错', async () => {
  const reg = new ToolRegistry();
  const r = await reg.run({ id: 'c1', name: 'nope', args: {}, argsRaw: '{}' }, {});
  assert.equal(r.ok, false);
  assert.match(r.output, /没有名为/);
});

test('声明 timeoutMs 且执行够快，正常返回', async () => {
  const reg = new ToolRegistry().register(makeSlowTool(5, 500));
  const r = await reg.run({ id: 'c1', name: 'slow', args: {}, argsRaw: '{}' }, {});
  assert.equal(r.ok, true);
  assert.equal(r.output, 'done');
});

test('超过 timeoutMs，返回超时错误而不是卡死', async () => {
  const reg = new ToolRegistry().register(makeSlowTool(50, 10));
  const r = await reg.run({ id: 'c1', name: 'slow', args: {}, argsRaw: '{}' }, {});
  assert.equal(r.ok, false);
  assert.match(r.output, /工具 slow 超时/);
});

test('不声明 timeoutMs，慢工具也照常返回', async () => {
  const reg = new ToolRegistry().register(makeSlowTool(30));
  const r = await reg.run({ id: 'c1', name: 'slow', args: {}, argsRaw: '{}' }, {});
  assert.equal(r.ok, true);
  assert.equal(r.output, 'done');
});

// ---- isConcurrencySafe / executionMode（DSH 语义：谓词 + fail-closed） ----

function makeConcurrentTool(
  isConcurrencySafe?: (args: Record<string, unknown>) => boolean,
): Tool {
  return {
    name: 'x',
    description: 'x',
    parameters: { type: 'object', properties: {} },
    isConcurrencySafe,
    async execute() {
      return 'ok';
    },
  };
}

test('没声明 isConcurrencySafe → exclusive（fail-closed）', () => {
  const reg = new ToolRegistry();
  const mode = reg.executionMode(makeConcurrentTool(), {});
  assert.equal(mode, 'exclusive');
});

test('isConcurrencySafe 返回 true → parallel', () => {
  const reg = new ToolRegistry();
  const mode = reg.executionMode(makeConcurrentTool(() => true), {});
  assert.equal(mode, 'parallel');
});

test('isConcurrencySafe 返回 false → exclusive', () => {
  const reg = new ToolRegistry();
  const mode = reg.executionMode(makeConcurrentTool(() => false), {});
  assert.equal(mode, 'exclusive');
});

test('谓词访问缺失参数而崩溃 → exclusive（参数非法 fail-closed）', () => {
  const reg = new ToolRegistry();
  const tool = makeConcurrentTool((args) => (args.path as string).length > 0);
  // args 里没有 path，谓词内部 `(undefined).length` 会抛 TypeError，应被兜成 exclusive
  const mode = reg.executionMode(tool, {});
  assert.equal(mode, 'exclusive');
});

test('谓词返回 truthy 但非严格 true（如 1）→ exclusive（只认 === true）', () => {
  const reg = new ToolRegistry();
  const tool = makeConcurrentTool(() => 1 as unknown as boolean);
  const mode = reg.executionMode(tool, {});
  assert.equal(mode, 'exclusive');
});

// ---- buildGroups（连续 parallel 合并，exclusive 作为单独屏障） ----

function preparedCall(index: number, mode: ExecutionMode): PreparedCall {
  const tool = makeConcurrentTool();
  return {
    index,
    call: { id: `c${index}`, name: tool.name, args: {}, argsRaw: '{}' },
    tool,
    args: {},
    mode,
  };
}

function groupShape(modes: ExecutionMode[]) {
  const reg = new ToolRegistry();
  const calls = modes.map((mode, index) => preparedCall(index, mode));
  return reg.buildGroups(calls).map((group) => ({
    mode: group.mode,
    indexes: group.calls.map((call) => call.index),
  }));
}

test('buildGroups：空输入返回空组', () => {
  assert.deepEqual(groupShape([]), []);
});

test('buildGroups：连续 parallel 合并为一组', () => {
  assert.deepEqual(groupShape(['parallel', 'parallel']), [
    { mode: 'parallel', indexes: [0, 1] },
  ]);
});

test('buildGroups：每个 exclusive 都是单独屏障', () => {
  assert.deepEqual(groupShape(['exclusive', 'exclusive']), [
    { mode: 'exclusive', indexes: [0] },
    { mode: 'exclusive', indexes: [1] },
  ]);
});

test('buildGroups：exclusive 切开前后的 parallel', () => {
  assert.deepEqual(
    groupShape(['parallel', 'parallel', 'exclusive', 'parallel', 'exclusive']),
    [
      { mode: 'parallel', indexes: [0, 1] },
      { mode: 'exclusive', indexes: [2] },
      { mode: 'parallel', indexes: [3] },
      { mode: 'exclusive', indexes: [4] },
    ],
  );
});

// ---- executeBatch 行为（并发 / 屏障 / 按序 / 限流） ----

function makeTimedTool(
  name: string,
  safe: boolean,
  sleepMs: number,
  log: string[],
): Tool {
  return {
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    isConcurrencySafe: () => safe,
    async execute() {
      log.push(`start:${name}`);
      await new Promise((r) => setTimeout(r, sleepMs));
      log.push(`end:${name}`);
      return name;
    },
  };
}

function tc(id: string, name: string): ToolCall {
  return { id, name, args: {}, argsRaw: '{}' };
}

test('executeBatch：parallel 组并发执行（不是串行）', async () => {
  const log: string[] = [];
  const reg = new ToolRegistry()
    .register(makeTimedTool('a', true, 30, log))
    .register(makeTimedTool('b', true, 30, log));
  const results = await reg.executeBatch([tc('c1', 'a'), tc('c2', 'b')], {});
  assert.deepEqual(results.map((r) => r.output), ['a', 'b']);
  // 两个都 start 了才轮到 end = 并发（串行的话 log[1] 会是 end:a）
  assert.equal(log[0], 'start:a');
  assert.equal(log[1], 'start:b');
});

test('executeBatch：exclusive 是屏障，隔开前后的 parallel', async () => {
  const log: string[] = [];
  const reg = new ToolRegistry()
    .register(makeTimedTool('a', true, 20, log))
    .register(makeTimedTool('b', false, 20, log))
    .register(makeTimedTool('c', true, 20, log));
  const results = await reg.executeBatch(
    [tc('c1', 'a'), tc('c2', 'b'), tc('c3', 'c')],
    {},
  );
  assert.deepEqual(results.map((r) => r.output), ['a', 'b', 'c']);
  const at = (s: string) => log.indexOf(s);
  assert.ok(at('end:a') < at('start:b'), 'a 完成才启动 b');
  assert.ok(at('end:b') < at('start:c'), 'b 完成才启动 c');
});

test('executeBatch：结果按模型顺序，不是按完成顺序', async () => {
  const log: string[] = [];
  const reg = new ToolRegistry()
    .register(makeTimedTool('slow', true, 100, log))
    .register(makeTimedTool('fast', true, 5, log));
  const results = await reg.executeBatch(
    [tc('c1', 'slow'), tc('c2', 'fast')],
    {},
  );
  // fast 先完成，但结果数组里 slow 仍在第 0 位
  assert.deepEqual(results.map((r) => r.output), ['slow', 'fast']);
});

test('executeBatch：onDispatch 在真正启动时触发，屏障后的调用不会提前派发', async () => {
  const log: string[] = [];
  const reg = new ToolRegistry()
    .register(makeTimedTool('a', true, 20, log))
    .register(makeTimedTool('b', false, 20, log));
  await reg.executeBatch([tc('c1', 'a'), tc('c2', 'b')], {
    onDispatch: (call) => log.push(`dispatch:${call.call.name}`),
    onResult: (call) => log.push(`result:${call.call.name}`),
  });
  const at = (s: string) => log.indexOf(s);
  assert.ok(at('dispatch:a') < at('start:a'));
  assert.ok(at('end:a') < at('dispatch:b'), 'a 完成才派发 b');
  assert.ok(at('result:a') < at('dispatch:b'));
  assert.ok(at('dispatch:b') < at('start:b'));
  assert.ok(at('end:b') < at('result:b'));
});

test('executeBatch：maxParallelToolCalls 限制并发数（最多 2 个在飞）', async () => {
  const log: string[] = [];
  const reg = new ToolRegistry()
    .register(makeTimedTool('a', true, 40, log))
    .register(makeTimedTool('b', true, 40, log))
    .register(makeTimedTool('c', true, 40, log));
  await reg.executeBatch(
    [tc('c1', 'a'), tc('c2', 'b'), tc('c3', 'c')],
    { maxParallelToolCalls: 2 },
  );
  const at = (s: string) => log.indexOf(s);
  const firstEnd = Math.min(at('end:a'), at('end:b'));
  // c 要等 a 或 b 之一完成、腾出位置才启动
  assert.ok(at('start:c') > firstEnd, '第三个调用应等前两个之一完成');
});
