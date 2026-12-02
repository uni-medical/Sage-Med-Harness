// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'icdagent-multiround-orchestrator';
export const inject = [];

const SERVICE_KEY = 'icdagentOrchestrator';
const DEFAULT_ROUNDS = 2;
const MAX_ROUNDS = 8;
const CODE_DELIM_RE = /\|([^|\n]{1,64})\|/g;
const PARAGRAPH_SEP_RE = /\n\s*\n/;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizeRounds(rounds) {
  if (rounds === undefined || rounds === null) return DEFAULT_ROUNDS;
  if (typeof rounds !== 'number' || !Number.isInteger(rounds)) {
    throw new TypeError('rounds must be an integer');
  }
  if (rounds < 1) throw new RangeError('rounds must be >= 1');
  if (rounds > MAX_ROUNDS) throw new RangeError(`rounds must be <= ${MAX_ROUNDS}`);
  return rounds;
}

function extractCodes(text) {
  const out = [];
  const seen = new Set();
  CODE_DELIM_RE.lastIndex = 0;
  let m;
  while ((m = CODE_DELIM_RE.exec(text)) !== null) {
    const code = m[1].trim();
    if (code.length === 0) continue;
    if (seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

/**
 * Remove the candidate labels from a paragraph so the stored rationale is the
 * model's own reasoning, not a copy of the code label. Keeping the label inside
 * the rationale would make the "rationale supports the candidate" check
 * vacuous, because the delimiter itself always contains the code.
 */
function rationaleText(paragraph) {
  return paragraph.replace(CODE_DELIM_RE, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Parse a generator document into code-rationale pairs.
 * Document format: paragraphs separated by blank lines; each paragraph
 * contains one or more |code| delimiters followed by the rationale text.
 * A trailing conclusion paragraph (no delimiters) is ignored.
 */
export function parseRationaleDocument(document) {
  if (typeof document !== 'string') {
    throw new TypeError('document must be a string');
  }
  const paragraphs = document.split(PARAGRAPH_SEP_RE);
  const pairs = [];
  const seen = new Set();
  for (const raw of paragraphs) {
    const paragraph = raw.trim();
    if (paragraph.length === 0) continue;
    const codes = extractCodes(paragraph);
    if (codes.length === 0) continue;
    const rationale = rationaleText(paragraph);
    for (const code of codes) {
      if (seen.has(code)) continue;
      seen.add(code);
      pairs.push({ code, rationale });
    }
  }
  return pairs;
}

/**
 * Deterministic two-step verification gate used when no external verifier is
 * supplied. It checks (1) evidence presence: the rationale must share at least
 * one non-trivial token with the source text; (2) support: the rationale must
 * mention the candidate code token or its description token.
 * This is a structural gate, not a clinical judgement.
 */
export function defaultVerifier({ sourceText, rationale, code, description }) {
  if (!isNonEmptyString(sourceText)) throw new TypeError('sourceText must be a non-empty string');
  if (!isNonEmptyString(rationale)) throw new TypeError('rationale must be a non-empty string');
  if (!isNonEmptyString(code)) throw new TypeError('code must be a non-empty string');
  const tokens = (s) =>
    s
      .toLowerCase()
      .split(/[^a-z0-9.]+/)
      .filter((t) => t.length >= 3);
  const sourceTokens = new Set(tokens(sourceText));
  const rationaleTokens = tokens(rationale);
  const evidenceHits = rationaleTokens.filter((t) => sourceTokens.has(t)).length;
  const evidenceOk = evidenceHits > 0;
  const descTokens = isNonEmptyString(description) ? tokens(description) : [];
  const supportOk =
    rationale.toLowerCase().includes(code.toLowerCase()) ||
    descTokens.some((t) => rationaleTokens.includes(t));
  const accepted = evidenceOk && supportOk;
  return {
    accepted,
    evidenceOk,
    supportOk,
    refinedRationale: accepted ? rationale : null,
    reason: accepted
      ? 'evidence present and rationale supports candidate'
      : !evidenceOk
        ? 'no rationale token found in source text'
        : 'rationale does not reference candidate code or description',
  };
}

function assertCallable(fn, label) {
  if (typeof fn !== 'function') throw new TypeError(`${label} must be a function`);
}

/**
 * Run the multi-round generate-verify-regenerate loop.
 *
 * @param {object} opts
 * @param {string} opts.sourceText clinical note / input text
 * @param {(args:{sourceText:string, round:number, retryCodes:Array<{code:string,description?:string}>}) => Promise<string>|string} opts.generate
 * @param {(args:{sourceText:string, rationale:string, code:string, description?:string, round:number}) => Promise<object>|object} [opts.verify]
 * @param {(code:string) => (string|undefined)} [opts.describe]
 * @param {number} [opts.rounds]
 * @returns {Promise<{accepted:Array<{code:string,rationale:string,round:number}>, rejected:Array<{code:string,rationale:string,round:number,reason:string}>, rounds:number, history:Array<object>}>}
 */
export async function runMultiRound(opts) {
  if (!opts || typeof opts !== 'object') throw new TypeError('opts must be an object');
  const { sourceText } = opts;
  if (!isNonEmptyString(sourceText)) throw new TypeError('sourceText must be a non-empty string');
  assertCallable(opts.generate, 'generate');
  const verify = opts.verify === undefined ? defaultVerifier : opts.verify;
  assertCallable(verify, 'verify');
  const describe = opts.describe === undefined ? () => undefined : opts.describe;
  assertCallable(describe, 'describe');
  const rounds = normalizeRounds(opts.rounds);

  const accepted = [];
  const acceptedCodes = new Set();
  const rejected = [];
  const history = [];
  let retry = [];

  for (let round = 1; round <= rounds; round += 1) {
    const document = await opts.generate({ sourceText, round, retryCodes: retry });
    if (typeof document !== 'string') {
      throw new TypeError('generate must return a string document');
    }
    const pairs = parseRationaleDocument(document);
    const roundAccepted = [];
    const roundRejected = [];
    for (const pair of pairs) {
      if (acceptedCodes.has(pair.code)) continue;
      const description = describe(pair.code);
      const verdict = await verify({
        sourceText,
        rationale: pair.rationale,
        code: pair.code,
        description,
        round,
      });
      if (!verdict || typeof verdict !== 'object') {
        throw new TypeError('verify must return an object');
      }
      if (verdict.accepted) {
        acceptedCodes.add(pair.code);
        const entry = {
          code: pair.code,
          rationale: isNonEmptyString(verdict.refinedRationale)
            ? verdict.refinedRationale
            : pair.rationale,
          round,
        };
        accepted.push(entry);
        roundAccepted.push(entry);
      } else {
        const entry = {
          code: pair.code,
          rationale: pair.rationale,
          round,
          reason: isNonEmptyString(verdict.reason) ? verdict.reason : 'rejected',
        };
        rejected.push(entry);
        roundRejected.push(entry);
      }
    }
    history.push({
      round,
      produced: pairs.length,
      accepted: roundAccepted.map((e) => e.code),
      rejected: roundRejected.map((e) => e.code),
    });
    retry = roundRejected.map((e) => ({ code: e.code, description: describe(e.code) }));
    if (retry.length === 0) break;
  }

  return { accepted, rejected, rounds, history };
}

/**
 * Merge accepted entries from multiple rounds into a stable, de-duplicated list.
 */
export function mergeAccepted(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
    if (!isNonEmptyString(entry.code)) throw new TypeError('entry.code must be a non-empty string');
    if (seen.has(entry.code)) continue;
    seen.add(entry.code);
    out.push(entry);
  }
  return out;
}

/** Join the model-visible text blocks of one message; other blocks are ignored. */
function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
    .filter((text) => text.length > 0)
    .join('\n');
}

function createDescriber(cfg) {
  const table =
    cfg.descriptions && typeof cfg.descriptions === 'object' && !Array.isArray(cfg.descriptions)
      ? cfg.descriptions
      : undefined;
  const fn = typeof cfg.describe === 'function' ? cfg.describe : undefined;
  return (code) => {
    if (fn) {
      const fromFn = fn(code);
      if (isNonEmptyString(fromFn)) return fromFn;
    }
    if (table && isNonEmptyString(table[code])) return table[code];
    return undefined;
  };
}

function createSessionState() {
  return {
    note: null,
    round: 0,
    lastTurn: -1,
    awaitingRetry: false,
    pendingRetry: null,
    done: false,
    acceptedCodes: new Set(),
    accepted: [],
    rejected: [],
    history: [],
  };
}

/**
 * Resolve the host agents service without a hard dependency.
 * A Cordis context refuses plain property access to a service it did not
 * declare with `inject` ("cannot get property ... without inject"), so this
 * extension asks the registry instead and degrades when the host has no
 * agents service at all.
 */
function lookupAgents(runtime) {
  const ctx = runtime.ctx;
  if (!ctx) return undefined;
  let agents;
  try {
    agents = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('agents', false) : ctx.agents;
  } catch {
    return undefined;
  }
  return agents && typeof agents.get === 'function' ? agents : undefined;
}

/** Whether this host exposes the agents service the extension drives. */
function hasAgents(runtime) {
  return Boolean(lookupAgents(runtime));
}

function retryEntryLine(entry, description) {
  const official = isNonEmptyString(description) ? description : 'official description not configured';
  return `- |${entry.code}| ${official} — rejected because: ${entry.reason}`;
}

/**
 * Feedback message fed back to the coding generator. It carries the original
 * input, the rejected candidates with their official descriptions and the
 * rejection reasons, and explicitly asks for a rewrite of the rationale.
 */
function buildRetryPrompt({ note, rejected }) {
  const lines = [
    'Regenerate the rationale for the rejected ICD candidates below, then verify each rewritten rationale against the original input again.',
    '',
    'Original input (clinical note and coding request):',
    note,
    '',
    'Rejected candidates:',
  ];
  for (const entry of rejected) {
    lines.push(retryEntryLine(entry, entry.description));
  }
  lines.push('');
  lines.push(
    'Rewrite one rationale per rejected code so that every statement is supported by the original input, and keep each code in |code| delimiters at the start of its own paragraph. Regenerate only the rejected codes; do not repeat accepted codes and do not add a summary paragraph.',
  );
  return lines.join('\n');
}

function captureNote(runtime, session, event) {
  const data = event.data;
  if (!data || data.source?.kind !== 'user') return;
  const state = runtime.states.get(session);
  if (!state || state.note !== null || state.round > 0) return;
  const text = messageText(data);
  if (!isNonEmptyString(text)) return;
  state.note = text;
}

function handleAssistantMessage(runtime, session, event) {
  const state = runtime.states.get(session);
  if (!state || state.note === null || state.done) return;
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  const text = messageText(data.message);
  if (!isNonEmptyString(text)) return;
  const pairs = parseRationaleDocument(text);
  if (pairs.length === 0) return;

  const turn = Number.isInteger(data.turn) ? data.turn : state.lastTurn + 1;
  // One model answer is one round: repeated candidate paragraphs inside a turn
  // already consumed must never open a second generation round.
  if (turn <= state.lastTurn) return;
  if (state.awaitingRetry) {
    state.awaitingRetry = false;
  } else if (state.round === 0) {
    state.round = 1;
  } else {
    state.round += 1;
  }
  state.lastTurn = turn;

  const acceptedNow = [];
  const rejectedNow = [];
  for (const pair of pairs) {
    if (state.acceptedCodes.has(pair.code)) continue;
    const description = runtime.describe(pair.code);
    const verdict = defaultVerifier({
      sourceText: state.note,
      rationale: pair.rationale,
      code: pair.code,
      description,
      round: state.round,
    });
    if (verdict.accepted) {
      state.acceptedCodes.add(pair.code);
      const entry = {
        code: pair.code,
        rationale: isNonEmptyString(verdict.refinedRationale)
          ? verdict.refinedRationale
          : pair.rationale,
        round: state.round,
      };
      state.accepted.push(entry);
      acceptedNow.push(entry);
    } else {
      const entry = {
        code: pair.code,
        rationale: pair.rationale,
        round: state.round,
        reason: verdict.reason,
        description,
      };
      const previous = state.rejected.findIndex((item) => item.code === pair.code);
      if (previous >= 0) state.rejected[previous] = entry;
      else state.rejected.push(entry);
      rejectedNow.push(entry);
    }
  }

  state.history.push({
    round: state.round,
    produced: pairs.length,
    accepted: acceptedNow.map((entry) => entry.code),
    rejected: rejectedNow.map((entry) => entry.code),
  });

  // A round with no rejection ends the workflow immediately, even when more
  // rounds were allowed.
  if (rejectedNow.length === 0) {
    state.done = true;
    return;
  }
  if (state.round >= runtime.rounds) {
    state.done = true;
    return;
  }

  const agents = lookupAgents(runtime);
  if (!agents || !agents.get(session.id)) {
    state.done = true;
    return;
  }
  // The retry is queued, not sent: a session/event observer runs inside the
  // host's append publication, and appending a message from there is refused as
  // a reentrant append. The queue is flushed once the agent reports idle.
  state.pendingRetry = buildRetryPrompt({ note: state.note, rejected: rejectedNow });
  state.round += 1;
  state.awaitingRetry = true;
}

/**
 * Hand one queued retry to the live agent. This runs from the agent status
 * boundary, outside any session append, so the host accepts the new user turn.
 */
function flushPendingRetry(runtime, agent) {
  if (!agent || typeof agent.followup !== 'function') return false;
  const session = agent.session;
  const state = session && typeof session === 'object' ? runtime.states.get(session) : undefined;
  if (!state || state.pendingRetry === null || state.done) return false;
  const text = state.pendingRetry;
  agent.followup({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });
  state.pendingRetry = null;
  return true;
}

function handleAgentStatus(runtime, payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.status !== 'idle') return;
  flushPendingRetry(runtime, payload.agent);
}

function handleSessionEvent(runtime, session, event) {
  if (!session || typeof session !== 'object') return;
  if (!event || typeof event !== 'object') return;
  if (event.type === 'user/message') {
    captureNote(runtime, session, event);
    return;
  }
  if (event.type === 'assistant/message') {
    handleAssistantMessage(runtime, session, event);
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx must be an object');
  const cfg = config && typeof config === 'object' ? config : {};
  const defaultRounds = normalizeRounds(cfg.rounds);
  const describe = createDescriber(cfg);
  const states = new WeakMap();
  const runtime = { ctx, rounds: defaultRounds, describe, states };

  const service = {
    name: SERVICE_KEY,
    defaultRounds,
    parseRationaleDocument,
    defaultVerifier,
    mergeAccepted,
    run(opts) {
      const merged = { ...(opts || {}) };
      if (merged.rounds === undefined) merged.rounds = defaultRounds;
      if (merged.describe === undefined) merged.describe = describe;
      return runMultiRound(merged);
    },
    /** Read-only snapshot of the live orchestration state for one session. */
    inspectSession(session) {
      const state = session && typeof session === 'object' ? states.get(session) : undefined;
      if (!state) return null;
      return {
        noteCaptured: state.note !== null,
        round: state.round,
        awaitingRetry: state.awaitingRetry,
        pendingRetry: state.pendingRetry !== null,
        done: state.done,
        accepted: state.accepted.map((entry) => ({ code: entry.code, round: entry.round })),
        rejected: state.rejected.map((entry) => ({ code: entry.code, round: entry.round, reason: entry.reason })),
        history: state.history.map((item) => ({ ...item })),
      };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  const warn = (message, error) => {
    const logger = ctx.logger;
    if (logger && typeof logger.warn === 'function') {
      logger.warn('icdagent orchestrator: %s: %s', message, String(error));
    }
  };

  const onSessionEvent = (session, event) => {
    try {
      if (!states.has(session)) states.set(session, createSessionState());
      handleSessionEvent(runtime, session, event);
    } catch (error) {
      warn('skipped a session event', error);
    }
  };

  const onAgentStatus = (payload) => {
    try {
      handleAgentStatus(runtime, payload);
    } catch (error) {
      warn('could not queue the regeneration turn', error);
    }
  };

  if (typeof ctx.on === 'function' && typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const offSession = ctx.on('session/event', onSessionEvent);
      const offStatus = ctx.on('agent/status', onAgentStatus);
      return () => {
        if (typeof offSession === 'function') offSession();
        if (typeof offStatus === 'function') offStatus();
      };
    });
  }
  return service;
}

export default { name, inject, apply };