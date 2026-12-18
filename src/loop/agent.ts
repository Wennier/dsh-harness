/**
 * M0 的心脏：**一个 turn 里到底发生什么**。
 *
 * 这里只做「一轮」，不做 REPL、不做压缩、不做权限。等这个函数对了，
 * 后面所有模块都是往它周围加东西。
 */

import type { Block, ProviderMessage, TurnEndReason } from '../types.ts';
import type { Session } from '../session.ts';
import type { Delta, StreamResult } from '../llm/client.ts';
import type { ToolRegistry } from '../tools/registry.ts';
import type { ToolSpec } from '../tools/types.ts';

/**
 * 调模型的抽象。**真实实现在 main.ts 里注入**（`streamChat`），测试里注入假模型。
 * 有了这个类型，runTurn 的所有测试都不用联网。
 */
export type CompleteFn = (
  messages: ProviderMessage[],
  opts: { tools: ToolSpec[]; signal?: AbortSignal; onDelta?: (d: Delta) => void },
) => Promise<StreamResult>;

export type RunTurnDeps = {
  session: Session;
  complete: CompleteFn;
  tools: ToolRegistry;
  /** 一个 turn 最多几步，防止工具调用死循环。默认 12 */
  maxSteps?: number;
};

export type TurnOutcome = {
  reason: TurnEndReason;
  steps: number;
  /** 最后一步 assistant 产出的内容，方便 REPL 显示 */
  blocks: Block[];
};

export type RunTurnOptions = {
  signal?: AbortSignal;
  onDelta?: (d: Delta) => void;
};


/**
 * 跑完一个 turn：写用户消息 → 反复「问模型 → 执行工具」→ 写结束原因。
 *
 * 事件顺序（**测试就是按这个断言的，别改顺序**）：
 *
 *   turn/start { turn }
 *   user/message { text }
 *   ┌─ step/start { turn, step }
 *   │  assistant/message { blocks, usage? }
 *   │  若有工具调用：每个调用真正启动时写 tool/call（log-only），
 *   │               整批结束后按模型顺序写 tool/result { callId, ok, output }
 *   └─ step/end { turn, step }
 *   继续的条件：还有工具调用
 *   turn/end { turn, reason }
 *
 * M1 规则（已完成）：
 *   1. `turn` 编号 = 日志里已有的 turn/start 数量 + 1；`step` 从 1 开始。
 *   2. 每步都重新 `session.derive()` 拿消息——不要缓存，否则工具结果喂不回去。
 *   3. `tool/call` 在该调用真正启动时落盘，不在整批开始前一次性写完。
 *   4. 工具抛错不用管：registry.run 已把它变 ok:false 的结果，照常继续。
 *   5. 没有工具调用 → turn/end('completed')。
 *   6. 达到 maxSteps 还有工具调用 → turn/end('max-steps')。
 *
 * M2 规则（现在要写的）：
 *   7. finishReason === 'content_filter' → 已生成内容留下，turn/end('blocked')。
 *   8. finishReason === 'length' → 不结束，接着下一步续写（这段 assistant 已进历史）。
 *   9. complete 抛 AbortError → turn/end('aborted')，正常返回不抛错（不写 step/end）。
 *   10. complete 抛 LlmError → 记 error 事件 + turn/end('error')，再把错误抛给调用方。
 *
 * 验收：test/agent.test.ts 的 9 个用例（纯文本 / 一次工具 / 两个工具 / 工具抛错 /
 *   max-steps / 截断续写 / 取消 / 模型错误 / 内容过滤）。
 */
export async function runTurn(
  deps: RunTurnDeps,
  input: string,
  opts: RunTurnOptions = {},
): Promise<TurnOutcome> {
  const turn = deps.session.events().filter(e => e.type === 'turn/start').length + 1;
  const MAX_STEPS = deps.maxSteps ?? 12;
  let lastBlocks: Block[] = []

  function finish(
    reason: TurnEndReason,
    steps: number,
    blocks: Block[],
  ): TurnOutcome {
    deps.session.append({
      type: 'turn/end',
      data: { turn, reason },
    });
    return {
      reason,
      steps,
      blocks,
    };
  }

  deps.session.append({ type: 'turn/start', data: { turn } });
  deps.session.append({ type: 'user/message', data: { text: input }, surfaceOp: 'append' });

  for (let step = 1; step <= MAX_STEPS; step++) {
    deps.session.append({ type: 'step/start', data: { turn, step } });
    if (opts.signal?.aborted) {
      return finish(
        'aborted',
        step,
        lastBlocks,
      );
    }
    let res: StreamResult;
    try {
      res = await deps.complete(
        deps.session.derive(),
        {
          tools: deps.tools.specs(),
          signal: opts.signal,
          onDelta: opts.onDelta,
        },
      );
    } catch (err) {
      const aborted = opts.signal?.aborted || (err as Error)?.name === 'AbortError';
      if (aborted) {
        return finish(
          'aborted',
          step,
          lastBlocks,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      deps.session.append({
        type: 'error',
        data: { message },
      });
      finish('error', step, lastBlocks);
      throw err;
    }
    lastBlocks = res.blocks;
    deps.session.append({
      type: 'assistant/message',
      data: res.usage ? { blocks: lastBlocks, usage: res.usage } : { blocks: lastBlocks },
      surfaceOp: 'append',
    });
    
    if (opts.signal?.aborted) {
      return finish(
        'aborted',
        step,
        lastBlocks,
      );
    }

    if (res.finishReason === 'content_filter') {
      deps.session.append({ type: 'step/end', data: { turn, step } });
      return finish('blocked', step, lastBlocks);
    }

    const toolCalls = res.blocks.filter(b => b.type === 'tool-call');
    if(toolCalls.length === 0) {
      deps.session.append({ type: 'step/end', data: { turn, step } });

      if (res.finishReason === 'length') {
        if (step === MAX_STEPS) {
          return finish('max-tokens', step, lastBlocks);
        }
        continue;
      }

      return finish('completed', step, lastBlocks);
    }

    if (opts.signal?.aborted) {
      return finish('aborted', step, lastBlocks);
    }
    
    const results = await deps.tools.executeBatch(
      toolCalls.map(b => b.call),
      {
        signal: opts.signal,
        onDispatch: (prepared) => {
          deps.session.append({
            type: 'tool/call',
            data: {
              callId: prepared.call.id,
              name: prepared.call.name,
              args: prepared.call.args,
            },
          });
        },
      },
    );

    for (let i = 0; i < results.length; i++) {
      deps.session.append({
        type: 'tool/result', surfaceOp: 'append',
        data: { callId: toolCalls[i].call.id, ok: results[i].ok, output: results[i].output },
      });
    }

    if (opts.signal?.aborted) {
      return finish('aborted', step, lastBlocks);
    }

    deps.session.append({ type: 'step/end', data: { turn, step } });
  }

  return finish('max-steps', MAX_STEPS, lastBlocks);
}
