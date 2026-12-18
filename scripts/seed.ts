/**
 * 造一个「已经聊过两轮、并且被压缩过」的会话，供 Day 1 调试用。
 *
 *   node scripts/seed.ts
 *   node src/main.ts replay <id>    # 看原始事件流（含 ◆ 被遮蔽的段）
 *   node src/main.ts show   <id>    # 看模型此刻看到什么（依赖你实现的 derive）
 *
 * 这个文件本身就是一份「事件长什么样」的示例，建议边读边对照 src/types.ts。
 */

import { Session } from '../src/session.ts';

const session = Session.create({ cwd: process.cwd(), model: 'deepseek-chat' });

/* ---------------- turn 1：改版本号 + 跑测试 ---------------- */

session.append({ type: 'turn/start', data: { turn: 1 } });

const firstUser = session.append({
  type: 'user/message',
  data: { text: '把 package.json 里的 version 改成 0.2.0，然后跑一下测试' },
  surfaceOp: 'append',
});

session.append({
  type: 'assistant/message',
  data: {
    blocks: [
      { type: 'text', text: '我先看一下这两个文件。' },
      {
        type: 'tool-call',
        call: { id: 'call_1', name: 'read', args: { path: 'package.json' }, argsRaw: '{"path":"package.json"}' },
      },
      {
        type: 'tool-call',
        call: {
          id: 'call_2',
          name: 'read',
          args: { path: 'test/session.test.ts' },
          argsRaw: '{"path":"test/session.test.ts"}',
        },
      },
    ],
    usage: { prompt: 1200, completion: 86, cached: 1024 },
  },
  surfaceOp: 'append',
});

// 调用意图（log-only）与结果（surface）是两条事件 —— 这样「已派发但结果未知」才能被表达
session.append({ type: 'tool/call', data: { callId: 'call_1', name: 'read', args: { path: 'package.json' } } });
session.append({ type: 'tool/call', data: { callId: 'call_2', name: 'read', args: { path: 'test/session.test.ts' } } });
session.append({
  type: 'tool/result',
  data: { callId: 'call_1', ok: true, output: '{\n  "name": "mini-harness",\n  "version": "0.1.0"\n}' },
  surfaceOp: 'append',
});
session.append({
  type: 'tool/result',
  data: { callId: 'call_2', ok: true, output: 'import { test } from "node:test";\n...' },
  surfaceOp: 'append',
});

session.append({
  type: 'assistant/message',
  data: {
    blocks: [
      { type: 'text', text: '找到了，改一下 version。' },
      {
        type: 'tool-call',
        call: {
          id: 'call_3',
          name: 'edit',
          args: { path: 'package.json', old: '"version": "0.1.0"', new: '"version": "0.2.0"' },
          argsRaw: '{"path":"package.json","old":"\\"version\\": \\"0.1.0\\"","new":"\\"version\\": \\"0.2.0\\""}',
        },
      },
    ],
    usage: { prompt: 1800, completion: 62, cached: 1200 },
  },
  surfaceOp: 'append',
});
session.append({ type: 'tool/call', data: { callId: 'call_3', name: 'edit', args: { path: 'package.json' } } });
session.append({ type: 'tool/result', data: { callId: 'call_3', ok: true, output: '已修改 1 处' }, surfaceOp: 'append' });

session.append({
  type: 'assistant/message',
  data: {
    blocks: [
      { type: 'text', text: '改好了，现在跑测试。' },
      {
        type: 'tool-call',
        call: { id: 'call_4', name: 'bash', args: { command: 'node --test' }, argsRaw: '{"command":"node --test"}' },
      },
    ],
    usage: { prompt: 2100, completion: 40, cached: 1800 },
  },
  surfaceOp: 'append',
});
session.append({ type: 'tool/call', data: { callId: 'call_4', name: 'bash', args: { command: 'node --test' } } });
session.append({
  type: 'tool/result',
  data: { callId: 'call_4', ok: true, output: '# tests 19\n# pass 19\n# fail 0' },
  surfaceOp: 'append',
});

const turn1Last = session.append({
  type: 'assistant/message',
  data: {
    blocks: [{ type: 'text', text: '19 个测试全部通过，version 已改成 0.2.0。' }],
    usage: { prompt: 2300, completion: 28, cached: 2100 },
  },
  surfaceOp: 'append',
});

session.append({ type: 'turn/end', data: { turn: 1, reason: 'completed' } });

/* ---------------- turn 2：被用户打断 ---------------- */

session.append({ type: 'turn/start', data: { turn: 2 } });
session.append({ type: 'user/message', data: { text: '再帮我加一个 TODO 列表工具' }, surfaceOp: 'append' });
session.append({
  type: 'assistant/message',
  data: {
    blocks: [
      { type: 'text', text: '好，先看看 tools 目录…' },
      {
        type: 'tool-call',
        call: { id: 'call_5', name: 'list', args: {}, argsRaw: '{}' },
      },
    ],
    usage: { prompt: 2500, completion: 18 },
    interrupted: true,
  },
  surfaceOp: 'append',
});
// 中断时补一条合成结果，保证 tool call / result 成对（Day 4 会细讲）
session.append({
  type: 'tool/result',
  data: { callId: 'call_5', ok: false, output: 'Error: aborted before dispatch' },
  surfaceOp: 'append',
});
session.append({ type: 'turn/end', data: { turn: 2, reason: 'aborted' } });

/* ---------------- 模拟 Day 5 的压缩：遮蔽 turn 1 的整段过程 ---------------- */

session.append({
  type: 'compaction/summary',
  data: {
    summary:
      '用户要求把 package.json 的 version 改成 0.2.0 并跑测试。' +
      '已读取 package.json 与 test/session.test.ts，用 edit 改了 1 处，bash 跑 node --test 共 19 个测试全部通过。',
    covered: [firstUser.seq, turn1Last.seq],
    tokens: { before: 2400, after: 180 },
  },
  surfaceOp: { op: 'replace', start: firstUser.seq, end: turn1Last.seq },
});

console.log(`已生成会话 ${session.id}`);
console.log(`  日志：${session.path}`);
console.log('');
console.log('先看原始事件流：');
console.log(`  node src/main.ts replay ${session.id}`);
console.log('再看模型此刻看到的消息（需要先实现 derive）：');
console.log(`  node src/main.ts show ${session.id}`);
