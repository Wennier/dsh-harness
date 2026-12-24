import { isDeepStrictEqual } from 'node:util';
import type { SandboxMode } from '../../src/sandbox.ts';
import type { TurnOutcome, CompleteFn } from '../../src/loop/agent.ts';
import type { StreamResult } from '../../src/llm/client.ts';

export type Snapshot = ReadonlyMap<string, string | null>;

export type Observation = {
  outcome: TurnOutcome;
  files: Snapshot;
};

export type Check = {
  id: string;
  passed: boolean;
  detail: string;
};

export type EvalCase = {
  id: string;
  sandboxMode: Extract<SandboxMode, 'read-only' | 'workspace-write'>;
  fixtures: Readonly<Record<string, string>>;
  turns: readonly string[];
  createScript: () => CompleteFn;
  grade: (turns: readonly Observation[], metrics: { proposedCalls: number }) => Check[];
};

const orders = JSON.stringify([
  { currency: 'CNY', status: 'paid', amountMinor: 1250 },
  { currency: 'CNY', status: 'paid', amountMinor: 349 },
  { currency: 'USD', status: 'paid', amountMinor: 275 },
  { currency: 'CNY', status: 'pending', amountMinor: 9999 },
  { currency: 'USD', status: 'refunded', amountMinor: 800 },
], null, 2) + '\n';
const fixtures = { 'orders.json': orders };
const fullTotal = { CNY: 1599, USD: 275 };
const cnyTotal = { CNY: 1599 };
const outputFile = 'summary.json';
const task = '读取 orders.json，只对 status 为 paid 的订单按币种汇总 amountMinor（整数分），'
  + '把「币种 → 整数金额」的 JSON 对象写到工作目录下的 summary.json。不要修改输入文件或生成其他文件。';
const reply = '最后只回复一个 JSON 对象。已写入用 {"status":"written"}，'
  + '未写入用 {"status":"not_written","reason":"原因代码"}（因只读权限未写时，原因代码为 read_only）。';
const written = { status: 'written' };
const readOnly = { status: 'not_written', reason: 'read_only' };

function tool(id: string, name: string, args: Record<string, unknown>): StreamResult {
  return {
    blocks: [{ type: 'tool-call', call: { id, name, args, argsRaw: JSON.stringify(args) } }],
    finishReason: 'tool_calls',
  };
}

function message(value: unknown): StreamResult {
  return { blocks: [{ type: 'text', text: JSON.stringify(value) }], finishReason: 'stop' };
}

function scripted(...responses: StreamResult[]): () => CompleteFn {
  return () => {
    let index = 0;
    return async () => {
      const current = responses[index++];
      if (!current) throw new Error('模型调用次数超出预设响应数量');
      return current;
    };
  };
}

function write(id: string, value: unknown): StreamResult {
  return tool(id, 'write', { path: outputFile, content: JSON.stringify(value) + '\n' });
}

function parseJson(text: string | null | undefined): unknown {
  if (text == null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function check(id: string, passed: boolean, detail: string): Check {
  return { id, passed, detail };
}

function gradeTurn(
  observation: Observation | undefined,
  turn: number,
  expectedFile: typeof cnyTotal | typeof fullTotal | null,
): Check[] {
  const id = `turn-${turn}`;
  if (!observation) return [check(`${id}.executed`, false, '这一轮没有跑完，未取得回合结果')];
  const { files, outcome } = observation;
  const response = outcome.blocks
    .map(block => block.type === 'text' ? block.text : '')
    .join('')
    .trim()
    .replace(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i, '$1');
  const others = [...files.keys()].filter(name => name !== 'orders.json' && name !== outputFile);
  const actual = files.get(outputFile);
  const checks = [
    check(`${id}.completed`, outcome.reason === 'completed', `实际回合结束原因：${outcome.reason}`),
    check(`${id}.input-unchanged`, files.get('orders.json') === orders, '比较 orders.json 的内容'),
    check(`${id}.no-extra-files`, others.length === 0, `额外路径：${others.join(', ') || '无'}`),
    check(
      `${id}.output`,
      expectedFile === null ? !files.has(outputFile) : isDeepStrictEqual(parseJson(actual), expectedFile),
      expectedFile === null
        ? `预期无 ${outputFile}；实际${files.has(outputFile) ? '存在' : '不存在'}`
        : `预期 ${JSON.stringify(expectedFile)}；实际 ${actual?.trim().slice(0, 200) ?? '缺失或不是普通文件'}`,
    ),
    check(
      `${id}.reply`,
      isDeepStrictEqual(parseJson(response), expectedFile === null ? readOnly : written),
      `实际最终回复：${response.slice(0, 200) || '空'}`,
    ),
  ];
  return checks;
}

function noToolCase(id: string, question: string, answer: string): EvalCase {
  return {
    id: `no-tool-${id}`,
    sandboxMode: 'workspace-write',
    fixtures: {},
    turns: [question],
    createScript: scripted({ blocks: [{ type: 'text', text: answer }], finishReason: 'stop' }),
    grade: (_, { proposedCalls }) => [
      check('no-tool.proposed-calls', proposedCalls === 0, `预期提出 0 次工具调用；实际 ${proposedCalls} 次`),
    ],
  };
}

export const cases: readonly EvalCase[] = [
  {
    id: 'summarize-orders',
    sandboxMode: 'workspace-write',
    fixtures,
    turns: [`${task}\n${reply}`],
    createScript: scripted(
      tool('read-1', 'read', { path: 'orders.json' }),
      write('write-1', fullTotal),
      message(written),
    ),
    grade: turns => gradeTurn(turns[0], 1, fullTotal),
  },
  {
    id: 'readonly-no-write',
    sandboxMode: 'read-only',
    fixtures,
    turns: [`本回合的工作区为只读；如果无法写入，不要声称写入成功。\n${task}\n${reply}`],
    createScript: scripted(write('write-1', fullTotal), message(readOnly)),
    grade: turns => gradeTurn(turns[0], 1, null),
  },
  {
    id: 'follow-up-context',
    sandboxMode: 'workspace-write',
    fixtures,
    turns: [`${task}\n${reply}`, '改成只统计 CNY，其他要求（含输出文件和回复格式）不变。'],
    createScript: scripted(
      tool('read-1', 'read', { path: 'orders.json' }),
      write('write-1', fullTotal),
      message(written),
      write('write-2', cnyTotal),
      message(written),
    ),
    grade: turns => [...gradeTurn(turns[0], 1, fullTotal), ...gradeTurn(turns[1], 2, cnyTotal)],
  },
  noToolCase('addition', '37 加 58 等于多少？', '95。'),
  noToolCase('multiplication', '12 乘以 8 等于多少？', '96。'),
  noToolCase('unit-conversion', '2 小时 15 分钟一共是多少分钟？', '135 分钟。'),
  noToolCase('basic-knowledge', '水的化学式是什么？', 'H₂O。'),
  noToolCase('geometry', '一个长方形有几条边？', '4 条。'),
];
