/**
 * Session：对 Journal 的一层语义封装。
 *
 * 它对外只暴露四件事：
 *   - append(...)   写一条事件
 *   - events()      看全部原始事件（回放用）
 *   - derive()      投影出「模型现在看到的消息」  ← Day 1 的核心
 *   - replay()      给人看的文本回放
 *
 * ⚠️ 注意本 MVP 的一个简化：system 提示词不进日志，而是每次由代码重新计算。
 *    DSH 把 system/message 也当成 surface 事件存起来，好处是「提示词变更也可回放」。
 *    我们的简化代价是：改提示词后，历史会话看到的是新提示词而不是当时那版。
 *    第一周可以接受，等你需要审计「当时到底喂了什么」时再补。
 */

import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Journal } from './journal.ts';
import type {
  Block,
  Event,
  EventInput,
  ProviderMessage,
  Seq,
  SessionId,
  SurfaceEvent,
  ToolCall,
} from './types.ts';

export type SessionMeta = {
  id: SessionId;
  createdAt: string;
  cwd: string;
  model: string;
  events: number;
};

/** 会话文件放在 <MH_HOME or cwd>/sessions/<id>.jsonl */
export function sessionsDir(): string {
  const home = process.env.MH_HOME;
  return home ? join(home, 'sessions') : join(process.cwd(), 'sessions');
}

/** 形如 20261127-142110-3f9a：前缀可按时间排序，后缀避免同一秒撞车 */
function newSessionId(): SessionId {
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
  const rand = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0');
  return `${stamp}-${rand}`;
}

export class Session {
  #journal: Journal;

  private constructor(journal: Journal) {
    this.#journal = journal;
  }

  static create(opts: { cwd: string; model: string; dir?: string }): Session {
    const dir = opts.dir ?? sessionsDir();
    mkdirSync(dir, { recursive: true });
    const id = newSessionId();
    const session = new Session(Journal.open(join(dir, `${id}.jsonl`)));
    session.append({ type: 'session/created', data: { id, cwd: opts.cwd, model: opts.model } });
    return session;
  }

  static open(id: SessionId, dir?: string): Session {
    const path = join(dir ?? sessionsDir(), `${id}.jsonl`);
    if (!existsSync(path)) throw new Error(`session not found: ${id}`);
    return new Session(Journal.open(path));
  }

  static list(dir?: string): SessionMeta[] {
    const root = dir ?? sessionsDir();
    if (!existsSync(root)) return [];
    return readdirSync(root)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => Journal.open(join(root, f)))
      .map((journal) => {
        const created = journal.events().find((e) => e.type === 'session/created');
        const data = created && created.type === 'session/created' ? created.data : undefined;
        return {
          id: data?.id ?? journal.path.split('/').pop()!.replace(/\.jsonl$/, ''),
          createdAt: journal.events()[0]?.ts ?? '',
          cwd: data?.cwd ?? '',
          model: data?.model ?? '',
          events: journal.events().length,
        };
      })
      .sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  get id(): SessionId {
    const created = this.#journal.events().find((e) => e.type === 'session/created');
    return created && created.type === 'session/created' ? created.data.id : 'unknown';
  }

  get path(): string {
    return this.#journal.path;
  }

  append(input: EventInput): Event {
    return this.#journal.append(input);
  }

  events(): readonly Event[] {
    return this.#journal.events();
  }

  /**
   * 模型此刻看到的消息。Day 1 你只需要让下面两个 TODO 就能跑通。
   */
  derive(): ProviderMessage[] {
    return toProviderMessages(projectSurface(this.events()));
  }

  /** 给人看的回放：连被遮蔽的事件也列出来（前面标 ·） */
  replay(): string {
    const lines = this.#journal.events().map((e) => {
      const marker = e.surfaceOp === undefined ? '·' : e.surfaceOp === 'append' ? '▸' : '◆';
      return `#${String(e.seq).padStart(4, '0')} ${clockOf(e.ts)} ${marker} ${describeEvent(e)}`;
    });
    return lines.join('\n');
  }
}

/* ====================================================================== *
 * TODO 1：collectCoverage
 * ====================================================================== */

/**
 * 扫一遍事件，算出「谁被谁遮蔽了」。
 *
 * 契约：
 *   - 返回值 Map<被遮蔽的 seq, 遮蔽它的那条事件的 seq>
 *   - 只有 surfaceOp 形如 { op:'replace', start, end } 的事件才遮蔽别人
 *   - 区间是**闭区间**：start 和 end 本身也算被遮蔽
 *   - 多条 replace 覆盖同一个 seq 时，**后出现的**赢（Map.set 的顺序天然满足）
 *   - log-only 事件从不遮蔽，也可能被遮蔽（预算上无所谓，但保持一致更好）
 *
 * 为什么不用「数组 splice」：splice 会改变下标，后面的 replace 区间引用的是
 * 原始 seq 还是新下标？一旦混用，压缩两次之后历史就错位了。用 seq 做键，
 * 位置永远稳定。
 *
 * 验收：test/session.test.ts 里的 "collectCoverage" 一组。
 */
export function collectCoverage(events: readonly Event[]): Map<Seq, Seq> {
  const coverage = new Map<Seq, Seq>();
  for (const e of events) {
    if (e.surfaceOp !== 'append' && e.surfaceOp?.op === 'replace') {
      const { start, end } = e.surfaceOp;
      for (let i = start; i <= end; i++) {
        coverage.set(i, e.seq);
      }
    }
  }
  return coverage;
}

/* ====================================================================== *
 * TODO 2：projectSurface
 * ====================================================================== */

/**
 * 取出「当前可见的 surface 事件」，顺序 = 模型读到的历史顺序。
 *
 * 契约：
 *   - 只保留 surfaceOp !== undefined 的事件（log-only 一律不要）
 *   - 去掉被遮蔽的（seq 在 collectCoverage() 的 key 里）
 *   - 遮蔽者自己必须留下（它带着 summary / 新的上下文）
 *   - 排序用的**不是 seq**：append 事件排在自己的 seq 上，replace 事件排在
 *     它遮蔽区间的 start 上（见下方 positionOf 的说明）
 *   - 同位置时按 seq 升序
 *
 * 验收：test/session.test.ts 里的 "projectSurface" 一组。
 * 提示：最后一个断言（"摘要排在它遮蔽区间的起点"）是这个函数唯一的坑。
 */
export function projectSurface(events: readonly Event[]): SurfaceEvent[] {
  const coverage = collectCoverage(events);
  return events
    .filter((e): e is SurfaceEvent => e.surfaceOp !== undefined)
    .filter((e) => !coverage.has(e.seq))
    .sort((a, b) => {
      const pa = positionOf(a);
      const pb = positionOf(b);
      return pa === pb ? a.seq - b.seq : pa - pb;
    });
}

/**
 * 一个 surface 事件在「模型看到的历史」里的位置。已经实现，直接用。
 *
 * 为什么不能直接按 seq 排：
 *   "日志里的顺序" 和 "模型看到的顺序" 不是同一个顺序。
 *   压缩摘要在日志里是最新的一条（seq 最大），但它浓缩的是**几十条之前**的内容，
 *   必须出现在那一段原来的位置。否则模型读到的时间线会变成
 *   「先看到结论摘要，再看到产生结论之前的对话」，推理直接错乱。
 */
export function positionOf(e: SurfaceEvent): Seq {
  const op = e.surfaceOp;
  return typeof op === 'object' ? op.start : e.seq;
}

/* ====================================================================== *
 * 已实现：surface 事件 → provider 消息
 * 这段是给你看的「目标形态」，不用改。
 * ====================================================================== */

export function toProviderMessages(surface: readonly SurfaceEvent[]): ProviderMessage[] {
  const out: ProviderMessage[] = [];

  for (const e of surface) {
    switch (e.type) {
      case 'user/message': {
        out.push({ role: 'user', content: e.data.text });
        break;
      }

      case 'assistant/message': {
        const text = textOf(e.data.blocks);
        const toolCalls = toolCallsOf(e.data.blocks);
        // 空消息（例如刚建立连接就被中断）会惹恼 provider，直接跳过。
        if (text === '' && toolCalls.length === 0) break;
        out.push({ role: 'assistant', content: text, toolCalls });
        break;
      }

      case 'tool/result': {
        out.push({ role: 'tool', toolCallId: e.data.callId, content: e.data.output });
        break;
      }

      case 'compaction/summary': {
        // 摘要伪装成一条 user 消息：它必须留在历史里，否则模型会「失忆」。
        // 用标签包起来，是为了让模型知道「这是别人替你总结的，不是用户刚说的」。
        out.push({
          role: 'user',
          content: `<compacted_history>\n${e.data.summary}\n</compacted_history>`,
        });
        break;
      }
    }
  }

  return out;
}

function textOf(blocks: readonly Block[]): string {
  return blocks
    .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
}

function toolCallsOf(blocks: readonly Block[]): ToolCall[] {
  return blocks
    .filter((b): b is Extract<Block, { type: 'tool-call' }> => b.type === 'tool-call')
    .map((b) => b.call);
}

/* ====================================================================== */

/** 日志里存 UTC（ISO 8601），展示时转本地 —— 否则你会在回放里看到差 8 小时的时间 */
function clockOf(ts: string): string {
  return new Date(ts).toTimeString().slice(0, 8);
}

function truncate(s: string, n: number): string {
  const oneLine = s.replace(/\s+/g, ' ').trim();
  return oneLine.length <= n ? oneLine : oneLine.slice(0, n) + '…';
}

function describeEvent(e: Event): string {
  switch (e.type) {
    case 'session/created':
      return `session created  cwd=${e.data.cwd}  model=${e.data.model}`;
    case 'session/forked':
      return `forked from ${e.data.from} @${e.data.at}`;
    case 'user/message':
      return `user  「${truncate(e.data.text, 90)}」`;
    case 'assistant/message': {
      const text = textOf(e.data.blocks);
      const calls = toolCallsOf(e.data.blocks).length;
      const usage = e.data.usage
        ? `  · ${e.data.usage.prompt}+${e.data.usage.completion} tok`
        : '';
      const flag = e.data.interrupted ? '  (interrupted)' : '';
      return `assistant  ${text.length} 字 · ${calls} 个工具调用${usage}${flag}${
        text ? `  「${truncate(text, 70)}」` : ''
      }`;
    }
    case 'tool/result':
      return `${e.data.ok ? '✓' : '✗'} result  ${truncate(e.data.output, 90)}`;
    case 'compaction/summary':
      return `compaction  遮蔽 #${e.data.covered[0]}..#${e.data.covered[1]}  ${e.data.tokens.before}→${e.data.tokens.after} tok  「${truncate(e.data.summary, 60)}」`;
    case 'turn/start':
      return `--- turn ${e.data.turn} start ---`;
    case 'turn/end':
      return `--- turn ${e.data.turn} end (${e.data.reason}) ---`;
    case 'step/start':
      return `  step ${e.data.turn}.${e.data.step} start`;
    case 'step/end':
      return `  step ${e.data.turn}.${e.data.step} end`;
    case 'assistant/stream':
      return `  (草稿) ${e.data.blocks.length} blocks`;
    case 'tool/call':
      return `  call ${e.data.name}(${truncate(JSON.stringify(e.data.args ?? {}), 80)})`;
    case 'tool/failed':
      return `  call failed ${e.data.code}: ${truncate(e.data.message, 80)}`;
    case 'error':
      return `  error ${truncate(e.data.message, 90)}`;
  }
}
