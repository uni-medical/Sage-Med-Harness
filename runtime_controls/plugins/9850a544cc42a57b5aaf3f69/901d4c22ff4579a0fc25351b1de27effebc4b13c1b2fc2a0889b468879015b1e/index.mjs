// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'cacm-protocol-loop';
export const inject = ['agents', 'systemPrompt'];

const PREFIX = 'cacmProtocolLoop';
const DEFAULT_BUDGETS = Object.freeze({
  Kd: 4,
  Wd: 3,
  Kc: 3,
  Bs: 1400,
  Bd: 1800,
  Bc: 1200,
});
const COMPARATORS = new Set(['>=', '>', '<=', '<']);
const AGGREGATIONS = new Set(['cardinality', 'min', 'max', 'mean', 'sum', 'value']);

function fail(message) {
  throw new Error(`[${PREFIX}] ${message}`);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeRequirement(req, index) {
  if (!req || typeof req !== 'object') fail(`requirement[${index}] must be an object`);
  const { metric, aggregation, comparator, threshold } = req;
  if (typeof metric !== 'string' || metric.length === 0) fail(`requirement[${index}].metric must be a non-empty string`);
  if (!AGGREGATIONS.has(aggregation)) fail(`requirement[${index}].aggregation must be one of ${[...AGGREGATIONS].join(',')}`);
  if (!COMPARATORS.has(comparator)) fail(`requirement[${index}].comparator must be one of ${[...COMPARATORS].join(',')}`);
  if (!isFiniteNumber(threshold)) fail(`requirement[${index}].threshold must be a finite number`);
  return Object.freeze({ metric, aggregation, comparator, threshold });
}

export function normalizeRequirements(requirements) {
  if (!Array.isArray(requirements) || requirements.length === 0) fail('requirements must be a non-empty array');
  return Object.freeze(requirements.map(normalizeRequirement));
}

function normalizeBudgets(budgets) {
  const merged = { ...DEFAULT_BUDGETS, ...(budgets || {}) };
  for (const key of ['Kd', 'Wd', 'Kc']) {
    if (!Number.isInteger(merged[key]) || merged[key] < 0) fail(`budgets.${key} must be a non-negative integer`);
  }
  for (const key of ['Bs', 'Bd', 'Bc']) {
    if (!Number.isInteger(merged[key]) || merged[key] < 0) fail(`budgets.${key} must be a non-negative integer`);
  }
  return Object.freeze({ ...merged });
}

function aggregate(aggregation, values, candidateCount) {
  if (aggregation === 'cardinality') {
    if (!Number.isInteger(candidateCount) || candidateCount < 0) fail('cardinality requires a candidate set size');
    return candidateCount;
  }
  if (values.length === 0) return null;
  if (aggregation === 'value') {
    if (values.length !== 1) fail('aggregation "value" requires exactly one candidate value');
    return values[0];
  }
  if (aggregation === 'min') return Math.min(...values);
  if (aggregation === 'max') return Math.max(...values);
  if (aggregation === 'sum') return values.reduce((a, b) => a + b, 0);
  if (aggregation === 'mean') return values.reduce((a, b) => a + b, 0) / values.length;
  fail(`unsupported aggregation ${aggregation}`);
}

function satisfies(comparator, observation, threshold) {
  if (comparator === '>=') return observation >= threshold;
  if (comparator === '>') return observation > threshold;
  if (comparator === '<=') return observation <= threshold;
  if (comparator === '<') return observation < threshold;
  fail(`unsupported comparator ${comparator}`);
  return false;
}

function signedResidual(comparator, observation, threshold) {
  if (comparator === '>=' || comparator === '>') return observation - threshold;
  return threshold - observation;
}

function collectMetricValues(candidates, metric) {
  if (!Array.isArray(candidates)) fail('candidates must be an array');
  const values = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (!candidate || typeof candidate !== 'object') fail(`candidates[${i}] must be an object`);
    const metrics = candidate.metrics;
    if (!metrics || typeof metrics !== 'object') fail(`candidates[${i}].metrics must be an object`);
    const value = metrics[metric];
    if (value === undefined) continue;
    if (!isFiniteNumber(value)) fail(`candidates[${i}].metrics.${metric} must be a finite number`);
    values.push(value);
  }
  return values;
}

export function auditCandidateSet(candidates, requirements) {
  const reqs = normalizeRequirements(requirements);
  if (!Array.isArray(candidates)) fail('candidates must be an array');
  const observations = [];
  const residuals = [];
  const violated = [];
  for (let i = 0; i < reqs.length; i += 1) {
    const req = reqs[i];
    const values = collectMetricValues(candidates, req.metric);
    const observation = aggregate(req.aggregation, values, candidates.length);
    const ok = observation !== null && satisfies(req.comparator, observation, req.threshold);
    const residual = observation === null ? null : signedResidual(req.comparator, observation, req.threshold);
    observations.push({ metric: req.metric, aggregation: req.aggregation, comparator: req.comparator, threshold: req.threshold, observation, residual, satisfied: ok });
    residuals.push(residual);
    if (!ok) violated.push({ index: i, metric: req.metric, comparator: req.comparator, threshold: req.threshold, observation, residual });
  }
  return Object.freeze({
    passed: violated.length === 0,
    observations: Object.freeze(observations),
    residuals: Object.freeze(residuals),
    violated: Object.freeze(violated),
  });
}

export function dominantFailure(auditResult) {
  if (!auditResult || typeof auditResult !== 'object') fail('auditResult must be an object');
  if (auditResult.passed) return null;
  const violated = auditResult.violated;
  if (!Array.isArray(violated) || violated.length === 0) fail('auditResult.violated must be a non-empty array when not passed');
  let best = null;
  for (const item of violated) {
    const severity = item.residual === null ? Number.POSITIVE_INFINITY : Math.abs(item.residual);
    if (best === null || severity > best.severity) best = { ...item, severity };
  }
  return Object.freeze({ metric: best.metric, severity: best.severity, residual: best.residual, comparator: best.comparator, threshold: best.threshold, observation: best.observation });
}

function truncate(text, budget) {
  if (typeof text !== 'string') fail('text must be a string');
  if (!Number.isInteger(budget) || budget < 0) fail('budget must be a non-negative integer');
  if (text.length <= budget) return text;
  if (budget === 0) return '';
  return text.slice(0, budget);
}

function formatStatic(staticMemory, budget) {
  const lines = ['[static]'];
  if (staticMemory.target) lines.push(`target: ${staticMemory.target}`);
  if (staticMemory.pocket) lines.push(`pocket: ${staticMemory.pocket}`);
  for (const req of staticMemory.requirements) {
    lines.push(`req: ${req.metric} ${req.aggregation} ${req.comparator} ${req.threshold}`);
  }
  return truncate(lines.join('\n'), budget);
}

function formatDynamic(pools, actions, budget) {
  const lines = ['[dynamic]'];
  for (const pool of pools) {
    lines.push(`pool#${pool.iteration} size=${pool.size} score=${pool.score.toFixed(4)}`);
  }
  for (const action of actions) {
    lines.push(`action#${action.iteration} ${action.type}->${action.outcome}`);
  }
  return truncate(lines.join('\n'), budget);
}

function formatCorrective(records, budget) {
  const lines = ['[corrective]'];
  for (const record of records) {
    lines.push(`iter#${record.iteration} family=${record.family} sev=${record.severity.toFixed(2)} bias=${record.bias}`);
    lines.push(` failed: ${record.failed.join(',')}`);
    lines.push(` hint: ${record.hint}`);
  }
  return truncate(lines.join('\n'), budget);
}

function selectTop(entries, limit, scoreOf) {
  if (!Number.isInteger(limit) || limit < 0) fail('limit must be a non-negative integer');
  const ranked = entries.map((entry, index) => ({ entry, index, score: scoreOf(entry) }));
  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.index - a.index;
  });
  return ranked.slice(0, limit).map((item) => item.entry);
}

export function compressMemory(state, budgets) {
  if (!state || typeof state !== 'object') fail('state must be an object');
  const b = normalizeBudgets(budgets);
  const pools = selectTop(state.pools || [], b.Kd, (pool) => pool.score);
  const actions = (state.actions || []).slice(-b.Wd);
  const records = selectTop(state.corrective || [], b.Kc, (record) => record.severity);
  const staticText = formatStatic(state.static, b.Bs);
  const dynamicText = formatDynamic(pools, actions, b.Bd);
  const correctiveText = formatCorrective(records, b.Bc);
  return Object.freeze({
    staticText,
    dynamicText,
    correctiveText,
    text: `${staticText}\n${dynamicText}\n${correctiveText}`,
    lengths: Object.freeze({ static: staticText.length, dynamic: dynamicText.length, corrective: correctiveText.length }),
  });
}

export function createLoopState({ target, pocket, requirements }) {
  const reqs = normalizeRequirements(requirements);
  return {
    static: { target: target ?? null, pocket: pocket ?? null, requirements: reqs },
    pools: [],
    actions: [],
    corrective: [],
    iteration: 0,
  };
}

export function recordIteration(state, { actionType, outcome, candidates, score, diagnosis }) {
  if (!state || typeof state !== 'object') fail('state must be an object');
  if (typeof actionType !== 'string' || actionType.length === 0) fail('actionType must be a non-empty string');
  if (!Array.isArray(candidates)) fail('candidates must be an array');
  const iteration = state.iteration;
  const audit = auditCandidateSet(candidates, state.static.requirements);
  state.actions.push({ iteration, type: actionType, outcome: outcome ?? 'unknown' });
  state.pools.push({ iteration, size: candidates.length, score: isFiniteNumber(score) ? score : 0 });
  if (!audit.passed) {
    const dominant = dominantFailure(audit);
    const record = diagnosis && typeof diagnosis === 'object'
      ? {
          iteration,
          family: typeof diagnosis.family === 'string' ? diagnosis.family : dominant.metric,
          severity: isFiniteNumber(diagnosis.severity) ? diagnosis.severity : dominant.severity,
          bias: typeof diagnosis.bias === 'string' ? diagnosis.bias : 'repair',
          hint: typeof diagnosis.hint === 'string' ? diagnosis.hint : `improve ${dominant.metric}`,
          failed: Array.isArray(diagnosis.failed) ? diagnosis.failed.slice() : audit.violated.map((v) => v.metric),
        }
      : {
          iteration,
          family: dominant.metric,
          severity: dominant.severity,
          bias: 'repair',
          hint: `improve ${dominant.metric} (${dominant.comparator} ${dominant.threshold})`,
          failed: audit.violated.map((v) => v.metric),
        };
    state.corrective.push(record);
  }
  state.iteration += 1;
  return Object.freeze({ audit, terminated: audit.passed });
}

export function createProtocolLoop({ requirements, budgets, planner, executor, diagnoser, maxIterations = 10 }) {
  const reqs = normalizeRequirements(requirements);
  const b = normalizeBudgets(budgets);
  if (typeof planner !== 'function') fail('planner must be a function');
  if (typeof executor !== 'function') fail('executor must be a function');
  if (!Number.isInteger(maxIterations) || maxIterations < 1) fail('maxIterations must be a positive integer');

  return async function runLoop({ target, pocket, signal } = {}) {
    const state = createLoopState({ target, pocket, requirements: reqs });
    const history = [];
    for (let step = 0; step < maxIterations; step += 1) {
      if (signal && signal.aborted) return Object.freeze({ status: 'cancelled', state, history: Object.freeze(history) });
      const memory = compressMemory(state, b);
      const decision = await planner({ memory, state, iteration: step });
      if (!decision || typeof decision.type !== 'string') fail('planner must return { type, input }');
      const result = await executor({ action: decision, state, iteration: step });
      if (!result || !Array.isArray(result.candidates)) fail('executor must return { candidates, outcome?, score? }');
      // The controller audits the returned set itself; an executor-provided
      // auditPassed flag never decides whether correction runs.
      const preliminary = auditCandidateSet(result.candidates, reqs);
      const diagnosis = !preliminary.passed && typeof diagnoser === 'function'
        ? await diagnoser({ state, candidates: result.candidates, iteration: step, audit: preliminary })
        : null;
      const outcome = recordIteration(state, {
        actionType: decision.type,
        outcome: result.outcome,
        candidates: result.candidates,
        score: result.score,
        diagnosis,
      });
      history.push(Object.freeze({ iteration: step, action: decision.type, passed: outcome.audit.passed, violated: outcome.audit.violated.map((v) => v.metric) }));
      if (outcome.terminated) {
        return Object.freeze({ status: 'satisfied', state, history: Object.freeze(history), finalMemory: compressMemory(state, b) });
      }
    }
    return Object.freeze({ status: 'exhausted', state, history: Object.freeze(history), finalMemory: compressMemory(state, b) });
  };
}

const ACTION_PATTERN = /ACTION\s*[:=]\s*(Generate|Optimize|Code|Screen)/i;

// The bounded channels are model-visible through the per-turn system prompt:
// DSH keeps only the current rendered system prompt in the request history, so
// Kd/Wd/Kc bound what the planner actually sees instead of accumulating every
// historical snapshot in the growing user-turn transcript.
const ACTIVE_PLANNER_MEMORY = new Map();
const PLANNER_PROTOCOL = 'Reply with one ACTION: Generate|Optimize|Code|Screen.';
const SECTION_INSTALLED = new WeakSet();

function plannerMemorySection(context) {
  const agent = context && context.agent;
  const agentId = agent && typeof agent.id === 'string' ? agent.id : undefined;
  const memory = agentId && ACTIVE_PLANNER_MEMORY.has(agentId) ? ACTIVE_PLANNER_MEMORY.get(agentId) : '';
  return typeof memory === 'string' && memory !== '' ? `${PLANNER_PROTOCOL}\n${memory}` : '';
}

function ensurePlannerMemorySection(ctx) {
  if (!ctx || SECTION_INSTALLED.has(ctx)) return;
  const systemPrompt = ctx.systemPrompt;
  if (!systemPrompt || typeof systemPrompt.section !== 'function') return;
  SECTION_INSTALLED.add(ctx);
  systemPrompt.section({
    name: `${PREFIX}:planner-memory`,
    order: 9500,
    interpolate: false,
    text: plannerMemorySection,
  });
}

function renderPlannerTurn(iteration) {
  return `CACM turn ${iteration + 1}: next ACTION line.`;
}

function parseAction(reply) {
  const match = typeof reply === 'string' ? ACTION_PATTERN.exec(reply) : null;
  return match ? match[1] : 'Generate';
}

function settleAgent(agent, timeoutMs) {
  let timer;
  return Promise.race([
    Promise.resolve(agent.whenIdle()),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`[${PREFIX}] Agent turn did not settle within ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Collect the assistant text a driven turn publishes; never fabricates session events. */
function watchAssistantText(ctx, agent) {
  const replies = [];
  const agentId = agent && agent.id;
  const sessionId = agent && agent.session && typeof agent.session.id === 'string' ? agent.session.id : agentId;
  const listener = (session, event) => {
    if (!session) return;
    if (session.id !== sessionId && session.id !== agentId) return;
    if (!event || event.type !== 'assistant/message') return;
    const content = event.data && event.data.message && event.data.message.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) replies.push(block.text);
    }
  };
  const off = ctx && typeof ctx.on === 'function' ? ctx.on('session/event', listener, { global: true }) : undefined;
  return {
    replies,
    stop() {
      if (typeof off === 'function') off();
    },
  };
}

/**
 * Host-driving entry: runs each declared protocol iteration as a real Agent
 * turn (followup + whenIdle), audits the executor's candidate set itself, and
 * stops driving turns the moment the protocol is satisfied.
 */
export function createAgentDriver(ctx) {
  return async function runAgentLoop({
    agent,
    requirements,
    target,
    pocket,
    executor,
    diagnoser,
    budgets,
    maxIterations = 10,
    signal,
    timeoutMs = 30000,
  } = {}) {
    if (!agent || typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function') {
      fail('agent with followup() and whenIdle() is required to drive real DSH turns');
    }
    if (typeof executor !== 'function') fail('executor must be a function');
    const reqs = normalizeRequirements(requirements);
    const b = normalizeBudgets(budgets);
    if (!Number.isInteger(maxIterations) || maxIterations < 1) fail('maxIterations must be a positive integer');
    if (!isFiniteNumber(timeoutMs) || timeoutMs < 1) fail('timeoutMs must be a positive number');

    const state = createLoopState({ target, pocket, requirements: reqs });
    const history = [];
    const collector = watchAssistantText(ctx, agent);
    ensurePlannerMemorySection(ctx);
    const finish = (status) => Object.freeze({ status, state, history: Object.freeze(history), finalMemory: compressMemory(state, b) });
    try {
      for (let step = 0; step < maxIterations; step += 1) {
        if (signal && signal.aborted) return finish('cancelled');
        const memory = compressMemory(state, b);
        ACTIVE_PLANNER_MEMORY.set(agent.id, memory.text);
        const turnText = renderPlannerTurn(step);
        const start = collector.replies.length;
        agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: turnText }],
          source: { kind: 'user' },
        });
        await settleAgent(agent, timeoutMs);
        if (collector.replies.length === start) {
          // whenIdle() can observe the queue before the turn's assistant append lands.
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (agent.status && agent.status !== 'idle') await settleAgent(agent, timeoutMs);
        }
        const actionType = parseAction(collector.replies.slice(start).join('\n'));
        const result = await executor({ action: { type: actionType, input: turnText }, state, iteration: step });
        if (!result || !Array.isArray(result.candidates)) fail('executor must return { candidates, outcome?, score? }');
        // The controller audits the candidate set itself; executor hints never pass the gate.
        const preliminary = auditCandidateSet(result.candidates, reqs);
        const diagnosis = !preliminary.passed && typeof diagnoser === 'function'
          ? await diagnoser({ state, candidates: result.candidates, iteration: step, audit: preliminary })
          : null;
        const outcome = recordIteration(state, {
          actionType,
          outcome: result.outcome,
          candidates: result.candidates,
          score: result.score,
          diagnosis,
        });
        history.push(Object.freeze({ iteration: step, action: actionType, passed: outcome.audit.passed, violated: outcome.audit.violated.map((v) => v.metric) }));
        if (outcome.terminated) return finish('satisfied');
        if (signal && signal.aborted) return finish('cancelled');
      }
      return finish('exhausted');
    } finally {
      ACTIVE_PLANNER_MEMORY.delete(agent.id);
      collector.stop();
    }
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') fail('ctx is required');
  const service = {
    id: `${PREFIX}-${randomUUID()}`,
    audit: auditCandidateSet,
    dominantFailure,
    compress: compressMemory,
    createLoop: createProtocolLoop,
    createState: createLoopState,
    recordIteration,
    runAgentLoop: createAgentDriver(ctx),
    budgets: normalizeBudgets(config.budgets),
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}`, service);
  }
  ensurePlannerMemorySection(ctx);
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {});
  }
  return service;
}

export default { name, inject, apply };
