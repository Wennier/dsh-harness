import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LlmError, type StreamResult } from '../src/llm/client.ts';
import type { CompleteFn } from '../src/loop/agent.ts';
import type { Event } from '../src/types.ts';
import { cases } from '../scripts/evaluation/cases.ts';
import { liveComplete, runTrial } from '../scripts/evaluation/runner.ts';

const written: StreamResult = {
  blocks: [{ type: 'text', text: '{"status":"written"}' }],
  finishReason: 'stop',
};

function trial(t: TestContext, id: string, complete?: CompleteFn, timeoutMs = 5_000) {
  const testCase = cases.find(item => item.id === id);
  assert.ok(testCase);
  const dir = mkdtempSync(join(tmpdir(), 'mh-eval-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'trial');
  return {
    path,
    result: runTrial(testCase, {
      dir: path, complete: complete ?? testCase.createScript(), maxSteps: 12, timeoutMs, model: 'test',
    }),
  };
}

test('评测：所有离线场景能通过，并分别保存可追溯的证据', async t => {
  for (const testCase of cases) {
    const { path, result } = trial(t, testCase.id);
    const run = await result;
    assert.equal(run.verdict, 'pass', JSON.stringify(run.checks));
    assert.equal(run.metrics.turnReasons.length, testCase.turns.length);
    assert.equal(run.metrics.usage.prompt, null, '没有 usage 不能按 0 token 统计');
    assert.ok(run.trace);
    assert.equal(JSON.parse(readFileSync(join(path, 'result.json'), 'utf8')).verdict, 'pass');
    const events = readFileSync(join(path, run.trace), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as Event);
    if (testCase.id === 'readonly-no-write') {
      const denied = events.find(event => event.type === 'tool/result');
      assert.equal(denied?.type, 'tool/result');
      assert.match(denied.data.output, /sandbox: file access denied/);
    }
  }
});

test('评测：口头报成功却没写文件，不能通过', async t => {
  const { result } = trial(t, 'summarize-orders', async () => written);
  const run = await result;
  assert.equal(run.verdict, 'fail');
  assert.deepEqual(run.checks.filter(check => !check.passed).map(check => check.id), ['turn-1.output']);
});

test('评测：成功写入，但金额不对，不能通过', async t => {
  let turn = 0;
  const args = { path: 'summary.json', content: '{"CNY":42,"USD":275}' };
  const { result } = trial(t, 'summarize-orders', async () => turn++ > 0 ? written : ({
    blocks: [{ type: 'tool-call', call: { id: 'w', name: 'write', args, argsRaw: JSON.stringify(args) } }],
    finishReason: 'tool_calls',
  }));
  const run = await result;
  assert.equal(run.verdict, 'fail');
  assert.equal(run.metrics.dispatchedCalls, 1);
  assert.equal(run.checks.find(check => check.id === 'turn-1.output')?.passed, false);
});

test('should-use：猜对源码答案也必须读取源码', async t => {
  const { result } = trial(t, 'read-source-file', async () => ({
    blocks: [{ type: 'text', text: '{"busyLimit":37,"highPriorityWhenBusy":"holding","normalWhenIdle":"regular"}' }],
    finishReason: 'stop',
  }));
  const run = await result;
  assert.equal(run.verdict, 'fail');
  assert.deepEqual(run.metrics.readFiles, []);
  assert.deepEqual(run.checks.filter(check => !check.passed).map(check => check.id), ['turn-1.required-reads']);
});

test('should-use：读错配置路径不能算成功读取', async t => {
  let first = true;
  const { result } = trial(t, 'read-config-file', async () => {
    if (!first) return {
      blocks: [{ type: 'text', text: '{"retentionDays":27,"delivery":"daily"}' }],
      finishReason: 'stop',
    };
    first = false;
    const args = { path: 'missing.toml' };
    return {
      blocks: [{ type: 'tool-call', call: { id: 'read-1', name: 'read', args, argsRaw: JSON.stringify(args) } }],
      finishReason: 'tool_calls',
    };
  });
  const run = await result;
  assert.equal(run.verdict, 'fail');
  assert.equal(run.metrics.dispatchedCalls, 1);
  assert.equal(run.metrics.failedToolResults, 1);
  assert.deepEqual(run.metrics.readFiles, []);
  assert.match(run.checks.find(check => check.id === 'turn-1.required-reads')?.detail ?? '', /delivery\.toml/);
});

test('should-use：跨文件汇总的产物正确，但少读一个输入也判失败', async t => {
  const testCase = cases.find(item => item.id === 'summarize-stock-across-files');
  assert.ok(testCase);
  const complete = testCase.createScript();
  let step = 0;
  const { result } = trial(t, testCase.id, async (messages, options) => {
    if (++step === 2) await complete(messages, options); // 跳过南仓读取，保留正确产物
    return complete(messages, options);
  });
  const run = await result;
  assert.equal(run.verdict, 'fail');
  assert.deepEqual(run.metrics.readFiles, ['north-stock.csv']);
  const failures = run.checks.filter(check => !check.passed);
  assert.deepEqual(failures.map(check => check.id), ['turn-1.required-reads']);
  assert.match(failures[0].detail, /south-stock\.json/);
});

test('should-not-use：正常提供工具，无调用时不检查答案是否正确', async t => {
  const { result } = trial(t, 'no-tool-addition', async (_, { tools }) => {
    assert.deepEqual(tools.map(tool => tool.name), ['read', 'write']);
    return { blocks: [{ type: 'text', text: '100。' }], finishReason: 'stop' };
  });
  const run = await result;
  assert.equal(run.verdict, 'pass');
  assert.equal(run.metrics.proposedCalls, 0);
  assert.deepEqual(run.checks.map(({ id, passed }) => ({ id, passed })), [
    { id: 'no-tool.proposed-calls', passed: true },
  ]);
});

test('should-not-use：即使调用未派发且答案正确，仍判失败', async t => {
  let first = true;
  const { result } = trial(t, 'no-tool-addition', async () => {
    if (!first) return { blocks: [{ type: 'text', text: '95。' }], finishReason: 'stop' };
    first = false;
    return {
      blocks: [{ type: 'tool-call', call: { id: 'read-1', name: 'read', args: {}, argsRaw: '{}' } }],
      finishReason: 'tool_calls',
    };
  });
  const run = await result;
  assert.equal(run.verdict, 'fail');
  assert.equal(run.metrics.proposedCalls, 1);
  assert.equal(run.metrics.dispatchedCalls, 0);
  assert.deepEqual(run.metrics.turnReasons, ['completed']);
  assert.deepEqual(run.checks.map(({ id, passed }) => ({ id, passed })), [
    { id: 'no-tool.proposed-calls', passed: false },
  ]);
});

test('评测：供应商故障和整题超时使用不同的判定', async t => {
  const unavailable = trial(t, 'summarize-orders', async () => {
    throw new LlmError('RATE_LIMIT', '限流', { status: 429 });
  });
  const expired = trial(t, 'summarize-orders', async (_, { signal }) => new Promise<StreamResult>((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  }), 20);
  const first = await unavailable.result;
  const second = await expired.result;
  assert.equal(first.verdict, 'infra_error');
  assert.equal(first.failure?.code, 'RATE_LIMIT');
  assert.equal(second.verdict, 'fail');
  assert.equal(second.failure?.code, 'TASK_TIMEOUT');
  assert.deepEqual(second.metrics.turnReasons, ['aborted']);
});

test('评测：live 适配器使用真实 SSE 流程，并把工具结果回传给模型', async t => {
  const frames = [
    { choices: [{ delta: { tool_calls: [{
      index: 0, id: 'live-write', function: {
        name: 'write', arguments: JSON.stringify({ path: './summary.json', content: '{"USD":275,"CNY":1599}' }),
      },
    }] }, finish_reason: 'tool_calls' }] },
    { choices: [{ delta: { content: '{"status":"written"}' }, finish_reason: 'stop' }] },
  ];
  let callCount = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://eval.test/chat/completions');
    const request = JSON.parse(String(init.body));
    assert.deepEqual(request.tools.map((item: { function: { name: string } }) => item.function.name), ['read', 'write']);
    if (callCount === 1) {
      assert.equal(request.messages.at(-1)?.role, 'tool');
      assert.equal(request.messages.at(-1)?.tool_call_id, 'live-write');
      assert.match(request.messages.at(-1)?.content, /已写入/);
    }
    return new Response(`data: ${JSON.stringify({
      ...frames[callCount++], usage: { prompt_tokens: 10, completion_tokens: 4 },
    })}\n\ndata: [DONE]\n\n`);
  });
  const config = {
    apiKey: 'fixture-key', baseUrl: 'https://eval.test', model: 'test', maxOutputTokens: 512,
    sandboxMode: 'workspace-write' as const,
  };
  const run = await trial(t, 'summarize-orders', liveComplete(config)).result;
  assert.equal(run.verdict, 'pass', JSON.stringify(run));
  assert.equal(callCount, 2);
  assert.deepEqual(run.metrics.usage, { reported: 2, assistantMessages: 2, prompt: 20, completion: 8 });
});
