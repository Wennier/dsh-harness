import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Session,
  collectCoverage,
  projectSurface,
  toProviderMessages,
  type SessionMeta,
} from '../src/session.ts';
import type { Block, SurfaceEvent, SurfaceOp } from '../src/types.ts';

const TS = '2026-01-01T00:00:00.000Z';

/** 构造测试事件的工具函数（不落盘，纯内存） */
const user = (seq: number, text: string, surfaceOp: SurfaceOp = 'append'): SurfaceEvent => ({
  seq,
  ts: TS,
  type: 'user/message',
  data: { text },
  surfaceOp,
});

const assistant = (seq: number, blocks: Block[], surfaceOp: SurfaceOp = 'append'): SurfaceEvent => ({
  seq,
  ts: TS,
  type: 'assistant/message',
  data: { blocks, usage: { prompt: 10, completion: 5 } },
  surfaceOp,
});

const toolResult = (seq: number, callId: string, output: string, ok = true): SurfaceEvent => ({
  seq,
  ts: TS,
  type: 'tool/result',
  data: { callId, ok, output },
  surfaceOp: 'append',
});

const summary = (seq: number, start: number, end: number, text: string): SurfaceEvent => ({
  seq,
  ts: TS,
  type: 'compaction/summary',
  data: { summary: text, covered: [start, end], tokens: { before: 100, after: 10 } },
  surfaceOp: { op: 'replace', start, end },
});

const logOnly = (seq: number) => ({
  seq,
  ts: TS,
  type: 'turn/start' as const,
  data: { turn: 1 },
});

/* ------------------------------------------------------------------ *
 * 这一组现在就应该通过：它验证你拿到的输入结构和映射规则。
 * ------------------------------------------------------------------ */
describe('toProviderMessages（已实现，应全绿）', () => {
  test('user 原样映射', () => {
    const out = toProviderMessages([user(1, '你好')]);
    assert.deepEqual(out, [{ role: 'user', content: '你好' }]);
  });

  test('assistant 文本与工具调用分开存放', () => {
    const out = toProviderMessages([
      assistant(1, [
        { type: 'text', text: '我看一下文件' },
        { type: 'tool-call', call: { id: 'c1', name: 'read', args: { path: 'a.ts' }, argsRaw: '{"path":"a.ts"}' } },
      ]),
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0].role, 'assistant');
    if (out[0].role !== 'assistant') throw new Error('unreachable');
    assert.equal(out[0].content, '我看一下文件');
    assert.equal(out[0].toolCalls.length, 1);
    assert.equal(out[0].toolCalls[0].name, 'read');
  });

  test('tool/result 带上 callId（模型靠它对上号）', () => {
    const out = toProviderMessages([toolResult(1, 'c1', 'file body')]);
    assert.deepEqual(out, [{ role: 'tool', toolCallId: 'c1', content: 'file body' }]);
  });

  test('compaction/summary 变成一条带标签的 user 消息', () => {
    const out = toProviderMessages([summary(9, 2, 4, '之前聊了部署')]);
    assert.equal(out.length, 1);
    assert.equal(out[0].role, 'user');
    assert.match(out[0].content, /<compacted_history>/);
    assert.match(out[0].content, /之前聊了部署/);
  });

  test('空 assistant 消息被跳过（否则 provider 会报错）', () => {
    const out = toProviderMessages([assistant(1, [])]);
    assert.deepEqual(out, []);
  });
});

/* ------------------------------------------------------------------ *
 * TODO 1
 * ------------------------------------------------------------------ */
describe('collectCoverage（TODO 1）', () => {
  test('没有 replace 时返回空 Map', () => {
    const coverage = collectCoverage([user(1, 'a'), assistant(2, [{ type: 'text', text: 'b' }])]);
    assert.equal(coverage.size, 0);
  });

  test('replace 遮蔽闭区间：start 和 end 都在内', () => {
    const coverage = collectCoverage([user(1, 'a'), user(2, 'b'), user(3, 'c'), summary(4, 1, 3, '摘要')]);
    assert.deepEqual([...coverage.keys()].sort((x, y) => x - y), [1, 2, 3]);
    for (const seq of [1, 2, 3]) assert.equal(coverage.get(seq), 4);
  });

  test('区间外的 seq 不受影响', () => {
    const coverage = collectCoverage([user(1, 'a'), user(2, 'b'), user(3, 'c'), user(4, 'd'), summary(5, 2, 3, '摘要')]);
    assert.equal(coverage.has(1), false);
    assert.equal(coverage.has(2), true);
    assert.equal(coverage.has(4), false);
  });

  test('重叠的两个 replace：后出现者赢', () => {
    const coverage = collectCoverage([user(1, 'a'), user(2, 'b'), user(3, 'c'), summary(4, 1, 2, 'A'), summary(5, 2, 3, 'B')]);
    assert.equal(coverage.get(1), 4);
    assert.equal(coverage.get(2), 5);
    assert.equal(coverage.get(3), 5);
  });
});

/* ------------------------------------------------------------------ *
 * TODO 2
 * ------------------------------------------------------------------ */
describe('projectSurface（TODO 2）', () => {
  test('过滤掉 log-only 事件', () => {
    const surface = projectSurface([logOnly(1), user(2, 'hi')]);
    assert.deepEqual(
      surface.map((e) => e.seq),
      [2],
    );
  });

  test('去掉被遮蔽的，保留遮蔽者自己', () => {
    const surface = projectSurface([user(1, 'a'), user(2, 'b'), logOnly(3), summary(4, 1, 2, '摘要')]);
    assert.deepEqual(
      surface.map((e) => e.seq),
      [4],
    );
    assert.equal(surface[0].type, 'compaction/summary');
  });

  test('结果按 seq 升序，即使输入乱序', () => {
    const surface = projectSurface([user(3, 'c'), user(1, 'a'), user(2, 'b')]);
    assert.deepEqual(
      surface.map((e) => e.seq),
      [1, 2, 3],
    );
  });

  test('摘要排在它遮蔽区间的起点，而不是日志末尾', () => {
    // 意图：1、2 是旧历史；3 是被压缩掉的一段；4 是压缩之后用户又说的话；5 是压缩事件本身
    const surface = projectSurface([
      user(1, '第一问'),
      user(2, '第一答'),
      user(3, '这段要被压缩'),
      summary(4, 2, 3, '旧内容摘要'),
      user(5, '压缩后的新问题'),
    ]);
    // 期望：摘要出现在 position 2 的位置（也就是 "第一答 / 这段要被压缩" 原来的地方）
    assert.deepEqual(
      surface.map((e) => e.seq),
      [1, 4, 5],
    );
  });
});

/* ------------------------------------------------------------------ *
 * 端到端：你自己的 Session 类
 * ------------------------------------------------------------------ */
describe('Session.derive（依赖 TODO 1 + 2）', () => {
  function tmpDir(t: { after: (fn: () => void) => void }): string {
    const dir = mkdtempSync(join(tmpdir(), 'mh-session-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  test('一轮完整对话投影成 3 条消息', (t) => {
    const dir = tmpDir(t);
    const session = Session.create({ cwd: '/tmp', model: 'deepseek-chat', dir });

    session.append({ type: 'user/message', data: { text: '读一下 a.ts' }, surfaceOp: 'append' });
    session.append({
      type: 'assistant/message',
      data: {
        blocks: [
          { type: 'text', text: '好' },
          { type: 'tool-call', call: { id: 'c1', name: 'read', args: { path: 'a.ts' }, argsRaw: '{"path":"a.ts"}' } },
        ],
      },
      surfaceOp: 'append',
    });
    session.append({ type: 'tool/result', data: { callId: 'c1', ok: true, output: 'export {}' }, surfaceOp: 'append' });

    const messages = session.derive();
    assert.equal(messages.length, 3);
    assert.deepEqual(
      messages.map((m) => m.role),
      ['user', 'assistant', 'tool'],
    );
  });

  test('压缩后历史只剩摘要（但原始事件仍然在 events() 里）', (t) => {
    const dir = tmpDir(t);
    const session = Session.create({ cwd: '/tmp', model: 'deepseek-chat', dir });

    session.append({ type: 'user/message', data: { text: '第一问' }, surfaceOp: 'append' });
    session.append({ type: 'assistant/message', data: { blocks: [{ type: 'text', text: '第一答' }] }, surfaceOp: 'append' });
    session.append({ type: 'user/message', data: { text: '第二问' }, surfaceOp: 'append' });

    // 把上面三条（seq 2..4）压缩成一条摘要
    session.append({
      type: 'compaction/summary',
      data: { summary: '用户问了两个问题，答了一个', covered: [2, 4], tokens: { before: 300, after: 30 } },
      surfaceOp: { op: 'replace', start: 2, end: 4 },
    });

    const messages = session.derive();
    assert.equal(messages.length, 1);
    assert.match(messages[0].content, /<compacted_history>/);

    // 关键：日志里一条都没少
    assert.equal(session.events().length, 5);
    assert.equal(session.replay().includes('第一问'), true);
  });

  test('list 能带回会话元信息', (t) => {
    const dir = tmpDir(t);
    const session = Session.create({ cwd: '/tmp/x', model: 'deepseek-reasoner', dir });
    const metas: SessionMeta[] = Session.list(dir);
    assert.equal(metas.length, 1);
    assert.equal(metas[0].id, session.id);
    assert.equal(metas[0].model, 'deepseek-reasoner');
    assert.equal(metas[0].cwd, '/tmp/x');
  });
});
