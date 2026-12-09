// LOCKED: false
import assert from 'node:assert/strict';
import { object, type JsonObject } from '../../common/json.js';

// 数据：真实 Provider schema；算法：把字段上的 required 布尔注解归并到父对象 required 数组，保留其余 JSON Schema 约束。
export function normalizeToolSchema(value: unknown): JsonObject {
  const schema = object(value, 'tool schema');
  if (typeof schema.required === 'boolean') delete schema.required;
  const required = new Set<string>();
  if (schema.required !== undefined) {
    assert(Array.isArray(schema.required) && schema.required.every(key => typeof key === 'string'), 'schema.required 必须是字符串数组');
    for (const key of schema.required) required.add(key as string);
  }
  for (const mapKey of ['properties', 'patternProperties', '$defs', 'definitions']) {
    const map = schema[mapKey];
    if (map === undefined) continue;
    const properties = object(map, 'schema.' + mapKey);
    for (const [key, child] of Object.entries(properties)) {
      if (mapKey === 'properties' && child !== null && typeof child === 'object' && !Array.isArray(child) && child.required === true) required.add(key);
      properties[key] = typeof child === 'boolean' ? child : normalizeToolSchema(child);
    }
    schema[mapKey] = properties;
  }
  if (required.size > 0) schema.required = [...required];
  for (const key of ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames']) {
    const child = schema[key];
    if (child !== null && typeof child === 'object' && !Array.isArray(child)) schema[key] = normalizeToolSchema(child);
    else if (key === 'items' && Array.isArray(child)) schema[key] = child.map(normalizeToolSchema);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    const children = schema[key];
    if (children !== undefined) { assert(Array.isArray(children), 'schema.' + key + ' 必须是数组'); schema[key] = children.map(child => typeof child === 'boolean' ? child : normalizeToolSchema(child)); }
  }
  return schema;
}
