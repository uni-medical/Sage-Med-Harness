// LOCKED: false
// LOCKED: false
import { createHash, randomUUID } from 'node:crypto';

export const name = 'biomedagent-layered-memory';
export const inject = ['systemPrompt'];

const NAMESPACES = ['planning', 'coding', 'tool'];
const DEFAULT_TOP_K = 3;
const DEFAULT_CUTOFF = 0.6;
const MIN_CUTOFF = 0.4;
const MAX_CUTOFF = 0.8;
const MAX_SECTION_CHARS = 6000;
const SERVICE_NAME = 'biomedagentLayeredMemory';
const SECTION_NAME = 'biomedagent-layered-memory';
const MEMORY_SOURCE_KIND = 'biomedagent-memory';

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'by',
  'is', 'are', 'be', 'as', 'at', 'from', 'that', 'this', 'it', 'its', 'into',
  'using', 'use', 'used', 'then', 'than', 'we', 'you', 'i', 'do', 'does'
]);

function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  return value;
}

function assertNonEmptyString(value, label) {
  assertString(value, label);
  if (value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertNamespace(ns) {
  if (!NAMESPACES.includes(ns)) {
    throw new TypeError(`namespace must be one of ${NAMESPACES.join(', ')}`);
  }
  return ns;
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return value;
}

function assertNonNegativeInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

/** Lowercase, split on non-alphanumeric, drop stopwords and 1-char tokens. */
export function tokenize(text) {
  assertString(text, 'text');
  const raw = text.toLowerCase().split(/[^a-z0-9]+/u);
  const out = [];
  for (const tok of raw) {
    if (tok.length < 2) continue;
    if (STOPWORDS.has(tok)) continue;
    out.push(tok);
  }
  return out;
}

/** Deterministic similarity in [0,1]: 0.5*Jaccard + 0.5*containment of query tokens. */
export function similarity(query, candidate) {
  const q = new Set(tokenize(query));
  const c = new Set(tokenize(candidate));
  if (q.size === 0 || c.size === 0) return 0;
  let inter = 0;
  for (const tok of q) if (c.has(tok)) inter += 1;
  const union = q.size + c.size - inter;
  const jaccard = union === 0 ? 0 : inter / union;
  const containment = inter / q.size;
  const score = 0.5 * jaccard + 0.5 * containment;
  return Math.max(0, Math.min(1, score));
}

const FILE_PATTERN = /(?:[A-Za-z0-9_.\-]+\/)*[A-Za-z0-9_.\-]+\.(?:fq|fastq|gz|bam|sam|csv|tsv|txt|json|rds|h5ad|pdf|png|jpg|jpeg|xlsx|fa|fasta|vcf|bed|gtf|gff)\b/gi;
const ID_PATTERN = /\b(?:[A-Z]{2,}[_-]?\d{3,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/g;

/** Replace concrete filenames and unique identifiers with stable placeholders. */
export function generalizeWorkflow(text) {
  assertString(text, 'text');
  const fileMap = new Map();
  const idMap = new Map();
  let out = text.replace(FILE_PATTERN, (match) => {
    const key = match.toLowerCase();
    if (!fileMap.has(key)) fileMap.set(key, `<FILE_${fileMap.size + 1}>`);
    return fileMap.get(key);
  });
  out = out.replace(ID_PATTERN, (match) => {
    const key = match.toLowerCase();
    if (!idMap.has(key)) idMap.set(key, `<ID_${idMap.size + 1}>`);
    return idMap.get(key);
  });
  return out;
}

/** Normalize a step goal for coding-memory keying. */
export function normalizeGoal(goal) {
  assertNonEmptyString(goal, 'goal');
  return tokenize(goal).sort().join(' ');
}

function stableId(parts) {
  const h = createHash('sha256');
  for (const p of parts) h.update(String(p));
  h.update('\u0000');
  return h.digest('hex').slice(0, 16);
}

function countSteps(workflow) {
  if (Array.isArray(workflow)) return workflow.length;
  if (typeof workflow === 'string') {
    const lines = workflow.split(/\n+/).filter((l) => l.trim().length > 0);
    return lines.length;
  }
  return 0;
}

function workflowText(workflow) {
  if (Array.isArray(workflow)) return workflow.map((s) => String(s)).join('\n');
  if (typeof workflow === 'string') return workflow;
  return '';
}

/**
 * In-memory layered memory store. Deterministic, no I/O.
 */
export class LayeredMemory {
  constructor(options = {}) {
    const topK = options.topK === undefined ? DEFAULT_TOP_K : options.topK;
    const cutoff = options.cutoff === undefined ? DEFAULT_CUTOFF : options.cutoff;
    this.topK = assertPositiveInt(topK, 'topK');
    this.cutoff = this.#validateCutoff(cutoff);
    this.strategy = options.strategy === undefined ? 'imf' : options.strategy;
    if (this.strategy !== 'imf' && this.strategy !== 'cma') {
      throw new TypeError("strategy must be 'imf' or 'cma'");
    }
    this.round = 0;
    this.stores = { planning: [], coding: [], tool: [] };
  }

  #validateCutoff(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) {
      throw new TypeError('cutoff must be a number');
    }
    if (value < MIN_CUTOFF || value > MAX_CUTOFF) {
      throw new RangeError(`cutoff must be within [${MIN_CUTOFF}, ${MAX_CUTOFF}]`);
    }
    return value;
  }

  setCutoff(value) {
    this.cutoff = this.#validateCutoff(value);
    return this.cutoff;
  }

  setStrategy(strategy) {
    if (strategy !== 'imf' && strategy !== 'cma') {
      throw new TypeError("strategy must be 'imf' or 'cma'");
    }
    this.strategy = strategy;
    return this.strategy;
  }

  beginRound() {
    this.round += 1;
    return this.round;
  }

  size(namespace) {
    assertNamespace(namespace);
    return this.stores[namespace].length;
  }

  /** Drop every stored memory and restore constructor defaults (used by tests). */
  reset() {
    this.round = 0;
    this.strategy = 'imf';
    this.cutoff = DEFAULT_CUTOFF;
    this.topK = DEFAULT_TOP_K;
    for (const ns of NAMESPACES) this.stores[ns] = [];
    return this.snapshot();
  }

  /** Write a planning memory; the workflow is generalized before storage. */
  addPlanning({ query, workflow, round }) {
    assertNonEmptyString(query, 'query');
    const text = workflowText(workflow);
    if (text.trim().length === 0) {
      throw new TypeError('workflow must contain at least one step');
    }
    const generalized = generalizeWorkflow(text);
    const steps = countSteps(workflow);
    const r = round === undefined ? this.round : assertNonNegativeInt(round, 'round');
    // IMF identity is the generalized *task*, so two runs of the same task with
    // different step text still collapse onto one retained path.
    const key = `planning:${generalizeWorkflow(query).toLowerCase()}`;
    const record = {
      id: stableId(['planning', query, generalized, r]),
      namespace: 'planning',
      query,
      key,
      text: generalized,
      steps,
      round: r
    };
    this.#insert('planning', record, key);
    return record;
  }

  /** Write a coding memory keyed by normalized step goal. */
  addCoding({ goal, code, round }) {
    assertNonEmptyString(goal, 'goal');
    assertNonEmptyString(code, 'code');
    const key = `coding:${normalizeGoal(goal)}`;
    const r = round === undefined ? this.round : assertNonNegativeInt(round, 'round');
    const record = {
      id: stableId(['coding', key, code, r]),
      namespace: 'coding',
      query: goal,
      key,
      text: code,
      steps: 1,
      round: r
    };
    this.#insert('coding', record, key);
    return record;
  }

  /** Write a tool memory: tool name plus its contribution in the workflow. */
  addTool({ tool, contribution, round }) {
    assertNonEmptyString(tool, 'tool');
    assertNonEmptyString(contribution, 'contribution');
    const r = round === undefined ? this.round : assertNonNegativeInt(round, 'round');
    const key = `tool:${tool}|${contribution}`;
    const record = {
      id: stableId(['tool', tool, contribution, r]),
      namespace: 'tool',
      query: tool,
      key,
      text: contribution,
      steps: 1,
      round: r
    };
    this.#insert('tool', record, key);
    return record;
  }

  #insert(namespace, record, dedupeKey) {
    const store = this.stores[namespace];
    if (this.strategy === 'imf') {
      const existingIdx = store.findIndex((r) => (r.key || r.text) === dedupeKey);
      if (existingIdx >= 0) {
        const existing = store[existingIdx];
        if (record.steps < existing.steps) {
          store[existingIdx] = record;
        } else if (record.steps === existing.steps && record.round >= existing.round) {
          store[existingIdx] = record;
        }
        return;
      }
    }
    store.push(record);
  }

  /** Retrieve top-K memories for a query in a namespace. */
  retrieve(namespace, query, topK) {
    assertNamespace(namespace);
    assertNonEmptyString(query, 'query');
    const k = topK === undefined ? this.topK : assertPositiveInt(topK, 'topK');
    const scored = [];
    for (const record of this.stores[namespace]) {
      // Coding memories are matched by their goal; code text must never be the
      // retrieval surface (otherwise a verbatim tool invocation hits every goal).
      const haystack = namespace === 'coding'
        ? record.query
        : `${record.query} ${record.text}`;
      const score = similarity(query, haystack);
      if (score > 0) scored.push({ record, score });
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0;
    });
    return scored.slice(0, k);
  }

  /**
   * Two-round tool retrieval. tools: [{name, description, dependencies?: string[], dependents?: string[]}]
   * Returns { selected, seeds, dropped }.
   */
  retrieveTools(query, tools) {
    assertNonEmptyString(query, 'query');
    if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
    const byName = new Map();
    for (const t of tools) {
      if (!t || typeof t.name !== 'string' || t.name.length === 0) {
        throw new TypeError('each tool needs a non-empty name');
      }
      byName.set(t.name, t);
    }
    const firstPass = [];
    for (const t of tools) {
      const doc = `${t.name} ${t.description || ''}`;
      firstPass.push({ name: t.name, score: similarity(query, doc) });
    }
    firstPass.sort((a, b) => (b.score - a.score) || (a.name < b.name ? -1 : 1));
    const high = firstPass.filter((s) => s.score >= this.cutoff);
    const seeds = new Set();
    for (const s of high) {
      const t = byName.get(s.name);
      for (const dep of t.dependencies || []) seeds.add(dep);
      for (const dep of t.dependents || []) seeds.add(dep);
    }
    const secondPass = [];
    for (const t of tools) {
      const doc = `${t.name} ${t.description || ''}`;
      secondPass.push({ name: t.name, score: similarity(query, doc) });
    }
    secondPass.sort((a, b) => (b.score - a.score) || (a.name < b.name ? -1 : 1));
    const scoreOf = new Map(secondPass.map((s) => [s.name, s.score]));
    const selectedSet = new Set();
    for (const s of secondPass) if (s.score >= this.cutoff) selectedSet.add(s.name);
    // Second round recalls dependency seeds even when their own lexical score is
    // below the cutoff; the seed list is what makes a pipeline's glue usable.
    for (const seed of seeds) if (byName.has(seed)) selectedSet.add(seed);
    const selected = [...selectedSet].sort((a, b) => (scoreOf.get(b) - scoreOf.get(a)) || (a < b ? -1 : 1));
    const dropped = secondPass.filter((s) => !selectedSet.has(s.name)).map((s) => s.name);
    return { selected, seeds: [...seeds].sort(), dropped };
  }

  /** Render a compact prompt block for a namespace. */
  render(namespace, query, topK) {
    const hits = this.retrieve(namespace, query, topK);
    if (hits.length === 0) return '';
    const lines = [];
    for (const { record, score } of hits) {
      let label;
      if (record.namespace === 'coding') label = `goal: ${record.query}`;
      else if (record.namespace === 'tool') label = `tool: ${record.query}`;
      else label = `task: ${generalizeWorkflow(record.query)}`;
      lines.push(`- (${score.toFixed(3)}) ${label}\n  ${record.text.replace(/\n/g, '\n  ')}`);
    }
    return lines.join('\n');
  }

  snapshot() {
    return {
      round: this.round,
      strategy: this.strategy,
      cutoff: this.cutoff,
      topK: this.topK,
      sizes: {
        planning: this.stores.planning.length,
        coding: this.stores.coding.length,
        tool: this.stores.tool.length
      }
    };
  }
}

/** Render the memories that belong to this query, or '' when nothing matches. */
export function renderMemoryBlock(memory, query) {
  const q = typeof query === 'string' ? query.trim() : '';
  if (q.length === 0) return '';
  const parts = [];
  for (const ns of NAMESPACES) {
    const block = memory.render(ns, q);
    if (block) parts.push(`[${ns} memory]\n${block}`);
  }
  if (parts.length === 0) return '';
  const joined = parts.join('\n\n');
  return joined.length > MAX_SECTION_CHARS ? joined.slice(0, MAX_SECTION_CHARS) : joined;
}

/** Collect the text of the claimed user input messages of one step. */
export function claimedUserQuery(messages) {
  if (!Array.isArray(messages)) return '';
  const parts = [];
  for (const message of messages) {
    if (!message || message.role !== 'user') continue;
    const source = message.source;
    if (!source || source.kind !== 'user') continue;
    const content = message.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

function existingService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    try {
      const viaReflect = ctx.reflect.get(SERVICE_NAME);
      if (viaReflect) return viaReflect;
    } catch {
      // not provided yet
    }
  }
  try {
    return ctx[SERVICE_NAME] || undefined;
  } catch {
    return undefined;
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  // Re-applying must never duplicate the service or the prompt section: the
  // host keeps one live profile, and a second registration throws.
  const alreadyInstalled = existingService(ctx);
  if (alreadyInstalled) return alreadyInstalled;

  const memory = new LayeredMemory({
    topK: config.topK,
    cutoff: config.cutoff,
    strategy: config.strategy
  });
  const state = { query: '' };

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: () => renderMemoryBlock(memory, state.query)
  });

  const service = {
    setQuery(q) {
      state.query = assertString(q, 'query');
      return state.query;
    },
    getQuery() {
      return state.query;
    },
    addPlanning: (input) => memory.addPlanning(input),
    addCoding: (input) => memory.addCoding(input),
    addTool: (input) => memory.addTool(input),
    retrieve: (ns, q, k) => memory.retrieve(ns, q, k),
    retrieveTools: (q, tools) => memory.retrieveTools(q, tools),
    render: () => renderMemoryBlock(memory, state.query),
    beginRound: () => memory.beginRound(),
    setStrategy: (s) => memory.setStrategy(s),
    setCutoff: (v) => memory.setCutoff(v),
    size: (ns) => memory.size(ns),
    reset: () => {
      state.query = '';
      return memory.reset();
    },
    snapshot: () => memory.snapshot()
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  // The host assembles the system prompt *before* a turn commits its user
  // message, so the section alone can never reach the first request of a turn.
  // Derive the query from the real claimed input and hand the same memory to
  // the model as a runtime-context user message of that step.
  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async ({ messages }, next) => {
      const decision = await next();
      if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;
      const query = claimedUserQuery(messages);
      if (query.length === 0) return decision;
      state.query = query;
      const block = renderMemoryBlock(memory, query);
      if (block.length === 0) return decision;
      const text = [
        'Layered memory retrieved for this request (planning / coding / tool namespaces):',
        '',
        block
      ].join('\n');
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: MEMORY_SOURCE_KIND, form: 'notice', summary: 'BioMedAgent layered memory for this request' }
      };
      return { ...decision, messages: [...decision.messages, message] };
    });
  }

  return service;
}