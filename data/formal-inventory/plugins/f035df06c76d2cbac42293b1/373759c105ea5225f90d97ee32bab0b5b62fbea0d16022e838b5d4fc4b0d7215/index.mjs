// LOCKED: false
// LOCKED: false
// Layered campaign memory for a MADDIE-style orchestrator, exposed as a DSH
// contextMemory extension: one prefixed system-prompt context whose text is
// recomputed on every assemble, plus a `maddieMemory` service.
export const name = 'maddie-layered-campaign-memory';
export const inject = ['systemPrompt'];

export const DEFAULTS = Object.freeze({
  tokenThreshold: 32000,
  recentSystemLimit: 8,
  sectionName: 'maddie-memory',
  sectionOrder: 40,
  maxNoteChars: 12000,
  relevanceHalfLife: 6,
});

const LAYER_PERMANENT = 'permanent';
const LAYER_ROLLING = 'rolling';

// Per-section character caps used while building the compacted note. The sum of
// every cap stays below maxNoteChars so the note can never truncate away its
// fixed omission statement; entries are dropped (lowest relevance first) before
// the note is allowed to exceed the cap.
const NOTE_CAPS = Object.freeze({
  goal: 2000,
  thresholds: 800,
  priorSummary: 1600,
  status: 800,
  entry: 400,
  artifactText: 240,
  artifacts: 12,
});

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return v;
}

function assertNonNegativeInteger(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return v;
}

/** Deterministic token estimate: ~4 chars per token, rounded up. */
export function estimateTokens(text) {
  if (typeof text !== 'string') {
    throw new TypeError('estimateTokens expects a string');
  }
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Deterministic relevance score in [0, 1].
 * 0.6 * recency + 0.3 * goal-keyword overlap + 0.1 * min(1, refCount / 5).
 * Recency decays by exponential half-life from the newest entry. No model
 * calls, no randomness; the weights are an implementation choice of this
 * plugin (the paper only says "recency and relevance").
 */
export function scoreRelevance(entry, index, total, goalText, options = {}) {
  if (!isPlainObject(entry)) {
    throw new TypeError('scoreRelevance expects an entry object');
  }
  assertNonNegativeInteger(index, 'index');
  assertNonNegativeInteger(total, 'total');
  const halfLife = options.halfLife === undefined
    ? DEFAULTS.relevanceHalfLife
    : assertFiniteNumber(options.halfLife, 'halfLife');
  if (halfLife <= 0) {
    throw new RangeError('halfLife must be positive');
  }
  const age = Math.max(0, total - 1 - index);
  const recency = Math.pow(0.5, age / halfLife);

  const goal = typeof goalText === 'string' ? goalText.toLowerCase() : '';
  const goalWords = new Set(goal.split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  const body = `${entry.kind || ''} ${entry.text || ''}`.toLowerCase();
  const bodyWords = new Set(body.split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  let overlap = 0;
  if (goalWords.size > 0) {
    let hits = 0;
    for (const w of goalWords) {
      if (bodyWords.has(w)) hits += 1;
    }
    overlap = hits / goalWords.size;
  }

  const refs = Number.isInteger(entry.refCount) && entry.refCount > 0
    ? Math.min(1, entry.refCount / 5)
    : 0;

  const score = 0.6 * recency + 0.3 * overlap + 0.1 * refs;
  return Math.max(0, Math.min(1, score));
}

function normalizeEntry(raw, layer) {
  if (!isPlainObject(raw)) {
    throw new TypeError('memory entry must be an object');
  }
  const kind = assertNonEmptyString(raw.kind, 'entry.kind');
  const text = assertNonEmptyString(raw.text, 'entry.text');
  const entry = { kind, text, layer };
  if (raw.artifactPath !== undefined) {
    entry.artifactPath = assertNonEmptyString(raw.artifactPath, 'entry.artifactPath');
  }
  if (raw.refCount !== undefined) {
    entry.refCount = assertNonNegativeInteger(raw.refCount, 'entry.refCount');
  }
  return entry;
}

function renderEntry(entry) {
  const path = entry.artifactPath ? ` [${entry.artifactPath}]` : '';
  return `- (${entry.kind})${path} ${entry.text}`;
}

function truncate(text, limit) {
  if (typeof text !== 'string') return '';
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  const marker = '...[truncated]';
  if (limit <= marker.length) return text.slice(0, limit);
  return `${text.slice(0, limit - marker.length)}${marker}`;
}

function noteHeadLines(state, options) {
  const lines = [];
  lines.push('## Compacted recollection (first person)');
  lines.push('I am writing this note to my future self because my working memory was compacted; it is my own recollection, not a third-party report.');
  lines.push('1. Primary Request and Intent:');
  lines.push(`   ${state.goal ? truncate(state.goal, NOTE_CAPS.goal) : '(not recorded)'}`);
  const pairs = Object.keys(state.thresholds)
    .sort()
    .map((k) => `${k}=${state.thresholds[k]}`);
  if (pairs.length > 0) {
    lines.push(`   Thresholds in effect: ${truncate(pairs.join(', '), NOTE_CAPS.thresholds)}`);
  }
  lines.push(`   Effective limits: tokenThreshold=${options.tokenThreshold}, recentSystemLimit=${options.recentSystemLimit}`);
  lines.push('2. Progress:');
  return lines;
}

function noteTailLines(state, selected) {
  const lines = [];
  const artifacts = selected
    .filter((item) => item.entry.artifactPath)
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .slice(0, NOTE_CAPS.artifacts)
    .sort((a, b) => a.index - b.index);
  lines.push('3. Artifacts:');
  if (artifacts.length === 0) {
    lines.push('   - (none recorded)');
  } else {
    for (const item of artifacts) {
      lines.push(`   - ${item.entry.artifactPath}: ${truncate(item.entry.text, NOTE_CAPS.artifactText)}`);
    }
  }
  lines.push('4. Problem Solving:');
  lines.push(`   ${state.blocker ? truncate(state.blocker, NOTE_CAPS.status) : 'I have no blocker recorded.'}`);
  lines.push('5. Current Work:');
  lines.push(`   ${state.currentWork ? truncate(state.currentWork, NOTE_CAPS.status) : 'I was idle when I wrote this note.'}`);
  lines.push('6. Next Step:');
  lines.push(`   ${state.nextStep ? truncate(state.nextStep, NOTE_CAPS.status) : 'I have no next step recorded.'}`);
  lines.push('');
  lines.push('Omitted on purpose (rebuilt automatically): environment tree, agent roster, action format, task-set rules.');
  return lines;
}

/**
 * Build the compacted first-person note. Section-aware budgeting keeps every
 * required section (request, thresholds, progress, artifacts, problem solving,
 * current work, next step) and the fixed omission statement inside maxNoteChars
 * even when a single progress entry is far larger than the cap. Relevance
 * ranking selects which entries survive when the budget is tight.
 */
function renderNote(state, options) {
  const limit = options.maxNoteChars;
  const permanentAll = Array.isArray(state.permanent) ? state.permanent : [];
  const rollingAll = Array.isArray(state.rolling) ? state.rolling : [];
  const rolling = rollingAll.slice(-options.recentSystemLimit);
  const priorSummary = typeof state.summary === 'string' && state.summary.trim() !== ''
    ? state.summary.trim()
    : '';

  const scored = permanentAll.map((entry, index) => ({
    entry,
    index,
    score: scoreRelevance(entry, index, permanentAll.length, state.goal, {
      halfLife: options.halfLife,
    }),
  }));

  const assemble = (selected) => {
    const lines = noteHeadLines(state, options);
    if (selected.length === 0) {
      lines.push('   - (no recorded steps)');
    } else {
      const ordered = selected.slice().sort((a, b) => a.index - b.index);
      for (const item of ordered) {
        const path = item.entry.artifactPath ? ` [${item.entry.artifactPath}]` : '';
        lines.push(`   - [Me] I recorded (${item.entry.kind})${path} ${truncate(item.entry.text, NOTE_CAPS.entry)}`);
      }
    }
    if (rolling.length > 0) {
      lines.push('   Recent system messages I kept:');
      for (const entry of rolling) {
        lines.push(`   - [Me] I handled a system (${entry.kind}) message: ${truncate(entry.text, NOTE_CAPS.entry)}`);
      }
    }
    if (priorSummary) {
      // A previous recollection is carried forward. Its copy of the goal is
      // de-duplicated so the primary request stays visible exactly once.
      const deDuped = state.goal
        ? priorSummary.split(state.goal).join('[my original request, stated above]')
        : priorSummary;
      lines.push('   Earlier recollection from my previous compaction:');
      lines.push(`   ${truncate(deDuped.replace(/\s*\n\s*/g, ' '), NOTE_CAPS.priorSummary)}`);
    }
    lines.push(...noteTailLines(state, selected));
    return lines.join('\n');
  };

  let kept = scored.slice();
  let note = assemble(kept);
  while (note.length > limit && kept.length > 0) {
    const ordered = kept
      .slice()
      .sort((a, b) => (a.score - b.score) || (a.index - b.index));
    // Drop the least relevant non-artifact entry first: artifact entries carry
    // result paths that cannot be rebuilt from the transcript.
    const victim = ordered.find((item) => !item.entry.artifactPath) || ordered[0];
    kept = kept.filter((item) => item !== victim);
    note = assemble(kept);
  }
  if (note.length > limit) {
    // Unreachable with the caps above, but never let truncation eat the tail.
    const tail = noteTailLines(state, []).join('\n');
    const room = limit - tail.length - 2;
    note = room > 0 ? `${note.slice(0, room)}\n${tail}` : tail.slice(-limit);
  }
  return note;
}

function cloneState(state) {
  return {
    goal: state.goal,
    thresholds: { ...state.thresholds },
    permanent: state.permanent.map((e) => ({ ...e })),
    rolling: state.rolling.map((e) => ({ ...e })),
    summary: state.summary,
    blocker: state.blocker,
    currentWork: state.currentWork,
    nextStep: state.nextStep,
    compactions: state.compactions,
  };
}

/**
 * Compact a memory state. Returns a new state object; input is not mutated.
 * Compaction happens only when the estimated token count is strictly above the
 * threshold. The rolling layer is capped at recentSystemLimit on every call.
 */
export function compactMemory(state, options = {}) {
  if (!isPlainObject(state)) {
    throw new TypeError('compactMemory expects a state object');
  }
  if (!isPlainObject(options)) {
    throw new TypeError('compactMemory options must be an object');
  }
  const opts = {
    tokenThreshold: options.tokenThreshold === undefined
      ? DEFAULTS.tokenThreshold
      : assertNonNegativeInteger(options.tokenThreshold, 'tokenThreshold'),
    recentSystemLimit: options.recentSystemLimit === undefined
      ? DEFAULTS.recentSystemLimit
      : assertNonNegativeInteger(options.recentSystemLimit, 'recentSystemLimit'),
    maxNoteChars: options.maxNoteChars === undefined
      ? DEFAULTS.maxNoteChars
      : assertNonNegativeInteger(options.maxNoteChars, 'maxNoteChars'),
    halfLife: options.halfLife === undefined
      ? DEFAULTS.relevanceHalfLife
      : assertFiniteNumber(options.halfLife, 'halfLife'),
  };
  if (opts.halfLife <= 0) {
    throw new RangeError('halfLife must be positive');
  }

  const permanent = Array.isArray(state.permanent)
    ? state.permanent.map((e) => normalizeEntry(e, LAYER_PERMANENT))
    : [];
  const rolling = Array.isArray(state.rolling)
    ? state.rolling.map((e) => normalizeEntry(e, LAYER_ROLLING))
    : [];
  const summary = typeof state.summary === 'string' && state.summary.trim() !== ''
    ? state.summary
    : null;

  const next = {
    goal: typeof state.goal === 'string' ? state.goal : '',
    thresholds: isPlainObject(state.thresholds) ? { ...state.thresholds } : {},
    permanent,
    rolling,
    summary,
    blocker: typeof state.blocker === 'string' ? state.blocker : '',
    currentWork: typeof state.currentWork === 'string' ? state.currentWork : '',
    nextStep: typeof state.nextStep === 'string' ? state.nextStep : '',
    compactions: Number.isInteger(state.compactions) && state.compactions >= 0
      ? state.compactions
      : 0,
  };

  const rendered = renderMemory(next);
  if (estimateTokens(rendered) <= opts.tokenThreshold) {
    // Below the threshold the working layers stay verbatim, but the rolling
    // layer is still bounded to the newest N system messages.
    return { ...next, rolling: next.rolling.slice(-opts.recentSystemLimit) };
  }

  const keptRolling = next.rolling.slice(-opts.recentSystemLimit);
  const note = renderNote({ ...next, rolling: keptRolling }, opts);

  return {
    goal: next.goal,
    thresholds: next.thresholds,
    permanent: [],
    rolling: [],
    summary: note,
    blocker: next.blocker,
    currentWork: next.currentWork,
    nextStep: next.nextStep,
    compactions: next.compactions + 1,
  };
}

/** Render the memory state as prompt text. */
export function renderMemory(state) {
  if (!isPlainObject(state)) {
    throw new TypeError('renderMemory expects a state object');
  }
  const parts = [];
  const summary = typeof state.summary === 'string' ? state.summary.trim() : '';
  if (summary !== '') {
    parts.push(summary.startsWith('#') ? summary : `## Compacted recollection (first person)\n${summary}`);
  }
  const goal = typeof state.goal === 'string' ? state.goal.trim() : '';
  if (goal !== '' && !(summary !== '' && summary.includes(goal))) {
    parts.push('## Campaign goal');
    parts.push(goal);
  }
  const thresholds = isPlainObject(state.thresholds) ? state.thresholds : {};
  const pairs = Object.keys(thresholds).sort().map((k) => `${k}=${thresholds[k]}`);
  if (pairs.length > 0 && !(summary !== '' && pairs.every((pair) => summary.includes(pair)))) {
    parts.push('## Thresholds in effect');
    parts.push(pairs.join(', '));
  }
  const permanent = Array.isArray(state.permanent) ? state.permanent : [];
  if (permanent.length > 0) {
    parts.push('## Campaign record (full)');
    for (const e of permanent) parts.push(renderEntry(e));
  }
  const rolling = Array.isArray(state.rolling) ? state.rolling : [];
  if (rolling.length > 0) {
    parts.push('## Recent system messages');
    for (const e of rolling) parts.push(renderEntry(e));
  }
  if (typeof state.blocker === 'string' && state.blocker.trim() !== '') {
    parts.push('## Current blocker');
    parts.push(state.blocker.trim());
  }
  if (typeof state.currentWork === 'string' && state.currentWork.trim() !== '') {
    parts.push('## Current work');
    parts.push(state.currentWork.trim());
  }
  if (typeof state.nextStep === 'string' && state.nextStep.trim() !== '') {
    parts.push('## Next step');
    parts.push(state.nextStep.trim());
  }
  return parts.join('\n');
}

function createMemoryStore(config) {
  const opts = {
    tokenThreshold: config.tokenThreshold === undefined
      ? DEFAULTS.tokenThreshold
      : assertNonNegativeInteger(config.tokenThreshold, 'config.tokenThreshold'),
    recentSystemLimit: config.recentSystemLimit === undefined
      ? DEFAULTS.recentSystemLimit
      : assertNonNegativeInteger(config.recentSystemLimit, 'config.recentSystemLimit'),
    maxNoteChars: config.maxNoteChars === undefined
      ? DEFAULTS.maxNoteChars
      : assertNonNegativeInteger(config.maxNoteChars, 'config.maxNoteChars'),
    halfLife: config.relevanceHalfLife === undefined
      ? DEFAULTS.relevanceHalfLife
      : assertFiniteNumber(config.relevanceHalfLife, 'config.relevanceHalfLife'),
  };

  let state = {
    goal: '',
    thresholds: {},
    permanent: [],
    rolling: [],
    summary: null,
    blocker: '',
    currentWork: '',
    nextStep: '',
    compactions: 0,
  };

  function maybeCompact() {
    state = compactMemory(state, opts);
    return state;
  }

  return {
    getState() {
      return state;
    },
    setGoal(goal, thresholds) {
      // Validate everything before mutating anything: a rejected call must
      // leave the memory exactly as it was.
      const nextGoal = assertNonEmptyString(goal, 'goal');
      let nextThresholds = null;
      if (thresholds !== undefined) {
        if (!isPlainObject(thresholds)) {
          throw new TypeError('thresholds must be an object');
        }
        nextThresholds = { ...thresholds };
      }
      state = {
        ...state,
        goal: nextGoal,
        thresholds: nextThresholds === null ? state.thresholds : nextThresholds,
      };
      return maybeCompact();
    },
    record(entry) {
      const normalized = normalizeEntry(entry, LAYER_PERMANENT);
      state = { ...state, permanent: [...state.permanent, normalized] };
      return maybeCompact();
    },
    recordSystem(entry) {
      const normalized = normalizeEntry(entry, LAYER_ROLLING);
      state = { ...state, rolling: [...state.rolling, normalized] };
      return maybeCompact();
    },
    setStatus({ blocker, currentWork, nextStep } = {}) {
      // Convert first, assign once: no partial updates on a bad argument.
      const nextBlocker = blocker === undefined ? state.blocker : String(blocker);
      const nextCurrentWork = currentWork === undefined ? state.currentWork : String(currentWork);
      const nextNextStep = nextStep === undefined ? state.nextStep : String(nextStep);
      state = {
        ...state,
        blocker: nextBlocker,
        currentWork: nextCurrentWork,
        nextStep: nextNextStep,
      };
      return maybeCompact();
    },
    snapshot() {
      return cloneState(state);
    },
    render() {
      return renderMemory(state);
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply requires a DSH context');
  }
  if (!isPlainObject(config)) {
    throw new TypeError('apply config must be an object');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('maddie-layered-campaign-memory requires ctx.systemPrompt.context');
  }

  const store = createMemoryStore(config);
  const sectionName = config.sectionName === undefined
    ? DEFAULTS.sectionName
    : assertNonEmptyString(config.sectionName, 'config.sectionName');
  const sectionOrder = config.sectionOrder === undefined
    ? DEFAULTS.sectionOrder
    : assertFiniteNumber(config.sectionOrder, 'config.sectionOrder');

  ctx.systemPrompt.context({
    name: sectionName,
    order: sectionOrder,
    // Recomputed on every assemble: memory writes show up in the next prompt
    // without a plugin reload. An empty store injects no text at all.
    text: () => {
      const body = store.render();
      if (body.trim() === '') return '';
      return `# Campaign memory (${sectionName})\n${body}`;
    },
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide('maddieMemory', {
      setGoal: store.setGoal,
      record: store.record,
      recordSystem: store.recordSystem,
      setStatus: store.setStatus,
      snapshot: store.snapshot,
      render: store.render,
    });
  }

  return store;
}