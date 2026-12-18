/**
 * DeepSeek 的 Chat Completions（OpenAI 兼容）。
 *
 * 本文件干三件事：
 *   1. 把内部 ProviderMessage 翻译成 wire 格式（toWireMessages）—— 已实现
 *   2. 把 SSE payload 翻译成 Delta（toDeltas / streamDeltas）—— 已实现
 *   3. 把 Delta 拼回 Block[]（accumulate）—— **TODO，你写**
 *
 * 为什么要分两层：SSE 只懂"帧"，wire 只懂"JSON"，Delta 只懂"语义"。
 * 分开了，测试可以不联网：喂一堆假 Delta 就能验 accumulate。
 */

import type { Block, ProviderMessage, ToolCall, Usage } from '../types.ts';
import type { Config } from '../config.ts';
import { LlmError, type Delta, type FinishReason, type StreamResult } from './client.ts';
import { parseSSE } from './sse.ts';

/* ------------------------------------------------------------------ *
 * 1. 翻译：内部消息 → wire 格式
 * ------------------------------------------------------------------ */

export type WireMessage = Record<string, unknown>;

export function toWireMessages(messages: readonly ProviderMessage[]): WireMessage[] {
  return messages.map((m) => {
    switch (m.role) {
      case 'system':
      case 'user':
        return { role: m.role, content: m.content };
      case 'assistant': {
        const out: WireMessage = { role: 'assistant', content: m.content };
        if (m.toolCalls.length > 0) {
          out.tool_calls = m.toolCalls.map((c) => ({
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: c.argsRaw },
          }));
        }
        return out;
      }
      case 'tool':
        return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
  });
}

/* ------------------------------------------------------------------ *
 * 2. 翻译：SSE payload → Delta
 * ------------------------------------------------------------------ */

/**
 * 一个 SSE 帧里可能塞了好几样东西，所以返回数组而不是单个 Delta。
 * 顺序固定为：content → reasoning_content → tool_calls（按数组顺序）→ finish_reason → usage。
 */
export function toDeltas(raw: unknown): Delta[] {
  const out: Delta[] = [];
  if (typeof raw !== 'object' || raw === null) return out;
  const chunk = raw as {
    choices?: Array<{
      delta?: { content?: string | null; reasoning_content?: string | null; tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }> };
      finish_reason?: string | null;
    }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number } | null;
  };

  const choice = chunk.choices?.[0];
  const delta = choice?.delta;

  if (typeof delta?.content === 'string' && delta.content.length > 0) {
    out.push({ kind: 'text', text: delta.content });
  }
  if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
    out.push({ kind: 'reasoning', text: delta.reasoning_content });
  }
  for (const tc of delta?.tool_calls ?? []) {
    out.push({
      kind: 'tool-call-delta',
      index: tc.index,
      id: tc.id,
      name: tc.function?.name,
      argsChunk: tc.function?.arguments ?? '',
    });
  }
  if (choice?.finish_reason) {
    out.push({ kind: 'done', reason: choice.finish_reason as FinishReason });
  }
  if (chunk.usage) {
    out.push({
      kind: 'usage',
      usage: {
        prompt: chunk.usage.prompt_tokens ?? 0,
        completion: chunk.usage.completion_tokens ?? 0,
        cached: chunk.usage.prompt_cache_hit_tokens,
      },
    });
  }
  return out;
}

/** 帧流 → Delta 流。JSON 坏掉的帧直接跳过（服务端偶尔会发保活/脏帧）。 */
export async function* streamDeltas(frames: AsyncGenerator<string>): AsyncGenerator<Delta> {
  for await (const frame of frames) {
    let raw: unknown;
    try {
      raw = JSON.parse(frame);
    } catch {
      continue;
    }
    for (const d of toDeltas(raw)) yield d;
  }
}

/* ------------------------------------------------------------------ *
 * 3. 拼接：Delta 流 → Block[]
 * ------------------------------------------------------------------ */

/**
 * 把碎片拼回完整内容。
 *
 * 契约：
 *   - 连续的 text delta 合并进**同一个** text block；reasoning delta 同理。
 *   - block 顺序 = 首次出现的顺序。文本 → 工具调用 → 再文本，就是三个 block。
 *   - tool-call-delta 按 `index` 归类到一个"进行中的调用"：
 *       · 第一次见到某 index：新建，记下 id / name，argsRaw = argsChunk
 *       · 之后同 index：只拼 argsRaw（id / name 可能不再出现，别覆盖成 undefined）
 *       · 流结束时：对每个 argsRaw 做 JSON.parse，成功写入 args，
 *         失败**不要抛异常**——记下 `args = {}`，argsRaw 原样保留（排错唯一线索）
 *   - usage delta：取**最后一次**（DeepSeek 在末尾单独发一帧）
 *   - done delta：记下 reason；没有 done 就用 'stop'
 *   - 空流 → blocks = []，finishReason = 'stop'（不是报错）
 *
 * 为什么参数解析失败不能抛：模型给错 JSON 是很常见的行为，harness 要把这个
 * 错误变成"一次可以自我纠正的失败"，而不是让整个进程崩掉。
 *
 * 验收：test/deepseek.test.ts 里的 "accumulate" 一组（5 个用例）。
 */
export async function accumulate(deltas: AsyncGenerator<Delta>): Promise<StreamResult> {
  const blocks: Block[] = [];
  const toolCalls = new Map<number, ToolCall>();
  let usage: Usage | undefined;
  let finishReason: FinishReason = 'stop';

  for await (const delta of deltas) {
    switch (delta.kind) {
      case 'text': {
        const last = blocks.at(-1);
        if (last?.type === 'text') {
          last.text += delta.text;
        } else {
          blocks.push({ type: 'text', text: delta.text });
        }
        break;
      }

      case 'reasoning': {
        const last = blocks.at(-1);
        if (last?.type === 'reasoning') {
          last.text += delta.text;
        } else {
          blocks.push({ type: 'reasoning', text: delta.text });
        }
        break;
      }

      case 'tool-call-delta': {
        const current = toolCalls.get(delta.index);
        if (current) {
          current.argsRaw += delta.argsChunk;
        } else {
          const call: ToolCall = {
            id: delta.id ?? '',
            name: delta.name ?? '',
            args: {},
            argsRaw: delta.argsChunk,
          };
          toolCalls.set(delta.index, call);
          blocks.push({ type: 'tool-call', call });
        }
        break;
      }

      case 'usage':
        usage = delta.usage;
        break;

      case 'done':
        finishReason = delta.reason;
        break;
    }
  }

  for (const call of toolCalls.values()) {
    try {
      call.args = JSON.parse(call.argsRaw) as unknown;
    } catch {
      call.args = {};
    }
  }

  const result: StreamResult = { blocks, finishReason };
  if (usage !== undefined) result.usage = usage;
  return result;
}

/* ------------------------------------------------------------------ *
 * 4. 胶水：真正发请求
 * ------------------------------------------------------------------ */

export async function httpError(res: Response): Promise<LlmError> {
  let body = '';
  try {
    body = await res.text();
  } catch {
    /* 忽略 */
  }
  const detail = body.slice(0, 500);
  if (res.status === 401 || res.status === 403) {
    return new LlmError('AUTH', `认证失败（${res.status}）：${detail}`, { status: res.status });
  }
  if (res.status === 429) {
    return new LlmError('RATE_LIMIT', `触发限流（429）：${detail}`, { status: res.status });
  }
  if (res.status === 400 && /context|length|token/i.test(body)) {
    return new LlmError('CONTEXT_OVERFLOW', `上下文超限：${detail}`, { status: res.status });
  }
  if (res.status >= 500) {
    return new LlmError('SERVER', `服务端错误（${res.status}）：${detail}`, { status: res.status });
  }
  return new LlmError('BAD_REQUEST', `请求被拒（${res.status}）：${detail}`, { status: res.status });
}

export type StreamOptions = {
  tools?: Array<{ name: string; description: string; parameters: unknown }>;
  signal?: AbortSignal;
  /** 边收边回调，用于终端实时显示 */
  onDelta?: (d: Delta) => void;
  temperature?: number;
};

export async function streamChat(
  cfg: Config,
  messages: readonly ProviderMessage[],
  opts: StreamOptions = {},
): Promise<StreamResult> {
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages: toWireMessages(messages),
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: cfg.maxOutputTokens,
  };
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }

  let res: Response;
  try {
    res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    throw new LlmError('NETWORK', `连不上 ${cfg.baseUrl}：${(err as Error).message}`);
  }
  if (!res.ok) throw await httpError(res);
  if (!res.body) throw new LlmError('SERVER', '响应没有 body');

  const raw = streamDeltas(parseSSE(res.body));
  if (!opts.onDelta) return accumulate(raw);

  // 观察者模式：顺手转一手给 UI，不改变数据流本身
  async function* tap(): AsyncGenerator<Delta> {
    for await (const d of raw) {
      opts.onDelta?.(d);
      yield d;
    }
  }
  return accumulate(tap());
}
