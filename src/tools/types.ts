/**
 * 工具的**最小**形态。纯类型定义，没有任何运行时行为——
 * 注册表（ToolRegistry）在 registry.ts。
 */

import type { JsonSchema } from './schema.ts';
import type { ToolCall } from '../types.ts';

export type ToolSpec = {
  name: string;
  description: string;
  /** 直接发给模型的 JSON Schema（DeepSeek 只要这个形状） */
  parameters: JsonSchema;
};

export type Tool = ToolSpec & {
  timeoutMs?: number;

  isConcurrencySafe?: (
    args: Record<string, unknown>,
  ) => boolean;

  /** 返回值会原样成为 tool/result 的 output。**抛错也是一种结果**，由 registry 兜住 */
  execute(
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<string>;
};

export type ToolContext = {
  signal: AbortSignal;
  /** Unix 毫秒时间戳 */
  deadline: number;
};

export type ToolRunResult = { ok: boolean; output: string };

export type ToolRunOptions = {
  /** 来自整个 turn 的取消信号 */
  signal?: AbortSignal;
  /** 一次 turn 中最多同时执行的工具调用数 */
  maxParallelToolCalls?: number;
};

export type ExecutionMode =
  | 'parallel'
  | 'exclusive';

export type ExecutionGroup = {
  mode: ExecutionMode;
  calls: PreparedCall[];
};

export type PreparedCall = {
  index: number;
  call: ToolCall;
  tool: Tool;
  args: Record<string, unknown>;
  mode: ExecutionMode;
};

export type PrepareResult =
  | {
      ok: true;
      value: PreparedCall;
    }
  | {
      ok: false;
      result: ToolRunResult;
    };

/** 只挂在 executeBatch 上。prepare 失败的调用不会触发。 */
export type ToolBatchHooks = {
  /** 该调用即将执行，此时才算真正派发 */
  onDispatch?: (call: PreparedCall) => void;
  /** 该调用已经结束。不代表可以按这个顺序写 tool/result */
  onResult?: (call: PreparedCall, result: ToolRunResult) => void;
};
