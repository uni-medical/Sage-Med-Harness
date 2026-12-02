// LOCKED: false
// LOCKED: false

export const name = 'mdagents-collab-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'mdagentsCollabMemory';
const SECTION_NAME = `${PREFIX}:state`;
const CONTEXT_NAME = `${PREFIX}:digest`;
const MAX_LOG_ENTRIES = 64;
const MAX_REPORT_ENTRIES = 32;
const MAX_TEXT_LEN = 4000;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function clampText(v) {
  if (typeof v !== 'string') return '';
  return v.length > MAX_TEXT_LEN ? v.slice(0, MAX_TEXT_LEN) : v;
}

/**
 * Stable session identity: the host session exposes `id`; a session-like
 * wrapper may expose `header.id`. Anything else has no memory slot.
 */
function sessionKey(session) {
  if (session && typeof session === 'object') {
    if (typeof session.id === 'string' && session.id.length > 0) return session.id;
    if (session.header && typeof session.header === 'object') {
      if (typeof session.header.id === 'string' && session.header.id.length > 0) {
        return session.header.id;
      }
    }
  }
  return null;
}

function requireSessionKey(session, operation) {
  const key = sessionKey(session);
  if (key === null) {
    throw new TypeError(
      `${operation}: a session with a non-empty id is required; collaboration memory is session-scoped`,
    );
  }
  return key;
}

/**
 * Resolve the session that owns one prompt assembly. The real host passes
 * `{ agent, scope: agent, signal? }`, so the session lives on the agent.
 * An explicit `session` key is accepted for hosts that assemble without an
 * agent. There is deliberately no shared fallback slot.
 */
function sessionFromAssembly(assembleContext) {
  if (!assembleContext || typeof assembleContext !== 'object') return null;
  const candidates = [
    assembleContext.agent && assembleContext.agent.session,
    assembleContext.scope && assembleContext.scope.session,
    assembleContext.session,
  ];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object') return candidate;
  }
  return null;
}

/**
 * Shannon entropy (base 2) of an answer distribution.
 * Accepts either an array of answer labels (counts occurrences) or a
 * plain object mapping label -> non-negative weight.
 * Returns { entropy, total, distribution } where distribution is label -> probability.
 * Throws TypeError on invalid input.
 */
export function answerEntropy(input) {
  let counts;
  if (Array.isArray(input)) {
    counts = new Map();
    for (const item of input) {
      if (typeof item !== 'string' || item.length === 0) {
        throw new TypeError('answerEntropy: array entries must be non-empty strings');
      }
      counts.set(item, (counts.get(item) || 0) + 1);
    }
  } else if (isPlainObject(input)) {
    counts = new Map();
    for (const [k, v] of Object.entries(input)) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        throw new TypeError('answerEntropy: weights must be finite non-negative numbers');
      }
      if (v > 0) counts.set(k, v);
    }
  } else {
    throw new TypeError('answerEntropy: expected array of labels or object of weights');
  }

  let total = 0;
  for (const v of counts.values()) total += v;
  if (total <= 0) {
    return { entropy: 0, total: 0, distribution: {} };
  }
  const distribution = {};
  let entropy = 0;
  for (const [k, v] of counts.entries()) {
    const p = v / total;
    distribution[k] = p;
    entropy -= p * Math.log2(p);
  }
  // normalize -0 to 0
  if (Object.is(entropy, -0)) entropy = 0;
  return { entropy, total, distribution };
}

/**
 * Consensus state from entropy: 'consensus' when entropy is 0 (single answer),
 * 'converging' when entropy <= threshold, otherwise 'divergent'.
 */
export function consensusState(entropy, threshold = 0.5) {
  if (typeof entropy !== 'number' || !Number.isFinite(entropy) || entropy < 0) {
    throw new TypeError('consensusState: entropy must be a finite non-negative number');
  }
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0) {
    throw new TypeError('consensusState: threshold must be a finite non-negative number');
  }
  if (entropy === 0) return 'consensus';
  if (entropy <= threshold) return 'converging';
  return 'divergent';
}

/**
 * Create an empty collaboration memory record.
 */
export function createMemory() {
  return {
    rounds: 0,
    logs: [],
    feedback: [],
    reports: [],
    lastEntropy: null,
    lastConsensus: null,
  };
}

/**
 * Append one round of collaboration: a Log plus optional moderator Feedback.
 * Returns a new memory object (does not mutate input).
 */
export function appendRound(memory, { log, feedback } = {}) {
  if (!isPlainObject(memory)) throw new TypeError('appendRound: memory must be an object');
  if (typeof log !== 'string' || log.length === 0) {
    throw new TypeError('appendRound: log must be a non-empty string');
  }
  if (feedback !== undefined && feedback !== null && typeof feedback !== 'string') {
    throw new TypeError('appendRound: feedback must be a string when provided');
  }
  const next = {
    ...memory,
    rounds: memory.rounds + 1,
    logs: [...memory.logs, clampText(log)].slice(-MAX_LOG_ENTRIES),
    feedback: [...memory.feedback],
    reports: [...memory.reports],
  };
  if (typeof feedback === 'string' && feedback.length > 0) {
    next.feedback = [...next.feedback, clampText(feedback)].slice(-MAX_LOG_ENTRIES);
  }
  return next;
}

/**
 * Append a team report (high-complexity ICT path).
 * Returns a new memory object.
 */
export function appendReport(memory, report) {
  if (!isPlainObject(memory)) throw new TypeError('appendReport: memory must be an object');
  if (typeof report !== 'string' || report.length === 0) {
    throw new TypeError('appendReport: report must be a non-empty string');
  }
  return {
    ...memory,
    reports: [...memory.reports, clampText(report)].slice(-MAX_REPORT_ENTRIES),
  };
}

/**
 * Record the latest answer distribution and derive entropy + consensus state.
 * Returns a new memory object.
 */
export function recordAnswers(memory, answers, threshold = 0.5) {
  if (!isPlainObject(memory)) throw new TypeError('recordAnswers: memory must be an object');
  const { entropy } = answerEntropy(answers);
  return {
    ...memory,
    lastEntropy: entropy,
    lastConsensus: consensusState(entropy, threshold),
  };
}

/**
 * Render a compact textual digest of the memory for prompt injection.
 */
export function renderDigest(memory) {
  if (!isPlainObject(memory)) throw new TypeError('renderDigest: memory must be an object');
  const lines = [];
  lines.push(`Collaboration rounds recorded: ${memory.rounds}`);
  if (memory.logs.length > 0) {
    lines.push('Recent discussion logs:');
    const recent = memory.logs.slice(-3);
    for (let i = 0; i < recent.length; i += 1) {
      lines.push(`- ${recent[i]}`);
    }
  }
  if (memory.feedback.length > 0) {
    lines.push('Recent moderator feedback:');
    const recent = memory.feedback.slice(-3);
    for (let i = 0; i < recent.length; i += 1) {
      lines.push(`- ${recent[i]}`);
    }
  }
  if (memory.reports.length > 0) {
    lines.push(`Team reports accumulated: ${memory.reports.length}`);
    const last = memory.reports[memory.reports.length - 1];
    lines.push(`Latest report excerpt: ${last.slice(0, 400)}`);
  }
  if (memory.lastEntropy !== null) {
    lines.push(
      `Latest answer-distribution entropy: ${memory.lastEntropy.toFixed(4)} (${memory.lastConsensus})`,
    );
  }
  return lines.join('\n');
}

/**
 * Read an already-provided instance of this plugin's service from the live
 * registry. Returning it makes a repeated apply in the same isolation scope a
 * no-op instead of a duplicate prompt-registration failure.
 */
function readProvidedService(ctx) {
  const reflect = ctx && ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') return undefined;
  try {
    const existing = reflect.get(PREFIX);
    if (existing && typeof existing === 'object') return existing;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * DSH plugin apply: registers a dynamic prompt section and context that reflect
 * the live collaboration memory for the current session, and exposes the
 * writer service under `mdagentsCollabMemory`.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply: ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('apply: ctx.systemPrompt.section is required');
  }
  if (typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('apply: ctx.systemPrompt.context is required');
  }

  const alreadyApplied = readProvidedService(ctx);
  if (alreadyApplied) return alreadyApplied;

  const threshold =
    isPlainObject(config) && typeof config.consensusThreshold === 'number'
      ? config.consensusThreshold
      : 0.5;

  /** session id -> immutable memory record */
  const memories = new Map();

  function getOrCreate(session, operation) {
    const key = requireSessionKey(session, operation);
    let memory = memories.get(key);
    if (!memory) {
      memory = createMemory();
      memories.set(key, memory);
    }
    return memory;
  }

  function peek(session) {
    const key = sessionKey(session);
    if (key === null) return null;
    return memories.get(key) || null;
  }

  const service = {
    get(session) {
      return peek(session) || createMemory();
    },
    appendRound(session, payload) {
      const key = requireSessionKey(session, 'appendRound');
      const next = appendRound(getOrCreate(session, 'appendRound'), payload);
      memories.set(key, next);
      return next;
    },
    appendReport(session, report) {
      const key = requireSessionKey(session, 'appendReport');
      const next = appendReport(getOrCreate(session, 'appendReport'), report);
      memories.set(key, next);
      return next;
    },
    recordAnswers(session, answers) {
      const key = requireSessionKey(session, 'recordAnswers');
      const next = recordAnswers(getOrCreate(session, 'recordAnswers'), answers, threshold);
      memories.set(key, next);
      return next;
    },
    digest(session) {
      return renderDigest(getOrCreate(session, 'digest'));
    },
    reset(session) {
      memories.delete(requireSessionKey(session, 'reset'));
    },
  };

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: (assembleContext) => {
      const session = sessionFromAssembly(assembleContext);
      if (!session) return '';
      const memory = peek(session) || createMemory();
      return [
        'Collaboration memory (MDAgents-adapted):',
        renderDigest(memory),
        'Use the recorded rounds, moderator feedback and reports when forming the final decision.',
      ].join('\n');
    },
  });

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    text: (assembleContext) => {
      const session = sessionFromAssembly(assembleContext);
      if (!session) return '';
      const memory = peek(session);
      if (!memory) return '';
      if (memory.rounds === 0 && memory.reports.length === 0 && memory.lastEntropy === null) {
        return '';
      }
      return renderDigest(memory);
    },
  });

  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide(`${PREFIX}`, service);
    } catch (error) {
      const raced = readProvidedService(ctx);
      if (raced) return raced;
      throw error;
    }
  }

  return service;
}

export default { name, inject, apply };