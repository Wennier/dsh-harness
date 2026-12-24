/**
 * Day 1 的 CLI 只有四个子命令：你不需要 LLM 就能验证「日志 → 投影」这条链路。
 *
 *   node src/main.ts new [--cwd .] [--model deepseek-chat]
 *   node src/main.ts list
 *   node src/main.ts replay <id>     # 原始事件流（含被遮蔽的）
 *   node src/main.ts show <id>       # 模型此刻会看到的消息  ← 依赖你实现的 derive()
 *   node src/main.ts chat            # REPL，需要 runTurn() 已实现
 */

import { Session, sessionsDir } from './session.ts';
import { loadConfig } from './config.ts';
import { streamChat } from './llm/deepseek.ts';
import { ToolRegistry } from './tools/registry.ts';
import { readTool, writeTool, bashTool } from './tools/builtin.ts';
import { repl } from './ui/repl.ts';
import { parseSandboxMode } from './sandbox.ts';
import type { CompleteFn } from './loop/agent.ts';

function usage(): never {
  console.log(`mini-harness · Day 1

  node src/main.ts new [--cwd <dir>] [--model <name>]
  node src/main.ts list
  node src/main.ts replay <session-id>
  node src/main.ts show   <session-id> [--json]
  node src/main.ts chat [--resume <session-id>] [--sandbox <mode>]
    sandbox mode: read-only | workspace-write | danger-full-access

会话目录：${sessionsDir()}`);
  process.exit(1);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const [, , cmd, ...rest] = process.argv;

switch (cmd) {
  case 'new': {
    const cwd = flag(rest, 'cwd') ?? process.cwd();
    const model = flag(rest, 'model') ?? 'deepseek-chat';
    const session = Session.create({ cwd, model });
    console.log(`已创建会话 ${session.id}`);
    console.log(`  日志：${session.path}`);
    break;
  }

  case 'list': {
    const sessions = Session.list();
    if (sessions.length === 0) {
      console.log('还没有会话。先跑 `node src/main.ts new`。');
      break;
    }
    console.log('ID                          事件数  模型              CWD');
    for (const s of sessions) {
      console.log(
        `${s.id.padEnd(28)}${String(s.events).padStart(5)}  ${s.model.padEnd(17)} ${s.cwd}`,
      );
    }
    break;
  }

  case 'replay': {
    const id = rest[0];
    if (!id) usage();
    console.log(Session.open(id).replay());
    break;
  }

  case 'show': {
    const id = rest[0];
    if (!id) usage();
    const session = Session.open(id);
    let messages;
    try {
      messages = session.derive();
    } catch (err) {
      console.error(`derive() 还跑不起来：\n\n${(err as Error).message}\n`);
      console.error('先实现 src/session.ts 里的两个 TODO，再回来跑这条命令。');
      process.exit(2);
    }
    if (rest.includes('--json')) {
      console.log(JSON.stringify(messages, null, 2));
      break;
    }
    console.log(`模型此刻会看到 ${messages.length} 条消息：\n`);
    for (const m of messages) {
      if (m.role === 'assistant') {
        const calls = m.toolCalls.length ? `  [${m.toolCalls.length} 个工具调用]` : '';
        console.log(`── assistant${calls}\n${m.content || '(空)'}\n`);
      } else if (m.role === 'tool') {
        console.log(`── tool (${m.toolCallId})\n${m.content}\n`);
      } else {
        console.log(`── ${m.role}\n${m.content}\n`);
      }
    }
    break;
  }

  case 'chat': {
    let cfg;
    try {
      cfg = loadConfig();
      cfg.sandboxMode = parseSandboxMode(
        flag(rest, 'sandbox') ?? cfg.sandboxMode,
      );
    } catch (err) {
      console.error((err as Error).message);
      process.exit(2);
    }

    const resumeId = flag(rest, 'resume');
    const session = resumeId
      ? Session.open(resumeId)
      : Session.create({ cwd: process.cwd(), model: cfg.model });

    const tools = new ToolRegistry()
    .register(readTool(process.cwd()))
    .register(writeTool(process.cwd(), cfg.sandboxMode))
    .register(bashTool(process.cwd(), cfg.sandboxMode));

    const complete: CompleteFn = (messages, opts) =>
      streamChat(cfg, messages, { tools: opts.tools, signal: opts.signal, onDelta: opts.onDelta });

    await repl(
      { session, complete, tools },
      session,

      `mini-harness · 会话 ${session.id} · ${cfg.model} · sandbox=${cfg.sandboxMode}\n/help 看命令，Ctrl-D 退出`,
    );
    break;
  }

  default:
    usage();
}
