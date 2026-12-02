// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'labos-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'labosMem';
const TEMPLATE_SECTION = `${PREFIX}:templateLibrary`;
const TOOL_SECTION = `${PREFIX}:toolOcean`;
const TEMPLATE_CONTEXT = `${PREFIX}:templateContext`;
const TOOL_CONTEXT = `${PREFIX}:toolContext`;

const TOOL_KINDS = new Set(['tool', 'code', 'database', 'api']);
const TOOL_STATES = new Set(['candidate', 'tested', 'integrated', 'rejected']);

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeTags(tags) {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags)) throw new TypeError('tags must be an array of strings');
  const out = [];
  for (const t of tags) {
    if (typeof t !== 'string') throw new TypeError('tags must be an array of strings');
    const v = t.trim().toLowerCase();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

function normalizeSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new TypeError('steps must be a non-empty array of strings');
  }
  return steps.map((s, i) => assertNonEmptyString(s, `steps[${i}]`));
}

function tokenize(text) {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
    .filter((w) => w.length > 1);
}

function overlapScore(queryTokens, haystackTokens) {
  if (queryTokens.length === 0) return 0;
  const set = new Set(haystackTokens);
  let hit = 0;
  for (const q of queryTokens) if (set.has(q)) hit += 1;
  return hit / queryTokens.length;
}

function createTemplateLibrary() {
  const bySignature = new Map();

  function register(input) {
    if (!input || typeof input !== 'object') throw new TypeError('template input required');
    const signature = assertNonEmptyString(input.signature, 'signature');
    const title = assertNonEmptyString(input.title, 'title');
    const steps = normalizeSteps(input.steps);
    const tags = normalizeTags(input.tags);
    const now = Date.now();
    const existing = bySignature.get(signature);
    const record = {
      id: existing ? existing.id : randomUUID(),
      signature,
      title,
      steps,
      tags,
      version: existing ? existing.version + 1 : 1,
      hits: existing ? existing.hits : 0,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    bySignature.set(signature, record);
    return { ...record, steps: [...record.steps], tags: [...record.tags] };
  }

  function get(signature) {
    const rec = bySignature.get(signature);
    if (!rec) return null;
    return { ...rec, steps: [...rec.steps], tags: [...rec.tags] };
  }

  function list() {
    return [...bySignature.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((r) => ({ ...r, steps: [...r.steps], tags: [...r.tags] }));
  }

  function search(query, options = {}) {
    const q = assertNonEmptyString(query, 'query');
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 5;
    const requiredTags = normalizeTags(options.tags);
    const qTokens = tokenize(q);
    const scored = [];
    for (const rec of bySignature.values()) {
      if (requiredTags.length > 0 && !requiredTags.every((t) => rec.tags.includes(t))) continue;
      const hay = tokenize(`${rec.title} ${rec.signature} ${rec.steps.join(' ')} ${rec.tags.join(' ')}`);
      const score = overlapScore(qTokens, hay);
      if (score > 0) scored.push({ rec, score });
    }
    scored.sort((a, b) => b.score - a.score || b.rec.hits - a.rec.hits || b.rec.updatedAt - a.rec.updatedAt);
    return scored.slice(0, limit).map(({ rec, score }) => ({
      ...rec,
      steps: [...rec.steps],
      tags: [...rec.tags],
      score: Number(score.toFixed(4)),
    }));
  }

  function recordHit(signature) {
    const rec = bySignature.get(signature);
    if (!rec) return null;
    rec.hits += 1;
    rec.updatedAt = Date.now();
    return { ...rec, steps: [...rec.steps], tags: [...rec.tags] };
  }

  function remove(signature) {
    return bySignature.delete(signature);
  }

  function size() {
    return bySignature.size;
  }

  return { register, get, list, search, recordHit, remove, size };
}

function createToolOcean() {
  const byId = new Map();

  function register(input) {
    if (!input || typeof input !== 'object') throw new TypeError('tool input required');
    const toolName = assertNonEmptyString(input.name, 'name');
    const kind = assertNonEmptyString(input.kind, 'kind').toLowerCase();
    if (!TOOL_KINDS.has(kind)) {
      throw new TypeError(`kind must be one of ${[...TOOL_KINDS].join(', ')}`);
    }
    const capabilities = normalizeTags(input.capabilities);
    const description = input.description === undefined ? '' : String(input.description);
    const state = input.state === undefined ? 'candidate' : String(input.state).toLowerCase();
    if (!TOOL_STATES.has(state)) {
      throw new TypeError(`state must be one of ${[...TOOL_STATES].join(', ')}`);
    }
    const now = Date.now();
    const id = randomUUID();
    const record = {
      id,
      name: toolName,
      kind,
      capabilities,
      description,
      state,
      uses: 0,
      createdAt: now,
      updatedAt: now,
    };
    byId.set(id, record);
    return { ...record, capabilities: [...record.capabilities] };
  }

  function get(id) {
    const rec = byId.get(id);
    if (!rec) return null;
    return { ...rec, capabilities: [...rec.capabilities] };
  }

  function list(filter = {}) {
    const kind = filter.kind === undefined ? null : String(filter.kind).toLowerCase();
    if (kind !== null && !TOOL_KINDS.has(kind)) {
      throw new TypeError(`kind must be one of ${[...TOOL_KINDS].join(', ')}`);
    }
    const state = filter.state === undefined ? null : String(filter.state).toLowerCase();
    if (state !== null && !TOOL_STATES.has(state)) {
      throw new TypeError(`state must be one of ${[...TOOL_STATES].join(', ')}`);
    }
    return [...byId.values()]
      .filter((r) => (kind === null || r.kind === kind) && (state === null || r.state === state))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((r) => ({ ...r, capabilities: [...r.capabilities] }));
  }

  function search(query, options = {}) {
    const q = assertNonEmptyString(query, 'query');
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 5;
    const kind = options.kind === undefined ? null : String(options.kind).toLowerCase();
    if (kind !== null && !TOOL_KINDS.has(kind)) {
      throw new TypeError(`kind must be one of ${[...TOOL_KINDS].join(', ')}`);
    }
    const qTokens = tokenize(q);
    const scored = [];
    for (const rec of byId.values()) {
      if (kind !== null && rec.kind !== kind) continue;
      if (rec.state === 'rejected') continue;
      const hay = tokenize(`${rec.name} ${rec.kind} ${rec.description} ${rec.capabilities.join(' ')}`);
      const score = overlapScore(qTokens, hay);
      if (score > 0) scored.push({ rec, score });
    }
    scored.sort((a, b) => b.score - a.score || b.rec.uses - a.rec.uses || b.rec.updatedAt - a.rec.updatedAt);
    return scored.slice(0, limit).map(({ rec, score }) => ({
      ...rec,
      capabilities: [...rec.capabilities],
      score: Number(score.toFixed(4)),
    }));
  }

  function setState(id, state) {
    const rec = byId.get(id);
    if (!rec) return null;
    const next = assertNonEmptyString(state, 'state').toLowerCase();
    if (!TOOL_STATES.has(next)) {
      throw new TypeError(`state must be one of ${[...TOOL_STATES].join(', ')}`);
    }
    rec.state = next;
    rec.updatedAt = Date.now();
    return { ...rec, capabilities: [...rec.capabilities] };
  }

  function recordUse(id) {
    const rec = byId.get(id);
    if (!rec) return null;
    rec.uses += 1;
    rec.updatedAt = Date.now();
    return { ...rec, capabilities: [...rec.capabilities] };
  }

  function remove(id) {
    return byId.delete(id);
  }

  function size() {
    return byId.size;
  }

  return { register, get, list, search, setState, recordUse, remove, size };
}

function renderTemplateSection(lib) {
  const items = lib.list().slice(0, 8);
  if (items.length === 0) {
    return 'Template Library: empty. No successful reasoning workflow templates recorded yet.';
  }
  const lines = items.map(
    (t) => `- [${t.signature}] ${t.title} (v${t.version}, hits=${t.hits}, tags=${t.tags.join('|') || 'none'})`,
  );
  return `Template Library (${lib.size()} templates, most recent first):\n${lines.join('\n')}`;
}

function renderToolSection(ocean) {
  const items = ocean.list().filter((t) => t.state !== 'rejected').slice(0, 8);
  if (items.length === 0) {
    return 'Tool Ocean: empty. No analytical tools, databases, or APIs registered yet.';
  }
  const lines = items.map(
    (t) => `- ${t.name} [${t.kind}/${t.state}] uses=${t.uses} caps=${t.capabilities.join('|') || 'none'}`,
  );
  return `Tool Ocean (${ocean.size()} entries, most recent first):\n${lines.join('\n')}`;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }

  const templateLibrary = createTemplateLibrary();
  const toolOcean = createToolOcean();

  const maxTemplates = Number.isInteger(config.maxTemplates) && config.maxTemplates > 0 ? config.maxTemplates : 8;
  const maxTools = Number.isInteger(config.maxTools) && config.maxTools > 0 ? config.maxTools : 8;

  const service = {
    templateLibrary,
    toolOcean,
    renderTemplateSection: () => renderTemplateSection(templateLibrary, maxTemplates),
    renderToolSection: () => renderToolSection(toolOcean, maxTools),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  ctx.systemPrompt.section({
    name: TEMPLATE_SECTION,
    order: 900,
    text: () => renderTemplateSection(templateLibrary, maxTemplates),
  });

  ctx.systemPrompt.section({
    name: TOOL_SECTION,
    order: 901,
    text: () => renderToolSection(toolOcean, maxTools),
  });

  if (typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: TEMPLATE_CONTEXT,
      order: 900,
      text: () => renderTemplateSection(templateLibrary, maxTemplates),
    });
    ctx.systemPrompt.context({
      name: TOOL_CONTEXT,
      order: 901,
      text: () => renderToolSection(toolOcean, maxTools),
    });
  }

  return service;
}

export const __internals = { createTemplateLibrary, createToolOcean, tokenize, overlapScore };
