// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'spark-eval-feedback';
export const inject = [];

const PREFIX = 'sparkEval';

/* ------------------------------------------------------------------ *
 * 纯逻辑：参数验证（非 agent 规则）
 * ------------------------------------------------------------------ */

export function isMissingOrZero(v) {
  return v === null || v === undefined || v === '' || (typeof v === 'number' && (Number.isNaN(v) || v === 0));
}

export function zeroNaFraction(values) {
  if (!Array.isArray(values) || values.length === 0) return 1;
  let bad = 0;
  for (const v of values) if (isMissingOrZero(v)) bad += 1;
  return bad / values.length;
}

/**
 * 非 agent 验证规则：>80% 测量为 0 或 NA 的参数剔除。
 * @param {Record<string, Array<number|null>>} parameterMeasurements
 * @param {{threshold?: number}} [opts]
 * @returns {{verified: string[], excluded: Array<{parameter: string, reason: string, fraction: number}>}}
 */
export function verifyParametersNonAgent(parameterMeasurements, opts = {}) {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : 0.8;
  if (threshold < 0 || threshold > 1) throw new RangeError('threshold must be in [0,1]');
  if (!parameterMeasurements || typeof parameterMeasurements !== 'object') {
    throw new TypeError('parameterMeasurements must be an object');
  }
  const verified = [];
  const excluded = [];
  for (const key of Object.keys(parameterMeasurements)) {
    const values = parameterMeasurements[key];
    if (!Array.isArray(values)) throw new TypeError(`measurements for ${key} must be an array`);
    const frac = zeroNaFraction(values);
    if (frac > threshold) {
      excluded.push({ parameter: key, reason: 'zero-or-na-fraction', fraction: frac });
    } else {
      verified.push(key);
    }
  }
  verified.sort();
  excluded.sort((a, b) => (a.parameter < b.parameter ? -1 : a.parameter > b.parameter ? 1 : 0));
  return { verified, excluded };
}

/**
 * agent 审查结果合并：agent 给出 {parameter, reason} 列表，剔除未归一化/非数值/显著偏离。
 * 只接受结构化记录，不执行任何文本指令。
 */
export function applyAgentReview(nonAgentResult, agentExclusions) {
  if (!nonAgentResult || !Array.isArray(nonAgentResult.verified)) {
    throw new TypeError('nonAgentResult.verified must be an array');
  }
  const list = Array.isArray(agentExclusions) ? agentExclusions : [];
  const excludedSet = new Map();
  for (const e of list) {
    if (!e || typeof e.parameter !== 'string') throw new TypeError('agent exclusion needs parameter string');
    const reason = typeof e.reason === 'string' && e.reason.length > 0 ? e.reason : 'agent-review';
    excludedSet.set(e.parameter, reason);
  }
  const verified = [];
  const excluded = nonAgentResult.excluded.slice();
  for (const p of nonAgentResult.verified) {
    if (excludedSet.has(p)) {
      excluded.push({ parameter: p, reason: excludedSet.get(p), fraction: null });
    } else {
      verified.push(p);
    }
  }
  verified.sort();
  excluded.sort((a, b) => (a.parameter < b.parameter ? -1 : a.parameter > b.parameter ? 1 : 0));
  return { verified, excluded };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：Pearson 相关 + 网络聚类去相关
 * ------------------------------------------------------------------ */

export function pearson(xs, ys) {
  if (!Array.isArray(xs) || !Array.isArray(ys)) throw new TypeError('pearson needs arrays');
  if (xs.length !== ys.length) throw new RangeError('pearson arrays must have equal length');
  const n = xs.length;
  if (n < 2) return 0;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i += 1) { sx += xs[i]; sy += ys[i]; }
  const mx = sx / n, my = sy / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i += 1) {
    const a = xs[i] - mx, b = ys[i] - my;
    num += a * b; dx += a * a; dy += b * b;
  }
  if (dx === 0 || dy === 0) return 0;
  return num / Math.sqrt(dx * dy);
}

/**
 * 按 |r| > threshold 建图，连通分量聚类，每簇保留字典序最小者。
 * @param {Record<string, number[]>} series
 * @param {{threshold?: number}} [opts]
 */
export function decorrelateByPearson(series, opts = {}) {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : 0.9;
  if (threshold < 0 || threshold > 1) throw new RangeError('threshold must be in [0,1]');
  if (!series || typeof series !== 'object') throw new TypeError('series must be an object');
  const keys = Object.keys(series).sort();
  for (const k of keys) {
    if (!Array.isArray(series[k])) throw new TypeError(`series ${k} must be array`);
  }
  const parent = new Map(keys.map((k) => [k, k]));
  const find = (a) => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); };
  for (let i = 0; i < keys.length; i += 1) {
    for (let j = i + 1; j < keys.length; j += 1) {
      const a = keys[i], b = keys[j];
      const la = series[a].length, lb = series[b].length;
      const n = Math.min(la, lb);
      if (n < 2) continue;
      const r = pearson(series[a].slice(0, n), series[b].slice(0, n));
      if (Math.abs(r) > threshold) union(a, b);
    }
  }
  const clusters = new Map();
  for (const k of keys) {
    const root = find(k);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(k);
  }
  const kept = [];
  const removed = [];
  for (const members of clusters.values()) {
    members.sort();
    kept.push(members[0]);
    for (let i = 1; i < members.length; i += 1) removed.push({ parameter: members[i], clusterRepresentative: members[0] });
  }
  kept.sort();
  removed.sort((a, b) => (a.parameter < b.parameter ? -1 : a.parameter > b.parameter ? 1 : 0));
  return { kept, removed, clusterCount: clusters.size };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：Jaccard 风险分组去相关
 * ------------------------------------------------------------------ */

export function jaccard(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) throw new TypeError('jaccard needs arrays');
  const sa = new Set(a), sb = new Set(b);
  let inter = 0;
  for (const v of sa) if (sb.has(v)) inter += 1;
  const union = sa.size + sb.size - inter;
  if (union === 0) return 1;
  return inter / union;
}

/**
 * 二分类风险分组去相关：Jaccard > threshold 视为同簇，每簇保留一个。
 * @param {Record<string, Array<string|number>>} highRiskGroups
 * @param {{threshold?: number}} [opts]
 */
export function decorrelateByJaccard(highRiskGroups, opts = {}) {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : 0.85;
  if (threshold < 0 || threshold > 1) throw new RangeError('threshold must be in [0,1]');
  if (!highRiskGroups || typeof highRiskGroups !== 'object') throw new TypeError('highRiskGroups must be an object');
  const keys = Object.keys(highRiskGroups).sort();
  for (const k of keys) if (!Array.isArray(highRiskGroups[k])) throw new TypeError(`group ${k} must be array`);
  const parent = new Map(keys.map((k) => [k, k]));
  const find = (a) => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); };
  for (let i = 0; i < keys.length; i += 1) {
    for (let j = i + 1; j < keys.length; j += 1) {
      if (jaccard(highRiskGroups[keys[i]], highRiskGroups[keys[j]]) > threshold) union(keys[i], keys[j]);
    }
  }
  const clusters = new Map();
  for (const k of keys) {
    const root = find(k);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(k);
  }
  const kept = [];
  const removed = [];
  for (const members of clusters.values()) {
    members.sort();
    kept.push(members[0]);
    for (let i = 1; i < members.length; i += 1) removed.push({ parameter: members[i], clusterRepresentative: members[0] });
  }
  kept.sort();
  removed.sort((a, b) => (a.parameter < b.parameter ? -1 : a.parameter > b.parameter ? 1 : 0));
  return { kept, removed, clusterCount: clusters.size };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：Benjamini–Hochberg FDR
 * ------------------------------------------------------------------ */

export function benjaminiHochberg(pValues, q = 0.05) {
  if (!Array.isArray(pValues)) throw new TypeError('pValues must be array');
  if (q <= 0 || q > 1) throw new RangeError('q must be in (0,1]');
  const n = pValues.length;
  if (n === 0) return { rejected: [], adjusted: [], threshold: 0 };
  for (const p of pValues) {
    if (typeof p !== 'number' || Number.isNaN(p) || p < 0 || p > 1) throw new RangeError('p-values must be in [0,1]');
  }
  const order = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p || a.i - b.i);
  const adjusted = new Array(n).fill(1);
  let prev = 1;
  for (let k = n - 1; k >= 0; k -= 1) {
    const rank = k + 1;
    const val = Math.min(prev, (order[k].p * n) / rank);
    adjusted[order[k].i] = val;
    prev = val;
  }
  let maxRank = 0;
  for (let k = 0; k < n; k += 1) {
    const rank = k + 1;
    if (order[k].p <= (q * rank) / n) maxRank = rank;
  }
  const rejected = [];
  for (let k = 0; k < maxRank; k += 1) rejected.push(order[k].i);
  rejected.sort((a, b) => a - b);
  const threshold = maxRank === 0 ? 0 : (q * maxRank) / n;
  return { rejected, adjusted, threshold };
}

/**
 * 按终点分别校正：endpoints = { endpointName: number[] }
 */
export function benjaminiHochbergByEndpoint(endpoints, q = 0.05) {
  if (!endpoints || typeof endpoints !== 'object') throw new TypeError('endpoints must be an object');
  const out = {};
  for (const key of Object.keys(endpoints)) {
    out[key] = benjaminiHochberg(endpoints[key], q);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：批次效应检测
 * ------------------------------------------------------------------ */

export function median(values) {
  if (!Array.isArray(values) || values.length === 0) throw new RangeError('median needs non-empty array');
  const s = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

export function mad(values) {
  const m = median(values);
  const dev = values.map((v) => Math.abs(v - m));
  return median(dev);
}

function rankAverage(values) {
  const idx = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v || a.i - b.i);
  const ranks = new Array(values.length);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1].v === idx[i].v) j += 1;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) ranks[idx[k].i] = avg;
    i = j + 1;
  }
  return ranks;
}

/**
 * Kruskal–Wallis H 统计量与 epsilon-squared 效应量。
 * groups: 数组的数组，每组为样本值。
 */
export function kruskalWallis(groups) {
  if (!Array.isArray(groups) || groups.length < 2) throw new RangeError('kruskalWallis needs >=2 groups');
  const flat = [];
  const groupIdx = [];
  for (let g = 0; g < groups.length; g += 1) {
    if (!Array.isArray(groups[g]) || groups[g].length === 0) throw new RangeError('each group must be non-empty array');
    for (const v of groups[g]) { flat.push(v); groupIdx.push(g); }
  }
  const N = flat.length;
  const ranks = rankAverage(flat);
  const sumByGroup = new Array(groups.length).fill(0);
  const countByGroup = new Array(groups.length).fill(0);
  for (let i = 0; i < N; i += 1) {
    sumByGroup[groupIdx[i]] += ranks[i];
    countByGroup[groupIdx[i]] += 1;
  }
  let H = 0;
  for (let g = 0; g < groups.length; g += 1) {
    H += (sumByGroup[g] * sumByGroup[g]) / countByGroup[g];
  }
  H = (12 / (N * (N + 1))) * H - 3 * (N + 1);
  const epsilonSquared = N > 1 ? (H - groups.length + 1) / (N - groups.length) : 0;
  return { H, epsilonSquared, N, k: groups.length };
}

/**
 * 批次效应判定：对每个（参数, 项目）计算分布统计，用 MAD 归一化的项目中位数最大绝对差。
 * >2 剔除；1–2 标记 mild；<=1 视为可接受。
 * @param {Record<string, Record<string, number[]>>} parameterByProject
 * @param {{excludeAbove?: number, mildAbove?: number}} [opts]
 */
export function detectBatchEffects(parameterByProject, opts = {}) {
  const excludeAbove = typeof opts.excludeAbove === 'number' ? opts.excludeAbove : 2;
  const mildAbove = typeof opts.mildAbove === 'number' ? opts.mildAbove : 1;
  if (!parameterByProject || typeof parameterByProject !== 'object') throw new TypeError('parameterByProject must be an object');
  const results = [];
  for (const param of Object.keys(parameterByProject).sort()) {
    const projects = parameterByProject[param];
    if (!projects || typeof projects !== 'object') throw new TypeError(`projects for ${param} must be object`);
    const projectNames = Object.keys(projects).sort();
    const groups = [];
    const medians = [];
    const allValues = [];
    for (const p of projectNames) {
      const vals = projects[p];
      if (!Array.isArray(vals) || vals.length === 0) throw new RangeError(`project ${p} of ${param} must be non-empty array`);
      groups.push(vals);
      medians.push(median(vals));
      for (const v of vals) allValues.push(v);
    }
    const globalMedian = median(allValues);
    const globalMad = mad(allValues);
    let maxAbsDiff = 0;
    for (const m of medians) maxAbsDiff = Math.max(maxAbsDiff, Math.abs(m - globalMedian));
    const normalized = globalMad === 0 ? (maxAbsDiff === 0 ? 0 : Infinity) : maxAbsDiff / globalMad;
    let kw = null;
    if (groups.length >= 2) kw = kruskalWallis(groups);
    let status = 'ok';
    if (normalized > excludeAbove) status = 'excluded';
    else if (normalized > mildAbove) status = 'mild';
    results.push({
      parameter: param,
      projects: projectNames,
      globalMedian,
      globalMad,
      maxAbsMedianDiff: maxAbsDiff,
      normalizedMedianDiff: normalized,
      kruskalWallis: kw,
      status,
    });
  }
  const excluded = results.filter((r) => r.status === 'excluded').map((r) => r.parameter);
  const mild = results.filter((r) => r.status === 'mild').map((r) => r.parameter);
  return { results, excluded, mild };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：时间序列四过滤器
 * ------------------------------------------------------------------ */

export function temporalFilters(counts, opts = {}) {
  const supportMin = typeof opts.supportMin === 'number' ? opts.supportMin : 30;
  const directionAbsMin = typeof opts.directionAbsMin === 'number' ? opts.directionAbsMin : 12;
  const directionRatioMin = typeof opts.directionRatioMin === 'number' ? opts.directionRatioMin : 5;
  const cnMin = typeof opts.cnMin === 'number' ? opts.cnMin : 0.85;
  const suffMin = typeof opts.suffMin === 'number' ? opts.suffMin : 0.2;
  const suffMax = typeof opts.suffMax === 'number' ? opts.suffMax : 0.8;
  if (!counts || typeof counts !== 'object') throw new TypeError('counts must be object');
  const { n00, n01, n10, n11 } = counts;
  for (const [k, v] of Object.entries({ n00, n01, n10, n11 })) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new RangeError(`${k} must be non-negative finite number`);
  }
  const support = n11 >= supportMin;
  const absDiff = Math.abs(n01 - n10);
  const dirAB = n01 === 0 ? (n10 === 0 ? 1 : Infinity) : n10 / n01;
  const dirBA = n10 === 0 ? (n01 === 0 ? 1 : Infinity) : n01 / n10;
  const directionality = absDiff >= directionAbsMin && (dirAB > directionRatioMin || dirBA > directionRatioMin);
  const orientation = dirAB > dirBA ? 'A->B' : dirBA > dirAB ? 'B->A' : 'none';
  const cn = n01 + n11 === 0 ? 0 : n11 / (n01 + n11);
  const conditionalNecessity = cn > cnMin;
  const suff = n10 + n11 === 0 ? 0 : n11 / (n10 + n11);
  const sufficiency = suff >= suffMin && suff <= suffMax;
  const pass = support && directionality && conditionalNecessity && sufficiency;
  return { support, directionality, orientation, conditionalNecessity, sufficiency, cn, suff, pass };
}

/**
 * 链与侵袭性关联判定：病理变量比 >= 5.0 且相对风险比 >= 2.0，至少两个比值超阈值。
 */
export function chainAggressiveness(ratios, opts = {}) {
  const pathMin = typeof opts.pathMin === 'number' ? opts.pathMin : 5.0;
  const rrMin = typeof opts.rrMin === 'number' ? opts.rrMin : 2.0;
  const minOver = typeof opts.minOver === 'number' ? opts.minOver : 2;
  if (!ratios || typeof ratios !== 'object') throw new TypeError('ratios must be object');
  const values = [];
  for (const k of Object.keys(ratios)) {
    const v = ratios[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new RangeError(`ratio ${k} must be finite number`);
    values.push(v);
  }
  const over = values.filter((v) => v >= Math.min(pathMin, rrMin)).length;
  const pathOver = Object.keys(ratios).filter((k) => k.startsWith('path') && ratios[k] >= pathMin).length;
  const rrOver = Object.keys(ratios).filter((k) => k.startsWith('rr') && ratios[k] >= rrMin).length;
  const pass = over >= minOver && pathOver >= 1 && rrOver >= 1;
  return { pass, over, pathOver, rrOver };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：代码层反馈（错误重试 / 超时重试）
 * ------------------------------------------------------------------ */

export function codeFeedbackDecision(attempt, outcome, opts = {}) {
  const maxAttempts = typeof opts.maxAttempts === 'number' ? opts.maxAttempts : 3;
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 60000;
  if (typeof attempt !== 'number' || attempt < 0) throw new RangeError('attempt must be >= 0');
  if (!outcome || typeof outcome !== 'object') throw new TypeError('outcome must be object');
  const { ok, elapsedMs, error } = outcome;
  if (ok === true) return { action: 'accept', attempt };
  if (typeof elapsedMs === 'number' && elapsedMs > timeoutMs) {
    if (attempt + 1 >= maxAttempts) return { action: 'fail', attempt, reason: 'timeout-exhausted' };
    return { action: 'retry', attempt: attempt + 1, reason: 'timeout', hint: 'find faster implementation' };
  }
  if (attempt + 1 >= maxAttempts) return { action: 'fail', attempt, reason: 'error-exhausted' };
  return { action: 'retry', attempt: attempt + 1, reason: 'error', hint: typeof error === 'string' ? error : 'review code' };
}

/* ------------------------------------------------------------------ *
 * 事件派生评价：从真实 session/event 累积反馈记录
 * ------------------------------------------------------------------ */

function digestOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

/** 原生 bash 把非零退出码写进结果文本，而不是抛出 tool/error 事件。 */
const EXIT_CODE_PATTERN = /\[exit code:\s*(-?\d+)\s*\]/i;

function resultText(message) {
  const blocks = message && Array.isArray(message.content) ? message.content : [];
  const parts = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (typeof block.text === 'string') parts.push(block.text);
    else if (Array.isArray(block.content)) parts.push(resultText(block));
  }
  return parts.join('\n');
}

/**
 * 会话创建时，权限/沙箱/审批插件会先写入 permission/preset、sandbox/mode、approval/policy
 * 之类的配置记录；它们描述宿主配置而不是 Agent 的评测行为。评测记录从该会话的第一条真实
 * 活动（收件箱变更、回合/步骤、消息、工具调用与结果）开始，避免为“刚创建、尚未执行”的
 * 会话伪造评测状态；一旦活动开始，后续事件（包括配置类记录）都按原样计数。
 */
const ACTIVITY_EVENT_TYPES = new Set([
  'agent/inbox/spliced',
  'turn/start',
  'step/start',
  'request/header',
  'user/message',
  'assistant/message',
  'assistant/attempt',
  'tool/call',
  'tool/result',
]);

function createEvaluationService() {
  const sessions = new Map();

  function ensure(sessionId) {
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, {
        sessionId,
        events: 0,
        toolCalls: 0,
        toolFailures: 0,
        repeatedToolCalls: 0,
        lastToolSignature: null,
        lastToolRepeat: 0,
        turnStarts: 0,
        turnEnds: 0,
        stepStarts: 0,
        stepEnds: 0,
        feedback: [],
      });
    }
    return sessions.get(sessionId);
  }

  function record(sessionId, event) {
    const type = event && typeof event.type === 'string' ? event.type : '';
    if (!sessions.has(sessionId) && !ACTIVITY_EVENT_TYPES.has(type)) return null;
    const rec = ensure(sessionId);
    rec.events += 1;
    const data = event && event.data && typeof event.data === 'object' ? event.data : {};
    if (type === 'turn/start') rec.turnStarts += 1;
    else if (type === 'turn/end') rec.turnEnds += 1;
    else if (type === 'step/start') rec.stepStarts += 1;
    else if (type === 'step/end') rec.stepEnds += 1;
    else if (type === 'tool/call') {
      rec.toolCalls += 1;
      const name = typeof data.name === 'string' ? data.name : '';
      const signature = digestOf({ name, arguments: data.arguments === undefined ? null : data.arguments });
      if (signature === rec.lastToolSignature) {
        rec.lastToolRepeat += 1;
        rec.repeatedToolCalls += 1;
        rec.feedback.push({
          kind: 'repeated-tool-call',
          type,
          at: rec.events,
          callId: typeof data.callId === 'string' ? data.callId : null,
          name,
          repeat: rec.lastToolRepeat,
        });
      } else {
        rec.lastToolSignature = signature;
        rec.lastToolRepeat = 0;
      }
    } else if (type === 'tool/result') {
      const message = data.message && typeof data.message === 'object' ? data.message : {};
      const text = resultText(message);
      const matched = EXIT_CODE_PATTERN.exec(text);
      const exitCode = matched ? Number(matched[1]) : null;
      const failed = message.isError === true || (exitCode !== null && exitCode !== 0);
      if (failed) {
        rec.toolFailures += 1;
        rec.feedback.push({
          kind: 'tool-failure',
          type,
          at: rec.events,
          callId: typeof message.toolCallId === 'string' ? message.toolCallId : null,
          isError: message.isError === true,
          exitCode,
          detail: text.slice(0, 200),
        });
      }
    }
    return rec;
  }

  return {
    record,
    snapshot(sessionId) {
      const rec = sessions.get(sessionId);
      if (!rec) return null;
      return {
        sessionId: rec.sessionId,
        events: rec.events,
        toolCalls: rec.toolCalls,
        toolFailures: rec.toolFailures,
        repeatedToolCalls: rec.repeatedToolCalls,
        turnStarts: rec.turnStarts,
        turnEnds: rec.turnEnds,
        stepStarts: rec.stepStarts,
        stepEnds: rec.stepEnds,
        feedback: rec.feedback.slice(),
      };
    },
    listSessions() {
      return Array.from(sessions.keys());
    },
    verifyParametersNonAgent,
    applyAgentReview,
    decorrelateByPearson,
    decorrelateByJaccard,
    benjaminiHochberg,
    benjaminiHochbergByEndpoint,
    detectBatchEffects,
    temporalFilters,
    chainAggressiveness,
    codeFeedbackDecision,
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  const service = createEvaluationService();
  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const sessionId = session && (session.id || session.sessionId || (session.header && session.header.id));
      if (!sessionId) return;
      service.record(sessionId, event);
    });
  }
  return service;
}
