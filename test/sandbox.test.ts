import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isInside,
  checkWrite,
  checkBash,
  parseSandboxMode,
} from '../src/sandbox.ts';

const ROOT = '/workspace';

// --- parseSandboxMode ---

test('parseSandboxMode：空值默认 workspace-write', () => {
  assert.equal(parseSandboxMode(undefined), 'workspace-write');
  assert.equal(parseSandboxMode(null), 'workspace-write');
  assert.equal(parseSandboxMode(''), 'workspace-write');
  assert.equal(parseSandboxMode('   '), 'workspace-write');
});

test('parseSandboxMode：接受三种合法模式', () => {
  assert.equal(parseSandboxMode('read-only'), 'read-only');
  assert.equal(parseSandboxMode('workspace-write'), 'workspace-write');
  assert.equal(parseSandboxMode('danger-full-access'), 'danger-full-access');
});

test('parseSandboxMode：非法值显式报错', () => {
  assert.throws(() => parseSandboxMode('workspace-wirte'), /无效的沙箱模式/);
  assert.throws(() => parseSandboxMode(123), /必须是字符串/);
});

// --- isInside ---

test('isInside：根目录本身算在内', () => {
  assert.equal(isInside('/workspace', ROOT), true);
});

test('isInside：根下文件与多级子目录算在内', () => {
  assert.equal(isInside('/workspace/src/main.ts', ROOT), true);
  assert.equal(isInside('/workspace/a/b/c.txt', ROOT), true);
});

test('isInside：根外的路径不算在内', () => {
  assert.equal(isInside('/etc/hosts', ROOT), false);
  assert.equal(isInside('/workspace2/main.ts', ROOT), false);
});

test('isInside：.. 逃逸不算在内', () => {
  assert.equal(isInside('/workspace/../other.ts', ROOT), false);
});

// --- checkWrite ---

test('checkWrite：read-only 任何路径都拒绝', () => {
  assert.deepEqual(checkWrite('read-only', '/workspace/a.ts', ROOT), {
    allowed: false,
    reason: 'read-only 模式不能写文件',
  });
  assert.deepEqual(checkWrite('read-only', '/etc/hosts', ROOT), {
    allowed: false,
    reason: 'read-only 模式不能写文件',
  });
});

test('checkWrite：workspace-write 区内允许', () => {
  assert.deepEqual(checkWrite('workspace-write', '/workspace/a.ts', ROOT), { allowed: true });
  assert.deepEqual(checkWrite('workspace-write', '/workspace/sub/b.ts', ROOT), { allowed: true });
});

test('checkWrite：workspace-write 区外拒绝', () => {
  assert.deepEqual(checkWrite('workspace-write', '/etc/hosts', ROOT), {
    allowed: false,
    reason: '目标在 workspace 之外',
  });
  assert.deepEqual(checkWrite('workspace-write', '/workspace2/x.ts', ROOT), {
    allowed: false,
    reason: '目标在 workspace 之外',
  });
});

test('checkWrite：danger-full-access 任何路径都允许', () => {
  assert.deepEqual(checkWrite('danger-full-access', '/workspace/a.ts', ROOT), { allowed: true });
  assert.deepEqual(checkWrite('danger-full-access', '/etc/hosts', ROOT), { allowed: true });
});

// --- checkBash ---

test('checkBash：read-only 拒绝，其余允许', () => {
  assert.deepEqual(checkBash('read-only'), {
    allowed: false,
    reason: 'read-only 模式不能执行命令',
  });
  assert.deepEqual(checkBash('workspace-write'), { allowed: true });
  assert.deepEqual(checkBash('danger-full-access'), { allowed: true });
});
