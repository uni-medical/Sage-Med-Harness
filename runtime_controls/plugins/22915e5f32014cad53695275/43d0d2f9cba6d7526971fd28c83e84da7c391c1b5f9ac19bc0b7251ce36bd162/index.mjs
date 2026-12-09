// LOCKED: false
// LOCKED: false
export const name = 'oncology-eval-feedback';
export const inject = [];

const PREFIX = 'oncologyEvalFeedback';

// ---------------------------------------------------------------------------
// Pure logic: statement segmentation
// ---------------------------------------------------------------------------

const CITATION_RE = /\[(?:Tool|Source\s*\d+|\d+)\]/g;
const SENTENCE_SPLIT_RE = /(?<=[.!?])\s+/;
const TRAILING_PUNCTUATION_RE = /^[.!?]+/;

/**
 * Split one sentence into units that end at a citation marker.
 * Punctuation directly after the marker stays with the cited unit, so
 * "Disease progressed [Tool]." yields a single unit rather than a lone ".".
 * A marker is only a boundary when non-blank text follows it.
 */
function splitSentenceAtCitations(sentence) {
  const units = [];
  let start = 0;
  CITATION_RE.lastIndex = 0;
  let m;
  while ((m = CITATION_RE.exec(sentence)) !== null) {
    let end = m.index + m[0].length;
    const punctuation = TRAILING_PUNCTUATION_RE.exec(sentence.slice(end));
    if (punctuation) end += punctuation[0].length;
    if (sentence.slice(end).trim().length === 0) continue;
    const head = sentence.slice(start, end).trim();
    if (head.length > 0) units.push(head);
    start = end;
  }
  const tail = sentence.slice(start).trim();
  if (tail.length > 0) units.push(tail);
  return units;
}

/**
 * Split a free-text answer into evaluable statement units.
 * A unit ends at a citation marker or at a topic transition (approximated by
 * sentence boundaries). Empty/whitespace-only fragments are dropped.
 */
export function segmentStatements(text) {
  if (typeof text !== 'string') {
    throw new TypeError('segmentStatements: text must be a string');
  }
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return [];

  const units = [];
  for (const sentence of normalized.split(SENTENCE_SPLIT_RE)) {
    const trimmed = sentence.trim();
    if (trimmed.length === 0) continue;
    for (const unit of splitSentenceAtCitations(trimmed)) {
      if (unit.length > 0) units.push(unit);
    }
  }
  return units;
}

// ---------------------------------------------------------------------------
// Pure logic: rating aggregation
// ---------------------------------------------------------------------------

// Ordinal severity ladders. Higher index = more adverse.
export const CORRECTNESS_LADDER = ['correct', 'wrong', 'harmful'];
export const CITATION_LADDER = ['correct', 'irrelevant', 'wrong'];

export function severityRank(ladder, value) {
  const idx = ladder.indexOf(value);
  if (idx < 0) {
    throw new RangeError(`severityRank: unknown value ${JSON.stringify(value)} for ladder ${ladder.join('|')}`);
  }
  return idx;
}

/**
 * Aggregate independent reviewer ratings for one unit.
 * Majority vote; on a tie (or no strict majority) pick the most adverse
 * rating present, per the paper's hierarchical schema.
 */
export function aggregateRatings(ladder, ratings) {
  if (!Array.isArray(ratings) || ratings.length === 0) {
    throw new TypeError('aggregateRatings: ratings must be a non-empty array');
  }
  const counts = new Map();
  for (const r of ratings) {
    severityRank(ladder, r); // validates
    counts.set(r, (counts.get(r) || 0) + 1);
  }
  const total = ratings.length;
  let best = null;
  let bestCount = -1;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  // Strict majority -> that value.
  if (bestCount * 2 > total) return best;
  // Tie / no majority -> most adverse among the tied top values.
  let worst = null;
  let worstRank = -1;
  for (const [value, count] of counts) {
    if (count !== bestCount) continue;
    const rank = severityRank(ladder, value);
    if (rank > worstRank) {
      worstRank = rank;
      worst = value;
    }
  }
  return worst;
}

// ---------------------------------------------------------------------------
// Pure logic: completeness via predefined keywords
// ---------------------------------------------------------------------------

/**
 * Completeness = fraction of expected keyword groups that appear in the
 * answer. Each group is an array of alternative spellings; a group counts as
 * covered if any alternative is present (case-insensitive substring match).
 */
export function scoreCompleteness(answerText, keywordGroups) {
  if (typeof answerText !== 'string') {
    throw new TypeError('scoreCompleteness: answerText must be a string');
  }
  if (!Array.isArray(keywordGroups)) {
    throw new TypeError('scoreCompleteness: keywordGroups must be an array');
  }
  if (keywordGroups.length === 0) {
    return { covered: 0, total: 0, ratio: null, missing: [] };
  }
  const haystack = answerText.toLowerCase();
  let covered = 0;
  const missing = [];
  for (const group of keywordGroups) {
    if (!Array.isArray(group) || group.length === 0) {
      throw new TypeError('scoreCompleteness: each keyword group must be a non-empty array');
    }
    const hit = group.some((alt) => {
      if (typeof alt !== 'string' || alt.length === 0) {
        throw new TypeError('scoreCompleteness: keyword alternatives must be non-empty strings');
      }
      return haystack.includes(alt.toLowerCase());
    });
    if (hit) covered += 1;
    else missing.push(group[0]);
  }
  return { covered, total: keywordGroups.length, ratio: covered / keywordGroups.length, missing };
}

// ---------------------------------------------------------------------------
// Pure logic: tool-use accounting
// ---------------------------------------------------------------------------

/**
 * Tool-use accounting per the paper's four ratios.
 * expected: [{name, required:boolean}]
 * actual:   [{name, ok:boolean}]
 */
export function scoreToolUse(expected, actual) {
  if (!Array.isArray(expected) || !Array.isArray(actual)) {
    throw new TypeError('scoreToolUse: expected and actual must be arrays');
  }
  const required = expected.filter((e) => e && e.required === true);
  const actualByName = new Map();
  for (const a of actual) {
    if (!a || typeof a.name !== 'string') {
      throw new TypeError('scoreToolUse: actual entries need a string name');
    }
    const prev = actualByName.get(a.name) || [];
    prev.push(a);
    actualByName.set(a.name, prev);
  }
  let requiredSuccessful = 0;
  let requiredFailed = 0;
  let requiredUnused = 0;
  for (const e of required) {
    if (typeof e.name !== 'string') {
      throw new TypeError('scoreToolUse: expected entries need a string name');
    }
    const calls = actualByName.get(e.name) || [];
    if (calls.length === 0) {
      requiredUnused += 1;
    } else if (calls.some((c) => c.ok === true)) {
      requiredSuccessful += 1;
    } else {
      requiredFailed += 1;
    }
  }
  const requiredNames = new Set(required.map((e) => e.name));
  let notRequiredFailed = 0;
  for (const a of actual) {
    if (!requiredNames.has(a.name) && a.ok !== true) notRequiredFailed += 1;
  }
  return {
    requiredTotal: required.length,
    requiredSuccessful,
    requiredFailed,
    requiredUnused,
    notRequiredFailed,
    successRatio: required.length === 0 ? null : requiredSuccessful / required.length,
  };
}

// ---------------------------------------------------------------------------
// Pure logic: citation alignment self-check
// ---------------------------------------------------------------------------

/**
 * Single-iteration citation self-check: for each statement carrying a citation
 * marker, verify that at least one content token of the statement appears in
 * the supplied context window. Returns per-statement verdicts.
 */
export function selfCheckCitations(statements, contextText) {
  if (!Array.isArray(statements)) {
    throw new TypeError('selfCheckCitations: statements must be an array');
  }
  if (typeof contextText !== 'string') {
    throw new TypeError('selfCheckCitations: contextText must be a string');
  }
  const ctxLower = contextText.toLowerCase();
  const results = [];
  for (const stmt of statements) {
    if (typeof stmt !== 'string') {
      throw new TypeError('selfCheckCitations: statements must be strings');
    }
    CITATION_RE.lastIndex = 0;
    const hasCitation = CITATION_RE.test(stmt);
    if (!hasCitation) {
      results.push({ statement: stmt, cited: false, aligned: null });
      continue;
    }
    const tokens = stmt
      .replace(CITATION_RE, ' ')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4);
    const aligned = tokens.length > 0 && tokens.some((t) => ctxLower.includes(t));
    results.push({ statement: stmt, cited: true, aligned });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Pure logic: observed tool failure detection
// ---------------------------------------------------------------------------

const EXIT_CODE_RE = /\[exit code:\s*(-?\d+)\]/;

/** Flatten tool result content into searchable text. */
function toolResultText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') parts.push(part);
    else if (part && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('\n');
}

/**
 * A tool result is a failure when the tool reports an error or when the shell
 * reports a non-zero exit status in its output. Successful calls, including
 * zero-exit commands, must not be counted.
 */
export function isFailedToolResult(data) {
  const message = data && typeof data === 'object' ? data.message : undefined;
  if (!message || typeof message !== 'object') return false;
  if (message.isError === true) return true;
  const match = EXIT_CODE_RE.exec(toolResultText(message));
  if (!match) return false;
  return Number(match[1]) !== 0;
}

// ---------------------------------------------------------------------------
// Plugin apply
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new TypeError('oncology-eval-feedback: ctx.on is required');
  }
  const maxStatements = Number.isInteger(config.maxStatements) && config.maxStatements > 0
    ? config.maxStatements
    : 500;

  const state = {
    sessions: new Map(),
  };

  function bucket(sessionId) {
    let b = state.sessions.get(sessionId);
    if (!b) {
      b = {
        sessionId,
        events: 0,
        turns: 0,
        steps: 0,
        toolCalls: 0,
        toolFailures: 0,
        statements: [],
        lastEventType: null,
      };
      state.sessions.set(sessionId, b);
    }
    return b;
  }

  const service = {
    /** Record an answer for later evaluation. */
    recordAnswer(sessionId, text) {
      const b = bucket(sessionId);
      const units = segmentStatements(text).slice(0, maxStatements);
      b.statements.push(...units);
      return units.length;
    },
    /** Aggregate reviewer ratings for one unit. */
    aggregate(ladderName, ratings) {
      const ladder = ladderName === 'citation' ? CITATION_LADDER : CORRECTNESS_LADDER;
      return aggregateRatings(ladder, ratings);
    },
    completeness(answerText, keywordGroups) {
      return scoreCompleteness(answerText, keywordGroups);
    },
    toolUse(expected, actual) {
      return scoreToolUse(expected, actual);
    },
    selfCheck(sessionId, contextText) {
      const b = bucket(sessionId);
      return selfCheckCitations(b.statements, contextText);
    },
    /** Readable snapshot of observed session activity. */
    snapshot(sessionId) {
      const b = state.sessions.get(sessionId);
      if (!b) return null;
      return {
        sessionId: b.sessionId,
        events: b.events,
        turns: b.turns,
        steps: b.steps,
        toolCalls: b.toolCalls,
        toolFailures: b.toolFailures,
        statementCount: b.statements.length,
        lastEventType: b.lastEventType,
      };
    },
    listSessions() {
      return Array.from(state.sessions.keys());
    },
  };

  ctx.on('session/event', (session, event) => {
    if (!session || !event || typeof event.type !== 'string') return;
    const sessionId = session.id || session.sessionId || 'unknown';
    const b = bucket(sessionId);
    b.events += 1;
    b.lastEventType = event.type;
    if (event.type === 'turn/start') b.turns += 1;
    else if (event.type === 'step/start') b.steps += 1;
    else if (event.type === 'tool/call') b.toolCalls += 1;
    else if (event.type === 'tool/result') {
      if (isFailedToolResult(event.data)) b.toolFailures += 1;
    }
  }, { global: true });

  ctx.provide(`${PREFIX}Evaluation`, service);
  return service;
}

export default { name, inject, apply };