// LOCKED: false
import assert from 'node:assert/strict';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

// 数据：外部值；算法：仅接受普通 JSON，拒绝循环、非有限数及被隐式丢弃的字段。
export function json(value: unknown, label = 'value', seen = new Set<object>()): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') { assert(Number.isFinite(value), `${label} 必须是有限数`); return value; }
  assert(typeof value === 'object' && value !== null, `${label} 必须是 JSON`);
  assert(!seen.has(value), `${label} 不能有循环引用`);
  assert(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null,
    `${label} 必须是普通对象`);
  seen.add(value);
  const result: Json = Array.isArray(value)
    ? Array.from(value, (v, i) => json(v, `${label}[${i}]`, seen))
    : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, json(v, `${label}.${k}`, seen)]));
  seen.delete(value);
  return result;
}

// 数据：待验证对象；算法：排除数组与空值，并检查 JSON 可表示性。
export function object(value: unknown, label: string): JsonObject {
  const checked = json(value, label);
  assert(checked !== null && typeof checked === 'object' && !Array.isArray(checked), `${label} 必须是对象`);
  return checked;
}

// 数据：字符串字段；算法：要求非空白并限制长度。
export function text(value: unknown, label: string, max = 50_000): string {
  assert(typeof value === 'string' && value.trim().length > 0 && value.length <= max, `${label} 必须是非空字符串（最多 ${max} 字符）`);
  return value;
}

// 数据：字符串数组；算法：逐项验证并保留输入顺序。
export function strings(value: unknown, label: string): string[] {
  assert(Array.isArray(value) && value.length <= 100, `${label} 必须是最多 100 项的数组`);
  return value.map((v, i) => text(v, `${label}[${i}]`));
}

// 数据：对象及允许字段；算法：拒绝拼写错误导致的静默忽略。
export function keys(value: JsonObject, allowed: string[], label: string): void {
  for (const key of Object.keys(value)) assert(allowed.includes(key), `${label} 未知字段：${key}`);
}
