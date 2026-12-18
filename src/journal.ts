/**
 * Journal：一行一条 JSON 的只追加日志（JSONL）。
 *
 * 为什么不用一个 sessions/*.json 数组文件：
 *   - 追加写是原子的（一行写完就是一条完整事件），进程被杀最多丢最后一行；
 *   - 不用重写整个文件，长会话不会越写越慢；
 *   - 出问题时可以直接 tail -f 看，也能用 jq 过滤。
 *
 * 代价：文件会一直变大，需要靠压缩（Day 5）控制的是「模型看到的量」，
 *       不是「磁盘上的量」。这是有意的 —— 历史必须可回放。
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { SURFACE_TYPES, type Event, type EventInput, type Seq } from './types.ts';

export class Journal {
  #path: string;
  #events: Event[] = [];
  #lastSeq: Seq = 0;
  #badLines: number[] = [];

  private constructor(path: string) {
    this.#path = path;
  }

  /** 打开（或创建）一个 journal 文件。返回前已经把已有事件读进内存。 */
  static open(path: string): Journal {
    const journal = new Journal(path);
    journal.#load();
    return journal;
  }

  #load(): void {
    if (!existsSync(this.#path)) return;
    const text = readFileSync(this.#path, 'utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line === '') continue;
      try {
        const ev = JSON.parse(line) as Event;
        // 最小校验：seq 必须是递增的正整数。坏行跳过而不是崩掉整个会话。
        if (typeof ev.seq !== 'number' || ev.seq <= this.#lastSeq) {
          this.#badLines.push(i + 1);
          continue;
        }
        this.#events.push(ev);
        this.#lastSeq = ev.seq;
      } catch {
        this.#badLines.push(i + 1);
      }
    }
  }

  get path(): string {
    return this.#path;
  }

  /** 读到的坏行行号（1-based）。启动时打印一句警告，别静默。 */
  get badLines(): readonly number[] {
    return this.#badLines;
  }

  get lastSeq(): Seq {
    return this.#lastSeq;
  }

  events(): readonly Event[] {
    return this.#events;
  }

  /**
   * 追加一条事件。seq 自增，ts 取当前时间，**同步落盘后才返回**。
   *
   * 为什么同步：一条事件没落盘就等于没发生。如果异步攒批，
   * 崩溃时内存里的历史和磁盘上的历史会分叉，derive() 的结果就不可信了。
   */
  append(input: EventInput): Event {
    // 类型擦除不做检查，这里补上：surface 事件漏写 surfaceOp 会在 derive() 里被悄悄丢掉，
    // 与其让模型「看不见用户消息」，不如当场抛错。
    const isSurfaceType = SURFACE_TYPES.has(input.type as string);
    if (isSurfaceType && input.surfaceOp === undefined) {
      throw new Error(`${input.type} 是 surface 事件，append 时必须带 surfaceOp: 'append'（或 replace 区间）`);
    }
    if (!isSurfaceType && input.surfaceOp !== undefined) {
      throw new Error(`${input.type} 是 log-only 事件，不该带 surfaceOp`);
    }

    const ev = {
      ...input,
      seq: this.#lastSeq + 1,
      ts: new Date().toISOString(),
    } as Event;
    appendFileSync(this.#path, JSON.stringify(ev) + '\n', 'utf8');
    this.#events.push(ev);
    this.#lastSeq = ev.seq;
    return ev;
  }
}
