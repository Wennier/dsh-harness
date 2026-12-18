/**
 * 调 runTurn 用的放大镜。
 *
 * 跟测试的区别：测试只告诉你「哪条断言挂了」，这个脚本让你看见**每一次模型请求收到了什么、
 * 日志里到底落了什么**。实现 runTurn 时反复跑它，比盯着 assert 报错快得多。
 *
 *   node scripts/debug-turn.ts            # 一次工具调用（默认）
 *   node scripts/debug-turn.ts text       # 纯文本
 *   node scripts/debug-turn.ts abort      # 模型调用被取消
 *   node scripts/debug-turn.ts error      # complete 抛 LlmError(AUTH)
 *
 * 改 responses 里的剧本就能试别的分支，不用联网、不用 API key。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Session } from '../src/session.ts';
import { runTurn, type CompleteFn } from '../src/loop/agent.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { Tool } from '../src/tools/types.ts';
import { LlmError, type StreamResult } from '../src/llm/client.ts';
import type { Event, ProviderMessage } from '../src/types.ts';

const scenario = process.argv[2] ?? 'tool';

const echoTool: Tool = {
  name: 'echo',
  description: '回显参数',
  parameters: { type: 'object', properties: { x: { type: 'number' } } },
  async execute(args) {
    return `echoed: ${JSON.stringify(args)}`;
  },
};

const text = (t: string) => ({ type: 'text' as const, text: t });

const responses: Record<string, StreamResult[]> = {
  text: [
    { blocks: [text('你好，我在。')], finishReason: 'stop' },
  ],
  tool: [
    {
      blocks: [{ type: 'tool-call', call: { id: 'c1', name: 'echo', args: { x: 1 }, argsRaw: '{"x":1}' } }],
      finishReason: 'tool_calls',
    },
    { blocks: [text('读到了，x=1。')], finishReason: 'stop' },
  ],
  abort: [],
};

let call = 0;
const complete: CompleteFn = async (messages) => {
  call += 1;
  console.log(`\n──────── 第 ${call} 次请求（${messages.length} 条消息）────────`);
  for (const m of messages) console.log(`  ${m.role.padEnd(9)} ${preview(m)}`);

  if (scenario === 'abort') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  if (scenario === 'error') {
    throw new LlmError('AUTH', '认证失败（401）：invalid api key', { status: 401 });
  }
  const script = responses[scenario] ?? responses.tool;
  return script[Math.min(call - 1, script.length - 1)];
};

function preview(m: ProviderMessage): string {
  if (m.role === 'tool') return `[${m.toolCallId}] ${oneLine(m.content)}`;
  if (m.role === 'assistant') {
    const calls = m.toolCalls.map((c) => `${c.name}(${c.argsRaw})`).join(', ');
    return `${oneLine(m.content)}${calls ? `  ⟶ 调用 ${calls}` : ''}`;
  }
  return oneLine(m.content);
}

function oneLine(s: string): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > 70 ? `${flat.slice(0, 70)}…` : flat;
}

function brief(e: Event): string {
  switch (e.type) {
    case 'turn/start':
    case 'step/start':
    case 'step/end':
      return JSON.stringify(e.data);
    case 'turn/end':
      return JSON.stringify(e.data);
    case 'user/message':
      return oneLine(e.data.text);
    case 'assistant/message':
      return `${e.data.blocks.length} block(s)${e.data.usage ? `, ${e.data.usage.promptTokens}+${e.data.usage.completionTokens} tok` : ''}`;
    case 'tool/call':
      return `${e.data.callId} ${e.data.name}(${JSON.stringify(e.data.args)})`;
    case 'tool/result':
      return `${e.data.callId} ok=${e.data.ok} ${oneLine(e.data.output)}`;
    case 'error':
      return oneLine(e.data.message);
    default:
      return '';
  }
}

const session = Session.create({
  cwd: process.cwd(),
  model: 'debug',
  dir: mkdtempSync(join(tmpdir(), 'mh-debug-')),
});

console.log(`场景：${scenario}｜会话：${session.id}`);

try {
  const outcome = await runTurn({ session, complete, tools: new ToolRegistry().register(echoTool) }, '帮我看看');
  console.log(`\n结果：${outcome.reason}，${outcome.steps} 步`);
} catch (err) {
  if (err instanceof LlmError) {
    console.log(`\nrunTurn 抛错了：LlmError ${err.code}（status=${err.status ?? '-'}，retryable=${err.retryable}）`);
    console.log(`  ${err.message}`);
  } else {
    console.log(`\nrunTurn 抛错了：${(err as Error).name} ${(err as Error).message}`);
  }
}

console.log('\n──────── 日志（▸ 会进历史，◆ 遮蔽，空格 log-only）────────');
for (const e of session.events()) {
  const flag = e.surfaceOp === undefined ? ' ' : e.surfaceOp === 'append' ? '▸' : '◆';
  console.log(`${flag} #${String(e.seq).padStart(3)} ${e.type.padEnd(18)} ${brief(e)}`);
}

console.log('\n──────── 模型此刻会看到（derive）────────');
try {
  for (const m of session.derive()) console.log(`  ${m.role.padEnd(9)} ${preview(m)}`);
} catch (err) {
  console.log(`  derive() 失败：${(err as Error).message}`);
}
