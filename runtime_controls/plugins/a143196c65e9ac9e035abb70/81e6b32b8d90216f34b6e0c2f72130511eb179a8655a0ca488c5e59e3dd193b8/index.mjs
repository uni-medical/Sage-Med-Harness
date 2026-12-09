// LOCKED: false
// LOCKED: false
export const name = 'dsh-med-eval-budgeted-search';
export const inject = ['sessions'];

const EPS = 1e-12;
const T975_DF4 = 2.776445;

// 评估上报协议：宿主支持的 ignorable 插件记录名（plugin:<ns>/<name>）。
// 旧实现使用 session.append('dsh-med/evaluation', ...)，该事件类型不在宿主
// SessionEventMap 中且未标 ignorable，冷读会话时 session-query 会以
// SESSION_QUERY_PERSISTENCE_FAILED 拒绝解释日志。插件记录由 SDK
// appendPluginRecord 写入并自动标注 ignorable:true，是宿主支持的扩展契约。
export const DEFAULT_RECORD_TYPE = 'plugin:dsh-med-eval/evaluation';
export const PLUGIN_RECORD_PATTERN = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;

// ---- 约束定义（论文附录 E 表 A4/A5 的七项 ADMET-PMO 约束） ----
export const DEFAULT_CONSTRAINTS = [
  { id: 'MW', direction: 'max', threshold: 500, scale: 150, steepness: 5, weight: 1 },
  { id: 'logP', direction: 'max', threshold: 5.0, scale: 2.0, steepness: 5, weight: 1 },
  { id: 'QED', direction: 'min', threshold: 0.3, scale: 0.2, steepness: 5, weight: 1 },
  { id: 'SA', direction: 'max', threshold: 6.0, scale: 2.0, steepness: 5, weight: 1 },
  { id: 'CYP2D6', direction: 'max', threshold: 0.5, scale: 0.3, steepness: 5, weight: 1 },
  { id: 'hERG', direction: 'max', threshold: 0.5, scale: 0.3, steepness: 5, weight: 1 },
  { id: 'Caco2', direction: 'min', threshold: -5.15, scale: 1.0, steepness: 5, weight: 1 },
];

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number, got ${String(v)}`);
  }
}

function assertNonNegativeInteger(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer, got ${String(v)}`);
  }
}

function sigmoid(z) {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

// 方向归一化：上界约束 a=+1，下界约束 a=-1
export function directionSign(direction) {
  if (direction === 'max') return 1;
  if (direction === 'min') return -1;
  throw new TypeError(`unknown constraint direction: ${String(direction)}`);
}

// 归一化违反量 vi(x) = max(0, (g~i - t~i)/ri)
export function normalizedViolation(value, constraint) {
  assertFiniteNumber(value, 'property value');
  if (!constraint || typeof constraint !== 'object') {
    throw new TypeError('constraint must be an object');
  }
  const a = directionSign(constraint.direction);
  assertFiniteNumber(constraint.threshold, 'constraint.threshold');
  assertFiniteNumber(constraint.scale, 'constraint.scale');
  if (!(constraint.scale > 0)) {
    throw new RangeError('constraint.scale must be positive');
  }
  const gTilde = a * value;
  const tTilde = a * constraint.threshold;
  const raw = (gTilde - tTilde) / constraint.scale;
  return raw > 0 ? raw : 0;
}

// 硬可行性：全部约束满足（边界处等号算可行）
export function isFeasible(properties, constraints = DEFAULT_CONSTRAINTS) {
  if (!properties || typeof properties !== 'object') {
    throw new TypeError('properties must be an object');
  }
  if (!Array.isArray(constraints) || constraints.length === 0) {
    throw new TypeError('constraints must be a non-empty array');
  }
  for (const c of constraints) {
    const v = properties[c.id];
    assertFiniteNumber(v, `properties.${c.id}`);
    if (normalizedViolation(v, c) > 0) return false;
  }
  return true;
}

// 连续 ADMET 分（附录 E.3 式 A1）
export function continuousAdmetScore(properties, constraints = DEFAULT_CONSTRAINTS) {
  if (!properties || typeof properties !== 'object') {
    throw new TypeError('properties must be an object');
  }
  if (!Array.isArray(constraints) || constraints.length === 0) {
    throw new TypeError('constraints must be a non-empty array');
  }
  let num = 0;
  let den = 0;
  for (const c of constraints) {
    const v = properties[c.id];
    assertFiniteNumber(v, `properties.${c.id}`);
    const a = directionSign(c.direction);
    assertFiniteNumber(c.threshold, 'constraint.threshold');
    assertFiniteNumber(c.scale, 'constraint.scale');
    assertFiniteNumber(c.steepness, 'constraint.steepness');
    assertFiniteNumber(c.weight, 'constraint.weight');
    if (!(c.scale > 0)) throw new RangeError('constraint.scale must be positive');
    if (!(c.weight > 0)) throw new RangeError('constraint.weight must be positive');
    const margin = (a * c.threshold - a * v) / c.scale;
    num += c.weight * sigmoid(c.steepness * margin);
    den += c.weight;
  }
  return num / den;
}

// 评估记录规范化：只接受 molecule / targetScore / properties，
// 外部声明的指标（metrics、aaAuc 等）一律忽略，指标由本服务重算。
export function normalizeEvaluation(record) {
  if (!record || typeof record !== 'object') {
    throw new TypeError('evaluation record must be an object');
  }
  const { molecule, targetScore, properties } = record;
  if (typeof molecule !== 'string' || molecule.length === 0) {
    throw new TypeError('evaluation.molecule must be a non-empty string');
  }
  assertFiniteNumber(targetScore, 'evaluation.targetScore');
  if (!properties || typeof properties !== 'object') {
    throw new TypeError('evaluation.properties must be an object');
  }
  return { molecule, targetScore, properties };
}

// 预算：唯一目标评估次数（含初始化）
export function countUniqueEvaluations(evaluations) {
  if (!Array.isArray(evaluations)) {
    throw new TypeError('evaluations must be an array');
  }
  const seen = new Set();
  for (const e of evaluations) {
    const n = normalizeEvaluation(e);
    seen.add(n.molecule);
  }
  return seen.size;
}

// 去重后按首次出现顺序保留唯一评估
export function uniqueEvaluations(evaluations) {
  if (!Array.isArray(evaluations)) {
    throw new TypeError('evaluations must be an array');
  }
  const seen = new Set();
  const out = [];
  for (const e of evaluations) {
    const n = normalizeEvaluation(e);
    if (seen.has(n.molecule)) continue;
    seen.add(n.molecule);
    out.push(n);
  }
  return out;
}

// Target AUC Top-10：按调用序号对运行 Top-10 目标分做步进积分，统一 horizon 视界
export function targetAucTop10(evaluations, horizon = 1000) {
  assertNonNegativeInteger(horizon, 'horizon');
  if (horizon === 0) return 0;
  const uniq = uniqueEvaluations(evaluations);
  if (uniq.length === 0) return 0;
  const top = [];
  let sum = 0;
  for (let n = 1; n <= horizon; n += 1) {
    if (n <= uniq.length) {
      const s = uniq[n - 1].targetScore;
      top.push(s);
      top.sort((a, b) => b - a);
      if (top.length > 10) top.length = 10;
    }
    if (top.length === 0) continue;
    let acc = 0;
    for (const s of top) acc += s;
    sum += acc / top.length;
  }
  return sum / horizon;
}

// AA-AUC：仅统计满足全部约束的分子中的运行最优目标分
export function aaAuc(evaluations, horizon = 1000, constraints = DEFAULT_CONSTRAINTS) {
  assertNonNegativeInteger(horizon, 'horizon');
  if (horizon === 0) return 0;
  const uniq = uniqueEvaluations(evaluations);
  let best = null;
  let sum = 0;
  for (let n = 1; n <= horizon; n += 1) {
    if (n <= uniq.length) {
      const e = uniq[n - 1];
      if (isFeasible(e.properties, constraints)) {
        if (best === null || e.targetScore > best) best = e.targetScore;
      }
    }
    if (best !== null) sum += best;
  }
  return sum / horizon;
}

// Pareto 超体积（二维，参考点 (0,0)，最大化两目标）
export function paretoHypervolume(points, reference = [0, 0]) {
  if (!Array.isArray(points)) {
    throw new TypeError('points must be an array');
  }
  assertFiniteNumber(reference[0], 'reference[0]');
  assertFiniteNumber(reference[1], 'reference[1]');
  const pts = [];
  for (const p of points) {
    if (!Array.isArray(p) || p.length !== 2) {
      throw new TypeError('each point must be a [target, admet] pair');
    }
    assertFiniteNumber(p[0], 'point[0]');
    assertFiniteNumber(p[1], 'point[1]');
    if (p[0] > reference[0] && p[1] > reference[1]) pts.push([p[0], p[1]]);
  }
  if (pts.length === 0) return 0;
  // 按 x 升序（同 x 时 y 降序）排列后，被支配点不会改变任何竖条带的最大高度。
  pts.sort((a, b) => (a[0] - b[0]) || (b[1] - a[1]));
  // 竖条带 (x_{i-1}, x_i] 内被覆盖的高度 = x >= x_i 的点的最大 y（后缀最大，即并集高度）。
  const heights = new Array(pts.length);
  for (let i = pts.length - 1; i >= 0; i -= 1) {
    heights[i] = i === pts.length - 1 ? pts[i][1] : Math.max(pts[i][1], heights[i + 1]);
  }
  let area = 0;
  let prevX = reference[0];
  for (let i = 0; i < pts.length; i += 1) {
    area += (pts[i][0] - prevX) * (heights[i] - reference[1]);
    prevX = pts[i][0];
  }
  return area;
}

// PHV：目标分–连续 ADMET 分空间
export function phv(evaluations, constraints = DEFAULT_CONSTRAINTS, reference = [0, 0]) {
  const uniq = uniqueEvaluations(evaluations);
  const points = uniq.map((e) => [e.targetScore, continuousAdmetScore(e.properties, constraints)]);
  return paretoHypervolume(points, reference);
}

// 单次运行的三类指标
export function runMetrics(evaluations, options = {}) {
  const horizon = options.horizon === undefined ? 1000 : options.horizon;
  const constraints = options.constraints || DEFAULT_CONSTRAINTS;
  const reference = options.reference || [0, 0];
  return {
    targetAucTop10: targetAucTop10(evaluations, horizon),
    aaAuc: aaAuc(evaluations, horizon, constraints),
    phv: phv(evaluations, constraints, reference),
    uniqueEvaluations: countUniqueEvaluations(evaluations),
  };
}

// 按运行索引先任务内平均，再以 t 分布估计未校正 95% 区间
export function aggregateRuns(runValues) {
  if (!Array.isArray(runValues) || runValues.length === 0) {
    throw new TypeError('runValues must be a non-empty array');
  }
  for (const v of runValues) assertFiniteNumber(v, 'run value');
  const n = runValues.length;
  const mean = runValues.reduce((a, b) => a + b, 0) / n;
  if (n < 2) {
    return { n, mean, sd: 0, halfWidth: null, lower: null, upper: null };
  }
  let ss = 0;
  for (const v of runValues) ss += (v - mean) ** 2;
  const sd = Math.sqrt(ss / (n - 1));
  const halfWidth = T975_DF4 * sd / Math.sqrt(n);
  return { n, mean, sd, halfWidth, lower: mean - halfWidth, upper: mean + halfWidth };
}

// 任务内先平均，再对运行级聚合值估计区间
export function aggregateTaskRuns(taskRunValues) {
  if (!Array.isArray(taskRunValues) || taskRunValues.length === 0) {
    throw new TypeError('taskRunValues must be a non-empty array');
  }
  const runCount = taskRunValues[0].length;
  if (runCount === 0) throw new TypeError('each task must have at least one run');
  for (const row of taskRunValues) {
    if (!Array.isArray(row) || row.length !== runCount) {
      throw new TypeError('all tasks must have the same number of runs');
    }
    for (const v of row) assertFiniteNumber(v, 'task run value');
  }
  const perRun = [];
  for (let r = 0; r < runCount; r += 1) {
    let s = 0;
    for (const row of taskRunValues) s += row[r];
    perRun.push(s / taskRunValues.length);
  }
  return { perRun, ...aggregateRuns(perRun) };
}

// 组件移除消融比较
export function ablationComparison(fullMetrics, variantMetrics) {
  if (!fullMetrics || typeof fullMetrics !== 'object') {
    throw new TypeError('fullMetrics must be an object');
  }
  if (!variantMetrics || typeof variantMetrics !== 'object') {
    throw new TypeError('variantMetrics must be an object');
  }
  const keys = ['targetAucTop10', 'aaAuc', 'phv'];
  const out = {};
  for (const k of keys) {
    assertFiniteNumber(fullMetrics[k], `fullMetrics.${k}`);
    assertFiniteNumber(variantMetrics[k], `variantMetrics.${k}`);
    const delta = variantMetrics[k] - fullMetrics[k];
    const rel = Math.abs(fullMetrics[k]) > EPS ? delta / fullMetrics[k] : null;
    out[k] = { full: fullMetrics[k], variant: variantMetrics[k], delta, relative: rel };
  }
  return out;
}

// 评估记录名必须是宿主支持的 plugin: 记录语法，否则会话重放不可用。
export function assertPluginRecordType(recordType) {
  if (typeof recordType !== 'string' || !PLUGIN_RECORD_PATTERN.test(recordType)) {
    throw new TypeError(`recordType must be a plugin: record type, got ${String(recordType)}`);
  }
  return recordType;
}

// ---- DSH 机制实现：旁路评价/反馈服务 + session/event 监听 ----
// 不替换原生 Agent 循环，不注入工具，不驱动在线搜索决策。
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  const horizon = config.horizon === undefined ? 1000 : config.horizon;
  assertNonNegativeInteger(horizon, 'config.horizon');
  const constraints = config.constraints || DEFAULT_CONSTRAINTS;
  if (!Array.isArray(constraints) || constraints.length === 0) {
    throw new TypeError('config.constraints must be a non-empty array');
  }
  const reference = config.reference || [0, 0];
  const maxEvaluations = config.maxEvaluations === undefined ? horizon : config.maxEvaluations;
  assertNonNegativeInteger(maxEvaluations, 'config.maxEvaluations');
  const recordType = assertPluginRecordType(
    config.recordType === undefined ? DEFAULT_RECORD_TYPE : config.recordType,
  );

  const runs = new Map();
  const diagnostics = [];

  function runState(sessionId) {
    let st = runs.get(sessionId);
    if (!st) {
      st = { sessionId, evaluations: [], seen: new Set(), overBudget: false, events: 0 };
      runs.set(sessionId, st);
    }
    return st;
  }

  function record(sessionId, payload) {
    const st = runState(sessionId);
    st.events += 1;
    let ev;
    try {
      ev = normalizeEvaluation(payload);
    } catch (err) {
      diagnostics.push({ kind: 'invalid-evaluation', sessionId, message: String(err && err.message) });
      return { accepted: false, reason: 'invalid-evaluation' };
    }
    if (st.seen.has(ev.molecule)) {
      return { accepted: false, reason: 'duplicate-molecule' };
    }
    if (st.seen.size >= maxEvaluations) {
      st.overBudget = true;
      diagnostics.push({ kind: 'budget-exceeded', sessionId, molecule: ev.molecule });
      return { accepted: false, reason: 'budget-exceeded' };
    }
    st.seen.add(ev.molecule);
    st.evaluations.push(ev);
    return { accepted: true, index: st.evaluations.length };
  }

  function metricsFor(sessionId) {
    const st = runs.get(sessionId);
    if (!st) return null;
    return runMetrics(st.evaluations, { horizon, constraints, reference });
  }

  const service = {
    record,
    recordType,
    metrics: metricsFor,
    evaluations(sessionId) {
      const st = runs.get(sessionId);
      return st ? st.evaluations.slice() : [];
    },
    budget(sessionId) {
      const st = runs.get(sessionId);
      return {
        maxEvaluations,
        used: st ? st.seen.size : 0,
        remaining: st ? Math.max(0, maxEvaluations - st.seen.size) : maxEvaluations,
        overBudget: st ? st.overBudget : false,
      };
    },
    diagnostics() {
      return diagnostics.slice();
    },
    aggregate: aggregateRuns,
    aggregateTaskRuns,
    ablation: ablationComparison,
    constants: { DEFAULT_CONSTRAINTS, T975_DF4, DEFAULT_RECORD_TYPE },
  };

  ctx.provide('dshMedEvalBudgetedSearch', service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!session || !event) return;
      const sessionId = session.id || session.sessionId;
      if (!sessionId) return;
      // 只折叠本服务声明的 ignorable 插件记录；普通会话事件（user/message、
      // assistant/message、turn/step 等）不消耗唯一评估预算。
      if (event.type !== recordType) return;
      record(sessionId, event.data || {});
    });
  }

  return service;
}