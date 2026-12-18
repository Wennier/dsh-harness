import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSSE } from '../src/llm/sse.ts';

/** 一个 chunk 一次 pull：让"事件被切开"这件事真的发生，而不是一口气喂进去。 */
function streamOf(chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      const c = chunks[i++];
      controller.enqueue(typeof c === 'string' ? enc.encode(c) : c);
    },
  });
}

async function collect(gen: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const x of gen) out.push(x);
  return out;
}

test('一个 chunk 里有两个事件', async () => {
  const frames = await collect(parseSSE(streamOf(['data: {"a":1}\n\ndata: {"b":2}\n\n'])));
  assert.deepEqual(frames, ['{"a":1}', '{"b":2}']);
});

test('事件被切在两个 chunk 中间', async () => {
  const frames = await collect(parseSSE(streamOf(['data: {"a":', '1}\n\ndata: {"b":', '2}\n\n'])));
  assert.deepEqual(frames, ['{"a":1}', '{"b":2}']);
});

test('注释行和空帧被忽略', async () => {
  const frames = await collect(parseSSE(streamOf([': keep-alive\n\ndata: {"a":1}\n\n\n\n'])));
  assert.deepEqual(frames, ['{"a":1}']);
});

test('CRLF 行尾也能切', async () => {
  const frames = await collect(parseSSE(streamOf(['data: {"a":1}\r\n\r\ndata: {"b":2}\r\n\r\n'])));
  assert.deepEqual(frames, ['{"a":1}', '{"b":2}']);
});

test('[DONE] 之后停止，不再产出也不再消费', async () => {
  const frames = await collect(
    parseSSE(streamOf(['data: {"a":1}\n\ndata: [DONE]\n\ndata: {"b":2}\n\n'])),
  );
  assert.deepEqual(frames, ['{"a":1}']);
});

test('被切开的中文多字节字符能正确拼回', async () => {
  const bytes = new TextEncoder().encode('data: {"t":"数据"}\n\n');
  let cut = -1;
  for (let i = 0; i < bytes.length - 3; i++) {
    if (bytes[i] === 0xe6 && bytes[i + 1] === 0x95 && bytes[i + 2] === 0xb0) {
      cut = i + 1; // 切在「数」的三个字节中间
      break;
    }
  }
  assert.ok(cut > 0, '测试数据里应该能找到「数」的字节');
  const frames = await collect(parseSSE(streamOf([bytes.slice(0, cut), bytes.slice(cut)])));
  assert.deepEqual(frames, ['{"t":"数据"}']);
});

test('流结束时 buffer 里的残留帧也会被处理', async () => {
  const frames = await collect(parseSSE(streamOf(['data: {"a":1}'])));
  assert.deepEqual(frames, ['{"a":1}']);
});
