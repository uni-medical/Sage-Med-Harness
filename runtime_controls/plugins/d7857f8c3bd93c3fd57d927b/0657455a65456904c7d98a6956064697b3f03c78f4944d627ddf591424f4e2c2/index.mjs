// LOCKED: false
// LOCKED: false
// Biomni 式 contextMemory：把"当前查询相关的资源子集"和"可复现产物清单"压进 Prompt。
// 纯内存、确定性；不读文件、不调模型、不联网。
import { createHash } from 'node:crypto';

export const name = 'biomni-context-budget-artifact-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'biomniCtxMem';
const SERVICE_ID = `${PREFIX}Service`;
const RESOURCE_CONTEXT = `${PREFIX}ResourceSubset`;
const ARTIFACT_CONTEXT = `${PREFIX}ArtifactLedger`;
const SECTION_ORDER = 41;
const ARTIFACT_ORDER = 42;
const MAX_RESOURCE_CHARS = 4000;
const MAX_ARTIFACT_CHARS = 3000;
const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 64;
// 服务侧默认要求两个不同查询词命中：通用指令里的单个词（如 "single"）不得触发注入。
const DEFAULT_MIN_MATCHES = 2;
// 每个类目最多贡献的条目数，避免单一类目挤满预算。
const DEFAULT_KIND_QUOTA = 6;
const KINDS = new Set(['code', 'figure', 'log', 'data', 'report']);
const KIND_EXT = { code: 'py', figure: 'png', log: 'log', data: 'csv', report: 'md' };

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'into', 'is', 'it',
  'of', 'on', 'or', 'that', 'the', 'this', 'to', 'with', 'we', 'you', 'your', 'my', 'me',
  'i', 'can', 'could', 'should', 'would', 'please', 'using', 'use', 'given', 'list',
]);

/**
 * 内置资源注册表：宿主不传 config 时也必须有可选项（安装期不注入任何配置）。
 * id 统一带 biomni_ 前缀，便于宿主与用户识别来源。
 */
export const DEFAULT_RESOURCES = [
  {
    id: 'biomni_macs2_atac_peaks',
    kind: 'software',
    description: 'ATAC-seq peak calling with MACS2',
    keywords: ['atac', 'peak', 'calling', 'chromatin'],
  },
  {
    id: 'biomni_scanpy_single_cell',
    kind: 'software',
    description: 'single-cell RNA-seq clustering and marker discovery',
    keywords: ['single-cell', 'rna', 'clustering', 'umap'],
  },
  {
    id: 'biomni_cellranger_count',
    kind: 'software',
    description: 'single-cell RNA-seq alignment and count matrix generation',
    keywords: ['single-cell', 'rna', 'count'],
  },
  {
    id: 'biomni_squidpy_spatial',
    kind: 'software',
    description: 'spatial transcriptomics neighborhood analysis',
    keywords: ['spatial', 'transcriptomics'],
  },
  {
    id: 'biomni_clinvar_variant',
    kind: 'database',
    description: 'clinical variant interpretation records',
    keywords: ['variant', 'clinical', 'interpretation'],
  },
  {
    id: 'biomni_opentargets_repurposing',
    kind: 'database',
    description: 'drug repurposing targets from Open Targets',
    keywords: ['drug', 'repurposing', 'target'],
  },
  {
    id: 'biomni_primer3_design',
    kind: 'function',
    description: 'PCR primer design for cloning',
    keywords: ['primer', 'pcr', 'cloning'],
  },
  {
    id: 'biomni_gget_enrichment',
    kind: 'function',
    description: 'gene set enrichment analysis',
    keywords: ['enrichment', 'gene-set'],
  },
];

function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  return value;
}

function assertNonEmptyString(value, label) {
  assertString(value, label);
  if (value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
  return value;
}

function clampLimit(limit) {
  if (limit === undefined || limit === null) return DEFAULT_LIMIT;
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    throw new TypeError('limit must be a finite number');
  }
  const n = Math.floor(limit);
  if (n < 0) throw new RangeError('limit must be >= 0');
  return Math.min(n, MAX_LIMIT);
}

function clampCount(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  const n = Math.floor(value);
  if (n < 1) throw new RangeError(`${label} must be >= 1`);
  return n;
}

function clampChars(value, fallback, label) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
  return value;
}

/** Lowercase, split on non-alphanumeric, drop stopwords and 1-char tokens. */
export function tokenize(text) {
  assertString(text, 'text');
  const out = [];
  const lowered = text.toLowerCase();
  let buf = '';
  for (let i = 0; i < lowered.length; i += 1) {
    const ch = lowered[i];
    const code = lowered.charCodeAt(i);
    const isAlnum =
      (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || code === 95;
    if (isAlnum) {
      buf += ch;
    } else if (buf) {
      out.push(buf);
      buf = '';
    }
  }
  if (buf) out.push(buf);
  const seen = new Set();
  const result = [];
  for (const tok of out) {
    if (tok.length < 2) continue;
    if (STOPWORDS.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    result.push(tok);
  }
  return result;
}

/** id 本身也是检索面：把 `biomni_macs2_atac_peaks` 拆成可匹配的词。 */
function idTokens(id) {
  return tokenize(id.replace(/[._-]+/g, ' '));
}

function normalizeResource(entry, index) {
  assertPlainObject(entry, `resources[${index}]`);
  const id = assertNonEmptyString(entry.id, `resources[${index}].id`);
  const kind = assertNonEmptyString(entry.kind, `resources[${index}].kind`);
  const description = entry.description === undefined ? '' : assertString(entry.description, `resources[${index}].description`);
  const keywords = entry.keywords === undefined ? [] : entry.keywords;
  if (!Array.isArray(keywords)) {
    throw new TypeError(`resources[${index}].keywords must be an array`);
  }
  const kw = keywords.map((k, j) => assertNonEmptyString(k, `resources[${index}].keywords[${j}]`));
  const terms = new Set([...idTokens(id), ...tokenize(description), ...kw.flatMap((k) => tokenize(k))]);
  return { id, kind, description, keywords: kw, terms };
}

/**
 * Deterministic relevance ranking of a resource registry against a query.
 * Score = sum over matched query terms of idf(term) * fieldWeight, where
 * fieldWeight is 3 for id/keyword hits and 1 for description hits. Selections
 * keep at most `kindQuota` entries per category, so one category cannot use up
 * the whole budget.
 */
export function rankResources(resources, query, options = {}) {
  if (!Array.isArray(resources)) throw new TypeError('resources must be an array');
  assertString(query, 'query');
  const opts = assertPlainObject(options, 'options');
  const limit = clampLimit(opts.limit);
  const minMatches = clampCount(opts.minMatches, 1, 'minMatches');
  const kindQuota = clampCount(opts.kindQuota, Number.MAX_SAFE_INTEGER, 'kindQuota');
  const normalized = resources.map((r, i) => normalizeResource(r, i));
  const queryTerms = tokenize(query);
  if (normalized.length === 0 || queryTerms.length === 0 || limit === 0) {
    return [];
  }
  const df = new Map();
  for (const term of queryTerms) {
    let count = 0;
    for (const res of normalized) {
      if (res.terms.has(term)) count += 1;
    }
    df.set(term, count);
  }
  const total = normalized.length;
  const scored = [];
  for (const res of normalized) {
    const idTerms = new Set([...idTokens(res.id), ...res.keywords.flatMap((k) => tokenize(k))]);
    const descTerms = new Set(tokenize(res.description));
    let score = 0;
    const matched = [];
    for (const term of queryTerms) {
      const inId = idTerms.has(term);
      const inDesc = descTerms.has(term);
      if (!inId && !inDesc) continue;
      const dfv = df.get(term) || 0;
      const idf = Math.log((total + 1) / (dfv + 1)) + 1;
      score += idf * (inId ? 3 : 1);
      matched.push(term);
    }
    if (score > 0 && matched.length >= minMatches) {
      scored.push({ id: res.id, kind: res.kind, score: Number(score.toFixed(6)), matched });
    }
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const perKind = new Map();
  const selected = [];
  for (const entry of scored) {
    const used = perKind.get(entry.kind) || 0;
    if (used >= kindQuota) continue;
    perKind.set(entry.kind, used + 1);
    selected.push(entry);
    if (selected.length >= limit) break;
  }
  return selected;
}

/** Render the selected subset as a compact prompt block. */
export function renderResourceBlock(resources, selected, options = {}) {
  if (!Array.isArray(resources)) throw new TypeError('resources must be an array');
  if (!Array.isArray(selected)) throw new TypeError('selected must be an array');
  const opts = assertPlainObject(options, 'options');
  const maxChars = clampChars(opts.maxChars, MAX_RESOURCE_CHARS, 'maxChars');
  const byId = new Map();
  resources.forEach((r, i) => {
    const n = normalizeResource(r, i);
    byId.set(n.id, n);
  });
  const lines = [];
  let used = 0;
  for (const sel of selected) {
    const res = byId.get(sel.id);
    if (!res) continue;
    const desc = res.description ? ` — ${res.description}` : '';
    const line = `- [${res.kind}] ${res.id}${desc}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return '';
  return `Selected resources (${lines.length} of ${resources.length}):\n${lines.join('\n')}`;
}

function shortHash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * 阶段名只允许单段相对路径单元：拒绝空值、'..'、分隔符、前导点与超长值，
 * 从而产物路径永远不能逃逸出记录根目录。
 */
function normalizeStage(value, label) {
  assertString(value, label);
  const trimmed = value.trim();
  if (trimmed === '') throw new TypeError(`${label} must be a non-empty string`);
  if (trimmed.length > 64) throw new TypeError(`${label} must be at most 64 characters`);
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new TypeError(`${label} must be a single relative path segment without ".." or separators`);
  }
  if (!SEGMENT.test(trimmed)) {
    throw new TypeError(`${label} must start with an alphanumeric character and contain only [A-Za-z0-9._-]`);
  }
  return trimmed;
}

/**
 * Deterministic artifact ledger. Records are keyed by stage and insertion order;
 * paths are stable for identical inputs (same input keeps the same digest while
 * the per-stage sequence advances).
 */
export function createArtifactLedger() {
  const records = [];
  const counters = new Map();
  return {
    record(input) {
      const entry = assertPlainObject(input, 'artifact');
      const stage = normalizeStage(entry.stage, 'artifact.stage');
      const kind = assertNonEmptyString(entry.kind, 'artifact.kind');
      if (!KINDS.has(kind)) {
        throw new RangeError(`artifact.kind must be one of ${[...KINDS].join(', ')}`);
      }
      const label = entry.label === undefined ? '' : assertString(entry.label, 'artifact.label');
      const content = entry.content === undefined ? '' : assertString(entry.content, 'artifact.content');
      const n = (counters.get(stage) || 0) + 1;
      counters.set(stage, n);
      const digest = shortHash(`${stage}\u0000${kind}\u0000${label}\u0000${content}`);
      const ext = KIND_EXT[kind];
      const path = `${stage}/${String(n).padStart(3, '0')}-${kind}-${digest}.${ext}`;
      const rec = { stage, kind, label, path, bytes: content.length, digest };
      records.push(rec);
      return { ...rec };
    },
    list(filter = {}) {
      const f = assertPlainObject(filter, 'filter');
      return records
        .filter((r) => (f.stage === undefined ? true : r.stage === f.stage))
        .filter((r) => (f.kind === undefined ? true : r.kind === f.kind))
        .map((r) => ({ ...r }));
    },
    size() {
      return records.length;
    },
  };
}

/** Render the artifact ledger as a compact prompt block. */
export function renderArtifactBlock(records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const opts = assertPlainObject(options, 'options');
  const maxChars = clampChars(opts.maxChars, MAX_ARTIFACT_CHARS, 'maxChars');
  if (records.length === 0) return '';
  const lines = [];
  let used = 0;
  for (const rec of records) {
    const label = rec.label ? ` (${rec.label})` : '';
    const line = `- ${rec.path}${label}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return '';
  return `Recorded artifacts (${lines.length} of ${records.length}):\n${lines.join('\n')}`;
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function normalizeConfig(config) {
  const cfg = config === undefined || config === null ? {} : assertPlainObject(config, 'config');
  let resources;
  if (cfg.resources === undefined) {
    resources = DEFAULT_RESOURCES.map((entry) => ({ ...entry, keywords: [...entry.keywords] }));
  } else {
    if (!Array.isArray(cfg.resources)) throw new TypeError('config.resources must be an array');
    cfg.resources.forEach((entry, index) => normalizeResource(entry, index));
    resources = cfg.resources.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      description: entry.description === undefined ? '' : entry.description,
      keywords: entry.keywords === undefined ? [] : [...entry.keywords],
    }));
  }
  return {
    resources,
    limit: clampLimit(cfg.limit),
    minMatches: clampCount(cfg.minMatches, DEFAULT_MIN_MATCHES, 'config.minMatches'),
    kindQuota: clampCount(cfg.kindQuota, DEFAULT_KIND_QUOTA, 'config.kindQuota'),
    maxResourceChars: clampChars(cfg.maxResourceChars, MAX_RESOURCE_CHARS, 'config.maxResourceChars'),
    maxArtifactChars: clampChars(cfg.maxArtifactChars, MAX_ARTIFACT_CHARS, 'config.maxArtifactChars'),
  };
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const cfg = normalizeConfig(config);
  const ledger = createArtifactLedger();
  let lastQuery = '';
  let lastSelected = [];
  let cachedQuery;
  let cachedSelection = [];

  // 每个 Agent 当前回合的用户输入：由真实宿主事件更新，供 Prompt 组装时取"当轮查询"。
  const claimedQueries = new Map();
  const rememberUserInput = (payload) => {
    const agent = payload && payload.agent;
    const message = payload && payload.message;
    const id = agent && typeof agent.id === 'string' ? agent.id : undefined;
    if (id === undefined) return;
    if (!message || !message.source || message.source.kind !== 'user') return;
    const text = textOfContent(message.content);
    if (text.trim() === '') return;
    claimedQueries.delete(id);
    claimedQueries.set(id, text);
    if (claimedQueries.size > 128) {
      const oldest = claimedQueries.keys().next().value;
      if (oldest !== undefined) claimedQueries.delete(oldest);
    }
  };
  if (typeof ctx.on === 'function') {
    ctx.on('agent/inbox/inserted', rememberUserInput);
    ctx.on('agent/inbox/claimed', rememberUserInput);
  }

  const deriveSelection = (query) => {
    if (query === cachedQuery) return cachedSelection;
    cachedQuery = query;
    cachedSelection = rankResources(cfg.resources, query, {
      limit: cfg.limit,
      minMatches: cfg.minMatches,
      kindQuota: cfg.kindQuota,
    });
    return cachedSelection;
  };

  const queryFor = (context) => {
    const agent = context && context.agent;
    const id = agent && typeof agent.id === 'string' ? agent.id : undefined;
    if (id !== undefined) {
      const derived = claimedQueries.get(id);
      if (typeof derived === 'string' && derived.trim() !== '') return derived;
    }
    return lastQuery;
  };

  const service = {
    setQuery(query) {
      lastQuery = assertString(query, 'query');
      lastSelected = deriveSelection(lastQuery);
      return lastSelected.map((entry) => ({ ...entry, matched: [...entry.matched] }));
    },
    getQuery() {
      return lastQuery;
    },
    select(query, options = {}) {
      const opts = assertPlainObject(options, 'options');
      return rankResources(cfg.resources, assertString(query, 'query'), {
        limit: opts.limit === undefined ? cfg.limit : clampLimit(opts.limit),
        minMatches: clampCount(opts.minMatches, cfg.minMatches, 'minMatches'),
        kindQuota: clampCount(opts.kindQuota, cfg.kindQuota, 'kindQuota'),
      });
    },
    registerResources(entries) {
      if (!Array.isArray(entries)) throw new TypeError('resources must be an array');
      const normalized = entries.map((entry, index) => normalizeResource(entry, index));
      const known = new Set(cfg.resources.map((entry) => entry.id));
      for (const resource of normalized) {
        if (known.has(resource.id)) throw new Error(`duplicate resource id: ${resource.id}`);
        known.add(resource.id);
      }
      for (const resource of normalized) {
        cfg.resources.push({
          id: resource.id,
          kind: resource.kind,
          description: resource.description,
          keywords: [...resource.keywords],
        });
      }
      cachedQuery = undefined;
      return cfg.resources.length;
    },
    resourceCount() {
      return cfg.resources.length;
    },
    recordArtifact(input) {
      return ledger.record(input);
    },
    listArtifacts(filter) {
      return ledger.list(filter);
    },
    artifactCount() {
      return ledger.size();
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_ID, service);
  }

  const sp = ctx.systemPrompt;
  if (!sp || typeof sp.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required for contextMemory plugin');
  }

  sp.context({
    name: RESOURCE_CONTEXT,
    order: SECTION_ORDER,
    text: (context) => {
      const query = queryFor(context);
      if (query.trim() === '') return '';
      const selection = query === lastQuery ? lastSelected : deriveSelection(query);
      if (selection.length === 0) return '';
      return renderResourceBlock(cfg.resources, selection, { maxChars: cfg.maxResourceChars });
    },
  });

  sp.context({
    name: ARTIFACT_CONTEXT,
    order: ARTIFACT_ORDER,
    text: () => renderArtifactBlock(ledger.list(), { maxChars: cfg.maxArtifactChars }),
  });

  return service;
}

export default { name, inject, apply };