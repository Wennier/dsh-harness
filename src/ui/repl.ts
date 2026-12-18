/**
 * 终端 UI。这里**不放任何 agent 逻辑**：它只负责把 runTurn 的结果画出来、
 * 把 Ctrl-C 变成 AbortSignal、把 /命令 变成动作。
 */

import { createInterface } from 'node:readline/promises';
import { runTurn, type RunTurnDeps } from '../loop/agent.ts';
import type { Session } from '../session.ts';

const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

export async function repl(deps: RunTurnDeps, session: Session, header: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log(header);

  let controller: AbortController | null = null;
  rl.on('SIGINT', () => {
    if (controller) {
      controller.abort();
      console.log('\n（已请求中断，等这一步收尾…）');
    } else {
      console.log('\n再见。');
      rl.close();
    }
  });

  let seen = session.events().length;

  for (;;) {
    let line: string;
    try {
      line = await rl.question('\n› ');
    } catch {
      break; // rl 被关闭
    }
    const input = line.trim();
    if (!input) continue;

    if (input === '/exit' || input === '/quit') break;
    if (input === '/help') {
      console.log('  /show    打印模型此刻会看到的消息');
      console.log('  /replay  打印原始事件日志（含 log-only 与已遮蔽的）');
      console.log('  /exit    退出');
      console.log('  Ctrl-C   第一次中断当前回合，第二次退出');
      continue;
    }
    if (input === '/show') {
      const messages = session.derive();
      console.log(`模型会看到 ${messages.length} 条消息：`);
      for (const m of messages) {
        const body = m.role === 'assistant' && m.toolCalls.length > 0
          ? `${m.content}\n${m.toolCalls.map((c) => `  → ${c.name}(${c.argsRaw})`).join('\n')}`
          : m.content;
        console.log(`${DIM}── ${m.role}${RESET}\n${body}`);
      }
      continue;
    }
    if (input === '/replay') {
      console.log(session.replay());
      continue;
    }

    controller = new AbortController();
    try {
      const outcome = await runTurn(deps, input, {
        signal: controller.signal,
        onDelta: (d) => {
          if (d.kind === 'text') process.stdout.write(d.text);
          else if (d.kind === 'reasoning') process.stdout.write(`${DIM}${d.text}${RESET}`);
        },
      });

      // 这一轮新产生的工具结果：不打断流式输出，结束后补一行摘要
      for (const e of session.events().slice(seen)) {
        if (e.type !== 'tool/result') continue;
        const first = e.data.output.split('\n')[0] ?? '';
        console.log(`${DIM}  ${e.data.ok ? '⚙' : '✗'} ${e.data.callId}  ${first.slice(0, 80)}${RESET}`);
      }
      console.log(`\n${DIM}（${outcome.steps} 步 · ${outcome.reason}）${RESET}`);
    } catch (err) {
      console.log(`\n\x1b[31m出错了：${(err as Error).message}${RESET}`);
    } finally {
      seen = session.events().length;
      controller = null;
    }
  }

  rl.close();
}
