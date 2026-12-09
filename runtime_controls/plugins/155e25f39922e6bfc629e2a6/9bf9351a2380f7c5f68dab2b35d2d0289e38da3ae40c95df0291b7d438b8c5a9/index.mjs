// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'vb-review-feedback';
export const inject = [];

const CRITERIA = ['answersQuestion', 'evidenceStrength', 'thoroughness'];
const VERDICTS = ['pass', 'conditional', 'fail'];
const SEVERITIES = ['must-fix', 'should-fix'];

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function clamp01(x) {
  if (typeof x !== 'number' || Number.isNaN(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

// ---- 1. 三准则评审 ----
// criteria: { answersQuestion: 0..1, evidenceStrength: 0..1, thoroughness: 0..1 }
// weights: 可选，默认等权；必须为正数且和为 1（否则抛错）
export function scoreCriteria(criteria, weights) {
  if (!isPlainObject(criteria)) throw new TypeError('criteria must be an object');
  const w = weights === undefined ? { answersQuestion: 1 / 3, evidenceStrength: 1 / 3, thoroughness: 1 / 3 } : weights;
  if (!isPlainObject(w)) throw new TypeError('weights must be an object');
  let sum = 0;
  for (const k of CRITERIA) {
    if (typeof w[k] !== 'number' || !(w[k] > 0)) throw new RangeError(`weight ${k} must be a positive number`);
    sum += w[k];
  }
  if (Math.abs(sum - 1) > 1e-9) throw new RangeError('weights must sum to 1');
  const out = {};
  let total = 0;
  for (const k of CRITERIA) {
    if (typeof criteria[k] !== 'number' || Number.isNaN(criteria[k])) {
      throw new TypeError(`criteria.${k} must be a number`);
    }
    const v = clamp01(criteria[k]);
    out[k] = v;
    total += v * w[k];
  }
  return { scores: out, weighted: total };
}

// 阈值：>=passThreshold 通过；>=conditionalThreshold 条件批准；否则不通过
export function decideVerdict(weighted, thresholds) {
  if (typeof weighted !== 'number' || Number.isNaN(weighted)) throw new TypeError('weighted must be a number');
  const t = thresholds === undefined ? { pass: 0.8, conditional: 0.5 } : thresholds;
  if (!isPlainObject(t)) throw new TypeError('thresholds must be an object');
  if (typeof t.pass !== 'number' || typeof t.conditional !== 'number') throw new TypeError('thresholds.pass/conditional must be numbers');
  if (!(t.conditional <= t.pass)) throw new RangeError('conditional threshold must be <= pass threshold');
  if (weighted >= t.pass) return 'pass';
  if (weighted >= t.conditional) return 'conditional';
  return 'fail';
}

// ---- 2. 修复清单 ----
// issues: [{ id, criterion, severity, message }]
export function buildFixList(issues) {
  if (!Array.isArray(issues)) throw new TypeError('issues must be an array');
  const seen = new Set();
  const out = [];
  for (const it of issues) {
    if (!isPlainObject(it)) throw new TypeError('issue must be an object');
    if (typeof it.id !== 'string' || it.id.length === 0) throw new TypeError('issue.id must be a non-empty string');
    if (seen.has(it.id)) throw new RangeError(`duplicate issue id: ${it.id}`);
    seen.add(it.id);
    if (!CRITERIA.includes(it.criterion)) throw new RangeError(`invalid criterion: ${it.criterion}`);
    if (!SEVERITIES.includes(it.severity)) throw new RangeError(`invalid severity: ${it.severity}`);
    if (typeof it.message !== 'string' || it.message.length === 0) throw new TypeError('issue.message must be a non-empty string');
    out.push({ id: it.id, criterion: it.criterion, severity: it.severity, message: it.message });
  }
  const rank = { 'must-fix': 0, 'should-fix': 1 };
  out.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
  return out;
}

// 由修复清单决定是否触发再委派：存在 must-fix 即需要再委派
export function needsRedelegation(fixList) {
  if (!Array.isArray(fixList)) throw new TypeError('fixList must be an array');
  return fixList.some((f) => f.severity === 'must-fix');
}

// ---- 3. schema 校验 ----
// schema: { fields: { name: { type: 'string'|'number'|'boolean'|'array'|'object', required?: bool } } }
// ---- 3. schema 校验 ----
// 支持的字段类型是封闭集合：未知类型属于 schema 错误，必须立即报错。
const SCHEMA_TYPES = ['string', 'number', 'boolean', 'array', 'object'];
const TYPE_CHECKS = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && !Number.isNaN(value),
  boolean: (value) => typeof value === 'boolean',
  array: (value) => Array.isArray(value),
  object: (value) => isPlainObject(value),
};

export function validateSchema(payload, schema) {
  if (!isPlainObject(payload)) throw new TypeError('payload must be an object');
  if (!isPlainObject(schema) || !isPlainObject(schema.fields)) throw new TypeError('schema.fields must be an object');
  const errors = [];
  for (const [field, spec] of Object.entries(schema.fields)) {
    if (!isPlainObject(spec)) throw new TypeError(`schema field ${field} must be an object`);
    const t = spec.type;
    // schema 声明本身必须可校验：未知类型立即报错，而不是等字段出现后才静默跳过。
    if (!SCHEMA_TYPES.includes(t)) throw new RangeError(`unknown schema type: ${t} (field ${field})`);
    const present = Object.prototype.hasOwnProperty.call(payload, field);
    const value = payload[field];
    if (!present || value === null || value === undefined) {
      if (spec.required) errors.push({ field, reason: 'missing' });
      continue;
    }
    const ok = TYPE_CHECKS[t](value);
    if (!ok) errors.push({ field, reason: 'type', expected: t });
  }
  return { valid: errors.length === 0, errors };
}

// 校验失败时生成回到证据源的修复指令
export function buildRepairInstructions(validation) {
  if (!isPlainObject(validation) || !Array.isArray(validation.errors)) throw new TypeError('validation must have errors array');
  if (validation.valid) return [];
  return validation.errors.map((e) => ({
    field: e.field,
    action: e.reason === 'missing' ? 'fetch-from-evidence-source' : 'coerce-or-refetch',
    detail: e.reason === 'missing' ? `field ${e.field} missing; return to evidence sources` : `field ${e.field} has wrong type; expected ${e.expected}`,
  }));
}

// ---- 4. 人工复核一致率 ----
// pairs: [{ agent: string, human: string }]
export function agreementRate(pairs) {
  if (!Array.isArray(pairs)) throw new TypeError('pairs must be an array');
  if (pairs.length === 0) return { n: 0, agree: 0, rate: null };
  let agree = 0;
  for (const p of pairs) {
    if (!isPlainObject(p)) throw new TypeError('pair must be an object');
    if (typeof p.agent !== 'string' || typeof p.human !== 'string') throw new TypeError('pair.agent/human must be strings');
    if (p.agent === p.human) agree += 1;
  }
  return { n: pairs.length, agree, rate: agree / pairs.length };
}

// ---- 5. 置换检验（确定性种子） ----
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mean(arr) {
  let s = 0;
  for (const v of arr) s += v;
  return s / arr.length;
}

function pearson(xs, ys) {
  const n = xs.length;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i += 1) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (dx === 0 || dy === 0) return 0;
  return num / Math.sqrt(dx * dy);
}

// 对 x 与 y 的相关系数做置换检验，返回经验双侧 p 值
export function permutationTest(xs, ys, options) {
  if (!Array.isArray(xs) || !Array.isArray(ys)) throw new TypeError('xs and ys must be arrays');
  if (xs.length !== ys.length) throw new RangeError('xs and ys must have equal length');
  if (xs.length < 3) throw new RangeError('need at least 3 observations');
  for (const v of xs) if (typeof v !== 'number' || Number.isNaN(v)) throw new TypeError('xs must be numbers');
  for (const v of ys) if (typeof v !== 'number' || Number.isNaN(v)) throw new TypeError('ys must be numbers');
  const opts = options === undefined ? {} : options;
  const iterations = opts.iterations === undefined ? 1000 : opts.iterations;
  const seed = opts.seed === undefined ? 42 : opts.seed;
  if (!Number.isInteger(iterations) || iterations < 1) throw new RangeError('iterations must be a positive integer');
  if (!Number.isInteger(seed)) throw new RangeError('seed must be an integer');
  const observed = pearson(xs, ys);
  const rng = mulberry32(seed);
  const shuffled = ys.slice();
  let extreme = 0;
  const absObs = Math.abs(observed);
  for (let it = 0; it < iterations; it += 1) {
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = shuffled[i];
      shuffled[i] = shuffled[j];
      shuffled[j] = tmp;
    }
    const r = pearson(xs, shuffled);
    if (Math.abs(r) >= absObs - 1e-12) extreme += 1;
  }
  return { observed, iterations, extreme, pValue: (extreme + 1) / (iterations + 1) };
}

// ---- 6. 混合效应近似：组内中心化后的合并斜率 ----
// groups: [{ group: string, x: number, y: number }]
export function withinGroupSlope(rows) {
  if (!Array.isArray(rows)) throw new TypeError('rows must be an array');
  if (rows.length < 3) throw new RangeError('need at least 3 rows');
  const byGroup = new Map();
  for (const r of rows) {
    if (!isPlainObject(r)) throw new TypeError('row must be an object');
    if (typeof r.group !== 'string' || r.group.length === 0) throw new TypeError('row.group must be a non-empty string');
    if (typeof r.x !== 'number' || Number.isNaN(r.x)) throw new TypeError('row.x must be a number');
    if (typeof r.y !== 'number' || Number.isNaN(r.y)) throw new TypeError('row.y must be a number');
    if (!byGroup.has(r.group)) byGroup.set(r.group, []);
    byGroup.get(r.group).push(r);
  }
  let num = 0, den = 0;
  let usedGroups = 0;
  for (const rowsOfGroup of byGroup.values()) {
    if (rowsOfGroup.length < 2) continue;
    usedGroups += 1;
    const mx = mean(rowsOfGroup.map((r) => r.x));
    const my = mean(rowsOfGroup.map((r) => r.y));
    for (const r of rowsOfGroup) {
      const dx = r.x - mx;
      num += dx * (r.y - my);
      den += dx * dx;
    }
  }
  if (usedGroups === 0) throw new RangeError('no group has at least 2 rows');
  if (den === 0) return { slope: 0, groupsUsed: usedGroups };
  return { slope: num / den, groupsUsed: usedGroups };
}

// ---- 7. 汇总评审 ----
export function reviewSubmission(submission, config) {
  if (!isPlainObject(submission)) throw new TypeError('submission must be an object');
  const cfg = config === undefined ? {} : config;
  const thresholds = cfg.thresholds;
  const weights = cfg.weights;
  const { scores, weighted } = scoreCriteria(submission.criteria, weights);
  const verdict = decideVerdict(weighted, thresholds);
  const fixList = buildFixList(submission.issues === undefined ? [] : submission.issues);
  const redelegate = needsRedelegation(fixList);
  return { scores, weighted, verdict, fixList, redelegate };
}

// ---- DSH 插件入口 ----
export function apply(ctx, config) {
  if (!ctx || typeof ctx.on !== 'function') throw new TypeError('ctx.on is required');
  const cfg = config === undefined ? {} : config;
  const prefix = 'vbReviewFeedback';
  // 评审记录与会话观测记录分开保存：只有三者之一 verdict 的评审记录进入 counts，
  // step/end 观测只计入 total，避免出现未初始化的计数键（NaN / JSON null）。
  const reviews = [];
  const observations = [];
  const maxRecords = Number.isInteger(cfg.maxRecords) && cfg.maxRecords > 0 ? cfg.maxRecords : 500;
  const push = (list, record) => {
    list.push(record);
    if (list.length > maxRecords) list.shift();
  };

  const service = {
    review(submission) {
      const result = reviewSubmission(submission, cfg);
      push(reviews, { at: Date.now(), verdict: result.verdict, weighted: result.weighted });
      return result;
    },
    validate(payload, schema) {
      const v = validateSchema(payload, schema);
      return { ...v, repairs: buildRepairInstructions(v) };
    },
    agreement(pairs) {
      return agreementRate(pairs);
    },
    permutation(xs, ys, options) {
      return permutationTest(xs, ys, options);
    },
    withinGroupSlope(rows) {
      return withinGroupSlope(rows);
    },
    // counts 只统计三档评审裁决；observed step/end 属于观测，仅进入 total。
    stats() {
      const counts = { pass: 0, conditional: 0, fail: 0 };
      for (const r of reviews) {
        if (VERDICTS.includes(r.verdict)) counts[r.verdict] += 1;
      }
      return { total: reviews.length + observations.length, counts };
    },
  };

  ctx.provide(`${prefix}Service`, service);

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    if (event.type === 'step/end') {
      push(observations, { at: Date.now(), verdict: 'observed-step-end', weighted: null });
    }
  });

  return service;
}
