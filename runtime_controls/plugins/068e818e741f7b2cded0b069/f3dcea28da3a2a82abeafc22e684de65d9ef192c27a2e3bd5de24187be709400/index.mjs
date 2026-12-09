// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'stella-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'stella-memory';
const MAX_TEMPLATES = 64;
const MAX_TOOLS = 128;
const MAX_INJECTED = 3;

// ---------- pure logic ----------

const STOPWORDS = new Set([
  'the','a','an','of','and','or','to','in','for','with','on','by','is','are','be','as','at','from','that','this','it','its','we','our','can','will','using','use','into','than','then','not','no','but','if','so','such','which','who','what','when','how','all','any','each','more','most','other','some','these','those','was','were','has','have','had','do','does','did','also','may','should','could','would','about','between','across','over','under','after','before','during','via','per','up','out','one','two','three'
]);

export function tokenize(text) {
  if (typeof text !== 'string') return [];
  const raw = text.toLowerCase().match(/[a-z0-9]+/g);
  if (!raw) return [];
  const out = [];
  for (const t of raw) {
    if (t.length < 2) continue;
    if (STOPWORDS.has(t)) continue;
    out.push(t);
  }
  return out;
}

export function termSet(text) {
  return new Set(tokenize(text));
}

// Jaccard similarity over term sets; 0 when either side is empty.
export function similarity(a, b) {
  const sa = a instanceof Set ? a : termSet(a);
  const sb = b instanceof Set ? b : termSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function normalizeKey(text) {
  return tokenize(text).sort().join(' ');
}

function clampInt(v, lo, hi, dflt) {
  if (!Number.isInteger(v)) return dflt;
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

/**
 * Create an in-memory two-layer memory store.
 * options: { maxTemplates, maxTools, minSimilarity }
 */
export function createMemoryStore(options = {}) {
  const maxTemplates = clampInt(options.maxTemplates, 1, 4096, MAX_TEMPLATES);
  const maxTools = clampInt(options.maxTools, 1, 4096, MAX_TOOLS);
  const minSimilarity = typeof options.minSimilarity === 'number' && options.minSimilarity >= 0 && options.minSimilarity <= 1
    ? options.minSimilarity
    : 0.15;

  const templates = new Map(); // id -> record
  const tools = new Map(); // id -> record

  function evictOldest(map, limit) {
    while (map.size > limit) {
      let oldestId = null;
      let oldest = Infinity;
      for (const [id, rec] of map) {
        if (rec.lastUsedAt < oldest) { oldest = rec.lastUsedAt; oldestId = id; }
      }
      if (oldestId === null) break;
      map.delete(oldestId);
    }
  }

  function addTemplate(input) {
    if (!input || typeof input !== 'object') throw new TypeError('template input must be an object');
    const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
    if (!goal) throw new TypeError('template.goal must be a non-empty string');
    const steps = Array.isArray(input.steps) ? input.steps.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()) : [];
    if (steps.length === 0) throw new TypeError('template.steps must contain at least one non-empty string');
    const key = normalizeKey(goal);
    if (!key) throw new TypeError('template.goal has no usable terms');

    for (const rec of templates.values()) {
      if (rec.key === key) {
        rec.steps = steps;
        rec.terms = termSet(goal);
        rec.lastUsedAt = Date.now();
        rec.uses += 1;
        return { id: rec.id, deduped: true };
      }
    }

    const id = `${PREFIX}-tpl-${randomUUID()}`;
    const now = Date.now();
    templates.set(id, {
      id,
      goal,
      key,
      terms: termSet(goal),
      steps,
      createdAt: now,
      lastUsedAt: now,
      uses: 0,
    });
    evictOldest(templates, maxTemplates);
    return { id, deduped: false };
  }

  function addTool(input) {
    if (!input || typeof input !== 'object') throw new TypeError('tool input must be an object');
    const toolName = typeof input.name === 'string' ? input.name.trim() : '';
    if (!toolName) throw new TypeError('tool.name must be a non-empty string');
    const purpose = typeof input.purpose === 'string' ? input.purpose.trim() : '';
    if (!purpose) throw new TypeError('tool.purpose must be a non-empty string');
    const usage = typeof input.usage === 'string' ? input.usage.trim() : '';
    const verified = input.verified === true;

    // Key the registry by the same id returned to callers so markUsed(kind, id)
    // addresses the stored record; dedupe by name, not by map key.
    const existing = [...tools.values()].find(rec => rec.name === toolName);
    if (existing) {
      existing.purpose = purpose;
      existing.usage = usage;
      existing.verified = verified;
      existing.terms = termSet(`${toolName} ${purpose}`);
      existing.lastUsedAt = Date.now();
      existing.uses += 1;
      return { id: existing.id, deduped: true };
    }

    const id = `${PREFIX}-tool-${toolName}`;
    const now = Date.now();
    tools.set(id, {
      id,
      name: toolName,
      purpose,
      usage,
      verified,
      terms: termSet(`${toolName} ${purpose}`),
      createdAt: now,
      lastUsedAt: now,
      uses: 0,
    });
    evictOldest(tools, maxTools);
    return { id, deduped: false };
  }

  function rankTemplates(query, limit = MAX_INJECTED) {
    const q = termSet(query);
    const scored = [];
    for (const rec of templates.values()) {
      const score = similarity(q, rec.terms);
      if (score >= minSimilarity) scored.push({ rec, score });
    }
    scored.sort((a, b) => (b.score - a.score) || (b.rec.uses - a.rec.uses) || (b.rec.lastUsedAt - a.rec.lastUsedAt));
    return scored.slice(0, Math.max(0, limit)).map(s => ({ ...s.rec, score: s.score }));
  }

  function rankTools(query, limit = MAX_INJECTED) {
    const q = termSet(query);
    const scored = [];
    for (const rec of tools.values()) {
      const score = similarity(q, rec.terms);
      if (score >= minSimilarity) scored.push({ rec, score });
    }
    scored.sort((a, b) => (b.score - a.score) || (Number(b.rec.verified) - Number(a.rec.verified)) || (b.rec.lastUsedAt - a.rec.lastUsedAt));
    return scored.slice(0, Math.max(0, limit)).map(s => ({ ...s.rec, score: s.score }));
  }

  function markUsed(kind, id) {
    const map = kind === 'template' ? templates : kind === 'tool' ? tools : null;
    if (!map) throw new TypeError('kind must be "template" or "tool"');
    const rec = map.get(id);
    if (!rec) return false;
    rec.uses += 1;
    rec.lastUsedAt = Date.now();
    return true;
  }

  function stats() {
    return { templates: templates.size, tools: tools.size, maxTemplates, maxTools, minSimilarity };
  }

  function snapshot() {
    return {
      templates: [...templates.values()].map(r => ({ id: r.id, goal: r.goal, steps: [...r.steps], uses: r.uses })),
      tools: [...tools.values()].map(r => ({ id: r.id, name: r.name, purpose: r.purpose, usage: r.usage, verified: r.verified, uses: r.uses })),
    };
  }

  return { addTemplate, addTool, rankTemplates, rankTools, markUsed, stats, snapshot };
}

/**
 * Render retrieved memory into a prompt block. Pure function.
 */
export function renderMemoryBlock(templates, tools) {
  const lines = [];
  if (templates.length > 0) {
    lines.push('Reusable strategy templates (distilled from prior successful plans):');
    for (const t of templates) {
      lines.push(`- [${t.id}] goal: ${t.goal}`);
      lines.push(`  steps: ${t.steps.join(' -> ')}`);
    }
  }
  if (tools.length > 0) {
    lines.push('Registered capability tools:');
    for (const t of tools) {
      const v = t.verified ? 'verified' : 'unverified';
      lines.push(`- [${t.id}] ${t.name} (${v}): ${t.purpose}${t.usage ? ` | usage: ${t.usage}` : ''}`);
    }
  }
  return lines.join('\n');
}

// ---------- DSH plugin ----------

export function apply(ctx, config = {}) {
  const store = createMemoryStore({
    maxTemplates: config.maxTemplates,
    maxTools: config.maxTools,
    minSimilarity: config.minSimilarity,
  });

  let currentQuery = '';

  ctx.systemPrompt.section({
    name: `${PREFIX}-memory`,
    order: 40,
    text: () => {
      const templates = store.rankTemplates(currentQuery);
      const tools = store.rankTools(currentQuery);
      if (templates.length === 0 && tools.length === 0) return '';
      return renderMemoryBlock(templates, tools);
    },
  });

  const service = {
    setQuery(query) {
      currentQuery = typeof query === 'string' ? query : '';
    },
    addTemplate(input) { return store.addTemplate(input); },
    addTool(input) { return store.addTool(input); },
    rankTemplates(query, limit) { return store.rankTemplates(query, limit); },
    rankTools(query, limit) { return store.rankTools(query, limit); },
    markUsed(kind, id) { return store.markUsed(kind, id); },
    stats() { return store.stats(); },
    snapshot() { return store.snapshot(); },
  };

  ctx.provide(`${PREFIX}Memory`, service);
  return service;
}
