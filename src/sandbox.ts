/**
 * 文件沙箱：三模式的纯函数检查。
 * 应用层检查，代替 DSH 的真 OS 沙箱。零依赖（只 node:path），可独立离线测。
 */

import { relative, sep } from "node:path";

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export type CheckResult = { allowed: true } | { allowed: false; reason: string };

export function denyMarker(mode: SandboxMode): string {
  return `[sandbox: file access denied under ${mode} mode]`;
}

export function isInside(absPath: string, root: string): boolean {
  // TODO 1：判断 absPath 是否在 root 内。
  // 提示：用 node:path 的 resolve 先规范化（处理 .. 逃逸），再用 relative 判断
  // （避免 /ws vs /ws2 的前缀陷阱）。root 本身、根下任意深度都算在内。
  const path = relative(root, absPath);
  if (path === '' ) {
    return true;
  }  
  if (path === '..' || path.startsWith(`..${sep}`)) {
    return false;
  }
  return true;
}

export function checkWrite(mode: SandboxMode, absPath: string, root: string): CheckResult {
  // TODO 2：写文件前的检查。
  // read-only → 拒绝；workspace-write → 区内允许、区外拒绝；danger-full-access → 允许。
  // 拒绝时 reason 的文案以 test/sandbox.test.ts 里的断言为准。

  if (mode === 'read-only') {
    return { allowed: false, reason: 'read-only 模式不能写文件' };
  }
  if (mode === 'workspace-write') {
    return isInside(absPath, root) ? { allowed: true } : { allowed: false, reason: '目标在 workspace 之外' };
  }
  if (mode === 'danger-full-access') {
    return { allowed: true };
  }
  return { allowed: false, reason: 'unknown mode' };
}

export function checkBash(mode: SandboxMode): CheckResult {
  // TODO 3：bash 命令级的粗检查。read-only 拒绝，其余允许。
  if (mode === 'read-only') {
    return { allowed: false, reason: 'read-only 模式不能执行命令' };
  }
  return { allowed: true };
}
