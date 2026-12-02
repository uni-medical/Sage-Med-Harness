// LOCKED: false
// LOCKED: false
//
// CellVoyager-style context memory (role: contextMemory).
//
// This plugin is an *extension service* on the native DSH Agent: it registers a
// uniquely prefixed prompt section plus one dynamic prompt context, and exposes
// a context-memory service (`cellvoyagerMemoryService`) whose state (three-part
// paper brief, prior-analysis history, notebook trajectory) is rendered lazily
// on every `systemPrompt.assemble()`. It does not replace or wrap the agent
// loop, and it never registers prompt entries after state updates.
//
// Pure logic (brief parsing, similarity/dedup, trajectory trimming, budget
// trimming) is exported for unit tests; `apply` wires the mechanism onto a real
// host context and is reload-safe (a second apply on an already-mounted host
// reuses the running service instead of registering duplicate prompt entries).

export const name = 'cellvoyager-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'cellvoyagerMemory';
const SERVICE_NAME = `${PREFIX}Service`;
const SECTION_NAME = `${PREFIX}:brief`;
const CONTEXT_NAME = `${PREFIX}:history`;

const DEFAULT_MAX_HISTORY = 20;
const DEFAULT_MAX_RECENT_STEPS = 3;
const DEFAULT_MAX_CHARS = 6000;
const DEFAULT_SIMILARITY = 0.8;
const DEFAULT_MAX_STEPS_KEPT = 50;

const BRIEF_SECTIONS = ['Biological background', "Paper's computational analyses", "Paper's dataset description"];

const STATUSES = ['planned', 'running', 'done', 'failed'];

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizeWhitespace(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

/**
 * Tokenize text for similarity scoring.
 *
 * Digit-only tokens are kept: numeric identifiers (cluster ids, thresholds,
 * donor counts, gene counts) are semantically meaningful in single-cell
 * analyses, so "cluster 1" and "cluster 2" must not collapse to the same
 * token set during near-duplicate detection.
 */
function tokenize(s) {
  return normalizeWhitespace(s)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(' ')
    .map((t) => t.trim())
    .filter((t) => t.length > 1 || /^[0-9]+$/.test(t));
}

/**
 * Parse a structured three-section brief from raw text.
 * Accepts headings like "Biological background", "Paper's computational analyses",
 * "Paper's dataset description" (case-insensitive, optional trailing colon).
 * Text outside the three headings (e.g. a preamble) is dropped.
 *
 * @returns {{ ok: boolean, sections: { background: string, analyses: string, dataset: string }, missing: string[] }}
 */
export function parseBrief(rawText) {
  if (!isNonEmptyString(rawText)) {
    return { ok: false, sections: { background: '', analyses: '', dataset: '' }, missing: [...BRIEF_SECTIONS] };
  }
  const text = String(rawText);
  const patterns = [
    { key: 'background', re: /biological\s+background\s*:?/i },
    { key: 'analyses', re: /paper'?s?\s+computational\s+analyses\s*:?/i },
    { key: 'dataset', re: /paper'?s?\s+dataset\s+description\s*:?/i },
  ];
  const hits = [];
  for (const p of patterns) {
    const m = p.re.exec(text);
    if (m) hits.push({ key: p.key, index: m.index, end: m.index + m[0].length });
  }
  hits.sort((a, b) => a.index - b.index);
  const sections = { background: '', analyses: '', dataset: '' };
  for (let i = 0; i < hits.length; i += 1) {
    const start = hits[i].end;
    const stop = i + 1 < hits.length ? hits[i + 1].index : text.length;
    sections[hits[i].key] = normalizeWhitespace(text.slice(start, stop));
  }
  const missing = [];
  if (!sections.background) missing.push(BRIEF_SECTIONS[0]);
  if (!sections.analyses) missing.push(BRIEF_SECTIONS[1]);
  if (!sections.dataset) missing.push(BRIEF_SECTIONS[2]);
  return { ok: missing.length === 0, sections, missing };
}

/**
 * Render a brief object into a stable prompt block.
 */
export function renderBrief(brief) {
  if (!brief || typeof brief !== 'object') return '';
  const parts = [];
  if (isNonEmptyString(brief.background)) parts.push(`Biological background: ${normalizeWhitespace(brief.background)}`);
  if (isNonEmptyString(brief.analyses)) parts.push(`Paper's computational analyses: ${normalizeWhitespace(brief.analyses)}`);
  if (isNonEmptyString(brief.dataset)) parts.push(`Paper's dataset description: ${normalizeWhitespace(brief.dataset)}`);
  return parts.join('\n');
}

/**
 * Numeric identifier tokens of a text (digit-only tokens, order insensitive).
 *
 * Numeric identifiers are identity bearing in single-cell analyses: "cluster 1"
 * and "cluster 2", a threshold of 0.25 versus 0.5, 13 donors versus 26 donors.
 * Two analyses that differ in their numeric identifiers are therefore distinct
 * even when their wording is otherwise identical.
 */
function numericIds(text) {
  return tokenize(text)
    .filter((t) => /^[0-9]+$/.test(t))
    .sort()
    .join(',');
}

function hasSameNumericIds(a, b) {
  return numericIds(a) === numericIds(b);
}

function entryText(entry) {
  return `${entry.hypothesis} ${entry.summary}`;
}

/**
 * Jaccard similarity over token sets. Returns 0..1.
 */
export function similarity(a, b) {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (ta.size === 0 && tb.size === 0) return 1;
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Validate a history entry. Returns { ok, errors }.
 */
export function validateHistoryEntry(entry) {
  const errors = [];
  if (!entry || typeof entry !== 'object') {
    return { ok: false, errors: ['entry must be an object'] };
  }
  if (!isNonEmptyString(entry.hypothesis)) errors.push('hypothesis must be a non-empty string');
  if (!isNonEmptyString(entry.summary)) errors.push('summary must be a non-empty string');
  if (entry.steps !== undefined && (!Number.isInteger(entry.steps) || entry.steps < 0)) {
    errors.push('steps must be a non-negative integer');
  }
  if (entry.status !== undefined && !STATUSES.includes(entry.status)) {
    errors.push('status must be one of planned|running|done|failed');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Append an entry to history, rejecting duplicates (similarity >= threshold)
 * and enforcing the maxHistory bound (oldest entries are trimmed first).
 * Returns { added, reason, history }.
 */
export function appendHistory(history, entry, opts = {}) {
  const threshold = typeof opts.similarityThreshold === 'number' ? opts.similarityThreshold : DEFAULT_SIMILARITY;
  const maxHistory = Number.isInteger(opts.maxHistory) && opts.maxHistory > 0 ? opts.maxHistory : DEFAULT_MAX_HISTORY;
  const base = Array.isArray(history) ? history.slice() : [];
  const v = validateHistoryEntry(entry);
  if (!v.ok) return { added: false, reason: `invalid: ${v.errors.join('; ')}`, history: base };
  for (const prev of base) {
    const sim = similarity(entryText(prev), entryText(entry));
    if (sim >= threshold && hasSameNumericIds(entryText(prev), entryText(entry))) {
      return { added: false, reason: `duplicate (similarity ${sim.toFixed(3)} >= ${threshold})`, history: base };
    }
  }
  const next = base.concat([{ ...entry }]);
  while (next.length > maxHistory) next.shift();
  return { added: true, reason: 'added', history: next };
}

/**
 * Render history into a prompt block, most recent last.
 */
export function renderHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return '';
  const lines = history.map((e, i) => {
    const status = e.status ? ` [${e.status}]` : '';
    const steps = Number.isInteger(e.steps) ? ` (${e.steps} steps)` : '';
    return `${i + 1}. ${normalizeWhitespace(e.hypothesis)}${steps}${status} :: ${normalizeWhitespace(e.summary)}`;
  });
  return lines.join('\n');
}

/**
 * Validate a notebook step record.
 */
export function validateStep(step) {
  const errors = [];
  if (!step || typeof step !== 'object') return { ok: false, errors: ['step must be an object'] };
  if (!isNonEmptyString(step.purpose)) errors.push('purpose must be a non-empty string');
  if (step.code !== undefined && typeof step.code !== 'string') errors.push('code must be a string');
  if (step.output !== undefined && typeof step.output !== 'string') errors.push('output must be a string');
  if (step.interpretation !== undefined && typeof step.interpretation !== 'string') {
    errors.push('interpretation must be a string');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Append a notebook step, keeping only the last maxSteps.
 */
export function appendStep(steps, step, opts = {}) {
  const maxSteps = Number.isInteger(opts.maxSteps) && opts.maxSteps > 0 ? opts.maxSteps : DEFAULT_MAX_STEPS_KEPT;
  const base = Array.isArray(steps) ? steps.slice() : [];
  const v = validateStep(step);
  if (!v.ok) return { added: false, reason: `invalid: ${v.errors.join('; ')}`, steps: base };
  const next = base.concat([{ ...step }]);
  while (next.length > maxSteps) next.shift();
  return { added: true, reason: 'added', steps: next };
}

/**
 * Render the last N steps as a compact trace block.
 */
export function renderRecentSteps(steps, n = DEFAULT_MAX_RECENT_STEPS) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  const count = Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_RECENT_STEPS;
  const recent = steps.slice(-count);
  return recent
    .map((s, i) => {
      const parts = [`Step ${steps.length - recent.length + i + 1}: ${normalizeWhitespace(s.purpose)}`];
      if (isNonEmptyString(s.code)) parts.push(`code: ${normalizeWhitespace(s.code).slice(0, 400)}`);
      if (isNonEmptyString(s.output)) parts.push(`output: ${normalizeWhitespace(s.output).slice(0, 400)}`);
      if (isNonEmptyString(s.interpretation)) {
        parts.push(`interpretation: ${normalizeWhitespace(s.interpretation).slice(0, 400)}`);
      }
      return parts.join(' | ');
    })
    .join('\n');
}

/**
 * Trim a text block to a character budget, cutting at a line boundary when possible.
 */
export function trimToBudget(text, maxChars = DEFAULT_MAX_CHARS) {
  if (!isNonEmptyString(text)) return '';
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_CHARS;
  const s = String(text);
  if (s.length <= limit) return s;
  const marker = '\n[...truncated]';
  const room = Math.max(0, limit - marker.length);
  const cut = s.slice(0, room);
  const lastNl = cut.lastIndexOf('\n');
  if (lastNl > room * 0.5) return `${cut.slice(0, lastNl)}${marker}`;
  return `${cut}${marker}`;
}

/**
 * Build the full dynamic context text from state.
 */
export function buildContextText(state, opts = {}) {
  const maxChars = Number.isInteger(opts.maxChars) ? opts.maxChars : DEFAULT_MAX_CHARS;
  const recentN = Number.isInteger(opts.recentSteps) ? opts.recentSteps : DEFAULT_MAX_RECENT_STEPS;
  const blocks = [];
  const briefText = renderBrief(state && state.brief);
  if (briefText) blocks.push(`## Structured brief\n${briefText}`);
  const historyText = renderHistory(state && state.history);
  if (historyText) blocks.push(`## Prior analyses (avoid repeating)\n${historyText}`);
  const stepsText = renderRecentSteps(state && state.steps, recentN);
  if (stepsText) blocks.push(`## Recent notebook steps\n${stepsText}`);
  return trimToBudget(blocks.join('\n\n'), maxChars);
}

/**
 * Create the in-memory state container.
 */
export function createState(initial = {}) {
  return {
    brief:
      initial.brief && typeof initial.brief === 'object'
        ? { ...initial.brief }
        : { background: '', analyses: '', dataset: '' },
    history: Array.isArray(initial.history) ? initial.history.slice() : [],
    steps: Array.isArray(initial.steps) ? initial.steps.slice() : [],
  };
}

function emptySections() {
  return { background: '', analyses: '', dataset: '' };
}

/**
 * Validate and normalize a section object without committing it.
 * @returns {{ ok: boolean, sections: object, missing: string[] }}
 */
export function normalizeBriefSections(sections) {
  if (!sections || typeof sections !== 'object') {
    return { ok: false, sections: emptySections(), missing: [...BRIEF_SECTIONS] };
  }
  const next = {
    background: isNonEmptyString(sections.background) ? normalizeWhitespace(sections.background) : '',
    analyses: isNonEmptyString(sections.analyses) ? normalizeWhitespace(sections.analyses) : '',
    dataset: isNonEmptyString(sections.dataset) ? normalizeWhitespace(sections.dataset) : '',
  };
  const missing = [];
  if (!next.background) missing.push(BRIEF_SECTIONS[0]);
  if (!next.analyses) missing.push(BRIEF_SECTIONS[1]);
  if (!next.dataset) missing.push(BRIEF_SECTIONS[2]);
  return { ok: missing.length === 0, sections: next, missing };
}

function isDuplicateRegistration(error) {
  const message = error && typeof error.message === 'string' ? error.message : String(error || '');
  return /already registered|has been registered/i.test(message);
}

/** Host scopes this module already mounted onto (reload-safe bookkeeping). */
const mountedByHost = new WeakMap();

/** @returns the already-mounted context-memory service, or null. */
export function findMountedService(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  const local = mountedByHost.get(ctx);
  if (local && typeof local.getState === 'function') return local;
  const candidates = [];
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') candidates.push(ctx.reflect.get(SERVICE_NAME, false));
  } catch {
    /* not resolvable in this scope */
  }
  try {
    candidates.push(ctx[SERVICE_NAME]);
  } catch {
    /* service not injected into this scope */
  }
  for (const candidate of candidates) {
    if (candidate && typeof candidate.getState === 'function') return candidate;
  }
  return null;
}

/** Fallback for a re-apply whose duplicate entries are not resolvable through reflection. */
let lastMountedService = null;

/**
 * Apply the plugin to a DSH context.
 *
 * Reload-safe: when the plugin is already mounted on this host scope, the
 * running service is returned and no prompt entry is registered twice.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new Error('ctx is required');
  if (
    !ctx.systemPrompt ||
    typeof ctx.systemPrompt.section !== 'function' ||
    typeof ctx.systemPrompt.context !== 'function'
  ) {
    throw new Error('ctx.systemPrompt with section() and context() is required');
  }

  const alreadyMounted = findMountedService(ctx);
  if (alreadyMounted) return alreadyMounted;

  const cfg = config && typeof config === 'object' ? config : {};
  const maxHistory = Number.isInteger(cfg.maxHistory) ? cfg.maxHistory : DEFAULT_MAX_HISTORY;
  const maxRecentSteps = Number.isInteger(cfg.maxRecentSteps) ? cfg.maxRecentSteps : DEFAULT_MAX_RECENT_STEPS;
  const maxChars = Number.isInteger(cfg.maxChars) ? cfg.maxChars : DEFAULT_MAX_CHARS;
  const similarityThreshold = typeof cfg.similarityThreshold === 'number' ? cfg.similarityThreshold : DEFAULT_SIMILARITY;

  const state = createState(cfg.initialState || {});

  const service = {
    name: SERVICE_NAME,
    getState() {
      return { brief: { ...state.brief }, history: state.history.slice(), steps: state.steps.slice() };
    },
    setBrief(rawText) {
      const parsed = parseBrief(rawText);
      if (!parsed.ok) return { ok: false, added: false, missing: parsed.missing };
      state.brief = { ...parsed.sections };
      return { ok: true, added: true, missing: [] };
    },
    setBriefSections(sections) {
      // Validate first: a rejected brief must never replace the last valid one.
      const normalized = normalizeBriefSections(sections);
      if (!normalized.ok) return { ok: false, added: false, missing: normalized.missing };
      state.brief = normalized.sections;
      return { ok: true, added: true, missing: [] };
    },
    addAnalysis(entry) {
      const res = appendHistory(state.history, entry, { similarityThreshold, maxHistory });
      if (res.added) state.history = res.history;
      return res;
    },
    addStep(step) {
      const res = appendStep(state.steps, step, { maxSteps: 200 });
      if (res.added) state.steps = res.steps;
      return res;
    },
    renderContext() {
      return buildContextText(state, { maxChars, recentSteps: maxRecentSteps });
    },
  };

  let provided = false;
  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide(SERVICE_NAME, service);
      provided = true;
    } catch (error) {
      if (!isDuplicateRegistration(error)) throw error;
      const existing = findMountedService(ctx) || lastMountedService;
      if (existing && typeof existing.getState === 'function') {
        mountedByHost.set(ctx, existing);
        return existing;
      }
    }
  }

  try {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      text: 'You are exploring a single-cell dataset. Use the structured brief and prior-analysis history in context to avoid repeating analyses already performed. Prefer new analyses distinct from both the paper and prior attempts.',
    });
  } catch (error) {
    if (!isDuplicateRegistration(error)) throw error;
  }

  try {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => buildContextText(state, { maxChars, recentSteps: maxRecentSteps }),
    });
  } catch (error) {
    if (!isDuplicateRegistration(error)) throw error;
    const existing = findMountedService(ctx) || (provided ? null : lastMountedService);
    if (existing && typeof existing.getState === 'function') {
      mountedByHost.set(ctx, existing);
      return existing;
    }
  }

  mountedByHost.set(ctx, service);
  lastMountedService = service;
  return service;
}

export default { name, inject, apply };