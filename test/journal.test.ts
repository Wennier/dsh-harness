import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal.ts';

function tmpFile(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'mh-journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'test.jsonl');
}

test('append 分配递增 seq，并立刻落盘', (t) => {
  const path = tmpFile(t);
  const journal = Journal.open(path);

  const a = journal.append({ type: 'turn/start', data: { turn: 1 } });
  const b = journal.append({ type: 'user/message', data: { text: '你好' }, surfaceOp: 'append' });

  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.equal(journal.lastSeq, 2);

  // 落盘验证：不依赖内存状态，重新读文件
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[1]), b);
});

test('重新打开能恢复全部事件', (t) => {
  const path = tmpFile(t);
  const first = Journal.open(path);
  first.append({ type: 'turn/start', data: { turn: 1 } });
  first.append({ type: 'turn/end', data: { turn: 1, reason: 'completed' } });

  const second = Journal.open(path);
  assert.equal(second.events().length, 2);
  assert.equal(second.lastSeq, 2);

  // 继续追加不应重号
  const third = second.append({ type: 'turn/start', data: { turn: 2 } });
  assert.equal(third.seq, 3);
});

test('坏行被跳过并报告行号，不影响后续事件', (t) => {
  const path = tmpFile(t);
  writeFileSync(
    path,
    [
      JSON.stringify({ seq: 1, ts: '2026-01-01T00:00:00.000Z', type: 'turn/start', data: { turn: 1 } }),
      '{ 这不是合法 JSON',
      JSON.stringify({ seq: 2, ts: '2026-01-01T00:00:01.000Z', type: 'turn/end', data: { turn: 1, reason: 'completed' } }),
      '',
    ].join('\n'),
    'utf8',
  );

  const journal = Journal.open(path);
  assert.equal(journal.events().length, 2);
  assert.deepEqual([...journal.badLines], [2]);
  assert.equal(journal.lastSeq, 2);
});

test('文件不存在时是空 journal（首次创建会话）', (t) => {
  const path = tmpFile(t);
  const journal = Journal.open(path);
  assert.equal(journal.events().length, 0);
  assert.equal(journal.lastSeq, 0);
});
