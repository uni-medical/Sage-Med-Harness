// LOCKED: false
// LOCKED: false
export const name = 'vcsa-orchestration';
export const inject = ['systemPrompt'];

const PREFIX = 'vcsaOrchestration';
const PROMPT_SECTION = 'vcsa-orchestration-protocol';
const PROMPT_CONTEXT = 'vcsa-orchestration-state';

// Version of the role protocol / prompt wording used to drive one round.
// It is recorded in every audit record so a round can be traced back to the
// exact protocol revision that produced it.
export const PROTOCOL_VERSION = 'vcsa-protocol-v1.1';

const SUPPORTED_RULES = ['equal-weight', 'balance-constrained-min'];

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

/**
 * Provenance of the tool calls that belong to a round.
 * The deterministic inner workflow issues no model tool calls itself, so the
 * default is an empty array; a host that drives the inner pipeline through
 * tools may hand its call records in and they are logged verbatim (validated
 * as plain objects so the audit log stays serialisable and readable).
 */
function normalizeToolCalls(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError('toolCalls must be an array');
  return value.map((entry, index) => {
    if (!isPlainObject(entry)) {
      throw new TypeError(`toolCalls[${index}] must be an object`);
    }
    return structuredClone(entry);
  });
}

/**
 * 方向可逆性统计：对每个模块方向（aged-up / aged-down）计算被恢复的比例。
 * modules: [{ id, direction: 'up'|'down' }]
 * responses: [{ drug, moduleId, delta }]  delta>0 表示朝抗衰老方向移动
 * 返回 { up: {restored, total, rate}, down: {...}, asymmetry }
 */
export function directionReversibility(modules, responses) {
  if (!Array.isArray(modules)) throw new TypeError('modules must be an array');
  if (!Array.isArray(responses)) throw new TypeError('responses must be an array');
  const dirById = new Map();
  for (const m of modules) {
    if (!isPlainObject(m)) throw new TypeError('module must be an object');
    assertNonEmptyString(m.id, 'module.id');
    if (m.direction !== 'up' && m.direction !== 'down') {
      throw new TypeError(`module ${m.id} direction must be 'up' or 'down'`);
    }
    if (dirById.has(m.id)) throw new TypeError(`duplicate module id ${m.id}`);
    dirById.set(m.id, m.direction);
  }
  const acc = {
    up: { restored: 0, total: 0 },
    down: { restored: 0, total: 0 },
  };
  for (const r of responses) {
    if (!isPlainObject(r)) throw new TypeError('response must be an object');
    assertNonEmptyString(r.moduleId, 'response.moduleId');
    assertFiniteNumber(r.delta, 'response.delta');
    const dir = dirById.get(r.moduleId);
    if (!dir) throw new TypeError(`unknown moduleId ${r.moduleId}`);
    acc[dir].total += 1;
    if (r.delta > 0) acc[dir].restored += 1;
  }
  const rate = (b) => (b.total === 0 ? null : b.restored / b.total);
  const upRate = rate(acc.up);
  const downRate = rate(acc.down);
  const asymmetry =
    upRate === null || downRate === null ? null : downRate - upRate;
  return {
    up: { ...acc.up, rate: upRate },
    down: { ...acc.down, rate: downRate },
    asymmetry,
  };
}

/**
 * 评分规则聚合。
 * rule: { kind: 'equal-weight' } | { kind: 'balance-constrained-min' }
 * perDrug: { D: number, U: number }  D=aged-down 平均改善, U=aged-up 平均逆转
 * 返回数值分数；输入非法抛错。
 */
export function scoreWithRule(rule, perDrug) {
  if (!isPlainObject(rule)) throw new TypeError('rule must be an object');
  if (!isPlainObject(perDrug)) throw new TypeError('perDrug must be an object');
  assertFiniteNumber(perDrug.D, 'perDrug.D');
  assertFiniteNumber(perDrug.U, 'perDrug.U');
  if (rule.kind === 'equal-weight') {
    return (perDrug.D + perDrug.U) / 2;
  }
  if (rule.kind === 'balance-constrained-min') {
    return Math.min(perDrug.D, perDrug.U);
  }
  throw new TypeError(`unknown rule kind ${String(rule.kind)}`);
}

/**
 * Analyzer：从响应矩阵产出 findings（带 id 的结构化发现）。
 * 只做确定性统计，不调用模型。
 */
export function analyzeRound({ round, modules, responses, rule }) {
  if (!Number.isInteger(round) || round < 1) {
    throw new TypeError('round must be a positive integer');
  }
  if (!isPlainObject(rule)) throw new TypeError('rule must be an object');
  const rev = directionReversibility(modules, responses);
  const findings = [];
  if (rev.asymmetry !== null && Math.abs(rev.asymmetry) > 0) {
    findings.push({
      id: `F${round}-asymmetry`,
      kind: 'direction-asymmetry',
      detail: {
        upRate: rev.up.rate,
        downRate: rev.down.rate,
        asymmetry: rev.asymmetry,
      },
      summary:
        rev.asymmetry > 0
          ? 'aged-down modules are more reversible than aged-up modules'
          : 'aged-up modules are more reversible than aged-down modules',
    });
  }
  if (rule.kind === 'equal-weight' && rev.asymmetry !== null && Math.abs(rev.asymmetry) > 0) {
    findings.push({
      id: `F${round}-rule-mismatch`,
      kind: 'rule-data-mismatch',
      detail: { ruleKind: rule.kind, asymmetry: rev.asymmetry },
      summary:
        'equal-weight additive rule is direction-blind under asymmetric reversibility',
    });
  }
  return { round, reversibility: rev, findings };
}

/**
 * Planner：依据 findings 提出规则更新与下一轮检索查询。
 * 每个提案要素必须带 evidence: [findingId]。
 */
export function planUpdate({ round, findings, currentRule }) {
  if (!Array.isArray(findings)) throw new TypeError('findings must be an array');
  if (!isPlainObject(currentRule)) throw new TypeError('currentRule must be an object');
  const ids = new Set(findings.map((f) => f.id));
  const mismatch = findings.find((f) => f.kind === 'rule-data-mismatch');
  const elements = [];
  if (mismatch && currentRule.kind === 'equal-weight') {
    elements.push({
      id: `P${round}-rule`,
      kind: 'scoring-rule',
      value: { kind: 'balance-constrained-min' },
      evidence: [mismatch.id],
      rationale: 'penalise direction specialists, reward multi-axis candidates',
    });
  }
  elements.push({
    id: `P${round}-query`,
    kind: 'retrieval-query',
    value: { round: round + 1, strategy: 'cluster-retrieval-on-seeds' },
    evidence: findings.length > 0 ? [findings[0].id] : [],
    rationale: 'keep inner workflow fixed; only objective changes',
  });
  return { round, elements, knownFindingIds: [...ids] };
}

/**
 * Auditor：逐要素核查 evidence 是否引用 Analyzer 实际产出的 finding。
 * 返回 { approved, rejected: [{elementId, reason}], checked }
 */
export function auditProposal({ proposal, findings }) {
  if (!isPlainObject(proposal)) throw new TypeError('proposal must be an object');
  if (!Array.isArray(proposal.elements)) {
    throw new TypeError('proposal.elements must be an array');
  }
  if (!Array.isArray(findings)) throw new TypeError('findings must be an array');
  const byId = new Map(findings.map((f) => [f.id, f]));
  const rejected = [];
  let checked = 0;
  for (const el of proposal.elements) {
    checked += 1;
    if (!isPlainObject(el)) {
      rejected.push({ elementId: null, reason: 'element is not an object' });
      continue;
    }
    if (!Array.isArray(el.evidence) || el.evidence.length === 0) {
      rejected.push({ elementId: el.id ?? null, reason: 'no evidence cited' });
      continue;
    }
    const missing = el.evidence.filter((e) => !byId.has(e));
    if (missing.length > 0) {
      rejected.push({
        elementId: el.id ?? null,
        reason: `cites unknown findings: ${missing.join(',')}`,
      });
    }
  }
  return { approved: rejected.length === 0, rejected, checked };
}

/**
 * 完整一轮：Analyzer → Planner → Auditor（含退回重规划）。
 * 纯函数，返回可读审计记录：角色输出 + 协议版本 + 本轮工具调用。
 */
export function runRound({
  round,
  modules,
  responses,
  rule,
  maxRevisions = 1,
  replan = null,
  toolCalls,
}) {
  if (!Number.isInteger(maxRevisions) || maxRevisions < 0) {
    throw new TypeError('maxRevisions must be a non-negative integer');
  }
  const calls = normalizeToolCalls(toolCalls);
  const analysis = analyzeRound({ round, modules, responses, rule });
  const log = [];
  let proposal = planUpdate({
    round,
    findings: analysis.findings,
    currentRule: rule,
  });
  log.push({ role: 'analyzer', round, findings: analysis.findings });
  log.push({ role: 'planner', round, attempt: 0, proposal });
  let audit = auditProposal({ proposal, findings: analysis.findings });
  log.push({ role: 'auditor', round, attempt: 0, audit });
  let revisions = 0;
  // A revision is only counted when a re-plan actually runs; a rejected
  // proposal without a replan callback simply terminates the round.
  while (!audit.approved && revisions < maxRevisions && typeof replan === 'function') {
    revisions += 1;
    proposal = replan({ round, attempt: revisions, findings: analysis.findings, rejected: audit.rejected });
    log.push({ role: 'planner', round, attempt: revisions, proposal });
    audit = auditProposal({ proposal, findings: analysis.findings });
    log.push({ role: 'auditor', round, attempt: revisions, audit });
  }
  const nextRule = audit.approved
    ? (proposal.elements.find((e) => e.kind === 'scoring-rule')?.value ?? rule)
    : rule;
  return {
    round,
    promptVersion: PROTOCOL_VERSION,
    toolCalls: calls,
    analysis,
    proposal,
    audit,
    revisions,
    nextRule,
    log,
  };
}

function createService() {
  const state = {
    round: 0,
    rule: { kind: 'equal-weight' },
    lastResult: null,
    auditLog: [],
  };
  return {
    getState() {
      return {
        round: state.round,
        rule: { ...state.rule },
        promptVersion: PROTOCOL_VERSION,
        lastResult: state.lastResult,
        auditLog: state.auditLog.slice(),
      };
    },
    setRule(rule) {
      if (!isPlainObject(rule)) throw new TypeError('rule must be an object');
      if (!SUPPORTED_RULES.includes(rule.kind)) {
        throw new TypeError(`unsupported rule kind ${String(rule.kind)}`);
      }
      state.rule = { ...rule };
      return { ...state.rule };
    },
    runRound(input) {
      const round = Number.isInteger(input?.round) ? input.round : state.round + 1;
      const result = runRound({
        round,
        modules: input?.modules,
        responses: input?.responses,
        rule: input?.rule ?? state.rule,
        maxRevisions: input?.maxRevisions ?? 1,
        replan: input?.replan ?? null,
        toolCalls: input?.toolCalls,
      });
      state.round = round;
      state.rule = result.nextRule;
      state.lastResult = {
        round: result.round,
        approved: result.audit.approved,
        revisions: result.revisions,
        nextRule: result.nextRule,
        findingIds: result.analysis.findings.map((f) => f.id),
      };
      state.auditLog.push({
        round,
        promptVersion: result.promptVersion,
        toolCalls: result.toolCalls,
        log: result.log,
      });
      return result;
    },
    audit(proposal, findings) {
      return auditProposal({ proposal, findings });
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const service = createService();
  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PROMPT_SECTION,
      order: 60,
      text:
        'Orchestration protocol (vcsa): outer hypothesis layer = Analyzer -> Planner -> Auditor; ' +
        'inner workflow is fixed (cluster retrieval -> per-(drug,module) BETTER/WORSE -> aggregate by current rule). ' +
        'Every Planner element must cite Analyzer finding ids; the Auditor rejects uncited elements.',
    });
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: PROMPT_CONTEXT,
      order: 61,
      text: () => {
        const s = service.getState();
        const last = s.lastResult;
        return (
          `vcsa orchestration state: round=${s.round}; rule=${s.rule.kind}; ` +
          (last
            ? `lastApproved=${last.approved}; revisions=${last.revisions}; findings=${last.findingIds.join('|') || 'none'}`
            : 'no round executed yet')
        );
      },
    });
  }
  return service;
}