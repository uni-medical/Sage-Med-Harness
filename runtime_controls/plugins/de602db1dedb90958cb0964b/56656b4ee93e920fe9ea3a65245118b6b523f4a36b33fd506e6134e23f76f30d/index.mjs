// LOCKED: false
// LOCKED: false
/**
 * CLINES: four-stage clinical-note structuring plus a real DSH AgentFactory.
 *
 * The pure pipeline is deterministic and dependency-free. The orchestration
 * half deliberately uses only the injected DSH services: installed plugins are
 * loaded below a profile-local @local package and cannot resolve @deepseek-ai/*
 * from their own import graph.
 */
import { randomUUID } from 'node:crypto';

export const name = 'clines-pipeline-orchestrator';
export const inject = ['agents', 'sessions', 'tools', 'llm', 'loader'];

export const PIPELINE_TOOL = 'clines_pipeline';
export const AUDIT_TYPE = 'plugin:clines-pipeline-orchestrator/audit';
export const DEFAULT_CHUNK_TOKENS = 768;
export const DEFAULT_CONTEXT_WINDOW = 120;

const ASSERTION_VALUES = Object.freeze([
  'present',
  'absent',
  'possible',
  'historical',
  'hypothetical',
  'conditional',
]);

const DEFAULT_LEXICON = Object.freeze([
  Object.freeze({ term: 'chest pain', canonical: 'Chest pain', type: 'finding' }),
  Object.freeze({ term: 'pneumonia', canonical: 'Pneumonia', type: 'finding' }),
  Object.freeze({ term: 'docetaxel', canonical: 'Docetaxel', type: 'medication' }),
  Object.freeze({ term: 'glucose', canonical: 'Glucose', type: 'lab' }),
  Object.freeze({ term: 'core needle biopsy', canonical: 'Core needle biopsy', type: 'procedure' }),
]);

/* ------------------------------------------------------------------ */
/* Pure stage 1: token approximation and semantic chunking            */
/* ------------------------------------------------------------------ */

export function estimateTokens(text) {
  if (typeof text !== 'string') throw new TypeError('estimateTokens expects a string');
  if (text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if ((code >= 0x2e80 && code <= 0x9fff)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xf900 && code <= 0xfaff)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return cjk + Math.ceil(other / 4);
}

export function splitSentences(text) {
  if (typeof text !== 'string') throw new TypeError('splitSentences expects a string');
  if (text.trim() === '') return [];
  const out = [];
  let start = 0;
  const boundary = /[.!?;\n]+\s*/g;
  let match;
  while ((match = boundary.exec(text)) !== null) {
    const end = match.index + match[0].length;
    const piece = text.slice(start, end);
    if (piece.trim() !== '') out.push({ text: piece, start, end });
    start = end;
  }
  if (start < text.length) {
    const piece = text.slice(start);
    if (piece.trim() !== '') out.push({ text: piece, start, end: text.length });
  }
  return out;
}

export function chunkNote(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('chunkNote expects a string');
  const maxTokens = options.maxTokens ?? DEFAULT_CHUNK_TOKENS;
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw new RangeError('maxTokens must be a positive integer');
  }
  const anchors = options.anchors ?? {};
  if (anchors !== null && typeof anchors !== 'object') {
    throw new TypeError('anchors must be an object');
  }
  const sentences = splitSentences(text);
  if (sentences.length === 0) return [];

  const chunks = [];
  let current = [];
  let currentTokens = 0;

  const flush = () => {
    if (current.length === 0) return;
    const start = current[0].start;
    const end = current[current.length - 1].end;
    chunks.push({
      index: chunks.length,
      start,
      end,
      text: text.slice(start, end),
      tokens: currentTokens,
      anchors: { ...anchors },
    });
    current = [];
    currentTokens = 0;
  };

  for (const sentence of sentences) {
    const tokens = estimateTokens(sentence.text);
    if (tokens > maxTokens) {
      flush();
      let offset = sentence.start;
      while (offset < sentence.end) {
        let take = Math.min(maxTokens * 4, sentence.end - offset);
        if (take <= 0) break;
        let slice = text.slice(offset, offset + take);
        while (estimateTokens(slice) > maxTokens && take > 1) {
          take = Math.floor(take / 2);
          slice = text.slice(offset, offset + take);
        }
        chunks.push({
          index: chunks.length,
          start: offset,
          end: offset + take,
          text: slice,
          tokens: estimateTokens(slice),
          anchors: { ...anchors },
        });
        offset += take;
      }
      continue;
    }
    if (currentTokens + tokens > maxTokens && current.length > 0) flush();
    current.push(sentence);
    currentTokens += tokens;
  }
  flush();
  return chunks;
}

/* ------------------------------------------------------------------ */
/* Pure stage 2: lexicon extraction with absolute offsets             */
/* ------------------------------------------------------------------ */

export function extractEntities(chunk, options = {}) {
  if (!chunk || typeof chunk.text !== 'string') {
    throw new TypeError('extractEntities expects a chunk with text');
  }
  const lexicon = options.lexicon ?? [];
  if (!Array.isArray(lexicon)) throw new TypeError('lexicon must be an array');
  const contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  if (!Number.isInteger(contextWindow) || contextWindow < 0) {
    throw new RangeError('contextWindow must be a non-negative integer');
  }
  const text = chunk.text;
  const lower = text.toLowerCase();
  const found = [];
  for (const entry of lexicon) {
    if (!entry || typeof entry.term !== 'string' || entry.term === '') continue;
    const needle = entry.term.toLowerCase();
    let from = 0;
    while (from <= lower.length) {
      const at = lower.indexOf(needle, from);
      if (at === -1) break;
      const before = at === 0 ? '' : lower[at - 1];
      const after = at + needle.length >= lower.length ? '' : lower[at + needle.length];
      const boundaryOk = !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after);
      if (boundaryOk) {
        const contextStart = Math.max(0, at - contextWindow);
        const contextEnd = Math.min(text.length, at + needle.length + contextWindow);
        found.push({
          term: text.slice(at, at + needle.length),
          canonical: typeof entry.canonical === 'string' && entry.canonical !== ''
            ? entry.canonical
            : entry.term,
          type: typeof entry.type === 'string' && entry.type !== '' ? entry.type : 'unknown',
          chunkIndex: chunk.index ?? 0,
          offset: at,
          absoluteOffset: (chunk.start ?? 0) + at,
          context: text.slice(contextStart, contextEnd),
        });
      }
      from = at + needle.length;
    }
  }
  found.sort((a, b) => a.offset - b.offset || a.term.length - b.term.length);
  return found;
}

/* ------------------------------------------------------------------ */
/* Pure stage 3b: date resolution                                     */
/* ------------------------------------------------------------------ */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function addDays(iso, amount) {
  const [year, month, day] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

const RELATIVE_PATTERNS = Object.freeze([
  Object.freeze({ re: /(\d+)\s*days?\s*(?:post|after|following)\s*admission/i, anchor: 'admission', sign: 1 }),
  Object.freeze({ re: /(\d+)\s*days?\s*(?:pre|before|prior\s+to)\s*admission/i, anchor: 'admission', sign: -1 }),
  Object.freeze({ re: /(\d+)\s*days?\s*(?:post|after|following)\s*discharge/i, anchor: 'discharge', sign: 1 }),
  Object.freeze({ re: /(\d+)\s*days?\s*(?:pre|before|prior\s+to)\s*discharge/i, anchor: 'discharge', sign: -1 }),
  Object.freeze({ re: /(\d+)\s*weeks?\s*(?:post|after|following)\s*admission/i, anchor: 'admission', sign: 1, unit: 'week' }),
  Object.freeze({ re: /(\d+)\s*weeks?\s*(?:pre|before|prior\s+to)\s*(?:presentation|admission)/i, anchor: 'admission', sign: -1, unit: 'week' }),
  Object.freeze({ re: /(\d+)\s*weeks?\s*(?:post|after|following)\s*discharge/i, anchor: 'discharge', sign: 1, unit: 'week' }),
]);

export function resolveDate(expression, anchors = {}) {
  if (typeof expression !== 'string') throw new TypeError('resolveDate expects a string');
  if (anchors === null || typeof anchors !== 'object') {
    throw new TypeError('anchors must be an object');
  }
  const trimmed = expression.trim();
  if (trimmed === '') return { date: null, inferred: false, reason: 'empty' };
  if (ISO_DATE.test(trimmed)) {
    if (!isValidIsoDate(trimmed)) return { date: null, inferred: false, reason: 'invalid-iso' };
    return { date: trimmed, inferred: false, reason: 'explicit' };
  }
  for (const pattern of RELATIVE_PATTERNS) {
    const match = pattern.re.exec(trimmed);
    if (!match) continue;
    const anchorValue = anchors[pattern.anchor];
    if (typeof anchorValue !== 'string' || !isValidIsoDate(anchorValue)) {
      return { date: null, inferred: true, reason: 'missing-anchor' };
    }
    const amount = Number(match[1]);
    if (!Number.isFinite(amount)) return { date: null, inferred: true, reason: 'bad-amount' };
    const days = pattern.unit === 'week' ? amount * 7 : amount;
    return { date: addDays(anchorValue, pattern.sign * days), inferred: true, reason: 'relative' };
  }
  return { date: null, inferred: false, reason: 'unparsed' };
}

const ISO_DATE_IN_TEXT = /\b\d{4}-\d{2}-\d{2}\b/g;
const RELATIVE_DATE_IN_TEXT = /\b\d+\s*(?:days?|weeks?|months?)\s*(?:post|after|following|pre|before|prior\s+to)\s*(?:admission|discharge)\b/gi;

/**
 * Narrow an entity's 120-character context to the sentence that actually
 * contains its surface term. Assertions and values must come from the local
 * statement, not from a neighbouring sentence that happens to fit the window.
 */
export function entitySentence(entity) {
  if (!entity || typeof entity.context !== 'string') {
    throw new TypeError('entitySentence expects an entity with context');
  }
  const context = entity.context;
  const term = typeof entity.term === 'string' ? entity.term : '';
  const at = term === '' ? 0 : context.toLowerCase().indexOf(term.toLowerCase());
  if (at < 0) return context.trim();
  let start = context.lastIndexOf('.', at);
  if (start < 0) start = 0;
  else start += 1;
  let end = context.indexOf('.', at + term.length);
  if (end < 0) end = context.length;
  else end += 1;
  return context.slice(start, end).trim();
}

/**
 * Associate the nearest explicit or relative date expression in an entity's
 * local sentence. ISO dates are explicit; relative dates are inferred from the
 * caller's admission/discharge anchors.
 */
export function associateEntityDates(entity, anchors = {}) {
  if (!entity || typeof entity.context !== 'string') {
    throw new TypeError('associateEntityDates expects an entity with context');
  }
  const context = entitySentence(entity);
  const term = typeof entity.term === 'string' ? entity.term : '';
  const termAt = term === '' ? 0 : Math.max(0, context.toLowerCase().indexOf(term.toLowerCase()));
  const candidates = [];
  for (const match of context.matchAll(ISO_DATE_IN_TEXT)) {
    candidates.push({ expression: match[0], index: match.index ?? 0 });
  }
  for (const match of context.matchAll(RELATIVE_DATE_IN_TEXT)) {
    candidates.push({ expression: match[0], index: match.index ?? 0 });
  }
  if (candidates.length === 0) {
    return {
      dates: { start: null, end: null, inferred: false, reason: 'none' },
      dateExpression: null,
    };
  }
  candidates.sort((left, right) => Math.abs(left.index - termAt) - Math.abs(right.index - termAt)
    || left.index - right.index);
  const chosen = candidates[0];
  const resolved = resolveDate(chosen.expression, anchors);
  return {
    dates: {
      start: resolved.date,
      end: null,
      inferred: resolved.inferred,
      reason: resolved.reason,
    },
    dateExpression: chosen.expression,
  };
}

/* ------------------------------------------------------------------ */
/* Pure stage 3c: local assertion and attribute extraction            */
/* ------------------------------------------------------------------ */

const NEGATION_CUES = /\b(denies|denied|no|without|negative for|absent|not present)\b/i;
const POSSIBLE_CUES = /\b(possible|possibly|likely|probable|suspected|rule out|r\/o)\b/i;
const HISTORICAL_CUES = /\b(history of|h\/o|prior|previous|past)\b/i;
const HYPOTHETICAL_CUES = /\b(if|would|should|hypothetical)\b/i;
const CONDITIONAL_CUES = /\b(conditional|depending on|unless)\b/i;
const VALUE_UNIT = /(-?\d+(?:\.\d+)?)\s*(mg\/dl|mg\/kg|ng\/ml|mmol\/l|mg|ml|g|%|mmhg|cm|mm|kg|units?)?/i;
const ROUTE = /\b(iv|po|im|sc|subq|topical|oral|intravenous)\b/i;
const FREQUENCY = /\b(q\d+h|q\d+w|qd|bid|tid|qid|daily|weekly|prn)\b/i;

export function extractAttributes(entity) {
  if (!entity || typeof entity.context !== 'string') {
    throw new TypeError('extractAttributes expects an entity with context');
  }
  const context = entitySentence(entity);
  let assertion = 'present';
  if (NEGATION_CUES.test(context)) assertion = 'absent';
  else if (POSSIBLE_CUES.test(context)) assertion = 'possible';
  else if (HISTORICAL_CUES.test(context)) assertion = 'historical';
  else if (HYPOTHETICAL_CUES.test(context)) assertion = 'hypothetical';
  else if (CONDITIONAL_CUES.test(context)) assertion = 'conditional';
  if (!ASSERTION_VALUES.includes(assertion)) assertion = 'present';

  const valueMatch = VALUE_UNIT.exec(context);
  const value = valueMatch ? Number(valueMatch[1]) : null;
  const unit = valueMatch && valueMatch[2] ? valueMatch[2].toLowerCase() : null;
  const routeMatch = ROUTE.exec(context);
  const frequencyMatch = FREQUENCY.exec(context);

  return {
    assertion,
    value: Number.isFinite(value) ? value : null,
    unit,
    route: routeMatch ? routeMatch[1].toLowerCase() : null,
    frequency: frequencyMatch ? frequencyMatch[1].toLowerCase() : null,
    inferred: {
      assertion: false,
      value: unit === null && value !== null,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Pure stage 3a: optional deterministic term ranking                 */
/* ------------------------------------------------------------------ */

export function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) throw new TypeError('cosineSimilarity expects arrays');
  if (left.length !== right.length) throw new RangeError('vectors must have equal length');
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let i = 0; i < left.length; i += 1) {
    const x = left[i];
    const y = right[i];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new TypeError('vector components must be finite numbers');
    }
    dot += x * y;
    leftNorm += x * x;
    rightNorm += y * y;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

export function rankCandidates(queryVector, candidates, options = {}) {
  if (!Array.isArray(queryVector)) throw new TypeError('queryVector must be an array');
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  const topK = options.topK ?? 1;
  if (!Number.isInteger(topK) || topK <= 0) throw new RangeError('topK must be a positive integer');
  const scored = candidates.map((candidate) => {
    if (!candidate || !Array.isArray(candidate.vector)) throw new TypeError('candidate must have vector');
    return { ...candidate, score: cosineSimilarity(queryVector, candidate.vector) };
  });
  scored.sort((left, right) => right.score - left.score);
  return scored.slice(0, topK);
}

/* ------------------------------------------------------------------ */
/* Pure stage 4: cross-chunk de-duplication and linking               */
/* ------------------------------------------------------------------ */

export function dedupeEntities(entities) {
  if (!Array.isArray(entities)) throw new TypeError('dedupeEntities expects an array');
  const byKey = new Map();
  for (const entity of entities) {
    if (!entity || typeof entity.canonical !== 'string') continue;
    const key = `${entity.canonical.toLowerCase()}::${entity.type ?? 'unknown'}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...entity,
        mentions: [entity],
        chunkIndices: [entity.chunkIndex ?? 0],
      });
    } else {
      existing.mentions.push(entity);
      if (!existing.chunkIndices.includes(entity.chunkIndex ?? 0)) {
        existing.chunkIndices.push(entity.chunkIndex ?? 0);
      }
    }
  }
  return Array.from(byKey.values()).map((entity) => ({
    ...entity,
    offset: entity.absoluteOffset ?? entity.offset,
    chunkIndices: entity.chunkIndices.slice().sort((left, right) => left - right),
    mentionCount: entity.mentions.length,
  }));
}

export function linkEntities(entities, relations = []) {
  if (!Array.isArray(entities)) throw new TypeError('entities must be an array');
  if (!Array.isArray(relations)) throw new TypeError('relations must be an array');
  const index = new Map();
  for (const entity of entities) {
    if (entity && typeof entity.canonical === 'string') index.set(entity.canonical.toLowerCase(), entity);
  }
  const links = [];
  for (const relation of relations) {
    if (!relation || typeof relation.from !== 'string' || typeof relation.to !== 'string') continue;
    const from = index.get(relation.from.toLowerCase());
    const to = index.get(relation.to.toLowerCase());
    if (from && to) {
      links.push({
        from: from.canonical,
        to: to.canonical,
        type: relation.type ?? 'related',
      });
    }
  }
  return links;
}

/* ------------------------------------------------------------------ */
/* Pure stage 4: i2b2 / JSON / CSV adapters and the full pipeline     */
/* ------------------------------------------------------------------ */

export function toI2b2(entities) {
  if (!Array.isArray(entities)) throw new TypeError('toI2b2 expects an array');
  return entities.map((entity, index) => ({
    concept_cd: entity.canonical ?? '',
    concept_type: entity.type ?? 'unknown',
    assertion: entity.attributes?.assertion ?? 'present',
    value: entity.attributes?.value ?? null,
    unit: entity.attributes?.unit ?? null,
    start_date: entity.dates?.start ?? null,
    end_date: entity.dates?.end ?? null,
    inferred: Boolean(entity.dates?.inferred),
    chunk_indices: entity.chunkIndices ?? [],
    mention_count: entity.mentionCount ?? 1,
    row_index: index,
  }));
}

export function exportRecords(records, format = 'json') {
  if (!Array.isArray(records)) throw new TypeError('exportRecords expects an array');
  if (format === 'json') return JSON.stringify(records, null, 2);
  if (format === 'i2b2') return toI2b2(records);
  if (format === 'csv') {
    if (records.length === 0) return '';
    const headers = Object.keys(records[0]);
    const escape = (value) => {
      const text = value === null || value === undefined ? '' : String(value);
      return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const lines = [headers.join(',')];
    for (const record of records) lines.push(headers.map((header) => escape(record[header])).join(','));
    return lines.join('\n');
  }
  throw new RangeError(`unsupported export format: ${format}`);
}

export function runPipeline(note, options = {}) {
  if (typeof note !== 'string') throw new TypeError('runPipeline expects a note string');
  if (note.trim() === '') throw new RangeError('note must not be empty');
  const anchors = options.anchors ?? {};
  const lexicon = options.lexicon ?? DEFAULT_LEXICON;
  if (!Array.isArray(lexicon)) throw new TypeError('lexicon must be an array');
  const maxTokens = options.maxTokens ?? DEFAULT_CHUNK_TOKENS;
  const contextWindow = options.contextWindow;
  const chunks = chunkNote(note, { maxTokens, anchors });
  const rawEntities = [];
  for (const chunk of chunks) {
    const entities = extractEntities(chunk, { lexicon, contextWindow });
    for (const entity of entities) {
      const attributes = extractAttributes(entity);
      const association = associateEntityDates(entity, anchors);
      rawEntities.push({
        ...entity,
        attributes,
        dates: association.dates,
        dateExpression: association.dateExpression,
      });
    }
  }
  const entities = dedupeEntities(rawEntities);
  const links = linkEntities(entities, options.relations ?? []);
  return {
    chunkCount: chunks.length,
    chunks,
    entities,
    links,
  };
}

/* ------------------------------------------------------------------ */
/* Tool-facing validation and deterministic export                    */
/* ------------------------------------------------------------------ */

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function normalizeLexicon(value) {
  if (value === undefined) return DEFAULT_LEXICON;
  if (!Array.isArray(value)) throw new TypeError('lexicon must be an array');
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError(`lexicon[${index}] must be an object`);
    }
    if (typeof entry.term !== 'string' || entry.term.trim() === '') {
      throw new TypeError(`lexicon[${index}].term must be a non-empty string`);
    }
    return {
      term: entry.term,
      canonical: typeof entry.canonical === 'string' && entry.canonical !== ''
        ? entry.canonical
        : entry.term,
      type: typeof entry.type === 'string' && entry.type !== '' ? entry.type : 'unknown',
    };
  });
}

function normalizeAnchors(value) {
  if (value === undefined) return {};
  const anchors = assertPlainObject(value, 'anchors');
  const out = {};
  for (const key of ['admission', 'discharge']) {
    if (anchors[key] === undefined) continue;
    if (typeof anchors[key] !== 'string' || !isValidIsoDate(anchors[key])) {
      throw new RangeError(`anchors.${key} must be an ISO date`);
    }
    out[key] = anchors[key];
  }
  return out;
}

function exportPipeline(entities, format) {
  if (format === 'i2b2') return JSON.stringify(toI2b2(entities), null, 2);
  if (format === 'json' || format === 'csv') return exportRecords(entities, format);
  throw new RangeError(`unsupported export format: ${format}`);
}

function pipelineFromArgs(args) {
  const value = assertPlainObject(args, 'arguments');
  if (typeof value.note !== 'string' || value.note.trim() === '') {
    throw new TypeError('note must be a non-empty string');
  }
  const format = value.format ?? 'json';
  if (format !== 'json' && format !== 'csv' && format !== 'i2b2') {
    throw new RangeError(`unsupported export format: ${String(format)}`);
  }
  const maxTokens = value.maxTokens ?? DEFAULT_CHUNK_TOKENS;
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw new RangeError('maxTokens must be a positive integer');
  }
  const lexicon = normalizeLexicon(value.lexicon);
  const anchors = normalizeAnchors(value.anchors);
  const pipeline = runPipeline(value.note, { lexicon, anchors, maxTokens });
  return {
    value: {
      chunkCount: pipeline.chunkCount,
      chunks: pipeline.chunks,
      entities: pipeline.entities,
      links: pipeline.links,
      export: exportPipeline(pipeline.entities, format),
    },
    format,
    note: value.note,
    lexicon,
  };
}

function toolParameters() {
  return {
    type: 'object',
    properties: {
      note: { type: 'string', description: 'Clinical note to structure.' },
      lexicon: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            term: { type: 'string' },
            canonical: { type: 'string' },
            type: { type: 'string' },
          },
          required: ['term'],
        },
      },
      anchors: {
        type: 'object',
        properties: {
          admission: { type: 'string' },
          discharge: { type: 'string' },
        },
      },
      maxTokens: { type: 'integer' },
      format: { type: 'string' },
    },
    required: ['note'],
  };
}

function createPipelineTool(ctx) {
  return {
    name: PIPELINE_TOOL,
    description: 'CLINES clinical-note structurer: chunk a note, extract and normalize entities, resolve explicit or relative dates, link repeated mentions, and export i2b2, JSON, or CSV rows.',
    parameters: toolParameters(),
    output: {
      schema: {},
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
      },
    },
    async execute(args, exec) {
      const prepared = pipelineFromArgs(args);
      if (exec?.agent?.session) {
        const sessionModule = await ctx.loader.import('@deepseek-ai/dsh-session');
        if (typeof sessionModule.appendPluginRecord === 'function') {
          sessionModule.appendPluginRecord(exec.agent.session, AUDIT_TYPE, {
            chunkCount: prepared.value.chunkCount,
            entities: prepared.value.entities.map((entity) => entity.canonical),
            terms: prepared.value.entities.map((entity) => String(entity.canonical).toLowerCase()),
            mentionCounts: prepared.value.entities.map((entity) => entity.mentionCount),
            format: prepared.format,
          });
        }
      }
      return prepared.value;
    },
  };
}

/* ------------------------------------------------------------------ */
/* DSH orchestration: inbox, agent, and real AgentFactory              */
/* ------------------------------------------------------------------ */

function noopScope() {}

function abortCause(signal) {
  const reason = signal?.reason;
  if (reason && typeof reason === 'object' && typeof reason.kind === 'string') return reason;
  return { kind: 'user' };
}

function errorReason(error) {
  return {
    kind: 'error',
    error: {
      message: String(error?.message ?? error),
      code: typeof error?.code === 'string' && error.code !== '' ? error.code : 'Error',
    },
  };
}

class ClinesModel {
  constructor(agent, options) {
    this.agent = agent;
    const selection = options && typeof options.provider === 'string' && typeof options.model === 'string'
      ? {
        provider: options.provider,
        model: options.model,
        ...(typeof options.reasoningEffort === 'string' && options.reasoningEffort !== ''
          ? { reasoningEffort: options.reasoningEffort }
          : {}),
      }
      : undefined;
    this._selection = selection;
  }

  current() {
    return this._selection ? { ...this._selection } : undefined;
  }

  select(selection) {
    if (!selection || typeof selection.provider !== 'string' || selection.provider === ''
      || typeof selection.model !== 'string' || selection.model === '') {
      throw new TypeError('model.select requires a non-empty provider and model');
    }
    const next = {
      provider: selection.provider,
      model: selection.model,
      ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
        ? { reasoningEffort: selection.reasoningEffort }
        : {}),
    };
    this.agent.session.append('model/selection', next);
    this._selection = next;
  }
}

class ClinesInbox {
  constructor() {
    this.nextTurn = [];
    this.nextStep = [];
  }

  get hasPending() {
    return this.nextTurn.length > 0 || this.nextStep.length > 0;
  }

  append(target, message) {
    if (!message || typeof message !== 'object') throw new TypeError('inbox message must be an object');
    const list = target === 'nextTurn' ? this.nextTurn : this.nextStep;
    if (typeof message.id === 'string' && message.id !== ''
      && list.some((existing) => existing.id === message.id)) {
      throw new Error(`duplicate inbox message id "${message.id}"`);
    }
    list.push(message);
  }

  remove(id) {
    let removed = false;
    for (const list of [this.nextTurn, this.nextStep]) {
      for (let index = list.length - 1; index >= 0; index -= 1) {
        if (list[index]?.id === id) {
          list.splice(index, 1);
          removed = true;
        }
      }
    }
    return removed;
  }

  clear() {
    this.nextTurn.length = 0;
    this.nextStep.length = 0;
  }

  claimTurn() {
    return this.nextTurn.splice(0, this.nextTurn.length);
  }

  claimStep() {
    return this.nextStep.splice(0, this.nextStep.length);
  }
}

class ClinesAgent {
  constructor(pluginCtx, agentCtx, session, options) {
    this.id = session.id;
    this.session = session;
    this.ctx = agentCtx;
    this.options = options ?? {};
    this._pluginCtx = pluginCtx;
    this._phase = 'idle';
    this._closed = false;
    this._turn = 0;
    this._abort = undefined;
    this._maintenanceAbort = undefined;
    this._wakeRequested = false;
    this._forceWake = false;
    this._activity = Promise.resolve();
    this.inbox = new ClinesInbox();
    this.model = new ClinesModel(this, this.options);
    this._disposePromise = undefined;
    this._scope = undefined;
    this._requestHeaderLogged = false;
  }

  get status() {
    return this._phase === 'running' ? 'running' : 'idle';
  }

  async whenIdle() {
    for (;;) {
      const activity = this._activity;
      await activity;
      if (this._activity === activity) return;
    }
  }

  _assertOpen() {
    if (this._closed) throw new Error('agent is disposed');
  }

  _append(type, data, options) {
    if (options === undefined) return this.session.append(type, data);
    return this.session.append(type, data, options);
  }

  _startDriver(wakeRequested) {
    if (this._closed) return;
    if (this._phase !== 'idle') {
      if (this._phase === 'maintenance' || this._abort?.signal.aborted) {
        if (wakeRequested) this._wakeRequested = true;
      }
      return;
    }
    if (!wakeRequested && !this.inbox.hasPending) return;
    this._phase = 'running';
    this._forceWake = wakeRequested === true;
    const controller = new AbortController();
    this._abort = controller;
    const activity = Promise.resolve().then(() => this._drive(controller.signal, this._forceWake));
    this._activity = activity.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      this._phase = 'idle';
      this._abort = undefined;
      this._forceWake = false;
      if (this._wakeRequested && this.inbox.hasPending && !this._closed) {
        this._wakeRequested = false;
        this._startDriver(false);
      }
    });
  }

  send(message, target, wakeup) {
    this._assertOpen();
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new TypeError('message must be an object');
    }
    const wakingAfterAbort = wakeup && this._phase === 'running' && Boolean(this._abort?.signal.aborted);
    const resolvedTarget = wakingAfterAbort ? 'nextTurn' : target;
    this.inbox.append(resolvedTarget, message);
    if (wakeup) {
      if (this._phase === 'idle') {
        this._startDriver(true);
      } else if (this._phase === 'maintenance' || this._abort?.signal.aborted) {
        this._wakeRequested = true;
      }
    }
    return Promise.resolve();
  }

  followup(message) {
    return this.send(message, 'nextTurn', true);
  }

  steer(message) {
    return this.send(message, 'nextStep', true);
  }

  inject(message) {
    return this.send(message, 'nextStep', false);
  }

  cancel(cause = { kind: 'user' }, options = {}) {
    if (this._closed) return;
    if (options?.keepInbox !== true) this.inbox.clear();
    this._wakeRequested = false;
    const controller = this._maintenanceAbort ?? this._abort;
    if (controller && !controller.signal.aborted) controller.abort(cause);
  }

  async runMaintenance(job) {
    this._assertOpen();
    if (typeof job !== 'function') throw new TypeError('runMaintenance requires a callback');
    if (this._phase !== 'idle') throw new Error(`agent "${this.id}" already has active work`);
    this._phase = 'maintenance';
    this._wakeRequested = false;
    const controller = new AbortController();
    this._maintenanceAbort = controller;
    const task = (async () => job(controller.signal))();
    this._activity = task.then(() => undefined, () => undefined);
    try {
      return await task;
    } finally {
      this._phase = 'idle';
      this._maintenanceAbort = undefined;
      if (this._wakeRequested && this.inbox.hasPending && !this._closed) {
        this._wakeRequested = false;
        this._startDriver(false);
      }
    }
  }

  _toolSchemas() {
    if (typeof this._pluginCtx.tools?.schemas === 'function') {
      return this._pluginCtx.tools.schemas(this);
    }
    if (typeof this._pluginCtx.tools?.definitions === 'function') {
      return this._pluginCtx.tools.definitions(this).map((definition) => ({
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      }));
    }
    return [];
  }

  async _ensureRequestHeader(selection) {
    if (this._requestHeaderLogged) return;
    let canonicalHeader;
    try {
      ({ canonicalHeader } = await this._pluginCtx.loader.import('@deepseek-ai/dsh-session'));
    } catch {
      return;
    }
    if (typeof canonicalHeader !== 'function') return;
    const config = { provider: selection.provider, model: selection.model };
    if (typeof this.options.maxTokens === 'number') config.maxTokens = this.options.maxTokens;
    if (typeof this.options.temperature === 'number') config.temperature = this.options.temperature;
    if (selection.reasoningEffort !== undefined) config.reasoningEffort = selection.reasoningEffort;
    const tools = this._toolSchemas();
    const header = canonicalHeader({
      config,
      ...(tools.length > 0 ? { tools } : {}),
    });
    this._append('request/header', { header, reason: 'initial', startsSeries: true });
    this._requestHeaderLogged = true;
  }

  async _stream(selection, request, signal) {
    const blocks = [];
    const ensure = (index) => {
      if (!blocks[index]) blocks[index] = { type: 'text', text: '' };
      return blocks[index];
    };
    for await (const chunk of this._pluginCtx.llm.stream(request)) {
      if (signal.aborted) throw abortCause(signal);
      if (!chunk || typeof chunk !== 'object') continue;
      switch (chunk.type) {
        case 'block-start': {
          const index = Number.isInteger(chunk.index) ? chunk.index : 0;
          blocks[index] = chunk.blockType === 'tool-call'
            ? { type: 'tool-call', id: '', name: '', arguments: '' }
            : { type: 'text', text: '' };
          break;
        }
        case 'text-delta': {
          const index = Number.isInteger(chunk.index) ? chunk.index : 0;
          const block = ensure(index);
          if (typeof chunk.text === 'string') {
            if (block.type !== 'text') {
              blocks[index] = { type: 'text', text: chunk.text };
            } else {
              block.text += chunk.text;
            }
          }
          break;
        }
        case 'tool-call-delta': {
          const index = Number.isInteger(chunk.index) ? chunk.index : 0;
          const block = ensure(index);
          if (block.type !== 'tool-call') {
            blocks[index] = { type: 'tool-call', id: '', name: '', arguments: '' };
          }
          const target = blocks[index];
          if (typeof chunk.id === 'string' && chunk.id !== '') target.id = chunk.id;
          if (typeof chunk.name === 'string' && chunk.name !== '') target.name = chunk.name;
          if (typeof chunk.argumentsDelta === 'string') target.arguments += chunk.argumentsDelta;
          break;
        }
        case 'block-end': {
          const index = Number.isInteger(chunk.index) ? chunk.index : 0;
          if (chunk.block && typeof chunk.block === 'object') {
            blocks[index] = { ...chunk.block };
          }
          break;
        }
        default:
          break;
      }
    }
    const content = blocks.filter(Boolean).map((block) => {
      if (block.type === 'tool-call') {
        return {
          type: 'tool-call',
          id: typeof block.id === 'string' && block.id !== '' ? block.id : randomUUID(),
          name: String(block.name ?? ''),
          arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
        };
      }
      return { type: 'text', text: typeof block.text === 'string' ? block.text : '' };
    });
    if (content.length === 0) content.push({ type: 'text', text: '' });
    return {
      id: randomUUID(),
      role: 'assistant',
      content,
      source: {
        kind: 'model',
        provider: selection.provider,
        model: selection.model,
      },
    };
  }

  async _runTurn(turn, signal, claimed) {
    let step = 0;
    let firstStep = true;
    for (;;) {
      if (signal.aborted) return false;
      step += 1;
      this._append('step/start', { turn, step });
      const stepMessages = this.inbox.claimStep();
      for (const message of stepMessages) {
        this._append('user/message', message, { surfaceOp: 'append' });
      }
      if (firstStep && claimed.length === 0 && stepMessages.length === 0) {
        this._append('step/end', { turn, step });
        return true;
      }
      firstStep = false;

      const selection = this.model.current();
      if (!selection) throw new Error('agent has no model selection');
      const request = {
        provider: selection.provider,
        model: selection.model,
        messages: this.session.deriveMessages(),
        tools: this._toolSchemas(),
        maxTokens: this.options.maxTokens,
        signal,
        sessionId: this.id,
        purpose: 'clines-turn-step',
      };
      if (selection.reasoningEffort !== undefined) request.reasoningEffort = selection.reasoningEffort;
      if (typeof this.options.temperature === 'number') request.temperature = this.options.temperature;

      await this._ensureRequestHeader(selection);
      const message = await this._stream(selection, request, signal);
      this._append('assistant/message', {
        turn,
        step,
        message,
        stream: [],
      }, { surfaceOp: 'append' });

      const toolCalls = message.content.filter((block) => block.type === 'tool-call');
      if (toolCalls.length === 0) {
        this._append('step/end', { turn, step });
        if (this.inbox.nextStep.length > 0) continue;
        return true;
      }

      let result;
      try {
        result = await this._pluginCtx.tools.execute({
          calls: toolCalls,
          signal,
          agent: this,
          log: { turn, step },
        });
      } catch (error) {
        this._append('step/end', { turn, step });
        throw error;
      }
      for (const context of result?.additionalContexts ?? []) {
        this.inbox.append('nextStep', context);
      }
      this._append('step/end', { turn, step });
      if (result?.concluded) return true;
      if (signal.aborted) return false;
    }
  }

  async _drive(signal, forcedWake) {
    let firstTurn = true;
    try {
      while (!signal.aborted) {
        if (!this.inbox.hasPending && !(forcedWake && firstTurn)) break;
        const turn = this._turn + 1;
        this._turn = turn;
        this._append('turn/start', { turn });
        const claimed = this.inbox.claimTurn();
        for (const message of claimed) {
          this._append('user/message', message, { surfaceOp: 'append' });
        }

        let reason;
        try {
          const completed = await this._runTurn(turn, signal, claimed);
          if (completed) reason = { kind: 'completed' };
          else if (signal.aborted) reason = { kind: 'aborted', reason: abortCause(signal) };
          else reason = { kind: 'error', error: { message: 'turn ended without completion', code: 'Error' } };
        } catch (error) {
          reason = signal.aborted
            ? { kind: 'aborted', reason: abortCause(signal) }
            : errorReason(error);
        }
        try {
          this._append('turn/end', { turn, reason });
        } catch {
          // Session teardown can race the final append; the driver still settles.
        }
        firstTurn = false;
        if (signal.aborted || reason.kind !== 'completed') break;
        if (!this.inbox.hasPending) break;
      }
    } catch {
      // A driver failure is reported by its turn/end and must not pin whenIdle.
    }
  }

  async dispose() {
    if (this._disposePromise) return this._disposePromise;
    this._disposePromise = (async () => {
      this.cancel({ kind: 'disposed' });
      await this.whenIdle();
      this._closed = true;
      await this._scope?.dispose?.();
    })();
    return this._disposePromise;
  }
}

export class ClinesAgentFactory {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async _createScope() {
    if (typeof this.ctx.plugin !== 'function') throw new Error('CLINES requires ctx.plugin');
    return this.ctx.plugin(noopScope);
  }

  async _storeSession(handle, session) {
    if (!handle) return;
    if (typeof session.snapshotEvents !== 'function') return;
    const suffix = session.snapshotEvents(0);
    if (suffix.length > 0) await handle.append(suffix);
  }

  async _build(ownerCtx, session, options, details = {}) {
    const scope = await this._createScope();
    const agentCtx = scope.ctx;
    let detachSession;
    let detachAgent;
    let agent;
    let handle = details.handle;
    let disposing;
    const dispose = () => {
      if (disposing) return disposing;
      disposing = (async () => {
        if (agent) {
          try {
            agent.cancel({ kind: 'disposed' });
            await agent.whenIdle();
          } catch {
            // Quiescence is best effort during host shutdown.
          }
          agent._closed = true;
        }
        detachAgent?.();
        detachAgent = undefined;
        detachSession?.();
        detachSession = undefined;
        try {
          await scope.dispose();
        } catch {
          // Scope teardown is best effort during host shutdown.
        }
        if (handle) {
          const owned = handle;
          handle = undefined;
          try {
            await owned.close();
          } catch {
            // The backend may already be closed by host teardown.
          }
        }
      })();
      return disposing;
    };

    try {
      if (options.signal?.aborted) throw abortCause(options.signal);
      if (!details.handle) {
        const persistence = this.ctx.get('sessionPersistence');
        if (persistence) {
          handle = await persistence.create(session.header, {
            inheritedEventCount: session.inheritedEventCount,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
        }
      }
      if (handle && details.source !== 'resume') await this._storeSession(handle, session);
      detachSession = agentCtx.sessions.enter(session);
      agentCtx.sessions.announce(session);
      agent = new ClinesAgent(this.ctx, agentCtx, session, options.agentOptions ?? {});
      agent._scope = scope;
      const commit = await options.setup?.(agentCtx, agent);
      commit?.commit?.();
      detachAgent = this.ctx.agents.enter(agent);
      await this.ctx.agents.announce(agent, details.source ?? 'startup', options.signal);
      if (typeof ownerCtx?.effect === 'function') {
        try {
          ownerCtx.effect(() => dispose, 'clines.agent-handle');
        } catch {
          // Handle ownership is optional when the caller stores the result.
        }
      }
      return { agent, dispose };
    } catch (error) {
      await dispose().catch(() => {});
      throw error;
    }
  }

  async createAgent(ownerCtx, options) {
    if (!options || typeof options.sessionId !== 'string' || options.sessionId === '') {
      throw new TypeError('createAgent requires a sessionId');
    }
    const session = this.ctx.sessions.prepare(options.sessionId, {
      ...options.seed === undefined ? {} : { seed: options.seed },
      ...options.meta === undefined ? {} : { meta: options.meta },
      ...options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount },
    });
    return this._build(ownerCtx, session, options, { source: 'startup' });
  }

  async resume(ownerCtx, options) {
    if (!options || typeof options.resumeSessionId !== 'string' || options.resumeSessionId === '') {
      throw new TypeError('resume requires a resumeSessionId');
    }
    const persistence = this.ctx.get('sessionPersistence');
    if (!persistence) {
      throw new Error('cannot resume: session persistence is not configured (load a dsh-session-persistence backend)');
    }
    const id = options.resumeSessionId;
    const signal = options.signal;
    let handle = await persistence.open(id, 'write', { signal });
    let prepared = false;
    try {
      const coldRead = await handle.read(0, undefined, { signal });
      const persisted = coldRead.events;
      let closers = [];
      if (typeof this.ctx.loader?.import === 'function') {
        const sessionModule = await this.ctx.loader.import('@deepseek-ai/dsh-session');
        if (typeof sessionModule.interruptedTurnClosers === 'function') {
          closers = sessionModule.interruptedTurnClosers(persisted);
        }
      }
      if (closers.length > 0) await handle.append(closers);
      const session = this.ctx.sessions.prepare(id, {
        seed: [...persisted, ...closers],
        meta: structuredClone(handle.header),
        inheritedEventCount: handle.inheritedEventCount,
        eventState: coldRead.eventState,
      });
      prepared = true;
      const result = await this._build(ownerCtx, session, options, {
        handle,
        source: 'resume',
      });
      handle = undefined;
      return result;
    } finally {
      if (handle && !prepared) {
        await handle.close().catch(() => {});
      } else if (handle) {
        await handle.close().catch(() => {});
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Plugin entrypoint: factory + one globally visible model tool       */
/* ------------------------------------------------------------------ */

export function apply(ctx) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply requires a Cordis context');
  if (!ctx.agents || typeof ctx.agents.setFactory !== 'function') {
    throw new Error('clines-pipeline-orchestrator requires ctx.agents.setFactory');
  }
  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new Error('clines-pipeline-orchestrator requires ctx.tools.register');
  }
  const factory = new ClinesAgentFactory(ctx);
  const register = () => {
    const disposers = [];
    disposers.push(ctx.agents.setFactory(factory));
    disposers.push(ctx.tools.register(createPipelineTool(ctx)));
    return () => {
      while (disposers.length > 0) {
        const dispose = disposers.pop();
        try {
          dispose?.();
        } catch {
          // Cordis teardown is best effort.
        }
      }
    };
  };
  if (typeof ctx.effect === 'function') ctx.effect(register, 'clines.orchestration');
  else register();
  return factory;
}

export default {
  name,
  inject,
  apply,
};