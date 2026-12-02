// LOCKED: false
// LOCKED: false
export const name = 'healthflow-eval-feedback';
export const inject = [];

const PREFIX = 'healthflowEvalFeedback';

const FAILURE_TYPES = ['none', 'runtime_error', 'missing_artifact', 'methodological_violation'];
const CONSTRAINT_KINDS = [
  'target_leakage',
  'patient_level_split',
  'cohort_definition',
  'target_mismatch',
  'missingness_handling',
  'aggregation_plausibility',
];
const MEMORY_TYPES = ['safeguard', 'workflow', 'dataset_anchor', 'code_snippet'];

function clamp01(x) {
  if (typeof x !== 'number' || Number.isNaN(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

function uniq(arr) {
  const out = [];
  const seen = new Set();
  for (const v of arr) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/**
 * 纯函数：从一次尝试的观测记录计算结构化裁决。
 * observation = {
 *   attempt: number (1-based),
 *   requiredArtifacts: string[],
 *   producedArtifacts: string[],
 *   runtimeErrors: string[],
 *   signals: { perfectTestMetrics?: boolean, testAuroc?: number, testAuprc?: number,
 *              validationLoss?: number, splitUnit?: 'patient'|'row'|'unknown',
 *              targetColumn?: string, analyzedTarget?: string,
 *              cohortRuleConsistent?: boolean, missingnessHandled?: boolean,
 *              aggregationPlausible?: boolean },
 *   score?: number
 * }
 */
export function evaluateAttempt(observation, config = {}) {
  const threshold = typeof config.threshold === 'number' ? clamp01(config.threshold) : 0.8;
  const maxAttempts = Number.isInteger(config.maxAttempts) && config.maxAttempts > 0 ? config.maxAttempts : 3;

  if (!observation || typeof observation !== 'object') {
    throw new TypeError('observation must be an object');
  }
  const attempt = Number.isInteger(observation.attempt) && observation.attempt > 0 ? observation.attempt : 1;
  const required = Array.isArray(observation.requiredArtifacts) ? observation.requiredArtifacts.filter((x) => typeof x === 'string') : [];
  const produced = Array.isArray(observation.producedArtifacts) ? observation.producedArtifacts.filter((x) => typeof x === 'string') : [];
  const runtimeErrors = Array.isArray(observation.runtimeErrors) ? observation.runtimeErrors.filter((x) => typeof x === 'string') : [];
  const signals = observation.signals && typeof observation.signals === 'object' ? observation.signals : {};

  const producedSet = new Set(produced);
  const missingArtifacts = required.filter((r) => !producedSet.has(r));

  const violated = [];
  const repairs = [];

  if (runtimeErrors.length > 0) {
    repairs.push('resolve runtime errors before re-running the pipeline');
  }

  if (missingArtifacts.length > 0) {
    repairs.push('generate the missing required artifacts: ' + missingArtifacts.join(', '));
  }

  // 方法学失效检测（确定性规则，来自原文风险标签）
  const perfect = signals.perfectTestMetrics === true;
  const auroc = typeof signals.testAuroc === 'number' ? signals.testAuroc : null;
  const auprc = typeof signals.testAuprc === 'number' ? signals.testAuprc : null;
  const vloss = typeof signals.validationLoss === 'number' ? signals.validationLoss : null;

  const suspiciousPerfect = perfect || (auroc !== null && auroc >= 0.999) || (auprc !== null && auprc >= 0.999);
  if (suspiciousPerfect) {
    violated.push('target_leakage');
    repairs.push('do not use test data for fitting; fit imputer/scaler/clustering on train only');
    repairs.push('preserve the provided train/validation/test partitions exactly');
  }
  if (vloss !== null && vloss <= 0.01 && suspiciousPerfect) {
    repairs.push('re-audit validation loss computation for leakage or label reuse');
  }

  if (signals.splitUnit === 'row') {
    violated.push('patient_level_split');
    repairs.push('split by patient identifier, not by row');
  }

  if (signals.cohortRuleConsistent === false) {
    violated.push('cohort_definition');
    repairs.push('rebuild cohort filter so it matches the stated inclusion/exclusion rule');
  }

  if (typeof signals.targetColumn === 'string' && typeof signals.analyzedTarget === 'string' && signals.targetColumn !== signals.analyzedTarget) {
    violated.push('target_mismatch');
    repairs.push('analyze the requested target column: ' + signals.targetColumn);
  }

  if (signals.missingnessHandled === false) {
    violated.push('missingness_handling');
    repairs.push('handle missingness explicitly and document the strategy');
  }

  if (signals.aggregationPlausible === false) {
    violated.push('aggregation_plausibility');
    repairs.push('re-check aggregation logic for clinically implausible values');
  }

  const violatedConstraints = uniq(violated);

  let failureType = 'none';
  if (runtimeErrors.length > 0) failureType = 'runtime_error';
  else if (missingArtifacts.length > 0) failureType = 'missing_artifact';
  else if (violatedConstraints.length > 0) failureType = 'methodological_violation';

  // 分数：显式 score 优先，否则由缺陷数确定性推导
  let score;
  if (typeof observation.score === 'number') {
    score = clamp01(observation.score);
  } else {
    let s = 1;
    if (runtimeErrors.length > 0) s -= 0.5;
    if (missingArtifacts.length > 0) s -= 0.3;
    s -= 0.25 * violatedConstraints.length;
    score = clamp01(s);
  }

  const success = failureType === 'none' && score >= threshold;
  const status = success ? 'success' : attempt >= maxAttempts ? 'failed' : 'needs_retry';
  const retryable = !success && attempt < maxAttempts;

  return {
    attempt,
    status,
    score,
    threshold,
    failureType,
    violatedConstraints,
    repairInstructions: uniq(repairs),
    missingArtifacts,
    retryable,
    terminal: !retryable,
  };
}

/**
 * 纯函数：outcome-aware 写回规则（原文 Eq.3）。
 * outcomeClass: 'success' | 'failed' | 'recovered'
 * supportedProcedural: 修正轨迹支持的过程记忆类型子集
 */
export function permissibleMemoryTypes(outcomeClass, supportedProcedural = []) {
  if (outcomeClass === 'success') return ['workflow', 'dataset_anchor', 'code_snippet'];
  if (outcomeClass === 'failed') return ['safeguard'];
  if (outcomeClass === 'recovered') {
    const proc = supportedProcedural.filter((t) => t === 'workflow' || t === 'code_snippet');
    return uniq(['safeguard', ...proc]);
  }
  throw new TypeError('unknown outcomeClass: ' + String(outcomeClass));
}

/**
 * 纯函数：由尝试序列推导 outcomeClass。
 * attempts: [{status:'success'|'needs_retry'|'failed', violatedConstraints:string[]}]
 */
export function classifyOutcome(attempts) {
  if (!Array.isArray(attempts) || attempts.length === 0) {
    throw new TypeError('attempts must be a non-empty array');
  }
  const last = attempts[attempts.length - 1];
  if (!last || typeof last.status !== 'string') {
    throw new TypeError('attempt entries must have a status');
  }
  if (last.status === 'success') {
    const hadRepair = attempts.length > 1;
    const exposedRisk = attempts.some((a) => Array.isArray(a.violatedConstraints) && a.violatedConstraints.length > 0);
    return hadRepair || exposedRisk ? 'recovered' : 'success';
  }
  return 'failed';
}

/**
 * 纯函数：把 verdict 转成注入下一轮计划的显式约束块。
 */
export function buildRepairConstraintBlock(verdict) {
  if (!verdict || typeof verdict !== 'object') throw new TypeError('verdict required');
  if (verdict.status === 'success') return '';
  const lines = [];
  lines.push('[repair-constraints] attempt=' + verdict.attempt + ' failure=' + verdict.failureType);
  if (verdict.violatedConstraints.length > 0) {
    lines.push('violated: ' + verdict.violatedConstraints.join(', '));
  }
  for (const r of verdict.repairInstructions) {
    lines.push('- ' + r);
  }
  return lines.join('\n');
}

function createService(config) {
  const threshold = typeof config.threshold === 'number' ? clamp01(config.threshold) : 0.8;
  const maxAttempts = Number.isInteger(config.maxAttempts) && config.maxAttempts > 0 ? config.maxAttempts : 3;
  const sessions = new Map();

  function stateFor(sessionId) {
    let st = sessions.get(sessionId);
    if (!st) {
      st = { sessionId, events: 0, toolCalls: 0, steps: 0, turns: 0, attempts: [], lastVerdict: null };
      sessions.set(sessionId, st);
    }
    return st;
  }

  const service = {
    name: PREFIX,
    threshold,
    maxAttempts,
    observe(sessionId, event) {
      const st = stateFor(sessionId);
      st.events += 1;
      const type = event && typeof event.type === 'string' ? event.type : '';
      if (type === 'step/start' || type === 'step/end') st.steps += 1;
      if (type === 'turn/start' || type === 'turn/end') st.turns += 1;
      // 一次工具调用由 tool/call 与配对 tool/result 两条事件表达；只按 tool/call 计一次，
      // 否则同一调用会被重复计数。
      if (type === 'tool/call') st.toolCalls += 1;
      return st;
    },
    stats(sessionId) {
      const st = sessions.get(sessionId);
      if (!st) return { sessionId, events: 0, toolCalls: 0, steps: 0, turns: 0, attempts: 0 };
      return { sessionId, events: st.events, toolCalls: st.toolCalls, steps: st.steps, turns: st.turns, attempts: st.attempts.length };
    },
    evaluate(sessionId, observation) {
      if (!observation || typeof observation !== 'object') {
        throw new TypeError('observation must be an object');
      }
      const st = stateFor(sessionId);
      const attempt = st.attempts.length + 1;
      const verdict = evaluateAttempt({ ...observation, attempt }, { threshold, maxAttempts });
      st.attempts.push(verdict);
      st.lastVerdict = verdict;
      return verdict;
    },
    lastVerdict(sessionId) {
      const st = sessions.get(sessionId);
      return st ? st.lastVerdict : null;
    },
    trajectoryReflection(sessionId, supportedProcedural = []) {
      const st = sessions.get(sessionId);
      if (!st || st.attempts.length === 0) {
        return { outcomeClass: null, permissibleMemoryTypes: [], attempts: 0 };
      }
      const outcomeClass = classifyOutcome(st.attempts);
      return {
        outcomeClass,
        permissibleMemoryTypes: permissibleMemoryTypes(outcomeClass, supportedProcedural),
        attempts: st.attempts.length,
        terminalVerdict: st.lastVerdict,
      };
    },
    reset(sessionId) {
      sessions.delete(sessionId);
    },
  };
  return service;
}

export function apply(ctx, config = {}) {
  const service = createService(config || {});
  ctx.provide(PREFIX, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const sessionId = session && session.id ? session.id : session && session.sessionId ? session.sessionId : 'unknown';
      service.observe(sessionId, event);
    });
  }

  return service;
}

export const __internal = { FAILURE_TYPES, CONSTRAINT_KINDS, MEMORY_TYPES, clamp01, uniq };