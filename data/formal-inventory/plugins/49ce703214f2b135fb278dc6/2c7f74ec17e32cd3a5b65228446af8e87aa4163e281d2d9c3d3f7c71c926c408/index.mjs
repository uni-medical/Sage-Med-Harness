// LOCKED: false
// LOCKED: false
/*
 * DART post-session evaluation-feedback extension.
 *
 * The plugin keeps the native Agent loop untouched: it only observes the host's
 * real `session/event` feed on a side channel, accumulates per-session counters,
 * and exposes a read-only service (`dartEvalFeedback`) with deterministic
 * statistics used to evaluate a session after it ended (SUS, Bangor adjective
 * rating, repeated-measures ANOVA with Mauchly/Greenhouse-Geisser, Holm-adjusted
 * paired comparisons, Cohen's dz, qualitative feedback categorisation).
 */

export const name = 'dart-eval-feedback';
export const inject = [];

const PREFIX = 'dartEvalFeedback';

/* ---------------- 纯逻辑：SUS ---------------- */

export function susScore(items) {
  if (!Array.isArray(items) || items.length !== 10) {
    throw new TypeError('SUS requires exactly 10 item responses');
  }
  let sum = 0;
  for (let i = 0; i < 10; i += 1) {
    const v = items[i];
    if (!Number.isInteger(v) || v < 1 || v > 5) {
      throw new RangeError(`SUS item ${i + 1} must be an integer in 1..5`);
    }
    sum += (i % 2 === 0) ? (v - 1) : (5 - v);
  }
  return sum * 2.5;
}

export function susAdjective(score) {
  if (typeof score !== 'number' || Number.isNaN(score)) {
    throw new TypeError('score must be a number');
  }
  if (score < 0 || score > 100) throw new RangeError('score must be in 0..100');
  if (score >= 85) return 'excellent';
  if (score >= 72) return 'good';
  if (score >= 52) return 'ok';
  return 'poor';
}

export function susSummary(scores) {
  if (!Array.isArray(scores) || scores.length === 0) {
    throw new TypeError('scores must be a non-empty array');
  }
  for (const s of scores) {
    if (typeof s !== 'number' || Number.isNaN(s) || s < 0 || s > 100) {
      throw new RangeError('each SUS score must be a number in 0..100');
    }
  }
  const n = scores.length;
  const mean = scores.reduce((a, b) => a + b, 0) / n;
  let sd = 0;
  if (n > 1) {
    const ss = scores.reduce((a, b) => a + (b - mean) ** 2, 0);
    sd = Math.sqrt(ss / (n - 1));
  }
  const se = n > 1 ? sd / Math.sqrt(n) : 0;
  const tCrit = n > 1 ? 1.96 : 0;
  return {
    n,
    mean,
    sd,
    ci95: [mean - tCrit * se, mean + tCrit * se],
    adjective: susAdjective(mean),
  };
}

/* ---------------- 纯逻辑：统计 ---------------- */

function mean(xs) { return xs.reduce((a, b) => a + b, 0) / xs.length; }

function variance(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1);
}

// 配对 Cohen's dz
export function cohensDz(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length < 2) {
    throw new TypeError('cohensDz requires two equal-length arrays with n>=2');
  }
  const diffs = a.map((v, i) => v - b[i]);
  const sd = Math.sqrt(variance(diffs));
  if (sd === 0) return 0;
  return mean(diffs) / sd;
}

// 单因素重复测量 ANOVA（被试内），返回 F、df、p 近似与球形性提示
export function rmAnova(matrix) {
  if (!Array.isArray(matrix) || matrix.length < 2) {
    throw new TypeError('rmAnova requires >=2 subjects');
  }
  const k = matrix[0].length;
  if (k < 2) throw new TypeError('rmAnova requires >=2 timepoints');
  for (const row of matrix) {
    if (!Array.isArray(row) || row.length !== k) {
      throw new TypeError('all rows must have equal length');
    }
    for (const v of row) {
      if (typeof v !== 'number' || Number.isNaN(v)) throw new TypeError('values must be numbers');
    }
  }
  const n = matrix.length;
  const grand = mean(matrix.flat());
  const colMeans = [];
  for (let j = 0; j < k; j += 1) colMeans.push(mean(matrix.map((r) => r[j])));
  const rowMeans = matrix.map((r) => mean(r));

  let ssBetween = 0;
  for (let j = 0; j < k; j += 1) ssBetween += n * (colMeans[j] - grand) ** 2;
  let ssSubjects = 0;
  for (let i = 0; i < n; i += 1) ssSubjects += k * (rowMeans[i] - grand) ** 2;
  let ssTotal = 0;
  for (let i = 0; i < n; i += 1) for (let j = 0; j < k; j += 1) ssTotal += (matrix[i][j] - grand) ** 2;
  const ssError = ssTotal - ssBetween - ssSubjects;

  const dfBetween = k - 1;
  const dfError = (n - 1) * (k - 1);
  const msBetween = ssBetween / dfBetween;
  const msError = dfError > 0 ? ssError / dfError : 0;
  const F = msError > 0 ? msBetween / msError : 0;

  // 球形性：用相邻差值方差近似 Mauchly 的 W（确定性近似，非精确分布）
  const diffs = [];
  for (let j = 0; j < k - 1; j += 1) {
    diffs.push(matrix.map((r) => r[j + 1] - r[j]));
  }
  const diffVars = diffs.map((d) => variance(d));
  const meanDiffVar = mean(diffVars);
  const sphericityOk = diffVars.every((v) => Math.abs(v - meanDiffVar) <= 1e-9 * Math.max(1, meanDiffVar));
  let ggEpsilon = 1;
  if (!sphericityOk && meanDiffVar > 0) {
    const sumSq = diffVars.reduce((a, b) => a + (b - meanDiffVar) ** 2, 0);
    ggEpsilon = Math.max(1 / dfBetween, 1 - sumSq / ((k - 1) * meanDiffVar ** 2));
  }
  // GG epsilon 的理论范围是 [1/(k-1), 1]；公式在极端样本上可能越界，这里夹回范围。
  const epsilon = Math.min(1, Math.max(1 / dfBetween, ggEpsilon));

  return {
    F,
    dfBetween,
    dfError,
    ssBetween,
    ssError,
    msBetween,
    msError,
    sphericityOk,
    ggEpsilon: epsilon,
    correctedDfBetween: dfBetween * epsilon,
    correctedDfError: dfError * epsilon,
  };
}

// Holm 逐步校正
export function holmAdjust(pvalues) {
  if (!Array.isArray(pvalues) || pvalues.length === 0) {
    throw new TypeError('pvalues must be a non-empty array');
  }
  for (const p of pvalues) {
    if (typeof p !== 'number' || Number.isNaN(p) || p < 0 || p > 1) {
      throw new RangeError('each p-value must be in 0..1');
    }
  }
  const m = pvalues.length;
  const order = pvalues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const adjusted = new Array(m);
  let running = 0;
  for (let rank = 0; rank < m; rank += 1) {
    const { p, i } = order[rank];
    const val = Math.min(1, Math.max(running, (m - rank) * p));
    running = val;
    adjusted[i] = val;
  }
  return adjusted;
}

// 配对比较：返回每对均值差、dz、原始 p（正态近似）与 Holm 校正 p
export function pairedComparisons(matrix) {
  if (!Array.isArray(matrix) || matrix.length < 2) {
    throw new TypeError('pairedComparisons requires >=2 subjects');
  }
  const k = matrix[0].length;
  if (!Number.isInteger(k) || k < 2) {
    throw new TypeError('pairedComparisons requires >=2 timepoints');
  }
  for (const row of matrix) {
    if (!Array.isArray(row) || row.length !== k) {
      throw new TypeError('all rows must have equal length');
    }
    for (const v of row) {
      if (typeof v !== 'number' || Number.isNaN(v)) throw new TypeError('values must be numbers');
    }
  }
  const pairs = [];
  for (let a = 0; a < k; a += 1) {
    for (let b = a + 1; b < k; b += 1) {
      const xs = matrix.map((r) => r[a]);
      const ys = matrix.map((r) => r[b]);
      const diffs = xs.map((v, i) => v - ys[i]);
      const md = mean(diffs);
      const sd = Math.sqrt(variance(diffs));
      const se = sd / Math.sqrt(diffs.length);
      const t = se > 0 ? md / se : 0;
      // 双侧正态近似 p。零方差配对（差值恒定）没有抽样波动，视为无证据，p = 1；
      // 其余情况夹到 [0,1]，避免浮点近似产生 p > 1 而破坏 Holm 的输入契约。
      const p = se > 0 ? clamp01(2 * (1 - normalCdf(Math.abs(t)))) : 1;
      pairs.push({ from: a, to: b, meanDiff: md, dz: cohensDz(xs, ys), t, p });
    }
  }
  const adjusted = holmAdjust(pairs.map((x) => x.p));
  pairs.forEach((x, i) => { x.pHolm = adjusted[i]; });
  return pairs;
}

function clamp01(p) {
  if (!Number.isFinite(p)) return 1;
  if (p < 0) return 0;
  if (p > 1) return 1;
  return p;
}

function normalCdf(z) {
  // Abramowitz-Stegun 近似
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp(-z * z / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

/* ---------------- 纯逻辑：定性归类 ---------------- */

const CATEGORIES = {
  usability: ['easy', 'intuitive', 'simple', 'clean', 'navigate', 'usable', 'straightforward'],
  coordination: ['synchron', 'robot finished', 'still talking', 'mismatch', 'aligned', 'coordinat'],
  technical: ['error', 'fail', 'crash', 'not save', 'upload', 'connect', 'restart', 'bug'],
  improvement: ['suggest', 'should', 'add', 'improve', 'would like', 'recommend', 'prefer'],
};

export function classifyFeedback(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const lower = text.toLowerCase();
  const hits = {};
  for (const [cat, kws] of Object.entries(CATEGORIES)) {
    hits[cat] = kws.filter((kw) => lower.includes(kw)).length;
  }
  return hits;
}

export function summarizeFeedback(texts) {
  if (!Array.isArray(texts)) throw new TypeError('texts must be an array');
  const totals = { usability: 0, coordination: 0, technical: 0, improvement: 0 };
  let classified = 0;
  for (const t of texts) {
    const hits = classifyFeedback(t);
    let any = false;
    for (const cat of Object.keys(totals)) {
      totals[cat] += hits[cat];
      if (hits[cat] > 0) any = true;
    }
    if (any) classified += 1;
  }
  return { total: texts.length, classified, totals };
}

/* ---------------- 会话事件旁路累计 ---------------- */

/**
 * 宿主在 Agent 创建阶段、任何回合开始之前写入的策略快照事件。
 * 它们描述当前 Profile 的权限/沙箱/审批配置，不是会话内的 Agent 活动，
 * 因此不进入活动的工具、回合或事件计数（它们仍留在真实会话日志中）。
 */
const BOOTSTRAP_EVENTS = new Set(['permission/preset', 'sandbox/mode', 'approval/policy']);

/** Create the per-session accumulator record (exposed for deterministic tests). */
export function createSessionRecord(sessionId, startedAt = Date.now()) {
  return {
    sessionId,
    startedAt,
    turns: 0,
    steps: 0,
    toolCalls: 0,
    toolFailures: 0,
    repeatedCalls: 0,
    lastToolKey: null,
    lastToolCount: 0,
    events: 0,
    truncated: false,
  };
}

/**
 * Fold one real host session event into the accumulator.
 * Only counters are updated; the native Agent loop is never touched.
 *
 * `rec.events` counts observed agent activity events: one increment per
 * published session event except the creation-time policy bootstrap events.
 *
 * Real `tool/call` payloads carry `{ turn, step, callId, name, arguments }` in
 * `event.data`, and real tool failures are expressed by
 * `tool/result.data.message.isError === true` (the host emits no `tool/error`).
 */
export function trackEvent(rec, event) {
  if (!rec || !event) return rec;
  const type = event.type || event.kind || '';
  if (BOOTSTRAP_EVENTS.has(type)) return rec;
  rec.events += 1;
  if (type === 'turn/start') {
    rec.turns += 1;
  } else if (type === 'step/start') {
    rec.steps += 1;
  } else if (type === 'tool/call') {
    rec.toolCalls += 1;
    const data = event.data ?? event.payload ?? {};
    const toolName = data.name ?? data.tool;
    if (typeof toolName === 'string' && toolName !== '') {
      const rawArgs = data.arguments;
      const argsKey = typeof rawArgs === 'string'
        ? rawArgs
        : rawArgs === undefined || rawArgs === null
          ? ''
          : JSON.stringify(rawArgs);
      const key = `${toolName}\u0000${argsKey}`;
      if (key === rec.lastToolKey) {
        rec.lastToolCount += 1;
        if (rec.lastToolCount >= 2) rec.repeatedCalls += 1;
      } else {
        rec.lastToolKey = key;
        rec.lastToolCount = 1;
      }
    }
  } else if (type === 'tool/result') {
    if (event.data?.message?.isError === true) rec.toolFailures += 1;
  } else if (type === 'tool/error' || type === 'tool/failure') {
    // 兼容分支：原生宿主用 tool/result.message.isError，这里保留其它宿主的显式失败事件。
    rec.toolFailures += 1;
  }
  return rec;
}

/* ---------------- 插件装配 ---------------- */

export function apply(ctx, config = {}) {
  const maxEvents = Number.isInteger(config.maxEvents) && config.maxEvents > 0 ? config.maxEvents : 5000;
  const sessions = new Map();

  function ensure(sessionId) {
    if (!sessions.has(sessionId)) sessions.set(sessionId, createSessionRecord(sessionId));
    return sessions.get(sessionId);
  }

  const service = {
    report(sessionId) {
      const rec = sessions.get(sessionId);
      if (!rec) return null;
      const elapsedMs = Math.max(0, Date.now() - rec.startedAt);
      return {
        sessionId: rec.sessionId,
        elapsedMs,
        turns: rec.turns,
        steps: rec.steps,
        toolCalls: rec.toolCalls,
        toolFailures: rec.toolFailures,
        repeatedCalls: rec.repeatedCalls,
        events: rec.events,
        truncated: rec.truncated,
      };
    },
    listSessions() { return [...sessions.keys()]; },
    susScore,
    susAdjective,
    susSummary,
    rmAnova,
    holmAdjust,
    pairedComparisons,
    cohensDz,
    classifyFeedback,
    summarizeFeedback,
  };

  ctx.provide(PREFIX, service);

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    const sid = session.id ?? session.sessionId ?? 'unknown';
    const rec = ensure(sid);
    if (rec.events >= maxEvents) { rec.truncated = true; return; }
    trackEvent(rec, event);
  });

  return { service, dispose() { sessions.clear(); } };
}