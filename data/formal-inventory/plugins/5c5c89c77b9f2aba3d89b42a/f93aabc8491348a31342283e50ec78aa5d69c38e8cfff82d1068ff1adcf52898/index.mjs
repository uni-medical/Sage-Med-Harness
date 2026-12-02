// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

const PREFIX = 'biochatter-ctx';
const STAGES = ['entity', 'relationship', 'property'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

// ---------------------------------------------------------------------------
// Deterministic token estimate: no model, no external tokenizer.
// Approximate: 1 token per 4 UTF-8 bytes, minimum 1 for non-empty text.
// ---------------------------------------------------------------------------
export function estimateTokens(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (text.length === 0) return 0;
  const bytes = Buffer.byteLength(text, 'utf8');
  return Math.max(1, Math.ceil(bytes / 4));
}

// ---------------------------------------------------------------------------
// Schema normalisation + presence filtering
// ---------------------------------------------------------------------------

// Normalise a BioCypher-like schema object into a flat list of entries.
// Accepts either { entities: {...}, relationships: {...} } or a flat map of
// { name: { represented_as|is_relationship, present_in_knowledge_graph, ... } }.
export function normaliseSchema(schema) {
  if (!isPlainObject(schema)) throw new TypeError('schema must be an object');
  const out = [];
  const push = (name, def, kindHint) => {
    if (!isPlainObject(def)) return;
    const isRel =
      def.is_relationship === true ||
      def.represented_as === 'edge' ||
      kindHint === 'relationship';
    const kind = isRel ? 'relationship' : 'entity';
    const present =
      def.present_in_knowledge_graph === undefined
        ? true
        : def.present_in_knowledge_graph === true;
    const props = isPlainObject(def.properties) ? Object.keys(def.properties) : [];
    const source = typeof def.source === 'string' ? def.source : null;
    const target = typeof def.target === 'string' ? def.target : null;
    out.push({
      name,
      kind,
      present,
      properties: props,
      source,
      target,
      label: typeof def.input_label === 'string' ? def.input_label : name,
    });
  };
  if (isPlainObject(schema.entities) || isPlainObject(schema.relationships)) {
    if (isPlainObject(schema.entities)) {
      for (const [n, d] of Object.entries(schema.entities)) push(n, d, 'entity');
    }
    if (isPlainObject(schema.relationships)) {
      for (const [n, d] of Object.entries(schema.relationships)) push(n, d, 'relationship');
    }
  } else {
    for (const [n, d] of Object.entries(schema)) push(n, d, undefined);
  }
  return out;
}

// Filter schema entries to those actually present in the data source.
// `actual` is an optional object { entities: string[], relationships: string[] }
// or a flat string[] of names. When provided, an entry must also appear there.
export function filterPresent(entries, actual) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  let actualEntities = null;
  let actualRels = null;
  if (actual !== undefined && actual !== null) {
    if (Array.isArray(actual)) {
      actualEntities = new Set(actual);
      actualRels = new Set(actual);
    } else if (isPlainObject(actual)) {
      if (actual.entities !== undefined) {
        if (!Array.isArray(actual.entities)) throw new TypeError('actual.entities must be an array');
        actualEntities = new Set(actual.entities);
      }
      if (actual.relationships !== undefined) {
        if (!Array.isArray(actual.relationships)) {
          throw new TypeError('actual.relationships must be an array');
        }
        actualRels = new Set(actual.relationships);
      }
    } else {
      throw new TypeError('actual must be an array or object');
    }
  }
  return entries.filter((e) => {
    if (!e.present) return false;
    if (e.kind === 'entity' && actualEntities) return actualEntities.has(e.name);
    if (e.kind === 'relationship' && actualRels) return actualRels.has(e.name);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Stage planning
// ---------------------------------------------------------------------------

// Build the three-stage plan. Each stage carries only the entries relevant to
// that stage, and relationships are restricted to those touching the entities
// selected in the previous stage (when a selection is supplied).
//
// options: { selectedEntities?: string[], selectedRelationships?: string[],
//            tokenBudget?: number }
export function planStages(schema, actual, options = {}) {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  const selectedEntities = options.selectedEntities ?? [];
  const selectedRelationships = options.selectedRelationships ?? [];
  if (!Array.isArray(selectedEntities)) throw new TypeError('selectedEntities must be an array');
  if (!Array.isArray(selectedRelationships)) {
    throw new TypeError('selectedRelationships must be an array');
  }
  const tokenBudget = options.tokenBudget ?? null;
  if (tokenBudget !== null) assertNonNegativeInt(tokenBudget, 'tokenBudget');

  const present = filterPresent(normaliseSchema(schema), actual);
  const entities = present.filter((e) => e.kind === 'entity');
  const rels = present.filter((e) => e.kind === 'relationship');

  const entitySet = new Set(selectedEntities);
  const relSet = new Set(selectedRelationships);

  const stageEntity = entities.map((e) => ({ name: e.name, label: e.label }));

  const stageRel = rels
    .filter((r) => {
      if (entitySet.size === 0) return true;
      const s = r.source;
      const t = r.target;
      if (s === null || t === null) return true;
      return entitySet.has(s) || entitySet.has(t);
    })
    .map((r) => ({ name: r.name, label: r.label, source: r.source, target: r.target }));

  const relNames = new Set(stageRel.map((r) => r.name));
  const stageProp = [];
  for (const e of entities) {
    if (entitySet.size > 0 && !entitySet.has(e.name)) continue;
    if (e.properties.length > 0) {
      stageProp.push({ owner: e.name, kind: 'entity', properties: [...e.properties] });
    }
  }
  for (const r of rels) {
    if (!relNames.has(r.name)) continue;
    if (relSet.size > 0 && !relSet.has(r.name)) continue;
    if (r.properties.length > 0) {
      stageProp.push({ owner: r.name, kind: 'relationship', properties: [...r.properties] });
    }
  }

  const stages = [
    { stage: 'entity', items: stageEntity },
    { stage: 'relationship', items: stageRel },
    { stage: 'property', items: stageProp },
  ];

  if (tokenBudget !== null) {
    for (const s of stages) {
      const kept = [];
      let used = 0;
      for (const item of s.items) {
        const cost = estimateTokens(JSON.stringify(item));
        if (used + cost > tokenBudget) break;
        used += cost;
        kept.push(item);
      }
      s.truncated = kept.length < s.items.length;
      s.items = kept;
      s.tokens = used;
    }
  }

  return {
    stages,
    dropped: normaliseSchema(schema).filter((e) => !present.some((p) => p.name === e.name && p.kind === e.kind)),
  };
}

// Render a single stage as a prompt fragment. Deterministic ordering.
export function renderStage(stage) {
  if (!isPlainObject(stage)) throw new TypeError('stage must be an object');
  if (!STAGES.includes(stage.stage)) throw new TypeError('unknown stage');
  if (!Array.isArray(stage.items)) throw new TypeError('stage.items must be an array');
  const lines = [];
  if (stage.stage === 'entity') {
    lines.push('Available entity types (select only those needed):');
    for (const it of stage.items) lines.push(`- ${it.name} (label: ${it.label})`);
  } else if (stage.stage === 'relationship') {
    lines.push('Available relationships (restricted to selected entities):');
    for (const it of stage.items) {
      lines.push(`- ${it.name}: ${it.source ?? '?'} -> ${it.target ?? '?'}`);
    }
  } else {
    lines.push('Available properties (restricted to selected entities/relationships):');
    for (const it of stage.items) {
      lines.push(`- ${it.owner} [${it.kind}]: ${it.properties.join(', ')}`);
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Deterministic retrieval (no model, no network)
// ---------------------------------------------------------------------------

function tokenize(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((t) => t.length > 0);
}

function charNgrams(text, n = 3) {
  const s = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const grams = [];
  for (let i = 0; i + n <= s.length; i += 1) grams.push(s.slice(i, i + n));
  return grams;
}

// Score a document against a query using a deterministic blend of word
// overlap (Jaccard-like) and character trigram overlap. Range [0, 1].
export function scoreDocument(query, docText) {
  assertNonEmptyString(query, 'query');
  if (typeof docText !== 'string') throw new TypeError('docText must be a string');
  const qWords = new Set(tokenize(query));
  const dWords = new Set(tokenize(docText));
  let wordScore = 0;
  if (qWords.size > 0 && dWords.size > 0) {
    let inter = 0;
    for (const w of qWords) if (dWords.has(w)) inter += 1;
    wordScore = inter / qWords.size;
  }
  const qGrams = new Set(charNgrams(query));
  const dGrams = new Set(charNgrams(docText));
  let gramScore = 0;
  if (qGrams.size > 0 && dGrams.size > 0) {
    let inter = 0;
    for (const g of qGrams) if (dGrams.has(g)) inter += 1;
    gramScore = inter / qGrams.size;
  }
  return 0.5 * wordScore + 0.5 * gramScore;
}

// Retrieve top-k documents. `docs` is an array of { id, text } or strings.
// Returns [{ id, text, score }] sorted by score desc, then id asc (stable).
export function retrieve(query, docs, k = 3) {
  assertNonEmptyString(query, 'query');
  if (!Array.isArray(docs)) throw new TypeError('docs must be an array');
  assertNonNegativeInt(k, 'k');
  const normalised = docs.map((d, i) => {
    if (typeof d === 'string') return { id: `doc-${i}`, text: d };
    if (isPlainObject(d) && typeof d.text === 'string') {
      return { id: typeof d.id === 'string' ? d.id : `doc-${i}`, text: d.text };
    }
    throw new TypeError('each doc must be a string or { id, text }');
  });
  const scored = normalised.map((d) => ({
    id: d.id,
    text: d.text,
    score: scoreDocument(query, d.text),
  }));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return scored.slice(0, k);
}

// Render retrieved fragments into a prompt block with citation instructions.
export function renderRetrieval(query, fragments) {
  assertNonEmptyString(query, 'query');
  if (!Array.isArray(fragments)) throw new TypeError('fragments must be an array');
  const lines = [];
  lines.push('Retrieved text fragments (semantic retrieval over the provided corpus):');
  if (fragments.length === 0) {
    lines.push('(no fragments retrieved)');
  } else {
    fragments.forEach((f, i) => {
      lines.push(`[${i + 1}] (id=${f.id}, score=${f.score.toFixed(4)}) ${f.text}`);
    });
  }
  lines.push('');
  lines.push('Instructions:');
  lines.push('- Cite fragments by their bracketed number when using their content.');
  lines.push('- If the fragments do not cover the question, state explicitly that the provided text does not contain the information.');
  lines.push('- Do not present information absent from the fragments as if it were retrieved.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export const name = 'biochatter-context-memory';
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const sp = ctx.systemPrompt;
  if (!sp || typeof sp.context !== 'function') {
    throw new Error('systemPrompt.context is required');
  }

  const state = {
    schema: null,
    actual: null,
    selectedEntities: [],
    selectedRelationships: [],
    tokenBudget: null,
    query: '',
    docs: [],
    k: 3,
    lastPlan: null,
    lastFragments: [],
  };

  const service = {
    setSchema(schema, actual = null) {
      state.schema = schema;
      state.actual = actual;
      state.lastPlan = null;
    },
    selectEntities(names) {
      if (!Array.isArray(names)) throw new TypeError('names must be an array');
      state.selectedEntities = [...names];
      state.lastPlan = null;
    },
    selectRelationships(names) {
      if (!Array.isArray(names)) throw new TypeError('names must be an array');
      state.selectedRelationships = [...names];
      state.lastPlan = null;
    },
    setTokenBudget(n) {
      if (n !== null) assertNonNegativeInt(n, 'tokenBudget');
      state.tokenBudget = n;
      state.lastPlan = null;
    },
    setCorpus(docs, k = 3) {
      if (!Array.isArray(docs)) throw new TypeError('docs must be an array');
      assertNonNegativeInt(k, 'k');
      state.docs = docs;
      state.k = k;
      state.lastFragments = [];
    },
    setQuery(q) {
      assertNonEmptyString(q, 'query');
      state.query = q;
      state.lastFragments = [];
    },
    plan() {
      if (state.schema === null) return null;
      const plan = planStages(state.schema, state.actual, {
        selectedEntities: state.selectedEntities,
        selectedRelationships: state.selectedRelationships,
        tokenBudget: state.tokenBudget,
      });
      state.lastPlan = plan;
      return plan;
    },
    retrieveNow() {
      if (state.query === '' || state.docs.length === 0) {
        state.lastFragments = [];
        return [];
      }
      const frags = retrieve(state.query, state.docs, state.k);
      state.lastFragments = frags;
      return frags;
    },
    snapshot() {
      return {
        hasSchema: state.schema !== null,
        selectedEntities: [...state.selectedEntities],
        selectedRelationships: [...state.selectedRelationships],
        query: state.query,
        docCount: state.docs.length,
        lastFragments: state.lastFragments.map((f) => ({ id: f.id, score: f.score })),
      };
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  sp.context({
    name: `${PREFIX}-schema-stages`,
    order: 40,
    text: () => {
      if (state.schema === null) return '';
      const plan = state.lastPlan ?? service.plan();
      if (!plan) return '';
      const parts = [];
      parts.push('Structured schema context (staged, token-budgeted):');
      for (const stage of plan.stages) {
        parts.push('');
        parts.push(`## Stage: ${stage.stage}`);
        parts.push(renderStage(stage));
      }
      if (plan.dropped.length > 0) {
        parts.push('');
        parts.push(
          `Excluded from context (declared in schema but absent from the data source): ${plan.dropped
            .map((d) => d.name)
            .join(', ')}`,
        );
      }
      return parts.join('\n');
    },
  });

  sp.context({
    name: `${PREFIX}-retrieval`,
    order: 41,
    text: () => {
      if (state.query === '' || state.docs.length === 0) return '';
      const frags = state.lastFragments.length > 0 ? state.lastFragments : service.retrieveNow();
      return renderRetrieval(state.query, frags);
    },
  });

  return service;
}
