// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'pathagent-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'pathagentOrchestrator';
const SERVICE_NAME = PREFIX;
const DEFAULT_MAX_ITERATIONS = 5;
const DEFAULT_INITIAL_RATIO = 0.1;
const DEFAULT_SUBSEQUENT_RATIO = 0.05;
const ACTIONS = Object.freeze({
  EXPLORE: 'explore',
  ZOOM: 'zoom',
  CONCLUDE: 'conclude',
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

function assertPositiveInteger(value, label) {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return value;
}

function assertRatio(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new TypeError(`${label} must be a number in (0, 1]`);
  }
  return value;
}

/**
 * 计算某一轮 Navigator 应检索的 patch 数量。
 * 首轮 k1 = ceil(initialRatio * N)，后续 kt = ceil(subsequentRatio * N)，且至少为 1、至多为 N。
 */
export function computePatchQuota(totalPatches, iteration, options = {}) {
  assertNonNegativeInteger(totalPatches, 'totalPatches');
  assertPositiveInteger(iteration, 'iteration');
  const initialRatio = options.initialRatio === undefined
    ? DEFAULT_INITIAL_RATIO
    : assertRatio(options.initialRatio, 'initialRatio');
  const subsequentRatio = options.subsequentRatio === undefined
    ? DEFAULT_SUBSEQUENT_RATIO
    : assertRatio(options.subsequentRatio, 'subsequentRatio');
  if (totalPatches === 0) return 0;
  const ratio = iteration === 1 ? initialRatio : subsequentRatio;
  const raw = Math.ceil(ratio * totalPatches);
  return Math.min(totalPatches, Math.max(1, raw));
}

/**
 * 规范化一个证据条目 {magnification, location:{x,y}, description}。
 */
export function normalizeEvidence(entry) {
  if (!isPlainObject(entry)) {
    throw new TypeError('evidence entry must be an object');
  }
  const magnification = entry.magnification;
  if (typeof magnification !== 'number' || !Number.isFinite(magnification) || magnification <= 0) {
    throw new TypeError('evidence.magnification must be a positive number');
  }
  const location = entry.location;
  if (!isPlainObject(location)) {
    throw new TypeError('evidence.location must be an object');
  }
  const x = location.x;
  const y = location.y;
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
    throw new TypeError('evidence.location.x/y must be finite numbers');
  }
  const description = assertNonEmptyString(entry.description, 'evidence.description');
  return Object.freeze({ magnification, location: Object.freeze({ x, y }), description });
}

function evidenceKey(entry) {
  return `${entry.magnification}@${entry.location.x},${entry.location.y}`;
}

/**
 * 从候选 patch 中剔除已检查过的区域，保持原有顺序。
 */
export function filterUnchecked(candidates, checked) {
  if (!Array.isArray(candidates)) {
    throw new TypeError('candidates must be an array');
  }
  if (!Array.isArray(checked)) {
    throw new TypeError('checked must be an array');
  }
  const seen = new Set();
  for (const item of checked) {
    const normalized = normalizeEvidence(item);
    seen.add(evidenceKey(normalized));
  }
  const out = [];
  for (const item of candidates) {
    const normalized = normalizeEvidence(item);
    const key = evidenceKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

function coerceJson(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: false, reason: 'empty-output' };
    try {
      return { ok: true, value: JSON.parse(trimmed) };
    } catch {
      return { ok: false, reason: 'invalid-json' };
    }
  }
  if (raw === undefined || raw === null) {
    return { ok: false, reason: 'empty-output' };
  }
  return { ok: true, value: raw };
}

/**
 * 解析 Executor 的预测输出。接受 JSON 字符串或对象。
 * 期望形如 {"answer": string, "thinking_steps": string}。
 * 解析失败返回 {ok:false, reason}，不抛异常。
 */
export function parsePrediction(raw) {
  const parsed = coerceJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (!isPlainObject(value)) {
    return { ok: false, reason: 'prediction-not-object' };
  }
  const answer = value.answer;
  const thinking = value.thinking_steps;
  if (typeof answer !== 'string' || answer.trim() === '') {
    return { ok: false, reason: 'prediction-missing-answer' };
  }
  if (typeof thinking !== 'string') {
    return { ok: false, reason: 'prediction-missing-thinking' };
  }
  return { ok: true, value: { answer, thinking } };
}

/**
 * 解析自反思输出。期望 {"sufficient": "Yes"|"No"}。
 */
export function parseReflection(raw) {
  const parsed = coerceJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (!isPlainObject(value)) {
    return { ok: false, reason: 'reflection-not-object' };
  }
  const flag = value.sufficient;
  if (typeof flag !== 'string') {
    return { ok: false, reason: 'reflection-missing-sufficient' };
  }
  const lowered = flag.trim().toLowerCase();
  if (lowered === 'yes') return { ok: true, value: true };
  if (lowered === 'no') return { ok: true, value: false };
  return { ok: false, reason: 'reflection-invalid-sufficient' };
}

/**
 * 解析缺失信息/放大建议输出。接受单个对象或对象数组。
 * 每项形如 {missing_info, zoom_recommendation: "Yes"|"No", zoom_to?, location?}。
 */
export function parseMissingInfo(raw) {
  const parsed = coerceJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0) {
    return { ok: false, reason: 'missing-info-empty' };
  }
  const items = [];
  for (const item of list) {
    if (!isPlainObject(item)) {
      return { ok: false, reason: 'missing-info-not-object' };
    }
    const missing = item.missing_info;
    if (typeof missing !== 'string' || missing.trim() === '') {
      return { ok: false, reason: 'missing-info-missing-text' };
    }
    const rec = item.zoom_recommendation;
    if (typeof rec !== 'string') {
      return { ok: false, reason: 'missing-info-missing-zoom-flag' };
    }
    const lowered = rec.trim().toLowerCase();
    if (lowered !== 'yes' && lowered !== 'no') {
      return { ok: false, reason: 'missing-info-invalid-zoom-flag' };
    }
    const zoom = lowered === 'yes';
    const entry = { missingInfo: missing, zoom };
    if (zoom) {
      const zoomTo = item.zoom_to;
      if (typeof zoomTo !== 'string' || zoomTo.trim() === '') {
        return { ok: false, reason: 'missing-info-missing-zoom-to' };
      }
      const loc = item.location;
      if (!Array.isArray(loc) || loc.length !== 2) {
        return { ok: false, reason: 'missing-info-missing-location' };
      }
      const [x, y] = loc;
      if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
        return { ok: false, reason: 'missing-info-invalid-location' };
      }
      entry.zoomTo = zoomTo;
      entry.location = { x, y };
    }
    items.push(entry);
  }
  return { ok: true, value: items };
}

/**
 * 依据自反思与缺失信息决定下一步动作。
 * 返回 {action, ...}，action ∈ explore|zoom|conclude。
 */
export function decideAction({ sufficient, missingInfo, iteration, maxIterations }) {
  if (typeof sufficient !== 'boolean') {
    throw new TypeError('sufficient must be a boolean');
  }
  assertPositiveInteger(iteration, 'iteration');
  assertPositiveInteger(maxIterations, 'maxIterations');
  if (sufficient) {
    return { action: ACTIONS.CONCLUDE, reason: 'evidence-sufficient' };
  }
  if (iteration >= maxIterations) {
    return { action: ACTIONS.CONCLUDE, reason: 'iteration-budget-exhausted' };
  }
  if (!Array.isArray(missingInfo) || missingInfo.length === 0) {
    return { action: ACTIONS.EXPLORE, reason: 'no-missing-info-provided' };
  }
  const zoomTarget = missingInfo.find((item) => item && item.zoom === true);
  if (zoomTarget) {
    return {
      action: ACTIONS.ZOOM,
      reason: 'zoom-recommended',
      zoomTo: zoomTarget.zoomTo,
      location: zoomTarget.location,
      missingInfo: zoomTarget.missingInfo,
    };
  }
  return {
    action: ACTIONS.EXPLORE,
    reason: 'explore-missing-info',
    missingInfo: missingInfo.map((item) => item.missingInfo).join('; '),
  };
}

/**
 * 创建一次迭代会话的编排状态机。
 * 纯逻辑：不调用模型、不读文件、不联网。
 */
export function createSession(options = {}) {
  const maxIterations = options.maxIterations === undefined
    ? DEFAULT_MAX_ITERATIONS
    : assertPositiveInteger(options.maxIterations, 'maxIterations');
  const initialRatio = options.initialRatio === undefined
    ? DEFAULT_INITIAL_RATIO
    : assertRatio(options.initialRatio, 'initialRatio');
  const subsequentRatio = options.subsequentRatio === undefined
    ? DEFAULT_SUBSEQUENT_RATIO
    : assertRatio(options.subsequentRatio, 'subsequentRatio');
  const question = assertNonEmptyString(options.question, 'question');
  const totalPatches = assertNonNegativeInteger(options.totalPatches, 'totalPatches');

  const state = {
    id: randomUUID(),
    question,
    totalPatches,
    maxIterations,
    initialRatio,
    subsequentRatio,
    iteration: 0,
    evidence: [],
    trace: [],
    finished: false,
    finalAnswer: null,
    finalReasoning: null,
    finalAction: null,
    finalReason: null,
  };

  function quotaFor(iteration) {
    return computePatchQuota(totalPatches, iteration, { initialRatio, subsequentRatio });
  }

  function beginIteration() {
    if (state.finished) {
      throw new Error('session already finished');
    }
    if (state.iteration >= maxIterations) {
      throw new Error('iteration budget exhausted');
    }
    state.iteration += 1;
    return {
      iteration: state.iteration,
      quota: quotaFor(state.iteration),
      evidence: state.evidence.slice(),
    };
  }

  function recordEvidence(entries) {
    if (!Array.isArray(entries)) {
      throw new TypeError('entries must be an array');
    }
    const added = [];
    for (const entry of entries) {
      const normalized = normalizeEvidence(entry);
      const key = evidenceKey(normalized);
      if (state.evidence.some((existing) => evidenceKey(existing) === key)) continue;
      state.evidence.push(normalized);
      added.push(normalized);
    }
    return added;
  }

  function finish(prediction, action, reason) {
    state.finished = true;
    state.finalAnswer = prediction.answer;
    state.finalReasoning = prediction.thinking;
    state.finalAction = action;
    state.finalReason = reason;
  }

  /**
   * 执行一轮「预测答案 → 自反思 → 三选一动作」。
   * CONCLUDE 与 ZOOM 都会终止迭代（Algorithm 1: 放大并合并状态后 break）；
   * 解析失败或非法动作返回 {ok:false, stage, reason}，不抛异常、不写 trace、不推进迭代。
   */
  function step({ prediction, reflection, missingInfo } = {}) {
    if (state.finished) {
      throw new Error('session already finished');
    }
    const pred = parsePrediction(prediction);
    if (!pred.ok) {
      return { ok: false, stage: 'prediction', reason: pred.reason };
    }
    const refl = parseReflection(reflection);
    if (!refl.ok) {
      return { ok: false, stage: 'reflection', reason: refl.reason };
    }
    let missing = [];
    if (!refl.value) {
      const parsedMissing = parseMissingInfo(missingInfo);
      if (!parsedMissing.ok) {
        return { ok: false, stage: 'missing-info', reason: parsedMissing.reason };
      }
      missing = parsedMissing.value;
    }
    const decision = decideAction({
      sufficient: refl.value,
      missingInfo: missing,
      iteration: state.iteration,
      maxIterations,
    });
    const record = {
      iteration: state.iteration,
      answer: pred.value.answer,
      thinking: pred.value.thinking,
      sufficient: refl.value,
      decision,
    };
    state.trace.push(record);
    if (decision.action === ACTIONS.CONCLUDE) {
      finish(pred.value, ACTIONS.CONCLUDE, decision.reason);
    } else if (decision.action === ACTIONS.ZOOM) {
      // Algorithm 1 lines 10-14: 放大证据已由宿主通过 recordEvidence 合并进 St，
      // 随后以本轮预测作为最终答案并 break，不再开启下一轮迭代。
      finish(pred.value, ACTIONS.ZOOM, decision.reason);
    }
    return { ok: true, decision, record };
  }

  function snapshot() {
    return {
      id: state.id,
      question: state.question,
      iteration: state.iteration,
      maxIterations,
      finished: state.finished,
      finalAnswer: state.finalAnswer,
      finalReasoning: state.finalReasoning,
      finalAction: state.finalAction,
      finalReason: state.finalReason,
      evidence: state.evidence.slice(),
      trace: state.trace.slice(),
    };
  }

  return { beginIteration, recordEvidence, step, snapshot, quotaFor };
}

/**
 * 生成注入 system prompt 的迭代状态摘要。
 */
export function renderStateSection(snapshot) {
  if (!isPlainObject(snapshot)) {
    throw new TypeError('snapshot must be an object');
  }
  const lines = [];
  lines.push(`Question: ${snapshot.question}`);
  lines.push(`Iteration: ${snapshot.iteration}/${snapshot.maxIterations}`);
  lines.push(`Evidence entries: ${Array.isArray(snapshot.evidence) ? snapshot.evidence.length : 0}`);
  if (snapshot.finished) {
    lines.push('Status: concluded');
    if (snapshot.finalAnswer) lines.push(`Final answer: ${snapshot.finalAnswer}`);
  } else {
    lines.push('Status: in-progress');
  }
  return lines.join('\n');
}

/**
 * 注册编排服务与唯一前缀的 prompt section。
 * 不注册 AgentFactory，不替换原生 agent loop；插件只维护纯控制状态。
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const maxIterations = config.maxIterations === undefined
    ? DEFAULT_MAX_ITERATIONS
    : assertPositiveInteger(config.maxIterations, 'config.maxIterations');
  const initialRatio = config.initialRatio === undefined
    ? DEFAULT_INITIAL_RATIO
    : assertRatio(config.initialRatio, 'config.initialRatio');
  const subsequentRatio = config.subsequentRatio === undefined
    ? DEFAULT_SUBSEQUENT_RATIO
    : assertRatio(config.subsequentRatio, 'config.subsequentRatio');

  const sessions = new Map();

  const service = {
    createSession(options = {}) {
      const session = createSession({
        maxIterations,
        initialRatio,
        subsequentRatio,
        ...options,
      });
      sessions.set(session.snapshot().id, session);
      return session;
    },
    getSession(id) {
      return sessions.get(id) || null;
    },
    computePatchQuota(totalPatches, iteration) {
      return computePatchQuota(totalPatches, iteration, { initialRatio, subsequentRatio });
    },
    decideAction,
    parsePrediction,
    parseReflection,
    parseMissingInfo,
    renderStateSection,
  };

  ctx.provide(SERVICE_NAME, service);

  ctx.systemPrompt.section({
    name: `${PREFIX}.state`,
    order: 900,
    text: () => {
      const active = Array.from(sessions.values()).filter((s) => !s.snapshot().finished);
      if (active.length === 0) {
        return 'PathAgent orchestration: no iterative analysis session to report.';
      }
      return active.map((s) => renderStateSection(s.snapshot())).join('\n\n');
    },
  });

  return service;
}

export default { name, inject, apply };