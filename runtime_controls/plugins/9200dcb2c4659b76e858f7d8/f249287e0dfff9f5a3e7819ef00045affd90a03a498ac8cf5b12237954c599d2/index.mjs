// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'autodna-task-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'autodnaTaskMemory';

/** Method surface the published service must expose; used to recognise an applied instance. */
const SERVICE_METHODS = Object.freeze([
  'archiveProcedure',
  'listProcedures',
  'getProcedure',
  'retrieve',
  'setResource',
  'releaseResource',
  'listResources',
  'availableResources',
  'addLiterature',
  'listLiterature',
  'clearLiterature',
]);

function isTaskMemory(value) {
  return !!value && typeof value === 'object' && SERVICE_METHODS.every((method) => typeof value[method] === 'function');
}

/**
 * Read the service already published in the surrounding scope without applying
 * the plugin again.
 *
 * The host validates an imported Entry inside a profile that has already
 * mounted the plugin, and the same is true when a caller re-runs apply on an
 * agent context. Registering `${PREFIX}.knowledge` twice is rejected by the
 * host as a duplicate named prompt section, so a second apply must reuse the
 * live instance instead of rebuilding it.
 */
function publishedMemory(ctx) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const existing = ctx.reflect.get(PREFIX);
      if (isTaskMemory(existing)) return existing;
    }
  } catch {
    // A context without a readable service registry (unit-test fake) falls through to a fresh apply.
  }
  return null;
}

function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
    .filter((t) => t.length > 0);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function normalizeTags(tags) {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags)) throw new TypeError('tags must be an array of strings');
  const out = [];
  for (const t of tags) {
    if (typeof t !== 'string') throw new TypeError('tags must be an array of strings');
    const v = t.trim().toLowerCase();
    if (v.length > 0 && !out.includes(v)) out.push(v);
  }
  return out;
}

function normalizeParams(params) {
  if (params === undefined || params === null) return {};
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new TypeError('params must be a plain object');
  }
  const out = {};
  for (const key of Object.keys(params).sort()) {
    const v = params[key];
    if (v === undefined) continue;
    if (typeof v === 'number' && !Number.isFinite(v)) {
      throw new TypeError(`param ${key} must be a finite number`);
    }
    out[key] = v;
  }
  return out;
}

/**
 * 确定性相似度：词元 Jaccard 重叠 + 标签命中加权。
 * 不依赖模型、不依赖随机数，同一输入恒得同一分数。
 */
export function similarityScore(queryTokens, entryTokens, queryTags, entryTags) {
  const qs = new Set(queryTokens);
  const es = new Set(entryTokens);
  let inter = 0;
  for (const t of qs) if (es.has(t)) inter += 1;
  const union = qs.size + es.size - inter;
  const jaccard = union === 0 ? 0 : inter / union;

  const qt = new Set(queryTags);
  const et = new Set(entryTags);
  let tagHits = 0;
  for (const t of qt) if (et.has(t)) tagHits += 1;
  const tagScore = qt.size === 0 ? 0 : tagHits / qt.size;

  const score = 0.7 * jaccard + 0.3 * tagScore;
  return Math.round(score * 1e6) / 1e6;
}

export function createTaskMemory(options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : 200;
  const entries = new Map();
  const resources = new Map();
  const literature = [];
  let literatureSeq = 0;

  function archiveProcedure(input) {
    if (!input || typeof input !== 'object') throw new TypeError('procedure must be an object');
    assertNonEmptyString(input.name, 'procedure.name');
    const params = normalizeParams(input.params);
    const tags = normalizeTags(input.tags);
    const code = input.code === undefined || input.code === null ? '' : input.code;
    if (typeof code !== 'string') throw new TypeError('procedure.code must be a string');
    const successRate = input.successRate === undefined ? null : input.successRate;
    if (successRate !== null && (typeof successRate !== 'number' || !Number.isFinite(successRate) || successRate < 0 || successRate > 1)) {
      throw new TypeError('procedure.successRate must be null or a number in [0,1]');
    }
    const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : `${PREFIX}-proc-${randomUUID()}`;
    const record = {
      id,
      name: input.name.trim(),
      params,
      code,
      tags,
      successRate,
      tokens: tokenize(`${input.name} ${tags.join(' ')} ${Object.keys(params).join(' ')}`),
      archivedAt: typeof input.archivedAt === 'string' ? input.archivedAt : new Date(0).toISOString(),
    };
    entries.set(id, record);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      entries.delete(oldest);
    }
    return { ...record, params: { ...record.params }, tags: [...record.tags], tokens: [...record.tokens] };
  }

  function listProcedures() {
    return [...entries.values()].map((e) => ({
      id: e.id,
      name: e.name,
      params: { ...e.params },
      tags: [...e.tags],
      successRate: e.successRate,
    }));
  }

  function getProcedure(id) {
    const e = entries.get(id);
    if (!e) return null;
    return { ...e, params: { ...e.params }, tags: [...e.tags], tokens: [...e.tokens] };
  }

  function retrieve(query, opts = {}) {
    if (!query || typeof query !== 'object') throw new TypeError('query must be an object');
    assertNonEmptyString(query.text, 'query.text');
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 3;
    const minScore = typeof opts.minScore === 'number' && Number.isFinite(opts.minScore) ? opts.minScore : 0;
    const qTokens = tokenize(query.text);
    const qTags = normalizeTags(query.tags);
    const scored = [];
    for (const e of entries.values()) {
      const score = similarityScore(qTokens, e.tokens, qTags, e.tags);
      if (score >= minScore) scored.push({ entry: e, score });
    }
    scored.sort((a, b) => (b.score - a.score) || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0));
    return scored.slice(0, limit).map(({ entry, score }) => ({
      id: entry.id,
      name: entry.name,
      params: { ...entry.params },
      code: entry.code,
      tags: [...entry.tags],
      successRate: entry.successRate,
      score,
    }));
  }

  function setResource(resourceId, state) {
    assertNonEmptyString(resourceId, 'resourceId');
    if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
    const status = state.status;
    if (status !== 'available' && status !== 'busy' && status !== 'offline') {
      throw new TypeError('state.status must be available|busy|offline');
    }
    const holder = state.holder === undefined || state.holder === null ? null : state.holder;
    if (holder !== null && typeof holder !== 'string') throw new TypeError('state.holder must be a string or null');
    const record = { resourceId, status, holder, updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : new Date(0).toISOString() };
    resources.set(resourceId, record);
    return { ...record };
  }

  function releaseResource(resourceId) {
    assertNonEmptyString(resourceId, 'resourceId');
    const cur = resources.get(resourceId);
    if (!cur) return null;
    const next = { ...cur, status: 'available', holder: null };
    resources.set(resourceId, next);
    return { ...next };
  }

  function listResources() {
    return [...resources.values()].map((r) => ({ ...r }));
  }

  function availableResources() {
    return listResources().filter((r) => r.status === 'available');
  }

  function addLiterature(input) {
    if (!input || typeof input !== 'object') throw new TypeError('literature must be an object');
    assertNonEmptyString(input.text, 'literature.text');
    const source = input.source === undefined || input.source === null ? '' : input.source;
    if (typeof source !== 'string') throw new TypeError('literature.source must be a string');
    literatureSeq += 1;
    const record = { id: `${PREFIX}-lit-${literatureSeq}`, text: input.text.trim(), source };
    literature.push(record);
    return { ...record };
  }

  function listLiterature() {
    return literature.map((l) => ({ ...l }));
  }

  function clearLiterature() {
    const n = literature.length;
    literature.length = 0;
    return n;
  }

  function renderKnowledgeSection() {
    const lines = [];
    lines.push('Archived validated procedures (reuse directly when applicable):');
    const procs = listProcedures();
    if (procs.length === 0) {
      lines.push('- (none archived yet)');
    } else {
      for (const p of procs) {
        const paramText = Object.keys(p.params).length === 0
          ? 'no params'
          : Object.keys(p.params).map((k) => `${k}=${JSON.stringify(p.params[k])}`).join(', ');
        const rate = p.successRate === null ? 'n/a' : p.successRate.toFixed(3);
        lines.push(`- ${p.name} [${p.id}] params: ${paramText}; successRate: ${rate}; tags: ${p.tags.join(',') || 'none'}`);
      }
    }
    return lines.join('\n');
  }

  function renderResourceSection() {
    const lines = ['Instrument resource status (scheduling context):'];
    const rs = listResources();
    if (rs.length === 0) {
      lines.push('- (no resources registered)');
    } else {
      for (const r of rs) {
        lines.push(`- ${r.resourceId}: ${r.status}${r.holder ? ` (held by ${r.holder})` : ''}`);
      }
    }
    return lines.join('\n');
  }

  function renderLiteratureSection() {
    const lines = ['Retrieved literature context (temporary):'];
    if (literature.length === 0) {
      lines.push('- (no literature retrieved)');
    } else {
      for (const l of literature) {
        lines.push(`- [${l.id}]${l.source ? ` (${l.source})` : ''} ${l.text}`);
      }
    }
    return lines.join('\n');
  }

  return {
    archiveProcedure,
    listProcedures,
    getProcedure,
    retrieve,
    setResource,
    releaseResource,
    listResources,
    availableResources,
    addLiterature,
    listLiterature,
    clearLiterature,
    renderKnowledgeSection,
    renderResourceSection,
    renderLiteratureSection,
  };
}

/**
 * Mount the task memory on a real DSH context.
 *
 * The knowledge base is published twice on purpose, because the host has two
 * model-visible channels with different lifetimes:
 *  - a prompt section, rendered into the cached system prompt;
 *  - a runtime context, which is the only channel the host materializes into
 *    the per-step `runtime-context` snapshot, so a resource lease or a fresh
 *    literature snippet can supersede an earlier snapshot.
 * The archived procedure list belongs in both: it is durable knowledge (the
 * system prompt) that must also stay visible in the snapshot after resource or
 * literature changes. Both contributions call the same renderer, so every
 * assemble and every snapshot refresh reads the current state.
 *
 * Registration is idempotent per scope: when the service is already published,
 * apply returns that instance and registers nothing, which keeps a second
 * apply (for example the bundled verification path in an already-mounted
 * profile) from colliding on the same named section.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  if (typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required');
  }

  const existing = publishedMemory(ctx);
  if (existing) return existing;

  const memory = createTaskMemory(config || {});
  const knowledgeText = () => memory.renderKnowledgeSection();

  // `interpolate: false` everywhere: archived names/params/code and literature
  // text are caller data, so a literal `{{...}}` in them must not be parsed as
  // a prompt-variable reference (the host throws on unknown variables).
  ctx.systemPrompt.section({
    name: `${PREFIX}.knowledge`,
    order: 40,
    text: knowledgeText,
    interpolate: false,
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.knowledge`,
    order: 40,
    text: knowledgeText,
    interpolate: false,
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.resources`,
    order: 41,
    text: () => memory.renderResourceSection(),
    interpolate: false,
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.literature`,
    order: 42,
    text: () => memory.renderLiteratureSection(),
    interpolate: false,
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, memory);
  }

  return memory;
}
