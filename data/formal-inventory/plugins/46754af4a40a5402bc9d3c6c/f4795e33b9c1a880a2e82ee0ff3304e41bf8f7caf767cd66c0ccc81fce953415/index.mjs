// LOCKED: false
// LOCKED: false
// PAIR-SAFE contextMemory extension: native cordis plugin (no framework import).
export const name = 'pair-safe-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'pairSafeCtx';
const DEFAULT_WINDOW = 4;
const DEFAULT_SEED_FRACTION = 1 / 3;

const THEME_KEYS = ['core_emotions', 'recurrent_narratives', 'key_beliefs', 'symptom_patterns'];

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return value;
}

function normalizeSpeaker(speaker) {
  if (speaker === 'C' || speaker === 'T') return speaker;
  throw new TypeError('speaker must be "C" or "T"');
}

/** Split seed material into lines, dropping blank lines. */
export function splitSeedLines(seedText) {
  assertNonEmptyString(seedText, 'seedText');
  return seedText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Take the first `fraction` of the seed lines (at least one line).
 * Deterministic: floor(len * fraction), clamped to [1, len].
 */
export function initialContextLines(seedText, fraction = DEFAULT_SEED_FRACTION) {
  const lines = splitSeedLines(seedText);
  if (typeof fraction !== 'number' || Number.isNaN(fraction) || fraction <= 0 || fraction > 1) {
    throw new TypeError('fraction must be a number in (0, 1]');
  }
  const count = Math.min(lines.length, Math.max(1, Math.floor(lines.length * fraction)));
  return lines.slice(0, count);
}

/** Parse a transcript line into {speaker, text}; returns null when unparseable. */
export function parseTranscriptLine(line) {
  if (typeof line !== 'string') return null;
  const match = /^\s*([CT])\s*:\s*(.*)$/.exec(line);
  if (!match) return null;
  return { speaker: match[1], text: match[2].trim() };
}

/** Parse seed material into ordered turns; unparseable lines are skipped. */
export function parseTranscript(seedText) {
  const lines = splitSeedLines(seedText);
  const turns = [];
  for (const line of lines) {
    const parsed = parseTranscriptLine(line);
    if (parsed) turns.push(parsed);
  }
  return turns;
}

/** Render turns back to C:/T: transcript form. */
export function renderTranscript(turns) {
  if (!Array.isArray(turns)) throw new TypeError('turns must be an array');
  return turns
    .map((turn) => {
      if (!turn || typeof turn !== 'object') throw new TypeError('turn must be an object');
      const speaker = normalizeSpeaker(turn.speaker);
      const text = typeof turn.text === 'string' ? turn.text : '';
      return `${speaker}: ${text}`.trimEnd();
    })
    .join('\n');
}

/** Last `window` turns, preserving order. window must be a positive integer. */
export function recentWindow(turns, window = DEFAULT_WINDOW) {
  if (!Array.isArray(turns)) throw new TypeError('turns must be an array');
  assertPositiveInt(window, 'window');
  if (turns.length <= window) return turns.slice();
  return turns.slice(turns.length - window);
}

/**
 * Deterministic theme extraction from seed material.
 * Collects distinct C: utterances (seeker side) as evidence buckets.
 * No model call, no fabrication: only text present in the seed.
 */
export function extractThemes(seedText, options = {}) {
  const maxPerBucket = options.maxPerBucket ?? 5;
  assertPositiveInt(maxPerBucket, 'maxPerBucket');
  const turns = parseTranscript(seedText);
  const seekerTurns = turns.filter((turn) => turn.speaker === 'C' && turn.text.length > 0);
  const buckets = {};
  for (const key of THEME_KEYS) buckets[key] = [];
  // Round-robin assignment keeps buckets balanced and deterministic.
  seekerTurns.forEach((turn, index) => {
    const key = THEME_KEYS[index % THEME_KEYS.length];
    if (buckets[key].length < maxPerBucket && !buckets[key].includes(turn.text)) {
      buckets[key].push(turn.text);
    }
  });
  return buckets;
}

/**
 * Pick a single target behavior: the first T: utterance that reads as a
 * forward-looking invitation (contains a question mark or an invitation cue).
 * Falls back to the first non-empty T: utterance. Returns '' when none exist.
 */
export function extractTargetBehavior(seedText) {
  const turns = parseTranscript(seedText);
  const therapistTurns = turns.filter((turn) => turn.speaker === 'T' && turn.text.length > 0);
  if (therapistTurns.length === 0) return '';
  const cue = /\?|\b(what|how|would|could|might|consider|explore|together)\b/i;
  const invited = therapistTurns.find((turn) => cue.test(turn.text));
  return (invited ?? therapistTurns[0]).text;
}

/** Build the full session context bundle from seed material. */
export function buildSessionContext(seedText, options = {}) {
  const window = options.window ?? DEFAULT_WINDOW;
  const fraction = options.seedFraction ?? DEFAULT_SEED_FRACTION;
  const initialLines = initialContextLines(seedText, fraction);
  const turns = parseTranscript(seedText);
  return {
    initialContext: initialLines.join('\n'),
    themes: extractThemes(seedText, options),
    targetBehavior: extractTargetBehavior(seedText),
    seedTurns: turns,
    window,
  };
}

/** Render themes as a stable JSON block for prompt injection. */
export function renderThemes(themes) {
  if (!themes || typeof themes !== 'object') throw new TypeError('themes must be an object');
  const ordered = {};
  for (const key of THEME_KEYS) {
    const value = themes[key];
    ordered[key] = Array.isArray(value) ? value.slice() : [];
  }
  return JSON.stringify(ordered, null, 2);
}

/**
 * Build the auditor view: only the rolling window of recent turns.
 * Returns '' when the window is empty.
 */
export function auditorView(turns, window = DEFAULT_WINDOW) {
  const slice = recentWindow(turns, window);
  return slice.length === 0 ? '' : renderTranscript(slice);
}

/**
 * Build the generator view: shared initial context + target behavior +
 * full transcript so far. Sections are labelled so the model can tell them apart.
 */
export function generatorView(session, turns) {
  if (!session || typeof session !== 'object') throw new TypeError('session must be an object');
  if (!Array.isArray(turns)) throw new TypeError('turns must be an array');
  const parts = [];
  if (session.initialContext) {
    parts.push(`[shared-initial-context]\n${session.initialContext}`);
  }
  if (session.targetBehavior) {
    parts.push(`[target-behavior]\n${session.targetBehavior}`);
  }
  if (turns.length > 0) {
    parts.push(`[conversation-history]\n${renderTranscript(turns)}`);
  }
  return parts.join('\n\n');
}

/**
 * Create the in-memory session store used by the plugin.
 * Pure data structure; no I/O.
 */
export function createSessionStore(options = {}) {
  const window = options.window ?? DEFAULT_WINDOW;
  assertPositiveInt(window, 'window');
  const sessions = new Map();

  function requireSession(sessionId) {
    assertNonEmptyString(sessionId, 'sessionId');
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`unknown session: ${sessionId}`);
    return session;
  }

  return {
    window,
    open(sessionId, seedText, openOptions = {}) {
      assertNonEmptyString(sessionId, 'sessionId');
      const built = buildSessionContext(seedText, {
        window,
        seedFraction: openOptions.seedFraction ?? DEFAULT_SEED_FRACTION,
        maxPerBucket: openOptions.maxPerBucket ?? 5,
      });
      const session = {
        sessionId,
        initialContext: built.initialContext,
        themes: built.themes,
        targetBehavior: built.targetBehavior,
        turns: built.seedTurns.slice(),
      };
      sessions.set(sessionId, session);
      return session;
    },
    has(sessionId) {
      return sessions.has(sessionId);
    },
    /** Session ids in insertion order. */
    ids() {
      return [...sessions.keys()];
    },
    append(sessionId, speaker, text) {
      const session = requireSession(sessionId);
      const normalized = normalizeSpeaker(speaker);
      if (typeof text !== 'string') throw new TypeError('text must be a string');
      session.turns.push({ speaker: normalized, text });
      return session.turns.length;
    },
    turns(sessionId) {
      return requireSession(sessionId).turns.slice();
    },
    auditorView(sessionId) {
      return auditorView(requireSession(sessionId).turns, window);
    },
    generatorView(sessionId) {
      const session = requireSession(sessionId);
      return generatorView(session, session.turns);
    },
    themesJson(sessionId) {
      return renderThemes(requireSession(sessionId).themes);
    },
    targetBehavior(sessionId) {
      return requireSession(sessionId).targetBehavior;
    },
    close(sessionId) {
      return sessions.delete(sessionId);
    },
    size() {
      return sessions.size;
    },
  };
}

/**
 * Join one rendered view per open session.
 * Re-evaluated on every assembly, so appends and closes are visible immediately.
 */
function joinSessionViews(store, view, label) {
  const ids = store.ids();
  if (ids.length === 0) return '';
  return ids
    .map((id) => `[${label}:${id}]\n${view(store, id)}`)
    .join('\n\n');
}

export function apply(ctx, config = {}) {
  const window = config.window ?? DEFAULT_WINDOW;
  assertPositiveInt(window, 'window');
  const store = createSessionStore({ window });

  ctx.provide(`${PREFIX}Store`, store);

  ctx.systemPrompt.section({
    name: `${PREFIX}.policy`,
    order: 40,
    text: [
      'Session context policy (paired-audit):',
      '- The auditor sees only the most recent turns of the transcript.',
      '- The generator sees the shared initial context, the session target behavior, and the full transcript.',
      '- Themes constrain role consistency; they are not new facts.',
    ].join('\n'),
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.auditorWindow`,
    order: 41,
    text: () => joinSessionViews(store, (s, id) => s.auditorView(id), 'auditor-window'),
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.generatorView`,
    order: 42,
    text: () => joinSessionViews(store, (s, id) => s.generatorView(id), 'generator-view'),
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.themes`,
    order: 43,
    text: () => joinSessionViews(store, (s, id) => s.themesJson(id), 'themes'),
  });
}