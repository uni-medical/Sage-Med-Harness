// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'ai-cura-rule-kb-context';
export const inject = ['systemPrompt'];

const PREFIX = 'aiCuraRuleKb';
const CONTEXT_NAME = `${PREFIX}:ruleKnowledge`;
const SERVICE_NAME = `${PREFIX}Service`;
const MAX_SNIPPET_CHARS = 4000;
const MAX_TOTAL_CHARS = 12000;

export const KINDS = Object.freeze([
  'rule-recommendation',
  'gene-disease-phenotype',
  'expert-panel-gene',
  'rule-positive-gene',
]);

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizeRuleId(ruleId) {
  if (!isNonEmptyString(ruleId)) {
    throw new TypeError('ruleId must be a non-empty string');
  }
  return ruleId.trim().toUpperCase();
}

function normalizeGene(gene) {
  if (gene === undefined || gene === null) return null;
  if (!isNonEmptyString(gene)) {
    throw new TypeError('gene must be a non-empty string when provided');
  }
  return gene.trim().toUpperCase();
}

/**
 * Validate and normalize a retrieval query. Invalid input throws without
 * touching the active query, so callers cannot accidentally clear the
 * selection through a rejected update.
 */
export function normalizeQuery(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('query must be a plain object');
  }
  const query = {};
  if (raw.ruleId !== undefined && raw.ruleId !== null) {
    query.ruleId = normalizeRuleId(raw.ruleId);
  }
  if (raw.gene !== undefined && raw.gene !== null) {
    query.gene = normalizeGene(raw.gene);
  }
  if (raw.kind !== undefined && raw.kind !== null) {
    if (!KINDS.includes(raw.kind)) {
      throw new TypeError(`kind must be one of ${KINDS.join(', ')}`);
    }
    query.kind = raw.kind;
  }
  return query;
}

/** Validate and normalize a knowledge entry. Throws on invalid input. */
export function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('entry must be a plain object');
  }
  const ruleId = normalizeRuleId(raw.ruleId);
  if (!KINDS.includes(raw.kind)) {
    throw new TypeError(`kind must be one of ${KINDS.join(', ')}`);
  }
  if (!isNonEmptyString(raw.text)) {
    throw new TypeError('text must be a non-empty string');
  }
  const gene = normalizeGene(raw.gene);
  const id = isNonEmptyString(raw.id) ? raw.id.trim() : randomUUID();
  const source = isNonEmptyString(raw.source) ? raw.source.trim() : null;
  return Object.freeze({ id, ruleId, kind: raw.kind, gene, text: raw.text.trim(), source });
}

/** Deterministic relevance score for retrieval. Higher is better. */
export function scoreEntry(entry, query) {
  if (!entry || typeof entry !== 'object') return 0;
  const q = query && typeof query === 'object' ? query : {};
  let score = 0;
  const ruleFiltered = q.ruleId !== undefined && q.ruleId !== null;
  const ruleMatched = ruleFiltered ? normalizeRuleId(q.ruleId) === entry.ruleId : null;
  // A selected rule is a strict partition: entries of other rules never enter
  // the prompt, even when their gene matches the query.
  if (ruleMatched === false) return 0;
  if (ruleMatched === true) score += 100;
  const qGene = q.gene === undefined || q.gene === null ? null : normalizeGene(q.gene);
  if (qGene && entry.gene === qGene) score += 50;
  // A gene-less entry is a fallback for the selected rule only.
  else if (qGene && entry.gene === null) score += 5;
  if (q.kind && entry.kind === q.kind) score += 20;
  return score;
}

/** Retrieve entries for a query, sorted deterministically. */
export function retrieve(entries, query, limit = 20) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (!Number.isInteger(limit) || limit < 0) {
    throw new TypeError('limit must be a non-negative integer');
  }
  const scored = [];
  for (const entry of entries) {
    const score = scoreEntry(entry, query);
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.entry.ruleId !== b.entry.ruleId) return a.entry.ruleId < b.entry.ruleId ? -1 : 1;
    if (a.entry.kind !== b.entry.kind) return a.entry.kind < b.entry.kind ? -1 : 1;
    return a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0;
  });
  return scored.slice(0, limit).map((s) => s.entry);
}

/** Render retrieved entries plus literature snippets into a bounded prompt block. */
export function renderContext({ entries, literature, maxTotalChars = MAX_TOTAL_CHARS } = {}) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (!Number.isInteger(maxTotalChars) || maxTotalChars <= 0) {
    throw new TypeError('maxTotalChars must be a positive integer');
  }
  const lines = [];
  lines.push('Rule-specific curated knowledge (restructured ACMG/ClinGen recommendations and curated gene-disease/phenotype associations).');
  lines.push('Use only as reference evidence; do not infer patient genotype without a performed genetic test.');
  for (const entry of entries) {
    const head = `- [${entry.ruleId}][${entry.kind}]${entry.gene ? ` gene=${entry.gene}` : ''}${entry.source ? ` source=${entry.source}` : ''}`;
    const body = entry.text.length > MAX_SNIPPET_CHARS ? `${entry.text.slice(0, MAX_SNIPPET_CHARS)}…` : entry.text;
    lines.push(head);
    lines.push(`  ${body}`);
  }
  if (Array.isArray(literature) && literature.length > 0) {
    lines.push('Literature excerpts supplied for this classification request:');
    for (const doc of literature) {
      if (!doc || typeof doc !== 'object') continue;
      const label = isNonEmptyString(doc.label) ? doc.label.trim() : 'document';
      const text = isNonEmptyString(doc.text) ? doc.text.trim() : '';
      if (!text) continue;
      const body = text.length > MAX_SNIPPET_CHARS ? `${text.slice(0, MAX_SNIPPET_CHARS)}…` : text;
      lines.push(`- ${label}`);
      lines.push(`  ${body}`);
    }
  }
  let out = lines.join('\n');
  if (out.length > maxTotalChars) {
    out = `${out.slice(0, maxTotalChars)}\n[truncated]`;
  }
  return out;
}

/** In-memory knowledge base with deterministic ordering. */
export function createKnowledgeBase(initial = []) {
  if (!Array.isArray(initial)) throw new TypeError('initial must be an array');
  const byId = new Map();
  for (const raw of initial) {
    const entry = normalizeEntry(raw);
    byId.set(entry.id, entry);
  }
  return {
    upsert(raw) {
      const entry = normalizeEntry(raw);
      byId.set(entry.id, entry);
      return entry;
    },
    remove(id) {
      if (!isNonEmptyString(id)) throw new TypeError('id must be a non-empty string');
      return byId.delete(id.trim());
    },
    all() {
      return [...byId.values()].sort((a, b) => {
        if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
        if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    },
    size() {
      return byId.size;
    },
    query(q, limit) {
      return retrieve(this.all(), q, limit);
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required');
  }
  const cfg = config && typeof config === 'object' ? config : {};
  const kb = createKnowledgeBase(Array.isArray(cfg.entries) ? cfg.entries : []);
  const state = {
    query: normalizeQuery(cfg.query),
    literature: Array.isArray(cfg.literature) ? cfg.literature.slice() : [],
    maxTotalChars: Number.isInteger(cfg.maxTotalChars) && cfg.maxTotalChars > 0 ? cfg.maxTotalChars : MAX_TOTAL_CHARS,
  };

  const service = {
    upsert(raw) {
      return kb.upsert(raw);
    },
    remove(id) {
      return kb.remove(id);
    },
    list() {
      return kb.all();
    },
    size() {
      return kb.size();
    },
    setQuery(q) {
      // Normalize first, then commit: a rejected query leaves the selection intact.
      const next = normalizeQuery(q);
      state.query = next;
      return { ...next };
    },
    getQuery() {
      return { ...state.query };
    },
    setLiterature(docs) {
      if (docs !== undefined && docs !== null && !Array.isArray(docs)) {
        throw new TypeError('literature must be an array');
      }
      state.literature = Array.isArray(docs) ? docs.slice() : [];
      return state.literature.length;
    },
    retrieve(limit = 20) {
      return kb.query(state.query, limit);
    },
    render() {
      const entries = kb.query(state.query, 20);
      return renderContext({ entries, literature: state.literature, maxTotalChars: state.maxTotalChars });
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    // Curated knowledge and literature are opaque text, not prompt templates.
    interpolate: false,
    text: () => service.render(),
  });

  return service;
}

export default { name, inject, apply };