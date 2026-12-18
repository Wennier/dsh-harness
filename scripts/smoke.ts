/**
 * 联网冒烟：把一句话发给 DeepSeek，边收边打。
 *
 *   export DEEPSEEK_API_KEY=sk-...
 *   node scripts/smoke.ts
 *
 * 它还不会调用工具、不会落盘——那是 M0 的下一步。这里只验一件事：
 * 字节 → SSE 帧 → Delta → Block，这条管道是通的。
 */

import { loadConfig } from '../src/config.ts';
import { streamChat } from '../src/llm/deepseek.ts';
import type { Delta } from '../src/llm/client.ts';

const cfg = loadConfig();
console.log(`model = ${cfg.model}   base = ${cfg.baseUrl}\n`);

const started = Date.now();
let firstTokenAt = 0;

const onDelta = (d: Delta): void => {
  if (d.kind === 'text') {
    if (!firstTokenAt) firstTokenAt = Date.now();
    process.stdout.write(d.text);
  } else if (d.kind === 'reasoning') {
    process.stdout.write(`\x1b[2m${d.text}\x1b[0m`);
  }
};

try {
  const r = await streamChat(
    cfg,
    [{ role: 'user', content: '用两句话解释什么是 append-only 日志，中文回答。' }],
    { onDelta },
  );
  console.log('\n');
  console.log(`finish = ${r.finishReason}`);
  console.log(`blocks = ${r.blocks.map((b) => b.type).join(', ') || '(空)'}`);
  if (r.usage) {
    console.log(`tokens = prompt ${r.usage.prompt} / completion ${r.usage.completion}` + (r.usage.cached ? ` / cached ${r.usage.cached}` : ''));
  }
  if (firstTokenAt) console.log(`首字延迟 = ${firstTokenAt - started}ms，总耗时 = ${Date.now() - started}ms`);
} catch (err) {
  console.error(`\n失败：${(err as Error).message}`);
  process.exit(1);
}
