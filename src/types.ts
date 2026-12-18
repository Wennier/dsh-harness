/**
 * 全部核心类型。
 *
 * Day 1 请把这一份读三遍 —— 后面每个模块都在围着它转。
 * 设计约束（来自 DSH 的 dsh-session）：
 *   1. 所有事实先进日志，再由日志投影出「模型看到什么」。
 *   2. 投影不删除任何事件，只用 replace 事件「遮蔽」一段 seq。
 *   3. 一条事件要么是 surface（进上下文），要么是 log-only（只用于回放/审计）。
 */

export type Seq = number;
export type SessionId = string;

export type Usage = {
  prompt: number;
  completion: number;
  /** 命中 provider 前缀缓存的 token 数（DeepSeek 会返回 prompt_cache_hit_tokens） */
  cached?: number;
};

export type ToolCall = {
  id: string;
  name: string;
  /** 已经 JSON.parse 过的参数 */
  args: unknown;
  /** 原始流式片段拼起来的字符串。解析失败时它是唯一的排错线索，一定留着 */
  argsRaw: string;
};

export type Block =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; call: ToolCall };

/**
 * surfaceOp 决定两件事：
 *   - 这条事件是否进入模型上下文（有 surfaceOp 才会）
 *   - 它是否遮蔽别人（replace 会把 [start, end] 这些 seq 从视图里摘掉）
 */
export type SurfaceOp = 'append' | { op: 'replace'; start: Seq; end: Seq };

export type TurnEndReason = 'completed' | 'max-tokens' | 'max-steps' | 'blocked' | 'aborted' | 'error';

/** 哪些事件类型必须带 surfaceOp。Journal.append 用它做运行时校验（类型擦除不会替我们查）。 */
export const SURFACE_TYPES = new Set([
  'user/message',
  'assistant/message',
  'tool/result',
  'compaction/summary',
] as const);

type Envelope = {
  seq: Seq;
  ts: string;
};

/* ------------------------------------------------------------------ *
 * surface 事件：会进入模型上下文
 * `surfaceOp: SurfaceOp` 是必填的 —— 忘记处理遮蔽就直接编译不过。
 * ------------------------------------------------------------------ */

export type SurfaceEvent = Envelope & {
  surfaceOp: SurfaceOp;
} & (
  | {
      type: 'user/message';
      data: { text: string };
    }
  | {
      type: 'assistant/message';
      data: {
        blocks: Block[];
        usage?: Usage;
        /** 流式输出到一半被中断时置 true：用户已经看到的内容不能丢 */
        interrupted?: boolean;
      };
    }
  | {
      type: 'tool/result';
      data: { callId: string; ok: boolean; output: string };
    }
  | {
      type: 'compaction/summary';
      data: {
        summary: string;
        /** 本次遮蔽的区间，纯诊断用途（真正生效的是 surfaceOp.start/end） */
        covered: [Seq, Seq];
        tokens: { before: number; after: number };
      };
    }
);

/* ------------------------------------------------------------------ *
 * log-only 事件：不进上下文，用于回放、审计、恢复
 * `surfaceOp?: undefined` 让联合类型上访问 e.surfaceOp 合法，同时禁止误填。
 * ------------------------------------------------------------------ */

export type LogEvent = Envelope & {
  surfaceOp?: undefined;
} & (
  | {
      type: 'session/created';
      data: { id: SessionId; cwd: string; model: string };
    }
  | {
      type: 'session/forked';
      data: { from: SessionId; at: Seq };
    }
  | {
      type: 'turn/start';
      data: { turn: number };
    }
  | {
      type: 'turn/end';
      data: { turn: number; reason: TurnEndReason };
    }
  | {
      type: 'step/start';
      data: { turn: number; step: number };
    }
  | {
      type: 'step/end';
      data: { turn: number; step: number };
    }
  | {
      /** 流式草稿：崩溃后可恢复「已经看到但尚未确认」的内容 */
      type: 'assistant/stream';
      data: { blocks: Block[] };
    }
  | {
      /** 调用已发出。与 tool/result 分开，才能表达「已派发但结果未知」 */
      type: 'tool/call';
      data: { callId: string; name: string; args: unknown };
    }
  | {
      type: 'tool/failed';
      data: { callId: string; code: string; message: string };
    }
  | {
      type: 'error';
      data: { message: string };
    }
);

export type Event = SurfaceEvent | LogEvent;

/** 写入日志时不需要自己填 seq / ts，由 Journal 分配 */
export type WithoutStamps<T> = T extends unknown ? Omit<T, 'seq' | 'ts'> : never;

export type EventInput = WithoutStamps<Event>;

/**
 * 「模型看到的一条消息」，与 provider 无关。
 * 注意 content 是字符串 + 单独的 toolCalls 数组 —— 这样换 provider 时只需改一个转换函数。
 */
export type ProviderMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };
