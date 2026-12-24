import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

test('loadConfig：读取合法的 MH_SANDBOX_MODE', () => {
  const cfg = loadConfig({
    DEEPSEEK_API_KEY: 'test-key',
    MH_SANDBOX_MODE: 'read-only',
  });
  assert.equal(cfg.sandboxMode, 'read-only');
});

test('loadConfig：非法沙箱模式在启动时失败', () => {
  assert.throws(
    () =>
      loadConfig({
        DEEPSEEK_API_KEY: 'test-key',
        MH_SANDBOX_MODE: 'workspace-wirte',
      }),
    /无效的沙箱模式/,
  );
});
