// LOCKED: false
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { assertJson, object, parseUnambiguousJson, text, type Json } from './manifest.js'

type RecordRow = {[key: string]: Json}
type RuleField = { path: string; keys: string[]; value: Json; sourceIds: string[]; unordered?: boolean }

export interface FieldRules {
  mode: 'verify' | 'apply'
  fields: RuleField[]
}

/** 数据：JSON 文本；算法：拒绝重复键和非有限数值，避免各端解释不同。 */
function parseUniqueJson(source: string): Json {
  const value = parseUnambiguousJson(source)
  assertJson(value)
  return value
}

/** 数据：十进制资料值；算法：只接收有限数或明确的数字文本。 */
function number(value: Json): number {
  const n = typeof value === 'string' && /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(value)
    ? Number(value)
    : value
  assert(typeof n === 'number' && Number.isFinite(n), 'field rule expected a number')
  return n
}

/** 数据：公历日期；算法：核对格式及真实日期后换算 UTC 日值。 */
function day(value: Json): number {
  assert(typeof value === 'string', 'field rule expected a calendar date')
  const us = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
  const iso = us ? `${us[3]}-${us[1]}-${us[2]}` : value
  assert(/^\d{4}-\d{2}-\d{2}$/.test(iso), 'field rule expected YYYY-MM-DD or MM/DD/YYYY')
  const millis = Date.parse(iso)
  assert(Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 10) === iso, 'invalid calendar date')
  return millis / 86_400_000
}

/** 数据：JSON 数列；算法：按值去重，保留首次出现的顺序。 */
function unique(values: Json[]): Json[] {
  return values.filter((value, index) => values.findIndex(other => isDeepStrictEqual(value, other)) === index)
}

/** 数据：已求值的规则参数；算法：执行有限的运算和三值逻辑。 */
function operation(op: string, args: Json[]): Json {
  const count = arity.get(op)
  if (count !== undefined) assert(args.length === count, 'incorrect arity for field rule: ' + op)
  const [a, b, c] = args as [Json, Json, Json]
  switch (op) {
    case 'is-null': return a === null
    case 'equal': return isDeepStrictEqual(a, b)
    case 'contains':
      if (a === null) return null
      if (Array.isArray(a)) return a.some(value => isDeepStrictEqual(value, b))
      assert(typeof a === 'string' && typeof b === 'string', 'contains requires a list or two strings')
      return a.includes(b)
    case 'get': {
      assert(a !== null && typeof a === 'object' && (typeof b === 'string' || Number.isSafeInteger(b))
        && Object.hasOwn(a, String(b)), 'field rule expected a declared list or object member')
      return (a as RecordRow)[String(b)]!
    }
    case 'year': return new Date(day(a) * 86_400_000).getUTCFullYear()
    case 'not':
      assert(a === null || typeof a === 'boolean', 'not requires a nullable boolean')
      return a === null ? null : !a
    case 'all':
    case 'any': {
      assert(args.length > 0 && args.every(value => value === null || typeof value === 'boolean'), 'logical rule requires nullable booleans')
      if (op === 'all') return args.includes(false) ? false : args.includes(null) ? null : true
      return args.includes(true) ? true : args.includes(null) ? null : false
    }
    case 'length':
    case 'compact':
    case 'unique':
      assert(Array.isArray(a), op + ' requires a list')
      return op === 'length' ? a.length : op === 'compact' ? a.filter(value => value !== null) : unique(a)
    case 'union':
    case 'intersection': {
      assert(Array.isArray(a) && a.every(Array.isArray), op + ' requires lists')
      if (!a.length) return []
      return op === 'union' ? unique(a.flat()) : unique(a[0]!.filter(value => a.every(list => list.some(item => isDeepStrictEqual(item, value)))))
    }
    case 'max':
    case 'min': {
      assert(Array.isArray(a), op + ' requires a list')
      const values = a.filter(value => value !== null).map(number)
      return values.length ? (op === 'max' ? Math.max(...values) : Math.min(...values)) : null
    }
    case 'days': return a === null || b === null ? null : day(b) - day(a)
    case 'round': {
      if (a === null) return null
      const n = number(a), digits = number(b)
      assert(Number.isInteger(digits) && digits >= 0 && digits <= 10, 'invalid field rule decimal places')
      if (n === 0) return 0
      const shift = (v: number, d: number) => {
        const [mantissa, exponent = '0'] = String(v).split('e')
        return Number(mantissa + 'e' + (Number(exponent) + d))
      }
      return Math.sign(n) * shift(Math.round(shift(Math.abs(n), digits)), -digits)
    }
    case 'less': return a === null || b === null ? null : number(a) < number(b)
    case 'at-most': return a === null || b === null ? null : number(a) <= number(b)
    case 'subtract': return a === null || b === null ? null : number(a) - number(b)
    case 'abs': return a === null ? null : Math.abs(number(a))
    case 'rate': {
      const from = number(b), to = number(c)
      assert(from > 0 && to > 0, 'rate denominators must be positive')
      return a === null ? null : number(a) * to / from
    }
    default: throw new Error('unsupported field rule operation: ' + op)
  }
}

const arity = new Map([
  ['is-null', 1], ['not', 1], ['length', 1], ['compact', 1], ['unique', 1], ['union', 1], ['intersection', 1],
  ['min', 1], ['max', 1], ['abs', 1], ['year', 1], ['get', 2], ['equal', 2], ['contains', 2], ['days', 2], ['round', 2],
  ['less', 2], ['at-most', 2], ['subtract', 2], ['rate', 3],
])

/** 数据：配置中声明的输出路径；算法：验证 JSON Pointer 且仅允许对象成员。 */
function pointer(path: string): string[] {
  assert(path.startsWith('/') && path.length <= 400 && !/~(?![01])/u.test(path), 'invalid field rule JSON pointer')
  const tokens = path.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'))
  assert(tokens.length <= 8 && tokens.every(key => key && !['__proto__', 'prototype', 'constructor'].includes(key)), 'invalid field rule output key')
  return tokens
}

/** 数据：冻结规则和原始证据；算法：按行身份与筛选条件逐字段求值，只记录实际访问的来源。 */
export function prepareFieldRules(input: string, reference: {source: string; digest: string}): FieldRules {
  const config = object(parseUniqueJson(input), ['schemaVersion', 'referenceSha256', 'mode', 'fields', 'evidence'])
  assert(config.schemaVersion === 1 && config.referenceSha256 === reference.digest, 'field rules reference SHA-256 differs')
  assert(config.mode === 'verify' || config.mode === 'apply', 'field rules require verify or apply mode')
  const source = parseUniqueJson(reference.source)
  assert(Array.isArray(source) && source.length > 0 && source.length <= 256, 'field rules require 1..256 JSON reference records')
  const rows = new Map<string, RecordRow>()
  for (const item of source) {
    const row = object(item) as RecordRow
    const id = text(row.id, 'reference record id', 128)
    assert(!rows.has(id), 'duplicate reference record id: ' + id)
    rows.set(id, row)
  }
  let remaining = 40_000

  function evaluate(value: unknown, ids: Set<string>, current?: RecordRow): Json {
    assert(--remaining >= 0, 'field rule operation budget exceeded')
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value
    if (Array.isArray(value)) return value.map(x => evaluate(x, ids, current))
    const expr = object(value)
    if (Object.hasOwn(expr, 'row') || Object.hasOwn(expr, 'field')) {
      object(expr, ['row', 'field', 'default'])
      const field = text(expr.field, 'reference field', 128)
      const row = Object.hasOwn(expr, 'row') ? rows.get(text(expr.row, 'reference row id', 128)) : current
      assert(row, 'missing reference row for: ' + field)
      ids.add(row.id as string)
      if (!Object.hasOwn(row, field)) {
        assert(Object.hasOwn(expr, 'default'), 'missing reference field: ' + field)
        return evaluate(expr.default, ids, row)
      }
      return row[field]!
    }
    if (Object.hasOwn(expr, 'where')) {
      object(expr, ['where', 'select'])
      const where = Object.entries(object(expr.where))
      assert(where.length > 0 && where.every(([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v)), 'row filter requires scalar equality conditions')
      return [...rows.values()].filter(row => where.every(([field, expected]) =>
        Object.hasOwn(row, field) && row[field] === expected)).map(row => {
        ids.add(row.id as string)
        return evaluate(expr.select, ids, row)
      })
    }
    if (Object.hasOwn(expr, 'object')) {
      object(expr, ['object'])
      return Object.fromEntries(Object.entries(object(expr.object)).map(([key, cell]) => [key, evaluate(cell, ids, current)]))
    }
    object(expr, ['op', 'args'])
    assert(typeof expr.op === 'string' && Array.isArray(expr.args) && expr.args.length <= 32, 'invalid field operation')
    if (expr.op === 'if') {
      assert(expr.args.length === 3, 'if requires a condition and two branches')
      const condition = evaluate(expr.args[0], ids, current)
      assert(condition === null || typeof condition === 'boolean', 'if requires a nullable boolean')
      return condition === null ? null : evaluate(expr.args[condition ? 1 : 2], ids, current)
    }
    return operation(expr.op, expr.args.map(v => evaluate(v, ids, current)))
  }

  const entries = Object.entries(object(config.fields))
  assert(entries.length > 0 && entries.length <= 40, 'field rules require 1..40 output paths')
  const fields: RuleField[] = entries.map(([path, expr]) => {
    const sourceIds = new Set<string>()
    const value = evaluate(expr, sourceIds)
    assertJson(value)
    assert(Buffer.byteLength(JSON.stringify(value)) <= 16384, 'computed field exceeds 16 KiB')
    return {path, keys: pointer(path), value, sourceIds: [...sourceIds].sort()}
  })
  if (config.evidence !== undefined) {
    const evidence = object(config.evidence, ['path', 'include'])
    const path = text(evidence.path, 'evidence output path', 400)
    const sourceIds = new Set(fields.flatMap(field => field.sourceIds))
    const extra = evidence.include ?? []
    assert(Array.isArray(extra) && extra.every(id => typeof id === 'string' && rows.has(id)), 'unknown evidence record id')
    for (const id of extra) sourceIds.add(id as string)
    const ids = [...sourceIds].sort()
    fields.push({path, keys: pointer(path), value: ids, sourceIds: ids, unordered: true})
  }
  assert(fields.some(field => field.sourceIds.length), 'field rules must reference supplied evidence')
  for (const field of fields) {
    assert(!fields.some(other => other !== field && other.keys.length <= field.keys.length
      && other.keys.every((key, i) => key === field.keys[i])), 'field rules contain overlapping output paths')
  }
  assert(Buffer.byteLength(JSON.stringify(fields)) <= 65536, 'computed field rules exceed 64 KiB')
  return {mode: config.mode, fields}
}

/** 数据：原始模型交付与预计算结果；算法：逐字段核验，可按显式授权写入已核验值。 */
export function checkFieldRules(draft: string, rules: FieldRules) {
  let response: RecordRow
  try { response = object(parseUniqueJson(draft)) as RecordRow } catch { return undefined }
  const checks = rules.fields.map(field => {
    let current: Json | undefined = response
    for (const key of field.keys) {
      current = current && typeof current === 'object' && !Array.isArray(current) && Object.hasOwn(current, key) ? current[key] : undefined
    }
    const value = field.unordered && Array.isArray(current) && current.every(item => typeof item === 'string') ? [...current].sort() : current
    return {path: field.path, sourceIds: field.sourceIds, matchedDraft: isDeepStrictEqual(value, field.value)}
  })
  const mismatches = checks.filter(field => !field.matchedDraft)
  if (rules.mode === 'apply' && mismatches.length) {
    for (const field of rules.fields.filter((_, i) => !checks[i]!.matchedDraft)) {
      let target = response
      for (const key of field.keys.slice(0, -1)) {
        const existing = Object.hasOwn(target, key) ? target[key] : undefined
        if (!existing || typeof existing !== 'object' || Array.isArray(existing)) target[key] = {}
        target = target[key] as RecordRow
      }
      target[field.keys.at(-1)!] = field.value
    }
  }
  const applied = rules.mode === 'apply' && mismatches.length > 0
  return {
    output: applied ? JSON.stringify(response) : draft,
    passed: applied || mismatches.length === 0,
    checks,
    applied,
    mismatches: rules.fields.filter((_, i) => !checks[i]!.matchedDraft).map(({path, value}) => ({path, value})),
  }
}
