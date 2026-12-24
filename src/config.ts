/**
 * 配置只有一个来源原则：环境变量优先，其次 ~/.mini-harness/config.json。
 *
 *   DEEPSEEK_API_KEY   sk-...           必填
 *   DEEPSEEK_BASE_URL  默认 https://api.deepseek.com
 *   MH_MODEL           默认 deepseek-chat
 *   MH_MAX_TOKENS      默认 8192
 *   MH_SANDBOX_MODE    默认 workspace-write
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseSandboxMode, type SandboxMode } from './sandbox.ts';

export type Config = {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxOutputTokens: number;
  sandboxMode: SandboxMode;
};

function readFileConfig(): Record<string, string> {
  const path = join(homedir(), '.mini-harness', 'config.json');
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
  } catch {
    return {}; // 文件不存在或坏掉都当空配置，不阻塞启动
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const file = readFileConfig();
  const apiKey = env.DEEPSEEK_API_KEY ?? file.apiKey ?? '';
  if (!apiKey) {
    throw new Error(
      '缺少 DEEPSEEK_API_KEY。\n' +
        '  export DEEPSEEK_API_KEY=sk-...\n' +
        '或在 ~/.mini-harness/config.json 里写 {"apiKey":"sk-..."}',
    );
  }
  return {
    apiKey,
    baseUrl: (env.DEEPSEEK_BASE_URL ?? file.baseUrl ?? 'https://api.deepseek.com').replace(/\/$/, ''),
    model: env.MH_MODEL ?? file.model ?? 'deepseek-chat',
    maxOutputTokens: Number(env.MH_MAX_TOKENS ?? file.maxOutputTokens ?? 8192),
    sandboxMode: parseSandboxMode(env.MH_SANDBOX_MODE ?? file.sandboxMode),
  };
}
