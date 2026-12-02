// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'care-ad-timeline-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'careAdTimelineMemory';
const SECTION_NAME = `${PREFIX}:profile`;
const CONTEXT_NAME = `${PREFIX}:window`;
const DEFAULT_ORDER = 40;
const MIN_TOKENS = 3;
const MAX_TOKENS = 125;
const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_CHARS = 6000;

// ---------- pure logic ----------

export function tokenize(sentence) {
  if (typeof sentence !== 'string') return [];
  const trimmed = sentence.trim();
  if (trimmed.length === 0) return [];
  return trimmed.split(/\s+/u);
}

export function isNumericOnly(sentence) {
  if (typeof sentence !== 'string') return false;
  const stripped = sentence.replace(/[\s.,;:!?'"()\[\]{}\-+/%$#@&*=<>|\\~`^]/gu, '');
  if (stripped.length === 0) return false;
  return /^[0-9]+$/u.test(stripped);
}

export function splitSentences(text) {
  if (typeof text !== 'string') return [];
  const normalized = text.replace(/\r\n?/gu, '\n');
  const out = [];
  for (const line of normalized.split('\n')) {
    const parts = line.split(/(?<=[.!?])\s+/u);
    for (const part of parts) {
      const s = part.trim();
      if (s.length > 0) out.push(s);
    }
  }
  return out;
}

export function filterSentence(sentence, options = {}) {
  const minTokens = Number.isInteger(options.minTokens) ? options.minTokens : MIN_TOKENS;
  const maxTokens = Number.isInteger(options.maxTokens) ? options.maxTokens : MAX_TOKENS;
  if (typeof sentence !== 'string') return { keep: false, reason: 'not-a-string' };
  const trimmed = sentence.trim();
  if (trimmed.length === 0) return { keep: false, reason: 'empty' };
  const tokens = tokenize(trimmed);
  if (tokens.length < minTokens) return { keep: false, reason: 'too-few-tokens' };
  if (tokens.length > maxTokens) return { keep: false, reason: 'too-many-tokens' };
  if (isNumericOnly(trimmed)) return { keep: false, reason: 'numeric-only' };
  return { keep: true, reason: 'ok', tokens: tokens.length };
}

export function normalizeTimestamp(value) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export function normalizeAge(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function compareEntries(a, b) {
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  if (a.age !== b.age) {
    if (a.age === null) return 1;
    if (b.age === null) return -1;
    return a.age - b.age;
  }
  return a.seq - b.seq;
}

/**
 * Build a chronological, age-aware profile from raw notes.
 * classify(sentence) -> string | null | undefined  (category label)
 */
export function buildProfile(notes, classify, options = {}) {
  if (!Array.isArray(notes)) {
    throw new TypeError('notes must be an array');
  }
  if (typeof classify !== 'function') {
    throw new TypeError('classify must be a function');
  }
  const minTokens = Number.isInteger(options.minTokens) ? options.minTokens : MIN_TOKENS;
  const maxTokens = Number.isInteger(options.maxTokens) ? options.maxTokens : MAX_TOKENS;
  const entries = [];
  const dropped = { tooFewTokens: 0, tooManyTokens: 0, numericOnly: 0, empty: 0, unclassified: 0, badTimestamp: 0 };
  let seq = 0;
  for (const note of notes) {
    if (!note || typeof note !== 'object') continue;
    const timestamp = normalizeTimestamp(note.timestamp ?? note.date ?? note.time);
    if (timestamp === null) {
      dropped.badTimestamp += 1;
      continue;
    }
    const age = normalizeAge(note.age);
    const text = typeof note.text === 'string' ? note.text : '';
    const sentences = splitSentences(text);
    for (const sentence of sentences) {
      const verdict = filterSentence(sentence, { minTokens, maxTokens });
      if (!verdict.keep) {
        if (verdict.reason === 'too-few-tokens') dropped.tooFewTokens += 1;
        else if (verdict.reason === 'too-many-tokens') dropped.tooManyTokens += 1;
        else if (verdict.reason === 'numeric-only') dropped.numericOnly += 1;
        else dropped.empty += 1;
        continue;
      }
      let label;
      try {
        label = classify(sentence);
      } catch {
        label = null;
      }
      if (typeof label !== 'string' || label.trim().length === 0) {
        dropped.unclassified += 1;
        continue;
      }
      entries.push({
        seq: seq++,
        timestamp,
        age,
        category: label.trim(),
        text: sentence,
      });
    }
  }
  entries.sort(compareEntries);
  return { entries, dropped };
}

/**
 * Select entries within an observation window: timestamp <= cutoff.
 */
export function selectWindow(entries, cutoff) {
  if (!Array.isArray(entries)) return [];
  const limit = normalizeTimestamp(cutoff);
  if (limit === null) return entries.slice();
  return entries.filter((e) => e.timestamp <= limit);
}

/**
 * Group entries by category, preserving chronological order inside each group.
 */
export function groupByCategory(entries) {
  const groups = new Map();
  if (!Array.isArray(entries)) return groups;
  for (const entry of entries) {
    if (!groups.has(entry.category)) groups.set(entry.category, []);
    groups.get(entry.category).push(entry);
  }
  return groups;
}

function formatAge(age) {
  if (age === null || age === undefined) return 'age unknown';
  return `age ${Number.isInteger(age) ? age : age.toFixed(1)}`;
}

function formatDate(timestamp) {
  const d = new Date(timestamp);
  if (!Number.isFinite(d.getTime())) return 'unknown-date';
  return d.toISOString().slice(0, 10);
}

/**
 * Render a bounded textual profile. Deterministic given inputs.
 */
export function renderProfile(entries, options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) ? options.maxEntries : DEFAULT_MAX_ENTRIES;
  const maxChars = Number.isInteger(options.maxChars) ? options.maxChars : DEFAULT_MAX_CHARS;
  const header = typeof options.header === 'string' ? options.header : 'Longitudinal symptom profile (chronological, age-aligned):';
  if (!Array.isArray(entries) || entries.length === 0) {
    return `${header}\n(no qualifying entries in observation window)`;
  }
  const limited = entries.length > maxEntries ? entries.slice(entries.length - maxEntries) : entries;
  const groups = groupByCategory(limited);
  const lines = [header];
  if (limited.length < entries.length) {
    lines.push(`(showing most recent ${limited.length} of ${entries.length} entries)`);
  }
  for (const [category, items] of groups) {
    lines.push(`- ${category}:`);
    for (const item of items) {
      lines.push(`  * [${formatDate(item.timestamp)}, ${formatAge(item.age)}] ${item.text}`);
    }
  }
  let text = lines.join('\n');
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 20))}\n...(truncated)`;
  }
  return text;
}

// ---------- plugin ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  const order = Number.isInteger(config.order) ? config.order : DEFAULT_ORDER;
  const maxEntries = Number.isInteger(config.maxEntries) ? config.maxEntries : DEFAULT_MAX_ENTRIES;
  const maxChars = Number.isInteger(config.maxChars) ? config.maxChars : DEFAULT_MAX_CHARS;
  const minTokens = Number.isInteger(config.minTokens) ? config.minTokens : MIN_TOKENS;
  const maxTokens = Number.isInteger(config.maxTokens) ? config.maxTokens : MAX_TOKENS;
  const header = typeof config.header === 'string' ? config.header : undefined;

  const state = {
    entries: [],
    dropped: { tooFewTokens: 0, tooManyTokens: 0, numericOnly: 0, empty: 0, unclassified: 0, badTimestamp: 0 },
    cutoff: null,
    subjectId: null,
  };

  const service = {
    setSubject(subjectId) {
      state.subjectId = typeof subjectId === 'string' ? subjectId : null;
      return state.subjectId;
    },
    ingest(notes, classify) {
      const built = buildProfile(notes, classify, { minTokens, maxTokens });
      state.entries = built.entries;
      state.dropped = built.dropped;
      return { count: built.entries.length, dropped: { ...built.dropped } };
    },
    append(entries) {
      if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
      const merged = state.entries.concat(entries.map((e, i) => ({
        seq: state.entries.length + i,
        timestamp: normalizeTimestamp(e.timestamp),
        age: normalizeAge(e.age),
        category: String(e.category ?? 'unspecified'),
        text: String(e.text ?? ''),
      })).filter((e) => e.timestamp !== null));
      merged.sort(compareEntries);
      state.entries = merged;
      return state.entries.length;
    },
    setCutoff(cutoff) {
      state.cutoff = cutoff === null || cutoff === undefined ? null : normalizeTimestamp(cutoff);
      return state.cutoff;
    },
    snapshot() {
      const windowed = selectWindow(state.entries, state.cutoff);
      return {
        subjectId: state.subjectId,
        cutoff: state.cutoff,
        totalEntries: state.entries.length,
        windowEntries: windowed.length,
        dropped: { ...state.dropped },
        entries: windowed.map((e) => ({ ...e })),
      };
    },
    render() {
      const windowed = selectWindow(state.entries, state.cutoff);
      const opts = { maxEntries, maxChars };
      if (header !== undefined) opts.header = header;
      return renderProfile(windowed, opts);
    },
    reset() {
      state.entries = [];
      state.dropped = { tooFewTokens: 0, tooManyTokens: 0, numericOnly: 0, empty: 0, unclassified: 0, badTimestamp: 0 };
      state.cutoff = null;
      state.subjectId = null;
    },
  };

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order,
    text: () => service.render(),
  });

  if (typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order,
      text: () => {
        const snap = service.snapshot();
        return `careAdTimelineMemory window: subject=${snap.subjectId ?? 'unset'} cutoff=${snap.cutoff === null ? 'none' : new Date(snap.cutoff).toISOString()} entries=${snap.windowEntries}/${snap.totalEntries}`;
      },
    });
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  return service;
}

export default { name, inject, apply };
