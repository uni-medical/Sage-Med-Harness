// LOCKED: false
// CASSIA evaluation-feedback mechanism (entry role=evaluationFeedback).
//
// The DSH plugin contract is a plain ESM module: `name`, `inject`, `apply`
// (plus a default export). There is no `dsh`/`definePlugin` package at
// runtime — the real package is `@deepseek-ai/dsh` and it does not export
// `definePlugin`; importing it made the entry fail activation in a fresh
// Profile. This revision keeps the mechanism and only repairs the real
// interfaces:
//   - load as a plain ESM plugin;
//   - observe real `session/event` records globally (sessions publish in child
//     scopes), reading `{type, data}` envelopes;
//   - count real failure signals: `tool/result` with `data.message.isError`
//     (or `data.error`) and `turn/end` with `reason.kind === 'error'`;
//   - keep the quality/consensus/ontology/threshold semantics and defaults.
export const name = 'cassia-eval-feedback';
export const inject = [];

const SERVICE_NAME = 'cassiaEvalService';
const DEFAULT_QUALITY_THRESHOLD = 75;
const DEFAULT_CONSENSUS_THRESHOLD = 75;
const DEFAULT_FALSE_POSITIVE_WEIGHT = 2;
const MAX_TRACKED_SESSIONS = 512;

// ---------- 纯逻辑：标签归一化 ----------
export function normalizeLabel(label) {
  if (typeof label !== 'string') return '';
  let s = label.trim().toLowerCase();
  s = s.replace(/[-_]+/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/s$/, '');
  return s;
}

function pickMostFrequent(counts) {
  let best = null;
  let bestCount = -1;
  for (const [k, v] of counts) {
    if (v > bestCount) {
      best = k;
      bestCount = v;
    }
  }
  return best;
}

// ---------- 纯逻辑：加权一致性分数 ----------
// 对应原文 CSCL 公式：对每次运行 r=(g,s)，与共识 (gc, sc) 比较，
// 加权匹配 general 与 sub，并计入类型倒置项。
export function consensusScore(runs, options = {}) {
  const wg = options.generalWeight ?? 1;
  const ws = options.subWeight ?? 1;
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new Error('consensusScore: runs must be a non-empty array');
  }
  const norm = runs.map((r) => {
    if (!r || typeof r !== 'object') {
      throw new Error('consensusScore: each run must be an object with general/sub');
    }
    return { general: normalizeLabel(r.general), sub: normalizeLabel(r.sub) };
  });
  const generalCounts = new Map();
  const subCounts = new Map();
  for (const r of norm) {
    generalCounts.set(r.general, (generalCounts.get(r.general) || 0) + 1);
    subCounts.set(r.sub, (subCounts.get(r.sub) || 0) + 1);
  }
  const gc = pickMostFrequent(generalCounts);
  const sc = pickMostFrequent(subCounts);
  let acc = 0;
  for (const r of norm) {
    const gMatch = r.general === gc ? 1 : 0;
    const sMatch = r.sub === sc ? 1 : 0;
    const inversion = (r.general === sc ? 1 : 0) + (r.sub === gc ? 1 : 0);
    acc += wg * gMatch + ws * sMatch + wg * ws * inversion;
  }
  const denom = norm.length * (wg + ws);
  const score = denom === 0 ? 0 : (acc / denom) * 100;
  return {
    score: clamp(score, 0, 100),
    consensusGeneral: gc,
    consensusSub: sc,
    runs: norm.length,
  };
}

// ---------- 纯逻辑：多路一致性取最小值 ----------
// 原文：CS = min(CSCL, CSLLM, consensus-agent)。
export function finalConsensusScore(scores) {
  if (!Array.isArray(scores) || scores.length === 0) {
    throw new Error('finalConsensusScore: scores must be a non-empty array');
  }
  for (const s of scores) {
    if (typeof s !== 'number' || !Number.isFinite(s)) {
      throw new Error('finalConsensusScore: all scores must be finite numbers');
    }
  }
  return Math.min(...scores);
}

// ---------- 纯逻辑：本体树距离三级评价 ----------
// 输入为从根到节点的祖先链（含两端），返回 1 / 0.5 / 0。
export function ontologyGrade(predictedPath, referencePath) {
  if (!Array.isArray(predictedPath) || !Array.isArray(referencePath)) {
    throw new Error('ontologyGrade: paths must be arrays');
  }
  if (predictedPath.length === 0 || referencePath.length === 0) {
    throw new Error('ontologyGrade: paths must be non-empty');
  }
  const pred = predictedPath.map(normalizeLabel);
  const ref = referencePath.map(normalizeLabel);
  if (pred[pred.length - 1] === ref[ref.length - 1]) return 1;
  // 最近公共祖先：距离 = 两侧到 LCA 的步数之和。
  const refIndex = new Map();
  ref.forEach((n, i) => refIndex.set(n, i));
  let lcaPredIdx = -1;
  let lcaRefIdx = -1;
  for (let i = pred.length - 1; i >= 0; i--) {
    if (refIndex.has(pred[i])) {
      lcaPredIdx = i;
      lcaRefIdx = refIndex.get(pred[i]);
      break;
    }
  }
  if (lcaPredIdx === -1) return 0;
  const distance = (pred.length - 1 - lcaPredIdx) + (ref.length - 1 - lcaRefIdx);
  if (distance === 0) return 1;
  if (distance === 1) return 0.5;
  return 0;
}

export function averageAccuracy(grades) {
  if (!Array.isArray(grades) || grades.length === 0) {
    throw new Error('averageAccuracy: grades must be a non-empty array');
  }
  let sum = 0;
  for (const g of grades) {
    if (g !== 0 && g !== 0.5 && g !== 1) {
      throw new Error('averageAccuracy: grades must be 0, 0.5, or 1');
    }
    sum += g;
  }
  return sum / grades.length;
}

// ---------- 纯逻辑：加权代价阈值搜索 ----------
// 原文：Total cost = w*FP + FN，FP = 正确注释被误标为低质量（分数低于阈值），
// FN = 错误注释被误标为高质量（分数高于阈值）。候选阈值取自样本分数本身；
// 恰好落在候选阈值上的样本位于决策边界，既不算误标低质量也不算误标高质量。
export function findQualityThreshold(samples, options = {}) {
  const w = options.falsePositiveWeight ?? DEFAULT_FALSE_POSITIVE_WEIGHT;
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error('findQualityThreshold: samples must be a non-empty array');
  }
  for (const s of samples) {
    if (!s || typeof s.score !== 'number' || typeof s.correct !== 'boolean') {
      throw new Error('findQualityThreshold: each sample needs numeric score and boolean correct');
    }
  }
  const candidates = [...new Set(samples.map((s) => s.score))].sort((a, b) => a - b);
  let best = null;
  for (const t of candidates) {
    let fp = 0;
    let fn = 0;
    for (const s of samples) {
      if (s.correct && s.score < t) fp += 1;
      if (!s.correct && s.score > t) fn += 1;
    }
    const cost = w * fp + fn;
    if (best === null || cost < best.cost) {
      best = { threshold: t, cost, falsePositives: fp, falseNegatives: fn };
    }
  }
  return best;
}

// ---------- 纯逻辑：从事件统计计算质量分 ----------
export function computeQuality(stats, options = {}) {
  const threshold = options.threshold ?? DEFAULT_QUALITY_THRESHOLD;
  const {
    turns = 0,
    steps = 0,
    toolCalls = 0,
    repeatedToolCalls = 0,
    failedEvents = 0,
    elapsedMs = 0,
  } = stats || {};
  const reasons = [];
  let score = 100;
  if (failedEvents > 0) {
    const penalty = Math.min(40, failedEvents * 10);
    score -= penalty;
    reasons.push(`failed events: ${failedEvents} (-${penalty})`);
  }
  if (repeatedToolCalls > 0) {
    const penalty = Math.min(30, repeatedToolCalls * 5);
    score -= penalty;
    reasons.push(`repeated tool calls: ${repeatedToolCalls} (-${penalty})`);
  }
  if (turns === 0 && steps === 0) {
    score -= 50;
    reasons.push('no turns or steps observed (-50)');
  }
  if (toolCalls === 0 && steps > 0) {
    score -= 10;
    reasons.push('steps without tool calls (-10)');
  }
  if (elapsedMs > 600000) {
    score -= 10;
    reasons.push('elapsed over 10 minutes (-10)');
  }
  score = clamp(score, 0, 100);
  const lowQuality = score < threshold;
  return {
    score,
    threshold,
    lowQuality,
    reasons,
    recommendation: lowQuality ? 'annotation-boost' : 'accept',
  };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

// ---------- 真实 Session 事件读取 ----------
function eventData(event) {
  return event && typeof event.data === 'object' && event.data !== null ? event.data : undefined;
}

function toolNameOf(event) {
  const data = eventData(event);
  if (data && typeof data.name === 'string' && data.name.length > 0) return data.name;
  return 'unknown';
}

// 真实宿主失败信号：tool/result 的 message.isError / data.error，
// 以及 turn/end 的 reason.kind === 'error'。
export function isFailedEvent(event) {
  if (!event || typeof event.type !== 'string') return false;
  const data = eventData(event);
  if (event.type === 'tool/result') {
    if (data && data.error !== undefined && data.error !== null) return true;
    const message = data && typeof data.message === 'object' ? data.message : undefined;
    return Boolean(message && message.isError === true);
  }
  if (event.type === 'turn/end') {
    const reason = data && typeof data.reason === 'object' ? data.reason : undefined;
    return Boolean(reason && reason.kind === 'error');
  }
  return false;
}

// ---------- 插件实现 ----------
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('cassia-eval-feedback: ctx.provide is required');
  }
  const qualityThreshold = config.qualityThreshold ?? DEFAULT_QUALITY_THRESHOLD;
  const consensusThreshold = config.consensusThreshold ?? DEFAULT_CONSENSUS_THRESHOLD;
  const falsePositiveWeight = config.falsePositiveWeight ?? DEFAULT_FALSE_POSITIVE_WEIGHT;

  const sessions = new Map();

  function pruneSessions() {
    while (sessions.size > MAX_TRACKED_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) return;
      sessions.delete(oldest);
    }
  }

  function getState(session) {
    const id = session && typeof session === 'object' && typeof session.id === 'string' ? session.id : null;
    if (id === null) return null;
    let st = sessions.get(id);
    if (!st) {
      st = {
        turns: 0,
        steps: 0,
        toolCalls: 0,
        repeatedToolCalls: 0,
        failedEvents: 0,
        startedAt: null,
        endedAt: null,
        toolCounts: new Map(),
        events: 0,
      };
      sessions.set(id, st);
      pruneSessions();
    }
    return st;
  }

  function observe(session, event) {
    if (!event || typeof event.type !== 'string') return;
    const st = getState(session);
    if (!st) return;
    st.events += 1;
    const type = event.type;
    if (type === 'turn/start') {
      st.turns += 1;
      if (st.startedAt === null) st.startedAt = Date.now();
    } else if (type === 'turn/end') {
      st.endedAt = Date.now();
      if (isFailedEvent(event)) st.failedEvents += 1;
    } else if (type === 'step/start') {
      st.steps += 1;
    } else if (type === 'tool/call') {
      st.toolCalls += 1;
      const key = toolNameOf(event);
      const prev = st.toolCounts.get(key) || 0;
      st.toolCounts.set(key, prev + 1);
      if (prev > 0) st.repeatedToolCalls += 1;
    } else if (type === 'tool/result') {
      if (isFailedEvent(event)) st.failedEvents += 1;
    }
  }

  const service = {
    qualityThreshold,
    consensusThreshold,
    falsePositiveWeight,
    statsFor(session) {
      const st = getState(session);
      if (!st) {
        return {
          turns: 0,
          steps: 0,
          toolCalls: 0,
          repeatedToolCalls: 0,
          failedEvents: 0,
          elapsedMs: 0,
          events: 0,
        };
      }
      const elapsedMs = st.startedAt !== null && st.endedAt !== null ? st.endedAt - st.startedAt : 0;
      return {
        turns: st.turns,
        steps: st.steps,
        toolCalls: st.toolCalls,
        repeatedToolCalls: st.repeatedToolCalls,
        failedEvents: st.failedEvents,
        elapsedMs,
        events: st.events,
      };
    },
    evaluate(session) {
      return computeQuality(service.statsFor(session), { threshold: qualityThreshold });
    },
    consensus(runs, options = {}) {
      return consensusScore(runs, options);
    },
    finalConsensus(scores) {
      return finalConsensusScore(scores);
    },
    grade(predictedPath, referencePath) {
      return ontologyGrade(predictedPath, referencePath);
    },
    averageAccuracy(grades) {
      return averageAccuracy(grades);
    },
    findThreshold(samples, options = {}) {
      return findQualityThreshold(samples, {
        falsePositiveWeight,
        ...options,
      });
    },
    reset(session) {
      if (session && typeof session.id === 'string') sessions.delete(session.id);
    },
  };

  ctx.provide(SERVICE_NAME, service);

  if (typeof ctx.on === 'function') {
    // Session 事件在子 scope 中发布：global 监听保证本服务能收到真实会话事件。
    ctx.on('session/event', (session, event) => {
      observe(session, event);
    }, { global: true });
  }

  return service;
}

export default { name, inject, apply };