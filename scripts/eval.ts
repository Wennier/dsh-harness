import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.ts';
import { cases } from './evaluation/cases.ts';
import { liveComplete, runTrial } from './evaluation/runner.ts';

function positiveInt(value: string, flag: string, max = Number.MAX_SAFE_INTEGER): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${flag} 必须是 1–${max} 之间的整数`);
  }
  return parsed;
}

function gitMetadata() {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const git = (...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  const head = git('rev-parse', 'HEAD');
  const status = git('status', '--porcelain');
  return {
    commit: head.status === 0 ? head.stdout.trim() : null,
    dirty: status.status === 0 ? status.stdout.trim() !== '' : null,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'scripted' },
      case: { type: 'string' },
      repeats: { type: 'string', default: '1' },
      'max-steps': { type: 'string', default: '12' },
      'timeout-ms': { type: 'string', default: '60000' },
      out: { type: 'string' },
      list: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(`npm run eval -- [--mode scripted|live] [--case ID] [--repeats N]
  [--max-steps N] [--timeout-ms N] [--out DIR] [--list]

默认：scripted 模式、全部用例、一次试跑、每回合最多 12 步、整题最多 60 秒。
live 模式会调用已配置的 DeepSeek；只暴露评测工作目录内的 read/write。
退出码：0 全部通过；1 有任务失败；2 参数或基础设施错误。`);
    return 0;
  }
  if (values.list) {
    for (const testCase of cases) console.log(`${testCase.id}\t${testCase.sandboxMode}`);
    return 0;
  }
  const mode = values.mode;
  if (mode !== 'scripted' && mode !== 'live') throw new Error(`无效的 --mode：${mode}`);
  const selected = values.case ? cases.filter(testCase => testCase.id === values.case) : cases;
  if (!selected.length) throw new Error(`找不到评测用例 ${values.case}，用 --list 查看`);
  const repeats = positiveInt(values.repeats, '--repeats');
  const maxSteps = positiveInt(values['max-steps'], '--max-steps');
  const timeoutMs = positiveInt(values['timeout-ms'], '--timeout-ms', 2_147_483_647);
  const config = mode === 'live' ? loadConfig() : undefined;
  const complete = config ? liveComplete(config) : undefined;
  const model = config?.model ?? 'scripted';
  const parent = values.out ? resolve(values.out) : tmpdir();
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'mini-harness-eval-'));
  console.log(`评测模式：${mode}｜模型：${model}｜产物：${dir}`);

  const run = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    revision: gitMetadata(),
    mode,
    model,
    maxOutputTokens: config?.maxOutputTokens ?? null,
    toolProfile: 'flat-files',
    cases: selected.map(testCase => testCase.id),
    repeats,
    maxSteps,
    timeoutMs,
  };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(run, null, 2) + '\n');
  const trials: Array<Awaited<ReturnType<typeof runTrial>> & { attempt: number; dir: string }> = [];
  for (const testCase of selected) {
    for (let attempt = 1; attempt <= repeats; attempt++) {
      const trialDir = `${testCase.id}-${attempt}`;
      const result = await runTrial(testCase, {
        dir: join(dir, trialDir),
        model,
        complete: complete ?? testCase.createScript(),
        maxSteps,
        timeoutMs,
      });
      trials.push({ ...result, attempt, dir: trialDir });
      console.log(`${result.verdict.padEnd(11)} ${trialDir}｜${result.metrics.steps} 步`);
      if (result.failure) console.log(`  ${result.failure.code}: ${result.failure.detail}`);
      for (const check of result.checks.filter(check => !check.passed)) {
        console.log(`  ${check.id}: ${check.detail}`);
      }
    }
  }
  const counts = { pass: 0, fail: 0, infra_error: 0 };
  for (const trial of trials) counts[trial.verdict]++;
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({ ...run, counts, trials }, null, 2) + '\n');
  console.log(`通过 ${counts.pass}｜任务失败 ${counts.fail}｜基础设施错误 ${counts.infra_error}`);
  return counts.infra_error ? 2 : counts.fail ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
