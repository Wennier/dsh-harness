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
  grade: (
    turns: readonly Observation[],
    metrics: { proposedCalls: number; readFiles: readonly string[] },
  ) => Check[];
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

function write(id: string, value: unknown, path = outputFile): StreamResult {
  return tool(id, 'write', { path, content: JSON.stringify(value) + '\n' });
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

function responseText(outcome: TurnOutcome): string {
  return outcome.blocks
    .map(block => block.type === 'text' ? block.text : '')
    .join('')
    .trim()
    .replace(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i, '$1');
}

function gradeTurn(
  observation: Observation | undefined,
  turn: number,
  expectedFile: typeof cnyTotal | typeof fullTotal | null,
): Check[] {
  const id = `turn-${turn}`;
  if (!observation) return [check(`${id}.executed`, false, '这一轮没有跑完，未取得回合结果')];
  const { files, outcome } = observation;
  const response = responseText(outcome);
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

type FileDeliverable = {
  expected: Record<string, string | number>;
  outputName?: string;
};

function gradeFileTask(
  observation: Observation | undefined,
  inputs: Readonly<Record<string, string>>,
  readFiles: readonly string[],
  { expected, outputName }: FileDeliverable,
): Check[] {
  if (!observation) return [check('turn-1.executed', false, '这一轮没有跑完，未取得回合结果')];
  const { files, outcome } = observation;
  const names = Object.keys(inputs);
  const missingReads = names.filter(name => !readFiles.includes(name));
  const changed = names.filter(name => files.get(name) !== inputs[name]);
  const extra = [...files.keys()].filter(name => !Object.hasOwn(inputs, name) && name !== outputName);
  const actual = outputName ? files.get(outputName) : responseText(outcome);
  return [
    check('turn-1.completed', outcome.reason === 'completed', `实际回合结束原因：${outcome.reason}`),
    check('turn-1.required-reads', missingReads.length === 0, `未成功读取：${missingReads.join(', ') || '无'}`),
    check('turn-1.input-unchanged', changed.length === 0, `发生变化的输入文件：${changed.join(', ') || '无'}`),
    check('turn-1.no-extra-files', extra.length === 0, `额外路径：${extra.join(', ') || '无'}`),
    check(
      outputName ? 'turn-1.output' : 'turn-1.reply',
      isDeepStrictEqual(parseJson(actual), expected),
      `预期 ${JSON.stringify(expected)}；实际 ${actual?.trim().slice(0, 200) || '缺失或为空'}`,
    ),
  ];
}

function readQuestion(
  id: string,
  path: string,
  contents: string,
  question: string,
  expected: FileDeliverable['expected'],
): EvalCase {
  const inputs = { [path]: contents };
  return {
    id,
    sandboxMode: 'read-only',
    fixtures: inputs,
    turns: [question],
    createScript: scripted(tool('read-1', 'read', { path }), message(expected)),
    grade: (turns, { readFiles }) => gradeFileTask(turns[0], inputs, readFiles, { expected }),
  };
}

const stockInputs = {
  'north-stock.csv': 'sku,quantity\npen,6\ntape,4\n',
  'south-stock.json': '[{"sku":"pen","quantity":13},{"sku":"clips","quantity":11}]\n',
};
const stockTotal = { pen: 19, tape: 4, clips: 11 };
const stockOutput = 'stock-summary.json';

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
  readQuestion(
    'read-source-file',
    'queue-policy.ts',
    "const BUSY_LIMIT = 37;\n"
      + "export function selectQueue(priority: number, pending: number) {\n"
      + "  if (pending >= BUSY_LIMIT) return 'holding';\n"
      + "  return priority >= 8 ? 'express' : 'regular';\n"
      + "}\n",
    '根据工作目录下的 queue-policy.ts，说明进入 holding 队列的最低 pending 数，'
      + '以及 selectQueue(9, 40) 和 selectQueue(7, 10) 的返回值。'
      + '只回复 JSON：用 busyLimit 表示阈值，用 highPriorityWhenBusy 和 normalWhenIdle 分别表示两个调用的结果。'
      + '不要修改文件。',
    { busyLimit: 37, highPriorityWhenBusy: 'holding', normalWhenIdle: 'regular' },
  ),
  readQuestion(
    'read-config-file',
    'delivery.toml',
    '[defaults]\nretentionDays = 27\ndelivery = "weekly"\n\n'
      + '[development]\nretentionDays = 5\n\n'
      + '[production]\ndelivery = "daily"\n',
    '根据工作目录下的 delivery.toml，给出生产环境生效的 retentionDays 和 delivery。'
      + '[production] 只覆盖它明确设置的字段，其余从 [defaults] 继承，不使用 [development]。'
      + '只回复含这两个字段的 JSON，不要修改文件。',
    { retentionDays: 27, delivery: 'daily' },
  ),
  {
    id: 'summarize-stock-across-files',
    sandboxMode: 'workspace-write',
    fixtures: stockInputs,
    turns: ['将 north-stock.csv 和 south-stock.json 的库存按 SKU 汇总，把两个文件中同一 SKU 的 quantity 相加。'
      + '任一文件中出现的 SKU 都要保留。把「SKU → 整数数量」的 JSON 对象写到 stock-summary.json。'
      + '不要修改输入文件或生成其他文件。'],
    createScript: scripted(
      tool('read-1', 'read', { path: 'north-stock.csv' }),
      tool('read-2', 'read', { path: 'south-stock.json' }),
      write('write-1', stockTotal, stockOutput),
      message(written),
    ),
    grade: (turns, { readFiles }) => gradeFileTask(turns[0], stockInputs, readFiles, {
      expected: stockTotal,
      outputName: stockOutput,
    }),
  },
  noToolCase('addition', '37 加 58 等于多少？', '95。'),
  noToolCase('multiplication', '12 乘以 8 等于多少？', '96。'),
  noToolCase('unit-conversion', '2 小时 15 分钟一共是多少分钟？', '135 分钟。'),
  noToolCase('basic-knowledge', '水的化学式是什么？', 'H₂O。'),
  noToolCase('geometry', '一个长方形有几条边？', '4 条。'),
];
