// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'clines-context-memory';
export const inject = ['systemPrompt'];

const DEFAULT_CHUNK_TOKENS = 768;
const DEFAULT_CONTEXT_WINDOW = 120;
const DEFAULT_MAX_CHUNKS = 512;
const DEFAULT_MAX_ENTITIES = 4096;
const DEFAULT_MAX_NOTE_CHARS = 2_000_000;
const SECTION_NAME = 'clines-context-memory:document-context';
const CONTEXT_NAME = 'clines-context-memory:chunk-plan';
// Service names under which the document context manager is published to the
// host, so later enrichment steps / the acceptance checks can drive the single
// instance that the Profile already applied instead of applying it again.
export const SERVICE_NAME = 'clinesContextMemory';
export const SERVICE_NAME_FALLBACK = 'clines-context-memory';

// ---------------------------------------------------------------------------
// Deterministic token estimation (no external tokenizer).
// Approximation: word-ish runs count 1 token, punctuation counts 1 token,
// long alphanumeric runs are split every 4 chars. Deterministic and stable.
// ---------------------------------------------------------------------------

export function estimateTokens(text) {
  if (typeof text !== 'string') {
    throw new TypeError('estimateTokens expects a string');
  }
  if (text.length === 0) return 0;
  let tokens = 0;
  const re = /[A-Za-z0-9]+|[^\sA-Za-z0-9]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const piece = m[0];
    if (/^[A-Za-z0-9]+$/.test(piece)) {
      tokens += Math.max(1, Math.ceil(piece.length / 4));
    } else {
      tokens += 1;
    }
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Sentence-ish segmentation. Splits on terminal punctuation and on newlines,
// keeping terminal punctuation attached to the preceding segment and treating
// the newline itself as whitespace between segments. Segments carry their
// source offsets so chunk slices stay byte-exact against the original note.
// ---------------------------------------------------------------------------

function sentenceSpans(text) {
  const spans = [];
  const push = (from, to) => {
    let start = from;
    let end = to;
    while (start < end && /\s/.test(text[start])) start += 1;
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    if (end > start) spans.push({ text: text.slice(start, end), start, end });
  };
  let cursor = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n') {
      // A line break always ends a segment; the newline is a separator, so it
      // is trimmed away by push() instead of leaking into the segment text.
      push(cursor, i);
      cursor = i + 1;
      continue;
    }
    const isTerminal = ch === '.' || ch === '!' || ch === '?' || ch === ';';
    if (!isTerminal) continue;
    const next = text[i + 1];
    if (next === undefined || /\s/.test(next)) {
      push(cursor, i + 1);
      cursor = i + 1;
    }
  }
  push(cursor, text.length);
  return spans;
}

export function splitSentences(text) {
  if (typeof text !== 'string') {
    throw new TypeError('splitSentences expects a string');
  }
  if (text.trim().length === 0) return [];
  return sentenceSpans(text).map((span) => span.text);
}

// ---------------------------------------------------------------------------
// Semantic-ish chunking: pack whole sentences into chunks up to a token budget.
// Oversized single sentences are hard-split on whitespace boundaries.
// ---------------------------------------------------------------------------

export function chunkNote(text, options = {}) {
  if (typeof text !== 'string') {
    throw new TypeError('chunkNote expects a string');
  }
  const chunkTokens = options.chunkTokens ?? DEFAULT_CHUNK_TOKENS;
  if (!Number.isInteger(chunkTokens) || chunkTokens <= 0) {
    throw new RangeError('chunkTokens must be a positive integer');
  }
  const maxChunks = options.maxChunks ?? DEFAULT_MAX_CHUNKS;
  if (!Number.isInteger(maxChunks) || maxChunks <= 0) {
    throw new RangeError('maxChunks must be a positive integer');
  }
  const maxChars = options.maxNoteChars ?? DEFAULT_MAX_NOTE_CHARS;
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new RangeError('maxNoteChars must be a positive integer');
  }
  if (text.length > maxChars) {
    throw new RangeError(`note exceeds maxNoteChars (${text.length} > ${maxChars})`);
  }

  const sentences = sentenceSpans(text);
  if (sentences.length === 0) return [];

  // Chunks are accumulated as source spans so `text.slice(start, end)` is the
  // chunk text verbatim (inner whitespace/newlines preserved, no re-joining).
  const chunks = [];
  const emit = (start, end) => {
    const body = text.slice(start, end);
    chunks.push({ text: body, tokens: estimateTokens(body), start, end });
  };

  let spanStart = null;
  let spanEnd = null;
  let currentTokens = 0;

  const flush = () => {
    if (spanStart === null) return;
    emit(spanStart, spanEnd);
    spanStart = null;
    spanEnd = null;
    currentTokens = 0;
  };

  for (const sentence of sentences) {
    const sTokens = estimateTokens(sentence.text);
    if (sTokens > chunkTokens) {
      flush();
      // Hard-split an oversized single sentence on whitespace boundaries.
      const words = [];
      const wordRe = /\S+/g;
      let match;
      while ((match = wordRe.exec(sentence.text)) !== null) {
        const start = sentence.start + match.index;
        words.push({ text: match[0], start, end: start + match[0].length });
      }
      let pieceStart = null;
      let pieceEnd = null;
      let pieceTokens = 0;
      const flushPiece = () => {
        if (pieceStart === null) return;
        emit(pieceStart, pieceEnd);
        pieceStart = null;
        pieceEnd = null;
        pieceTokens = 0;
      };
      for (const word of words) {
        const wTokens = estimateTokens(word.text);
        if (pieceTokens + wTokens > chunkTokens && pieceStart !== null) flushPiece();
        if (pieceStart === null) pieceStart = word.start;
        pieceEnd = word.end;
        pieceTokens += wTokens;
      }
      flushPiece();
      continue;
    }
    if (currentTokens + sTokens > chunkTokens && spanStart !== null) {
      flush();
    }
    if (spanStart === null) spanStart = sentence.start;
    spanEnd = sentence.end;
    currentTokens += sTokens;
  }
  flush();

  if (chunks.length > maxChunks) {
    throw new RangeError(`chunk count ${chunks.length} exceeds maxChunks ${maxChunks}`);
  }

  return chunks.map((chunk, index) => ({
    index,
    text: chunk.text,
    tokens: chunk.tokens,
    start: chunk.start,
    end: chunk.end,
  }));
}

// ---------------------------------------------------------------------------
// Core metadata replication: every chunk carries a copy of the anchors.
// ---------------------------------------------------------------------------

export function attachCoreMetadata(chunks, metadata = {}) {
  if (!Array.isArray(chunks)) {
    throw new TypeError('attachCoreMetadata expects an array of chunks');
  }
  if (metadata === null || typeof metadata !== 'object') {
    throw new TypeError('metadata must be an object');
  }
  const anchors = {};
  for (const key of Object.keys(metadata)) {
    const value = metadata[key];
    if (value === undefined) continue;
    if (value !== null && typeof value === 'object') {
      throw new TypeError(`metadata.${key} must be a primitive value`);
    }
    anchors[key] = value;
  }
  return chunks.map((chunk) => ({
    ...chunk,
    metadata: { ...anchors },
  }));
}

// ---------------------------------------------------------------------------
// Entity tagging with <KEY> markers plus surrounding context windows.
// ---------------------------------------------------------------------------

export function tagEntities(chunkText, entities, options = {}) {
  if (typeof chunkText !== 'string') {
    throw new TypeError('tagEntities expects chunk text as a string');
  }
  if (!Array.isArray(entities)) {
    throw new TypeError('entities must be an array');
  }
  const window = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  if (!Number.isInteger(window) || window < 0) {
    throw new RangeError('contextWindow must be a non-negative integer');
  }

  const normalized = entities.map((entity, i) => {
    if (entity === null || typeof entity !== 'object') {
      throw new TypeError(`entity at index ${i} must be an object`);
    }
    const { start, end, label } = entity;
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      throw new TypeError(`entity at index ${i} needs integer start/end`);
    }
    if (start < 0 || end <= start || end > chunkText.length) {
      throw new RangeError(`entity at index ${i} has out-of-range span [${start}, ${end})`);
    }
    if (typeof label !== 'string' || label.length === 0) {
      throw new TypeError(`entity at index ${i} needs a non-empty label`);
    }
    return { start, end, label };
  });

  normalized.sort((a, b) => (a.start - b.start) || (a.end - b.end));

  // Reject overlapping spans: ambiguous tagging would corrupt offsets.
  for (let i = 1; i < normalized.length; i += 1) {
    if (normalized[i].start < normalized[i - 1].end) {
      throw new RangeError(`overlapping entity spans at [${normalized[i - 1].start}, ${normalized[i - 1].end}) and [${normalized[i].start}, ${normalized[i].end})`);
    }
  }

  let tagged = '';
  let cursor = 0;
  const records = [];
  normalized.forEach((entity, i) => {
    const key = i + 1;
    tagged += chunkText.slice(cursor, entity.start);
    tagged += `<${key}>${chunkText.slice(entity.start, entity.end)}</${key}>`;
    cursor = entity.end;
    const ctxStart = Math.max(0, entity.start - window);
    const ctxEnd = Math.min(chunkText.length, entity.end + window);
    records.push({
      key,
      label: entity.label,
      start: entity.start,
      end: entity.end,
      context: chunkText.slice(ctxStart, ctxEnd),
    });
  });
  tagged += chunkText.slice(cursor);

  return { tagged, entities: records };
}

// ---------------------------------------------------------------------------
// Cross-chunk aggregation: dedupe by normalized key, keep longitudinal order.
// ---------------------------------------------------------------------------

export function normalizeEntityKey(label) {
  if (typeof label !== 'string') {
    throw new TypeError('normalizeEntityKey expects a string');
  }
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function compareDates(a, b) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function isValidIsoDate(value) {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function aggregateEntities(records, options = {}) {
  if (!Array.isArray(records)) {
    throw new TypeError('aggregateEntities expects an array');
  }
  const maxEntities = options.maxEntities ?? DEFAULT_MAX_ENTITIES;
  if (!Number.isInteger(maxEntities) || maxEntities <= 0) {
    throw new RangeError('maxEntities must be a positive integer');
  }

  const byKey = new Map();
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record === null || typeof record !== 'object') {
      throw new TypeError(`record at index ${i} must be an object`);
    }
    const { label, chunkIndex } = record;
    if (typeof label !== 'string' || label.length === 0) {
      throw new TypeError(`record at index ${i} needs a non-empty label`);
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      throw new TypeError(`record at index ${i} needs a non-negative integer chunkIndex`);
    }
    const date = record.date ?? null;
    if (date !== null && !isValidIsoDate(date)) {
      throw new RangeError(`record at index ${i} has invalid ISO date: ${String(date)}`);
    }

    const key = normalizeEntityKey(label);
    if (key.length === 0) {
      throw new RangeError(`record at index ${i} label normalizes to empty string`);
    }

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        label,
        mentions: 1,
        chunkIndices: [chunkIndex],
        firstChunk: chunkIndex,
        lastChunk: chunkIndex,
        firstDate: date,
        lastDate: date,
      });
      continue;
    }
    existing.mentions += 1;
    if (!existing.chunkIndices.includes(chunkIndex)) {
      existing.chunkIndices.push(chunkIndex);
    }
    if (chunkIndex < existing.firstChunk) existing.firstChunk = chunkIndex;
    if (chunkIndex > existing.lastChunk) existing.lastChunk = chunkIndex;
    if (compareDates(date, existing.firstDate) < 0) existing.firstDate = date;
    if (compareDates(date, existing.lastDate) > 0) existing.lastDate = date;
  }

  if (byKey.size > maxEntities) {
    throw new RangeError(`aggregated entity count ${byKey.size} exceeds maxEntities ${maxEntities}`);
  }

  return Array.from(byKey.values())
    .map((entry) => ({
      ...entry,
      chunkIndices: entry.chunkIndices.slice().sort((a, b) => a - b),
    }))
    .sort((a, b) => (a.firstChunk - b.firstChunk) || a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// Prompt rendering helpers.
// ---------------------------------------------------------------------------

export function renderChunkPlan(chunks) {
  if (!Array.isArray(chunks)) {
    throw new TypeError('renderChunkPlan expects an array');
  }
  if (chunks.length === 0) return 'No document chunks are currently planned.';
  const lines = chunks.map((chunk) => {
    const meta = chunk.metadata && Object.keys(chunk.metadata).length > 0
      ? ` anchors=${JSON.stringify(chunk.metadata)}`
      : '';
    return `- chunk ${chunk.index}: tokens=${chunk.tokens} span=[${chunk.start},${chunk.end})${meta}`;
  });
  return ['Document chunk plan (semantic chunks, core metadata replicated per chunk):', ...lines].join('\n');
}

export function renderEntitySummary(aggregated) {
  if (!Array.isArray(aggregated)) {
    throw new TypeError('renderEntitySummary expects an array');
  }
  if (aggregated.length === 0) return 'No aggregated entities are currently tracked.';
  const lines = aggregated.map((entry) => {
    const dates = entry.firstDate || entry.lastDate
      ? ` dates=${entry.firstDate ?? '?'}..${entry.lastDate ?? '?'}`
      : '';
    return `- ${entry.label} (mentions=${entry.mentions}, chunks=${entry.chunkIndices.join(',')}${dates})`;
  });
  return ['Aggregated entities across chunks (deduplicated, longitudinal order preserved):', ...lines].join('\n');
}

// ---------------------------------------------------------------------------
// Plugin state + apply.
// ---------------------------------------------------------------------------

export function createContextMemoryState(config = {}) {
  const chunkTokens = config.chunkTokens ?? DEFAULT_CHUNK_TOKENS;
  const contextWindow = config.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const maxChunks = config.maxChunks ?? DEFAULT_MAX_CHUNKS;
  const maxEntities = config.maxEntities ?? DEFAULT_MAX_ENTITIES;
  const maxNoteChars = config.maxNoteChars ?? DEFAULT_MAX_NOTE_CHARS;
  const sectionOrder = config.sectionOrder ?? 40;
  const contextOrder = config.contextOrder ?? 40;

  if (!Number.isInteger(chunkTokens) || chunkTokens <= 0) {
    throw new RangeError('config.chunkTokens must be a positive integer');
  }
  if (!Number.isInteger(contextWindow) || contextWindow < 0) {
    throw new RangeError('config.contextWindow must be a non-negative integer');
  }
  if (!Number.isInteger(maxChunks) || maxChunks <= 0) {
    throw new RangeError('config.maxChunks must be a positive integer');
  }
  if (!Number.isInteger(maxEntities) || maxEntities <= 0) {
    throw new RangeError('config.maxEntities must be a positive integer');
  }
  if (!Number.isInteger(maxNoteChars) || maxNoteChars <= 0) {
    throw new RangeError('config.maxNoteChars must be a positive integer');
  }
  if (typeof sectionOrder !== 'number' || !Number.isFinite(sectionOrder)) {
    throw new RangeError('config.sectionOrder must be a finite number');
  }
  if (typeof contextOrder !== 'number' || !Number.isFinite(contextOrder)) {
    throw new RangeError('config.contextOrder must be a finite number');
  }

  const state = {
    config: { chunkTokens, contextWindow, maxChunks, maxEntities, maxNoteChars, sectionOrder, contextOrder },
    chunks: [],
    metadata: {},
    aggregated: [],
    taggedChunks: [],
  };

  function reset() {
    state.chunks = [];
    state.metadata = {};
    state.aggregated = [];
    state.taggedChunks = [];
  }

  function ingestNote(noteText, metadata = {}) {
    if (typeof noteText !== 'string') {
      throw new TypeError('ingestNote expects note text as a string');
    }
    const chunks = chunkNote(noteText, {
      chunkTokens,
      maxChunks,
      maxNoteChars,
    });
    const withMeta = attachCoreMetadata(chunks, metadata);
    state.chunks = withMeta;
    state.metadata = { ...withMeta.length > 0 ? withMeta[0].metadata : {} };
    state.aggregated = [];
    state.taggedChunks = [];
    return withMeta;
  }

  function tagChunk(chunkIndex, entities) {
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= state.chunks.length) {
      throw new RangeError(`chunkIndex ${String(chunkIndex)} is out of range`);
    }
    const chunk = state.chunks[chunkIndex];
    const result = tagEntities(chunk.text, entities, { contextWindow });
    state.taggedChunks[chunkIndex] = result;
    return result;
  }

  function aggregate(records) {
    const aggregated = aggregateEntities(records, { maxEntities });
    state.aggregated = aggregated;
    return aggregated;
  }

  function snapshot() {
    return {
      config: { ...state.config },
      metadata: { ...state.metadata },
      chunks: state.chunks.map((c) => ({ ...c, metadata: { ...c.metadata } })),
      aggregated: state.aggregated.map((e) => ({ ...e, chunkIndices: e.chunkIndices.slice() })),
      taggedChunks: state.taggedChunks.map((t) => (t ? { tagged: t.tagged, entities: t.entities.map((e) => ({ ...e })) } : null)),
    };
  }

  return { state, reset, ingestNote, tagChunk, aggregate, snapshot };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply expects a DSH plugin context');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('apply requires ctx.systemPrompt.section (inject systemPrompt)');
  }

  const memory = createContextMemoryState(config);

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: memory.state.config.sectionOrder,
    text: () => {
      const snap = memory.snapshot();
      const parts = [
        'CLINES-style document context management is active.',
        `Chunk budget: ${snap.config.chunkTokens} tokens per chunk; context window: ${snap.config.contextWindow} chars.`,
        renderChunkPlan(snap.chunks),
        renderEntitySummary(snap.aggregated),
      ];
      return parts.join('\n');
    },
  });

  if (typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: memory.state.config.contextOrder,
      text: () => {
        const snap = memory.snapshot();
        if (snap.chunks.length === 0) {
          return 'No clinical note has been ingested into the CLINES context manager yet.';
        }
        const anchors = Object.keys(snap.metadata).length > 0
          ? JSON.stringify(snap.metadata)
          : '{}';
        return `CLINES context anchors: ${anchors}; chunks=${snap.chunks.length}; aggregatedEntities=${snap.aggregated.length}.`;
      },
    });
  }

  // Publish the manager as a host-resolvable service. Later pipeline steps and
  // acceptance checks reach this same instance through `ctx.reflect.get(name)`;
  // they must never apply the plugin a second time (duplicate section names).
  const publish = typeof ctx.provide === 'function'
    ? ctx.provide.bind(ctx)
    : ctx.reflect && typeof ctx.reflect.provide === 'function'
      ? ctx.reflect.provide.bind(ctx.reflect)
      : null;
  if (publish) {
    publish(SERVICE_NAME, memory);
    try {
      publish(SERVICE_NAME_FALLBACK, memory);
    } catch {
      // The fallback alias is a compatibility convenience only; the preferred
      // name above is the binding contract.
    }
  }

  return memory;
}
