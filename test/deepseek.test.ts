import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accumulate, toDeltas, toWireMessages } from '../src/llm/deepseek.ts';
import type { Delta } from '../src/llm/client.ts';

async function* gen<T>(xs: readonly T[]): AsyncGenerator<T> {
  for (const x of xs) yield x;
}

test('toWireMessages：assistant 带工具调用时转成 tool_calls', () => {
  const wire = toWireMessages([
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', args: { path: 'a' }, argsRaw: '{"path":"a"}' }] },
    { role: 'tool', toolCallId: 'c1', content: '内容' },
  ]);
  assert.deepEqual(wire[0], {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }],
  });
  assert.deepEqual(wire[1], { role: 'tool', tool_call_id: 'c1', content: '内容' });
});

test('toDeltas：一帧里的内容、结束原因、usage 各自成一个 Delta', () => {
  const ds = toDeltas({
    choices: [{ delta: { content: '好' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 8 },
  });
  assert.deepEqual(ds, [
    { kind: 'text', text: '好' },
    { kind: 'done', reason: 'stop' },
    { kind: 'usage', usage: { prompt: 10, completion: 2, cached: 8 } },
  ]);
});

test('accumulate：文本分片合并成一个 block', async () => {
  const r = await accumulate(gen<Delta>([
    { kind: 'text', text: '你' },
    { kind: 'text', text: '好' },
    { kind: 'done', reason: 'stop' },
    { kind: 'usage', usage: { prompt: 10, completion: 2 } },
  ]));
  assert.deepEqual(r.blocks, [{ type: 'text', text: '你好' }]);
  assert.equal(r.finishReason, 'stop');
  assert.deepEqual(r.usage, { prompt: 10, completion: 2 });
});

test('accumulate：reasoning 和 text 是两个 block，顺序保留', async () => {
  const r = await accumulate(gen<Delta>([
    { kind: 'reasoning', text: '想' },
    { kind: 'reasoning', text: '想' },
    { kind: 'text', text: '答' },
    { kind: 'done', reason: 'stop' },
  ]));
  assert.deepEqual(r.blocks, [
    { type: 'reasoning', text: '想想' },
    { type: 'text', text: '答' },
  ]);
});

test('accumulate：两个工具调用的参数分片按 index 归并', async () => {
  const r = await accumulate(gen<Delta>([
    { kind: 'tool-call-delta', index: 0, id: 'call_1', name: 'read', argsChunk: '{"path":' },
    { kind: 'tool-call-delta', index: 1, id: 'call_2', name: 'bash', argsChunk: '{"cmd":"ls' },
    { kind: 'tool-call-delta', index: 0, argsChunk: '"a.ts"}' },
    { kind: 'tool-call-delta', index: 1, argsChunk: '"}' },
    { kind: 'done', reason: 'tool_calls' },
  ]));
  assert.equal(r.finishReason, 'tool_calls');
  assert.equal(r.blocks.length, 2);
  const first = r.blocks[0];
  const second = r.blocks[1];
  assert.ok(first.type === 'tool-call' && second.type === 'tool-call');
  assert.equal(first.call.id, 'call_1');
  assert.equal(first.call.name, 'read');
  assert.deepEqual(first.call.args, { path: 'a.ts' });
  assert.equal(first.call.argsRaw, '{"path":"a.ts"}');
  assert.deepEqual(second.call.args, { cmd: 'ls' });
});

test('accumulate：参数不是合法 JSON 时不抛异常，argsRaw 保留', async () => {
  const r = await accumulate(gen<Delta>([
    { kind: 'tool-call-delta', index: 0, id: 'call_1', name: 'read', argsChunk: '{"path":}' },
    { kind: 'done', reason: 'tool_calls' },
  ]));
  const block = r.blocks[0];
  assert.ok(block.type === 'tool-call');
  assert.deepEqual(block.call.args, {});
  assert.equal(block.call.argsRaw, '{"path":}');
});

test('accumulate：空流不报错', async () => {
  const r = await accumulate(gen<Delta>([]));
  assert.deepEqual(r.blocks, []);
  assert.equal(r.finishReason, 'stop');
});
