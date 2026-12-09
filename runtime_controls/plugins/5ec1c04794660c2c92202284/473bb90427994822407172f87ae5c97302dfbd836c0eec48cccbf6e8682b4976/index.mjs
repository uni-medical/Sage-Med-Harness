// LOCKED: false
// LOCKED: false
const NAME = 'moma-eval-feedback';
const PREFIX = 'momaEval';

function assertArray(value, label) {
  if (!Array.isArray(value)) throw new TypeError(label + ' must be an array');
  return value;
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(label + ' must be a non-empty string');
  }
  return value;
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(label + ' must be a finite number');
  }
  return value;
}

function assertSameLength(a, b, labelA, labelB) {
  if (a.length !== b.length) {
    throw new RangeError(labelA + ' and ' + labelB + ' must have equal length');
  }
}

function normalizeLabel(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  throw new TypeError('label must be a string or finite number');
}

function macroF1(yTrue, yPred) {
  assertArray(yTrue, 'yTrue');
  assertArray(yPred, 'yPred');
  assertSameLength(yTrue, yPred, 'yTrue', 'yPred');
  if (yTrue.length === 0) throw new RangeError('yTrue must not be empty');
  const labels = new Set();
  for (let i = 0; i < yTrue.length; i += 1) {
    labels.add(normalizeLabel(yTrue[i]));
    labels.add(normalizeLabel(yPred[i]));
  }
  const sorted = Array.from(labels).sort();
  let sum = 0;
  for (const label of sorted) {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (let i = 0; i < yTrue.length; i += 1) {
      const t = normalizeLabel(yTrue[i]);
      const p = normalizeLabel(yPred[i]);
      if (t === label && p === label) tp += 1;
      else if (t !== label && p === label) fp += 1;
      else if (t === label && p !== label) fn += 1;
    }
    const denom = 2 * tp + fp + fn;
    sum += denom === 0 ? 0 : (2 * tp) / denom;
  }
  return sum / sorted.length;
}

function microF1(yTrue, yPred) {
  assertArray(yTrue, 'yTrue');
  assertArray(yPred, 'yPred');
  assertSameLength(yTrue, yPred, 'yTrue', 'yPred');
  if (yTrue.length === 0) throw new RangeError('yTrue must not be empty');
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (let i = 0; i < yTrue.length; i += 1) {
    const t = normalizeLabel(yTrue[i]);
    const p = normalizeLabel(yPred[i]);
    if (t === p) tp += 1;
    else {
      fp += 1;
      fn += 1;
    }
  }
  const denom = 2 * tp + fp + fn;
  return denom === 0 ? 0 : (2 * tp) / denom;
}

function binaryLabels(yTrue) {
  assertArray(yTrue, 'yTrue');
  if (yTrue.length === 0) throw new RangeError('yTrue must not be empty');
  const set = new Set();
  for (const v of yTrue) set.add(normalizeLabel(v));
  if (set.size !== 2) {
    throw new RangeError('binary metrics require exactly two distinct labels');
  }
  const sorted = Array.from(set).sort();
  return { negative: sorted[0], positive: sorted[1] };
}

function auroc(yTrue, yScore) {
  assertArray(yTrue, 'yTrue');
  assertArray(yScore, 'yScore');
  assertSameLength(yTrue, yScore, 'yTrue', 'yScore');
  const { positive } = binaryLabels(yTrue);
  const pairs = [];
  for (let i = 0; i < yTrue.length; i += 1) {
    pairs.push({ label: normalizeLabel(yTrue[i]), score: assertFiniteNumber(yScore[i], 'yScore[' + i + ']') });
  }
  pairs.sort((a, b) => a.score - b.score);
  let rankSum = 0;
  let i = 0;
  while (i < pairs.length) {
    let j = i;
    while (j + 1 < pairs.length && pairs[j + 1].score === pairs[i].score) j += 1;
    const avgRank = (i + 1 + j + 1) / 2;
    for (let k = i; k <= j; k += 1) {
      if (pairs[k].label === positive) rankSum += avgRank;
    }
    i = j + 1;
  }
  let nPos = 0;
  let nNeg = 0;
  for (const p of pairs) {
    if (p.label === positive) nPos += 1;
    else nNeg += 1;
  }
  return (rankSum - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

/** 平均精度 AP：按分数从高到低逐档累积，取每个正例所在档的精确率均值。
 *  召回率的分母是全部正例数（不是已检索数）；并列分数合并成同一档，档内每个正例
 *  都记该档的累积精确率，因此完美分离得 1，反序排列显著低于 0.5。 */
function aupr(yTrue, yScore) {
  assertArray(yTrue, 'yTrue');
  assertArray(yScore, 'yScore');
  assertSameLength(yTrue, yScore, 'yTrue', 'yScore');
  const { positive } = binaryLabels(yTrue);
  const pairs = [];
  let positives = 0;
  for (let i = 0; i < yTrue.length; i += 1) {
    const label = normalizeLabel(yTrue[i]);
    if (label === positive) positives += 1;
    pairs.push({ label, score: assertFiniteNumber(yScore[i], 'yScore[' + i + ']') });
  }
  pairs.sort((a, b) => b.score - a.score);
  let tp = 0;
  let fp = 0;
  let area = 0;
  let i = 0;
  while (i < pairs.length) {
    let j = i;
    while (j + 1 < pairs.length && pairs[j + 1].score === pairs[i].score) j += 1;
    let groupPositives = 0;
    for (let k = i; k <= j; k += 1) {
      if (pairs[k].label === positive) {
        tp += 1;
        groupPositives += 1;
      } else {
        fp += 1;
      }
    }
    area += groupPositives * (tp / (tp + fp));
    i = j + 1;
  }
  return area / positives;
}

function makeRng(seed) {
  assertFiniteNumber(seed, 'seed');
  let state = Math.floor(Math.abs(seed)) % 2147483647;
  if (state === 0) state = 1;
  return function next() {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
}

function percentile(sortedValues, q) {
  if (sortedValues.length === 0) throw new RangeError('sortedValues must not be empty');
  if (q < 0 || q > 1) throw new RangeError('q must be within [0,1]');
  const pos = (sortedValues.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sortedValues[lo];
  return sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (pos - lo);
}

function bootstrapCI(metricFn, n, options) {
  if (typeof metricFn !== 'function') throw new TypeError('metricFn must be a function');
  if (!Number.isInteger(n) || n <= 0) throw new RangeError('n must be a positive integer');
  const opts = options || {};
  const iterations = opts.iterations === undefined ? 200 : opts.iterations;
  const seed = opts.seed === undefined ? 1 : opts.seed;
  const alpha = opts.alpha === undefined ? 0.05 : opts.alpha;
  if (!Number.isInteger(iterations) || iterations <= 0) throw new RangeError('iterations must be a positive integer');
  if (!(alpha > 0 && alpha < 1)) throw new RangeError('alpha must be within (0,1)');
  const rng = makeRng(seed);
  const values = [];
  for (let it = 0; it < iterations; it += 1) {
    const idx = new Array(n);
    for (let k = 0; k < n; k += 1) idx[k] = Math.floor(rng() * n);
    values.push(metricFn(idx));
  }
  values.sort((a, b) => a - b);
  return {
    lower: percentile(values, alpha / 2),
    upper: percentile(values, 1 - alpha / 2),
    iterations,
    seed,
  };
}

function mean(values) {
  assertArray(values, 'values');
  if (values.length === 0) throw new RangeError('values must not be empty');
  let sum = 0;
  for (const v of values) sum += assertFiniteNumber(v, 'values entry');
  return sum / values.length;
}

function variance(values) {
  const m = mean(values);
  let acc = 0;
  for (const v of values) acc += (v - m) * (v - m);
  return acc / (values.length - 1);
}

function pairedTTest(a, b) {
  assertArray(a, 'a');
  assertArray(b, 'b');
  assertSameLength(a, b, 'a', 'b');
  if (a.length < 2) throw new RangeError('paired t-test requires at least two pairs');
  const diffs = [];
  for (let i = 0; i < a.length; i += 1) {
    diffs.push(assertFiniteNumber(a[i], 'a[' + i + ']') - assertFiniteNumber(b[i], 'b[' + i + ']'));
  }
  const m = mean(diffs);
  const v = variance(diffs);
  if (v === 0) {
    return { t: m === 0 ? 0 : (m > 0 ? Infinity : -Infinity), df: diffs.length - 1, meanDiff: m, p: m === 0 ? 1 : 0 };
  }
  const t = m / Math.sqrt(v / diffs.length);
  const df = diffs.length - 1;
  return { t, df, meanDiff: m, p: twoSidedP(t, df) };
}

function logGamma(x) {
  const cof = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j += 1) {
    y += 1;
    ser += cof[j] / y;
  }
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

function betaContinuedFraction(a, b, x) {
  const maxIter = 200;
  const eps = 3e-12;
  const fpMin = 1e-300;
  let qab = a + b;
  let qap = a + 1;
  let qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) d = fpMin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

function regularizedIncompleteBeta(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (bt * betaContinuedFraction(a, b, x)) / a;
  return 1 - (bt * betaContinuedFraction(b, a, 1 - x)) / b;
}

function twoSidedP(t, df) {
  if (!Number.isFinite(t)) return 0;
  const x = df / (df + t * t);
  return regularizedIncompleteBeta(df / 2, 0.5, x);
}

function subgroupMetrics(records, options) {
  assertArray(records, 'records');
  const opts = options || {};
  const groupKey = assertNonEmptyString(opts.groupKey, 'groupKey');
  const metric = assertNonEmptyString(opts.metric, 'metric');
  const groups = new Map();
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') throw new TypeError('record must be an object');
    const g = rec[groupKey];
    if (g === undefined || g === null) throw new TypeError('record missing group key ' + groupKey);
    const key = String(g);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(rec);
  }
  const out = {};
  for (const [key, rows] of groups) {
    out[key] = computeMetric(metric, rows);
  }
  return out;
}

function computeMetric(metric, rows) {
  if (metric === 'macroF1') return macroF1(rows.map((r) => r.label), rows.map((r) => r.prediction));
  if (metric === 'microF1') return microF1(rows.map((r) => r.label), rows.map((r) => r.prediction));
  if (metric === 'auroc') return auroc(rows.map((r) => r.label), rows.map((r) => r.score));
  if (metric === 'aupr') return aupr(rows.map((r) => r.label), rows.map((r) => r.score));
  throw new RangeError('unknown metric: ' + metric);
}

function ablationDelta(baseline, variant, metric) {
  assertArray(baseline, 'baseline');
  assertArray(variant, 'variant');
  const m = assertNonEmptyString(metric, 'metric');
  const base = computeMetric(m, baseline);
  const alt = computeMetric(m, variant);
  return { metric: m, baseline: base, variant: alt, delta: alt - base };
}

function tokenize(text) {
  assertNonEmptyString(text, 'text');
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2);
}

function caseAgreement(specialistText, aggregatorText) {
  const spec = new Set(tokenize(specialistText));
  const agg = new Set(tokenize(aggregatorText));
  const shared = [];
  const specialistOnly = [];
  const aggregatorOnly = [];
  for (const t of spec) {
    if (agg.has(t)) shared.push(t);
    else specialistOnly.push(t);
  }
  for (const t of agg) {
    if (!spec.has(t)) aggregatorOnly.push(t);
  }
  shared.sort();
  specialistOnly.sort();
  aggregatorOnly.sort();
  const denom = shared.length + specialistOnly.length;
  return {
    shared,
    specialistOnly,
    aggregatorOnly,
    adoptionRate: denom === 0 ? 0 : shared.length / denom,
  };
}

function createService() {
  const records = [];
  const evaluations = [];
  return {
    record(entry) {
      if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
      records.push(entry);
      return records.length;
    },
    records() {
      return records.slice();
    },
    evaluate(spec) {
      if (!spec || typeof spec !== 'object') throw new TypeError('spec must be an object');
      const kind = assertNonEmptyString(spec.kind, 'kind');
      let result;
      if (kind === 'classification') {
        const metric = assertNonEmptyString(spec.metric, 'metric');
        result = { kind, metric, value: computeMetric(metric, assertArray(spec.records, 'records')) };
      } else if (kind === 'bootstrap') {
        const metric = assertNonEmptyString(spec.metric, 'metric');
        const rows = assertArray(spec.records, 'records');
        const ci = bootstrapCI((idx) => computeMetric(metric, idx.map((i) => rows[i])), rows.length, spec.options);
        result = { kind, metric, point: computeMetric(metric, rows), ci };
      } else if (kind === 'subgroup') {
        result = { kind, groups: subgroupMetrics(assertArray(spec.records, 'records'), spec) };
      } else if (kind === 'pairedT') {
        result = { kind, test: pairedTTest(assertArray(spec.a, 'a'), assertArray(spec.b, 'b')) };
      } else if (kind === 'ablation') {
        result = { kind, comparison: ablationDelta(assertArray(spec.baseline, 'baseline'), assertArray(spec.variant, 'variant'), spec.metric) };
      } else if (kind === 'caseAgreement') {
        result = { kind, agreement: caseAgreement(assertNonEmptyString(spec.specialistText, 'specialistText'), assertNonEmptyString(spec.aggregatorText, 'aggregatorText')) };
      } else {
        throw new RangeError('unknown evaluation kind: ' + kind);
      }
      evaluations.push(result);
      return result;
    },
    evaluations() {
      return evaluations.slice();
    },
  };
}

const servicesByContext = new WeakMap();

/** 读取本插件已注册在宿主上的服务；没有反射层或尚未注册时返回 undefined。 */
function findProvidedService(ctx) {
  if (!ctx || typeof ctx.reflect !== 'object' || typeof ctx.reflect.get !== 'function') return undefined;
  try {
    const value = ctx.reflect.get(PREFIX + 'Service');
    if (value && typeof value.evaluate === 'function' && typeof value.evaluations === 'function') return value;
  } catch {
    /* 服务尚未注册 */
  }
  return undefined;
}

function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  // 同一上下文的重复装载（例如运行时测试再次调用 apply）复用已有服务，
  // 不重复 provide，也不重复挂载事件监听，避免服务注册冲突。
  const cached = servicesByContext.get(ctx);
  if (cached) return cached;
  const existing = findProvidedService(ctx);
  if (existing) {
    servicesByContext.set(ctx, existing);
    return existing;
  }
  const service = createService();
  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX + 'Service', service);
  }
  servicesByContext.set(ctx, service);
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return;
      if (event.type === 'step/end' || event.type === 'turn/end') {
        service.record({ sessionId: session && session.id, type: event.type, at: Date.now() });
      }
    });
  }
  return service;
}

export const name = NAME;
export const inject = [];
export { apply };
export const __test = {
  macroF1,
  microF1,
  auroc,
  aupr,
  bootstrapCI,
  pairedTTest,
  subgroupMetrics,
  ablationDelta,
  caseAgreement,
  createService,
};
