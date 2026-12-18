/**
 * SSE（Server-Sent Events）解析器。手写，不用库——这是 harness 的第一课：
 * 模型"流式返回"在字节层面到底是什么。
 *
 * 一个 HTTP 响应体长这样（只是一段文本，没有魔法）：
 *
 *   data: {"choices":[{"delta":{"content":"你"}}]}
 *   \n
 *   data: {"choices":[{"delta":{"content":"好"}}]}
 *   \n
 *   data: [DONE]
 *   \n
 *
 * 但网络不会按事件边界给你数据。一次 read() 可能拿到：
 *   - 半个事件（`data: {"choi`）
 *   - 三个半事件
 *   - 把某个中文字符的 3 个 UTF-8 字节切开（`0xE6 0x95` | `0xB0`）
 *
 * 所以必须：增量解码 + 缓冲区 + 按空行切帧。
 */

/** 把 ReadableStream 变成字节块的异步迭代器。已实现，直接用。 */
export async function* readChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * 把字节流切成一个个事件的 payload（`data:` 后面的那段字符串）。
 *
 * 契约：
 *   1. 用 `new TextDecoder('utf-8')` 并**带 { stream: true }** 解码——跨 chunk 的
 *      多字节字符不能被截断成乱码。每次 chunk 都 decode，不要攒到最后一次解。
 *   2. 累积到 buffer，用空行切帧：`\n\n` 或 `\r\n\r\n` 都算（真实服务会混用）。
 *   3. 帧内只取以 `data:` 开头的行，去掉 `data:` 和紧跟的一个空格；
 *      多行 data 用 `\n` 连接（SSE 规范如此，本项目实际用不到）。
 *   4. 忽略注释行（以 `:` 开头，服务端用来保活）和不含 data 的空帧。
 *   5. payload 恰好是 `[DONE]` 时，**直接 return，不 yield**，后面的字节不再消费。
 *   6. 流结束（for await 退出）时，buffer 里若还有非空残留，当最后一帧处理
 *      （有些服务不发结尾空行）。
 *
 * 提示：别用 `split('\n\n')` 一把梭——最后一段可能是"还没收完的半帧"，
 * 必须留在 buffer 里等下一个 chunk。
 *
 * 验收：test/sse.test.ts（7 个用例）。
 */
export async function* parseSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  function payloadOf(frame: string): string | undefined {
    const dataLines: string[] = [];

    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;

      let data = line.slice(5);
      if (data.startsWith(' ')) data = data.slice(1);
      dataLines.push(data);
    }

    return dataLines.length > 0 ? dataLines.join('\n') : undefined;
  }

  for await (const chunk of readChunks(body)) {
    buffer += decoder.decode(chunk, { stream: true });
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() ?? ''; // 保留最后一段，可能是半帧

    for (const frame of frames) {
      const payload = payloadOf(frame);
      if (payload === undefined) continue;
      if (payload === '[DONE]') return;
      yield payload;
    }
  }

  // 结束增量解码，并处理没有以空行结尾的最后一帧。
  buffer += decoder.decode();
  if (buffer.trim().length === 0) return;

  const payload = payloadOf(buffer);
  if (payload === undefined || payload === '[DONE]') return;
  yield payload;
}
