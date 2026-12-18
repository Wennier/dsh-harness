/**
 * 工具注册表 + 唯一的执行入口。
 *
 * 它**不认识具体工具**（哪个工具由 main.ts 注册进来），只负责四件事：
 * 查名 → 验参 → 执行 → 兜错。设计见 docs/tools-design.md §5。
 */

import { validate } from './schema.ts';
import type { ToolCall } from '../types.ts';
import type {
  ExecutionMode, 
  Tool,
  ToolContext,
  ToolRunOptions,
  ToolRunResult,
  ToolSpec,
  PrepareResult,
  PreparedCall,
  ExecutionGroup,
  ToolBatchHooks,
} from './types.ts';

const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_PARALLEL = 10;

class ToolTimeoutError extends Error {
  constructor(toolName: string, timeoutMs: number) {
    super(`工具 ${toolName} 超时（${timeoutMs}ms）`);
    this.name = 'ToolTimeoutError';
  }
}

class ToolAbortedError extends Error {
  constructor(toolName: string) {
    super(`工具 ${toolName} 被主动终止`);
    this.name = 'ToolAbortedError';
  }
}

export class ToolRegistry {
  #tools = new Map<string, Tool>();

  register(tool: Tool): this {
    this.#tools.set(tool.name, tool);
    return this;
  }

  get(name: string): Tool | undefined {
    return this.#tools.get(name);
  }

  specs(): ToolSpec[] {
    return [...this.#tools.values()].map(({ name, description, parameters }) => ({ name, description, parameters }));
  }

  prepare(call: ToolCall, index: number): PrepareResult {
    const tool = this.#tools.get(call.name);
    if (!tool) {
      return {
        ok: false,
        result: {
          ok: false,
          output: `Error: 没有名为 "${call.name}" 的工具`
        }
      }
    }

    const rawArgs = call.args ?? {};
    const argsErrors = validate(tool.parameters, rawArgs ?? {});
    if (argsErrors.length > 0) {
      return {
        ok: false,
        result: {
          ok: false,
          output: `Error: 参数不合法: ${argsErrors.join('; ')}`
        }
      }
    }
    const args = rawArgs as Record<string, unknown>;
    return {
      ok: true,
      value: {
        index,
        call,
        tool,
        args,
        mode: this.executionMode(tool, args),
      }
    }
  }

  async executePrepared(prepared: PreparedCall, opts: ToolRunOptions): Promise<ToolRunResult> {
    const { tool, args } = prepared;
    try {
      const timeoutMs =
        tool.timeoutMs ??
        DEFAULT_TOOL_TIMEOUT_MS;
      const output = await this.runWithTimeout(
        (ctx) => tool.execute(args, ctx),
        tool.name,
        timeoutMs,
        opts.signal,
      );
      return {
        ok: true,
        output,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        output: `Error: ${message}`,
      };
    }
  }

  async executeBatch(calls: ToolCall[], opts: ToolRunOptions & ToolBatchHooks): Promise<ToolRunResult[]> {
    const results = new Array(calls.length);
    const preparedCalls: PreparedCall[] = [];
    for (let i = 0; i < calls.length; i++) {
      const prepared = this.prepare(calls[i], i);
      if (!prepared.ok) {
        results[i] = prepared.result;
        continue;
      }
      preparedCalls.push(prepared.value);
    }

    const runOne = async (call: PreparedCall): Promise<ToolRunResult> => {
      opts.onDispatch?.(call);
      const result = await this.executePrepared(call, opts);
      opts.onResult?.(call, result);
      return result;
    };

    const groups = this.buildGroups(preparedCalls);
    for (const group of groups) {
      if (group.mode === 'parallel') {
        const groupResults = await this.runPool(
          group.calls,
          opts.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL,
          (call) => runOne(call),
        );
        for (let i = 0; i < group.calls.length; i++) {
          const call = group.calls[i];
          results[call.index] = groupResults[i];
        }
        continue;
      }
      results[group.calls[0].index] = await runOne(group.calls[0]);
    }

    return results;
  }


  /**
   * 执行一次调用。**永远返回结果，永远不抛**——这是 M0 就要立下的规矩：
   * 工具失败是模型要处理的信息，不是进程要崩的理由。
   */
  async run(call: ToolCall, opts: ToolRunOptions): Promise<ToolRunResult> {
    const prepared = this.prepare(call, 0);
    if (!prepared.ok) {
      return prepared.result;
    }
    return this.executePrepared(prepared.value, opts);
  }

  async runWithTimeout<T>(
    task: (ctx: ToolContext) => Promise<T>,
    toolName: string,
    timeoutMs: number,
    parentSignal?: AbortSignal,
  ) {
    if (parentSignal?.aborted) {
      throw new ToolAbortedError(toolName);
    }

    const controller = new AbortController();
    const deadline = Date.now() + timeoutMs;
    const timeoutError = new ToolTimeoutError(toolName, timeoutMs);
    let timedOut = false;

    // 工具开始执行时，监听用户是否取消
    const onParentAbort = () => {
      controller.abort(parentSignal?.reason);
    };
    parentSignal?.addEventListener('abort', onParentAbort, {
      once: true,
    });

    let onAbort: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(
          controller.signal.reason ??
            new ToolAbortedError(toolName),
        );
      };
      controller.signal.addEventListener('abort', onAbort, {
        once: true,
      });
    });

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(timeoutError);
    }, timeoutMs);

    try {
      // 放进 Promise.then，确保 task 同步抛错也能被捕获。
      const execution = Promise.resolve().then(() =>
        task({
          signal: controller.signal,
          deadline,
        }),
      );
      return await Promise.race([execution, aborted]);
    } catch (err) {
      if (timedOut) throw timeoutError;
      if (parentSignal?.aborted) {
        throw new ToolAbortedError(toolName);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener(
        'abort',
        onAbort!,
      );
      parentSignal?.removeEventListener(
        'abort',
        onParentAbort,
      );
    }
  }

  executionMode(
    tool: Tool,
    args: Record<string, unknown>,
  ): ExecutionMode {
    try {
      return tool.isConcurrencySafe?.(args) === true
        ? 'parallel'
        : 'exclusive';
    } catch {
      return 'exclusive';
    }
  }

  buildGroups(
    calls: readonly PreparedCall[],
  ): ExecutionGroup[] {
    const groups: ExecutionGroup[] = [];
    let parallelCalls: PreparedCall[] = [];

    const flushParallel = () => {
      if (parallelCalls.length === 0) return;
      groups.push({
        mode: 'parallel',
        calls: parallelCalls,
      });
      parallelCalls = [];
    };

    for (const call of calls) {
      if (call.mode === 'parallel') {
        parallelCalls.push(call);
        continue;
      }

      flushParallel();
      groups.push({
        mode: 'exclusive',
        calls: [call],
      });
    }

    flushParallel();
    return groups;
  }

  async runPool<T, R>(
    items: T[],
    limit: number,
    worker: (item: T, index: number) => Promise<R>
  ) {
      if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(
          `并发数必须是正整数，实际为 ${limit}`,
        );
      }
      const results = new Array<R>(items.length);
      let nextIndex = 0;
      async function runWorker() {
        while (true) {
          const index = nextIndex++;
          if (index >= items.length) {
            return;
          }
          results[index] = await worker(
            items[index],
            index,
          );
        }
      }
      const workerCount = Math.min(
        limit,
        items.length,
      );
      const workers = Array.from(
        { length: workerCount },
        () => runWorker(),
      );
      await Promise.all(workers);
      return results;
  }
}
