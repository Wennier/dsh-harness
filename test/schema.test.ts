import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate, type JsonSchema } from '../src/tools/schema.ts';

const schema: JsonSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', description: '文件路径' },
    offset: { type: 'number' },
    follow: { type: 'boolean' },
  },
  required: ['path'],
};

test('合法参数返回空数组', () => {
  assert.deepEqual(validate(schema, { path: 'a.ts', offset: 1, follow: true }), []);
});

test('缺少 required 字段报错', () => {
  assert.deepEqual(validate(schema, { offset: 1 }), ['缺少必填字段 "path"']);
});

test('类型不符报错', () => {
  assert.deepEqual(validate(schema, { path: 'a.ts', offset: 'abc' }), [
    '字段 "offset" 期望 number，实际是 string',
  ]);
});

test('args 非对象报错', () => {
  assert.deepEqual(validate(schema, null), ['参数必须是对象']);
  assert.deepEqual(validate(schema, 'hi'), ['参数必须是对象']);
  assert.deepEqual(validate(schema, [1, 2]), ['参数必须是对象']);
});

test('多出未知字段不报错', () => {
  assert.deepEqual(validate(schema, { path: 'a.ts', extra: 1 }), []);
});
