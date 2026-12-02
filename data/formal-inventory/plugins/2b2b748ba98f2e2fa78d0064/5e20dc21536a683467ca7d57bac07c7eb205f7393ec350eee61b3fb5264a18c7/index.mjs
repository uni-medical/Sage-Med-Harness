// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'amie-mx-orchestrator';
export const inject = ['agents'];

const SERVICE = 'amieMxOrchestrator';
const PREFIX = 'amieMx';
// Model-visible notices produced by this Entry. The kind is Entry-owned, so the
// host can tell the driven management plan apart from the patient's own input.
const PLAN_MESSAGE_KIND = 'amie-mx-orchestrator';

const DEFAULT_CONFIG = {
  maxRetrievalQueries: 5,
  maxDraftPlans: 4,
  maxGuidelineDocs: 6,
  maxPlanItems: 24,
  maxDialogueSteps: 3,
  maxOrchestrationRounds: 8,
  minQueryTokenLength: 3,
  maxQueryTokens: 12,
  maxCitationsPerItem: 3,
  maxTraceEntries: 200,
  managementTriggerKeywords: [
    'start',
    'stop',
    'dose',
    'dosage',
    'prescribe',
    'prescription',
    'investigate',
    'investigation',
    'test',
    'refer',
    'referral',
    'follow-up',
    'followup',
    'monitor',
    'monitoring',
    'adjust',
    'titrate',
    'taper',
    'switch',
    'plan',
    'next step',
    'what should',
    'should i',
    'guideline',
    'guidelines',
  ],
};

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'he', 'her', 'him',
  'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'me', 'my', 'no',
  'not', 'of', 'on', 'or', 'our', 'she', 'should', 'so', 'than', 'that', 'the',
  'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'to', 'was',
  'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with',
  'would', 'you', 'your',
]);

const DIALOGUE_STEPS = ['plan-response', 'generate-response', 'refine-response'];

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

function assertPositiveInteger(value, label) {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return value;
}

function normalizeConfig(rawConfig) {
  const config = { ...DEFAULT_CONFIG };
  if (rawConfig === undefined || rawConfig === null) {
    return config;
  }
  if (!isPlainObject(rawConfig)) {
    throw new TypeError('config must be a plain object');
  }
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (!(key in rawConfig)) continue;
    const value = rawConfig[key];
    if (key === 'managementTriggerKeywords') {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new TypeError('config.managementTriggerKeywords must be an array of strings');
      }
      config.managementTriggerKeywords = value.map((item) => item.toLowerCase());
      continue;
    }
    if (key === 'maxRetrievalQueries' || key === 'maxDraftPlans' || key === 'maxGuidelineDocs' ||
        key === 'maxPlanItems' || key === 'maxDialogueSteps' || key === 'maxOrchestrationRounds' ||
        key === 'maxQueryTokens' || key === 'maxCitationsPerItem' || key === 'maxTraceEntries') {
      config[key] = assertPositiveInteger(value, `config.${key}`);
      continue;
    }
    if (key === 'minQueryTokenLength') {
      config[key] = assertNonNegativeInteger(value, `config.${key}`);
      continue;
    }
    config[key] = value;
  }
  if (config.maxDialogueSteps > DIALOGUE_STEPS.length) {
    config.maxDialogueSteps = DIALOGUE_STEPS.length;
  }
  return config;
}

function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function contentTokens(text, minLength) {
  return tokenize(text).filter(
    (token) => token.length >= minLength && !STOPWORDS.has(token),
  );
}

function uniquePreservingOrder(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function boundSummary(text) {
  const oneLine = String(text).split('\n')[0].trim();
  return oneLine.length <= 120 ? oneLine : `${oneLine.slice(0, 119)}…`;
}

/**
 * Classify whether a patient turn requires management (Mx) reasoning.
 * Deterministic keyword + structural heuristic; no model call.
 */
export function classifyTurn(turn, config) {
  const cfg = normalizeConfig(config);
  if (!isPlainObject(turn)) {
    throw new TypeError('turn must be a plain object');
  }
  const text = typeof turn.text === 'string' ? turn.text : '';
  const lowered = text.toLowerCase();
  const matched = cfg.managementTriggerKeywords.filter((kw) => lowered.includes(kw));
  const visitNumber = Number.isInteger(turn.visitNumber) ? turn.visitNumber : 1;
  const hasNewResults = Array.isArray(turn.newResults) && turn.newResults.length > 0;
  const isFollowUp = visitNumber > 1;
  const needsManagement = matched.length > 0 || hasNewResults;
  const reasons = [];
  if (matched.length > 0) reasons.push(`keyword:${matched[0]}`);
  if (hasNewResults) reasons.push('new-results');
  if (isFollowUp) reasons.push('follow-up-visit');
  return {
    needsManagement,
    matchedKeywords: matched,
    visitNumber,
    isFollowUp,
    reasons,
  };
}

/**
 * Build up to maxRetrievalQueries natural-language-ish queries from the
 * shared agent state and the current turn. Deterministic, deduplicated.
 */
export function buildRetrievalQueries(state, turn, config) {
  const cfg = normalizeConfig(config);
  if (!isPlainObject(state)) {
    throw new TypeError('state must be a plain object');
  }
  if (!isPlainObject(turn)) {
    throw new TypeError('turn must be a plain object');
  }
  const candidates = [];
  const push = (value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    candidates.push(trimmed);
  };

  push(turn.text);
  if (Array.isArray(state.differentialDiagnosis)) {
    for (const dx of state.differentialDiagnosis) {
      if (isPlainObject(dx) && typeof dx.condition === 'string') push(dx.condition);
      else if (typeof dx === 'string') push(dx);
    }
  }
  if (typeof state.patientSummary === 'string') push(state.patientSummary);
  if (Array.isArray(state.activeProblems)) {
    for (const problem of state.activeProblems) push(problem);
  }

  const queries = [];
  for (const candidate of candidates) {
    const tokens = contentTokens(candidate, cfg.minQueryTokenLength).slice(0, cfg.maxQueryTokens);
    if (tokens.length === 0) continue;
    queries.push(tokens.join(' '));
    if (queries.length >= cfg.maxRetrievalQueries) break;
  }
  return uniquePreservingOrder(queries).slice(0, cfg.maxRetrievalQueries);
}

/**
 * Deterministic coarse retrieval over a provided guideline corpus.
 * Stands in for Gecko title/abstract embedding retrieval: scores documents by
 * lexical overlap with the queries, weighted toward title and abstract.
 */
export function coarseRetrieve(documents, queries, config) {
  const cfg = normalizeConfig(config);
  if (!Array.isArray(documents)) {
    throw new TypeError('documents must be an array');
  }
  if (!Array.isArray(queries)) {
    throw new TypeError('queries must be an array');
  }
  const queryTokens = uniquePreservingOrder(
    queries.flatMap((q) => contentTokens(q, cfg.minQueryTokenLength)),
  );
  if (queryTokens.length === 0) return [];

  const scored = [];
  for (const doc of documents) {
    if (!isPlainObject(doc)) continue;
    const id = typeof doc.id === 'string' ? doc.id : null;
    if (id === null) continue;
    const titleTokens = new Set(contentTokens(doc.title, cfg.minQueryTokenLength));
    const abstractTokens = new Set(contentTokens(doc.abstract, cfg.minQueryTokenLength));
    const bodyTokens = new Set(contentTokens(doc.body, cfg.minQueryTokenLength));
    let score = 0;
    const hits = [];
    for (const token of queryTokens) {
      if (titleTokens.has(token)) { score += 3; hits.push(token); }
      else if (abstractTokens.has(token)) { score += 2; hits.push(token); }
      else if (bodyTokens.has(token)) { score += 1; hits.push(token); }
    }
    if (score > 0) {
      scored.push({ id, score, matchedTokens: uniquePreservingOrder(hits) });
    }
  }
  scored.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
  return scored.slice(0, cfg.maxGuidelineDocs);
}

/**
 * Produce K diverse draft plans from retrieved documents. Diversity is
 * deterministic: each draft is seeded by a different retrieved document and
 * then filled from the remaining documents, so drafts differ in ordering and
 * in which guideline anchors each item.
 */
export function draftPlans(retrieved, state, config) {
  const cfg = normalizeConfig(config);
  if (!Array.isArray(retrieved)) {
    throw new TypeError('retrieved must be an array');
  }
  if (!isPlainObject(state)) {
    throw new TypeError('state must be a plain object');
  }
  if (retrieved.length === 0) return [];

  const draftCount = Math.min(cfg.maxDraftPlans, retrieved.length);
  const drafts = [];
  for (let seed = 0; seed < draftCount; seed += 1) {
    const ordered = [];
    for (let offset = 0; offset < retrieved.length; offset += 1) {
      ordered.push(retrieved[(seed + offset) % retrieved.length]);
    }
    const items = [];
    for (const doc of ordered) {
      if (items.length >= cfg.maxPlanItems) break;
      const anchor = doc.matchedTokens.length > 0 ? doc.matchedTokens[0] : 'general';
      items.push({
        action: `address-${anchor}`,
        citations: [doc.id],
        sourceScore: doc.score,
      });
    }
    drafts.push({ seed, items });
  }
  return drafts;
}

/**
 * Merge drafts into a final plan: union of items keyed by action, citations
 * merged and capped, ordered by descending aggregate source score then action.
 */
export function mergeDrafts(drafts, config) {
  const cfg = normalizeConfig(config);
  if (!Array.isArray(drafts)) {
    throw new TypeError('drafts must be an array');
  }
  const byAction = new Map();
  for (const draft of drafts) {
    if (!isPlainObject(draft) || !Array.isArray(draft.items)) continue;
    for (const item of draft.items) {
      if (!isPlainObject(item) || typeof item.action !== 'string') continue;
      const existing = byAction.get(item.action);
      const citations = Array.isArray(item.citations) ? item.citations.filter((c) => typeof c === 'string') : [];
      const score = Number.isFinite(item.sourceScore) ? item.sourceScore : 0;
      if (existing === undefined) {
        byAction.set(item.action, { action: item.action, citations: [...citations], totalScore: score, support: 1 });
      } else {
        existing.citations = uniquePreservingOrder([...existing.citations, ...citations]);
        existing.totalScore += score;
        existing.support += 1;
      }
    }
  }
  const merged = [...byAction.values()].map((entry) => ({
    action: entry.action,
    citations: entry.citations.slice(0, cfg.maxCitationsPerItem),
    support: entry.support,
    totalScore: entry.totalScore,
  }));
  merged.sort((a, b) => (b.totalScore - a.totalScore) || a.action.localeCompare(b.action));
  return merged.slice(0, cfg.maxPlanItems);
}

/**
 * Full Mx-agent pass: queries -> coarse retrieval -> drafts -> merged plan.
 * Pure function; returns the plan plus an auditable trace.
 */
export function runMxAgent(state, turn, documents, config) {
  const cfg = normalizeConfig(config);
  const queries = buildRetrievalQueries(state, turn, cfg);
  const retrieved = coarseRetrieve(documents, queries, cfg);
  const drafts = draftPlans(retrieved, state, cfg);
  const plan = mergeDrafts(drafts, cfg);
  return {
    queries,
    retrieved,
    draftCount: drafts.length,
    plan,
    planVersion: (Number.isInteger(state.planVersion) ? state.planVersion : 0) + 1,
  };
}

/**
 * Dialogue-agent chain of reasoning: plan-response -> generate-response ->
 * refine-response. Each step is a deterministic transformation of the prior
 * step's output plus the latest management plan, so the chain is auditable.
 */
export function runDialogueChain(turn, state, config) {
  const cfg = normalizeConfig(config);
  if (!isPlainObject(turn)) {
    throw new TypeError('turn must be a plain object');
  }
  if (!isPlainObject(state)) {
    throw new TypeError('state must be a plain object');
  }
  const text = typeof turn.text === 'string' ? turn.text : '';
  const plan = Array.isArray(state.currentManagementPlan) ? state.currentManagementPlan : [];
  const steps = [];
  let working = { intent: 'respond', topics: contentTokens(text, cfg.minQueryTokenLength) };
  for (let i = 0; i < cfg.maxDialogueSteps; i += 1) {
    const stepName = DIALOGUE_STEPS[i];
    if (stepName === 'plan-response') {
      working = {
        intent: working.topics.length > 0 ? 'address-topics' : 'acknowledge',
        topics: working.topics,
        usePlan: plan.length > 0,
      };
    } else if (stepName === 'generate-response') {
      working = {
        ...working,
        draft: {
          topics: working.topics,
          planItemsReferenced: working.usePlan ? plan.slice(0, cfg.maxPlanItems).map((item) => item.action) : [],
        },
      };
    } else if (stepName === 'refine-response') {
      const referenced = Array.isArray(working.draft?.planItemsReferenced) ? working.draft.planItemsReferenced : [];
      working = {
        ...working,
        final: {
          topics: working.topics,
          planItemsReferenced: referenced,
          refined: true,
        },
      };
    }
    steps.push({ step: stepName, output: working });
  }
  return { steps, final: working.final ?? null };
}

/**
 * One orchestration round: classify the turn, run the dialogue chain, and if
 * management reasoning is required, run the Mx agent and write the plan back
 * into shared state. Returns the new state and a trace record.
 */
export function orchestrateRound(state, turn, documents, config) {
  const cfg = normalizeConfig(config);
  if (!isPlainObject(state)) {
    throw new TypeError('state must be a plain object');
  }
  if (!isPlainObject(turn)) {
    throw new TypeError('turn must be a plain object');
  }
  if (!Array.isArray(documents)) {
    throw new TypeError('documents must be an array');
  }
  const classification = classifyTurn(turn, cfg);
  const nextState = {
    ...state,
    visitNumber: classification.visitNumber,
    activeProblems: Array.isArray(state.activeProblems) ? [...state.activeProblems] : [],
    differentialDiagnosis: Array.isArray(state.differentialDiagnosis) ? [...state.differentialDiagnosis] : [],
    currentManagementPlan: Array.isArray(state.currentManagementPlan) ? [...state.currentManagementPlan] : [],
    planVersion: Number.isInteger(state.planVersion) ? state.planVersion : 0,
  };

  let mx = null;
  if (classification.needsManagement) {
    mx = runMxAgent(nextState, turn, documents, cfg);
    nextState.currentManagementPlan = mx.plan;
    nextState.planVersion = mx.planVersion;
  }

  const dialogue = runDialogueChain(turn, nextState, cfg);

  return {
    state: nextState,
    classification,
    mx,
    dialogue,
    stopReason: classification.needsManagement ? 'mx-plan-updated' : 'dialogue-only',
  };
}

function createOrchestrator(config) {
  const cfg = normalizeConfig(config);
  const trace = [];
  const states = new Map();
  const documents = new Map();

  function record(entry) {
    trace.push(entry);
    if (trace.length > cfg.maxTraceEntries) trace.shift();
  }

  function getState(sessionId) {
    assertNonEmptyString(sessionId, 'sessionId');
    if (!states.has(sessionId)) {
      states.set(sessionId, {
        sessionId,
        visitNumber: 1,
        patientSummary: '',
        differentialDiagnosis: [],
        activeProblems: [],
        currentManagementPlan: [],
        planVersion: 0,
        rounds: 0,
      });
    }
    return states.get(sessionId);
  }

  function documentsFor(sessionId) {
    const corpus = documents.get(sessionId);
    return corpus === undefined ? [] : corpus.slice();
  }

  function runRound(sessionId, turn, corpus) {
    const state = getState(sessionId);
    if (state.rounds >= cfg.maxOrchestrationRounds) {
      record({ sessionId, kind: 'round-rejected', reason: 'max-orchestration-rounds' });
      return { rejected: true, reason: 'max-orchestration-rounds', state };
    }
    const provided = corpus === undefined ? documentsFor(sessionId) : corpus;
    const result = orchestrateRound(state, turn, provided, cfg);
    state.patientSummary = result.state.patientSummary;
    state.differentialDiagnosis = result.state.differentialDiagnosis;
    state.activeProblems = result.state.activeProblems;
    state.currentManagementPlan = result.state.currentManagementPlan;
    state.planVersion = result.state.planVersion;
    state.visitNumber = result.state.visitNumber;
    state.rounds += 1;
    const dialogueFinal = isPlainObject(result.dialogue?.final) ? result.dialogue.final : null;
    record({
      sessionId,
      kind: 'round',
      round: state.rounds,
      needsManagement: result.classification.needsManagement,
      stopReason: result.stopReason,
      planVersion: state.planVersion,
      matchedKeywords: result.classification.matchedKeywords.slice(),
      reasons: result.classification.reasons.slice(),
      queries: result.mx === null ? [] : result.mx.queries.slice(),
      retrievedIds: result.mx === null ? [] : result.mx.retrieved.map((doc) => doc.id),
      draftCount: result.mx === null ? 0 : result.mx.draftCount,
      planItemCount: state.currentManagementPlan.length,
      steps: result.dialogue.steps.map((step) => step.step),
      dialogueFinal: dialogueFinal === null
        ? null
        : {
            refined: dialogueFinal.refined === true,
            planItemsReferenced: Array.isArray(dialogueFinal.planItemsReferenced)
              ? dialogueFinal.planItemsReferenced.slice()
              : [],
          },
    });
    return { rejected: false, ...result, state };
  }

  return {
    config: cfg,
    getState,
    setPatientSummary(sessionId, summary) {
      const state = getState(sessionId);
      state.patientSummary = typeof summary === 'string' ? summary : '';
      return state;
    },
    setDifferential(sessionId, differential) {
      const state = getState(sessionId);
      if (!Array.isArray(differential)) {
        throw new TypeError('differential must be an array');
      }
      state.differentialDiagnosis = differential.slice();
      return state;
    },
    setActiveProblems(sessionId, problems) {
      const state = getState(sessionId);
      if (!Array.isArray(problems)) {
        throw new TypeError('problems must be an array');
      }
      state.activeProblems = problems.slice();
      return state;
    },
    setGuidelineDocuments(sessionId, corpus) {
      getState(sessionId);
      if (!Array.isArray(corpus)) {
        throw new TypeError('documents must be an array');
      }
      documents.set(sessionId, corpus.slice());
      return documentsFor(sessionId);
    },
    getGuidelineDocuments(sessionId) {
      getState(sessionId);
      return documentsFor(sessionId);
    },
    advanceVisit(sessionId) {
      const state = getState(sessionId);
      state.visitNumber += 1;
      return state.visitNumber;
    },
    runRound,
    getTrace() {
      return trace.slice();
    },
    clearTrace() {
      trace.length = 0;
    },
  };
}

/**
 * Patient-authored text of one claimed step batch. Messages produced by the
 * runtime or by other plugin notices carry their own `source.kind`, so only
 * the native `user` source drives an orchestration round.
 */
function patientText(messages) {
  if (!Array.isArray(messages)) return null;
  const parts = [];
  for (const message of messages) {
    if (!isPlainObject(message) || message.role !== 'user') continue;
    const source = isPlainObject(message.source) ? message.source : {};
    if (source.kind !== 'user') continue;
    const content = message.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
  }
  const text = parts.join('\n').trim();
  return text.length === 0 ? null : text;
}

/** Model-visible account of the plan the dialogue side must follow this turn. */
function formatPlanText(result) {
  const plan = Array.isArray(result?.mx?.plan) ? result.mx.plan : [];
  const version = Number.isInteger(result?.state?.planVersion) ? result.state.planVersion : 1;
  const round = Number.isInteger(result?.state?.rounds) ? result.state.rounds : 1;
  const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'mx-plan-updated';
  const lines = [`${PREFIX}: management plan v${version} (round ${round}, stop=${stopReason}).`];
  if (plan.length === 0) {
    lines.push('No guideline-backed management item was retrieved for this turn.');
  } else {
    lines.push('Management items:');
    for (const item of plan) {
      const citations = Array.isArray(item?.citations)
        ? item.citations.filter((citation) => typeof citation === 'string')
        : [];
      lines.push(`- ${item?.action ?? 'unspecified action'} [guideline: ${citations.length > 0 ? citations.join(', ') : 'none'}]`);
    }
  }
  const queries = Array.isArray(result?.mx?.queries) ? result.mx.queries : [];
  if (queries.length > 0) lines.push(`Retrieval queries: ${queries.join(' | ')}`);
  lines.push(`Dialogue chain: ${DIALOGUE_STEPS.join(' -> ')}`);
  return lines.join('\n');
}

/** One immutable user-role message the model actually reads this step. */
function createPlanMessage(result) {
  const text = formatPlanText(result);
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: PLAN_MESSAGE_KIND, form: 'notice', summary: boundSummary(text) },
  };
}

/**
 * Drive one orchestration round per real patient turn, then hand the resulting
 * management plan to the native dialogue model call. The native loop, tool
 * handling, and agent registry are untouched: this only extends the step.
 */
function createPreStepHandler(ctx, orchestrator) {
  const driven = new WeakMap();
  return async function onPreStep(payload, next) {
    const decision = await next();
    if (!isPlainObject(decision) || decision.kind !== 'enter') return decision;
    const agent = isPlainObject(payload) ? payload.agent : undefined;
    if (!isPlainObject(agent) || typeof agent.id !== 'string' || agent.id.trim().length === 0) {
      return decision;
    }
    const turn = isPlainObject(payload) ? payload.turn : undefined;
    if (!Number.isInteger(turn)) return decision;
    if (driven.get(agent) === turn) return decision;
    const text = patientText(decision.messages);
    if (text === null) return decision;
    driven.set(agent, turn);

    let result;
    try {
      const sessionId = agent.id;
      const state = orchestrator.getState(sessionId);
      result = orchestrator.runRound(sessionId, { text, visitNumber: state.visitNumber });
    } catch (error) {
      if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn('amie-mx-orchestrator: orchestration round failed at step start: %o', error);
      }
      return decision;
    }
    if (result.rejected === true) return { kind: 'reject' };
    if (result.classification.needsManagement !== true) return decision;
    return { ...decision, messages: [...decision.messages, createPlanMessage(result)] };
  };
}

/** The service already installed on this context, if any. */
function installedService(ctx) {
  try {
    const reflect = isPlainObject(ctx) ? ctx.reflect : undefined;
    if (reflect && typeof reflect.get === 'function') return reflect.get(SERVICE);
  } catch {
    // An unwired reflect surface must not hide the provider below.
  }
  return undefined;
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const installed = installedService(ctx);
  if (installed !== undefined) return installed;
  if (typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide must be a function');
  }
  const orchestrator = createOrchestrator(config);
  try {
    ctx.provide(SERVICE, orchestrator);
  } catch (error) {
    const late = installedService(ctx);
    if (late !== undefined) return late;
    throw error;
  }
  const disposers = [];
  if (typeof ctx.on === 'function') {
    const dispose = ctx.on('agent/pre-step', createPreStepHandler(ctx, orchestrator));
    if (typeof dispose === 'function') disposers.push(dispose);
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // A failed listener removal must not block trace cleanup.
        }
      }
      orchestrator.clearTrace();
    });
  }
  return orchestrator;
}

export const __internals = {
  SERVICE,
  PREFIX,
  DEFAULT_CONFIG,
  DIALOGUE_STEPS,
  normalizeConfig,
  tokenize,
  contentTokens,
  createOrchestrator,
  formatPlanText,
  createPlanMessage,
  patientText,
  createPreStepHandler,
  installedService,
};