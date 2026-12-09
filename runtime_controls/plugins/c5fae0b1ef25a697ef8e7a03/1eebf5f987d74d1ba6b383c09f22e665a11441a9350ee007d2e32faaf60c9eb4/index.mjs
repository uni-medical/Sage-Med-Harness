// LOCKED: false
// LOCKED: false
// MEDEA-style deterministic evaluation feedback.
//
// This is a pure extension plugin: it observes the native `session/event` stream,
// keeps per-session counters, exposes them through a read-only prefixed service,
// and renders the latest observation into a model-visible system-prompt section.
// It does not create agents, does not replace the agent loop, and never calls a model.
//
// The observed window is a session's *execution* log: the runtime appends its
// environment records (`permission/preset`, `sandbox/mode`, `approval/policy`) while
// it constructs the Agent, before any turn or input exists. Those records describe
// the policy an Agent runs under, not what the Agent did, so they are not part of the
// execution log the counters describe.

export const name = 'medea-eval-feedback';
export const inject = ['systemPrompt'];

const PREFIX = 'medeaEvalFeedback';
const SERVICE = `${PREFIX}Service`;
const SECTION = `${PREFIX}Status`;

// ---------- pure logic ----------

export function clamp01(x) {
  if (typeof x !== 'number' || Number.isNaN(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

export function weightedVote(verdicts) {
  if (!Array.isArray(verdicts) || verdicts.length === 0) {
    return { winner: null, scores: {}, totalWeight: 0, consensus: false };
  }
  const scores = {};
  let totalWeight = 0;
  for (const v of verdicts) {
    if (!v || typeof v.choice !== 'string') continue;
    const w = clamp01(typeof v.confidence === 'number' ? v.confidence : 0);
    scores[v.choice] = (scores[v.choice] || 0) + w;
    totalWeight += w;
  }
  const entries = Object.entries(scores);
  if (entries.length === 0) {
    return { winner: null, scores, totalWeight, consensus: false };
  }
  entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const [winner, topScore] = entries[0];
  const second = entries[1] ? entries[1][1] : 0;
  const consensus = totalWeight > 0 && topScore / totalWeight >= 0.5 && topScore > second;
  return { winner, scores, totalWeight, consensus };
}

export function runDebate(initialVerdicts, rounds, reassess) {
  const maxRounds = Number.isInteger(rounds) && rounds >= 0 ? rounds : 0;
  let verdicts = Array.isArray(initialVerdicts) ? initialVerdicts.slice() : [];
  let result = weightedVote(verdicts);
  let usedRounds = 0;
  while (!result.consensus && usedRounds < maxRounds) {
    if (typeof reassess !== 'function') break;
    const next = reassess(verdicts, usedRounds);
    if (!Array.isArray(next) || next.length === 0) break;
    verdicts = next.slice();
    result = weightedVote(verdicts);
    usedRounds += 1;
  }
  return { ...result, rounds: usedRounds, verdicts };
}

export function selectiveAccuracy(predictions) {
  if (!Array.isArray(predictions)) {
    return { accuracy: null, abstentionRate: null, n: 0, nAbstain: 0, nScored: 0 };
  }
  let nAbstain = 0;
  let nCorrect = 0;
  let nScored = 0;
  for (const p of predictions) {
    if (!p || typeof p !== 'object') continue;
    if (p.abstain === true) {
      nAbstain += 1;
      continue;
    }
    nScored += 1;
    if (p.correct === true) nCorrect += 1;
  }
  const n = predictions.length;
  return {
    accuracy: nScored === 0 ? null : nCorrect / nScored,
    abstentionRate: n === 0 ? null : nAbstain / n,
    n,
    nAbstain,
    nScored,
  };
}

export function mcnemar(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return { n01: 0, n10: 0, statistic: null, valid: false };
  }
  let n01 = 0;
  let n10 = 0;
  for (let i = 0; i < a.length; i += 1) {
    const pa = a[i];
    const pb = b[i];
    if (!pa || !pb) continue;
    if (pa.abstain === true || pb.abstain === true) continue;
    const ca = pa.correct === true;
    const cb = pb.correct === true;
    if (ca && !cb) n01 += 1;
    else if (!ca && cb) n10 += 1;
  }
  const denom = n01 + n10;
  const statistic = denom === 0 ? null : ((n01 - n10) ** 2) / denom;
  return { n01, n10, statistic, valid: denom > 0 };
}

export function rubricCheck(candidate, rubric) {
  const rules = rubric && Array.isArray(rubric.rules) ? rubric.rules : [];
  const failures = [];
  for (const rule of rules) {
    if (!rule || typeof rule.id !== 'string') continue;
    let ok = true;
    try {
      ok = rule.test(candidate) === true;
    } catch {
      ok = false;
    }
    if (!ok) failures.push(rule.id);
  }
  return { passed: failures.length === 0, failures };
}

export function boundedRetry(attempt, maxAttempts) {
  const limit = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 1;
  let attempts = 0;
  let last = null;
  while (attempts < limit) {
    attempts += 1;
    last = attempt(attempts);
    if (last && last.passed === true) {
      return { passed: true, attempts, result: last };
    }
  }
  return { passed: false, attempts, result: last };
}

/**
 * Data: one native session event; Algorithm: report whether the runtime appended it
 * while it configured the Agent's environment rather than while the Agent executed.
 * `permission/preset`, `sandbox/mode` and `approval/policy` are committed by the host
 * during Agent construction; they carry policy values and never carry turn activity.
 */
export const SESSION_POLICY_RECORDS = new Set(['permission/preset', 'sandbox/mode', 'approval/policy']);

export function isSessionPolicyRecord(event) {
  return Boolean(event && typeof event.type === 'string' && SESSION_POLICY_RECORDS.has(event.type));
}

/**
 * Data: one native session event; Algorithm: classify a failure from the event the
 * runtime actually emits. Native tool failures are committed as `tool/result` whose
 * `data.message.isError` is true; there is no separate `tool/error` event type.
 */
export function classifyEvent(event) {
  if (!event || typeof event.type !== 'string') return null;
  const type = event.type;
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  if (type === 'tool/result') {
    const message = data.message && typeof data.message === 'object' ? data.message : null;
    return message && message.isError === true ? 'tool-failure' : null;
  }
  if (type === 'tool/error' || type === 'tool/failed') return 'tool-failure';
  if (type === 'turn/error' || type === 'session/error') return 'turn-failure';
  if (type === 'compaction/failed') return 'compaction-failure';
  return null;
}

function toolCallIdentity(event) {
  const data = event && event.data && typeof event.data === 'object' ? event.data : {};
  const toolName = typeof data.name === 'string' ? data.name : '';
  const rawArguments = data.arguments;
  const argumentText = typeof rawArguments === 'string'
    ? rawArguments
    : JSON.stringify(rawArguments === undefined ? null : rawArguments);
  return `${toolName}\u0000${argumentText}`;
}

/**
 * Data: committed events of one session in commit order; Algorithm: deterministic
 * counters over the native event names. Repetition is keyed on tool name plus the
 * raw argument payload, so the transport-level callId cannot hide a repeat.
 */
export function summarizeSession(events) {
  const summary = {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    toolFailures: 0,
    repeatedToolCalls: 0,
    emptyTurns: 0,
    failures: [],
  };
  if (!Array.isArray(events)) return summary;
  const seenCalls = new Map();
  let turnOpen = false;
  let turnHadStep = false;
  for (const ev of events) {
    if (!ev || typeof ev.type !== 'string') continue;
    const failureKind = classifyEvent(ev);
    if (failureKind) summary.failures.push(failureKind);
    if (ev.type === 'turn/start') {
      summary.turns += 1;
      turnOpen = true;
      turnHadStep = false;
    } else if (ev.type === 'turn/end') {
      if (turnOpen && !turnHadStep) summary.emptyTurns += 1;
      turnOpen = false;
      turnHadStep = false;
    } else if (ev.type === 'step/start') {
      summary.steps += 1;
      if (turnOpen) turnHadStep = true;
    } else if (ev.type === 'tool/call') {
      summary.toolCalls += 1;
      const identity = toolCallIdentity(ev);
      const previous = seenCalls.get(identity) || 0;
      if (previous > 0) summary.repeatedToolCalls += 1;
      seenCalls.set(identity, previous + 1);
    } else if (ev.type === 'tool/result') {
      const message = ev.data && ev.data.message && typeof ev.data.message === 'object' ? ev.data.message : null;
      if (message && message.isError === true) summary.toolFailures += 1;
    } else if (ev.type === 'tool/error' || ev.type === 'tool/failed') {
      summary.toolFailures += 1;
    }
  }
  return summary;
}

// ---------- plugin ----------

export function apply(ctx, config = {}) {
  const maxAttempts = Number.isInteger(config.maxAttempts) && config.maxAttempts > 0 ? config.maxAttempts : 3;
  const debateRounds = Number.isInteger(config.debateRounds) && config.debateRounds >= 0 ? config.debateRounds : 2;
  const consensusThreshold = typeof config.consensusThreshold === 'number' ? clamp01(config.consensusThreshold) : 0.5;

  const state = {
    sessions: new Map(),
    lastSummary: null,
    lastRubric: null,
    lastVote: null,
    lastSelective: null,
    lastMcNemar: null,
  };

  function getSession(session) {
    const id = session && session.id ? String(session.id) : 'unknown';
    let entry = state.sessions.get(id);
    if (!entry) {
      entry = { id, events: [], summary: summarizeSession([]) };
      state.sessions.set(id, entry);
    }
    return entry;
  }

  const service = {
    getSummary(session) {
      if (session) return getSession(session).summary;
      return state.lastSummary;
    },
    /**
     * Data: one native Session; Algorithm: return this Session's execution events in
     * commit order. Environment records the host appended while constructing the Agent
     * are policy configuration, so they are not part of the execution log.
     */
    getEvents(session) {
      if (!session) return [];
      return getSession(session).events.slice();
    },
    evaluateRubric(candidate, rubric) {
      const result = rubricCheck(candidate, rubric);
      state.lastRubric = result;
      return result;
    },
    retryWithRubric(attempt, max) {
      const limit = Number.isInteger(max) && max > 0 ? max : maxAttempts;
      return boundedRetry(attempt, limit);
    },
    vote(verdicts) {
      const result = weightedVote(verdicts);
      state.lastVote = result;
      return result;
    },
    debate(verdicts, reassess, rounds) {
      const resolvedRounds = Number.isInteger(rounds) && rounds >= 0 ? rounds : debateRounds;
      const result = runDebate(verdicts, resolvedRounds, reassess);
      state.lastVote = result;
      return result;
    },
    selectiveAccuracy(predictions) {
      const result = selectiveAccuracy(predictions);
      state.lastSelective = result;
      return result;
    },
    mcnemar(a, b) {
      const result = mcnemar(a, b);
      state.lastMcNemar = result;
      return result;
    },
    snapshot() {
      return {
        sessions: state.sessions.size,
        lastSummary: state.lastSummary,
        lastRubric: state.lastRubric,
        lastVote: state.lastVote,
        lastSelective: state.lastSelective,
        lastMcNemar: state.lastMcNemar,
        config: { maxAttempts, debateRounds, consensusThreshold },
      };
    },
  };

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const dispose = typeof ctx.provide === 'function' ? ctx.provide(SERVICE, service) : undefined;
      return typeof dispose === 'function' ? dispose : () => {};
    });
  } else if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION,
      order: 900,
      text: () => {
        const s = state.lastSummary;
        if (!s) return 'Evaluation feedback: no native session events observed yet.';
        const failures = Array.isArray(s.failures) && s.failures.length > 0 ? s.failures.join(',') : 'none';
        return [
          'Evaluation feedback (deterministic, derived from native session events; no model calls):',
          `turns=${s.turns} steps=${s.steps} toolCalls=${s.toolCalls} toolFailures=${s.toolFailures} repeatedToolCalls=${s.repeatedToolCalls} emptyTurns=${s.emptyTurns}`,
          `failures=${failures}`,
        ].join('\n');
      },
    });
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!session || !event || typeof event.type !== 'string') return;
      if (isSessionPolicyRecord(event)) return;
      const entry = getSession(session);
      entry.events.push(event);
      entry.summary = summarizeSession(entry.events);
      state.lastSummary = entry.summary;
    });
  }

  return { service, section: SECTION };
}

export const __internals = {
  PREFIX,
  SERVICE,
  SECTION,
  clamp01,
  weightedVote,
  runDebate,
  selectiveAccuracy,
  mcnemar,
  rubricCheck,
  boundedRetry,
  classifyEvent,
  summarizeSession,
  toolCallIdentity,
  SESSION_POLICY_RECORDS,
  isSessionPolicyRecord,
};

export default { name, inject, apply };