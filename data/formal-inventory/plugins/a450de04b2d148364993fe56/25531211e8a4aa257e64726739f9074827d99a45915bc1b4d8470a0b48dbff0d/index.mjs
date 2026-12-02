// LOCKED: false
// LOCKED: false
/**
 * ConfAgents 运行时评价与反馈服务（evaluationFeedback 扩展）。
 *
 * 职责边界：本插件观察并汇总 conformal 门控（CP Judger）的决策质量与效率，
 * 给出 α 调参建议、批内 BES 与消融归因；它不实现、也不替换 Agent 循环，
 * 不产生预测集，不触发协作升级。门控决策由外部编排/CP 生产者通过两种方式送入：
 *
 *   1. session/event 的 step/end 事件载荷（event.data）携带门控字段；
 *   2. 直接调用服务方法 record(sessionId, decision)。
 *
 * 事件接入契约（严格）：载荷必须同时给出 predictionSetSize（非负整数）、
 * containsTruth（boolean）、escalated（boolean）；可选 correct（boolean）、
 * elapsedMs（非负有限数）、tokens（非负有限数）、ablation（非空字符串）。
 * 缺字段或类型不符的载荷被忽略（不进入统计），不会被强制转化为 false，
 * 以免污染覆盖率/准确率这类 conformal 校准信号。没有 predictionSetSize 的
 * 普通 step/end 一律忽略。
 */
export const name = 'confagents-eval-feedback';
export const inject = [];

const PREFIX = 'confagentsEval';
const SERVICE_KEY = 'confagentsEvalFeedback';
const SERVICE_ALIAS = PREFIX + 'Service';

/* ---------------- 纯逻辑函数（可独立断言） ---------------- */

// 校验并规范化一条门控决策记录。
// record: { predictionSetSize, containsTruth, escalated, correct, elapsedMs, tokens, ablation }
export function normalizeDecision(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new TypeError('decision record must be a plain object');
  }
  const size = record.predictionSetSize;
  if (!Number.isInteger(size) || size < 0) {
    throw new RangeError('predictionSetSize must be a non-negative integer');
  }
  if (typeof record.containsTruth !== 'boolean') {
    throw new TypeError('containsTruth must be boolean');
  }
  if (typeof record.escalated !== 'boolean') {
    throw new TypeError('escalated must be boolean');
  }
  const correct = record.correct === undefined ? null : record.correct;
  if (correct !== null && typeof correct !== 'boolean') {
    throw new TypeError('correct must be boolean or undefined');
  }
  const elapsedMs = record.elapsedMs === undefined ? 0 : record.elapsedMs;
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
    throw new RangeError('elapsedMs must be a finite non-negative number');
  }
  const tokens = record.tokens === undefined ? 0 : record.tokens;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) {
    throw new RangeError('tokens must be a finite non-negative number');
  }
  const ablation = record.ablation === undefined || record.ablation === null ? 'baseline' : record.ablation;
  if (typeof ablation !== 'string' || ablation.length === 0) {
    throw new TypeError('ablation must be a non-empty string');
  }
  return { predictionSetSize: size, containsTruth: record.containsTruth, escalated: record.escalated, correct, elapsedMs, tokens, ablation };
}

// 从真实的 step/end 载荷中读取门控决策。返回规范化记录；普通步骤或
// 不完整/非法载荷返回 null（忽略，绝不把缺失布尔值当作 false）。
export function decisionFromEvent(payload, measuredElapsedMs) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.predictionSetSize === undefined) return null;
  if (!Number.isInteger(payload.predictionSetSize) || payload.predictionSetSize < 0) return null;
  if (typeof payload.containsTruth !== 'boolean') return null;
  if (typeof payload.escalated !== 'boolean') return null;
  if (payload.correct !== undefined && typeof payload.correct !== 'boolean') return null;
  if (payload.tokens !== undefined
    && (typeof payload.tokens !== 'number' || !Number.isFinite(payload.tokens) || payload.tokens < 0)) return null;
  if (payload.ablation !== undefined && payload.ablation !== null
    && (typeof payload.ablation !== 'string' || payload.ablation.length === 0)) return null;
  let elapsedMs;
  if (payload.elapsedMs !== undefined) {
    if (typeof payload.elapsedMs !== 'number' || !Number.isFinite(payload.elapsedMs) || payload.elapsedMs < 0) return null;
    elapsedMs = payload.elapsedMs;
  } else if (typeof measuredElapsedMs === 'number' && Number.isFinite(measuredElapsedMs) && measuredElapsedMs >= 0) {
    elapsedMs = measuredElapsedMs;
  } else {
    elapsedMs = 0;
  }
  try {
    return normalizeDecision({
      predictionSetSize: payload.predictionSetSize,
      containsTruth: payload.containsTruth,
      escalated: payload.escalated,
      correct: payload.correct,
      elapsedMs,
      tokens: payload.tokens,
      ablation: payload.ablation === null ? undefined : payload.ablation,
    });
  } catch {
    return null;
  }
}

// 覆盖率与平均预测集大小。records 为已规范化记录数组。
export function summarizeGate(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const n = records.length;
  if (n === 0) {
    return { count: 0, coverage: null, avgSetSize: null, escalationRate: null };
  }
  let covered = 0;
  let sizeSum = 0;
  let escalated = 0;
  for (const r of records) {
    if (r.containsTruth) covered += 1;
    sizeSum += r.predictionSetSize;
    if (r.escalated) escalated += 1;
  }
  return {
    count: n,
    coverage: covered / n,
    avgSetSize: sizeSum / n,
    escalationRate: escalated / n,
  };
}

// 准确率（仅统计 correct 非 null 的记录）。
export function accuracy(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  let judged = 0;
  let right = 0;
  for (const r of records) {
    if (r.correct === null || r.correct === undefined) continue;
    judged += 1;
    if (r.correct) right += 1;
  }
  if (judged === 0) return null;
  return right / judged;
}

// 平均耗时（毫秒）。
export function meanElapsedMs(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  if (records.length === 0) return null;
  let sum = 0;
  for (const r of records) sum += r.elapsedMs;
  return sum / records.length;
}

// 累计 token 用量。
export function totalTokens(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  let sum = 0;
  for (const r of records) sum += r.tokens;
  return sum;
}

// 批内 min-max 归一化；全等时返回 0.5 以避免除零。
export function normalizeInBatch(values) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array');
  if (values.length === 0) return [];
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError('values must be finite numbers');
    }
  }
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (max === min) return values.map(() => 0.5);
  return values.map((v) => (v - min) / (max - min));
}

// BES = ACCnorm - Timenorm，按批次内归一化（论文 §5.2）。
// entries: [{ label, accuracy, elapsedMs }]，返回 [{ label, bes }]。
//
// 退化批次约定：当一批内准确率与耗时都不含任何变异时，两个维度都退化为 [0,1]
// 区间的中点 0.5（min-max 归一化在 max === min 时无定义），此时 BES 差值只剩
// 0.5 - 0.5 = 0 这一伪值，会被误读为“已测得的效率持平”。本插件对这类无可比
// 信息的批次统一报告中性中点 0.5，并在 bes 条目上标注 degenerate: true，使调用
// 方能够区分“真的持平”和“无从比较”。
export const NEUTRAL_BES = 0.5;

export function balancedEfficiencyScores(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (entries.length === 0) return [];
  for (const e of entries) {
    if (e === null || typeof e !== 'object') throw new TypeError('entry must be an object');
    if (typeof e.label !== 'string' || e.label.length === 0) throw new TypeError('entry.label must be a non-empty string');
    if (typeof e.accuracy !== 'number' || !Number.isFinite(e.accuracy)) throw new TypeError('entry.accuracy must be a finite number');
    if (typeof e.elapsedMs !== 'number' || !Number.isFinite(e.elapsedMs) || e.elapsedMs < 0) throw new RangeError('entry.elapsedMs must be a finite non-negative number');
  }
  const accValues = entries.map((e) => e.accuracy);
  const timeValues = entries.map((e) => e.elapsedMs);
  const accConst = accValues.every((v) => v === accValues[0]);
  const timeConst = timeValues.every((v) => v === timeValues[0]);
  if (accConst && timeConst) {
    return entries.map((e) => ({ label: e.label, bes: NEUTRAL_BES, degenerate: true }));
  }
  const accNorm = normalizeInBatch(accValues);
  const timeNorm = normalizeInBatch(timeValues);
  return entries.map((e, i) => ({ label: e.label, bes: accNorm[i] - timeNorm[i], degenerate: false }));
}

// α 调参建议：比较观测覆盖率与目标 1-α，以及平均集合大小与目标集合大小。
// 返回 { direction: 'increase-alpha'|'decrease-alpha'|'hold', reason, suggestedAlpha }
export function suggestAlpha({ alpha, coverage, avgSetSize, targetSetSize = 1.5, coverageTolerance = 0.05, minAlpha = 0.005, maxAlpha = 0.5 }) {
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new RangeError('alpha must be in (0,1)');
  }
  if (coverage !== null && (typeof coverage !== 'number' || !Number.isFinite(coverage) || coverage < 0 || coverage > 1)) {
    throw new RangeError('coverage must be null or in [0,1]');
  }
  if (avgSetSize !== null && (typeof avgSetSize !== 'number' || !Number.isFinite(avgSetSize) || avgSetSize < 0)) {
    throw new RangeError('avgSetSize must be null or non-negative');
  }
  if (typeof targetSetSize !== 'number' || !Number.isFinite(targetSetSize) || targetSetSize <= 0) {
    throw new RangeError('targetSetSize must be positive');
  }
  if (coverage === null || avgSetSize === null) {
    return { direction: 'hold', reason: 'insufficient-observations', suggestedAlpha: alpha };
  }
  const targetCoverage = 1 - alpha;
  const coverageGap = coverage - targetCoverage;
  const clamp = (v) => Math.min(maxAlpha, Math.max(minAlpha, v));
  if (coverageGap < -coverageTolerance) {
    // 覆盖不足：门控过于激进，需要更保守 -> 减小 alpha
    return { direction: 'decrease-alpha', reason: 'coverage-below-target', suggestedAlpha: clamp(alpha / 2) };
  }
  if (avgSetSize > targetSetSize && coverageGap >= -coverageTolerance) {
    // 覆盖达标但集合过大：可放宽 -> 增大 alpha 以降低协作触发
    return { direction: 'increase-alpha', reason: 'set-size-above-target', suggestedAlpha: clamp(alpha * 2) };
  }
  return { direction: 'hold', reason: 'within-tolerance', suggestedAlpha: alpha };
}

// 消融归因：按 ablation 标签分组，输出相对 baseline 的准确率与耗时差。
export function ablationAttribution(records, baselineLabel = 'baseline') {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const groups = new Map();
  for (const r of records) {
    if (!groups.has(r.ablation)) groups.set(r.ablation, []);
    groups.get(r.ablation).push(r);
  }
  const base = groups.get(baselineLabel) || [];
  const baseAcc = accuracy(base);
  const baseTime = meanElapsedMs(base);
  const out = [];
  for (const [label, recs] of groups) {
    const acc = accuracy(recs);
    const time = meanElapsedMs(recs);
    out.push({
      label,
      count: recs.length,
      accuracy: acc,
      meanElapsedMs: time,
      deltaAccuracy: acc !== null && baseAcc !== null ? acc - baseAcc : null,
      deltaElapsedMs: time !== null && baseTime !== null ? time - baseTime : null,
    });
  }
  out.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  return out;
}

/* ---------------- 插件装配 ---------------- */

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const alpha = typeof cfg.alpha === 'number' ? cfg.alpha : 0.05;
  const targetSetSize = typeof cfg.targetSetSize === 'number' ? cfg.targetSetSize : 1.5;
  const coverageTolerance = typeof cfg.coverageTolerance === 'number' ? cfg.coverageTolerance : 0.05;
  const baselineLabel = typeof cfg.baselineLabel === 'string' ? cfg.baselineLabel : 'baseline';

  // 每个 session 的决策记录
  const perSession = new Map();
  // 每个 session 的进行中 step 计时，按 (session, turn, step) 身份分槽
  const stepStart = new Map();

  function bucket(sessionId) {
    let arr = perSession.get(sessionId);
    if (!arr) {
      arr = [];
      perSession.set(sessionId, arr);
    }
    return arr;
  }

  function sessionIdOf(session) {
    if (!session) return null;
    if (typeof session.id === 'string' && session.id.length > 0) return session.id;
    if (session.header && typeof session.header.id === 'string' && session.header.id.length > 0) {
      return session.header.id;
    }
    return null;
  }

  function stepKey(sid, data) {
    const turn = data && data.turn !== undefined ? data.turn : '?';
    const step = data && data.step !== undefined ? data.step : '?';
    return sid + '\u0000' + String(turn) + '\u0000' + String(step);
  }

  function dropSessionTiming(sid) {
    const prefix = sid + '\u0000';
    for (const key of stepStart.keys()) {
      if (key.startsWith(prefix)) stepStart.delete(key);
    }
  }

  // 真实的 session 事件：step/start 分槽计时，step/end 携带门控载荷时入库。
  // 观察器在本进程内同步执行（Session.commit 直接通知），因此 append 后即可查询。
  const offEvent = ctx.on('session/event', (session, event) => {
    const sid = sessionIdOf(session);
    if (!sid || !event || typeof event.type !== 'string') return;
    const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {};
    if (event.type === 'step/start') {
      stepStart.set(stepKey(sid, data), Date.now());
      return;
    }
    if (event.type !== 'step/end') return;
    const started = stepStart.get(stepKey(sid, data));
    if (started !== undefined) stepStart.delete(stepKey(sid, data));
    const measured = started !== undefined ? Math.max(0, Date.now() - started) : undefined;
    const decision = decisionFromEvent(data, measured);
    // 普通步骤（无门控字段）与不完整载荷都不进入统计。
    if (decision === null) return;
    bucket(sid).push(decision);
  });

  // 会话销毁只清理计时槽：已观测的反馈证据保留，便于事后审阅。
  const offDisposed = ctx.on('session/disposed', (session) => {
    const sid = sessionIdOf(session);
    if (sid) dropSessionTiming(sid);
  });

  if (typeof ctx.effect === 'function') {
    if (typeof offEvent === 'function') ctx.effect(() => offEvent);
    if (typeof offDisposed === 'function') ctx.effect(() => offDisposed);
  }

  const service = {
    // 直接摄入入口：供外部 CP 生产者写入一条已完成的门控决策。
    record(sessionId, record) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('sessionId must be a non-empty string');
      }
      const rec = normalizeDecision(record);
      bucket(sessionId).push(rec);
      return { ...rec };
    },
    // 只读查询：返回快照副本，调用方无法改写内部状态。
    records(sessionId) {
      const arr = perSession.get(sessionId);
      return arr ? arr.map((r) => ({ ...r })) : [];
    },
    gateSummary(sessionId) {
      return summarizeGate(perSession.get(sessionId) || []);
    },
    accuracy(sessionId) {
      return accuracy(perSession.get(sessionId) || []);
    },
    meanElapsedMs(sessionId) {
      return meanElapsedMs(perSession.get(sessionId) || []);
    },
    tokens(sessionId) {
      return totalTokens(perSession.get(sessionId) || []);
    },
    alphaAdvice(sessionId) {
      const s = summarizeGate(perSession.get(sessionId) || []);
      return suggestAlpha({ alpha, coverage: s.coverage, avgSetSize: s.avgSetSize, targetSetSize, coverageTolerance });
    },
    bes(entries) {
      return balancedEfficiencyScores(entries);
    },
    ablation(sessionId) {
      return ablationAttribution(perSession.get(sessionId) || [], baselineLabel);
    },
    config() {
      return { alpha, targetSetSize, coverageTolerance, baselineLabel };
    },
    clear(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('sessionId must be a non-empty string');
      }
      perSession.delete(sessionId);
      dropSessionTiming(sessionId);
    },
  };

  ctx.provide(SERVICE_KEY, service);
  ctx.provide(SERVICE_ALIAS, service);

  return service;
}
