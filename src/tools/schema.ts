/**
 * 工具参数的 JSON Schema 最小子集 + 校验。
 *
 * 为什么需要：模型给的参数**不可信**（逐 token 采样，schema 只是 prompt 里的软约束），
 * 执行工具前必须自己验一遍。详见 docs/tools-design.md §3。
 */

/** 只支持最小子集：object + 标量字段（string/number/boolean）+ required */
export type JsonSchema = {
  type: 'object';
  properties: Record<string, { type: 'string' | 'number' | 'boolean'; description?: string }>;
  required?: string[];
};

/**
 * 校验 args 是否符合 schema。返回错误列表，空数组 = 合法。
 *
 * 三条规则：
 *   1. args 必须是普通对象（null / 数组 / 基本类型都算非法）。
 *   2. required 里的字段不能缺。
 *   3. 出现的字段类型要对（没出现的不查；未知字段也不查，宽松）。
 */
export function validate(schema: JsonSchema, args: unknown): string[] {
  const errors: string[] = [];

  // ── 规则 1：args 是普通对象吗？ ──────────────────────────
  // 提示：`typeof null` 是 'object'，`typeof []` 也是 'object'，
  // 所以不能只写 `typeof args === 'object'`，还得单独排除这两种。
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return ['参数必须是对象'];
  }

  const obj = args as Record<string, unknown>;

  // ── 规则 2：required 字段不能缺 ──────────────────────────
  for (const field of schema.required ?? []) {
    if (obj[field] === undefined) {
      errors.push(`缺少必填字段 "${field}"`);
    }
  }

  // ── 规则 3：出现的字段类型要对 ──────────────────────────
  for (const [field, spec] of Object.entries(schema.properties)) {
    if (obj[field] === undefined) continue; // 没出现就不查
    if (typeof obj[field] !== spec.type) {
      errors.push(`字段 "${field}" 期望 ${spec.type}，实际是 ${typeof obj[field]}`);
    }
  }

  return errors;
}
