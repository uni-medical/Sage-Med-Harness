// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'emr-agent-cfsa-orchestrator';
export const inject = [];

export const SERVICE = 'emrAgentCfsaOrchestrator';

export const DEFAULT_CONFIG = Object.freeze({
  maxObservations: 10,
  maxQueriesPerObservation: 5,
  baseTemperature: 0,
  temperatureStep: 0.1,
  temperatureFreeObservations: 5,
  maxErrorRetries: 5,
  maxSchemaLinkRetries: 5,
  candidateFirstThreshold: 80,
  candidateSecondThreshold: 90,
});

const PHASES = Object.freeze({
  INIT: 'init',
  SCHEMA_LINK: 'schema-link',
  SUFFICIENCY: 'sufficiency',
  OBSERVE: 'observe',
  DATA_CHECK: 'data-check',
  UPDATE: 'update',
  SQL_GEN: 'sql-gen',
  ERROR_FEEDBACK: 'error-feedback',
  DONE: 'done',
  FAILED: 'failed',
});

const ERROR_CLASSES = Object.freeze({
  SYNTACTIC: 'syntactic',
  SCHEMA_MISMATCH: 'schema-mismatch',
  NONE: 'none',
});

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function assertNonNegativeInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

export function normalizeConfig(raw = {}) {
  assertPlainObject(raw, 'config');
  const cfg = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (raw[key] !== undefined) cfg[key] = raw[key];
  }
  assertPositiveInt(cfg.maxObservations, 'maxObservations');
  assertPositiveInt(cfg.maxQueriesPerObservation, 'maxQueriesPerObservation');
  assertNonNegativeInt(cfg.temperatureFreeObservations, 'temperatureFreeObservations');
  assertNonNegativeInt(cfg.maxErrorRetries, 'maxErrorRetries');
  assertNonNegativeInt(cfg.maxSchemaLinkRetries, 'maxSchemaLinkRetries');
  assertFiniteNumber(cfg.baseTemperature, 'baseTemperature');
  assertFiniteNumber(cfg.temperatureStep, 'temperatureStep');
  if (cfg.temperatureStep < 0) throw new RangeError('temperatureStep must be >= 0');
  assertFiniteNumber(cfg.candidateFirstThreshold, 'candidateFirstThreshold');
  assertFiniteNumber(cfg.candidateSecondThreshold, 'candidateSecondThreshold');
  if (cfg.candidateFirstThreshold < 0 || cfg.candidateFirstThreshold > 100) {
    throw new RangeError('candidateFirstThreshold must be within [0,100]');
  }
  if (cfg.candidateSecondThreshold < 0 || cfg.candidateSecondThreshold > 100) {
    throw new RangeError('candidateSecondThreshold must be within [0,100]');
  }
  return Object.freeze(cfg);
}

// Temperature schedule: first N observations at baseTemperature, then +step each.
export function temperatureForObservation(observationIndex, config = DEFAULT_CONFIG) {
  assertNonNegativeInt(observationIndex, 'observationIndex');
  const cfg = normalizeConfig(config);
  if (observationIndex < cfg.temperatureFreeObservations) return cfg.baseTemperature;
  const extra = observationIndex - cfg.temperatureFreeObservations + 1;
  return cfg.baseTemperature + cfg.temperatureStep * extra;
}

// Classify a SQL execution outcome into the paper's three error categories.
export function classifySqlOutcome(outcome) {
  assertPlainObject(outcome, 'outcome');
  const { error, rowCount, columns } = outcome;
  if (error !== undefined && error !== null) {
    const msg = String(error);
    if (/syntax|parse|unexpected token|near "/i.test(msg)) {
      return ERROR_CLASSES.SYNTACTIC;
    }
    return ERROR_CLASSES.SCHEMA_MISMATCH;
  }
  if (rowCount === 0) return ERROR_CLASSES.SCHEMA_MISMATCH;
  if (Array.isArray(columns) && columns.length === 0) return ERROR_CLASSES.SCHEMA_MISMATCH;
  return ERROR_CLASSES.NONE;
}

// Decide the next controller action.  The sufficiency phase always asks for the
// SQL Sufficiency Assessment; the observation/SQL choices happen only after the
// assessment result has been folded into the state by advance().
export function nextAction(state, config = DEFAULT_CONFIG) {
  assertPlainObject(state, 'state');
  const cfg = normalizeConfig(config);
  const phase = state.phase;
  if (phase === PHASES.DONE) {
    return { phase, action: 'stop', reason: state.reason || 'success' };
  }
  if (phase === PHASES.FAILED) {
    return { phase, action: 'stop', reason: state.reason || 'failed' };
  }
  if (phase === PHASES.INIT) {
    return { phase: PHASES.SCHEMA_LINK, action: 'schema-link' };
  }
  if (phase === PHASES.SCHEMA_LINK) {
    if (state.relinkNeeded) {
      if ((state.schemaLinkRetries ?? 0) >= cfg.maxSchemaLinkRetries) {
        return { phase: PHASES.FAILED, action: 'stop', reason: 'schema-link-budget-exhausted' };
      }
      return {
        phase: PHASES.SCHEMA_LINK,
        action: 'relink-schema',
        attempt: state.schemaLinkRetries ?? 0,
        feedback: state.lastError ?? null,
      };
    }
    return { phase: PHASES.SUFFICIENCY, action: 'assess-sufficiency' };
  }
  if (phase === PHASES.SUFFICIENCY) {
    return {
      phase: PHASES.SUFFICIENCY,
      action: 'assess-sufficiency',
      guideline: state.guideline ?? null,
      missing: Array.isArray(state.missing) ? [...state.missing] : [],
    };
  }
  if (phase === PHASES.OBSERVE) {
    if ((state.observationCount ?? 0) >= cfg.maxObservations) {
      return { phase: PHASES.FAILED, action: 'stop', reason: 'observation-budget-exhausted' };
    }
    return {
      phase: PHASES.OBSERVE,
      action: 'generate-observation-sql',
      observationIndex: state.observationCount ?? 0,
      maxQueries: cfg.maxQueriesPerObservation,
      temperature: temperatureForObservation(state.observationCount ?? 0, cfg),
      missing: Array.isArray(state.missing) ? [...state.missing] : [],
    };
  }
  if (phase === PHASES.DATA_CHECK) {
    return { phase: PHASES.DATA_CHECK, action: 'check-data-sufficiency' };
  }
  if (phase === PHASES.UPDATE) {
    return { phase: PHASES.UPDATE, action: 'update-schema-guideline' };
  }
  if (phase === PHASES.SQL_GEN) {
    if ((state.errorRetries ?? 0) >= cfg.maxErrorRetries) {
      return { phase: PHASES.FAILED, action: 'stop', reason: 'error-retry-budget-exhausted' };
    }
    if (state.errorClass === ERROR_CLASSES.SYNTACTIC) {
      return {
        phase: PHASES.SQL_GEN,
        action: 'regenerate-sql',
        attempt: state.errorRetries ?? 0,
        feedback: state.lastError ?? null,
      };
    }
    return { phase: PHASES.SQL_GEN, action: 'generate-sql', guideline: state.guideline ?? null };
  }
  if (phase === PHASES.ERROR_FEEDBACK) {
    return { phase: PHASES.ERROR_FEEDBACK, action: 'classify-sql-outcome' };
  }
  throw new Error(`unknown phase: ${String(phase)}`);
}

// Advance state by applying an event. Returns a new frozen state.
export function advance(state, event, config = DEFAULT_CONFIG) {
  assertPlainObject(state, 'state');
  assertPlainObject(event, 'event');
  const cfg = normalizeConfig(config);
  const next = { ...state };
  const type = event.type;
  if (type === 'schema-linked') {
    next.phase = PHASES.SUFFICIENCY;
    next.guideline = event.guideline ?? next.guideline ?? null;
    next.missing = Array.isArray(event.missing) ? [...event.missing] : next.missing ?? [];
    next.linkedColumns = Array.isArray(event.columns) ? [...event.columns] : next.linkedColumns ?? [];
    next.sufficient = false;
    next.relinkNeeded = false;
  } else if (type === 'sufficiency-assessed') {
    next.sufficient = Boolean(event.sufficient);
    next.phase = next.sufficient ? PHASES.SQL_GEN : PHASES.OBSERVE;
  } else if (type === 'observation-executed') {
    next.observationCount = (next.observationCount ?? 0) + 1;
    next.phase = PHASES.DATA_CHECK;
  } else if (type === 'data-checked') {
    next.informative = Boolean(event.informative);
    next.phase = next.informative ? PHASES.UPDATE : PHASES.SUFFICIENCY;
  } else if (type === 'schema-updated') {
    next.guideline = event.guideline ?? next.guideline ?? null;
    if (Array.isArray(event.missing)) next.missing = [...event.missing];
    next.sufficient = false;
    next.phase = PHASES.SUFFICIENCY;
  } else if (type === 'sql-generated') {
    next.errorClass = ERROR_CLASSES.NONE;
    next.lastError = null;
    next.phase = PHASES.ERROR_FEEDBACK;
  } else if (type === 'sql-outcome') {
    const outcome = event.outcome ?? {};
    const cls = classifySqlOutcome(outcome);
    next.errorClass = cls;
    next.lastError = outcome.error === undefined || outcome.error === null ? null : String(outcome.error);
    if (cls === ERROR_CLASSES.NONE) {
      next.phase = PHASES.DONE;
      next.reason = 'success';
    } else if (cls === ERROR_CLASSES.SYNTACTIC) {
      next.errorRetries = (next.errorRetries ?? 0) + 1;
      if (next.errorRetries >= cfg.maxErrorRetries) {
        next.phase = PHASES.FAILED;
        next.reason = 'error-retry-budget-exhausted';
      } else {
        next.phase = PHASES.SQL_GEN;
      }
    } else {
      next.schemaLinkRetries = (next.schemaLinkRetries ?? 0) + 1;
      next.relinkNeeded = true;
      next.phase = PHASES.SCHEMA_LINK;
    }
  } else {
    throw new Error(`unknown event type: ${String(type)}`);
  }
  return Object.freeze(next);
}

export function createInitialState(meta = {}) {
  assertPlainObject(meta, 'meta');
  return Object.freeze({
    id: meta.id ?? randomUUID(),
    phase: PHASES.INIT,
    schema: meta.schema ?? null,
    manual: meta.manual ?? null,
    memo: meta.memo ?? null,
    guideline: meta.guideline ?? null,
    missing: Array.isArray(meta.missing) ? [...meta.missing] : [],
    linkedColumns: Array.isArray(meta.linkedColumns) ? [...meta.linkedColumns] : [],
    sufficient: false,
    informative: false,
    observationCount: 0,
    errorRetries: 0,
    schemaLinkRetries: 0,
    errorClass: ERROR_CLASSES.NONE,
    lastError: null,
    relinkNeeded: false,
    reason: null,
  });
}

// CMA: two-round candidate matching with thresholds.  Exact normalized names
// score 100, substring aliases score 85, and remaining names score by coverage
// of the target's character set (so `heat` covers 4/5 of `heartrate` = 80).
export function matchCandidates(target, candidates, config = DEFAULT_CONFIG) {
  if (typeof target !== 'string' || target.length === 0) {
    throw new TypeError('target must be a non-empty string');
  }
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  const cfg = normalizeConfig(config);
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const t = norm(target);
  if (!t) throw new TypeError('target must contain at least one alphanumeric character');
  const targetChars = new Set(t.split(''));
  const scored = [];
  for (const c of candidates) {
    if (c === null || typeof c !== 'object') continue;
    const label = c.name ?? c.label ?? '';
    const n = norm(label);
    if (!n) continue;
    let score = 0;
    if (n === t) score = 100;
    else if (n.includes(t) || t.includes(n)) score = 85;
    else {
      let common = 0;
      for (const ch of new Set(n)) if (targetChars.has(ch)) common += 1;
      score = Math.round((common / targetChars.size) * 100);
    }
    scored.push({ ...c, score });
  }
  const first = scored.filter((c) => c.score >= cfg.candidateFirstThreshold);
  const second = first.filter((c) => c.score >= cfg.candidateSecondThreshold);
  return Object.freeze({ first: Object.freeze(first), second: Object.freeze(second) });
}

// ---------------------------------------------------------------------------
// Controller-facing text helpers.  The loop extension below uses these to turn
// real assistant output into the next controller state and the next real user
// message; they stay pure so the phase walk can be tested without a host.
// ---------------------------------------------------------------------------

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && block.type === 'text' && typeof block.text === 'string') return block.text;
      return '';
    })
    .join('\n');
}

export function isEmrOrchestrationTask(text) {
  if (typeof text !== 'string') return false;
  return /\[Schema Information\]/i.test(text) && /\[(Cohort Selection|Features)\]/i.test(text);
}

export function parseSchemaGuideline(text) {
  const source = String(text ?? '');
  const match = source.match(/\[Schema Guideline\]\s*:\s*([^\n]+)/i);
  const raw = match ? match[1] : source;
  return raw.trim().replace(/[.。]\s*$/, '').slice(0, 2000);
}

// The paper requires Schema Linking to annotate the information it could not
// map.  Keep that annotation on the state so later observation prompts carry it.
export function parseMissingInformation(guideline) {
  const text = String(guideline ?? '');
  const explicit = text.match(/missing(?:\s+information)?\s*:\s*([^.;\n]+)/i);
  if (explicit) return [explicit[1].trim()];
  if (/not\s+documented|unknown|unresolved|missing/i.test(text)) return [text.trim()];
  return [];
}

// Schema Linking also reports which database columns it mapped.  Those columns
// are what the observation step must inspect when the guideline is incomplete.
export function parseLinkedColumns(text) {
  const columns = [];
  const source = String(text ?? '');
  const re = /Columns?\s*:\s*([^\n\[]+)/gi;
  let match;
  while ((match = re.exec(source)) !== null) {
    for (const part of match[1].split(/[,;]/)) {
      const name = part.trim().split(/\s+/).pop();
      if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) columns.push(name);
    }
  }
  return [...new Set(columns)];
}

export function parseSufficiency(text) {
  const source = String(text ?? '');
  if (/need\s+more\s+information|not\s+sufficient|insufficient/i.test(source)) return false;
  if (/<correct>|\bcorrect\b|sufficient/i.test(source)) return true;
  return null;
}

export function buildSufficiencyRequest(state, config = DEFAULT_CONFIG) {
  const cfg = normalizeConfig(config);
  const guideline = state?.guideline ?? '(none)';
  const missing = Array.isArray(state?.missing) && state.missing.length ? state.missing.join('; ') : 'none';
  return [
    'SQL Sufficiency Assessment (CFSA step 2).',
    `Schema guideline from linking: ${guideline}`,
    `Missing-information annotation: ${missing}`,
    'Decide whether the linked schema is sufficient to answer the cohort selection and feature extraction request.',
    'Return <output><correct></output> when the schema is sufficient; otherwise return <output><need more information></output> and name what is missing.',
    `Do not generate the final SQL yet. Observation budget: at most ${cfg.maxObservations} observations with at most ${cfg.maxQueriesPerObservation} SQL queries each.`,
  ].join('\n');
}

export function buildSqlGenerationRequest(state, config = DEFAULT_CONFIG) {
  const cfg = normalizeConfig(config);
  return [
    'SQL Generation (CFSA step 3).',
    `Schema guideline: ${state?.guideline ?? '(none)'}`,
    'The SQL Sufficiency Assessment returned <correct>. Write the final SQL query for the cohort selection and feature extraction.',
    `Return exactly one <SQL query>...</SQL query> block. Error Feedback allows ${cfg.maxErrorRetries} retries for the generated SQL.`,
  ].join('\n');
}

export function buildObservationRequest(state, action, config = DEFAULT_CONFIG) {
  const cfg = normalizeConfig(config);
  const maxQueries = action?.maxQueries ?? cfg.maxQueriesPerObservation;
  const missing = Array.isArray(state?.missing) && state.missing.length
    ? state.missing.join('; ')
    : 'the information identified as missing by schema linking';
  const columns = Array.isArray(state?.linkedColumns) && state.linkedColumns.length
    ? state.linkedColumns.join(', ')
    : 'the columns named by schema linking';
  return [
    'SQL-based Observation (CFSA step 3).',
    'The SQL Sufficiency Assessment returned <need more information>.',
    `Missing information to resolve: ${missing}.`,
    `Linked columns to inspect: ${columns}.`,
    `Generate observation SQL with at most ${maxQueries} SQL queries (observation ${(action?.observationIndex ?? 0) + 1} of at most ${cfg.maxObservations}), temperature ${action?.temperature ?? 0}.`,
    'Return the queries inside a <SQL queries>...</SQL queries> block. Do not write the final cohort SQL yet.',
  ].join('\n');
}

function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

// Decides the next real model call or the controller's termination.  Returns
// null when the turn should close (no further controller step).
export function planControllerStep(entry, assistantText, config = DEFAULT_CONFIG) {
  const cfg = normalizeConfig(config);
  if (!entry || entry.terminal) return null;
  const phase = entry.phase;
  if (phase === 'schema-link') {
    const guideline = parseSchemaGuideline(assistantText);
    const linkedColumns = parseLinkedColumns(assistantText);
    const missing = [...new Set([...parseMissingInformation(guideline), ...linkedColumns])];
    entry.guideline = guideline;
    entry.state = advance(entry.state, { type: 'schema-linked', guideline, missing, columns: linkedColumns }, cfg);
    const action = nextAction(entry.state, cfg);
    if (action.action !== 'assess-sufficiency') {
      entry.terminal = true;
      return null;
    }
    entry.phase = 'sufficiency';
    return { action, message: buildSufficiencyRequest(entry.state, cfg) };
  }
  if (phase === 'sufficiency') {
    const sufficient = parseSufficiency(assistantText);
    if (sufficient === null) {
      entry.terminal = true;
      return null;
    }
    entry.state = advance(entry.state, { type: 'sufficiency-assessed', sufficient }, cfg);
    const action = nextAction(entry.state, cfg);
    if (action.action === 'generate-sql') {
      entry.phase = 'sql-generation';
      return { action, message: buildSqlGenerationRequest(entry.state, cfg) };
    }
    if (action.action === 'generate-observation-sql') {
      entry.phase = 'observation-sql';
      return { action, message: buildObservationRequest(entry.state, action, cfg) };
    }
    entry.terminal = true;
    return null;
  }
  if (phase === 'sql-generation') {
    entry.state = advance(entry.state, { type: 'sql-generated' }, cfg);
    entry.phase = 'awaiting-execution';
    entry.terminal = true;
    return null;
  }
  // Observation SQL was requested, but no SQL executor is bound in this
  // environment.  Close honestly instead of inventing rows or a data check.
  entry.terminal = true;
  return null;
}

// ---------------------------------------------------------------------------
// Loop extension.  The native ReAct loop is retained; this extension gates each
// turn's stop boundary, reads the real assistant output from session events,
// advances the CFSA state, and injects the next controller step as a real user
// message.  It therefore changes the next actual model request and the turn's
// termination; it does not replace AgentFactory.
// ---------------------------------------------------------------------------

export function installController(ctx, config = DEFAULT_CONFIG) {
  const cfg = normalizeConfig(config);
  const sessions = new WeakMap();
  const lastAssistant = new Map();

  const stopEvent = ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'assistant/message') return;
    const text = messageText(event.data?.message?.content).trim();
    if (text) lastAssistant.set(session.id, text);
  }, { global: true });

  const stopPreStep = ctx.on('agent/pre-step', (payload, next) => {
    const agent = payload?.agent;
    if (agent) {
      const task = (payload.messages ?? []).map((message) => messageText(message.content)).join('\n');
      const previous = sessions.get(agent);
      if (isEmrOrchestrationTask(task) && (!previous || previous.terminal)) {
        const state = createInitialState({ id: agent.id });
        sessions.set(agent, { state, phase: 'schema-link', terminal: false, guideline: null });
      }
    }
    return next();
  }, { global: true });

  const stopTurn = ctx.on('agent/turn-stopping', (payload) => {
    const agent = payload?.agent;
    if (!agent) return;
    const entry = sessions.get(agent);
    if (!entry || entry.terminal) return;
    const sessionId = agent.session?.id ?? agent.id;
    const output = lastAssistant.get(sessionId);
    if (!output) {
      entry.terminal = true;
      console.error('[emr-agent-cfsa-orchestrator] controller stopped: no assistant text for session ' + sessionId);
      return;
    }
    let plan = null;
    try {
      plan = planControllerStep(entry, output, cfg);
    } catch (error) {
      entry.terminal = true;
      console.error('[emr-agent-cfsa-orchestrator] controller failure: ' + (error instanceof Error ? error.message : String(error)));
      return;
    }
    if (plan && plan.message) agent.inject(userMessage(plan.message));
  }, { global: true });

  return () => {
    stopEvent?.();
    stopPreStep?.();
    stopTurn?.();
  };
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const service = Object.freeze({
    config: cfg,
    createInitialState: (meta) => createInitialState(meta),
    nextAction: (state) => nextAction(state, cfg),
    advance: (state, event) => advance(state, event, cfg),
    temperatureForObservation: (index) => temperatureForObservation(index, cfg),
    classifySqlOutcome,
    matchCandidates: (target, candidates) => matchCandidates(target, candidates, cfg),
    planControllerStep: (entry, text) => planControllerStep(entry, text, cfg),
  });
  ctx.provide(SERVICE, service);
  installController(ctx, cfg);
}