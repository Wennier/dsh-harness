import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Config } from '../../src/config.ts';
import { LlmError } from '../../src/llm/client.ts';
import { streamChat } from '../../src/llm/deepseek.ts';
import { runTurn, type CompleteFn } from '../../src/loop/agent.ts';
import { Session } from '../../src/session.ts';
import { readTool, writeTool } from '../../src/tools/builtin.ts';
import { ToolRegistry } from '../../src/tools/registry.ts';
import type { Tool } from '../../src/tools/types.ts';
import type { Event } from '../../src/types.ts';
import type { Check, EvalCase, Observation } from './cases.ts';

type TrialOptions = {
  dir: string;
  model: string;
  complete: CompleteFn;
  maxSteps: number;
  timeoutMs: number;
};

type TrialFailure = {
  verdict: 'fail' | 'infra_error';
  code: string;
  detail: string;
};

export function liveComplete(config: Config): CompleteFn {
  return (messages, options) => streamChat(config, messages, options);
}

function fileName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim().replace(/^\.\//, '') : '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) {
    throw new Error('评测工具只接受工作目录内的单层相对文件名');
  }
  return name;
}

function ordinaryFile(stat: ReturnType<typeof lstatSync> | undefined): boolean {
  return stat?.isFile() === true && stat.nlink === 1;
}

function scopedFileTool(tool: Tool, cwd: string, onSuccess?: (path: string) => void): Tool {
  return {
    ...tool,
    description: `${tool.description} 评测中只接受工作目录下的单层相对文件名。`,
    async execute(args, ctx) {
      const path = fileName(args.path);
      const stat = lstatSync(join(cwd, path), { throwIfNoEntry: false });
      if (stat && !ordinaryFile(stat)) throw new Error('评测工具只操作普通文件');
      const output = await tool.execute({ ...args, path }, ctx);
      onSuccess?.(path);
      return output;
    },
  };
}

function snapshot(cwd: string): Map<string, string | null> {
  return new Map(readdirSync(cwd).sort().map(name => {
    const path = join(cwd, name);
    return [name, ordinaryFile(lstatSync(path)) ? readFileSync(path, 'utf8') : null];
  }));
}

function metrics(events: readonly Event[]) {
  const messages = events.filter(event => event.type === 'assistant/message');
  const usage = messages.flatMap(event => event.data.usage ? [event.data.usage] : []);
  const results = events.filter(event => event.type === 'tool/result');
  return {
    turnReasons: events.filter(event => event.type === 'turn/end').map(event => event.data.reason),
    steps: events.filter(event => event.type === 'step/start').length,
    proposedCalls: messages.reduce(
      (total, event) => total + event.data.blocks.filter(block => block.type === 'tool-call').length, 0,
    ),
    dispatchedCalls: events.filter(event => event.type === 'tool/call').length,
    failedToolResults: results.filter(event => !event.data.ok).length,
    usage: {
      reported: usage.length,
      assistantMessages: messages.length,
      prompt: usage.length ? usage.reduce((sum, item) => sum + item.prompt, 0) : null,
      completion: usage.length ? usage.reduce((sum, item) => sum + item.completion, 0) : null,
    },
  };
}

function failureFor(error: unknown): TrialFailure {
  if (error instanceof LlmError) {
    return {
      verdict: error.code === 'BAD_REQUEST' || error.code === 'CONTEXT_OVERFLOW' ? 'fail' : 'infra_error',
      code: error.code,
      detail: `模型请求失败${error.status === undefined ? '' : `（HTTP ${error.status}）`}`,
    };
  }
  return {
    verdict: 'infra_error',
    code: 'RUNNER_ERROR',
    detail: error instanceof Error ? error.message : String(error),
  };
}

export async function runTrial(testCase: EvalCase, options: TrialOptions) {
  mkdirSync(options.dir);
  const cwd = join(options.dir, 'workspace');
  const observations: Observation[] = [];
  const readFiles = new Set<string>();
  const controller = new AbortController();
  let session: Session | undefined;
  let failure: TrialFailure | undefined;
  let checks: Check[] = [];
  let elapsedMs: number | null = null;
  try {
    mkdirSync(cwd);
    for (const [name, text] of Object.entries(testCase.fixtures)) {
      writeFileSync(join(cwd, fileName(name)), text, { flag: 'wx' });
    }
    session = Session.create({ cwd, model: options.model, dir: join(options.dir, 'sessions') });
    const tools = new ToolRegistry()
      .register(scopedFileTool(readTool(cwd), cwd, path => readFiles.add(path)))
      .register(scopedFileTool(writeTool(cwd, testCase.sandboxMode), cwd));

    const started = performance.now();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    try {
      for (const input of testCase.turns) {
        const outcome = await runTurn(
          { session, complete: options.complete, tools, maxSteps: options.maxSteps },
          input,
          { signal: controller.signal },
        );
        observations.push({ outcome, files: snapshot(cwd) });
        if (outcome.reason !== 'completed' || controller.signal.aborted) break;
      }
    } finally {
      clearTimeout(timer);
      elapsedMs = Math.round(performance.now() - started);
    }
  } catch (error) {
    failure = failureFor(error);
  }
  if (controller.signal.aborted) {
    failure = { verdict: 'fail', code: 'TASK_TIMEOUT', detail: '试跑达到整题时间预算' };
  }
  const trialMetrics = { ...metrics(session?.events() ?? []), readFiles: [...readFiles].sort() };
  try {
    checks = testCase.grade(observations, trialMetrics);
  } catch (error) {
    failure ??= failureFor(error);
  }
  const result = {
    caseId: testCase.id,
    sandboxMode: testCase.sandboxMode,
    verdict: failure?.verdict ?? (checks.length > 0 && checks.every(check => check.passed) ? 'pass' : 'fail'),
    failure,
    elapsedMs,
    checks,
    metrics: trialMetrics,
    trace: session ? relative(options.dir, session.path) : null,
  };
  writeFileSync(join(options.dir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  return result;
}
