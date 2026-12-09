// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

const PREFIX = 'osEvalProtocol';
const SERVICE_NAME = `${PREFIX}:service`;
const SECTION_NAME = `${PREFIX}:summary`;

// ---------- 纯逻辑：尝试分母 / CONSORT 计数 ----------

export const ATTEMPT_STATUSES = Object.freeze([
  'completed',
  'user-error',
  'technical-failure',
  'no-dataset',
  'excluded-other',
]);

const FAILURE_STATUSES = new Set(['user-error', 'technical-failure']);

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

/**
 * 汇总尝试分母。attempts: [{id, status, reason?}]
 * 返回 {total, byStatus, completed, failed, excluded, completionRate}
 * completionRate = completed / total（total 为 0 时返回 null，不伪造 0）。
 */
export function summarizeAttempts(attempts) {
  if (!Array.isArray(attempts)) {
    throw new TypeError('attempts must be an array');
  }
  const byStatus = Object.create(null);
  for (const s of ATTEMPT_STATUSES) byStatus[s] = 0;
  const seen = new Set();
  for (const a of attempts) {
    if (a === null || typeof a !== 'object') {
      throw new TypeError('each attempt must be an object');
    }
    assertNonEmptyString(a.id, 'attempt.id');
    if (seen.has(a.id)) {
      throw new Error(`duplicate attempt id: ${a.id}`);
    }
    seen.add(a.id);
    if (!ATTEMPT_STATUSES.includes(a.status)) {
      throw new Error(`unknown attempt status: ${String(a.status)}`);
    }
    byStatus[a.status] += 1;
  }
  const total = attempts.length;
  const failed = [...FAILURE_STATUSES].reduce((n, s) => n + byStatus[s], 0);
  const completed = byStatus.completed;
  const excluded = total - completed - failed;
  return {
    total,
    byStatus: { ...byStatus },
    completed,
    failed,
    excluded,
    completionRate: total === 0 ? null : completed / total,
  };
}

// ---------- 纯逻辑：预注册计划冻结与偏离检测 ----------

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function digestPlan(plan) {
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new TypeError('plan must be a plain object');
  }
  return createHash('sha256').update(stableStringify(plan)).digest('hex');
}

/**
 * 冻结预注册计划，返回 {digest, plan}。冻结后不可变（深拷贝）。
 */
export function freezePlan(plan) {
  const digest = digestPlan(plan);
  const snapshot = JSON.parse(JSON.stringify(plan));
  return Object.freeze({ digest, plan: Object.freeze(snapshot) });
}

/**
 * 比较执行计划与冻结计划，返回 {matches, digest, frozenDigest, changedKeys}
 * changedKeys 为顶层键差异（新增/删除/值变化）。
 */
export function checkPlanDeviation(frozen, executed) {
  if (!frozen || typeof frozen.digest !== 'string') {
    throw new TypeError('frozen plan with digest is required');
  }
  if (executed === null || typeof executed !== 'object' || Array.isArray(executed)) {
    throw new TypeError('executed plan must be a plain object');
  }
  const digest = digestPlan(executed);
  const a = frozen.plan || {};
  const keys = new Set([...Object.keys(a), ...Object.keys(executed)]);
  const changedKeys = [];
  for (const k of [...keys].sort()) {
    if (stableStringify(a[k]) !== stableStringify(executed[k])) changedKeys.push(k);
  }
  return {
    matches: digest === frozen.digest,
    digest,
    frozenDigest: frozen.digest,
    changedKeys,
  };
}

// ---------- 纯逻辑：重复运行一致性 ----------

/**
 * runs: [{runId, findings: string[]}]
 * 返返每个 finding 的出现次数与一致性比例（出现次数 / 运行数）。
 * 空 runs 返回 {runCount:0, findings:[], meanAgreement:null}。
 */
export function summarizeReplication(runs) {
  if (!Array.isArray(runs)) throw new TypeError('runs must be an array');
  const counts = new Map();
  for (const r of runs) {
    if (r === null || typeof r !== 'object') throw new TypeError('each run must be an object');
    assertNonEmptyString(r.runId, 'run.runId');
    if (!Array.isArray(r.findings)) throw new TypeError('run.findings must be an array');
    const unique = new Set();
    for (const f of r.findings) {
      assertNonEmptyString(f, 'finding');
      unique.add(f);
    }
    for (const f of unique) counts.set(f, (counts.get(f) || 0) + 1);
  }
  const runCount = runs.length;
  const findings = [...counts.entries()]
    .map(([finding, count]) => ({ finding, count, agreement: runCount === 0 ? null : count / runCount }))
    .sort((x, y) => (y.count - x.count) || x.finding.localeCompare(y.finding));
  const meanAgreement = runCount === 0
    ? null
    : findings.reduce((s, f) => s + f.agreement, 0) / (findings.length || 1);
  return { runCount, findings, meanAgreement };
}

// ---------- 纯逻辑：隐藏评估集冻结评分 ----------

/**
 * 冻结评分器：scoreFn 只接受单个样本，返回数值。
 * 返回 {score(sample), frozen:true, callCount}
 * 冻结后不可替换 scoreFn；非法输出抛错。
 */
export function createFrozenScorer(scoreFn) {
  if (typeof scoreFn !== 'function') throw new TypeError('scoreFn must be a function');
  let callCount = 0;
  const frozen = Object.freeze({
    frozen: true,
    get callCount() { return callCount; },
    score(sample) {
      const out = scoreFn(sample);
      if (typeof out !== 'number' || !Number.isFinite(out)) {
        throw new TypeError('scoreFn must return a finite number');
      }
      callCount += 1;
      return out;
    },
  });
  return frozen;
}

/**
 * 在隐藏评估集上一次性评分。scorer 必须来自 createFrozenScorer。
 * 返回 {n, scores, mean}。空集返回 {n:0, scores:[], mean:null}。
 */
export function evaluateHiddenSet(scorer, samples) {
  if (!scorer || scorer.frozen !== true || typeof scorer.score !== 'function') {
    throw new TypeError('a frozen scorer is required');
  }
  if (!Array.isArray(samples)) throw new TypeError('samples must be an array');
  const scores = samples.map((s) => scorer.score(s));
  const mean = scores.length === 0 ? null : scores.reduce((a, b) => a + b, 0) / scores.length;
  return { n: scores.length, scores, mean };
}

// ---------- 纯逻辑：外部验证 ----------

/**
 * 对假设在外部数据上的支持判定。
 * observations: [{hypothesis, effect, pValue, alpha?, minAbsEffect?}]
 * 支持条件：pValue <= alpha 且 |effect| >= minAbsEffect。
 * 返回 {supported:[], rejected:[], undetermined:[]}
 */
export function adjudicateExternalValidation(observations) {
  if (!Array.isArray(observations)) throw new TypeError('observations must be an array');
  const supported = [];
  const rejected = [];
  const undetermined = [];
  for (const o of observations) {
    if (o === null || typeof o !== 'object') throw new TypeError('observation must be an object');
    assertNonEmptyString(o.hypothesis, 'observation.hypothesis');
    if (typeof o.effect !== 'number' || !Number.isFinite(o.effect)) {
      throw new TypeError('observation.effect must be a finite number');
    }
    if (typeof o.pValue !== 'number' || !Number.isFinite(o.pValue) || o.pValue < 0 || o.pValue > 1) {
      throw new TypeError('observation.pValue must be in [0,1]');
    }
    const alpha = o.alpha === undefined ? 0.05 : o.alpha;
    const minAbsEffect = o.minAbsEffect === undefined ? 0 : o.minAbsEffect;
    if (typeof alpha !== 'number' || alpha <= 0 || alpha > 1) {
      throw new TypeError('observation.alpha must be in (0,1]');
    }
    if (typeof minAbsEffect !== 'number' || minAbsEffect < 0) {
      throw new TypeError('observation.minAbsEffect must be >= 0');
    }
    const entry = { hypothesis: o.hypothesis, effect: o.effect, pValue: o.pValue };
    if (o.pValue <= alpha && Math.abs(o.effect) >= minAbsEffect) {
      supported.push(entry);
    } else if (o.pValue > alpha) {
      rejected.push(entry);
    } else {
      undetermined.push(entry);
    }
  }
  return { supported, rejected, undetermined };
}

// ---------- 纯逻辑：负对照与置换 FDR ----------

/**
 * 置换 FDR 估计：nullCount / observedCount。
 * 观测计数为 0 时返回 null（不能除以零，也不能伪造 0）。
 */
export function permutationFdr(nullCount, observedCount) {
  if (!Number.isInteger(nullCount) || nullCount < 0) {
    throw new TypeError('nullCount must be a non-negative integer');
  }
  if (!Number.isInteger(observedCount) || observedCount < 0) {
    throw new TypeError('observedCount must be a non-negative integer');
  }
  if (observedCount === 0) return null;
  return nullCount / observedCount;
}

/**
 * 负对照判定：真实数据信号应显著高于随机化标签数据。
 * 返回 {signalRatio, verdict: 'discriminated'|'not-discriminated'|'indeterminate'}
 * 规则：真实计数 > 0 且 随机计数 / 真实计数 <= maxNullFraction 视为区分成功。
 */
export function assessNegativeControl(realCount, nullCount, maxNullFraction = 0.2) {
  if (!Number.isInteger(realCount) || realCount < 0) {
    throw new TypeError('realCount must be a non-negative integer');
  }
  if (!Number.isInteger(nullCount) || nullCount < 0) {
    throw new TypeError('nullCount must be a non-negative integer');
  }
  if (typeof maxNullFraction !== 'number' || maxNullFraction < 0 || maxNullFraction > 1) {
    throw new TypeError('maxNullFraction must be in [0,1]');
  }
  if (realCount === 0) {
    return { signalRatio: null, verdict: 'indeterminate' };
  }
  const signalRatio = nullCount / realCount;
  return {
    signalRatio,
    verdict: signalRatio <= maxNullFraction ? 'discriminated' : 'not-discriminated',
  };
}

// ---------- 纯逻辑：盲法裁决一致性 ----------

/**
 * 两份去标识报告的共同发现集合比较。
 * a: string[], b: string[]
 * 返回 {shared, onlyA, onlyB, jaccard}
 * 两者皆空时 jaccard 为 null。
 */
export function compareBlindedReports(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('both reports must be arrays of finding labels');
  }
  const setA = new Set(a.map((x) => { assertNonEmptyString(x, 'finding'); return x; }));
  const setB = new Set(b.map((x) => { assertNonEmptyString(x, 'finding'); return x; }));
  const shared = [...setA].filter((x) => setB.has(x)).sort();
  const onlyA = [...setA].filter((x) => !setB.has(x)).sort();
  const onlyB = [...setB].filter((x) => !setA.has(x)).sort();
  const union = new Set([...setA, ...setB]);
  return {
    shared,
    onlyA,
    onlyB,
    jaccard: union.size === 0 ? null : shared.length / union.size,
  };
}

/**
 * Cohen's kappa（两裁决者对同一批条目的二分类判定）。
 * labels: [{item, raterA: boolean, raterB: boolean}]
 * 返回 {n, observedAgreement, expectedAgreement, kappa}
 * 期望一致度为 1 时 kappa 返回 null（分母为零）。
 */
export function cohenKappa(labels) {
  if (!Array.isArray(labels)) throw new TypeError('labels must be an array');
  const n = labels.length;
  if (n === 0) {
    return { n: 0, observedAgreement: null, expectedAgreement: null, kappa: null };
  }
  let agree = 0;
  let aTrue = 0;
  let bTrue = 0;
  for (const l of labels) {
    if (l === null || typeof l !== 'object') throw new TypeError('label must be an object');
    if (typeof l.raterA !== 'boolean' || typeof l.raterB !== 'boolean') {
      throw new TypeError('raterA and raterB must be booleans');
    }
    if (l.raterA === l.raterB) agree += 1;
    if (l.raterA) aTrue += 1;
    if (l.raterB) bTrue += 1;
  }
  const observedAgreement = agree / n;
  const expectedAgreement = (aTrue / n) * (bTrue / n) + ((n - aTrue) / n) * ((n - bTrue) / n);
  const kappa = expectedAgreement === 1 ? null : (observedAgreement - expectedAgreement) / (1 - expectedAgreement);
  return { n, observedAgreement, expectedAgreement, kappa };
}

// ---------- 纯逻辑：co-investigate 反馈条目 ----------

/**
 * 构造写入知识状态的反馈条目。
 * 返回 {kind:'user-feedback', iteration, text, digest}
 */
export function makeCoInvestigateEntry(iteration, text) {
  if (!Number.isInteger(iteration) || iteration < 0) {
    throw new TypeError('iteration must be a non-negative integer');
  }
  assertNonEmptyString(text, 'feedback text');
  const digest = createHash('sha256').update(`${iteration}\u0000${text}`).digest('hex');
  return { kind: 'user-feedback', iteration, text, digest };
}

// ---------- 插件本体 ----------

export const name = 'os-eval-protocol';
export const inject = ['systemPrompt'];

// 真实 turn/end 的 reason.kind → 尝试状态。失败与被中止的回合同样进入分母，
// 而不是一律记成 completed（否则 Fig. 2 式完整分母会被高估完成率）。
const TURN_END_STATUS = Object.freeze({
  completed: 'completed',
  error: 'technical-failure',
  'max-tokens': 'technical-failure',
  aborted: 'excluded-other',
  blocked: 'excluded-other',
});

// 这两个 kind 不是"一次分析运行结束"：`interrupted` 是崩溃恢复补写的收尾，
// `forked` 是 fork seed 关闭源会话未闭合回合时补写的收尾，循环本身不会实时发出。
// 把它们计入分母会凭空放大尝试数，因此只增加事件计数、不产生尝试。
const NON_RUN_TURN_END = new Set(['interrupted', 'forked']);

function clone(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...value } : value;
}

/**
 * 追加尝试前先整体校验：未知状态、重复 id 都抛错，state 保持原样。
 * 这是记账型机制的数据完整性底线：一次坏输入不得污染已记录分母。
 */
function appendValidatedAttempt(attempts, attempt) {
  const next = attempts.concat([attempt]);
  const summary = summarizeAttempts(next);
  return { next, summary };
}

function turnEndKind(event) {
  const data = event && event.data !== null && typeof event.data === 'object' ? event.data : {};
  const reason = data.reason !== null && typeof data.reason === 'object' ? data.reason : null;
  return {
    data,
    kind: reason && typeof reason.kind === 'string' ? reason.kind : 'unknown',
  };
}

function attemptFromTurnEnd(session, event, fallbackSeq, kind, data) {
  const status = TURN_END_STATUS[kind] || 'excluded-other';
  const sessionId = session && session.id ? String(session.id) : 'unknown';
  const seq = Number.isInteger(event.seq) ? event.seq : fallbackSeq;
  const turn = Number.isInteger(data.turn) ? data.turn : 'unknown';
  return {
    id: `${sessionId}:turn:${turn}:seq:${seq}`,
    status,
    reason: kind,
  };
}

export function apply(ctx, config = {}) {
  const state = {
    attempts: [],
    frozenPlan: null,
    replicationRuns: [],
    hiddenEvaluation: null,
    externalObservations: [],
    negativeControl: null,
    blindedComparison: null,
    coInvestigate: [],
    sessionEvents: 0,
  };

  const service = {
    recordAttempt(attempt) {
      const candidate = clone(attempt);
      const { next, summary } = appendValidatedAttempt(state.attempts, candidate);
      state.attempts = next;
      return summary;
    },
    attemptsSummary() {
      return summarizeAttempts(state.attempts);
    },
    freezePlan(plan) {
      const frozen = freezePlan(plan);
      state.frozenPlan = frozen;
      return state.frozenPlan;
    },
    checkDeviation(executed) {
      if (!state.frozenPlan) throw new Error('no frozen plan registered');
      return checkPlanDeviation(state.frozenPlan, executed);
    },
    recordReplicationRun(run) {
      const candidate = run !== null && typeof run === 'object' && !Array.isArray(run)
        ? { ...run, findings: Array.isArray(run.findings) ? run.findings.slice() : run.findings }
        : run;
      const next = state.replicationRuns.concat([candidate]);
      const summary = summarizeReplication(next);
      state.replicationRuns = next;
      return summary;
    },
    replicationSummary() {
      return summarizeReplication(state.replicationRuns);
    },
    recordHiddenEvaluation(result) {
      if (state.hiddenEvaluation) throw new Error('hidden evaluation already recorded');
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        throw new TypeError('hidden evaluation result must be an object');
      }
      if (typeof result.value !== 'number' || !Number.isFinite(result.value)) {
        throw new TypeError('hidden evaluation value must be a finite number');
      }
      const locked = { ...result };
      state.hiddenEvaluation = locked;
      return state.hiddenEvaluation;
    },
    recordExternalValidation(observations) {
      const adjudicated = adjudicateExternalValidation(observations);
      state.externalObservations = observations.map((o) => ({ ...o }));
      return adjudicated;
    },
    recordNegativeControl(realCount, nullCount, maxNullFraction) {
      const assessment = assessNegativeControl(realCount, nullCount, maxNullFraction);
      state.negativeControl = assessment;
      return state.negativeControl;
    },
    recordBlindedComparison(a, b) {
      const comparison = compareBlindedReports(a, b);
      state.blindedComparison = comparison;
      return state.blindedComparison;
    },
    addCoInvestigateFeedback(iteration, text) {
      const entry = makeCoInvestigateEntry(iteration, text);
      state.coInvestigate.push(entry);
      return entry;
    },
    snapshot() {
      return {
        attempts: summarizeAttempts(state.attempts),
        frozenPlanDigest: state.frozenPlan ? state.frozenPlan.digest : null,
        replication: summarizeReplication(state.replicationRuns),
        hiddenEvaluation: state.hiddenEvaluation,
        negativeControl: state.negativeControl,
        blindedComparison: state.blindedComparison,
        coInvestigateCount: state.coInvestigate.length,
        sessionEvents: state.sessionEvents,
      };
    },
  };

  ctx.provide(SERVICE_NAME, service);

  // 真实会话事件驱动分母：turn/end 是一个分析回合的记账单位。
  ctx.on('session/event', (session, event) => {
    state.sessionEvents += 1;
    if (!event || event.type !== 'turn/end') return;
    const { data, kind } = turnEndKind(event);
    if (NON_RUN_TURN_END.has(kind)) return;
    const candidate = attemptFromTurnEnd(session, event, state.sessionEvents, kind, data);
    if (state.attempts.some((a) => a.id === candidate.id)) return;
    try {
      const { next } = appendValidatedAttempt(state.attempts, candidate);
      state.attempts = next;
    } catch {
      // 兜底：真实回合不能被静默丢掉，用唯一计数 id 记一次排除。
      state.attempts = state.attempts.concat([{
        id: `unrecordable-turn-end:seq:${state.sessionEvents}`,
        status: 'excluded-other',
        reason: 'unrecordable-turn-end',
      }]);
    }
  });

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 900,
      text: () => {
        const snap = service.snapshot();
        const lines = [
          'Evaluation protocol status (deterministic, computed from recorded events):',
          `- attempts recorded: ${snap.attempts.total} (completed ${snap.attempts.completed}, failed ${snap.attempts.failed}, excluded ${snap.attempts.excluded})`,
          `- frozen plan digest: ${snap.frozenPlanDigest ?? 'none'}`,
          `- replication runs: ${snap.replication.runCount}`,
          `- hidden evaluation recorded: ${snap.hiddenEvaluation ? 'yes' : 'no'}`,
          `- negative control verdict: ${snap.negativeControl ? snap.negativeControl.verdict : 'not assessed'}`,
          `- co-investigate feedback entries: ${snap.coInvestigateCount}`,
          'These are protocol bookkeeping values, not a scientific quality score.',
        ];
        return lines.join('\n');
      },
    });
  }

  return service;
}