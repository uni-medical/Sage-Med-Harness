// LOCKED: false
// LOCKED: false
// DeepEvidence-style orchestration as a uniquely named DSH service extension.
// This plugin never replaces the host AgentFactory: the native agent loop stays
// intact, and the caller injects the orchestration prompt into a real agent via
// the exported `applyToAgent(agent, state)` method.
import { randomUUID } from 'node:crypto';

export const name = 'deepevidence-orchestration';
export const inject = [];

const SERVICE_NAME = 'deepevidence.orchestration.service';
const MAX_SUMMARY_LINES = 10;
const DEFAULT_TOTAL_BUDGET = 24;
const DEFAULT_AGENT_BUDGET = 12;
const SUBAGENT_MODES = ['bfrs', 'dfrs'];
const ID_PATTERNS = {
  // PubTator entity identifiers, including the conventional leading "@".
  pubtator: /^@?(GENE|DISEASE|CHEMICAL|VARIANT|SPECIES|CELLLINE)_[A-Za-z0-9_.:\-]+$/,
  umls: /^C\d{7}$/,
  pmid: /^PMID:\d+$/,
};

/* ------------------------------------------------------------------ */
/* Pure logic: plan checklist state machine                           */
/* ------------------------------------------------------------------ */

export function createPlan(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new TypeError('createPlan: steps must be a non-empty array of strings');
  }
  return steps.map((text, index) => {
    if (typeof text !== 'string' || text.trim() === '') {
      throw new TypeError(`createPlan: step ${index} must be a non-empty string`);
    }
    return { index, text: text.trim(), status: 'pending', note: null };
  });
}

export function markStep(plan, index, status, note) {
  if (!Array.isArray(plan)) throw new TypeError('markStep: plan must be an array');
  if (!Number.isInteger(index) || index < 0 || index >= plan.length) {
    throw new RangeError(`markStep: index ${index} out of range`);
  }
  if (status !== 'done' && status !== 'failed') {
    throw new TypeError(`markStep: invalid status ${status}`);
  }
  if (status === 'failed' && (typeof note !== 'string' || note.trim() === '')) {
    throw new TypeError('markStep: failed step requires a non-empty note');
  }
  return plan.map((step, i) =>
    i === index ? { ...step, status, note: status === 'failed' ? note.trim() : null } : step,
  );
}

export function renderPlan(plan) {
  if (!Array.isArray(plan)) throw new TypeError('renderPlan: plan must be an array');
  const glyph = { pending: '[ ]', done: '[v]', failed: '[x]' };
  return plan
    .map((step) => {
      if (!step || typeof step.text !== 'string' || !glyph[step.status]) {
        throw new TypeError('renderPlan: malformed plan step');
      }
      const head = `${step.index + 1}. ${glyph[step.status]} ${step.text}`;
      return step.status === 'failed' ? `${head} (failed because ${step.note})` : head;
    })
    .join('\n');
}

export function planProgress(plan) {
  if (!Array.isArray(plan)) throw new TypeError('planProgress: plan must be an array');
  const total = plan.length;
  const done = plan.filter((s) => s.status === 'done').length;
  const failed = plan.filter((s) => s.status === 'failed').length;
  return { total, done, failed, pending: total - done - failed, complete: done + failed === total };
}

/**
 * Stop criterion. A completed/failed-out plan is always terminal. A fresh plan
 * with no tool call is `no-tool-call`. Once earlier steps have been resolved and
 * only the final synthesis step remains, a no-tool-call step is the legitimate
 * terminal synthesis pass, so the plan is reported complete. This preserves the
 * paper's "the final step may answer without another tool call" behavior while
 * still stopping a run that never issued a tool call at all.
 */
export function shouldStop(plan, toolCallsThisStep) {
  if (!Array.isArray(plan)) throw new TypeError('shouldStop: plan must be an array');
  if (!Number.isInteger(toolCallsThisStep) || toolCallsThisStep < 0) {
    throw new TypeError('shouldStop: toolCallsThisStep must be a non-negative integer');
  }
  const progress = planProgress(plan);
  if (progress.complete) return { stop: true, reason: 'plan-complete' };
  if (toolCallsThisStep === 0) {
    const lastStep = plan[plan.length - 1];
    const onlyFinalSynthesisPending =
      progress.pending === 1 &&
      progress.done + progress.failed > 0 &&
      lastStep &&
      lastStep.status === 'pending';
    if (onlyFinalSynthesisPending) return { stop: true, reason: 'plan-complete' };
    return { stop: true, reason: 'no-tool-call' };
  }
  return { stop: false, reason: null };
}

/* ------------------------------------------------------------------ */
/* Pure logic: search budget ledger                                   */
/* ------------------------------------------------------------------ */

export function createBudget({ total, perAgent } = {}) {
  if (!Number.isInteger(total) || total <= 0) {
    throw new TypeError('createBudget: total must be a positive integer');
  }
  const agents = perAgent ?? {};
  if (typeof agents !== 'object' || agents === null || Array.isArray(agents)) {
    throw new TypeError('createBudget: perAgent must be a plain object');
  }
  const ledger = {};
  for (const [agentId, cap] of Object.entries(agents)) {
    if (agentId === '') throw new TypeError('createBudget: agent id must be non-empty');
    if (!Number.isInteger(cap) || cap < 0) {
      throw new TypeError(`createBudget: cap for ${agentId} must be a non-negative integer`);
    }
    ledger[agentId] = { cap, used: 0 };
  }
  return { total, used: 0, ledger };
}

export function chargeBudget(budget, agentId, amount = 1) {
  assertBudget(budget, 'chargeBudget');
  if (typeof agentId !== 'string' || agentId === '') {
    throw new TypeError('chargeBudget: agentId must be a non-empty string');
  }
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new TypeError('chargeBudget: amount must be a positive integer');
  }
  // Total exhaustion wins over an individual agent quota: an agent that would
  // overrun both limits must report the shared ledger as the blocking reason.
  if (budget.used + amount > budget.total) {
    return { ok: false, reason: 'total-exhausted', budget };
  }
  const slot = budget.ledger[agentId];
  if (!slot || slot.used + amount > slot.cap) {
    return { ok: false, reason: 'agent-exhausted', budget };
  }
  const nextLedger = { ...budget.ledger, [agentId]: { cap: slot.cap, used: slot.used + amount } };
  return {
    ok: true,
    reason: null,
    budget: { ...budget, used: budget.used + amount, ledger: nextLedger },
  };
}

export function remainingBudget(budget, agentId) {
  assertBudget(budget, 'remainingBudget');
  const totalLeft = budget.total - budget.used;
  if (agentId === undefined) return totalLeft;
  const slot = budget.ledger[agentId];
  if (!slot) return totalLeft;
  return Math.min(totalLeft, slot.cap - slot.used);
}

function assertBudget(budget, label) {
  if (!budget || typeof budget !== 'object') {
    throw new TypeError(`${label}: budget required`);
  }
  if (!Number.isInteger(budget.total) || budget.total <= 0) {
    throw new TypeError(`${label}: budget.total must be a positive integer`);
  }
  if (!Number.isInteger(budget.used) || budget.used < 0) {
    throw new TypeError(`${label}: budget.used must be a non-negative integer`);
  }
  if (!budget.ledger || typeof budget.ledger !== 'object' || Array.isArray(budget.ledger)) {
    throw new TypeError(`${label}: budget.ledger must be an object`);
  }
  for (const [agentId, slot] of Object.entries(budget.ledger)) {
    if (!slot || !Number.isInteger(slot.cap) || slot.cap < 0 || !Number.isInteger(slot.used) || slot.used < 0) {
      throw new TypeError(`${label}: malformed ledger entry for ${agentId}`);
    }
  }
}

function cloneBudget(budget, label) {
  assertBudget(budget, label);
  const ledger = {};
  for (const [agentId, slot] of Object.entries(budget.ledger)) {
    ledger[agentId] = { cap: slot.cap, used: slot.used };
  }
  return { total: budget.total, used: budget.used, ledger };
}

function normalizeDefaultBudget(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError('apply: defaultBudget must be an object');
  }
  // createBudget validates and copies the per-agent caps.
  return createBudget(spec);
}

/* ------------------------------------------------------------------ */
/* Pure logic: subagent task descriptor                               */
/* ------------------------------------------------------------------ */

export function isStandardIdentifier(value) {
  if (typeof value !== 'string') return false;
  return ID_PATTERNS.pubtator.test(value) || ID_PATTERNS.umls.test(value) || ID_PATTERNS.pmid.test(value);
}

export function buildSubagentTask({ mode, entities, identifiers, knowledgeBases, actionBudget } = {}) {
  if (!SUBAGENT_MODES.includes(mode)) {
    throw new TypeError(`buildSubagentTask: mode must be one of ${SUBAGENT_MODES.join(', ')}`);
  }
  if (!Array.isArray(entities) || entities.length === 0) {
    throw new TypeError('buildSubagentTask: entities must be a non-empty array');
  }
  for (const entity of entities) {
    if (typeof entity !== 'string' || entity.trim() === '') {
      throw new TypeError('buildSubagentTask: each entity must be a non-empty string');
    }
  }
  if (!Array.isArray(knowledgeBases) || knowledgeBases.length === 0) {
    throw new TypeError('buildSubagentTask: knowledgeBases must be a non-empty array');
  }
  for (const knowledgeBase of knowledgeBases) {
    if (typeof knowledgeBase !== 'string' || knowledgeBase.trim() === '') {
      throw new TypeError('buildSubagentTask: each knowledge base must be a non-empty string');
    }
  }
  if (!Number.isInteger(actionBudget) || actionBudget <= 0) {
    throw new TypeError('buildSubagentTask: actionBudget must be a positive integer');
  }
  const ids = identifiers ?? [];
  if (!Array.isArray(ids)) throw new TypeError('buildSubagentTask: identifiers must be an array');
  for (const id of ids) {
    if (typeof id !== 'string' || !isStandardIdentifier(id)) {
      throw new TypeError(`buildSubagentTask: unsupported identifier ${id}`);
    }
  }
  return {
    mode,
    entities: entities.map((entity) => entity.trim()),
    identifiers: ids.slice(),
    knowledgeBases: knowledgeBases.map((knowledgeBase) => knowledgeBase.trim()),
    actionBudget,
  };
}

export function describeSubagentTask(task) {
  if (!task || typeof task !== 'object') throw new TypeError('describeSubagentTask: task required');
  if (!SUBAGENT_MODES.includes(task.mode)) {
    throw new TypeError('describeSubagentTask: invalid task mode');
  }
  const label = task.mode === 'bfrs' ? 'Breadth-First ReSearch' : 'Depth-First ReSearch';
  const ids = Array.isArray(task.identifiers) && task.identifiers.length ? task.identifiers.join(', ') : 'none';
  return [
    `${label} subagent`,
    `entities: ${task.entities.join(', ')}`,
    `identifiers: ${ids}`,
    `knowledge bases: ${task.knowledgeBases.join(', ')}`,
    `action budget: ${task.actionBudget}`,
  ].join('\n');
}

/* ------------------------------------------------------------------ */
/* Pure logic: bounded subagent summary                               */
/* ------------------------------------------------------------------ */

export function formatSubagentSummary({ files, findings } = {}) {
  if (!Array.isArray(files)) throw new TypeError('formatSubagentSummary: files must be an array');
  if (!Array.isArray(findings) || findings.length === 0) {
    throw new TypeError('formatSubagentSummary: findings must be a non-empty array');
  }
  const fileLines = files.map((file) => {
    if (!file || typeof file.path !== 'string' || typeof file.description !== 'string') {
      throw new TypeError('formatSubagentSummary: each file needs path and description');
    }
    return `- ${file.path}: ${file.description}`;
  });
  const lines = [
    '# Files saved:',
    ...(fileLines.length ? fileLines : ['- none']),
    '',
    'Main findings:',
    ...findings.map((finding) => String(finding)),
  ];
  if (lines.length > MAX_SUMMARY_LINES) {
    throw new RangeError(`formatSubagentSummary: summary exceeds ${MAX_SUMMARY_LINES} lines`);
  }
  return lines.join('\n');
}

export function parseSubagentSummary(text) {
  if (typeof text !== 'string') throw new TypeError('parseSubagentSummary: text must be a string');
  const lines = text.split('\n').map((line) => line.trimEnd());
  if (lines.length > MAX_SUMMARY_LINES) {
    throw new RangeError(`parseSubagentSummary: summary exceeds ${MAX_SUMMARY_LINES} lines`);
  }
  const filesHeader = lines.findIndex((line) => line.trim() === '# Files saved:');
  const findingsHeader = lines.findIndex((line) => line.trim() === 'Main findings:');
  if (filesHeader === -1 || findingsHeader === -1 || findingsHeader < filesHeader) {
    throw new TypeError('parseSubagentSummary: missing required headers');
  }
  const files = [];
  for (const line of lines.slice(filesHeader + 1, findingsHeader)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '- none') continue;
    const match = /^-\s+(.+?):\s+(.+)$/.exec(trimmed);
    if (!match) throw new TypeError(`parseSubagentSummary: malformed file line ${trimmed}`);
    files.push({ path: match[1], description: match[2] });
  }
  const findings = lines
    .slice(findingsHeader + 1)
    .map((line) => line.trim())
    .filter(Boolean);
  if (findings.length === 0) throw new TypeError('parseSubagentSummary: no findings');
  return { files, findings };
}

/* ------------------------------------------------------------------ */
/* Orchestration state                                                */
/* ------------------------------------------------------------------ */

export function createOrchestrationState({ query, steps, budget } = {}) {
  if (typeof query !== 'string' || query.trim() === '') {
    throw new TypeError('createOrchestrationState: query must be a non-empty string');
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new TypeError('createOrchestrationState: steps must be a non-empty array');
  }
  const stateBudget =
    budget === undefined
      ? createBudget({ total: DEFAULT_TOTAL_BUDGET, perAgent: { bfrs: DEFAULT_AGENT_BUDGET, dfrs: DEFAULT_AGENT_BUDGET } })
      : cloneBudget(budget, 'createOrchestrationState');
  return {
    query: query.trim(),
    plan: createPlan(steps),
    budget: stateBudget,
    evidence: { nodes: [], edges: [] },
    subagentRuns: [],
  };
}

export function recordSubagentRun(state, task, summary) {
  if (!state || typeof state !== 'object') throw new TypeError('recordSubagentRun: state required');
  if (!task || typeof task !== 'object') throw new TypeError('recordSubagentRun: task required');
  if (!SUBAGENT_MODES.includes(task.mode)) {
    throw new TypeError('recordSubagentRun: task.mode must be bfrs or dfrs');
  }
  if (!Number.isInteger(task.actionBudget) || task.actionBudget <= 0) {
    throw new TypeError('recordSubagentRun: task.actionBudget must be a positive integer');
  }
  if (!Array.isArray(state.subagentRuns)) {
    throw new TypeError('recordSubagentRun: state.subagentRuns must be an array');
  }
  const parsedSummary = parseSubagentSummary(summary);
  const charged = chargeBudget(state.budget, task.mode, task.actionBudget);
  if (!charged.ok) {
    return { ok: false, reason: charged.reason, state };
  }
  const run = { id: randomUUID(), mode: task.mode, task, summary: parsedSummary };
  return {
    ok: true,
    reason: null,
    state: {
      ...state,
      budget: charged.budget,
      subagentRuns: [...state.subagentRuns, run],
    },
  };
}

export function addEvidence(state, { nodes = [], edges = [] } = {}) {
  if (!state || typeof state !== 'object') throw new TypeError('addEvidence: state required');
  if (!Array.isArray(nodes)) throw new TypeError('addEvidence: nodes must be an array');
  if (!Array.isArray(edges)) throw new TypeError('addEvidence: edges must be an array');
  const current = state.evidence ?? { nodes: [], edges: [] };
  if (!Array.isArray(current.nodes) || !Array.isArray(current.edges)) {
    throw new TypeError('addEvidence: malformed evidence graph');
  }
  const seen = new Set(current.nodes.map((node) => node.id));
  const nextNodes = current.nodes.slice();
  for (const node of nodes) {
    if (!node || typeof node.id !== 'string' || node.id === '') {
      throw new TypeError('addEvidence: node requires a non-empty id');
    }
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    nextNodes.push({ ...node });
  }
  const nextEdges = current.edges.slice();
  for (const edge of edges) {
    if (
      !edge ||
      typeof edge.from !== 'string' ||
      edge.from === '' ||
      typeof edge.to !== 'string' ||
      edge.to === '' ||
      typeof edge.relation !== 'string'
    ) {
      throw new TypeError('addEvidence: edge requires from, to and relation');
    }
    if (!seen.has(edge.from) || !seen.has(edge.to)) {
      throw new TypeError(`addEvidence: edge ${edge.from}->${edge.to} references unknown node`);
    }
    nextEdges.push({ ...edge });
  }
  return { ...state, evidence: { nodes: nextNodes, edges: nextEdges } };
}

export function renderOrchestrationPrompt(state) {
  if (!state || typeof state !== 'object') throw new TypeError('renderOrchestrationPrompt: state required');
  const progress = planProgress(state.plan);
  return [
    'You are the DeepEvidence-style orchestrator for biomedical knowledge-graph research.',
    'Maintain the plan checklist below and update it after every step.',
    renderPlan(state.plan),
    `Progress: ${progress.done}/${progress.total} done, ${progress.failed} failed.`,
    `Search budget remaining: ${remainingBudget(state.budget)} actions.`,
    'Every step must issue at least one tool call unless it is the final step; otherwise the run stops.',
    'Delegate to the BFRS subagent for broad first-hop surveys across knowledge bases and to the DFRS subagent for multi-hop citation and relation tracing.',
    'Record retrieved entities, relations and provenance in the evidence graph before finalizing.',
  ].join('\n');
}

/* ------------------------------------------------------------------ */
/* DSH plugin entry                                                   */
/* ------------------------------------------------------------------ */

/**
 * Inject the current orchestration state into a real native agent as one valid
 * user-role context message. Injection errors propagate to the caller; nothing
 * is injected automatically when the agent is created.
 */
export function applyToAgent(agent, state) {
  if (!agent || typeof agent.inject !== 'function') {
    throw new TypeError('applyToAgent: agent.inject is required');
  }
  const text = renderOrchestrationPrompt(state);
  agent.inject({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });
}

export function createService(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('createService: config must be an object');
  }
  const defaultBudgetSpec = normalizeDefaultBudget(
    config.defaultBudget ?? {
      total: DEFAULT_TOTAL_BUDGET,
      perAgent: { bfrs: DEFAULT_AGENT_BUDGET, dfrs: DEFAULT_AGENT_BUDGET },
    },
  );
  return {
    name: SERVICE_NAME,
    createState(options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('createState: options must be an object');
      }
      return createOrchestrationState({
        ...options,
        budget: options.budget ?? defaultBudgetSpec,
      });
    },
    createBudget,
    markStep,
    renderPrompt: renderOrchestrationPrompt,
    shouldStop,
    remainingBudget,
    buildTask: buildSubagentTask,
    describeTask: describeSubagentTask,
    formatSummary: formatSubagentSummary,
    parseSummary: parseSubagentSummary,
    recordSubagentRun,
    addEvidence,
    applyToAgent,
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply: ctx required');
  if (typeof ctx.provide !== 'function') throw new TypeError('apply: ctx.provide is required');
  const service = createService(config);
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => ctx.provide(SERVICE_NAME, service));
  } else {
    ctx.provide(SERVICE_NAME, service);
  }
  return service;
}

export { SERVICE_NAME, DEFAULT_TOTAL_BUDGET, DEFAULT_AGENT_BUDGET, MAX_SUMMARY_LINES };
export default { name, inject, apply };