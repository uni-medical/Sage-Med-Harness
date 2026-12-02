// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'hemaguide-case-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'hemaguide-case-memory';
const SECTION_HISTORY = PREFIX + ':history';
const SECTION_DIAGNOSIS = PREFIX + ':diagnosis';
const SECTION_QUESTION = PREFIX + ':question';
const SECTION_THERAPY = PREFIX + ':therapy';
const CONTEXT_GUIDELINE = PREFIX + ':guideline';
const CONTEXT_RETRIEVAL = PREFIX + ':retrieval';

export const SEGMENTS = Object.freeze([
  'clinicalHistory',
  'primaryDiagnosis',
  'expandedQuestion',
  'therapySummary',
]);

const SEGMENT_SECTION = Object.freeze({
  clinicalHistory: SECTION_HISTORY,
  primaryDiagnosis: SECTION_DIAGNOSIS,
  expandedQuestion: SECTION_QUESTION,
  therapySummary: SECTION_THERAPY,
});

const SEGMENT_ORDER = Object.freeze({
  clinicalHistory: 10,
  primaryDiagnosis: 20,
  expandedQuestion: 30,
  therapySummary: 40,
});

const DEFAULT_CONFIG = Object.freeze({
  similarityThreshold: 0.7,
  overRetrieveFactor: 3,
  maxSimilarCases: 3,
  embeddingDimensions: 256,
  maxGuidelineChars: 20000,
  maxCaseChars: 4000,
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(label + ' must be a non-empty string');
  }
  return value;
}

function normalizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG };
  if (raw === undefined || raw === null) return cfg;
  if (!isPlainObject(raw)) {
    throw new TypeError('config must be a plain object');
  }
  if (raw.similarityThreshold !== undefined) {
    const v = raw.similarityThreshold;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < -1 || v > 1) {
      throw new RangeError('similarityThreshold must be a finite number in [-1, 1]');
    }
    cfg.similarityThreshold = v;
  }
  if (raw.overRetrieveFactor !== undefined) {
    const v = raw.overRetrieveFactor;
    if (!Number.isInteger(v) || v < 1 || v > 20) {
      throw new RangeError('overRetrieveFactor must be an integer in [1, 20]');
    }
    cfg.overRetrieveFactor = v;
  }
  if (raw.maxSimilarCases !== undefined) {
    const v = raw.maxSimilarCases;
    if (!Number.isInteger(v) || v < 1 || v > 50) {
      throw new RangeError('maxSimilarCases must be an integer in [1, 50]');
    }
    cfg.maxSimilarCases = v;
  }
  if (raw.embeddingDimensions !== undefined) {
    const v = raw.embeddingDimensions;
    if (!Number.isInteger(v) || v < 8 || v > 4096) {
      throw new RangeError('embeddingDimensions must be an integer in [8, 4096]');
    }
    cfg.embeddingDimensions = v;
  }
  if (raw.maxGuidelineChars !== undefined) {
    const v = raw.maxGuidelineChars;
    if (!Number.isInteger(v) || v < 0) {
      throw new RangeError('maxGuidelineChars must be a non-negative integer');
    }
    cfg.maxGuidelineChars = v;
  }
  if (raw.maxCaseChars !== undefined) {
    const v = raw.maxCaseChars;
    if (!Number.isInteger(v) || v < 0) {
      throw new RangeError('maxCaseChars must be a non-negative integer');
    }
    cfg.maxCaseChars = v;
  }
  return cfg;
}

// Deterministic, dependency-free bag-of-token embedding. Not a semantic model:
// it is a stable lexical projection so retrieval behaviour is reproducible and
// testable without network access or third-party embedding services.
export function embedText(text, dimensions = DEFAULT_CONFIG.embeddingDimensions) {
  requireNonEmptyString(text, 'text');
  if (!Number.isInteger(dimensions) || dimensions < 8 || dimensions > 4096) {
    throw new RangeError('dimensions must be an integer in [8, 4096]');
  }
  const vector = new Array(dimensions).fill(0);
  const tokens = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return vector;
  }
  for (const token of tokens) {
    const digest = createHash('sha256').update(token, 'utf8').digest();
    const index = digest.readUInt32BE(0) % dimensions;
    const sign = (digest[4] & 1) === 0 ? 1 : -1;
    vector[index] += sign;
  }
  return vector;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('cosineSimilarity requires two arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError('vectors must have equal length');
  }
  if (a.length === 0) {
    throw new RangeError('vectors must be non-empty');
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new TypeError('vector components must be finite numbers');
    }
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function normalizeTherapyList(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) {
    throw new TypeError('priorTherapies must be an array of strings');
  }
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') {
      throw new TypeError('priorTherapies entries must be strings');
    }
    const norm = item.trim().toLowerCase();
    if (norm !== '') out.push(norm);
  }
  return out;
}

export function therapyOverlap(a, b) {
  const left = normalizeTherapyList(a);
  const right = normalizeTherapyList(b);
  if (left.length === 0 || right.length === 0) return 0;
  const rightSet = new Set(right);
  let shared = 0;
  for (const item of new Set(left)) {
    if (rightSet.has(item)) shared += 1;
  }
  return shared / Math.max(new Set(left).size, rightSet.size);
}

function normalizeCaseRecord(record) {
  if (!isPlainObject(record)) {
    throw new TypeError('case record must be a plain object');
  }
  const documentId = requireNonEmptyString(record.documentId, 'documentId');
  const anonymousCaseNumber = requireNonEmptyString(record.anonymousCaseNumber, 'anonymousCaseNumber');
  const patientId = requireNonEmptyString(record.patientId, 'patientId');
  const entity = typeof record.entity === 'string' && record.entity.trim() !== '' ? record.entity.trim() : null;
  const segments = isPlainObject(record.segments) ? record.segments : {};
  const normalizedSegments = {};
  for (const segment of SEGMENTS) {
    const value = segments[segment];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      throw new TypeError('segment ' + segment + ' must be a string');
    }
    if (value.trim() === '') continue;
    normalizedSegments[segment] = value;
  }
  const priorTherapies = normalizeTherapyList(record.priorTherapies);
  return {
    documentId,
    anonymousCaseNumber,
    patientId,
    entity,
    segments: normalizedSegments,
    priorTherapies,
  };
}

function truncate(text, limit) {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  return text.slice(0, limit) + '\n[...truncated]';
}

export function createCaseMemory(config) {
  const cfg = normalizeConfig(config);
  const entries = [];
  const guidelines = new Map();
  let lastRetrieval = null;

  function indexCase(record) {
    const normalized = normalizeCaseRecord(record);
    const segmentNames = Object.keys(normalized.segments);
    if (segmentNames.length === 0) {
      throw new Error('case record must contain at least one non-empty segment');
    }
    const stored = [];
    for (const segment of SEGMENTS) {
      const text = normalized.segments[segment];
      if (text === undefined) continue;
      stored.push({
        segment,
        text,
        vector: embedText(text, cfg.embeddingDimensions),
      });
    }
    const entry = {
      documentId: normalized.documentId,
      anonymousCaseNumber: normalized.anonymousCaseNumber,
      patientId: normalized.patientId,
      entity: normalized.entity,
      priorTherapies: normalized.priorTherapies,
      segments: stored,
    };
    const existingIndex = entries.findIndex((e) => e.documentId === entry.documentId);
    if (existingIndex >= 0) {
      entries[existingIndex] = entry;
    } else {
      entries.push(entry);
    }
    return entry.documentId;
  }

  function removeCase(documentId) {
    requireNonEmptyString(documentId, 'documentId');
    const index = entries.findIndex((e) => e.documentId === documentId);
    if (index < 0) return false;
    entries.splice(index, 1);
    return true;
  }

  function setGuideline(entity, text) {
    requireNonEmptyString(entity, 'entity');
    requireNonEmptyString(text, 'guideline text');
    guidelines.set(entity, text);
  }

  function removeGuideline(entity) {
    requireNonEmptyString(entity, 'entity');
    return guidelines.delete(entity);
  }

  function size() {
    return entries.length;
  }

  function listEntities() {
    const set = new Set();
    for (const entry of entries) {
      if (entry.entity) set.add(entry.entity);
    }
    return [...set].sort();
  }

  function retrieve(query) {
    if (!isPlainObject(query)) {
      throw new TypeError('query must be a plain object');
    }
    const historyText = requireNonEmptyString(query.clinicalHistory, 'clinicalHistory');
    const entity = typeof query.entity === 'string' && query.entity.trim() !== '' ? query.entity.trim() : null;
    const excludePatientIds = new Set();
    if (query.excludePatientIds !== undefined && query.excludePatientIds !== null) {
      if (!Array.isArray(query.excludePatientIds)) {
        throw new TypeError('excludePatientIds must be an array of strings');
      }
      for (const id of query.excludePatientIds) {
        excludePatientIds.add(requireNonEmptyString(id, 'excludePatientIds entry'));
      }
    }
    const queryVector = embedText(historyText, cfg.embeddingDimensions);
    const candidates = [];
    for (const entry of entries) {
      if (entity !== null && entry.entity !== entity) continue;
      if (excludePatientIds.has(entry.patientId)) continue;
      const historySegment = entry.segments.find((s) => s.segment === 'clinicalHistory');
      if (!historySegment) continue;
      const score = cosineSimilarity(queryVector, historySegment.vector);
      if (score < cfg.similarityThreshold) continue;
      candidates.push({ entry, score });
    }
    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.entry.documentId < b.entry.documentId ? -1 : a.entry.documentId > b.entry.documentId ? 1 : 0;
    });
    const overRetrieved = candidates.slice(0, cfg.maxSimilarCases * cfg.overRetrieveFactor);
    const queryTherapies = normalizeTherapyList(query.priorTherapies);
    const reranked = overRetrieved
      .map((c) => ({
        ...c,
        therapyOverlap: therapyOverlap(queryTherapies, c.entry.priorTherapies),
      }))
      .sort((a, b) => {
        if (b.therapyOverlap !== a.therapyOverlap) return b.therapyOverlap - a.therapyOverlap;
        if (b.score !== a.score) return b.score - a.score;
        return a.entry.documentId < b.entry.documentId ? -1 : a.entry.documentId > b.entry.documentId ? 1 : 0;
      })
      .slice(0, cfg.maxSimilarCases);
    const result = {
      entity,
      threshold: cfg.similarityThreshold,
      candidateCount: candidates.length,
      overRetrievedCount: overRetrieved.length,
      matches: reranked.map((c) => ({
        documentId: c.entry.documentId,
        anonymousCaseNumber: c.entry.anonymousCaseNumber,
        entity: c.entry.entity,
        similarity: Number(c.score.toFixed(6)),
        therapyOverlap: Number(c.therapyOverlap.toFixed(6)),
        clinicalHistory: c.entry.segments.find((s) => s.segment === 'clinicalHistory').text,
        therapySummary: c.entry.segments.find((s) => s.segment === 'therapySummary')?.text ?? null,
      })),
      grounded: reranked.length > 0,
    };
    lastRetrieval = result;
    return result;
  }

  function getLastRetrieval() {
    return lastRetrieval;
  }

  function renderRetrievalContext() {
    if (!lastRetrieval) {
      return 'No case-memory retrieval has been performed in this session yet.';
    }
    if (!lastRetrieval.grounded) {
      return (
        'Case-memory retrieval found no case above the similarity threshold ' +
        lastRetrieval.threshold +
        ' (entity filter: ' +
        (lastRetrieval.entity ?? 'none, searched across all disease groups') +
        '). Grounding evidence is absent; treat any recommendation as ungrounded.'
      );
    }
    const lines = [
      'Retrieved ' +
        lastRetrieval.matches.length +
        ' clinically similar case(s) from the case memory (threshold ' +
        lastRetrieval.threshold +
        ', entity filter: ' +
        (lastRetrieval.entity ?? 'none, searched across all disease groups') +
        '):',
    ];
    for (const match of lastRetrieval.matches) {
      lines.push(
        '- case ' +
          match.anonymousCaseNumber +
          ' (entity: ' +
          (match.entity ?? 'unclassified') +
          ', similarity ' +
          match.similarity +
          ', prior-therapy overlap ' +
          match.therapyOverlap +
          '): ' +
          truncate(match.clinicalHistory, cfg.maxCaseChars),
      );
    }
    return lines.join('\n');
  }

  function renderGuidelineContext(entity) {
    if (typeof entity !== 'string' || entity.trim() === '') {
      return 'No entity-specific guideline flowchart is loaded for this case.';
    }
    const text = guidelines.get(entity.trim());
    if (text === undefined) {
      return 'No guideline flowchart is registered for entity ' + entity.trim() + '.';
    }
    return truncate(text, cfg.maxGuidelineChars);
  }

  return {
    config: cfg,
    indexCase,
    removeCase,
    setGuideline,
    removeGuideline,
    size,
    listEntities,
    retrieve,
    getLastRetrieval,
    renderRetrievalContext,
    renderGuidelineContext,
  };
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function' || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt with section() and context() is required');
  }
  const memory = createCaseMemory(config);
  const state = { activeEntity: null };

  ctx.systemPrompt.section({
    name: SECTION_HISTORY,
    order: SEGMENT_ORDER.clinicalHistory,
    text: () => {
      const last = memory.getLastRetrieval();
      if (!last) return 'Case memory: no retrieval performed yet.';
      return 'Case memory retrieval summary: ' + memory.renderRetrievalContext();
    },
  });

  ctx.systemPrompt.section({
    name: SECTION_DIAGNOSIS,
    order: SEGMENT_ORDER.primaryDiagnosis,
    text: () => {
      const last = memory.getLastRetrieval();
      if (!last || !last.grounded) return 'Case memory: no entity-matched precedent available.';
      const entities = [...new Set(last.matches.map((m) => m.entity ?? 'unclassified'))].sort();
      return 'Case memory precedent entities: ' + entities.join(', ');
    },
  });

  ctx.systemPrompt.section({
    name: SECTION_QUESTION,
    order: SEGMENT_ORDER.expandedQuestion,
    text: () => {
      const last = memory.getLastRetrieval();
      if (!last) return 'Case memory: retrieval scope not yet determined.';
      return last.entity === null
        ? 'Case memory retrieval scope: all disease groups (no recognized entity).'
        : 'Case memory retrieval scope: entity ' + last.entity + '.';
    },
  });

  ctx.systemPrompt.section({
    name: SECTION_THERAPY,
    order: SEGMENT_ORDER.therapySummary,
    text: () => {
      const last = memory.getLastRetrieval();
      if (!last || !last.grounded) return 'Case memory: no prior-therapy precedent available.';
      const lines = last.matches.map(
        (m) => '- ' + m.anonymousCaseNumber + ': ' + (m.therapySummary ?? 'therapy summary not indexed'),
      );
      return 'Prior-therapy precedent from case memory:\n' + lines.join('\n');
    },
  });

  ctx.systemPrompt.context({
    name: CONTEXT_GUIDELINE,
    order: 100,
    text: () => memory.renderGuidelineContext(state.activeEntity),
  });

  ctx.systemPrompt.context({
    name: CONTEXT_RETRIEVAL,
    order: 110,
    text: () => memory.renderRetrievalContext(),
  });

  const service = {
    indexCase: (record) => memory.indexCase(record),
    removeCase: (documentId) => memory.removeCase(documentId),
    setGuideline: (entity, text) => memory.setGuideline(entity, text),
    removeGuideline: (entity) => memory.removeGuideline(entity),
    size: () => memory.size(),
    listEntities: () => memory.listEntities(),
    setActiveEntity: (entity) => {
      if (entity !== null && entity !== undefined) {
        requireNonEmptyString(entity, 'entity');
        state.activeEntity = entity.trim();
      } else {
        state.activeEntity = null;
      }
      return state.activeEntity;
    },
    getActiveEntity: () => state.activeEntity,
    retrieve: (query) => {
      const result = memory.retrieve(query);
      if (result.entity !== null) state.activeEntity = result.entity;
      return result;
    },
    getLastRetrieval: () => memory.getLastRetrieval(),
    renderRetrievalContext: () => memory.renderRetrievalContext(),
    renderGuidelineContext: (entity) => memory.renderGuidelineContext(entity),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }
  return service;
}

export default { name, inject, apply };
