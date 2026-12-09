// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * MedZERO 确定性评价反馈机制（evaluationFeedback）。
 *
 * 论文依据：
 * - Eq.(4)-(6) 选项级一致度 s_agr = max_j n_j / n_valid，弃权(∅)不计入 n_valid，n_valid=0 时 s_agr=0。
 * - Eq.(7) 前沿奖励 r_front = -|s_agr - γ|，γ∈(0,1)。
 * - Eq.(2)/(8) Examiner 奖励 r_exam = λ_front·r_front + λ_div·r_div + λ_ground·r_ground。
 * - Eq.(11) 前沿带只保留 n_valid>0 且 s_min ≤ s_agr ≤ s_max 的样本。
 * - Eq.(15)-(17) 多数一致性奖励 r_maj 与联合奖励 r_maj + β·r_ground。
 * - Eq.(18)-(20) 与 Appendix F 开放式两阶段评测与多映射器稳健性对照。
 *
 * 接入形态：被动、确定性的评价反馈服务。通过 ctx.on('session/event') 观察真实
 * DSH 会话事件（真实事件契约为 {type, seq, time, data, ignorable?}），维护按会话
 * 指标账本，并通过 ctx.provide('medzeroEvalFeedback', service) 供宿主读取。
 *
 * 审计记录使用 SDK 的真实插件记录接口：
 *   appendPluginRecord(session, 'plugin:medzero-eval-feedback/audit', payload)
 * 该接口由 SDK 标注 ignorable，记录只进入会话日志、不进入模型可见面，并可被
 * SessionQuery 重放校验。旧的任意事件类型 'medzero/eval-sample' 不被 harness
 * 识别，会破坏会话重放（SESSION_QUERY_PERSISTENCE_FAILED），已移除。
 *
 * 本插件不替换原生 Agent 循环，也不驱动模型/工具调用。
 */
import { randomUUID } from 'node:crypto';

export const name = 'medzero-eval-feedback';
export const inject = [];

const ABSTAIN = null;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertOptionSet(options) {
  if (!Array.isArray(options) || options.length === 0) {
    throw new TypeError('options must be a non-empty array');
  }
  const seen = new Set();
  for (const o of options) {
    if (typeof o !== 'string' || o.length === 0) {
      throw new TypeError('each option must be a non-empty string');
    }
    if (seen.has(o)) {
      throw new TypeError(`duplicate option: ${o}`);
    }
    seen.add(o);
  }
  return seen;
}

/**
 * 选项级一致度 s_agr = max_j n_j / n_valid。
 * mappings: 每个元素为选项字符串或 null(弃权/无法映射)。
 * 返回 { sagr, counts, nValid, majority }。
 */
export function optionAgreement(mappings, options) {
  const optionSet = assertOptionSet(options);
  if (!Array.isArray(mappings)) {
    throw new TypeError('mappings must be an array');
  }
  const counts = new Map();
  for (const o of options) counts.set(o, 0);
  let nValid = 0;
  for (const m of mappings) {
    if (m === ABSTAIN || m === undefined) continue;
    if (typeof m !== 'string') {
      throw new TypeError('mapping must be a string or null');
    }
    if (!optionSet.has(m)) {
      throw new RangeError(`mapping not in option set: ${m}`);
    }
    counts.set(m, counts.get(m) + 1);
    nValid += 1;
  }
  if (nValid === 0) {
    return { sagr: 0, counts: Object.fromEntries(counts), nValid: 0, majority: null };
  }
  let maxCount = 0;
  let majority = null;
  for (const o of options) {
    const c = counts.get(o);
    if (c > maxCount) {
      maxCount = c;
      majority = o;
    }
  }
  return {
    sagr: maxCount / nValid,
    counts: Object.fromEntries(counts),
    nValid,
    majority,
  };
}

/** 前沿奖励 r_front = -|s_agr - gamma|；s_agr 恰等于 gamma 时返回规范 0（不是 -0）。 */
export function frontierReward(sagr, gamma) {
  assertFiniteNumber(sagr, 'sagr');
  assertFiniteNumber(gamma, 'gamma');
  if (sagr < 0 || sagr > 1) throw new RangeError('sagr must be in [0,1]');
  if (gamma <= 0 || gamma >= 1) throw new RangeError('gamma must be in (0,1)');
  const delta = sagr - gamma;
  if (delta === 0) return 0;
  return -Math.abs(delta);
}

/**
 * 多样性奖励：与已保留样本的最大 Jaccard 相似度取反。
 * 返回 1 - maxSim；无历史样本时为 1。
 */
export function diversityReward(candidateTokens, retainedTokenSets) {
  if (!Array.isArray(candidateTokens)) throw new TypeError('candidateTokens must be an array');
  if (!Array.isArray(retainedTokenSets)) throw new TypeError('retainedTokenSets must be an array');
  const cand = new Set(candidateTokens.map(String));
  if (cand.size === 0) return 1;
  let maxSim = 0;
  for (const set of retainedTokenSets) {
    if (!Array.isArray(set)) throw new TypeError('each retained set must be an array');
    const other = new Set(set.map(String));
    if (other.size === 0) continue;
    let inter = 0;
    for (const t of cand) if (other.has(t)) inter += 1;
    const union = cand.size + other.size - inter;
    const sim = union === 0 ? 0 : inter / union;
    if (sim > maxSim) maxSim = sim;
  }
  return 1 - maxSim;
}

/** 证据支撑奖励：轨迹中被证据支持的断言比例。 */
export function groundingReward(supportedClaims, totalClaims) {
  if (!Number.isInteger(supportedClaims) || supportedClaims < 0) {
    throw new TypeError('supportedClaims must be a non-negative integer');
  }
  if (!Number.isInteger(totalClaims) || totalClaims < 0) {
    throw new TypeError('totalClaims must be a non-negative integer');
  }
  if (supportedClaims > totalClaims) {
    throw new RangeError('supportedClaims cannot exceed totalClaims');
  }
  if (totalClaims === 0) return 0;
  return supportedClaims / totalClaims;
}

/** Examiner 奖励 = λ_front·r_front + λ_div·r_div + λ_ground·r_ground。 */
export function examinerReward({ sagr, gamma, diversity, grounding, lambdaFront = 1, lambdaDiv = 1, lambdaGround = 0.05 }) {
  assertFiniteNumber(lambdaFront, 'lambdaFront');
  assertFiniteNumber(lambdaDiv, 'lambdaDiv');
  assertFiniteNumber(lambdaGround, 'lambdaGround');
  const rFront = frontierReward(sagr, gamma);
  assertFiniteNumber(diversity, 'diversity');
  assertFiniteNumber(grounding, 'grounding');
  if (diversity < 0 || diversity > 1) throw new RangeError('diversity must be in [0,1]');
  if (grounding < 0 || grounding > 1) throw new RangeError('grounding must be in [0,1]');
  return lambdaFront * rFront + lambdaDiv * diversity + lambdaGround * grounding;
}

/**
 * Reasoner 多数一致性奖励：对每条轨迹，映射等于多数选项则 1，否则 0。
 * 无有效映射时全部为 0。
 */
export function majorityConsistencyRewards(mappings, options) {
  const { majority, nValid } = optionAgreement(mappings, options);
  if (nValid === 0 || majority === null) {
    return mappings.map(() => 0);
  }
  return mappings.map((m) => (m === majority ? 1 : 0));
}

/** Reasoner 联合奖励 r_maj + β·r_ground。 */
export function reasonerJointReward({ mappings, options, grounding, beta = 1 }) {
  assertFiniteNumber(beta, 'beta');
  assertFiniteNumber(grounding, 'grounding');
  if (grounding < 0 || grounding > 1) throw new RangeError('grounding must be in [0,1]');
  const rmaj = majorityConsistencyRewards(mappings, options);
  return rmaj.map((r) => r + beta * grounding);
}

/**
 * 开放式评测两阶段协议：给定自由回答经映射器得到的选项与金标，计算准确率。
 * 返回 { correct, total, accuracy }。
 */
export function openEndedAccuracy(mappedOptions, goldOptions) {
  if (!Array.isArray(mappedOptions)) throw new TypeError('mappedOptions must be an array');
  if (!Array.isArray(goldOptions)) throw new TypeError('goldOptions must be an array');
  if (mappedOptions.length !== goldOptions.length) {
    throw new RangeError('mappedOptions and goldOptions must have equal length');
  }
  if (mappedOptions.length === 0) return { correct: 0, total: 0, accuracy: 0 };
  let correct = 0;
  for (let i = 0; i < mappedOptions.length; i += 1) {
    if (mappedOptions[i] !== null && mappedOptions[i] === goldOptions[i]) correct += 1;
  }
  return { correct, total: mappedOptions.length, accuracy: correct / mappedOptions.length };
}

/**
 * 多映射器稳健性对照：对同一批缓存回答，用不同映射器结果分别计分，
 * 返回每个映射器的准确率与相对基线的增益。
 */
export function mapperRobustness(mapperResults, goldOptions) {
  if (!isPlainObject(mapperResults)) throw new TypeError('mapperResults must be an object');
  const names = Object.keys(mapperResults);
  if (names.length === 0) throw new TypeError('mapperResults must not be empty');
  const out = {};
  for (const n of names) {
    out[n] = openEndedAccuracy(mapperResults[n], goldOptions);
  }
  return out;
}

/**
 * 前沿带筛选：保留 n_valid>0 且 s_min <= s_agr <= s_max 的样本。
 */
export function frontierBandFilter(samples, { sMin = 0.3, sMax = 0.8 } = {}) {
  assertFiniteNumber(sMin, 'sMin');
  assertFiniteNumber(sMax, 'sMax');
  if (sMin < 0 || sMax > 1 || sMin > sMax) throw new RangeError('invalid frontier band');
  if (!Array.isArray(samples)) throw new TypeError('samples must be an array');
  const retained = [];
  for (const s of samples) {
    if (!isPlainObject(s)) throw new TypeError('each sample must be an object');
    const { sagr, nValid } = optionAgreement(s.mappings, s.options);
    if (nValid > 0 && sagr >= sMin && sagr <= sMax) {
      retained.push({ ...s, sagr, nValid });
    }
  }
  return retained;
}

const SERVICE_KEY = 'medzeroEvalFeedback';
/**
 * 本插件声明的 SDK 插件记录类型，审计载荷位于 event.data。
 * 必须由 appendPluginRecord 写入：SDK 会标记 ignorable，重放校验才能接受。
 */
export const AUDIT_RECORD_TYPE = 'plugin:medzero-eval-feedback/audit';

export function apply(ctx, config = {}) {
  const gamma = config.gamma ?? 0.5;
  const lambdaFront = config.lambdaFront ?? 1;
  const lambdaDiv = config.lambdaDiv ?? 1;
  const lambdaGround = config.lambdaGround ?? 0.05;
  const beta = config.beta ?? 1;
  const sMin = config.sMin ?? 0.3;
  const sMax = config.sMax ?? 0.8;

  const ledgers = new Map();

  function ledgerFor(sessionId) {
    let l = ledgers.get(sessionId);
    if (!l) {
      l = { samples: [], evaluations: [], mapperComparisons: [] };
      ledgers.set(sessionId, l);
    }
    return l;
  }

  function recordSample(sessionId, payload) {
    if (!isPlainObject(payload)) throw new TypeError('sample payload must be an object');
    const { options, mappings, grounding = 0, retainedTokenSets = [], candidateTokens = [] } = payload;
    const agreement = optionAgreement(mappings, options);
    const rFront = frontierReward(agreement.sagr, gamma);
    const rDiv = diversityReward(candidateTokens, retainedTokenSets);
    const rGround = groundingReward(
      Math.round(grounding * 100),
      100,
    );
    const exam = examinerReward({
      sagr: agreement.sagr,
      gamma,
      diversity: rDiv,
      grounding: rGround,
      lambdaFront,
      lambdaDiv,
      lambdaGround,
    });
    const reasoner = reasonerJointReward({
      mappings,
      options,
      grounding: rGround,
      beta,
    });
    const entry = {
      id: randomUUID(),
      sessionId,
      sagr: agreement.sagr,
      nValid: agreement.nValid,
      majority: agreement.majority,
      rFront,
      rDiv,
      rGround,
      examinerReward: exam,
      reasonerRewards: reasoner,
      inFrontierBand: agreement.nValid > 0 && agreement.sagr >= sMin && agreement.sagr <= sMax,
    };
    ledgerFor(sessionId).samples.push(entry);
    return entry;
  }

  function recordEvaluation(sessionId, payload) {
    if (!isPlainObject(payload)) throw new TypeError('evaluation payload must be an object');
    const { mappedOptions, goldOptions } = payload;
    const result = openEndedAccuracy(mappedOptions, goldOptions);
    const entry = { id: randomUUID(), sessionId, ...result };
    ledgerFor(sessionId).evaluations.push(entry);
    return entry;
  }

  function recordMapperComparison(sessionId, payload) {
    if (!isPlainObject(payload)) throw new TypeError('comparison payload must be an object');
    const { mapperResults, goldOptions } = payload;
    const result = mapperRobustness(mapperResults, goldOptions);
    const entry = { id: randomUUID(), sessionId, result };
    ledgerFor(sessionId).mapperComparisons.push(entry);
    return entry;
  }

  const service = {
    optionAgreement,
    frontierReward,
    diversityReward,
    groundingReward,
    examinerReward,
    majorityConsistencyRewards,
    reasonerJointReward,
    openEndedAccuracy,
    mapperRobustness,
    frontierBandFilter,
    recordSample,
    recordEvaluation,
    recordMapperComparison,
    getLedger(sessionId) {
      const l = ledgers.get(sessionId);
      if (!l) return { samples: [], evaluations: [], mapperComparisons: [] };
      return {
        samples: l.samples.slice(),
        evaluations: l.evaluations.slice(),
        mapperComparisons: l.mapperComparisons.slice(),
      };
    },
    summary(sessionId) {
      const l = ledgers.get(sessionId);
      if (!l || l.samples.length === 0) {
        return { sampleCount: 0, meanSagr: 0, meanExaminerReward: 0, inBandCount: 0 };
      }
      let sumS = 0;
      let sumE = 0;
      let inBand = 0;
      for (const s of l.samples) {
        sumS += s.sagr;
        sumE += s.examinerReward;
        if (s.inFrontierBand) inBand += 1;
      }
      return {
        sampleCount: l.samples.length,
        meanSagr: sumS / l.samples.length,
        meanExaminerReward: sumE / l.samples.length,
        inBandCount: inBand,
      };
    },
  };

  ctx.provide(SERVICE_KEY, service);

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    // 真实 DSH SessionEvent 契约为 { type, seq, time, data, ignorable? }。
    // 审计记录由 appendPluginRecord 写入，类型为 AUDIT_RECORD_TYPE，载荷在 data。
    if (event.type !== AUDIT_RECORD_TYPE) return;
    const sessionId = session.id ?? session.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const payload = event.data;
    if (!isPlainObject(payload)) return;
    try {
      if (payload.type === 'sample') {
        recordSample(sessionId, payload);
      } else if (payload.type === 'evaluation') {
        recordEvaluation(sessionId, payload);
      } else if (payload.type === 'mapperComparison') {
        recordMapperComparison(sessionId, payload);
      }
    } catch {
      // 非法事件载荷不污染账本；服务层显式调用时仍抛出。
    }
  });

  return service;
}