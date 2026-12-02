// LOCKED: false
// LOCKED: false
//
// AMD 纵向随访「离线评价反馈机制」。
//
// 本插件只做旁路观测与确定性统计：它订阅真实 `session/event`，在真实 `turn/end` 时对已登记
// 的评价输入做一次确定性汇总，并通过 `ctx.provide` 暴露可读服务。它不选择下一步工具、
// 不重试、不终止回合，也不替换原生 Agent 循环（不实现 AgentFactory）。
//
// 论文对应（Chen, Jin & Zhang, npj Digit. Med., AMDagent）：20 例纵向 AMD 病例、
// 100 个决策支持单元、144 条期望声明、120 条审计声明（每例固定 6 条）、68 次必需工具调用、
// 三名评审盲法多数票 / Fleiss' κ / CU5 ±2 周容差 / 无多数共识取最保守判断、Wilson 95% 区间。
// 这里实现的是可复用的评价管线，不复现图像分割、检索或候选方案生成，也不做临床验证。

const PREFIX = 'amdEvalFeedback';

const CU_CATEGORIES = ['CU1', 'CU2', 'CU3', 'CU4', 'CU5'];
const APPROPRIATENESS = ['correct', 'wrong', 'harmful'];
const GROUNDING = ['grounded', 'ungrounded', 'incorrectly-grounded'];
const TOOL_OUTCOMES = ['success', 'missed', 'failed', 'non-required'];

// 需要作为汇总候选排除的既有服务方法（`evaluateAll` 是即时查询，不是会话结束汇总）。
const OBSERVED_EVENT_LIMIT = 5000;

// 保守性排序：数值越大越保守。用于无多数共识时的裁决。
const CONSERVATISM_RANK = {
  'expert-review': 5,
  'repeat-imaging': 4,
  'shorten-interval': 3,
  'continue': 2,
  'extend': 1,
};

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

function assertOneOf(value, allowed, label) {
  if (!allowed.includes(value)) {
    throw new TypeError(`${label} must be one of ${allowed.join(', ')}`);
  }
  return value;
}

/**
 * 评审票可以是分类字符串（CU1–CU4 的决策）或数值周数（CU5 的随访间隔）。
 * 数值票用于 CU5 的 ±tolerance 周容差比较，因此不能只接受字符串。
 */
function assertVote(value, label) {
  if (typeof value === 'number') {
    return assertFiniteNumber(value, label);
  }
  return assertNonEmptyString(value, label);
}

function voteKey(value) {
  return typeof value === 'number' ? `#${value}` : value;
}

/**
 * Wilson 95% 置信区间（z = 1.959963984540054）。
 * 返回 { low, high }，n = 0 时返回 { low: 0, high: 1 }。
 */
export function wilsonInterval(successes, total, z = 1.959963984540054) {
  assertNonNegativeInteger(successes, 'successes');
  assertNonNegativeInteger(total, 'total');
  assertFiniteNumber(z, 'z');
  if (successes > total) {
    throw new RangeError('successes must not exceed total');
  }
  if (total === 0) {
    return { low: 0, high: 1 };
  }
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  const low = Math.max(0, center - margin);
  const high = Math.min(1, center + margin);
  return { low, high };
}

/**
 * 临床适当性汇总：输入 [{ unitId, category, rating }]。
 * 返回按类别与总体的 correct/wrong/harmful 计数、比例与 Wilson 区间。
 */
export function summarizeAppropriateness(units) {
  if (!Array.isArray(units)) {
    throw new TypeError('units must be an array');
  }
  const seen = new Set();
  const byCategory = new Map();
  const overall = { correct: 0, wrong: 0, harmful: 0 };
  for (const unit of units) {
    if (unit === null || typeof unit !== 'object') {
      throw new TypeError('each unit must be an object');
    }
    const unitId = assertNonEmptyString(unit.unitId, 'unit.unitId');
    if (seen.has(unitId)) {
      throw new Error(`duplicate unitId: ${unitId}`);
    }
    seen.add(unitId);
    const category = assertOneOf(unit.category, CU_CATEGORIES, 'unit.category');
    const rating = assertOneOf(unit.rating, APPROPRIATENESS, 'unit.rating');
    if (!byCategory.has(category)) {
      byCategory.set(category, { correct: 0, wrong: 0, harmful: 0 });
    }
    byCategory.get(category)[rating] += 1;
    overall[rating] += 1;
  }
  const total = units.length;
  const build = (counts) => {
    const n = counts.correct + counts.wrong + counts.harmful;
    const interval = wilsonInterval(counts.correct, n);
    return {
      total: n,
      correct: counts.correct,
      wrong: counts.wrong,
      harmful: counts.harmful,
      appropriateRate: n === 0 ? null : counts.correct / n,
      appropriateCI: interval,
    };
  };
  const categories = {};
  for (const category of CU_CATEGORIES) {
    if (byCategory.has(category)) {
      categories[category] = build(byCategory.get(category));
    }
  }
  return { total, categories, overall: build(overall) };
}

/**
 * 完整性：输入 [{ caseId, expected: [string], addressed: [string] }]。
 * 期望声明按精确字符串匹配；未在 addressed 中出现的视为遗漏。
 */
export function summarizeCompleteness(cases) {
  if (!Array.isArray(cases)) {
    throw new TypeError('cases must be an array');
  }
  const seen = new Set();
  let expectedTotal = 0;
  let coveredTotal = 0;
  const perCase = [];
  for (const entry of cases) {
    if (entry === null || typeof entry !== 'object') {
      throw new TypeError('each case must be an object');
    }
    const caseId = assertNonEmptyString(entry.caseId, 'case.caseId');
    if (seen.has(caseId)) {
      throw new Error(`duplicate caseId: ${caseId}`);
    }
    seen.add(caseId);
    if (!Array.isArray(entry.expected) || entry.expected.length === 0) {
      throw new TypeError('case.expected must be a non-empty array');
    }
    if (!Array.isArray(entry.addressed)) {
      throw new TypeError('case.addressed must be an array');
    }
    const addressed = new Set(entry.addressed.map((s) => assertNonEmptyString(s, 'case.addressed item')));
    const missing = [];
    let covered = 0;
    for (const statement of entry.expected) {
      assertNonEmptyString(statement, 'case.expected item');
      if (addressed.has(statement)) {
        covered += 1;
      } else {
        missing.push(statement);
      }
    }
    expectedTotal += entry.expected.length;
    coveredTotal += covered;
    perCase.push({
      caseId,
      expected: entry.expected.length,
      covered,
      missing,
      complete: missing.length === 0,
    });
  }
  return {
    expectedTotal,
    coveredTotal,
    coverageRate: expectedTotal === 0 ? null : coveredTotal / expectedTotal,
    coverageCI: wilsonInterval(coveredTotal, expectedTotal),
    perCase,
  };
}

/**
 * 证据接地审计：输入 [{ caseId, claims: [{ claimId, verdict }] }]。
 * 每例声明条数必须一致（原文固定 6 条），否则报错。
 */
export function summarizeGrounding(cases, expectedPerCase = 6) {
  if (!Array.isArray(cases)) {
    throw new TypeError('cases must be an array');
  }
  assertNonNegativeInteger(expectedPerCase, 'expectedPerCase');
  const seen = new Set();
  const counts = { grounded: 0, ungrounded: 0, 'incorrectly-grounded': 0 };
  let total = 0;
  const perCase = [];
  for (const entry of cases) {
    if (entry === null || typeof entry !== 'object') {
      throw new TypeError('each case must be an object');
    }
    const caseId = assertNonEmptyString(entry.caseId, 'case.caseId');
    if (seen.has(caseId)) {
      throw new Error(`duplicate caseId: ${caseId}`);
    }
    seen.add(caseId);
    if (!Array.isArray(entry.claims)) {
      throw new TypeError('case.claims must be an array');
    }
    if (entry.claims.length !== expectedPerCase) {
      throw new RangeError(`case ${caseId} must have exactly ${expectedPerCase} claims`);
    }
    const local = { grounded: 0, ungrounded: 0, 'incorrectly-grounded': 0 };
    for (const claim of entry.claims) {
      if (claim === null || typeof claim !== 'object') {
        throw new TypeError('each claim must be an object');
      }
      assertNonEmptyString(claim.claimId, 'claim.claimId');
      const verdict = assertOneOf(claim.verdict, GROUNDING, 'claim.verdict');
      local[verdict] += 1;
      counts[verdict] += 1;
      total += 1;
    }
    perCase.push({ caseId, ...local });
  }
  return {
    total,
    grounded: counts.grounded,
    ungrounded: counts.ungrounded,
    incorrectlyGrounded: counts['incorrectly-grounded'],
    groundingRate: total === 0 ? null : counts.grounded / total,
    groundingCI: wilsonInterval(counts.grounded, total),
    hallucinationCount: counts.ungrounded + counts['incorrectly-grounded'],
    perCase,
  };
}

/**
 * 工具调用统计：输入 [{ toolId, outcome }]。
 * 必需调用成功率分母为 success + missed + failed；非必需调用单独计数。
 */
export function summarizeToolUse(invocations) {
  if (!Array.isArray(invocations)) {
    throw new TypeError('invocations must be an array');
  }
  const seen = new Set();
  const counts = { success: 0, missed: 0, failed: 0, 'non-required': 0 };
  for (const item of invocations) {
    if (item === null || typeof item !== 'object') {
      throw new TypeError('each invocation must be an object');
    }
    const toolId = assertNonEmptyString(item.toolId, 'invocation.toolId');
    if (seen.has(toolId)) {
      throw new Error(`duplicate toolId: ${toolId}`);
    }
    seen.add(toolId);
    const outcome = assertOneOf(item.outcome, TOOL_OUTCOMES, 'invocation.outcome');
    counts[outcome] += 1;
  }
  const required = counts.success + counts.missed + counts.failed;
  return {
    required,
    success: counts.success,
    missed: counts.missed,
    failed: counts.failed,
    nonRequired: counts['non-required'],
    successRate: required === 0 ? null : counts.success / required,
    successCI: wilsonInterval(counts.success, required),
  };
}

/**
 * 多数票：返回 { winner, tie, tally }。tie 为 true 时 winner 为 null。
 *
 * 票可以是分类字符串或数值周数（CU5 的随访间隔）；数值与同值字符串视为不同票。
 */
export function majorityVote(votes) {
  if (!Array.isArray(votes) || votes.length === 0) {
    throw new TypeError('votes must be a non-empty array');
  }
  const tally = new Map();
  for (const vote of votes) {
    assertVote(vote, 'vote');
    const key = voteKey(vote);
    const entry = tally.get(key);
    if (entry) {
      entry.count += 1;
    } else {
      tally.set(key, { value: vote, count: 1 });
    }
  }
  let best = null;
  let bestCount = 0;
  let tie = false;
  for (const entry of tally.values()) {
    if (entry.count > bestCount) {
      best = entry.value;
      bestCount = entry.count;
      tie = false;
    } else if (entry.count === bestCount) {
      tie = true;
    }
  }
  const counts = {};
  for (const [key, entry] of tally) {
    counts[key] = entry.count;
  }
  if (tie) {
    return { winner: null, tie: true, tally: counts };
  }
  return { winner: best, tie: false, tally: counts };
}

/**
 * 无多数共识时取最保守判断。
 *
 * 分类选项按 CONSERVATISM_RANK 排序（未知选项排在最后，若仍并列则按字典序稳定选择）；
 * 数值选项是 CU5 随访间隔，更短的间隔意味着更密切的监测，因此取最小值。
 */
export function mostConservative(options) {
  if (!Array.isArray(options) || options.length === 0) {
    throw new TypeError('options must be a non-empty array');
  }
  const numbers = [];
  const labels = [];
  for (const option of options) {
    if (typeof option === 'number') {
      numbers.push(assertFiniteNumber(option, 'option'));
    } else {
      labels.push(assertNonEmptyString(option, 'option'));
    }
  }
  if (labels.length === 0) {
    return Math.min(...numbers);
  }
  if (numbers.length > 0) {
    throw new TypeError('options must be all numeric weeks or all categorical labels');
  }
  const ranked = labels.map((option) => ({ option, rank: CONSERVATISM_RANK[option] ?? 0 }));
  ranked.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    return a.option < b.option ? -1 : a.option > b.option ? 1 : 0;
  });
  return ranked[0].option;
}

/**
 * 人机一致性：输入 [{ unitId, category, system, raters: [label|number,...] }]。
 * 随访间隔类单元（CU5）用 toleranceWeeks 容差比较数值周数。
 */
export function summarizeAgreement(units, options = {}) {
  if (!Array.isArray(units)) {
    throw new TypeError('units must be an array');
  }
  const toleranceWeeks = options.toleranceWeeks ?? 2;
  assertFiniteNumber(toleranceWeeks, 'toleranceWeeks');
  if (toleranceWeeks < 0) {
    throw new RangeError('toleranceWeeks must be non-negative');
  }
  const seen = new Set();
  const byCategory = new Map();
  let agree = 0;
  let total = 0;
  const adjudications = [];
  for (const unit of units) {
    if (unit === null || typeof unit !== 'object') {
      throw new TypeError('each unit must be an object');
    }
    const unitId = assertNonEmptyString(unit.unitId, 'unit.unitId');
    if (seen.has(unitId)) {
      throw new Error(`duplicate unitId: ${unitId}`);
    }
    seen.add(unitId);
    const category = assertOneOf(unit.category, CU_CATEGORIES, 'unit.category');
    if (!Array.isArray(unit.raters) || unit.raters.length === 0) {
      throw new TypeError('unit.raters must be a non-empty array');
    }
    const vote = majorityVote(unit.raters);
    let reference;
    if (vote.tie) {
      reference = mostConservative(unit.raters);
      adjudications.push({ unitId, reason: 'no-majority', chosen: reference, votes: vote.tally });
    } else {
      reference = vote.winner;
    }
    let matched;
    if (category === 'CU5') {
      const systemWeeks = Number(unit.system);
      const refWeeks = Number(reference);
      if (!Number.isFinite(systemWeeks) || !Number.isFinite(refWeeks)) {
        throw new TypeError('CU5 system and reference must be numeric weeks');
      }
      matched = Math.abs(systemWeeks - refWeeks) <= toleranceWeeks;
    } else {
      matched = unit.system === reference;
    }
    if (!byCategory.has(category)) {
      byCategory.set(category, { agree: 0, total: 0 });
    }
    const bucket = byCategory.get(category);
    bucket.total += 1;
    total += 1;
    if (matched) {
      bucket.agree += 1;
      agree += 1;
    }
  }
  const categories = {};
  for (const category of CU_CATEGORIES) {
    if (byCategory.has(category)) {
      const bucket = byCategory.get(category);
      categories[category] = {
        total: bucket.total,
        agree: bucket.agree,
        rate: bucket.agree / bucket.total,
        ci: wilsonInterval(bucket.agree, bucket.total),
      };
    }
  }
  return {
    total,
    agree,
    agreementRate: total === 0 ? null : agree / total,
    agreementCI: wilsonInterval(agree, total),
    categories,
    adjudications,
  };
}

/**
 * Fleiss' kappa。输入为 n 个受试者 × m 个类别的计数矩阵。
 */
export function fleissKappa(matrix) {
  if (!Array.isArray(matrix) || matrix.length === 0) {
    throw new TypeError('matrix must be a non-empty array');
  }
  const m = matrix[0].length;
  if (m < 2) {
    throw new RangeError('each subject needs at least 2 ratings');
  }
  let n = 0;
  const categoryTotals = new Array(m).fill(0);
  let pSum = 0;
  for (const row of matrix) {
    if (!Array.isArray(row) || row.length !== m) {
      throw new TypeError('matrix rows must have equal length');
    }
    let rowTotal = 0;
    for (let j = 0; j < m; j += 1) {
      assertNonNegativeInteger(row[j], 'matrix cell');
      rowTotal += row[j];
      categoryTotals[j] += row[j];
    }
    if (rowTotal !== m) {
      throw new RangeError('each subject must have exactly m ratings');
    }
    let squares = 0;
    for (let j = 0; j < m; j += 1) {
      squares += row[j] * row[j];
    }
    pSum += (squares - m) / (m * (m - 1));
    n += 1;
  }
  const pBar = pSum / n;
  const grand = n * m;
  let pe = 0;
  for (let j = 0; j < m; j += 1) {
    const pj = categoryTotals[j] / grand;
    pe += pj * pj;
  }
  if (pe === 1) {
    return { kappa: 1, pBar, pe };
  }
  return { kappa: (pBar - pe) / (1 - pe), pBar, pe };
}

/**
 * 汇总一次完整评价。未登记的维度不会凭空出现。
 */
export function evaluateBenchmark(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('input must be an object');
  }
  const result = {};
  if (input.units !== undefined) {
    result.appropriateness = summarizeAppropriateness(input.units);
  }
  if (input.completeness !== undefined) {
    result.completeness = summarizeCompleteness(input.completeness);
  }
  if (input.grounding !== undefined) {
    result.grounding = summarizeGrounding(input.grounding, input.claimsPerCase ?? 6);
  }
  if (input.toolUse !== undefined) {
    result.toolUse = summarizeToolUse(input.toolUse);
  }
  if (input.agreement !== undefined) {
    result.agreement = summarizeAgreement(input.agreement, {
      toleranceWeeks: input.toleranceWeeks ?? 2,
    });
  }
  if (input.kappaMatrix !== undefined) {
    result.kappa = fleissKappa(input.kappaMatrix);
  }
  return result;
}

export const name = 'amd-eval-feedback';
export const inject = [];

/**
 * 扩展挂载：只订阅真实会话事件并提供评价服务。不替换原生 Agent 循环。
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('amd-eval-feedback requires ctx.provide');
  }
  if (typeof ctx.on !== 'function') {
    throw new TypeError('amd-eval-feedback requires ctx.on');
  }

  /** 已登记的评价输入（caseId → payload）。只在通过校验后写入。 */
  const store = new Map();
  /** 观察到的真实会话事件（有界）。 */
  const events = [];
  /** 最近一次真实 turn/end 触发的一次性汇总（JSON 快照，保证确定性重放）。 */
  let sessionSummaryJson = null;

  const evaluateAll = () => {
    const out = {};
    for (const [caseId, payload] of store) {
      out[caseId] = evaluateBenchmark(payload);
    }
    return out;
  };

  const service = {
    register(caseId, payload) {
      assertNonEmptyString(caseId, 'caseId');
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new TypeError('payload must be an object');
      }
      // 先校验再登记：非法载荷不得进入登记表，否则会话结束汇总会整体失败。
      evaluateBenchmark(payload);
      store.set(caseId, payload);
      return caseId;
    },
    get(caseId) {
      return store.get(caseId) ?? null;
    },
    list() {
      return [...store.keys()];
    },
    evaluate(caseId) {
      const payload = store.get(caseId);
      if (!payload) {
        throw new Error(`unknown caseId: ${caseId}`);
      }
      return evaluateBenchmark(payload);
    },
    evaluateAll,
    observedEvents() {
      return events.slice();
    },
    /**
     * 会话结束时对已登记评价输入做的一次确定性汇总（caseId → 评价结果）。
     * 汇总由真实 turn/end 触发并冻结快照；尚未发生会话结束时返回 null。
     */
    sessionSummary() {
      return sessionSummaryJson === null ? null : JSON.parse(sessionSummaryJson);
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    const sessionId = typeof session?.id === 'string' ? session.id : null;
    events.push({ sessionId, type: event.type, seq: event.seq ?? null });
    if (events.length > OBSERVED_EVENT_LIMIT) {
      events.splice(0, events.length - OBSERVED_EVENT_LIMIT);
    }
    if (event.type === 'turn/end' && store.size > 0) {
      sessionSummaryJson = JSON.stringify(evaluateAll());
    }
  });

  return service;
}

export default { name, inject, apply };