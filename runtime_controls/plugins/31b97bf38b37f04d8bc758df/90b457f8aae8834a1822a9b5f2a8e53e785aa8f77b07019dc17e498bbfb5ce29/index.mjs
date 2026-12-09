// LOCKED: false
// LOCKED: false
// MADDIE orchestration as an extension service. The host owns the native Agent
// loop; this plugin contributes a campaign service, a per-Agent prompt section,
// and a deterministic action planner. It no longer registers an Agent factory
// or a pseudo-Agent handle.

export const name = 'maddie-orchestrator';
export const inject = ['agents', 'systemPrompt'];

const PREFIX = 'maddie-orchestrator';
const SERVICE_NAME = 'maddieOrchestrator';
const SECTION_NAME = 'maddie-orchestrator';
const SECTION_MARKER = 'MADDIE-ORCHESTRATOR';
const SECTION_ORDER = 2500;

const DEFAULT_BUDGET = 100;
const DEFAULT_RESERVE = 8;
const DEFAULT_TARGET = 100;
const DEFAULT_MAX_LEAD_FORWARD = 40;
const DEFAULT_MAX_OPT_PROPS = 3;

export const WORKER_IDS = Object.freeze([
  'HitIdentifier',
  'LeadOptimizer',
  'Synthesizer',
  'Evaluator',
]);

export const ACTION_KINDS = Object.freeze(['delegate', 'process']);

const WORKER_PROFILES = Object.freeze({
  HitIdentifier: Object.freeze({
    id: 'HitIdentifier',
    generates: true,
    optimizes: Object.freeze([]),
    measures: Object.freeze([]),
    requiresArtifacts: false,
    produces: 'candidates',
  }),
  LeadOptimizer: Object.freeze({
    id: 'LeadOptimizer',
    generates: true,
    optimizes: Object.freeze([
      'QED',
      'SAScore',
      'LogP',
      'hERG',
      'DILI',
      'ClinTox',
      'Mutagenicity',
      'Carcinogenicity',
    ]),
    measures: Object.freeze([]),
    requiresArtifacts: true,
    produces: 'derivatives',
  }),
  Synthesizer: Object.freeze({
    id: 'Synthesizer',
    generates: true,
    optimizes: Object.freeze([]),
    measures: Object.freeze(['Syn']),
    requiresArtifacts: true,
    produces: 'routes',
  }),
  Evaluator: Object.freeze({
    id: 'Evaluator',
    generates: false,
    optimizes: Object.freeze([]),
    measures: Object.freeze([
      'Vina',
      'QED',
      'SAScore',
      'Mut',
      'CTx',
      'hERG',
      'Lly',
    ]),
    requiresArtifacts: true,
    produces: 'properties',
  }),
});

export function workerProfile(id) {
  const p = WORKER_PROFILES[id];
  if (!p) throw new Error(`unknown worker: ${String(id)}`);
  return p;
}

export function listWorkerProfiles() {
  return WORKER_IDS.map((id) => WORKER_PROFILES[id]);
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonNegInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new Error(`${label} must be a non-negative integer, got ${String(v)}`);
  }
  return v;
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v < 1) {
    throw new Error(`${label} must be a positive integer, got ${String(v)}`);
  }
  return v;
}

function normalizeId(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return v.trim();
}

function normalizeRefs(refs, label) {
  if (refs === undefined || refs === null) return Object.freeze([]);
  if (!Array.isArray(refs)) throw new Error(`${label} must be an array`);
  const out = [];
  for (const r of refs) {
    if (typeof r !== 'string' || r.trim() === '') {
      throw new Error(`${label} entries must be non-empty strings`);
    }
    out.push(r.trim());
  }
  return Object.freeze(out);
}

/**
 * 规范化编排配置。纯函数，非法输入抛错。
 */
export function normalizeConfig(config) {
  const c = isPlainObject(config) ? config : {};
  const budget =
    c.actionBudget === undefined ? DEFAULT_BUDGET : assertPositiveInt(c.actionBudget, 'actionBudget');
  const reserve =
    c.reserveActions === undefined ? DEFAULT_RESERVE : assertNonNegInt(c.reserveActions, 'reserveActions');
  if (reserve >= budget) {
    throw new Error('reserveActions must be smaller than actionBudget');
  }
  const targetCount =
    c.targetCount === undefined ? DEFAULT_TARGET : assertPositiveInt(c.targetCount, 'targetCount');
  const maxLeadForward =
    c.maxLeadForward === undefined
      ? DEFAULT_MAX_LEAD_FORWARD
      : assertPositiveInt(c.maxLeadForward, 'maxLeadForward');
  const maxOptimizeProperties =
    c.maxOptimizeProperties === undefined
      ? DEFAULT_MAX_OPT_PROPS
      : assertPositiveInt(c.maxOptimizeProperties, 'maxOptimizeProperties');
  if (maxOptimizeProperties > 3) {
    throw new Error('maxOptimizeProperties must be <= 3 (paper: at most three properties at once)');
  }
  return Object.freeze({
    actionBudget: budget,
    reserveActions: reserve,
    targetCount,
    maxLeadForward,
    maxOptimizeProperties,
  });
}

/**
 * 创建编排状态。P = 满足全部已评估属性；S = 满足属性且可合成。
 */
export function createState(config) {
  const cfg = normalizeConfig(config);
  return {
    config: cfg,
    actionsUsed: 0,
    p: new Set(),
    s: new Set(),
    lastWorker: null,
    lastActionKind: null,
    pendingArtifacts: [],
    history: [],
    finished: false,
    finishReason: null,
  };
}

export function remainingActions(state) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  const used = assertNonNegInt(state.actionsUsed, 'actionsUsed');
  const budget = assertPositiveInt(state.config.actionBudget, 'config.actionBudget');
  return Math.max(0, budget - used);
}

export function inReservePhase(state) {
  return remainingActions(state) < state.config.reserveActions;
}

export function targetReached(state) {
  return state.s.size >= state.config.targetCount;
}

/**
 * 终止判定：S 达到目标数量，或预算耗尽。
 */
export function shouldStop(state) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  if (state.finished) return true;
  if (targetReached(state)) return true;
  return remainingActions(state) === 0;
}

/**
 * 构造一个动作。kind 必须是 delegate|process；worker 必须是已知 worker。
 * delegate 需要 task 描述；process 需要 artifactRefs。
 */
export function makeAction(kind, workerId, payload) {
  if (!ACTION_KINDS.includes(kind)) {
    throw new Error(`invalid action kind: ${String(kind)}`);
  }
  const worker = normalizeId(workerId, 'workerId');
  workerProfile(worker);
  const p = isPlainObject(payload) ? payload : {};
  if (kind === 'delegate') {
    const task = normalizeId(p.task, 'task');
    return Object.freeze({
      kind,
      worker,
      task,
      artifactRefs: normalizeRefs(p.artifactRefs, 'artifactRefs'),
    });
  }
  const refs = normalizeRefs(p.artifactRefs, 'artifactRefs');
  if (refs.length === 0) {
    throw new Error('process action requires at least one artifactRef');
  }
  return Object.freeze({ kind, worker, artifactRefs: refs });
}

/**
 * 动作合法性：process 只能读取刚被调用 worker 的产物；
 * delegate 到需要 artifact 的 worker 时必须带引用。
 */
export function validateAction(state, action) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  if (!isPlainObject(action)) throw new Error('action must be an object');
  if (!ACTION_KINDS.includes(action.kind)) {
    throw new Error(`invalid action kind: ${String(action.kind)}`);
  }
  workerProfile(action.worker);
  if (action.kind === 'process') {
    if (state.lastWorker === null) {
      throw new Error('process action requires a previously invoked worker');
    }
    if (action.worker !== state.lastWorker) {
      throw new Error(
        `process action must read the most recently invoked worker (${state.lastWorker}), got ${action.worker}`,
      );
    }
    if (!Array.isArray(action.artifactRefs) || action.artifactRefs.length === 0) {
      throw new Error('process action requires artifactRefs');
    }
    return true;
  }
  const profile = workerProfile(action.worker);
  if (profile.requiresArtifacts && (!Array.isArray(action.artifactRefs) || action.artifactRefs.length === 0)) {
    throw new Error(`delegate to ${action.worker} requires artifactRefs`);
  }
  return true;
}

/**
 * 记录一次动作消耗。返回新的 actionsUsed。
 */
export function consumeAction(state) {
  if (shouldStop(state)) {
    throw new Error('cannot consume action: campaign already stopped');
  }
  state.actionsUsed += 1;
  return state.actionsUsed;
}

/**
 * 应用 worker 返回的结构化报告，更新 P/S 视图。
 * report: { worker, candidates?: [{id, satisfiesProperties, synthesizable}], routes?: [{id, synthesizable}] }
 */
export function applyReportToState(state, report) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  if (!isPlainObject(report)) throw new Error('report must be an object');
  const worker = normalizeId(report.worker, 'report.worker');
  workerProfile(worker);
  const candidates = report.candidates === undefined ? [] : report.candidates;
  if (!Array.isArray(candidates)) throw new Error('report.candidates must be an array');
  for (const c of candidates) {
    if (!isPlainObject(c)) throw new Error('candidate must be an object');
    const id = normalizeId(c.id, 'candidate.id');
    if (typeof c.satisfiesProperties !== 'boolean') {
      throw new Error(`candidate ${id} satisfiesProperties must be boolean`);
    }
    if (c.satisfiesProperties) {
      state.p.add(id);
    } else {
      state.p.delete(id);
      state.s.delete(id);
    }
  }
  const routes = report.routes === undefined ? [] : report.routes;
  if (!Array.isArray(routes)) throw new Error('report.routes must be an array');
  for (const r of routes) {
    if (!isPlainObject(r)) throw new Error('route must be an object');
    const id = normalizeId(r.id, 'route.id');
    if (typeof r.synthesizable !== 'boolean') {
      throw new Error(`route ${id} synthesizable must be boolean`);
    }
    if (r.synthesizable && state.p.has(id)) {
      state.s.add(id);
    } else if (!r.synthesizable) {
      state.s.delete(id);
    }
  }
  state.lastWorker = worker;
  state.history.push(Object.freeze({ worker, candidates: candidates.length, routes: routes.length }));
  return state;
}

/**
 * 收尾阶段：把 P 中尚未进入 S 的候选批量转交 Synthesizer。
 * 返回 delegate 动作或 null（无可转交候选）。
 */
export function buildReserveAction(state) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  const pending = [...state.p].filter((id) => !state.s.has(id));
  if (pending.length === 0) return null;
  const batch = pending.slice(0, state.config.maxLeadForward);
  return makeAction('delegate', 'Synthesizer', {
    task: `verify synthesizability for ${batch.length} candidates`,
    artifactRefs: batch.map((id) => `candidate:${id}`),
  });
}

/**
 * 规划下一步动作。纯函数，不执行任何 IO。
 * 规则（改编自 MADDIE Orchestrator，非论文复现）：
 *  - 若 S 已达标或预算耗尽 -> null
 *  - 若处于收尾阶段 -> 优先把 P 转交 Synthesizer
 *  - 若刚调用过 worker 且尚未 process -> process 该 worker 产物
 *  - 否则：P 为空 -> HitIdentifier；P 非空且 S 不足 -> Synthesizer；
 *          否则 -> Evaluator 复核
 */
export function planPure(state) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  if (shouldStop(state)) return null;
  if (inReservePhase(state)) {
    const reserve = buildReserveAction(state);
    if (reserve) return reserve;
  }
  if (state.lastWorker !== null && state.lastActionKind === 'delegate') {
    const refs = state.pendingArtifacts.length > 0 ? state.pendingArtifacts : [`worker:${state.lastWorker}`];
    return makeAction('process', state.lastWorker, { artifactRefs: refs });
  }
  if (state.p.size === 0) {
    return makeAction('delegate', 'HitIdentifier', { task: 'generate candidate molecules for target' });
  }
  const unsynthesized = [...state.p].filter((id) => !state.s.has(id));
  if (unsynthesized.length > 0) {
    const batch = unsynthesized.slice(0, state.config.maxLeadForward);
    return makeAction('delegate', 'Synthesizer', {
      task: `verify synthesizability for ${batch.length} candidates`,
      artifactRefs: batch.map((id) => `candidate:${id}`),
    });
  }
  return makeAction('delegate', 'Evaluator', {
    task: 're-evaluate candidate pool',
    artifactRefs: [...state.p].slice(0, state.config.maxLeadForward).map((id) => `candidate:${id}`),
  });
}

// 兼容既有纯函数导出名。
export const planNextAction = planPure;
export const applyReport = applyReportToState;

/**
 * 记录动作已发出（更新 lastWorker/lastActionKind/pendingArtifacts）。
 */
export function recordActionToState(state, action) {
  validateAction(state, action);
  consumeAction(state);
  state.lastWorker = action.worker;
  state.lastActionKind = action.kind;
  state.pendingArtifacts = action.kind === 'delegate' ? [...action.artifactRefs] : [];
  return state;
}

// 兼容既有纯函数导出名。
export const recordAction = recordActionToState;

/**
 * 选择 LeadOptimizer 的优化目标：取失败次数最多的 2-3 个可优化属性。
 * failures: { propertyName: count }
 */
export function selectOptimizationTargets(failures, maxProperties) {
  if (!isPlainObject(failures)) throw new Error('failures must be an object');
  let max = DEFAULT_MAX_OPT_PROPS;
  if (maxProperties !== undefined) {
    max = assertPositiveInt(maxProperties, 'maxProperties');
    if (max > 3) {
      throw new Error('maxProperties must be <= 3 (paper: at most three properties at once)');
    }
  }
  for (const [k, v] of Object.entries(failures)) {
    if (!Number.isInteger(v) || v < 0) {
      throw new Error(`failure count for ${k} must be a non-negative integer`);
    }
  }
  const optimizable = new Set(WORKER_PROFILES.LeadOptimizer.optimizes);
  const entries = [];
  for (const [k, v] of Object.entries(failures)) {
    if (!optimizable.has(k)) continue;
    if (v > 0) entries.push([k, v]);
  }
  entries.sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
  return entries.slice(0, max).map(([k]) => k);
}

/**
 * 把优化目标转成方向性指令（decrease/increase）。
 */
export function describeOptimizationTargets(targets) {
  if (!Array.isArray(targets)) throw new Error('targets must be an array');
  const decrease = new Set(['hERG', 'DILI', 'ClinTox', 'Mutagenicity', 'Carcinogenicity', 'SAScore']);
  const increase = new Set(['QED', 'LogP']);
  return targets.map((t) => {
    if (decrease.has(t)) return `decrease ${t}`;
    if (increase.has(t)) return `increase ${t}`;
    throw new Error(`no direction known for property: ${String(t)}`);
  });
}

/** Mark a campaign stopped when S reached its target or the budget is spent. */
function markStopped(state) {
  if (state.finished) return false;
  if (targetReached(state)) {
    state.finished = true;
    state.finishReason = 'target-reached';
    return true;
  }
  if (remainingActions(state) === 0) {
    state.finished = true;
    state.finishReason = 'budget-exhausted';
    return true;
  }
  return false;
}

function campaignStopped(state) {
  return state.finished || targetReached(state) || remainingActions(state) === 0;
}

function sectionText(state) {
  const next = planPure(state);
  const nextText = next === null ? 'none' : `${next.kind} ${next.worker}`;
  return [
    `${SECTION_MARKER} orchestration`,
    `P: ${state.p.size}`,
    `S: ${state.s.size}`,
    `remaining actions: ${remainingActions(state)}`,
    `next action: ${nextText}`,
  ].join('\n');
}

function requireAgentSessionId(agent) {
  if (!isPlainObject(agent)) throw new Error('attach requires an Agent object');
  const id = agent.session && typeof agent.session.id === 'string'
    ? agent.session.id
    : typeof agent.id === 'string'
      ? agent.id
      : null;
  if (!id) throw new Error('attach requires an Agent with a session id');
  return id;
}

function requireAgentPrompt(agent) {
  const systemPrompt = agent.ctx && agent.ctx.systemPrompt;
  if (!systemPrompt || typeof systemPrompt.section !== 'function') {
    throw new Error('attach requires agent.ctx.systemPrompt.section');
  }
  return systemPrompt;
}

export class MaddieOrchestrator {
  #campaigns = new WeakSet();
  #attachments = new Map();
  #fallbackCampaign = null;

  createCampaign(config) {
    const state = createState(config);
    this.#campaigns.add(state);
    return state;
  }

  #requireCampaign(campaign) {
    if (!isPlainObject(campaign) || !this.#campaigns.has(campaign)) {
      throw new Error('unknown campaign: use createCampaign first');
    }
    return campaign;
  }

  #detach(entry, source) {
    if (entry.detached) return;
    entry.detached = true;
    if (this.#attachments.get(entry.sessionId) === entry) {
      this.#attachments.delete(entry.sessionId);
    }
    if (this.#fallbackCampaign === entry.campaign) {
      const remaining = [...this.#attachments.values()];
      this.#fallbackCampaign = remaining.length > 0
        ? remaining[remaining.length - 1].campaign
        : null;
    }
    for (const dispose of [entry.disposeEffect, entry.disposeSection]) {
      if (typeof dispose !== 'function') continue;
      try {
        dispose();
      } catch {
        // The owning scope may already be tearing down.
      }
    }
    entry.source = source;
  }

  #finishIfNeeded(campaign) {
    if (!markStopped(campaign)) return;
    for (const entry of [...this.#attachments.values()]) {
      if (entry.campaign === campaign) this.#detach(entry, 'stopped');
    }
    if (this.#fallbackCampaign === campaign) this.#fallbackCampaign = null;
  }

  #detachCampaign(campaign) {
    for (const entry of [...this.#attachments.values()]) {
      if (entry.campaign === campaign) this.#detach(entry, 'replaced');
    }
    if (this.#fallbackCampaign === campaign) this.#fallbackCampaign = null;
  }

  attach(agent, campaign) {
    const state = this.#requireCampaign(campaign);
    const sessionId = requireAgentSessionId(agent);
    const systemPrompt = requireAgentPrompt(agent);
    if (campaignStopped(state)) {
      throw new Error('cannot attach a campaign that already stopped');
    }
    const previous = this.#attachments.get(sessionId);
    if (previous) this.#detach(previous, 'replaced');

    const entry = {
      sessionId,
      campaign: state,
      detached: false,
      source: null,
      disposeSection: null,
      disposeEffect: null,
    };
    entry.disposeSection = systemPrompt.section({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      text: () => sectionText(state),
      interpolate: false,
    });
    this.#attachments.set(sessionId, entry);
    if (agent.ctx && typeof agent.ctx.effect === 'function') {
      entry.disposeEffect = agent.ctx.effect(() => () => this.#detach(entry, 'agent'));
    }
    this.#fallbackCampaign = state;
    return state;
  }

  inspect(campaign) {
    const state = this.#requireCampaign(campaign);
    const remaining = remainingActions(state);
    const target = targetReached(state);
    const finishReason = state.finishReason !== null
      ? state.finishReason
      : target
        ? 'target-reached'
        : remaining === 0
          ? 'budget-exhausted'
          : null;
    return Object.freeze({
      actionsUsed: state.actionsUsed,
      remainingActions: remaining,
      reservePhase: inReservePhase(state),
      p: Object.freeze([...state.p].sort()),
      s: Object.freeze([...state.s].sort()),
      targetReached: target,
      stopped: state.finished || target || remaining === 0,
      finishReason,
    });
  }

  planNextAction(campaign) {
    const state = this.#requireCampaign(campaign);
    const action = planPure(state);
    this.#finishIfNeeded(state);
    return action;
  }

  recordAction(campaign, action) {
    const state = this.#requireCampaign(campaign);
    if (campaignStopped(state)) {
      throw new Error('cannot record action: campaign already stopped');
    }
    recordActionToState(state, action);
    this.#finishIfNeeded(state);
    return state;
  }

  applyReport(campaign, report) {
    const state = this.#requireCampaign(campaign);
    applyReportToState(state, report);
    this.#finishIfNeeded(state);
    return state;
  }

  selectOptimizationTargets(failures, maxProperties) {
    return selectOptimizationTargets(failures, maxProperties);
  }

  describeOptimizationTargets(targets) {
    return describeOptimizationTargets(targets);
  }

  profiles() {
    return listWorkerProfiles();
  }

  detach(agent, source) {
    const sessionId = requireAgentSessionId(agent);
    const entry = this.#attachments.get(sessionId);
    if (entry) this.#detach(entry, source ?? 'manual');
    return entry !== undefined;
  }

  /** Internal read used by the global fallback section. */
  attachmentFor(sessionId) {
    return this.#attachments.get(sessionId);
  }

  /** Internal read used by the global fallback section. */
  fallbackCampaign() {
    return this.#fallbackCampaign;
  }

  /** Dispose every attachment; called when the plugin unloads. */
  dispose() {
    for (const entry of [...this.#attachments.values()]) this.#detach(entry, 'plugin');
    this.#fallbackCampaign = null;
  }
}

/**
 * Register the orchestration service and prompt sections. The native Agent loop
 * remains the only Agent factory; this plugin extends it rather than replacing it.
 */
export function apply(ctx) {
  const orchestrator = new MaddieOrchestrator();

  // Global fallback: per-agent assemblies are shadowed by the scoped section
  // registered in attach(); probe/style assemblies without a scope still read
  // the attached campaign instead of a stale constant.
  const globalSection = ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    interpolate: false,
    text: (context) => {
      const key = context && (context.agent || context.scope);
      const id = key && key.session && typeof key.session.id === 'string'
        ? key.session.id
        : key && typeof key.id === 'string'
          ? key.id
          : null;
      if (id !== null) {
        const entry = orchestrator.attachmentFor(id);
        return entry ? sectionText(entry.campaign) : '';
      }
      const campaign = orchestrator.fallbackCampaign();
      return campaign ? sectionText(campaign) : '';
    },
  });

  ctx.effect(() => () => {
    try {
      globalSection();
    } catch {
      // Already disposed with the loading scope.
    }
    orchestrator.dispose();
  });

  ctx.provide(SERVICE_NAME, orchestrator);
  return orchestrator;
}