/**
 * LLM 层的公共契约。这里不出现任何 provider 细节——DeepSeek 的 JSON 长什么样，
 * 只有 deepseek.ts 知道。换一个 provider 时，改的是 deepseek.ts，不是 loop。
 */

import type { Block, Usage } from '../types.ts';

/** 模型结束这一轮的四种原因。注意 tool_calls 不是"结束"，循环要接着跑。 */
export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter';

/**
 * 流式返回的最小单位。一个 SSE 帧可能同时产生多个 Delta（比如既有 content 又有 finish_reason）。
 *
 * tool-call 是**分片**来的：第一片带 id 和 name，后面几片只有 arguments 的碎片。
 * 所以这里用 index 归类，而 `id`/`name` 是可选的。
 */
export type Delta =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool-call-delta'; index: number; id?: string; name?: string; argsChunk: string }
  | { kind: 'usage'; usage: Usage }
  | { kind: 'done'; reason: FinishReason };

/** 一次调用的完整结果：一块块内容 + 用量 + 为什么停。 */
export type StreamResult = {
  blocks: Block[];
  usage?: Usage;
  finishReason: FinishReason;
};

export type LlmErrorCode =
  | 'NETWORK' // 连不上、连接中途断
  | 'AUTH' // 401 / 403，key 错了
  | 'RATE_LIMIT' // 429
  | 'CONTEXT_OVERFLOW' // 上下文超了，M4 要专门处理
  | 'BAD_REQUEST' // 400 且不是超上下文，通常是消息历史不合法
  | 'SERVER' // 5xx
  | 'UNKNOWN';

export class LlmError extends Error {
  readonly code: LlmErrorCode;
  readonly status?: number;
  /** 只表示"同参数重试可能成功"，不代表自动重试由这里做 */
  readonly retryable: boolean;

  constructor(code: LlmErrorCode, message: string, opts: { status?: number; retryable?: boolean } = {}) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.status = opts.status;
    this.retryable = opts.retryable ?? (code === 'NETWORK' || code === 'RATE_LIMIT' || code === 'SERVER');
  }
}

export function isContextOverflow(err: unknown): boolean {
  return err instanceof LlmError && err.code === 'CONTEXT_OVERFLOW';
}
