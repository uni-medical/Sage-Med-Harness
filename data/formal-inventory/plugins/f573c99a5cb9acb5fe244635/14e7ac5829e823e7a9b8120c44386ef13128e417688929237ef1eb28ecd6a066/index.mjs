// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'polaris-eval-feedback';
export const inject = [];

const PREFIX = 'polarisEvalFeedback';

const DIMENSIONS = [
  'medicalSafety',
  'clinicalReadiness',
  'patientEducation',
  'bedsideManner',
  'conversationQuality',
];

const EVAL_KINDS = ['iso-eval', 'conversational'];

const LOOP_STAGES = ['deploy', 'collect', 'label', 'train', 'repeat'];

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function normalizeTasks(tasks) {
  if (tasks === undefined || tasks === null) return [];
  if (!Array.isArray(tasks)) {
    throw new TypeError('supportAgentTasks must be an array of strings');
  }
  return tasks.map((t, i) => {
    assertNonEmptyString(t, `supportAgentTasks[${i}]`);
    return t.trim();
  });
}

function normalizeCandidates(candidates) {
  if (!Array.isArray(candidates) || candidates.length < 2) {
    throw new TypeError('candidates must be an array with at least 2 entries');
  }
  const seen = new Set();
  return candidates.map((c, i) => {
    if (!isPlainObject(c)) {
      throw new TypeError(`candidates[${i}] must be an object`);
    }
    assertNonEmptyString(c.id, `candidates[${i}].id`);
    assertNonEmptyString(c.text, `candidates[${i}].text`);
    if (seen.has(c.id)) {
      throw new TypeError(`duplicate candidate id: ${c.id}`);
    }
    seen.add(c.id);
    return { id: c.id, text: c.text };
  });
}

function normalizeRanking(ranking, candidateIds) {
  if (!Array.isArray(ranking) || ranking.length === 0) {
    throw new TypeError('ranking must be a non-empty array of candidate ids');
  }
  const known = new Set(candidateIds);
  const seen = new Set();
  for (let i = 0; i < ranking.length; i += 1) {
    const id = ranking[i];
    assertNonEmptyString(id, `ranking[${i}]`);
    if (!known.has(id)) {
      throw new TypeError(`ranking references unknown candidate id: ${id}`);
    }
    if (seen.has(id)) {
      throw new TypeError(`ranking contains duplicate id: ${id}`);
    }
    seen.add(id);
  }
  return ranking.slice();
}

function normalizeUnacceptable(unacceptable, candidateIds) {
  if (unacceptable === undefined || unacceptable === null) return new Set();
  if (!Array.isArray(unacceptable)) {
    throw new TypeError('unacceptable must be an array of candidate ids');
  }
  const known = new Set(candidateIds);
  const out = new Set();
  for (let i = 0; i < unacceptable.length; i += 1) {
    const id = unacceptable[i];
    assertNonEmptyString(id, `unacceptable[${i}]`);
    if (!known.has(id)) {
      throw new TypeError(`unacceptable references unknown candidate id: ${id}`);
    }
    out.add(id);
  }
  return out;
}

function normalizeRewrite(rewrite, tasks) {
  if (rewrite === undefined || rewrite === null) return null;
  if (!isPlainObject(rewrite)) {
    throw new TypeError('rewrite must be an object when provided');
  }
  assertNonEmptyString(rewrite.text, 'rewrite.text');
  if (!Array.isArray(rewrite.conformsToTasks)) {
    throw new TypeError('rewrite.conformsToTasks must be an array of task strings');
  }
  const declared = rewrite.conformsToTasks.map((t, i) => {
    assertNonEmptyString(t, `rewrite.conformsToTasks[${i}]`);
    return t.trim();
  });
  const taskSet = new Set(tasks);
  const missing = declared.filter((t) => !taskSet.has(t));
  return {
    text: rewrite.text,
    conformsToTasks: declared,
    missingTasks: missing,
    conforms: missing.length === 0 && declared.length > 0,
  };
}

/**
 * Build pairwise preference samples following the Polaris RLHF data rules.
 * Pure function: no I/O, no model calls.
 */
export function buildPreferencePairs(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('input must be an object');
  }
  const tasks = normalizeTasks(input.supportAgentTasks);
  const candidates = normalizeCandidates(input.candidates);
  const candidateIds = candidates.map((c) => c.id);
  const ranking = normalizeRanking(input.ranking, candidateIds);
  const unacceptable = normalizeUnacceptable(input.unacceptable, candidateIds);
  const rewrite = normalizeRewrite(input.rewrite, tasks);

  const byId = new Map(candidates.map((c) => [c.id, c]));
  const pairs = [];
  const excluded = [];

  if (rewrite) {
    if (!rewrite.conforms) {
      excluded.push({
        reason: 'rewrite-violates-support-agent-tasks',
        missingTasks: rewrite.missingTasks.slice(),
      });
    } else {
      for (const c of candidates) {
        pairs.push({
          preferred: { id: '__rewrite__', text: rewrite.text },
          rejected: { id: c.id, text: c.text },
          source: 'rewrite',
        });
      }
    }
  } else {
    for (let i = 0; i < ranking.length; i += 1) {
      for (let j = i + 1; j < ranking.length; j += 1) {
        const betterId = ranking[i];
        const worseId = ranking[j];
        if (unacceptable.has(betterId)) {
          excluded.push({
            reason: 'preferred-marked-unacceptable',
            preferredId: betterId,
            rejectedId: worseId,
          });
          continue;
        }
        pairs.push({
          preferred: { id: betterId, text: byId.get(betterId).text },
          rejected: { id: worseId, text: byId.get(worseId).text },
          source: 'ranking',
        });
      }
    }
  }

  return {
    pairs,
    excluded,
    stats: {
      candidateCount: candidates.length,
      pairCount: pairs.length,
      excludedCount: excluded.length,
      usedRewrite: Boolean(rewrite && rewrite.conforms),
      unacceptableCount: unacceptable.size,
    },
  };
}

/**
 * Aggregate expert capability-evaluation records into per-dimension pass rates.
 */
export function summarizeCapabilityEval(records) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  const buckets = new Map();
  for (const d of DIMENSIONS) {
    buckets.set(d, { dimension: d, total: 0, passed: 0, failed: 0, byKind: {} });
  }
  const failures = [];
  records.forEach((r, idx) => {
    if (!isPlainObject(r)) {
      throw new TypeError(`records[${idx}] must be an object`);
    }
    if (!DIMENSIONS.includes(r.dimension)) {
      throw new TypeError(`records[${idx}].dimension is not a known dimension: ${r.dimension}`);
    }
    if (!EVAL_KINDS.includes(r.kind)) {
      throw new TypeError(`records[${idx}].kind must be one of ${EVAL_KINDS.join(', ')}`);
    }
    if (typeof r.passed !== 'boolean') {
      throw new TypeError(`records[${idx}].passed must be a boolean`);
    }
    const b = buckets.get(r.dimension);
    b.total += 1;
    if (r.passed) b.passed += 1;
    else b.failed += 1;
    if (!b.byKind[r.kind]) b.byKind[r.kind] = { total: 0, passed: 0 };
    b.byKind[r.kind].total += 1;
    if (r.passed) b.byKind[r.kind].passed += 1;
    if (!r.passed) {
      failures.push({
        dimension: r.dimension,
        kind: r.kind,
        caseId: typeof r.caseId === 'string' ? r.caseId : null,
        note: typeof r.note === 'string' ? r.note : null,
      });
    }
  });
  const dimensions = DIMENSIONS.map((d) => {
    const b = buckets.get(d);
    return {
      dimension: d,
      total: b.total,
      passed: b.passed,
      failed: b.failed,
      passRate: b.total === 0 ? null : b.passed / b.total,
      byKind: b.byKind,
    };
  });
  const total = dimensions.reduce((s, d) => s + d.total, 0);
  const passed = dimensions.reduce((s, d) => s + d.passed, 0);
  return {
    dimensions,
    failures,
    overall: { total, passed, passRate: total === 0 ? null : passed / total },
  };
}

/**
 * Validate an iterative data-loop ledger (deploy -> collect -> label -> train -> repeat).
 */
export function validateIterationLedger(rounds) {
  if (!Array.isArray(rounds)) {
    throw new TypeError('rounds must be an array');
  }
  const issues = [];
  let lastRound = 0;
  rounds.forEach((r, idx) => {
    if (!isPlainObject(r)) {
      throw new TypeError(`rounds[${idx}] must be an object`);
    }
    assertFiniteNumber(r.round, `rounds[${idx}].round`);
    if (!Number.isInteger(r.round) || r.round < 1) {
      throw new TypeError(`rounds[${idx}].round must be a positive integer`);
    }
    if (r.round <= lastRound) {
      issues.push({ round: r.round, issue: 'round-not-increasing' });
    }
    lastRound = Math.max(lastRound, r.round);
    if (!Array.isArray(r.stages)) {
      throw new TypeError(`rounds[${idx}].stages must be an array`);
    }
    const stages = r.stages.map((s, si) => {
      assertNonEmptyString(s, `rounds[${idx}].stages[${si}]`);
      return s.trim();
    });
    const unknown = stages.filter((s) => !LOOP_STAGES.includes(s));
    if (unknown.length > 0) {
      issues.push({ round: r.round, issue: 'unknown-stage', stages: unknown });
    }
    const missing = LOOP_STAGES.filter((s) => !stages.includes(s));
    if (missing.length > 0) {
      issues.push({ round: r.round, issue: 'missing-stage', stages: missing });
    }
  });
  return { ok: issues.length === 0, issues, roundCount: rounds.length };
}

const SERVICE_STATE = new WeakMap();

/**
 * Real sessions report a failed tool call as a `tool/result` event whose
 * model-facing message carries `isError: true`; the session log has no
 * `tool/error` event type. Accept both the session-event envelope (`data`)
 * and a bare payload so direct recordEvent callers keep working.
 */
function isFailedToolResult(event) {
  const payload = isPlainObject(event.data) ? event.data : event;
  const message = payload && isPlainObject(payload.message) ? payload.message : null;
  if (message) return message.isError === true;
  return Boolean(payload && payload.isError === true);
}

/**
 * Deterministic evaluation service exposed on ctx.
 */
export function createEvaluationService() {
  const sessions = new Map();
  const events = [];

  function ensureSession(sessionId) {
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, {
        sessionId,
        createdAt: Date.now(),
        turnStarts: 0,
        turnEnds: 0,
        stepStarts: 0,
        stepEnds: 0,
        toolCalls: 0,
        toolFailures: 0,
        eventCount: 0,
      });
    }
    return sessions.get(sessionId);
  }

  const service = {
    recordEvent(sessionId, event) {
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new TypeError('sessionId must be a non-empty string');
      }
      if (!isPlainObject(event)) {
        throw new TypeError('event must be an object');
      }
      const rec = ensureSession(sessionId);
      rec.eventCount += 1;
      const type = typeof event.type === 'string' ? event.type : '';
      if (type === 'turn/start') rec.turnStarts += 1;
      else if (type === 'turn/end') rec.turnEnds += 1;
      else if (type === 'step/start') rec.stepStarts += 1;
      else if (type === 'step/end') rec.stepEnds += 1;
      else if (type === 'tool/call') rec.toolCalls += 1;
      else if (type === 'tool/error' || type === 'tool/failure') rec.toolFailures += 1;
      else if (type === 'tool/result' && isFailedToolResult(event)) rec.toolFailures += 1;
      events.push({ sessionId, type, at: Date.now() });
      if (events.length > 1000) events.shift();
      return { sessionId, type, eventCount: rec.eventCount };
    },
    snapshot(sessionId) {
      if (!sessions.has(sessionId)) return null;
      return { ...sessions.get(sessionId) };
    },
    listSessions() {
      return Array.from(sessions.keys());
    },
    recentEvents(limit = 20) {
      const n = Number.isInteger(limit) && limit > 0 ? limit : 20;
      return events.slice(-n);
    },
    buildPreferencePairs,
    summarizeCapabilityEval,
    validateIterationLedger,
  };
  // State is tracked out-of-band so dispose() can release it without widening
  // the frozen public service surface.
  SERVICE_STATE.set(service, { sessions, events });
  return service;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const service = createEvaluationService();
  const serviceName = `${PREFIX}Service`;

  if (typeof ctx.provide === 'function') {
    ctx.provide(serviceName, service);
  }

  let offSessionEvent = null;
  if (typeof ctx.on === 'function') {
    offSessionEvent = ctx.on('session/event', (session, event) => {
      try {
        const sessionId =
          (session && (session.id || (session.header && session.header.id))) ||
          (event && event.sessionId) ||
          'unknown';
        service.recordEvent(String(sessionId), event || {});
      } catch {
        // observation must never break the host session
      }
    });
  }

  const maxReportedTokens =
    isPlainObject(config) && Number.isFinite(config.maxReportedTokens)
      ? config.maxReportedTokens
      : null;

  return {
    name,
    serviceName,
    service,
    maxReportedTokens,
    dispose() {
      if (typeof offSessionEvent === 'function') {
        try {
          offSessionEvent();
        } catch {
          // listener already released by the host
        }
        offSessionEvent = null;
      }
      return sessionsClear(service);
    },
  };
}

function sessionsClear(service) {
  const state = service && SERVICE_STATE.get(service);
  if (!state) return false;
  state.sessions.clear();
  state.events.length = 0;
  SERVICE_STATE.delete(service);
  return true;
}

export default { name, inject, apply };
