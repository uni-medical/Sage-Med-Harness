// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'acmg-eval-feedback';
export const inject = ['sessions'];

const PREFIX = 'acmgEval';
const CLASSES = ['P', 'LP', 'VUS', 'LB', 'B'];
const DIAGNOSTIC_EQUIV = { P: 'P', LP: 'P', VUS: 'VUS', LB: 'LB', B: 'B' };
const STRENGTHS = ['VeryStrong', 'Strong', 'Moderate', 'Supporting'];

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normClass(c) {
  if (typeof c !== 'string') return null;
  const u = c.trim().toUpperCase();
  return CLASSES.includes(u) ? u : null;
}

function normStrength(s) {
  if (s === null || s === undefined) return null;
  if (typeof s !== 'string') return null;
  const t = s.trim().toLowerCase();
  for (const st of STRENGTHS) {
    if (st.toLowerCase() === t) return st;
  }
  return null;
}

function normRuleName(r) {
  if (typeof r !== 'string') return null;
  const t = r.trim();
  if (t.length === 0) return null;
  return t;
}

function normScore(v) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return v;
}

// 规则判定规范化：{rule, strength, score}
export function normalizeRuleCall(input) {
  if (!isPlainObject(input)) return null;
  const rule = normRuleName(input.rule);
  if (!rule) return null;
  const strength = normStrength(input.strength);
  const score = normScore(input.score);
  return { rule, strength, score };
}

// 规则判定是否“完全一致”：规则名、强度、原始评分都相同
export function ruleCallsIdentical(a, b) {
  const x = normalizeRuleCall(a);
  const y = normalizeRuleCall(b);
  if (!x || !y) return false;
  if (x.rule !== y.rule) return false;
  if (x.strength !== y.strength) return false;
  if (x.score === null && y.score === null) return true;
  if (x.score === null || y.score === null) return false;
  return Math.abs(x.score - y.score) < 1e-12;
}

// 比较两组规则判定，返回 {identical, wrongCount, missing, extra}
export function compareRuleSets(predicted, gold) {
  const pred = Array.isArray(predicted) ? predicted.map(normalizeRuleCall).filter(Boolean) : [];
  const ref = Array.isArray(gold) ? gold.map(normalizeRuleCall).filter(Boolean) : [];
  const usedPred = new Array(pred.length).fill(false);
  let identical = 0;
  const missing = [];
  for (const g of ref) {
    let matched = -1;
    for (let i = 0; i < pred.length; i += 1) {
      if (usedPred[i]) continue;
      if (ruleCallsIdentical(pred[i], g)) { matched = i; break; }
    }
    if (matched >= 0) { usedPred[matched] = true; identical += 1; } else { missing.push(g); }
  }
  const extra = pred.filter((_, i) => !usedPred[i]);
  const wrongCount = missing.length + extra.length;
  return { identical, wrongCount, missing, extra };
}

// 诊断等价：P 与 LP 视为同一诊断结论
export function diagnosticEquivalent(a, b) {
  const x = normClass(a);
  const y = normClass(b);
  if (!x || !y) return false;
  return DIAGNOSTIC_EQUIV[x] === DIAGNOSTIC_EQUIV[y];
}

// 最终分类比较：exact 与 diagnostic 两级
export function compareFinalClassification(predicted, gold) {
  const x = normClass(predicted);
  const y = normClass(gold);
  if (!x || !y) return { exact: false, diagnostic: false, valid: false };
  return { exact: x === y, diagnostic: diagnosticEquivalent(x, y), valid: true };
}

// 敏感度/特异度/总体准确率：positives 为金标准阳性集合
export function binaryMetrics(cases) {
  let tp = 0, fp = 0, tn = 0, fn = 0;
  for (const c of cases) {
    if (!c || typeof c.gold !== 'boolean' || typeof c.predicted !== 'boolean') continue;
    if (c.gold && c.predicted) tp += 1;
    else if (c.gold && !c.predicted) fn += 1;
    else if (!c.gold && c.predicted) fp += 1;
    else tn += 1;
  }
  const total = tp + fp + tn + fn;
  const sensitivity = (tp + fn) === 0 ? null : tp / (tp + fn);
  const specificity = (tn + fp) === 0 ? null : tn / (tn + fp);
  const accuracy = total === 0 ? null : (tp + tn) / total;
  return { tp, fp, tn, fn, total, sensitivity, specificity, accuracy };
}

// 重复运行一致性：对同一变异多次运行的最终分类是否一致
export function replicateAgreement(runs) {
  const list = Array.isArray(runs) ? runs.map(normClass).filter(Boolean) : [];
  if (list.length === 0) return { runs: 0, unanimous: false, distinct: 0 };
  const set = new Set(list);
  return { runs: list.length, unanimous: set.size === 1, distinct: set.size };
}

// 错分原因归类
export const FAILURE_REASONS = Object.freeze({
  PROBAND_COUNT: 'proband-count-error',
  FIGURE_TABLE: 'figure-or-table-extraction',
  FUNCTIONAL_MISREAD: 'functional-evidence-misread',
  RULE_STRENGTH: 'rule-strength-mismatch',
  RULE_MISSING: 'rule-not-applied',
  RULE_EXTRA: 'rule-over-applied',
  CLASSIFICATION: 'final-classification-mismatch',
  UNKNOWN: 'unclassified'
});

export function classifyFailure(entry) {
  if (!isPlainObject(entry)) return FAILURE_REASONS.UNKNOWN;
  const reason = typeof entry.reason === 'string' ? entry.reason.trim().toLowerCase() : '';
  const known = Object.values(FAILURE_REASONS);
  if (known.includes(reason)) return reason;
  if (entry.missing && entry.missing.length > 0) return FAILURE_REASONS.RULE_MISSING;
  if (entry.extra && entry.extra.length > 0) return FAILURE_REASONS.RULE_EXTRA;
  if (entry.wrongCount > 0) return FAILURE_REASONS.RULE_STRENGTH;
  if (entry.finalAffected === true) return FAILURE_REASONS.CLASSIFICATION;
  return FAILURE_REASONS.UNKNOWN;
}

// 错分口径：规则应用存在差异，或最终分类在诊断上不等价（影响诊断）才算错分。
// 仅字面分类不同但诊断等价（P↔LP）且规则完全一致的变异不计入错分，对应论文
// Table 2 的 “non-identical (does not affect diagnosis)” 一栏。
export function isMisclassified(wrongCount, final) {
  if (wrongCount > 0) return true;
  return Boolean(final && final.valid && !final.diagnostic);
}

// 汇总评测：输入为已收集的变异记录
export function summarizeEvaluation(records) {
  const list = Array.isArray(records) ? records.filter(isPlainObject) : [];
  const ruleLevel = [];
  const finalLevel = [];
  const wrongDistribution = { 0: 0, 1: 0, 2: 0, 3: 0, more: 0 };
  const failures = [];
  let exactFinal = 0;
  let diagnosticFinal = 0;
  let finalTotal = 0;
  for (const rec of list) {
    const cmp = compareRuleSets(rec.predictedRules, rec.goldRules);
    ruleLevel.push(cmp);
    const w = cmp.wrongCount;
    if (w === 0) wrongDistribution[0] += 1;
    else if (w === 1) wrongDistribution[1] += 1;
    else if (w === 2) wrongDistribution[2] += 1;
    else if (w === 3) wrongDistribution[3] += 1;
    else wrongDistribution.more += 1;
    const fin = compareFinalClassification(rec.predictedClass, rec.goldClass);
    if (fin.valid) {
      finalTotal += 1;
      if (fin.exact) exactFinal += 1;
      if (fin.diagnostic) diagnosticFinal += 1;
    }
    finalLevel.push(fin);
    if (isMisclassified(w, fin)) {
      const finalAffected = Boolean(fin.valid && !fin.diagnostic);
      failures.push({
        variant: typeof rec.variant === 'string' ? rec.variant : null,
        wrongCount: w,
        missing: cmp.missing,
        extra: cmp.extra,
        finalExact: fin.exact,
        finalDiagnostic: fin.diagnostic,
        finalAffected,
        reason: classifyFailure({
          wrongCount: w,
          missing: cmp.missing,
          extra: cmp.extra,
          finalAffected,
          reason: rec.reason
        })
      });
    }
  }
  const identicalRules = ruleLevel.filter((c) => c.wrongCount === 0).length;
  return {
    variants: list.length,
    ruleLevel: {
      identical: identicalRules,
      identicalRate: list.length === 0 ? null : identicalRules / list.length,
      wrongDistribution
    },
    finalLevel: {
      total: finalTotal,
      exact: exactFinal,
      exactRate: finalTotal === 0 ? null : exactFinal / finalTotal,
      diagnostic: diagnosticFinal,
      diagnosticRate: finalTotal === 0 ? null : diagnosticFinal / finalTotal
    },
    failures
  };
}

// 重分析场景：统计升级率与一致率
export function summarizeReanalysis(records) {
  const list = Array.isArray(records) ? records.filter(isPlainObject) : [];
  let upgraded = 0;
  let resolved = 0;
  let concordant = 0;
  let total = 0;
  for (const rec of list) {
    const before = normClass(rec.beforeClass);
    const after = normClass(rec.predictedClass);
    const gold = normClass(rec.goldClass);
    if (!after) continue;
    total += 1;
    if (before === 'VUS' && (after === 'P' || after === 'LP' || after === 'LB' || after === 'B')) {
      resolved += 1;
      if (after === 'P' || after === 'LP') upgraded += 1;
    }
    if (gold && diagnosticEquivalent(after, gold)) concordant += 1;
  }
  return {
    total,
    resolved,
    resolvedRate: total === 0 ? null : resolved / total,
    upgraded,
    upgradedRate: total === 0 ? null : upgraded / total,
    concordant,
    concordantRate: total === 0 ? null : concordant / total
  };
}

// 生成可读反馈报告
export function buildFeedbackReport(summary) {
  if (!isPlainObject(summary)) return 'no evaluation data';
  const lines = [];
  lines.push(`variants=${summary.variants}`);
  if (summary.ruleLevel) {
    lines.push(`rule-identical=${summary.ruleLevel.identical}/${summary.variants}`);
    const d = summary.ruleLevel.wrongDistribution;
    lines.push(`wrong-rules distribution: 0=${d[0]} 1=${d[1]} 2=${d[2]} 3=${d[3]} >3=${d.more}`);
  }
  if (summary.finalLevel) {
    lines.push(`final-exact=${summary.finalLevel.exact}/${summary.finalLevel.total}`);
    lines.push(`final-diagnostic=${summary.finalLevel.diagnostic}/${summary.finalLevel.total}`);
  }
  if (Array.isArray(summary.failures) && summary.failures.length > 0) {
    const byReason = new Map();
    for (const f of summary.failures) {
      byReason.set(f.reason, (byReason.get(f.reason) || 0) + 1);
    }
    for (const [reason, count] of byReason) {
      lines.push(`failure ${reason}: ${count}`);
    }
  }
  return lines.join('\n');
}

// 事件投影：从 session/event 中提取评测相关记录
export function projectEvent(state, event) {
  if (!isPlainObject(event)) return null;
  const type = typeof event.type === 'string' ? event.type : null;
  if (!type) return null;
  if (type === 'acmgEval/record') {
    const payload = isPlainObject(event.data) ? event.data : null;
    if (!payload) return null;
    const rec = {
      variant: typeof payload.variant === 'string' ? payload.variant : null,
      predictedRules: Array.isArray(payload.predictedRules) ? payload.predictedRules : [],
      goldRules: Array.isArray(payload.goldRules) ? payload.goldRules : [],
      predictedClass: normClass(payload.predictedClass),
      goldClass: normClass(payload.goldClass),
      beforeClass: normClass(payload.beforeClass),
      reason: typeof payload.reason === 'string' ? payload.reason : null
    };
    state.records.push(rec);
    return rec;
  }
  if (type === 'acmgEval/replicate') {
    const payload = isPlainObject(event.data) ? event.data : null;
    if (!payload) return null;
    const key = typeof payload.variant === 'string' ? payload.variant : null;
    if (!key) return null;
    const cls = normClass(payload.classification);
    if (!cls) return null;
    if (!state.replicates.has(key)) state.replicates.set(key, []);
    state.replicates.get(key).push(cls);
    return { variant: key, classification: cls };
  }
  return null;
}

export function apply(ctx, config = {}) {
  const cfg = isPlainObject(config) ? config : {};
  const state = { records: [], replicates: new Map(), events: 0 };

  const service = {
    record(entry) {
      if (!isPlainObject(entry)) throw new TypeError(`${PREFIX}: record requires an object`);
      const rec = {
        variant: typeof entry.variant === 'string' ? entry.variant : null,
        predictedRules: Array.isArray(entry.predictedRules) ? entry.predictedRules : [],
        goldRules: Array.isArray(entry.goldRules) ? entry.goldRules : [],
        predictedClass: normClass(entry.predictedClass),
        goldClass: normClass(entry.goldClass),
        beforeClass: normClass(entry.beforeClass),
        reason: typeof entry.reason === 'string' ? entry.reason : null
      };
      state.records.push(rec);
      return rec;
    },
    recordReplicate(variant, classification) {
      const key = typeof variant === 'string' ? variant : null;
      const cls = normClass(classification);
      if (!key || !cls) throw new TypeError(`${PREFIX}: recordReplicate requires variant and classification`);
      if (!state.replicates.has(key)) state.replicates.set(key, []);
      state.replicates.get(key).push(cls);
      return replicateAgreement(state.replicates.get(key));
    },
    replicateAgreement(variant) {
      const key = typeof variant === 'string' ? variant : null;
      if (!key) return { runs: 0, unanimous: false, distinct: 0 };
      return replicateAgreement(state.replicates.get(key) || []);
    },
    summarize() {
      return summarizeEvaluation(state.records);
    },
    summarizeReanalysis() {
      return summarizeReanalysis(state.records);
    },
    report() {
      return buildFeedbackReport(summarizeEvaluation(state.records));
    },
    snapshot() {
      return {
        records: state.records.map((r) => ({ ...r })),
        replicates: Object.fromEntries([...state.replicates].map(([k, v]) => [k, [...v]])),
        events: state.events
      };
    },
    reset() {
      state.records.length = 0;
      state.replicates.clear();
      state.events = 0;
    }
  };

  ctx.provide(`${PREFIX}Service`, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      state.events += 1;
      projectEvent(state, event);
    });
  }

  return service;
}

export default { name, inject, apply };
