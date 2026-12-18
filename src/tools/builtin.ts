/**
 * M0 只带一个工具：read。够验证「模型决定读文件 → harness 执行 → 结果回到模型」
 * 这条闭环，够了。write / edit / bash 是 M1 的事。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Tool } from './types.ts';
import {
  checkBash,
  checkWrite,
  denyMarker,
  type SandboxMode,
} from '../sandbox.ts';

const MAX_OUTPUT = 30_000;
const BASH_TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);

export function readTool(cwd: string): Tool {
  return {
    name: 'read',
    description: '读取一个文本文件，返回带行号的内容。大文件用 offset/limit 分段读。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，相对工作目录或绝对路径' },
        offset: { type: 'number', description: '从第几行开始（1 起，默认 1）' },
        limit: { type: 'number', description: '最多返回多少行（默认 200）' },
      },
      required: ['path'],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const path = typeof args.path === 'string' ? args.path.trim() : '';
      if (!path) throw new Error('缺少 path 参数');
      const abs = isAbsolute(path) ? path : resolve(cwd, path);

      let content: string;
      try {
        content = readFileSync(abs, 'utf8');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? 'ERROR';
        throw new Error(`读不了 ${path}（${code}）`);
      }

      const lines = content.split('\n');
      const offset = Math.max(1, Math.floor(Number(args.offset ?? 1)) || 1);
      const limit = Math.max(1, Math.floor(Number(args.limit ?? 200)) || 200);
      const slice = lines.slice(offset - 1, offset - 1 + limit);

      if (slice.length === 0) return `${path} 只有 ${lines.length} 行，offset=${offset} 超出范围`;

      const body = slice.map((line, i) => `${String(offset + i).padStart(4)}→${line}`).join('\n');
      const head = `${path}（共 ${lines.length} 行，显示 ${offset}–${offset + slice.length - 1}）`;
      const out = `${head}\n${body}`;
      return out.length > MAX_OUTPUT ? `${out.slice(0, MAX_OUTPUT)}\n…（输出被截断）` : out;
    },
  };
}

export function writeTool(
  cwd: string,
  mode: SandboxMode = 'workspace-write'
): Tool {
  return {
    name: 'write',
    description: '写入一个文本文件。如果文件不存在，会创建。如果文件存在，会覆盖。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，相对工作目录或绝对路径' },
        content: { type: 'string', description: '要写入的内容' },
      },
      required: ['path', 'content'],
    },
    async execute(args) {
      const path = typeof args.path === 'string' ? args.path.trim() : '';
      if (!path) throw new Error('缺少 path 参数');
      const content = typeof args.content === 'string' ? args.content : '';
      const abs = isAbsolute(path) ? path : resolve(cwd, path);
      const check = checkWrite(mode, abs, cwd);
      if (!check.allowed) {
        return `${denyMarker(mode)} ${check.reason}`;
      }
      writeFileSync(abs, content, 'utf8');
      return `已写入 ${path}`;
    },
  };
}

export function bashTool(
  cwd: string,
  mode: SandboxMode
): Tool {
  return {
    name: 'bash',
    description: '执行 bash 命令，返回命令的输出。',
    timeoutMs: 10_000,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 bash 命令' },
      },
      required: ['command'],
    },
    async execute(args, ctx) {
      const command = typeof args.command === 'string' ? args.command.trim() : '';
      if (!command) return 'Error: 缺少 command 参数';
      const check = checkBash(mode);
      if (!check.allowed) {
        return `${denyMarker(mode)} ${check.reason}`;
      }
      
      try {
        const { stdout } = await execFileAsync(
          '/bin/bash',
          ['-lc', command], 
          {
            cwd,
            signal: ctx.signal,
            encoding: 'utf8',
            maxBuffer: 1024 * 1024,
          }
        );
        return stdout.length > MAX_OUTPUT
          ? `${stdout.slice(0, MAX_OUTPUT)}\n…（输出被截断）`
          : stdout;
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          throw err;
        }

        const failure = err as Error & {
          code?: number | string | null;
          killed?: boolean;
          signal?: NodeJS.Signals | null;
          stdout?: string;
          stderr?: string;
        };

        const detail = (
          failure.stderr ||
          failure.stdout ||
          failure.message
        ).trim();

         throw new Error(
          `命令退出码 ${failure.code ?? 'unknown'}${
            detail ? `\n${detail}` : ''
          }`,
        );
      }
    },
  };
}