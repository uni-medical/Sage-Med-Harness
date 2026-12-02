// LOCKED: false
// LOCKED: false
// HSD (Heuristic Skill Distillation) reward-gate evaluation-feedback service.
// Deterministic only: no model calls, no environment reads, no network access.
import { randomUUID } from 'node:crypto';

export const name = 'hsd-reward-gate';
export const inject = [];

const DEFAULTS = {
  miningRatio: 0.6,
  maxCandidates: 5,
  delta: 0.05,
  maxPerQuestionDrop: 2,
  minScore: 1,
  maxScore: 5,
  dimensions: ['correctness', 'detail', 'context', 'temporal'],
};

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertScoreRange(scores, min, max) {
  if (!scores || typeof scores !== 'object') {
    throw new TypeError('scores must be an object of dimension -> number');
  }
  for (const [k, v] of Object.entries(scores)) {
    if (!isFiniteNumber(v)) {
      throw new TypeError(`score for dimension ${k} must be a finite number`);
    }
    if (v < min || v > max) {
      throw new RangeError(`score for dimension ${k} out of range [${min}, ${max}]: ${v}`);
    }
  }
}

// 四维均值奖励 R(a) ∈ [minScore, maxScore]
export function meanReward(scores, dimensions = DEFAULTS.dimensions) {
  if (!Array.isArray(dimensions) || dimensions.length === 0) {
    throw new TypeError('dimensions must be a non-empty array');
  }
  assertScoreRange(scores, DEFAULTS.minScore, DEFAULTS.maxScore);
  let sum = 0;
  for (const d of dimensions) {
    if (!isFiniteNumber(scores[d])) {
      throw new TypeError(`missing score for dimension ${d}`);
    }
    sum += scores[d];
  }
  return sum / dimensions.length;
}

// 确定性划分：按样本 id 排序后按比例切分，保证可复现
export function splitDataset(samples, miningRatio = DEFAULTS.miningRatio) {
  if (!Array.isArray(samples)) {
    throw new TypeError('samples must be an array');
  }
  if (!isFiniteNumber(miningRatio) || miningRatio <= 0 || miningRatio >= 1) {
    throw new RangeError('miningRatio must be in (0,1)');
  }
  const ids = new Set();
  for (const s of samples) {
    if (!s || typeof s.id !== 'string' || s.id.length === 0) {
      throw new TypeError('each sample must have a non-empty string id');
    }
    if (ids.has(s.id)) {
      throw new Error(`duplicate sample id: ${s.id}`);
    }
    ids.add(s.id);
  }
  const sorted = [...samples].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const cut = Math.round(sorted.length * miningRatio);
  const mining = sorted.slice(0, cut);
  const validation = sorted.slice(cut);
  return { mining, validation };
}

// 差距分类：A 操作性 / B 不可达 / C 已正确
export function classifyGap({ blindCorrect, goldVisible, fixableByLooking }) {
  if (typeof blindCorrect !== 'boolean' || typeof goldVisible !== 'boolean' || typeof fixableByLooking !== 'boolean') {
    throw new TypeError('classifyGap requires boolean blindCorrect, goldVisible, fixableByLooking');
  }
  if (blindCorrect) return 'C';
  if (!goldVisible) return 'B';
  if (fixableByLooking) return 'A';
  return 'B';
}

// 候选技能规范化键：用于去重（同规则更新而非新增）
export function skillKey(skill) {
  if (!skill || typeof skill !== 'object') {
    throw new TypeError('skill must be an object');
  }
  const trigger = typeof skill.trigger === 'string' ? skill.trigger.trim().toLowerCase() : '';
  const tool = typeof skill.tool === 'string' ? skill.tool.trim().toLowerCase() : '';
  if (!trigger || !tool) {
    throw new TypeError('skill requires non-empty trigger and tool');
  }
  return `${trigger}::${tool}`;
}

// 门控判定：Rs > R0 + delta 且无单题下降 >= maxPerQuestionDrop
export function gateDecision({ baselineReward, candidateReward, perQuestionDeltas, delta = DEFAULTS.delta, maxPerQuestionDrop = DEFAULTS.maxPerQuestionDrop }) {
  if (!isFiniteNumber(baselineReward) || !isFiniteNumber(candidateReward)) {
    throw new TypeError('baselineReward and candidateReward must be finite numbers');
  }
  if (!Array.isArray(perQuestionDeltas) || perQuestionDeltas.length === 0) {
    throw new TypeError('perQuestionDeltas must be a non-empty array');
  }
  for (const d of perQuestionDeltas) {
    if (!isFiniteNumber(d)) {
      throw new TypeError('perQuestionDeltas entries must be finite numbers');
    }
  }
  if (!isFiniteNumber(delta) || delta < 0) {
    throw new RangeError('delta must be a non-negative finite number');
  }
  if (!isFiniteNumber(maxPerQuestionDrop) || maxPerQuestionDrop < 0) {
    throw new RangeError('maxPerQuestionDrop must be a non-negative finite number');
  }
  const meanGate = candidateReward > baselineReward + delta;
  const worstDrop = Math.min(...perQuestionDeltas);
  const perQuestionGate = worstDrop > -maxPerQuestionDrop;
  const keep = meanGate && perQuestionGate;
  const reasons = [];
  if (!meanGate) reasons.push('mean-reward-gate-failed');
  if (!perQuestionGate) reasons.push('per-question-drop-gate-failed');
  return { keep, meanGate, perQuestionGate, worstDrop, reasons };
}

// 候选技能库：去重更新 + 上限
export function upsertCandidate(library, skill, maxCandidates = DEFAULTS.maxCandidates) {
  if (!Array.isArray(library)) {
    throw new TypeError('library must be an array');
  }
  if (!isFiniteNumber(maxCandidates) || maxCandidates < 1) {
    throw new RangeError('maxCandidates must be >= 1');
  }
  const key = skillKey(skill);
  const idx = library.findIndex((s) => skillKey(s) === key);
  if (idx >= 0) {
    const next = library.slice();
    next[idx] = { ...library[idx], ...skill, key, updatedAt: Date.now() };
    return { library: next, action: 'updated' };
  }
  if (library.length >= maxCandidates) {
    return { library: library.slice(), action: 'rejected-capacity' };
  }
  const next = library.slice();
  next.push({ ...skill, key, id: skill.id || randomUUID(), createdAt: Date.now() });
  return { library: next, action: 'added' };
}

function normalizeConfig(config) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  if (!isFiniteNumber(cfg.miningRatio) || cfg.miningRatio <= 0 || cfg.miningRatio >= 1) {
    throw new RangeError('config.miningRatio must be in (0,1)');
  }
  if (!Number.isInteger(cfg.maxCandidates) || cfg.maxCandidates < 1) {
    throw new RangeError('config.maxCandidates must be a positive integer');
  }
  if (!isFiniteNumber(cfg.delta) || cfg.delta < 0) {
    throw new RangeError('config.delta must be a non-negative finite number');
  }
  if (!isFiniteNumber(cfg.maxPerQuestionDrop) || cfg.maxPerQuestionDrop < 0) {
    throw new RangeError('config.maxPerQuestionDrop must be a non-negative finite number');
  }
  if (!Array.isArray(cfg.dimensions) || cfg.dimensions.length === 0) {
    throw new TypeError('config.dimensions must be a non-empty array');
  }
  return cfg;
}

// 纯服务构造：不依赖宿主 ctx，便于确定性单元测试；apply 负责装配与事件订阅。
export function createGateService(config, { subscribe } = {}) {
  const cfg = normalizeConfig(config);
  const state = {
    dataset: null,
    mining: [],
    validation: [],
    gaps: [],
    candidates: [],
    retained: [],
    baselineReward: null,
    decisions: [],
    events: 0,
  };

  const service = {
    configureDataset(samples) {
      const { mining, validation } = splitDataset(samples, cfg.miningRatio);
      state.dataset = samples.slice();
      state.mining = mining;
      state.validation = validation;
      return { miningCount: mining.length, validationCount: validation.length };
    },
    recordGap(sampleId, diagnosis) {
      if (typeof sampleId !== 'string' || sampleId.length === 0) {
        throw new TypeError('sampleId must be a non-empty string');
      }
      const type = classifyGap(diagnosis);
      state.gaps.push({ sampleId, type, diagnosis: { ...diagnosis } });
      return type;
    },
    proposeCandidate(skill) {
      const res = upsertCandidate(state.candidates, skill, cfg.maxCandidates);
      state.candidates = res.library;
      return res.action;
    },
    setBaselineReward(reward) {
      if (!isFiniteNumber(reward)) throw new TypeError('reward must be finite');
      state.baselineReward = reward;
      return reward;
    },
    evaluateCandidate(candidateId, candidateReward, perQuestionDeltas) {
      if (state.baselineReward === null) {
        throw new Error('baseline reward must be set before evaluating candidates');
      }
      const decision = gateDecision({
        baselineReward: state.baselineReward,
        candidateReward,
        perQuestionDeltas,
        delta: cfg.delta,
        maxPerQuestionDrop: cfg.maxPerQuestionDrop,
      });
      const record = {
        candidateId,
        candidateReward,
        baselineReward: state.baselineReward,
        // 逐题差值必须完整进入审计轨迹，宿主可据此复核每题影响。
        perQuestionDeltas: [...perQuestionDeltas],
        ...decision,
        at: Date.now(),
      };
      state.decisions.push(record);
      if (decision.keep) {
        const cand = state.candidates.find((c) => c.id === candidateId);
        if (cand) state.retained.push({ ...cand, reward: candidateReward });
      } else {
        state.candidates = state.candidates.filter((c) => c.id !== candidateId);
      }
      return record;
    },
    snapshot() {
      return {
        miningCount: state.mining.length,
        validationCount: state.validation.length,
        gapCounts: state.gaps.reduce((acc, g) => { acc[g.type] = (acc[g.type] || 0) + 1; return acc; }, {}),
        candidateCount: state.candidates.length,
        retainedCount: state.retained.length,
        baselineReward: state.baselineReward,
        decisions: state.decisions.map((d) => ({
          ...d,
          perQuestionDeltas: [...d.perQuestionDeltas],
          reasons: [...d.reasons],
        })),
        events: state.events,
      };
    },
  };

  if (typeof subscribe === 'function') {
    subscribe((session, event) => {
      state.events += 1;
      if (event && event.type === 'step/end') {
        // 仅计数，不改变门控状态；真实评分由宿主通过服务提交
      }
    });
  }

  return service;
}

export function apply(ctx, config) {
  const service = createGateService(config, {
    // 根作用域订阅：agent 会话嵌套在子 scope 中，事件必须冒泡到本插件才能被审计。
    subscribe: (handler) => {
      if (typeof ctx.on === 'function') ctx.on('session/event', handler, { global: true });
    },
  });
  ctx.provide('hsdGate', service);
  return service;
}