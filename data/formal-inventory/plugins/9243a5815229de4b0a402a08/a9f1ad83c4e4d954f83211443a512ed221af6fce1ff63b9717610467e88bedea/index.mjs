// LOCKED: false
// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const PREFIX = 'edkdc-eval';
const SERVICE_NAME = `${PREFIX}:evaluation`;
// 旧通道（兼容保留）：会话里的裸事件 `edkdc-eval/sample`。宿主的读回校验会拒绝
// 未知且未标记 ignorable 的事件类型，因此该通道写入的样本会污染整份会话日志，
// 只用于兼容既有调用方；新调用方应改用下面的扩展记录通道。
const EVENT_NS = `${PREFIX}/sample`;
// 审计通道：`plugin:` 命名空间的扩展记录（宿主以 `ignorable: true` 落盘，读回时
// 未知类型被跳过而不拒绝整份日志），是会话日志里唯一可重放（replay）的样本载体。
const RECORD_NS = `plugin:${PREFIX}/sample`;

/** 本插件采集的两种样本事件类型（顺序：裸事件兼容通道、扩展记录审计通道）。 */
export const SAMPLE_EVENT_TYPES = Object.freeze([EVENT_NS, RECORD_NS]);

/**
 * 判断一条会话事件是否属于本插件的样本通道。
 * @param {unknown} event - 会话事件对象。
 * @returns {boolean} 是否应由本插件采集。
 */
export function isSampleEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const { type } = event;
  return type === EVENT_NS || type === RECORD_NS;
}

export const CLASSIFICATION_METRICS = Object.freeze(['accuracy', 'precision', 'recall', 'f1', 'auc']);
export const RECOMMENDATION_METRICS = Object.freeze(['topKAccuracy', 'precision', 'recall', 'f1']);

// ---------- 纯逻辑：基础工具 ----------

export function createRng(seed) {
  let s = (Number.isFinite(seed) ? Math.floor(seed) : 0) >>> 0;
  if (s === 0) s = 0x9e3779b9;
  return function next() {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

export function assertArray(value, name) {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array`);
  return value;
}

export function assertSameLength(a, b, nameA, nameB) {
  if (a.length !== b.length) {
    throw new RangeError(`${nameA} and ${nameB} must have equal length (${a.length} vs ${b.length})`);
  }
}

function toLabelSet(labels) {
  const set = [];
  const seen = new Set();
  for (const l of labels) {
    const key = String(l);
    if (!seen.has(key)) { seen.add(key); set.push(l); }
  }
  return set;
}

// ---------- 纯逻辑：分类指标 ----------

export function accuracy(yTrue, yPred) {
  assertArray(yTrue, 'yTrue'); assertArray(yPred, 'yPred');
  assertSameLength(yTrue, yPred, 'yTrue', 'yPred');
  if (yTrue.length === 0) throw new RangeError('empty input');
  let hit = 0;
  for (let i = 0; i < yTrue.length; i += 1) if (String(yTrue[i]) === String(yPred[i])) hit += 1;
  return hit / yTrue.length;
}

/** 宏平均 P/R/F1；labelSet 固定时（配对重采样）类别集合不随子样本漂移。 */
function macroFromLabels(yTrue, yPred, labels) {
  let pSum = 0, rSum = 0, fSum = 0;
  for (const c of labels) {
    const key = String(c);
    let tp = 0, fp = 0, fn = 0;
    for (let i = 0; i < yTrue.length; i += 1) {
      const t = String(yTrue[i]) === key;
      const p = String(yPred[i]) === key;
      if (t && p) tp += 1;
      else if (!t && p) fp += 1;
      else if (t && !p) fn += 1;
    }
    const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
    const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    pSum += precision; rSum += recall; fSum += f1;
  }
  const n = labels.length;
  return { precision: pSum / n, recall: rSum / n, f1: fSum / n, classes: n };
}

export function macroPrecisionRecallF1(yTrue, yPred) {
  assertArray(yTrue, 'yTrue'); assertArray(yPred, 'yPred');
  assertSameLength(yTrue, yPred, 'yTrue', 'yPred');
  if (yTrue.length === 0) throw new RangeError('empty input');
  return macroFromLabels(yTrue, yPred, toLabelSet([...yTrue, ...yPred]));
}

export function binaryAuc(yTrue, yScore, positiveLabel = 1) {
  assertArray(yTrue, 'yTrue'); assertArray(yScore, 'yScore');
  assertSameLength(yTrue, yScore, 'yTrue', 'yScore');
  if (yTrue.length === 0) throw new RangeError('empty input');
  const pos = String(positiveLabel);
  const pairs = [];
  let nPos = 0, nNeg = 0;
  for (let i = 0; i < yTrue.length; i += 1) {
    const score = Number(yScore[i]);
    if (!Number.isFinite(score)) throw new TypeError(`yScore[${i}] is not finite`);
    const isPos = String(yTrue[i]) === pos;
    if (isPos) nPos += 1; else nNeg += 1;
    pairs.push([score, isPos]);
  }
  if (nPos === 0 || nNeg === 0) throw new RangeError('AUC requires both positive and negative samples');
  pairs.sort((a, b) => a[0] - b[0]);
  // 平均秩处理并列
  let rankSumPos = 0;
  let i = 0;
  while (i < pairs.length) {
    let j = i;
    while (j + 1 < pairs.length && pairs[j + 1][0] === pairs[i][0]) j += 1;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) if (pairs[k][1]) rankSumPos += avgRank;
    i = j + 1;
  }
  return (rankSumPos - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

// ---------- 纯逻辑：Top-K 推荐指标 ----------

export function topKAccuracy(yTrue, rankedLists, k = 3) {
  assertArray(yTrue, 'yTrue'); assertArray(rankedLists, 'rankedLists');
  assertSameLength(yTrue, rankedLists, 'yTrue', 'rankedLists');
  if (yTrue.length === 0) throw new RangeError('empty input');
  if (!Number.isInteger(k) || k <= 0) throw new RangeError('k must be a positive integer');
  let hit = 0;
  for (let i = 0; i < yTrue.length; i += 1) {
    const list = assertArray(rankedLists[i], `rankedLists[${i}]`).slice(0, k).map(String);
    if (list.includes(String(yTrue[i]))) hit += 1;
  }
  return hit / yTrue.length;
}

export function topKPrecisionRecallF1(yTrue, rankedLists, k = 3) {
  assertArray(yTrue, 'yTrue'); assertArray(rankedLists, 'rankedLists');
  assertSameLength(yTrue, rankedLists, 'yTrue', 'rankedLists');
  if (yTrue.length === 0) throw new RangeError('empty input');
  if (!Number.isInteger(k) || k <= 0) throw new RangeError('k must be a positive integer');
  let pSum = 0, rSum = 0, fSum = 0;
  for (let i = 0; i < yTrue.length; i += 1) {
    const list = assertArray(rankedLists[i], `rankedLists[${i}]`).slice(0, k).map(String);
    const truth = String(yTrue[i]);
    const hit = list.includes(truth) ? 1 : 0;
    const precision = hit / k;
    const recall = hit; // 单标签：命中即 1
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    pSum += precision; rSum += recall; fSum += f1;
  }
  const n = yTrue.length;
  return { precision: pSum / n, recall: rSum / n, f1: fSum / n };
}

// ---------- 纯逻辑：bootstrap 与统计 ----------

export function bootstrapMeanCI(values, { resamples = 1000, alpha = 0.05, seed = 1 } = {}) {
  assertArray(values, 'values');
  if (values.length === 0) throw new RangeError('empty input');
  if (!Number.isInteger(resamples) || resamples <= 0) throw new RangeError('resamples must be a positive integer');
  if (!(alpha > 0 && alpha < 1)) throw new RangeError('alpha must be in (0,1)');
  const rng = createRng(seed);
  const n = values.length;
  const means = new Array(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += values[Math.floor(rng() * n)];
    means[r] = sum / n;
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor((alpha / 2) * resamples)];
  const hi = means[Math.min(resamples - 1, Math.ceil((1 - alpha / 2) * resamples) - 1)];
  let total = 0;
  for (const v of values) total += v;
  return { mean: total / n, lower: lo, upper: hi, resamples };
}

/**
 * 双侧配对 bootstrap 检验（diffs = a - b 的逐对差异）。
 * p 值取 bootstrap 分布中与观测方向相反（含 0）的比例的两倍并截断到 1。零差异时
 * 两侧比例都为 1，因此 p = 1（相同评价不可能显著）。
 */
export function pairedBootstrapTest(a, b, { resamples = 1000, seed = 1 } = {}) {
  assertArray(a, 'a'); assertArray(b, 'b');
  assertSameLength(a, b, 'a', 'b');
  if (a.length === 0) throw new RangeError('empty input');
  if (!Number.isInteger(resamples) || resamples <= 0) throw new RangeError('resamples must be a positive integer');
  const diffs = a.map((v, i) => v - b[i]);
  const n = diffs.length;
  let observed = 0;
  for (const d of diffs) observed += d;
  observed /= n;
  const rng = createRng(seed);
  let le = 0;
  let ge = 0;
  const bootMeans = new Array(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += diffs[Math.floor(rng() * n)];
    const m = sum / n;
    bootMeans[r] = m;
    if (m <= 0) le += 1;
    if (m >= 0) ge += 1;
  }
  bootMeans.sort((x, y) => x - y);
  const pValue = Math.min(1, (2 * Math.min(le, ge)) / resamples);
  return {
    observedDiff: observed,
    pValue,
    ciLower: bootMeans[Math.floor(0.025 * resamples)],
    ciUpper: bootMeans[Math.min(resamples - 1, Math.ceil(0.975 * resamples) - 1)],
    resamples,
  };
}

export function benjaminiHochberg(pValues, alpha = 0.05) {
  assertArray(pValues, 'pValues');
  if (pValues.length === 0) return [];
  if (!(alpha > 0 && alpha < 1)) throw new RangeError('alpha must be in (0,1)');
  const indexed = pValues.map((p, i) => {
    const v = Number(p);
    if (!Number.isFinite(v) || v < 0 || v > 1) throw new RangeError(`pValues[${i}] out of range`);
    return { p: v, i };
  });
  indexed.sort((x, y) => x.p - y.p);
  const m = indexed.length;
  const adjusted = new Array(m);
  let running = 1;
  for (let k = m - 1; k >= 0; k -= 1) {
    const raw = (indexed[k].p * m) / (k + 1);
    running = Math.min(running, raw);
    adjusted[k] = running;
  }
  const out = new Array(m);
  for (let k = 0; k < m; k += 1) out[indexed[k].i] = Math.min(1, adjusted[k]);
  return out;
}

export function cohensD(a, b) {
  assertArray(a, 'a'); assertArray(b, 'b');
  if (a.length < 2 || b.length < 2) throw new RangeError('cohensD requires at least 2 samples per group');
  const mean = (xs) => xs.reduce((s, v) => s + v, 0) / xs.length;
  const variance = (xs, m) => xs.reduce((s, v) => s + (v - m) ** 2, 0) / (xs.length - 1);
  const ma = mean(a), mb = mean(b);
  const va = variance(a, ma), vb = variance(b, mb);
  const pooled = Math.sqrt(((a.length - 1) * va + (b.length - 1) * vb) / (a.length + b.length - 2));
  if (pooled === 0) return 0;
  return (ma - mb) / pooled;
}

// ---------- 纯逻辑：样本校验 ----------

export function validateSample(sample) {
  if (!sample || typeof sample !== 'object') throw new TypeError('sample must be an object');
  const { task, yTrue, yPred, yScore, rankedLists } = sample;
  if (typeof task !== 'string' || task.length === 0) throw new TypeError('sample.task must be a non-empty string');
  assertArray(yTrue, 'sample.yTrue');
  if (yTrue.length === 0) throw new RangeError('sample.yTrue must not be empty');
  if (task === 'classification') {
    assertArray(yPred, 'sample.yPred');
    assertSameLength(yTrue, yPred, 'yTrue', 'yPred');
    if (yScore !== undefined) {
      assertArray(yScore, 'sample.yScore');
      assertSameLength(yTrue, yScore, 'yTrue', 'yScore');
    }
  } else if (task === 'recommendation') {
    assertArray(rankedLists, 'sample.rankedLists');
    assertSameLength(yTrue, rankedLists, 'yTrue', 'rankedLists');
  } else {
    throw new RangeError(`unknown task: ${task}`);
  }
  return true;
}

// ---------- 纯逻辑：评价入口 ----------

export function evaluateSample(sample, options = {}) {
  validateSample(sample);
  const { task, yTrue, yPred, yScore, rankedLists } = sample;
  if (task === 'classification') {
    const acc = accuracy(yTrue, yPred);
    const prf = macroPrecisionRecallF1(yTrue, yPred);
    const result = { task, accuracy: acc, precision: prf.precision, recall: prf.recall, f1: prf.f1, classes: prf.classes };
    if (yScore) {
      try { result.auc = binaryAuc(yTrue, yScore, options.positiveLabel ?? 1); }
      catch (err) { result.auc = null; result.aucError = err.message; }
    }
    return result;
  }
  const k = options.k ?? 3;
  const acc = topKAccuracy(yTrue, rankedLists, k);
  const prf = topKPrecisionRecallF1(yTrue, rankedLists, k);
  return { task, k, topKAccuracy: acc, precision: prf.precision, recall: prf.recall, f1: prf.f1 };
}

// ---------- 纯逻辑：配对重采样需要“同一样本索引子集上的指标” ----------

/**
 * 在给定配对索引子集上计算指标。配对 bootstrap 对这对索引重采样，因此同一个
 * 真实标签对齐下的逐样本贡献保持不变；返回 undefined 表示该子集上指标无定义
 * （例如重采样后只剩一个类别、缺少 yScore、或 k 非法）。
 */
function metricOnIndices(sample, metric, indices, options, labels) {
  if (!Array.isArray(indices) || indices.length === 0) return undefined;
  const positiveLabel = options.positiveLabel ?? 1;
  if (sample.task === 'classification') {
    const yTrue = indices.map((i) => sample.yTrue[i]);
    const yPred = indices.map((i) => sample.yPred[i]);
    if (metric === 'accuracy') return accuracy(yTrue, yPred);
    if (metric === 'precision' || metric === 'recall' || metric === 'f1') {
      return macroFromLabels(yTrue, yPred, labels)[metric];
    }
    if (metric === 'auc') {
      if (!Array.isArray(sample.yScore)) return undefined;
      const yScore = indices.map((i) => sample.yScore[i]);
      try { return binaryAuc(yTrue, yScore, positiveLabel); }
      catch { return undefined; }
    }
    return undefined;
  }
  const k = options.k ?? 3;
  const yTrue = indices.map((i) => sample.yTrue[i]);
  const rankedLists = indices.map((i) => sample.rankedLists[i]);
  try {
    if (metric === 'topKAccuracy') return topKAccuracy(yTrue, rankedLists, k);
    if (metric === 'precision' || metric === 'recall' || metric === 'f1') {
      return topKPrecisionRecallF1(yTrue, rankedLists, k)[metric];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function fullIndices(n) {
  const idx = new Array(n);
  for (let i = 0; i < n; i += 1) idx[i] = i;
  return idx;
}

function metricLabels(a, b) {
  if (a.sample.task === 'classification') {
    return toLabelSet([...a.sample.yTrue, ...a.sample.yPred, ...b.sample.yTrue, ...b.sample.yPred]);
  }
  return toLabelSet([...a.sample.yTrue, ...b.sample.yTrue]);
}

// ---------- DSH 插件 ----------

export const name = `${PREFIX}-evaluation-feedback`;
export const inject = [];

export function apply(ctx, config = {}) {
  const defaultResamples = Number.isInteger(config.defaultResamples) ? config.defaultResamples : 1000;
  const smallDatasetResamples = Number.isInteger(config.smallDatasetResamples) ? config.smallDatasetResamples : 100;
  const smallDatasetThreshold = Number.isInteger(config.smallDatasetThreshold) ? config.smallDatasetThreshold : 500;
  const alpha = typeof config.alpha === 'number' ? config.alpha : 0.05;
  const seed = Number.isInteger(config.seed) ? config.seed : 1;

  const samples = [];
  const observations = [];

  const find = (id, roleLabel = 'sample') => {
    const entry = samples.find((s) => s.id === id);
    if (!entry) throw new Error(`unknown sample id: ${id}`);
    return entry;
  };

  const compare = (idA, idB, metric = 'accuracy', options = {}) => {
    const a = find(idA);
    const b = find(idB);
    if (a.sample.task !== b.sample.task) {
      throw new RangeError(`paired comparison requires the same task (${a.sample.task} vs ${b.sample.task})`);
    }
    const supported = a.sample.task === 'classification' ? CLASSIFICATION_METRICS : RECOMMENDATION_METRICS;
    if (!supported.includes(metric)) throw new Error(`metric not available: ${metric}`);
    const n = a.sample.yTrue.length;
    assertSameLength(a.sample.yTrue, b.sample.yTrue, 'a.yTrue', 'b.yTrue');
    for (let i = 0; i < n; i += 1) {
      if (String(a.sample.yTrue[i]) !== String(b.sample.yTrue[i])) {
        throw new RangeError(`paired comparison requires identical yTrue alignment (differs at index ${i})`);
      }
    }

    const labels = metricLabels(a, b);
    const observedA = metricOnIndices(a.sample, metric, fullIndices(n), options, labels);
    const observedB = metricOnIndices(b.sample, metric, fullIndices(n), options, labels);
    if (observedA === undefined || observedB === undefined) throw new Error(`metric not available: ${metric}`);
    const observedDiff = observedA - observedB;

    const resamples = options.resamples
      ?? (n < smallDatasetThreshold ? smallDatasetResamples : defaultResamples);
    if (!Number.isInteger(resamples) || resamples <= 0) throw new RangeError('resamples must be a positive integer');

    const rng = createRng(options.seed ?? seed);
    const bootDiffs = [];
    const idx = new Array(n);
    let skipped = 0;
    for (let r = 0; r < resamples; r += 1) {
      for (let i = 0; i < n; i += 1) idx[i] = Math.floor(rng() * n);
      const ra = metricOnIndices(a.sample, metric, idx, options, labels);
      const rb = metricOnIndices(b.sample, metric, idx, options, labels);
      if (ra === undefined || rb === undefined) { skipped += 1; continue; }
      bootDiffs.push(ra - rb);
    }
    if (bootDiffs.length === 0) {
      throw new RangeError(`metric ${metric} is undefined on every bootstrap resample`);
    }
    bootDiffs.sort((x, y) => x - y);
    let le = 0;
    let ge = 0;
    for (const d of bootDiffs) {
      if (d <= 0) le += 1;
      if (d >= 0) ge += 1;
    }
    const valid = bootDiffs.length;
    return {
      metric,
      a: observedA,
      b: observedB,
      observedDiff,
      pValue: Math.min(1, (2 * Math.min(le, ge)) / valid),
      ciLower: bootDiffs[Math.floor(0.025 * valid)],
      ciUpper: bootDiffs[Math.min(valid - 1, Math.ceil(0.975 * valid) - 1)],
      resamples,
      validResamples: valid,
      skippedResamples: skipped,
      pairs: n,
      alpha,
    };
  };

  const compareAll = (idA, idB, metrics, options = {}) => {
    const a = find(idA);
    const b = find(idB);
    let list = metrics;
    if (!Array.isArray(list) || list.length === 0) {
      list = a.sample.task === 'classification'
        ? ['accuracy', 'precision', 'recall', 'f1', ...(Array.isArray(a.sample.yScore) && Array.isArray(b.sample.yScore) ? ['auc'] : [])]
        : ['topKAccuracy', 'precision', 'recall', 'f1'];
    }
    const results = list.map((metric) => compare(idA, idB, metric, options));
    const adjusted = benjaminiHochberg(results.map((r) => r.pValue), options.alpha ?? alpha);
    return results.map((r, i) => ({ ...r, adjustedPValue: adjusted[i] }));
  };

  const service = {
    record(sample) {
      validateSample(sample);
      const entry = { id: randomUUID(), recordedAt: Date.now(), sample };
      samples.push(entry);
      return entry.id;
    },
    list() { return samples.map((s) => ({ id: s.id, task: s.sample.task, recordedAt: s.recordedAt })); },
    sample(id) {
      const entry = find(id);
      return { id: entry.id, task: entry.sample.task, recordedAt: entry.recordedAt, sample: entry.sample };
    },
    evaluate(id, options = {}) {
      return evaluateSample(find(id).sample, { ...options, positiveLabel: options.positiveLabel ?? config.positiveLabel });
    },
    evaluateAll(options = {}) {
      return samples.map((s) => ({ id: s.id, task: s.sample.task, metrics: evaluateSample(s.sample, options) }));
    },
    compare,
    compareAll,
    /** Benjamini-Hochberg 校正（确定性纯函数，经服务可达）。 */
    adjustPValues(pValues, a = alpha) { return benjaminiHochberg(pValues, a); },
    /** Cohen's d 效应量（确定性纯函数，经服务可达）。 */
    effectSize(valuesA, valuesB) { return cohensD(valuesA, valuesB); },
    observations() { return observations.slice(); },
    clear() { samples.length = 0; observations.length = 0; },
  };

  ctx.provide(SERVICE_NAME, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!isSampleEvent(event)) return;
      const payload = event.data ?? event.payload ?? {};
      try {
        validateSample(payload);
        const id = service.record(payload);
        observations.push({ sessionId: session?.id ?? null, sampleId: id, at: Date.now() });
      } catch (err) {
        observations.push({ sessionId: session?.id ?? null, error: err.message, at: Date.now() });
      }
    });
  }

  return service;
}

export const __internals = {
  PREFIX,
  SERVICE_NAME,
  EVENT_NS,
  RECORD_NS,
  SAMPLE_EVENT_TYPES,
  isSampleEvent,
  CLASSIFICATION_METRICS,
  RECOMMENDATION_METRICS,
};