// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'drugharness-skill-evolution';
export const inject = [];

const SERVICE_KEY = 'drugharnessSkillEvolution';
const MAX_EXPERIENCES = 512;
const MAX_HISTORY = 256;
const MAX_INSIGHTS = 128;
const DEFAULT_OBJECTIVE = 'session turn';
const MAX_OBJECTIVE_CHARS = 160;

const DECISIONS = new Set(['admit', 'reject', 'defer']);
const CONDITION_STATES = new Set(['supported', 'contradicted', 'unknown']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertStringArray(v, label) {
  if (!Array.isArray(v)) throw new TypeError(`${label} must be an array`);
  for (const item of v) assertNonEmptyString(item, `${label} item`);
  return v.slice();
}

function cloneJson(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

function pushBounded(list, item, max) {
  list.push(item);
  while (list.length > max) list.shift();
  return item;
}

// Human-readable text of a surface message payload, without trusting its shape.
function messageText(data) {
  if (!isPlainObject(data)) return '';
  const blocks = Array.isArray(data.content) ? data.content : null;
  if (blocks !== null) {
    const parts = [];
    for (const block of blocks) {
      if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        parts.push(block.text.trim());
      }
    }
    if (parts.length > 0) return parts.join(' ').replace(/\s+/g, ' ');
  }
  if (typeof data.text === 'string' && data.text.trim() !== '') return data.text.trim().replace(/\s+/g, ' ');
  return '';
}

function truncateObjective(text) {
  const normalized = text.trim().replace(/\s+/g, ' ');
  if (normalized === '') return '';
  return normalized.length > MAX_OBJECTIVE_CHARS ? normalized.slice(0, MAX_OBJECTIVE_CHARS) : normalized;
}

// ---------------------------------------------------------------------------
// Pure logic: experience records
// ---------------------------------------------------------------------------

export function makeExperience(input) {
  if (!isPlainObject(input)) throw new TypeError('experience input must be an object');
  const taskId = assertNonEmptyString(input.taskId, 'taskId');
  const objective = assertNonEmptyString(input.objective, 'objective');
  const steps = Array.isArray(input.steps) ? input.steps : [];
  const normalizedSteps = steps.map((s, i) => {
    if (!isPlainObject(s)) throw new TypeError(`steps[${i}] must be an object`);
    return {
      action: assertNonEmptyString(s.action, `steps[${i}].action`),
      observation: s.observation === undefined ? null : cloneJson(s.observation),
    };
  });
  const deliverable = input.deliverable === undefined ? null : cloneJson(input.deliverable);
  const feedback = input.feedback === undefined ? null : cloneJson(input.feedback);
  return {
    id: typeof input.id === 'string' && input.id ? input.id : randomUUID(),
    taskId,
    objective,
    constraints: Array.isArray(input.constraints) ? assertStringArray(input.constraints, 'constraints') : [],
    steps: normalizedSteps,
    deliverable,
    feedback,
    recordedAt: typeof input.recordedAt === 'number' ? input.recordedAt : Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Pure logic: conditional action hypothesis
// ---------------------------------------------------------------------------

export function makeHypothesis(input) {
  if (!isPlainObject(input)) throw new TypeError('hypothesis input must be an object');
  const goal = assertNonEmptyString(input.goal, 'goal');
  const condition = assertNonEmptyString(input.condition, 'condition');
  const currentAction = assertNonEmptyString(input.currentAction, 'currentAction');
  const recommendedAction = assertNonEmptyString(input.recommendedAction, 'recommendedAction');
  if (currentAction === recommendedAction) {
    throw new Error('recommendedAction must differ from currentAction');
  }
  const sources = assertStringArray(input.sources ?? [], 'sources');
  const unknowns = assertStringArray(input.unknowns ?? [], 'unknowns');
  const observable = input.observable === undefined ? true : Boolean(input.observable);
  return {
    id: typeof input.id === 'string' && input.id ? input.id : randomUUID(),
    goal,
    condition,
    currentAction,
    recommendedAction,
    sources,
    unknowns,
    observable,
  };
}

// Deterministic induction: pick the action that recurs in the most DISTINCT
// experiences of the batch whose recommended action differs from the current
// action, and whose condition is observable from recorded observations. Each
// experience votes at most once per action, and only experiences that actually
// exhibit the winning action are recorded as supporting sources, so unrelated
// tasks (for example the session that merely produced the event stream) never
// leak into the hypothesis provenance.
export function induceHypothesis(batch, insights = [], skills = [], history = []) {
  if (!Array.isArray(batch)) throw new TypeError('batch must be an array');
  if (batch.length === 0) return null;
  const counts = new Map();
  for (const exp of batch) {
    if (!isPlainObject(exp) || !Array.isArray(exp.steps)) continue;
    const taskId = typeof exp.taskId === 'string' && exp.taskId ? exp.taskId : null;
    const seenActions = new Set();
    for (const step of exp.steps) {
      if (!isPlainObject(step)) continue;
      if (typeof step.action !== 'string' || step.action.trim() === '') continue;
      if (seenActions.has(step.action)) continue;
      seenActions.add(step.action);
      const entry = counts.get(step.action) ?? { action: step.action, observation: null, n: 0, taskIds: [] };
      if (entry.n === 0) entry.observation = step.observation === undefined ? null : step.observation;
      entry.n += 1;
      if (taskId !== null && !entry.taskIds.includes(taskId)) entry.taskIds.push(taskId);
      counts.set(step.action, entry);
    }
  }
  if (counts.size === 0) return null;
  const ranked = [...counts.values()].sort((a, b) => b.n - a.n || String(a.action).localeCompare(String(b.action)));
  const top = ranked[0];
  if (top.n < 2) return null;
  const coveredBySkill = skills.some((s) => isPlainObject(s) && s.recommendedAction === top.action);
  if (coveredBySkill) return null;
  const priorRejections = history.filter((h) => isPlainObject(h) && h.decision === 'reject' && h.recommendedAction === top.action);
  if (priorRejections.length >= 2) return null;
  const sources = top.taskIds.slice();
  const contributors = batch.filter((exp) => isPlainObject(exp) && typeof exp.taskId === 'string' && sources.includes(exp.taskId));
  const insightNote = insights.find((i) => isPlainObject(i) && i.action === top.action);
  const sharedObjective = contributors.length > 0 && contributors.every((exp) => typeof exp.objective === 'string' && exp.objective === contributors[0].objective)
    ? contributors[0].objective
    : null;
  return makeHypothesis({
    goal: insightNote?.goal ?? sharedObjective ?? 'improve task outcome',
    condition: `observation of ${top.action} recurs across ${top.n} recorded experiences`,
    currentAction: 'repeat the observed action without adjustment',
    recommendedAction: top.action,
    sources,
    unknowns: insightNote?.unknowns ?? [],
    observable: top.observation !== undefined,
  });
}

// ---------------------------------------------------------------------------
// Pure logic: candidate skill version
// ---------------------------------------------------------------------------

export function buildCandidateSkill(hypothesis, parentVersion) {
  if (!isPlainObject(hypothesis)) throw new TypeError('hypothesis must be an object');
  const parent = parentVersion === undefined || parentVersion === null ? null : parentVersion;
  if (parent !== null && !isPlainObject(parent)) throw new TypeError('parentVersion must be an object or null');
  const version = parent === null ? 1 : (Number.isInteger(parent.version) ? parent.version + 1 : 1);
  return {
    id: randomUUID(),
    version,
    parentId: parent === null ? null : parent.id ?? null,
    goal: hypothesis.goal,
    condition: hypothesis.condition,
    recommendedAction: hypothesis.recommendedAction,
    currentAction: hypothesis.currentAction,
    sources: Array.isArray(hypothesis.sources) ? hypothesis.sources.slice() : [],
    unknowns: Array.isArray(hypothesis.unknowns) ? hypothesis.unknowns.slice() : [],
    intendedChange: `${hypothesis.currentAction} -> ${hypothesis.recommendedAction}`,
    admitted: false,
  };
}

// ---------------------------------------------------------------------------
// Pure logic: independent review
// ---------------------------------------------------------------------------

// Three-valued condition assessment. `supported` and `contradicted` are both
// reachable from a visible observation, so a contradicted condition is never
// silently reported as "unknown".
export function assessCondition(condition, visibleState) {
  assertNonEmptyString(condition, 'condition');
  if (!isPlainObject(visibleState)) return 'unknown';
  const supported = visibleState.condition === condition
    || (Array.isArray(visibleState.supports) && visibleState.supports.includes(condition));
  if (supported) return 'supported';
  const contradicted = visibleState.contradicts === condition
    || (Array.isArray(visibleState.contradictions) && visibleState.contradictions.includes(condition));
  if (contradicted) return 'contradicted';
  return 'unknown';
}

export function reviewCandidate(candidate, options = {}) {
  if (!isPlainObject(candidate)) throw new TypeError('candidate must be an object');
  const knownSources = Array.isArray(options.knownSources) ? options.knownSources : null;
  const trial = options.trial;
  const checks = [];
  let decision = 'admit';

  const sources = Array.isArray(candidate.sources) ? candidate.sources : [];
  if (sources.length === 0) {
    checks.push({ name: 'source-presence', ok: false, detail: 'no supporting sources recorded' });
    decision = 'defer';
  } else if (knownSources !== null) {
    const missing = sources.filter((s) => !knownSources.includes(s));
    if (missing.length > 0) {
      checks.push({ name: 'source-verification', ok: false, detail: `unverified sources: ${missing.join(', ')}` });
      decision = 'defer';
    } else {
      checks.push({ name: 'source-verification', ok: true, detail: 'all sources verified' });
    }
  } else {
    checks.push({ name: 'source-verification', ok: true, detail: 'no source registry supplied; presence only' });
  }

  if (typeof candidate.condition !== 'string' || candidate.condition.trim() === '') {
    checks.push({ name: 'condition-observable', ok: false, detail: 'condition missing' });
    decision = 'reject';
  } else {
    checks.push({ name: 'condition-observable', ok: true, detail: 'condition is a non-empty observable string' });
  }

  if (typeof candidate.recommendedAction !== 'string' || candidate.recommendedAction.trim() === '') {
    checks.push({ name: 'action-executable', ok: false, detail: 'recommended action missing' });
    decision = 'reject';
  } else if (candidate.recommendedAction === candidate.currentAction) {
    checks.push({ name: 'action-executable', ok: false, detail: 'no intended behavior change' });
    decision = 'reject';
  } else {
    checks.push({ name: 'action-executable', ok: true, detail: 'single intended behavior change present' });
  }

  if (trial !== undefined) {
    if (!isPlainObject(trial) || typeof trial.run !== 'function') {
      throw new TypeError('trial must be an object with a run function');
    }
    let trialResult;
    try {
      trialResult = trial.run(candidate);
    } catch (err) {
      trialResult = { ok: false, detail: `trial threw: ${err && err.message ? err.message : String(err)}` };
    }
    const ok = isPlainObject(trialResult) && trialResult.ok === true;
    checks.push({ name: 'targeted-trial', ok, detail: isPlainObject(trialResult) ? String(trialResult.detail ?? '') : 'invalid trial result' });
    if (!ok && decision === 'admit') decision = 'defer';
  }

  if (!DECISIONS.has(decision)) throw new Error('invalid review decision');
  return {
    decision,
    checks,
    unresolved: Array.isArray(candidate.unknowns) ? candidate.unknowns.slice() : [],
    reviewedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function createService() {
  const experiences = [];
  const insights = [];
  const history = [];
  const versions = [];
  let activeVersion = null;
  let batchSize = 8;
  let lastReview = null;
  let lastHypothesis = null;
  let lastCandidate = null;
  let inductionRounds = 0;
  let admittedCount = 0;
  let rejectedCount = 0;
  let deferredCount = 0;

  function recordExperience(input) {
    const exp = makeExperience(input);
    pushBounded(experiences, exp, MAX_EXPERIENCES);
    return exp;
  }

  function setBatchSize(n) {
    if (!Number.isInteger(n) || n <= 0) throw new TypeError('batchSize must be a positive integer');
    batchSize = n;
    return batchSize;
  }

  // Read-only observability: exposes the same condition assessment used by the
  // review path without admitting, rejecting, or counting anything.
  function inspectCondition(condition, visibleState) {
    const state = assessCondition(condition, visibleState);
    if (!CONDITION_STATES.has(state)) throw new Error('invalid condition state');
    return state;
  }

  // Read-only observability: re-runs the review criteria without side effects,
  // so a caller can see why a candidate would be rejected before induction.
  function inspectCandidate(candidate, options = {}) {
    return reviewCandidate(candidate, options);
  }

  function runInduction(options = {}) {
    const batch = experiences.slice(-batchSize);
    if (batch.length === 0) {
      return { hypothesis: null, candidate: null, review: null, reason: 'no experiences recorded' };
    }
    inductionRounds += 1;
    const hypothesis = induceHypothesis(batch, insights, versions.filter((v) => v.admitted), history);
    lastHypothesis = hypothesis;
    if (hypothesis === null) {
      return { hypothesis: null, candidate: null, review: null, reason: 'no reusable modification identified' };
    }
    const candidate = buildCandidateSkill(hypothesis, activeVersion);
    lastCandidate = candidate;
    const review = reviewCandidate(candidate, {
      knownSources: options.knownSources,
      trial: options.trial,
    });
    lastReview = review;
    if (review.decision === 'admit') {
      candidate.admitted = true;
      versions.push(candidate);
      activeVersion = candidate;
      admittedCount += 1;
    } else if (review.decision === 'reject') {
      rejectedCount += 1;
    } else {
      deferredCount += 1;
    }
    pushBounded(history, {
      candidateId: candidate.id,
      version: candidate.version,
      decision: review.decision,
      recommendedAction: candidate.recommendedAction,
      checks: review.checks,
      unresolved: review.unresolved,
      at: review.reviewedAt,
    }, MAX_HISTORY);
    pushBounded(insights, {
      action: candidate.recommendedAction,
      goal: candidate.goal,
      decision: review.decision,
      unknowns: review.unresolved,
    }, MAX_INSIGHTS);
    return { hypothesis, candidate, review };
  }

  // Outcome feedback is written back to the matched experience and to the
  // insight/history streams, so the next induction batch can sample it.
  function recordFeedback(feedback) {
    if (!isPlainObject(feedback)) throw new TypeError('feedback must be an object');
    const taskId = assertNonEmptyString(feedback.taskId, 'feedback.taskId');
    const outcome = feedback.outcome === undefined ? null : cloneJson(feedback.outcome);
    const note = typeof feedback.note === 'string' ? feedback.note : '';
    const at = Date.now();
    const entry = { taskId, outcome, note, at };

    const target = experiences.findLast((exp) => exp.taskId === taskId);
    if (target !== undefined) {
      target.feedback = { outcome: cloneJson(outcome), note, at };
    } else {
      pushBounded(experiences, makeExperience({ taskId, objective: 'outcome feedback', steps: [], feedback: entry }), MAX_EXPERIENCES);
    }

    pushBounded(insights, { action: 'outcome-feedback', goal: taskId, decision: 'observed', unknowns: note ? [note] : [] }, MAX_INSIGHTS);
    pushBounded(history, { taskId, outcome: cloneJson(outcome), note, decision: 'observed', at }, MAX_HISTORY);
    return entry;
  }

  function snapshot() {
    return {
      experiences: experiences.map((e) => ({ id: e.id, taskId: e.taskId, objective: e.objective, stepCount: e.steps.length })),
      insights: insights.slice(),
      history: history.slice(),
      versions: versions.map((v) => ({ id: v.id, version: v.version, parentId: v.parentId, admitted: v.admitted, recommendedAction: v.recommendedAction })),
      activeVersionId: activeVersion === null ? null : activeVersion.id,
      batchSize,
      lastReview,
      lastHypothesis,
      lastCandidate,
      counters: { inductionRounds, admittedCount, rejectedCount, deferredCount },
    };
  }

  return {
    recordExperience,
    setBatchSize,
    runInduction,
    recordFeedback,
    assessCondition: inspectCondition,
    reviewCandidate: inspectCandidate,
    snapshot,
    getActiveVersion: () => activeVersion,
    getExperiences: () => experiences.slice(),
    getHistory: () => history.slice(),
    getInsights: () => insights.slice(),
    getVersions: () => versions.slice(),
    getLastReview: () => lastReview,
  };
}

// ---------------------------------------------------------------------------
// Plugin apply
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (typeof ctx.provide !== 'function') throw new TypeError('ctx.provide is required');
  if (typeof ctx.on !== 'function') throw new TypeError('ctx.on is required');
  const service = createService();
  if (isPlainObject(config) && config.batchSize !== undefined) {
    service.setBatchSize(config.batchSize);
  }
  ctx.provide(SERVICE_KEY, service);

  // One open turn per session id. Steps are identified by the tool calls made
  // inside them, so recurring action identities survive across sessions.
  const pending = new Map();

  ctx.on('session/event', (session, event) => {
    if (!session || !event || typeof event.type !== 'string') return;
    const sessionId = typeof session.id === 'string' && session.id ? session.id : (typeof session.sessionId === 'string' ? session.sessionId : null);
    if (sessionId === null) return;
    const type = event.type;
    const data = event.data;
    if (type === 'turn/start') {
      pending.set(sessionId, {
        taskId: sessionId,
        objective: DEFAULT_OBJECTIVE,
        objectiveSettled: false,
        steps: [],
        toolNames: [],
        startedAt: Date.now(),
      });
      return;
    }
    const rec = pending.get(sessionId);
    if (!rec) return;
    if (type === 'user/message') {
      if (!rec.objectiveSettled) {
        const text = truncateObjective(messageText(data));
        if (text !== '') {
          rec.objective = text;
          rec.objectiveSettled = true;
        }
      }
      return;
    }
    if (type === 'tool/call') {
      const toolName = isPlainObject(data) && typeof data.name === 'string' ? data.name.trim() : '';
      if (toolName !== '' && !rec.toolNames.includes(toolName)) rec.toolNames.push(toolName);
      return;
    }
    if (type === 'step/end') {
      const action = rec.toolNames.length > 0 ? `tool:${rec.toolNames.slice().sort().join('+')}` : 'respond';
      rec.steps.push({ action, observation: data === undefined ? null : cloneJson(data) });
      rec.toolNames = [];
      return;
    }
    if (type === 'turn/end') {
      pending.delete(sessionId);
      try {
        service.recordExperience({
          taskId: rec.taskId,
          objective: rec.objective,
          steps: rec.steps,
          deliverable: data === undefined ? null : cloneJson(data),
          feedback: null,
        });
      } catch {
        // malformed events are ignored; the service stays consistent
      }
    }
  });

  return service;
}