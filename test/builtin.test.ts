import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bashTool, writeTool } from '../src/tools/builtin.ts';
import { ToolRegistry } from '../src/tools/registry.ts';

const toolCtx = { signal: new AbortController().signal, deadline: Date.now() + 10_000 };

test('写入新文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-'));
  const tool = writeTool(dir, 'workspace-write');
  const out = await tool.execute({ path: 'hello.ts', content: 'console.log(1)' });
  assert.equal(out, '已写入 hello.ts');
  assert.equal(readFileSync(join(dir, 'hello.ts'), 'utf8'), 'console.log(1)');
});

test('覆盖已有文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-'));
  writeFileSync(join(dir, 'a.txt'), 'old');
  const tool = writeTool(dir, 'workspace-write');
  await tool.execute({ path: 'a.txt', content: 'new' });
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'new');
});

test('bash 执行命令返回输出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-'));
  const tool = bashTool(dir, 'workspace-write');
  const out = await tool.execute({ command: 'echo hello' }, toolCtx);
  assert.equal(out.trim(), 'hello');
});

test('bash 命令失败返回错误结果', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-'));
  const reg = new ToolRegistry().register(bashTool(dir, 'workspace-write'));
  const r = await reg.run({ id: 'c1', name: 'bash', args: { command: 'exit 3' }, argsRaw: '{"command":"exit 3"}' }, {});
  assert.equal(r.ok, false);
  assert.match(r.output, /命令退出码 3/);
});

test('bash 缺 command 参数返回错误', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-'));
  const tool = bashTool(dir, 'workspace-write');
  const out = await tool.execute({}, toolCtx);
  assert.equal(out, 'Error: 缺少 command 参数');
});

// --- 沙箱：拒绝时返回 marker，不抛错，且文件/命令确实没执行 ---

test('writeTool：read-only 拒绝写入，返回 marker，文件没被写', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-'));
  const tool = writeTool(dir, 'read-only');
  const out = await tool.execute({ path: 'hello.ts', content: 'x' });
  assert.equal(out, '[sandbox: file access denied under read-only mode] read-only 模式不能写文件');
  assert.throws(() => readFileSync(join(dir, 'hello.ts'), 'utf8'), /ENOENT/);
});

test('writeTool：workspace-write 写区外拒绝，文件没被写', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-'));
  const outside = mkdtempSync(join(tmpdir(), 'mh-out-'));
  const tool = writeTool(dir, 'workspace-write');
  const out = await tool.execute({ path: join(outside, 'x.ts'), content: 'hack' });
  assert.equal(out, '[sandbox: file access denied under workspace-write mode] 目标在 workspace 之外');
  assert.throws(() => readFileSync(join(outside, 'x.ts'), 'utf8'), /ENOENT/);
});

test('bashTool：read-only 拒绝执行，命令没跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-'));
  const marker = join(dir, 'marker.txt');
  const tool = bashTool(dir, 'read-only');
  const out = await tool.execute({ command: `touch ${marker}` }, toolCtx);
  assert.equal(out, '[sandbox: file access denied under read-only mode] read-only 模式不能执行命令');
  assert.throws(() => readFileSync(marker, 'utf8'), /ENOENT/);
});
