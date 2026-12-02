// LOCKED: false
//
// ClinicalAgents 评价反馈机制（evaluationFeedback，纯扩展服务）。
//
// 论文依据
//  - Eq.(3)(4)：过程奖励 R = α·max(0, ΔE^m) + β·max(0, Δc) − γ·I[ΔE^m ≤ 0 ∧ Δc ≤ 0]。
//  - 附录 C：诊断结果 1–5 分整数评分（同义词归一、核心匹配、粒度扣分）。
//  - Table 4：评审可靠性（Cohen's κ、±1 容差准确率）。
//  - Table 5：回溯触发率 / 恢复率 / 假设排除率。
//
// 本插件不替换 AgentFactory / agent-loop：它挂载在真实会话事件上，向真实 Profile
// 提供一个只读汇总的评价服务，并给真实 Agent 暴露带插件前缀的评价器工具
// `clinicalagents_eval_step`，让论文式过程奖励在真实回合内被执行并回流到下一步请求。
const NAME = 'clinicalagents-eval-feedback';
const PREFIX = 'clinicalagentsEvalFeedback';
const STEP_TOOL = 'clinicalagents_eval_step';

export const name = NAME;
// 工具注册依赖原生 tools 服务；声明注入由宿主保证装配顺序。
export const inject = ['tools'];

// ---------- 纯逻辑：过程奖励 ----------

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * 校验一步过程观测：缺失关键证据数为非负整数/实数，最高假设置信度位于 [0,1]。
 * 返回值是去噪后的快照副本，保证非法输入在写入任何状态之前被拒绝。
 */
export function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new Error('snapshot must be an object');
  }
  const missingEvidenceCount = snapshot.missingEvidenceCount;
  const topConfidence = snapshot.topConfidence;
  if (!isFiniteNumber(missingEvidenceCount) || missingEvidenceCount < 0) {
    throw new Error('missingEvidenceCount must be a non-negative finite number');
  }
  if (!isFiniteNumber(topConfidence) || topConfidence < 0 || topConfidence > 1) {
    throw new Error('topConfidence must be within [0,1]');
  }
  return { missingEvidenceCount, topConfidence };
}

function resolveWeights(weights = {}) {
  const alpha = weights && weights.alpha !== undefined ? weights.alpha : 1;
  const beta = weights && weights.beta !== undefined ? weights.beta : 1;
  const gamma = weights && weights.gamma !== undefined ? weights.gamma : 1;
  if (!isFiniteNumber(alpha) || alpha <= 0) throw new Error('alpha must be a positive finite number');
  if (!isFiniteNumber(beta) || beta <= 0) throw new Error('beta must be a positive finite number');
  if (!isFiniteNumber(gamma) || gamma < 0) throw new Error('gamma must be a non-negative finite number');
  return { alpha, beta, gamma };
}

export function computeStepReward(prev, next, weights = {}) {
  const { alpha, beta, gamma } = resolveWeights(weights);
  const before = validateSnapshot(prev);
  const after = validateSnapshot(next);
  const deltaE = before.missingEvidenceCount - after.missingEvidenceCount;
  const deltaC = after.topConfidence - before.topConfidence;
  const gainE = Math.max(0, deltaE);
  const gainC = Math.max(0, deltaC);
  const uninformative = deltaE <= 0 && deltaC <= 0 ? 1 : 0;
  const reward = alpha * gainE + beta * gainC - gamma * uninformative;
  return { reward, deltaE, deltaC, gainE, gainC, uninformative };
}

export function discountedReturn(rewards, gammaD = 0.9) {
  if (!Array.isArray(rewards)) throw new Error('rewards must be an array');
  if (!isFiniteNumber(gammaD) || gammaD <= 0 || gammaD > 1) throw new Error('gammaD must be in (0,1]');
  let total = 0;
  for (let i = 0; i < rewards.length; i += 1) {
    const r = rewards[i];
    if (!isFiniteNumber(r)) throw new Error('reward entries must be finite numbers');
    total += Math.pow(gammaD, i) * r;
  }
  return total;
}

export function averageRolloutReturn(rollouts, gammaD = 0.9) {
  if (!Array.isArray(rollouts) || rollouts.length === 0) throw new Error('rollouts must be a non-empty array');
  let sum = 0;
  for (const r of rollouts) sum += discountedReturn(r, gammaD);
  return sum / rollouts.length;
}

// ---------- 纯逻辑：结果评分 ----------

function normalizeTerm(s) {
  return String(s).trim().toLowerCase().replace(/\s+/g, ' ');
}

const SYNONYMS = new Map([
  ['uri', 'upper respiratory infection'],
  ['ca', 'cancer'],
  ['hbp', 'hypertension'],
  ['mi', 'myocardial infarction'],
  ['heart attack', 'myocardial infarction'],
]);

export function canonicalize(term) {
  const n = normalizeTerm(term);
  return SYNONYMS.get(n) ?? n;
}

// 依据论文附录 C 的评分细则：同义词归一、核心匹配、粒度扣分。
// 输入为已归一化的字符串集合（groundTruth 与 prediction 各为字符串数组）。
export function scoreDiagnosis(groundTruth, prediction) {
  if (!Array.isArray(groundTruth) || groundTruth.length === 0) throw new Error('groundTruth must be a non-empty array');
  if (!Array.isArray(prediction) || prediction.length === 0) throw new Error('prediction must be a non-empty array');
  const gt = new Set(groundTruth.map(canonicalize));
  const pred = new Set(prediction.map(canonicalize));
  let matched = 0;
  let granularityPenalty = 0;
  for (const p of pred) {
    if (gt.has(p)) { matched += 1; continue; }
    // 粒度：预测更具体（包含 GT 词）视为正确；预测更泛（被 GT 包含）扣 1 分
    let specific = false;
    let general = false;
    for (const g of gt) {
      if (p.includes(g) && p !== g) specific = true;
      if (g.includes(p) && p !== g) general = true;
    }
    if (specific) matched += 1;
    else if (general) { matched += 1; granularityPenalty += 1; }
  }
  if (matched === 0) return 1;
  const coverage = matched / gt.size;
  let base;
  if (coverage >= 1) base = 5;
  else if (coverage >= 0.75) base = 4;
  else if (coverage >= 0.5) base = 3;
  else if (coverage >= 0.25) base = 2;
  else base = 1;
  const score = Math.max(1, Math.min(5, base - granularityPenalty));
  return score;
}

// ---------- 纯逻辑：评审可靠性 ----------

export function cohenKappa(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) throw new Error('cohenKappa requires two arrays');
  if (a.length !== b.length || a.length === 0) throw new Error('cohenKappa requires equal non-zero length');
  const n = a.length;
  const labels = new Set([...a, ...b]);
  let agree = 0;
  const countA = new Map();
  const countB = new Map();
  for (let i = 0; i < n; i += 1) {
    if (a[i] === b[i]) agree += 1;
    countA.set(a[i], (countA.get(a[i]) ?? 0) + 1);
    countB.set(b[i], (countB.get(b[i]) ?? 0) + 1);
  }
  const po = agree / n;
  let pe = 0;
  for (const l of labels) {
    pe += ((countA.get(l) ?? 0) / n) * ((countB.get(l) ?? 0) / n);
  }
  if (pe === 1) return 1;
  return (po - pe) / (1 - pe);
}

export function toleranceAccuracy(a, b, tolerance = 1) {
  if (!Array.isArray(a) || !Array.isArray(b)) throw new Error('toleranceAccuracy requires two arrays');
  if (a.length !== b.length || a.length === 0) throw new Error('toleranceAccuracy requires equal non-zero length');
  if (!isFiniteNumber(tolerance) || tolerance < 0) throw new Error('tolerance must be a non-negative number');
  let ok = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (Math.abs(a[i] - b[i]) <= tolerance) ok += 1;
  }
  return ok / a.length;
}

// ---------- 纯逻辑：回溯机制统计 ----------

function validateBacktrackRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('record must be an object');
  if (typeof record.initiallyCorrect !== 'boolean') throw new Error('record.initiallyCorrect must be a boolean');
  for (const key of ['backtrackTriggered', 'recovered', 'excludedHypothesis']) {
    if (record[key] !== undefined && typeof record[key] !== 'boolean') throw new Error(`record.${key} must be a boolean`);
  }
  return {
    initiallyCorrect: record.initiallyCorrect,
    backtrackTriggered: record.backtrackTriggered === true,
    recovered: record.recovered === true,
    excludedHypothesis: record.excludedHypothesis === true,
  };
}

export function backtrackingStats(records) {
  if (!Array.isArray(records)) throw new Error('records must be an array');
  let wrong = 0;
  let triggered = 0;
  let recovered = 0;
  let excluded = 0;
  for (const raw of records) {
    const r = validateBacktrackRecord(raw);
    if (r.initiallyCorrect === false) {
      wrong += 1;
      if (r.backtrackTriggered) triggered += 1;
      if (r.recovered) recovered += 1;
    }
    if (r.excludedHypothesis) excluded += 1;
  }
  return {
    triggerRate: wrong === 0 ? null : triggered / wrong,
    recoveryRate: wrong === 0 ? null : recovered / wrong,
    exclusionRate: records.length === 0 ? null : excluded / records.length,
  };
}

// ---------- 插件装配 ----------

/** 评价器工具：真实 Agent 回合内按论文 Eq.(4) 产生过程奖励，并把结果回流给模型。 */
export function createStepTool(observe, summary) {
  return {
    name: STEP_TOOL,
    description:
      '记录并评价当前诊断推进的一步：报告当前仍缺失的关键证据数（missingEvidenceCount）与最高候选诊断的置信度（topConfidence）。'
      + '工具返回论文 Eq.(4) 的过程奖励 reward = α·max(0,ΔE)+β·max(0,Δc)−γ·无信息惩罚，以及累计奖励、折扣回报与已记录的步数。'
      + '首次调用只建立基线（baseline=true，reward=0）；之后每次调用都会产生一步奖励。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        missingEvidenceCount: {
          type: 'number',
          minimum: 0,
          description: '当前仍缺失的关键证据数量（非负有限数）',
        },
        topConfidence: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description: '当前最高候选诊断的置信度（0–1）',
        },
      },
      required: ['missingEvidenceCount', 'topConfidence'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const head = '[' + STEP_TOOL + '] reward=' + value.reward
          + ' ΔE=' + value.deltaE + ' Δc=' + value.deltaC
          + ' steps=' + value.steps + ' totalReward=' + value.totalReward
          + (value.baseline ? '（基线帧，下一步起给出过程奖励）' : '');
        return [{ type: 'text', text: head + '\n' + JSON.stringify(value) }];
      },
    },
    async execute(args, exec) {
      const key = 'agent:' + (exec?.agent?.id ?? exec?.session?.id ?? 'anonymous');
      const observed = observe(key, {
        missingEvidenceCount: args?.missingEvidenceCount,
        topConfidence: args?.topConfidence,
      });
      const totals = summary();
      const step = observed.step;
      return {
        tool: STEP_TOOL,
        baseline: observed.baseline,
        reward: step ? step.reward : 0,
        deltaE: step ? step.deltaE : 0,
        deltaC: step ? step.deltaC : 0,
        gainE: step ? step.gainE : 0,
        gainC: step ? step.gainC : 0,
        uninformative: step ? step.uninformative : 0,
        missingEvidenceCount: observed.snapshot.missingEvidenceCount,
        topConfidence: observed.snapshot.topConfidence,
        steps: totals.steps,
        totalReward: totals.totalReward,
        discountedReturn: totals.discountedReturn,
        meanScore: totals.meanScore,
        note: step
          ? '已按论文 Eq.(4) 记录一步过程奖励。'
          : '首次观测只建立基线；下一次调用将给出过程奖励。',
      };
    },
  };
}

export function apply(ctx, config = {}) {
  const weights = resolveWeights(config);
  const gammaD = config && config.gammaD !== undefined ? config.gammaD : 0.9;
  if (!isFiniteNumber(gammaD) || gammaD <= 0 || gammaD > 1) throw new Error('gammaD must be in (0,1]');
  const maxSteps = config && Number.isInteger(config.maxSteps) && config.maxSteps > 0 ? config.maxSteps : 64;

  const state = {
    steps: [],
    rewards: [],
    scores: [],
    backtrackRecords: [],
    events: 0,
    eventTypes: Object.create(null),
    // 每条观测链各自维护基线：服务 API（'service'）、每个 Agent 的工具调用、每个会话的事件流。
    chains: new Map(),
  };

  function pushStep(result, key) {
    state.rewards.push(result.reward);
    state.steps.push({ ...result, key, at: state.steps.length });
    while (state.steps.length > maxSteps) {
      state.steps.shift();
      state.rewards.shift();
    }
    return result;
  }

  /** 单条链上的一步观测：首帧只建立基线，之后按论文 Eq.(4) 计算奖励。 */
  function observeStep(key, snapshot) {
    const next = validateSnapshot(snapshot);
    const prev = state.chains.get(key) ?? null;
    state.chains.set(key, next);
    if (!prev) return { baseline: true, snapshot: next, step: null };
    return { baseline: false, snapshot: next, prev, step: pushStep(computeStepReward(prev, next, weights), key) };
  }

  function recordSnapshot(snapshot) {
    const observed = observeStep('service', snapshot);
    return observed.step ? observed.step.reward : null;
  }

  function recordScore(groundTruth, prediction) {
    const score = scoreDiagnosis(groundTruth, prediction);
    state.scores.push(score);
    return score;
  }

  function recordBacktrack(record) {
    state.backtrackRecords.push(validateBacktrackRecord(record));
    return summary().backtracking;
  }

  function summary() {
    const totalReward = state.rewards.reduce((a, b) => a + b, 0);
    return {
      name: NAME,
      tool: STEP_TOOL,
      weights: { ...weights, gammaD },
      events: state.events,
      eventTypes: { ...state.eventTypes },
      steps: state.steps.length,
      totalReward,
      discountedReturn: state.rewards.length ? discountedReturn(state.rewards, gammaD) : 0,
      meanScore: state.scores.length ? state.scores.reduce((a, b) => a + b, 0) / state.scores.length : null,
      scoreCount: state.scores.length,
      backtracking: backtrackingStats(state.backtrackRecords),
    };
  }

  const service = {
    name: NAME,
    tool: STEP_TOOL,
    recordSnapshot,
    recordScore,
    recordBacktrack,
    summary,
    computeStepReward: (prev, next) => computeStepReward(prev, next, weights),
    scoreDiagnosis,
    cohenKappa,
    toleranceAccuracy,
    backtrackingStats,
  };

  if (typeof ctx.provide === 'function') ctx.provide(`${PREFIX}Service`, service);

  // 真实 Agent 回合内可调用的评价器工具（全局注册；带插件前缀避免与宿主工具重名）。
  let disposeTool;
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposeTool = ctx.tools.register(createStepTool(observeStep, summary));
  }

  // 真实会话事件观察：计数 + 若 step/end 携带过程信号（宿主扩展写入时）则按会话链记录一步。
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      state.events += 1;
      const type = event && typeof event === 'object' ? event.type : undefined;
      if (typeof type === 'string') state.eventTypes[type] = (state.eventTypes[type] ?? 0) + 1;
      if (type !== 'step/end') return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (!isFiniteNumber(data.missingEvidenceCount) || !isFiniteNumber(data.topConfidence)) return;
      try {
        observeStep('session:' + (session && session.id ? session.id : 'unknown'), {
          missingEvidenceCount: data.missingEvidenceCount,
          topConfidence: data.topConfidence,
        });
      } catch {
        // 非法过程信号忽略，不中断真实会话。
      }
    });
  }

  // 工具注册本身已由 tools 服务持有 disposer；此处仅保留引用，便于诊断。
  void disposeTool;

  return service;
}