/**
 * runTurn 的验收测试。**全部离线**：complete 是假的，工具是假的，
 * 断言的只有一件事——日志里的事件顺序对不对。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Session } from '../src/session.ts';
import { runTurn, type CompleteFn } from '../src/loop/agent.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { Tool } from '../src/tools/types.ts';
import { LlmError, type StreamResult } from '../src/llm/client.ts';
import type { Block, ProviderMessage } from '../src/types.ts';

function tempSession(): Session {
  return Session.create({
    cwd: process.cwd(),
    model: 'test-model',
    dir: mkdtempSync(join(tmpdir(), 'mh-agent-')),
  });
}

function textBlock(text: string): Block {
  return { type: 'text', text };
}

function callBlock(id: string, name: string, args: unknown = {}): Block {
  return { type: 'tool-call', call: { id, name, args, argsRaw: JSON.stringify(args) } };
}

/** 假模型：按剧本依次返回，并记下每次调用收到的消息 */
function scripted(results: StreamResult[]) {
  const seen: ProviderMessage[][] = [];
  const complete: CompleteFn = async (messages) => {
    seen.push(structuredClone(messages));
    return results[Math.min(seen.length - 1, results.length - 1)];
  };
  return { complete, seen };
}

function eventTypes(session: Session): string[] {
  return session.events().map((e) => e.type).filter((t) => t !== 'session/created');
}

function fakeTool(behavior: 'ok' | 'throw' = 'ok'): Tool {
  return {
    name: 'echo',
    description: '回显参数',
    parameters: { type: 'object', properties: { x: { type: 'number' } } },
    async execute(args) {
      if (behavior === 'throw') throw new Error('炸了');
      return `echoed: ${JSON.stringify(args)}`;
    },
  };
}

test('一回合纯文本：事件顺序完整，turn/end 记 completed', async () => {
  const session = tempSession();
  const { complete, seen } = scripted([{ blocks: [textBlock('你好')], finishReason: 'stop' }]);

  const outcome = await runTurn({ session, complete, tools: new ToolRegistry() }, '在吗');

  assert.deepEqual(eventTypes(session), [
    'turn/start',
    'user/message',
    'step/start',
    'assistant/message',
    'step/end',
    'turn/end',
  ]);

  const last = session.events().at(-1);
  assert.equal(last?.type, 'turn/end');
  if (last?.type === 'turn/end') {
    assert.equal(last.data.reason, 'completed');
    assert.equal(last.data.turn, 1);
  }
  assert.equal(outcome.reason, 'completed');
  assert.equal(outcome.steps, 1);
  assert.deepEqual(outcome.blocks, [textBlock('你好')]);
  assert.equal(seen[0].at(-1)?.role, 'user');
});

test('一次工具调用：tool/call 在 tool/result 之前，第二次请求能看到工具结果', async () => {
  const session = tempSession();
  const { complete, seen } = scripted([
    { blocks: [callBlock('c1', 'echo', { x: 1 })], finishReason: 'tool_calls' },
    { blocks: [textBlock('做完了')], finishReason: 'stop' },
  ]);
  const tools = new ToolRegistry().register(fakeTool());

  const outcome = await runTurn({ session, complete, tools }, '跑一下');

  assert.deepEqual(eventTypes(session), [
    'turn/start',
    'user/message',
    'step/start',
    'assistant/message',
    'tool/call',
    'tool/result',
    'step/end',
    'step/start',
    'assistant/message',
    'step/end',
    'turn/end',
  ]);

  const toolMsg = seen[1].find((m) => m.role === 'tool');
  assert.ok(toolMsg && toolMsg.role === 'tool', '第二次请求里必须有 tool 消息');
  assert.equal(toolMsg.toolCallId, 'c1');
  assert.match(toolMsg.content, /echoed/);
  assert.equal(outcome.steps, 2);
});

test('两个工具调用：结果按模型给出的顺序落盘', async () => {
  const session = tempSession();
  const { complete } = scripted([
    { blocks: [callBlock('c1', 'echo'), callBlock('c2', 'echo')], finishReason: 'tool_calls' },
    { blocks: [textBlock('都好了')], finishReason: 'stop' },
  ]);

  await runTurn({ session, complete, tools: new ToolRegistry().register(fakeTool()) }, '两个');

  const order = session.events()
    .filter((e) => e.type === 'tool/result')
    .map((e) => (e.type === 'tool/result' ? e.data.callId : ''));
  assert.deepEqual(order, ['c1', 'c2']);
});

test('步数用尽：turn/end 记 max-steps，不再继续', async () => {
  const session = tempSession();
  const { complete, seen } = scripted([{ blocks: [callBlock('c1', 'echo')], finishReason: 'tool_calls' }]);

  const outcome = await runTurn(
    { session, complete, tools: new ToolRegistry().register(fakeTool()), maxSteps: 2 },
    '停不下来',
  );

  assert.equal(outcome.reason, 'max-steps');
  assert.equal(outcome.steps, 2);
  assert.equal(seen.length, 2);
  const last = session.events().at(-1);
  assert.equal(last?.type, 'turn/end');
  if (last?.type === 'turn/end') assert.equal(last.data.reason, 'max-steps');
});

test('工具抛错：变成 ok:false 的结果，回合照常走完', async () => {
  const session = tempSession();
  const { complete } = scripted([
    { blocks: [callBlock('c1', 'echo')], finishReason: 'tool_calls' },
    { blocks: [textBlock('我看到它炸了')], finishReason: 'stop' },
  ]);

  const outcome = await runTurn(
    { session, complete, tools: new ToolRegistry().register(fakeTool('throw')) },
    '试试',
  );

  const result = session.events().find((e) => e.type === 'tool/result');
  assert.ok(result && result.type === 'tool/result');
  assert.equal(result.data.ok, false);
  assert.match(result.data.output, /^Error: 炸了/);
  assert.equal(outcome.reason, 'completed');
});

test('模型调用被取消：turn/end 记 aborted，且不向调用方抛错', async () => {
  const session = tempSession();
  const complete: CompleteFn = async () => {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  };

  const outcome = await runTurn({ session, complete, tools: new ToolRegistry() }, '算了');

  assert.equal(outcome.reason, 'aborted');
  assert.deepEqual(eventTypes(session), ['turn/start', 'user/message', 'step/start', 'turn/end']);
  const last = session.events().at(-1);
  if (last?.type === 'turn/end') assert.equal(last.data.reason, 'aborted');
});

test('被 max_tokens 截断：接着要一步，两段文本都留在历史里', async () => {
  const session = tempSession();
  const { complete, seen } = scripted([
    { blocks: [textBlock('第一段')], finishReason: 'length' },
    { blocks: [textBlock('第二段')], finishReason: 'stop' },
  ]);

  const outcome = await runTurn({ session, complete, tools: new ToolRegistry() }, '写长点');

  const assistantCount = session.events().filter((e) => e.type === 'assistant/message').length;
  assert.equal(assistantCount, 2);
  assert.equal(outcome.steps, 2);
  assert.equal(outcome.reason, 'completed');
  const firstAssistant = seen[1].find((m) => m.role === 'assistant');
  assert.ok(firstAssistant && firstAssistant.role === 'assistant');
  assert.equal(firstAssistant.content, '第一段');
});

test('模型返回错误：记 error 事件 + turn/end(error)，并向调用方抛 LlmError', async () => {
  const session = tempSession();
  const complete: CompleteFn = async () => {
    throw new LlmError('AUTH', 'bad api key', { status: 401 });
  };

  await assert.rejects(
    runTurn({ session, complete, tools: new ToolRegistry() }, '在吗'),
    (err) => err instanceof LlmError && err.code === 'AUTH',
  );

  assert.deepEqual(eventTypes(session), ['turn/start', 'user/message', 'step/start', 'error', 'turn/end']);
  const last = session.events().at(-1);
  if (last?.type === 'turn/end') assert.equal(last.data.reason, 'error');
});

test('内容被过滤：turn/end 记 blocked，已生成内容留下', async () => {
  const session = tempSession();
  const { complete } = scripted([{ blocks: [textBlock('不该说的话')], finishReason: 'content_filter' }]);

  const outcome = await runTurn({ session, complete, tools: new ToolRegistry() }, '说点啥');

  assert.equal(outcome.reason, 'blocked');
  assert.equal(outcome.steps, 1);
  const last = session.events().at(-1);
  if (last?.type === 'turn/end') assert.equal(last.data.reason, 'blocked');
  const assistant = session.events().find((e) => e.type === 'assistant/message');
  assert.ok(assistant && assistant.type === 'assistant/message');
});
