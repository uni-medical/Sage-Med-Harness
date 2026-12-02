// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medagents-consensus-feedback';
// The service drives the live Agent on dissent, so the host Agent registry is
// a real dependency. This is an extension service: it does not replace the
// native AgentFactory or the native ReAct loop.
export const inject = ['agents'];

const PREFIX = 'medagentsConsensus';
const DEFAULT_MAX_ROUNDS = 5;
const DEFAULT_EXPERTS = 5;
const MAX_EXPERTS = 32;
const MAX_REPORT_CHARS = 200000;
const MAX_ADVICE_CHARS = 20000;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function clampInt(v, min, max, fallback) {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError('expected a finite number');
  }
  const n = Math.trunc(v);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

/**
 * Normalize a raw vote value into 'yes' | 'no'.
 * Accepts booleans, and strings like 'YES'/'NO' (case-insensitive, trimmed).
 * Anything else is rejected so that ambiguous model output cannot silently
 * count as agreement.
 */
export function normalizeVote(raw) {
  if (typeof raw === 'boolean') return raw ? 'yes' : 'no';
  if (typeof raw === 'string') {
    const t = raw.trim().toLowerCase();
    if (t === 'yes' || t === 'y' || t === 'true') return 'yes';
    if (t === 'no' || t === 'n' || t === 'false') return 'no';
  }
  throw new TypeError('vote must be YES/NO (boolean or string)');
}

/**
 * Aggregate a round of expert votes.
 * votes: array of { expert: string, vote: 'yes'|'no'|boolean, advice?: string }
 * Returns { total, yes, no, unanimous, dissenters: string[], advice: string[] }
 * A NO vote without advice is still counted but contributes no advice text.
 */
export function aggregateVotes(votes) {
  if (!Array.isArray(votes)) throw new TypeError('votes must be an array');
  if (votes.length === 0) throw new TypeError('votes must not be empty');
  const dissenters = [];
  const advice = [];
  let yes = 0;
  let no = 0;
  for (const entry of votes) {
    if (!isPlainObject(entry)) throw new TypeError('each vote must be an object');
    const expert = assertNonEmptyString(entry.expert, 'vote.expert');
    const v = normalizeVote(entry.vote);
    if (v === 'yes') {
      yes += 1;
    } else {
      no += 1;
      dissenters.push(expert);
      if (typeof entry.advice === 'string' && entry.advice.trim().length > 0) {
        advice.push({ expert, text: entry.advice.trim().slice(0, MAX_ADVICE_CHARS) });
      }
    }
  }
  return {
    total: votes.length,
    yes,
    no,
    unanimous: no === 0,
    dissenters,
    advice,
  };
}

/**
 * Decide whether the consultation loop should continue.
 * round is 1-based (the round just completed).
 * Stops when unanimous OR round >= maxRounds.
 */
export function decideNextRound(aggregate, round, maxRounds) {
  if (!isPlainObject(aggregate)) throw new TypeError('aggregate must be an object');
  if (typeof aggregate.unanimous !== 'boolean') {
    throw new TypeError('aggregate.unanimous must be boolean');
  }
  const r = clampInt(round, 1, Number.MAX_SAFE_INTEGER, 1);
  const max = clampInt(maxRounds, 1, 100, DEFAULT_MAX_ROUNDS);
  if (aggregate.unanimous) {
    return { continue: false, reason: 'unanimous', round: r, maxRounds: max };
  }
  if (r >= max) {
    return { continue: false, reason: 'max-rounds', round: r, maxRounds: max };
  }
  return { continue: true, reason: 'dissent', round: r, maxRounds: max };
}

/**
 * Merge dissent advice into a single revision instruction block.
 * Deterministic ordering: preserves input order, deduplicates identical text.
 */
export function mergeAdvice(adviceList) {
  if (!Array.isArray(adviceList)) throw new TypeError('adviceList must be an array');
  const seen = new Set();
  const lines = [];
  for (const item of adviceList) {
    if (!isPlainObject(item)) throw new TypeError('advice item must be an object');
    const expert = assertNonEmptyString(item.expert, 'advice.expert');
    const text = assertNonEmptyString(item.text, 'advice.text');
    const key = `${expert}\u0000${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`- [${expert}] ${text}`);
  }
  return lines.join('\n');
}

/**
 * Build the revision prompt payload for one round.
 * Pure function: no model call, no I/O.
 */
export function buildRevisionRequest({ report, aggregate, round }) {
  assertNonEmptyString(report, 'report');
  if (!isPlainObject(aggregate)) throw new TypeError('aggregate must be an object');
  const r = clampInt(round, 1, Number.MAX_SAFE_INTEGER, 1);
  const merged = mergeAdvice(aggregate.advice || []);
  return {
    round: r,
    report: report.slice(0, MAX_REPORT_CHARS),
    dissenters: Array.isArray(aggregate.dissenters) ? aggregate.dissenters.slice() : [],
    adviceBlock: merged,
    instruction:
      'Revise the report to address every dissent below. Preserve points that were not contested. ' +
      'Return the full revised report only.',
  };
}

/**
 * Render the user-visible rewrite request for one dissent round.
 * Pure function. The merged advice and the current report are both carried in
 * the text so the next real model request can act on them.
 */
export function buildRevisionMessage(revision) {
  if (!isPlainObject(revision)) throw new TypeError('revision must be an object');
  const report = assertNonEmptyString(revision.report, 'revision.report');
  const round = clampInt(revision.round, 1, Number.MAX_SAFE_INTEGER, 1);
  const dissenters = Array.isArray(revision.dissenters) ? revision.dissenters.filter((d) => typeof d === 'string') : [];
  const adviceBlock =
    typeof revision.adviceBlock === 'string' && revision.adviceBlock.trim().length > 0
      ? revision.adviceBlock
      : '(no structured advice supplied)';
  return [
    `[MedAgents consultation] Round ${round} did not reach consensus. Rewrite the current report using the merged expert advice below.`,
    '',
    'Current report:',
    report,
    '',
    `Experts voting NO: ${dissenters.length > 0 ? dissenters.join(', ') : '(not recorded)'}`,
    'Merged modification advice:',
    adviceBlock,
    '',
    revision.instruction ||
      'Revise the report to address every dissent. Preserve points that were not contested.',
    'Return the full revised report only.',
  ].join('\n');
}

/**
 * Deliver one revision request to a live Agent as a real user message.
 * This is the side effect that turns the in-memory decision into an actual
 * model turn: Agent.followup() enqueues durable input and wakes the driver.
 * It does not call a model itself.
 */
export function deliverRevisionToAgent(agent, revision) {
  if (!agent || typeof agent.followup !== 'function') {
    throw new TypeError('agent.followup is required to deliver a revision request');
  }
  const messageId = randomUUID();
  const text = buildRevisionMessage(revision);
  agent.followup({
    id: messageId,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });
  return { injected: true, messageId, round: revision.round };
}

/**
 * Create an in-memory consultation tracker. Deterministic state machine;
 * the caller supplies votes and revised reports.
 */
export function createConsultation({ experts, maxRounds } = {}) {
  const expertCount = clampInt(experts, 1, MAX_EXPERTS, DEFAULT_EXPERTS);
  const max = clampInt(maxRounds, 1, 100, DEFAULT_MAX_ROUNDS);
  const rounds = [];
  let currentReport = null;
  let finished = false;
  let stopReason = null;

  function start(report) {
    assertNonEmptyString(report, 'report');
    if (finished) throw new Error('consultation already finished');
    if (currentReport !== null) throw new Error('consultation already started');
    currentReport = report.slice(0, MAX_REPORT_CHARS);
    return currentReport;
  }

  function submitRound(votes) {
    if (finished) throw new Error('consultation already finished');
    if (currentReport === null) throw new Error('consultation not started');
    if (!Array.isArray(votes) || votes.length !== expertCount) {
      throw new Error(`expected ${expertCount} votes, got ${Array.isArray(votes) ? votes.length : 'non-array'}`);
    }
    const aggregate = aggregateVotes(votes);
    const round = rounds.length + 1;
    const decision = decideNextRound(aggregate, round, max);
    const record = {
      round,
      yes: aggregate.yes,
      no: aggregate.no,
      dissenters: aggregate.dissenters.slice(),
      unanimous: aggregate.unanimous,
      continue: decision.continue,
      reason: decision.reason,
    };
    rounds.push(record);
    if (!decision.continue) {
      finished = true;
      stopReason = decision.reason;
    }
    return {
      ...record,
      revision: decision.continue
        ? buildRevisionRequest({ report: currentReport, aggregate, round })
        : null,
    };
  }

  function applyRevision(revisedReport) {
    assertNonEmptyString(revisedReport, 'revisedReport');
    if (finished) throw new Error('consultation already finished');
    if (currentReport === null) throw new Error('consultation not started');
    currentReport = revisedReport.slice(0, MAX_REPORT_CHARS);
    return currentReport;
  }

  function snapshot() {
    return {
      expertCount,
      maxRounds: max,
      rounds: rounds.map((r) => ({ ...r, dissenters: r.dissenters.slice() })),
      finished,
      stopReason,
      report: currentReport,
    };
  }

  return { start, submitRound, applyRevision, snapshot };
}

/**
 * Summarize a finished consultation for diagnostics.
 */
export function summarizeConsultation(snapshot) {
  if (!isPlainObject(snapshot)) throw new TypeError('snapshot must be an object');
  const rounds = Array.isArray(snapshot.rounds) ? snapshot.rounds : [];
  const totalVotes = rounds.reduce((acc, r) => acc + (r.yes || 0) + (r.no || 0), 0);
  const totalNo = rounds.reduce((acc, r) => acc + (r.no || 0), 0);
  const dissentCounts = new Map();
  for (const r of rounds) {
    for (const d of r.dissenters || []) {
      dissentCounts.set(d, (dissentCounts.get(d) || 0) + 1);
    }
  }
  const persistentDissenters = [...dissentCounts.entries()]
    .filter(([, c]) => c >= 2)
    .map(([expert]) => expert)
    .sort();
  return {
    rounds: rounds.length,
    totalVotes,
    totalNo,
    dissentRate: totalVotes === 0 ? 0 : totalNo / totalVotes,
    persistentDissenters,
    finished: snapshot.finished === true,
    stopReason: snapshot.stopReason || null,
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new TypeError('ctx.on is required');
  }
  const cfg = isPlainObject(config) ? config : {};
  const experts = clampInt(cfg.experts, 1, MAX_EXPERTS, DEFAULT_EXPERTS);
  const maxRounds = clampInt(cfg.maxRounds, 1, 100, DEFAULT_MAX_ROUNDS);

  const sessions = new Map();

  function stateFor(sessionId) {
    let s = sessions.get(sessionId);
    if (!s) {
      s = { consultation: null, events: 0, lastSummary: null, deliveries: [] };
      sessions.set(sessionId, s);
    }
    return s;
  }

  /**
   * Resolve the live Agent registered for this session. Sessions created only
   * through ctx.sessions.create have no Agent, so callers asking the service
   * to evaluate a detached report still receive the deterministic revision
   * object without any fabricated runtime.
   */
  function liveAgentFor(sessionId) {
    const registry = ctx.agents;
    if (!registry || typeof registry.get !== 'function') return undefined;
    try {
      return registry.get(sessionId);
    } catch {
      return undefined;
    }
  }

  /**
   * Drive the rewrite when a dissent round decided to continue. The merged
   * advice becomes a real user message in the live session, waking the Agent
   * so the next real model request contains it. Unanimous and max-rounds
   * outcomes never reach this path.
   */
  function deliverRevision(sessionId, revision) {
    const agent = liveAgentFor(sessionId);
    if (!agent || typeof agent.followup !== 'function') {
      return { injected: false, reason: 'no-live-agent', round: revision.round };
    }
    return deliverRevisionToAgent(agent, revision);
  }

  const service = {
    name: `${PREFIX}.service`,
    config: { experts, maxRounds },
    begin(sessionId, report) {
      assertNonEmptyString(sessionId, 'sessionId');
      const s = stateFor(sessionId);
      if (s.consultation) throw new Error('consultation already active for session');
      const c = createConsultation({ experts, maxRounds });
      c.start(report);
      s.consultation = c;
      s.deliveries = [];
      return c.snapshot();
    },
    vote(sessionId, votes) {
      assertNonEmptyString(sessionId, 'sessionId');
      const s = sessions.get(sessionId);
      if (!s || !s.consultation) throw new Error('no active consultation for session');
      const result = s.consultation.submitRound(votes);
      if (result.continue) {
        const delivery = deliverRevision(sessionId, result.revision);
        result.delivery = delivery;
        s.deliveries.push(delivery);
      }
      if (!result.continue) {
        s.lastSummary = summarizeConsultation(s.consultation.snapshot());
      }
      return result;
    },
    revise(sessionId, revisedReport) {
      assertNonEmptyString(sessionId, 'sessionId');
      const s = sessions.get(sessionId);
      if (!s || !s.consultation) throw new Error('no active consultation for session');
      return s.consultation.applyRevision(revisedReport);
    },
    snapshot(sessionId) {
      assertNonEmptyString(sessionId, 'sessionId');
      const s = sessions.get(sessionId);
      if (!s || !s.consultation) return null;
      const base = s.consultation.snapshot();
      return {
        ...base,
        deliveries: s.deliveries.map((d) => ({ ...d })),
      };
    },
    summary(sessionId) {
      assertNonEmptyString(sessionId, 'sessionId');
      const s = sessions.get(sessionId);
      if (!s) return null;
      if (s.lastSummary) return s.lastSummary;
      if (!s.consultation) return null;
      return summarizeConsultation(s.consultation.snapshot());
    },
    observedEvents(sessionId) {
      assertNonEmptyString(sessionId, 'sessionId');
      const s = sessions.get(sessionId);
      return s ? s.events : 0;
    },
  };

  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string') return;
    if (!event || typeof event.type !== 'string') return;
    const s = stateFor(session.id);
    s.events += 1;
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Feedback`, service);
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      sessions.clear();
    });
  }
  return service;
}

export default { name, inject, apply };