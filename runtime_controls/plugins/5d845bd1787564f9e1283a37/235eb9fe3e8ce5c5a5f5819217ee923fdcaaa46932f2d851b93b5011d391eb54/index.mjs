// LOCKED: false
// LOCKED: false
// PHA-style deterministic health orchestration. It classifies four care-use
// journeys, infers the primary goal, routes to a main agent (DS/DE/HC) with
// supporting agents, decomposes the query per agent, reflects on the produced
// synthesis, and keeps per-session memory. The mechanism is an extension of the
// native DSH agent loop: no AgentFactory, no loop replacement, no model call.
import { randomUUID } from 'node:crypto';

export const name = 'pha-orchestrator-router';
export const inject = [];

const PREFIX = 'phaOrchestrator';
const SERVICE_NAME = `${PREFIX}Service`;

const NEED_CATEGORIES = ['general_health_knowledge', 'personal_data_insights', 'wellness_advice', 'personal_medical_symptoms'];
const AGENT_IDS = ['DS', 'DE', 'HC'];

const DEFAULT_COLLABORATION_TABLE = [
  { category: 'general_health_knowledge', main: 'DE', supporting: [] },
  { category: 'personal_data_insights', main: 'DS', supporting: ['DE'] },
  { category: 'wellness_advice', main: 'HC', supporting: ['DS', 'DE'] },
  { category: 'personal_medical_symptoms', main: 'DE', supporting: ['HC'] }
];

const CATEGORY_KEYWORDS = {
  general_health_knowledge: ['what is', 'what are', 'pros and cons', 'how long', 'contagious', 'definition', 'meaning of', 'explain', 'difference between'],
  personal_data_insights: ['my steps', 'my sleep', 'my heart rate', 'my data', 'my resting', 'my hrv', 'my readiness', 'my score', 'last week', 'last month', 'past month', 'trend', 'correlation', 'average', 'how did my', 'how many steps'],
  wellness_advice: ['how can i improve', 'how do i improve', 'what time should i', 'should i go to bed', 'help me', 'goal', 'routine', 'habit', 'recommend', 'advice', 'improve my'],
  personal_medical_symptoms: ['symptom', 'itchy', 'pain', 'hurts', 'trouble swallowing', 'fever', 'rash', 'nausea', 'dizzy', 'what might be going on', 'diagnos']
};

const DATA_AVAILABILITY_HINTS = ['my steps', 'my sleep', 'my heart rate', 'my data', 'my resting', 'my hrv', 'my readiness', 'my score', 'my activity', 'my workouts'];

// Message sources this plugin contributes to a real turn. They are user-role
// messages so the model sees them, and they are tagged so the plugin never
// mistakes its own contributions for a new user prompt.
const ORCHESTRATION_CONTEXT_SOURCE = 'pha-orchestration-context';
const ORCHESTRATION_REVISION_SOURCE = 'pha-orchestration-revision';

/** Upper bound on reflection-driven revisions per session; a guard, not a prompt. */
const MAX_SESSION_REVISIONS = 3;

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeText(text) {
  return assertNonEmptyString(text, 'query').toLowerCase().replace(/\s+/g, ' ');
}

function validateCollaborationTable(table) {
  if (!Array.isArray(table) || table.length === 0) {
    throw new TypeError('collaborationTable must be a non-empty array');
  }
  const seen = new Set();
  const out = [];
  for (const row of table) {
    if (!row || typeof row !== 'object') throw new TypeError('collaborationTable rows must be objects');
    const category = assertNonEmptyString(row.category, 'collaborationTable.category');
    if (!NEED_CATEGORIES.includes(category)) throw new TypeError(`unknown need category: ${category}`);
    if (seen.has(category)) throw new TypeError(`duplicate need category: ${category}`);
    seen.add(category);
    const main = assertNonEmptyString(row.main, 'collaborationTable.main');
    if (!AGENT_IDS.includes(main)) throw new TypeError(`unknown agent id: ${main}`);
    const supporting = row.supporting === undefined ? [] : row.supporting;
    if (!Array.isArray(supporting)) throw new TypeError('collaborationTable.supporting must be an array');
    const sup = [];
    for (const s of supporting) {
      const id = assertNonEmptyString(s, 'collaborationTable.supporting entry');
      if (!AGENT_IDS.includes(id)) throw new TypeError(`unknown agent id: ${id}`);
      if (id === main) throw new TypeError(`supporting agent ${id} duplicates main agent`);
      if (!sup.includes(id)) sup.push(id);
    }
    out.push({ category, main, supporting: sup });
  }
  return out;
}

function scoreCategories(query) {
  const q = normalizeText(query);
  const scores = {};
  for (const category of NEED_CATEGORIES) {
    let score = 0;
    for (const kw of CATEGORY_KEYWORDS[category]) {
      if (q.includes(kw)) score += 1;
    }
    scores[category] = score;
  }
  return scores;
}

function classifyNeed(query) {
  const scores = scoreCategories(query);
  let best = null;
  let bestScore = 0;
  for (const category of NEED_CATEGORIES) {
    if (scores[category] > bestScore) {
      best = category;
      bestScore = scores[category];
    }
  }
  const matched = NEED_CATEGORIES.filter((c) => scores[c] > 0);
  return {
    primaryCategory: best,
    matchedCategories: matched,
    scores,
    confidence: bestScore === 0 ? 0 : Math.min(1, bestScore / 3)
  };
}

function inferPrimaryGoal(query) {
  const q = normalizeText(query);
  if (q.includes('?')) {
    const idx = q.indexOf('?');
    return q.slice(0, idx + 1).trim();
  }
  return q;
}

function selectAgents(classification, collaborationTable) {
  const table = validateCollaborationTable(collaborationTable);
  const byCategory = new Map(table.map((row) => [row.category, row]));
  const primary = classification.primaryCategory;
  if (!primary) {
    return { main: 'DE', supporting: [], rationale: 'no category matched; defaulting to domain expert' };
  }
  const row = byCategory.get(primary);
  if (!row) throw new Error(`collaboration table missing category: ${primary}`);
  const supporting = [];
  for (const cat of classification.matchedCategories) {
    if (cat === primary) continue;
    const extra = byCategory.get(cat);
    if (!extra) continue;
    for (const id of [extra.main, ...extra.supporting]) {
      if (id !== row.main && !supporting.includes(id)) supporting.push(id);
    }
  }
  for (const id of row.supporting) {
    if (id !== row.main && !supporting.includes(id)) supporting.push(id);
  }
  return { main: row.main, supporting, rationale: `primary category ${primary}` };
}

function decomposeQuery(query, agents) {
  const q = assertNonEmptyString(query, 'query');
  const subQueries = [];
  if (agents.main === 'DS') {
    subQueries.push({ agent: 'DS', query: `Analyse personal wearable data relevant to: ${q}` });
  } else if (agents.main === 'DE') {
    subQueries.push({ agent: 'DE', query: `Provide evidence-grounded health context for: ${q}` });
  } else if (agents.main === 'HC') {
    subQueries.push({ agent: 'HC', query: `Coach the user toward goals related to: ${q}` });
  }
  for (const id of agents.supporting) {
    if (id === 'DS') subQueries.push({ agent: 'DS', query: `Compute supporting statistics for: ${q}` });
    if (id === 'DE') subQueries.push({ agent: 'DE', query: `Supply supporting clinical context for: ${q}` });
    if (id === 'HC') subQueries.push({ agent: 'HC', query: `Supply supporting behavioural guidance for: ${q}` });
  }
  return subQueries;
}

function planTurn(query, options = {}) {
  const collaborationTable = options.collaborationTable || DEFAULT_COLLABORATION_TABLE;
  const classification = classifyNeed(query);
  const goal = inferPrimaryGoal(query);
  const agents = selectAgents(classification, collaborationTable);
  const subQueries = decomposeQuery(query, agents);
  return {
    query: assertNonEmptyString(query, 'query'),
    primaryGoal: goal,
    classification,
    mainAgent: agents.main,
    supportingAgents: agents.supporting,
    rationale: agents.rationale,
    subQueries
  };
}

function reflectOnSynthesis(synthesis, context = {}) {
  const text = assertNonEmptyString(synthesis, 'synthesis');
  const availableData = Array.isArray(context.availableData) ? context.availableData : [];
  const issues = [];
  const lower = text.toLowerCase();
  for (const hint of DATA_AVAILABILITY_HINTS) {
    if (availableData.some((d) => String(d).toLowerCase().includes(hint.replace('my ', '')))) {
      const questionForm = `how many ${hint.replace('my ', '')}`;
      if (lower.includes(questionForm) || lower.includes(`what is ${hint}`)) {
        issues.push({ type: 'redundant_data_request', detail: hint });
      }
    }
  }
  if (text.length < 20) issues.push({ type: 'insufficient_detail', detail: 'synthesis shorter than 20 characters' });
  if (!/[.!?]/.test(text)) issues.push({ type: 'missing_sentence_end', detail: 'no terminal punctuation' });
  const coherent = issues.every((i) => i.type !== 'insufficient_detail');
  const complete = !issues.some((i) => i.type === 'redundant_data_request');
  const accurate = !issues.some((i) => i.type === 'missing_sentence_end');
  return {
    coherent,
    complete,
    accurate,
    issues,
    needsRevision: issues.length > 0
  };
}

function createMemory() {
  return { insights: [], goals: [], barriers: [], preferences: [], turns: 0 };
}

function updateMemory(memory, turn) {
  if (!memory || typeof memory !== 'object') throw new TypeError('memory must be an object');
  if (!turn || typeof turn !== 'object') throw new TypeError('turn must be an object');
  const next = {
    insights: Array.isArray(memory.insights) ? memory.insights.slice() : [],
    goals: Array.isArray(memory.goals) ? memory.goals.slice() : [],
    barriers: Array.isArray(memory.barriers) ? memory.barriers.slice() : [],
    preferences: Array.isArray(memory.preferences) ? memory.preferences.slice() : [],
    turns: typeof memory.turns === 'number' ? memory.turns : 0
  };
  if (Array.isArray(turn.insights)) {
    for (const i of turn.insights) {
      const v = assertNonEmptyString(i, 'insight');
      if (!next.insights.includes(v)) next.insights.push(v);
    }
  }
  if (Array.isArray(turn.goals)) {
    for (const g of turn.goals) {
      const v = assertNonEmptyString(g, 'goal');
      if (!next.goals.includes(v)) next.goals.push(v);
    }
  }
  if (Array.isArray(turn.barriers)) {
    for (const b of turn.barriers) {
      const v = assertNonEmptyString(b, 'barrier');
      if (!next.barriers.includes(v)) next.barriers.push(v);
    }
  }
  if (Array.isArray(turn.preferences)) {
    for (const p of turn.preferences) {
      const v = assertNonEmptyString(p, 'preference');
      if (!next.preferences.includes(v)) next.preferences.push(v);
    }
  }
  next.turns += 1;
  return next;
}

function createOrchestratorService(config = {}) {
  const collaborationTable = validateCollaborationTable(config.collaborationTable || DEFAULT_COLLABORATION_TABLE);
  const sessions = new Map();
  return {
    planTurn(query, options = {}) {
      return planTurn(query, { collaborationTable, ...options });
    },
    reflectOnSynthesis(synthesis, context = {}) {
      return reflectOnSynthesis(synthesis, context);
    },
    getMemory(sessionId) {
      const key = assertNonEmptyString(sessionId, 'sessionId');
      if (!sessions.has(key)) sessions.set(key, createMemory());
      return sessions.get(key);
    },
    recordTurn(sessionId, turn) {
      const key = assertNonEmptyString(sessionId, 'sessionId');
      const current = sessions.get(key) || createMemory();
      const next = updateMemory(current, turn);
      sessions.set(key, next);
      return next;
    },
    resetMemory(sessionId) {
      const key = assertNonEmptyString(sessionId, 'sessionId');
      sessions.delete(key);
    },
    listSessions() {
      return Array.from(sessions.keys());
    }
  };
}

/* ------------------------------------------------------------------ *
 * Native-turn integration: the plan and the memory are injected into the
 * real step context, and a synthesis that fails the self-query reflection
 * requests a real revision step through the native agent inbox.
 * ------------------------------------------------------------------ */

/** Read the text of one message whose content may be a string or text blocks. */
function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** Whether one message is a real user prompt rather than plugin-authored context. */
function isUserPrompt(message) {
  return Boolean(message) && message.role === 'user' && message.source && message.source.kind === 'user';
}

/** The stable session identity used to address orchestration memory. */
function sessionIdOf(agent) {
  if (!agent) return undefined;
  const candidates = [agent.id, agent.session && agent.session.header && agent.session.header.id, agent.session && agent.session.id];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
  }
  return undefined;
}

/** Data the user already supplied in this session, from the availability vocabulary. */
function extractAvailableData(text) {
  if (typeof text !== 'string' || text.trim().length === 0) return [];
  const lower = text.toLowerCase();
  const found = [];
  for (const hint of DATA_AVAILABILITY_HINTS) {
    if (lower.includes(hint) && !found.includes(hint)) found.push(hint);
  }
  return found;
}

/** The last assistant message text on the session surface. */
function lastAssistantText(session) {
  if (!session || typeof session.deriveMessages !== 'function') return '';
  const messages = session.deriveMessages();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'assistant') continue;
    const text = messageText(message);
    if (text.trim().length > 0) return text;
  }
  return '';
}

/** Render the plan and the session memory as model-visible step context. */
function renderOrchestrationContext(plan, memory, availableData) {
  const lines = [
    'PHA orchestrator plan for this turn (deterministic routing decision).',
    `Primary goal: ${plan.primaryGoal}`,
    `Main agent: ${plan.mainAgent}`,
    `Supporting agents: ${plan.supportingAgents.length === 0 ? 'none' : plan.supportingAgents.join(', ')}`,
    'Per-agent sub-queries:'
  ];
  for (const sub of plan.subQueries) lines.push(`- ${sub.agent}: ${sub.query}`);
  const memoryLines = [];
  const memoryFields = [['goals', 'goals'], ['insights', 'insights'], ['barriers', 'barriers'], ['preferences', 'preferences']];
  for (const [key, label] of memoryFields) {
    const values = memory && Array.isArray(memory[key]) ? memory[key] : [];
    if (values.length > 0) memoryLines.push(`- ${label}: ${values.join('; ')}`);
  }
  if (memory && typeof memory.turns === 'number') memoryLines.push(`- recorded turns: ${memory.turns}`);
  lines.push('');
  lines.push(memoryLines.length === 0
    ? 'PHA session memory: nothing recorded yet for this session.'
    : `PHA session memory (persisted across turns):\n${memoryLines.join('\n')}`);
  const data = Array.isArray(availableData) ? availableData : [];
  lines.push('');
  lines.push(`Data already available in this session: ${data.length === 0 ? 'none recorded' : data.join(', ')}.`);
  lines.push('Orchestration rule: answer the primary goal, keep the supporting agents coherent with the main agent, and never ask again for data the user already supplied above.');
  return lines.join('\n');
}

/** Render the revision request a failed self-query reflection asks the model to satisfy. */
function renderRevisionRequest(verdict, plan) {
  const issues = verdict && Array.isArray(verdict.issues) ? verdict.issues : [];
  const described = issues.map((issue) => issue && issue.detail !== undefined ? `${issue.type} (${issue.detail})` : String(issue && issue.type));
  return [
    'PHA self-query reflection rejected the previous synthesis.',
    `Reported issues: ${described.length === 0 ? 'unspecified' : described.join('; ')}.`,
    `Primary goal to satisfy: ${plan.primaryGoal}`,
    'Revise the answer now, using the data already available in this session instead of asking for it again. Reply with the revised answer only.'
  ].join('\n');
}

function createContextMessage(text, plan) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: ORCHESTRATION_CONTEXT_SOURCE,
      main: plan.mainAgent,
      supporting: plan.supportingAgents.slice()
    }
  };
}

function createRevisionMessage(text, plan, turn, verdict) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: ORCHESTRATION_REVISION_SOURCE,
      turn,
      main: plan.mainAgent,
      issues: (verdict && Array.isArray(verdict.issues) ? verdict.issues : [])
        .map((issue) => (issue && typeof issue.type === 'string' ? issue.type : 'unspecified'))
    }
  };
}

/**
 * Wire the deterministic orchestration into the native loop: plan plus memory
 * enter the step context, and reflection drives a native revision step.
 */
function registerNativeOrchestration(ctx, service, warn) {
  const states = new WeakMap();
  const stateOf = (agent) => {
    let state = states.get(agent);
    if (state === undefined) {
      state = { query: '', plan: undefined, plannedTurn: undefined, availableData: [], revisions: new Set(), revisionCount: 0 };
      states.set(agent, state);
    }
    return state;
  };
  const memoryOf = (agent) => {
    const sessionId = sessionIdOf(agent);
    if (sessionId === undefined) return createMemory();
    try {
      return service.getMemory(sessionId);
    } catch (error) {
      warn('session memory could not be read', error);
      return createMemory();
    }
  };

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind !== 'enter' || !payload || !payload.agent) return decision;
    try {
      const agent = payload.agent;
      const state = stateOf(agent);
      const claimed = Array.isArray(payload.messages) ? payload.messages : [];
      let latest = '';
      for (const message of claimed) {
        if (!isUserPrompt(message)) continue;
        const text = messageText(message).trim();
        if (text.length > 0) latest = text;
      }
      if (latest.length > 0) {
        state.plan = service.planTurn(latest);
        state.query = latest;
        for (const hint of extractAvailableData(latest)) {
          if (!state.availableData.includes(hint)) state.availableData.push(hint);
        }
      }
      if (!state.plan) return decision;
      // The plan enters the step context once per turn; later steps of the same
      // turn already see it on the surface and must not duplicate it.
      if (state.plannedTurn === payload.turn) return decision;
      const text = renderOrchestrationContext(state.plan, memoryOf(agent), state.availableData);
      state.plannedTurn = payload.turn;
      return { ...decision, messages: [...decision.messages, createContextMessage(text, state.plan)] };
    } catch (error) {
      warn('orchestration plan context was not attached to the step', error);
      return decision;
    }
  });

  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (!agent || (signal && signal.aborted)) return;
    try {
      const state = stateOf(agent);
      if (!state.plan) return;
      const text = lastAssistantText(agent.session);
      if (text.trim().length === 0) return;
      const verdict = service.reflectOnSynthesis(text, { availableData: state.availableData });
      if (verdict.needsRevision
        && !state.revisions.has(turn)
        && state.revisionCount < MAX_SESSION_REVISIONS) {
        state.revisions.add(turn);
        state.revisionCount += 1;
        agent.followup(createRevisionMessage(renderRevisionRequest(verdict, state.plan), state.plan, turn, verdict));
      }
      const sessionId = sessionIdOf(agent);
      if (sessionId !== undefined) {
        const insights = [`primary goal: ${state.plan.primaryGoal}`];
        if (!verdict.complete) insights.push('reflection found a redundant data request');
        service.recordTurn(sessionId, { goals: [state.plan.primaryGoal], insights });
      }
    } catch (error) {
      warn('reflection could not complete for this turn', error);
    }
  });
}

/** Resolve the service this plugin already registered on the active context. */
function findRegisteredService(ctx) {
  let candidate;
  try {
    candidate = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  } catch {
    candidate = undefined;
  }
  if (candidate === undefined) {
    try {
      candidate = typeof ctx.get === 'function' ? ctx.get(SERVICE_NAME) : undefined;
    } catch {
      candidate = undefined;
    }
  }
  return candidate && typeof candidate === 'object' && typeof candidate.planTurn === 'function' ? candidate : undefined;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const existing = findRegisteredService(ctx);
  // A second activation of this plugin on the same context must reuse the
  // registered service instead of re-providing it (duplicate registration
  // throws) and instead of registering the step hooks twice.
  if (existing !== undefined) return existing;
  const service = createOrchestratorService(config);
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }
  const warn = (message, error) => {
    try {
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(`[${name}] ${message}: %s`, error instanceof Error ? error.message : String(error));
      }
    } catch {
      // diagnostics must never break a turn
    }
  };
  if (typeof ctx.on === 'function') {
    try {
      registerNativeOrchestration(ctx, service, warn);
    } catch (error) {
      warn('native orchestration hooks were not installed', error);
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const id of service.listSessions()) service.resetMemory(id);
    });
  }
  return service;
}

export const __test__ = {
  PREFIX,
  SERVICE_NAME,
  NEED_CATEGORIES,
  AGENT_IDS,
  DEFAULT_COLLABORATION_TABLE,
  DATA_AVAILABILITY_HINTS,
  ORCHESTRATION_CONTEXT_SOURCE,
  ORCHESTRATION_REVISION_SOURCE,
  MAX_SESSION_REVISIONS,
  classifyNeed,
  inferPrimaryGoal,
  selectAgents,
  decomposeQuery,
  planTurn,
  reflectOnSynthesis,
  createMemory,
  updateMemory,
  createOrchestratorService,
  validateCollaborationTable,
  messageText,
  isUserPrompt,
  sessionIdOf,
  extractAvailableData,
  lastAssistantText,
  renderOrchestrationContext,
  renderRevisionRequest,
  createContextMessage,
  createRevisionMessage,
  registerNativeOrchestration,
  findRegisteredService
};