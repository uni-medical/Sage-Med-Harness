// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'healthflow-governed-memory';
export const inject = ['systemPrompt'];

const MEMORY_TYPES = ['safeguard', 'workflow', 'dataset_anchor', 'code_snippet'];
const OUTCOMES = ['success', 'failed', 'recovered'];
const SCORE_KEYS = ['task', 'dataset', 'schema', 'risk', 'conf'];
const DEFAULT_WEIGHTS = { task: 0.2, dataset: 0.2, schema: 0.2, risk: 0.2, conf: 0.2 };
const DEFAULT_BUDGET = { K: 6, Ktype: 2 };
const WRITEBACK_TYPES = {
  success: ['workflow', 'dataset_anchor', 'code_snippet'],
  failed: ['safeguard'],
  recovered: ['safeguard', 'workflow', 'code_snippet'],
};

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function asStringArray(v) {
  if (!Array.isArray(v)) return [];
  return v.filter(isNonEmptyString).map((s) => s.trim());
}

function clamp01(n) {
  if (typeof n !== 'number' || Number.isNaN(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function normalizeWeights(weights) {
  const w = { ...DEFAULT_WEIGHTS };
  if (weights && typeof weights === 'object') {
    for (const k of SCORE_KEYS) {
      if (typeof weights[k] === 'number' && Number.isFinite(weights[k]) && weights[k] >= 0) {
        w[k] = weights[k];
      }
    }
  }
  const total = SCORE_KEYS.reduce((acc, k) => acc + w[k], 0);
  if (total <= 0) return { ...DEFAULT_WEIGHTS };
  const out = {};
  for (const k of SCORE_KEYS) out[k] = w[k] / total;
  return out;
}

function normalizeBudget(budget) {
  const b = { ...DEFAULT_BUDGET };
  if (budget && typeof budget === 'object') {
    if (Number.isInteger(budget.K) && budget.K >= 0) b.K = budget.K;
    if (Number.isInteger(budget.Ktype) && budget.Ktype >= 0) b.Ktype = budget.Ktype;
  }
  return b;
}

function overlapScore(a, b) {
  const setA = new Set(asStringArray(a));
  const setB = new Set(asStringArray(b));
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter += 1;
  const denom = Math.max(setA.size, setB.size);
  return denom === 0 ? 0 : inter / denom;
}

function hasOverlap(a, b) {
  const setB = new Set(asStringArray(b));
  for (const x of asStringArray(a)) if (setB.has(x)) return true;
  return false;
}

function normalizeMemory(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!MEMORY_TYPES.includes(raw.type)) return null;
  if (!isNonEmptyString(raw.id)) return null;
  if (!isNonEmptyString(raw.routingCategory)) return null;
  if (!isNonEmptyString(raw.scope)) return null;
  return {
    id: raw.id.trim(),
    type: raw.type,
    routingCategory: raw.routingCategory.trim(),
    scope: raw.scope.trim(),
    taskFamily: isNonEmptyString(raw.taskFamily) ? raw.taskFamily.trim() : null,
    datasetSignature: isNonEmptyString(raw.datasetSignature) ? raw.datasetSignature.trim() : null,
    schemaTags: asStringArray(raw.schemaTags),
    riskTags: asStringArray(raw.riskTags),
    operationTags: asStringArray(raw.operationTags),
    confidence: clamp01(typeof raw.confidence === 'number' ? raw.confidence : 0.5),
    outcome: OUTCOMES.includes(raw.outcome) ? raw.outcome : null,
    content: isNonEmptyString(raw.content) ? raw.content : '',
    retired: raw.retired === true,
  };
}

function normalizeContext(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  return {
    taskFamily: isNonEmptyString(c.taskFamily) ? c.taskFamily.trim() : null,
    datasetSignature: isNonEmptyString(c.datasetSignature) ? c.datasetSignature.trim() : null,
    schemaTags: asStringArray(c.schemaTags),
    riskTags: asStringArray(c.riskTags),
    operationTags: asStringArray(c.operationTags),
  };
}

function isEligible(mem, ctx) {
  if (mem.retired) return false;
  switch (mem.type) {
    case 'safeguard':
      return hasOverlap(mem.riskTags, ctx.riskTags);
    case 'dataset_anchor':
      return mem.datasetSignature !== null && mem.datasetSignature === ctx.datasetSignature;
    case 'workflow':
      return mem.taskFamily !== null && mem.taskFamily === ctx.taskFamily;
    case 'code_snippet':
      return hasOverlap(mem.schemaTags, ctx.schemaTags) || hasOverlap(mem.operationTags, ctx.operationTags);
    default:
      return false;
  }
}

function scoreMemory(mem, ctx, weights) {
  const sTask = mem.taskFamily !== null && mem.taskFamily === ctx.taskFamily ? 1 : 0;
  const sDataset = mem.datasetSignature !== null && mem.datasetSignature === ctx.datasetSignature ? 1 : 0;
  const sSchema = overlapScore(mem.schemaTags, ctx.schemaTags);
  const sRisk = overlapScore(mem.riskTags, ctx.riskTags);
  const sConf = clamp01(mem.confidence);
  return (
    weights.task * sTask +
    weights.dataset * sDataset +
    weights.schema * sSchema +
    weights.risk * sRisk +
    weights.conf * sConf
  );
}

function conflictKey(mem) {
  return `${mem.type}\u0000${mem.routingCategory}\u0000${mem.scope}`;
}

function compareCandidates(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  if (b.memory.confidence !== a.memory.confidence) return b.memory.confidence - a.memory.confidence;
  return a.memory.id < b.memory.id ? -1 : a.memory.id > b.memory.id ? 1 : 0;
}

export function retrieve(memories, context, options = {}) {
  const weights = normalizeWeights(options.weights);
  const budget = normalizeBudget(options.budget);
  const ctx = normalizeContext(context);
  const list = Array.isArray(memories) ? memories.map(normalizeMemory).filter(Boolean) : [];

  const eligible = [];
  for (const mem of list) {
    if (!isEligible(mem, ctx)) continue;
    eligible.push({ memory: mem, score: scoreMemory(mem, ctx, weights) });
  }
  eligible.sort(compareCandidates);

  const winners = new Map();
  for (const cand of eligible) {
    const key = conflictKey(cand.memory);
    if (!winners.has(key)) winners.set(key, cand);
  }

  const ranked = Array.from(winners.values()).sort(compareCandidates);
  const perType = new Map();
  const selected = [];
  for (const cand of ranked) {
    if (selected.length >= budget.K) break;
    const used = perType.get(cand.memory.type) || 0;
    if (used >= budget.Ktype) continue;
    perType.set(cand.memory.type, used + 1);
    selected.push(cand);
  }

  return selected.map((c) => ({ ...c.memory, score: c.score }));
}

export function writebackTypes(outcome) {
  if (!OUTCOMES.includes(outcome)) {
    throw new Error(`unknown outcome: ${String(outcome)}`);
  }
  return [...WRITEBACK_TYPES[outcome]];
}

export function filterWriteback(candidates, outcome) {
  const allowed = new Set(writebackTypes(outcome));
  const list = Array.isArray(candidates) ? candidates : [];
  const accepted = [];
  const rejected = [];
  for (const raw of list) {
    const mem = normalizeMemory(raw);
    if (!mem) {
      rejected.push({ reason: 'invalid-memory', raw });
      continue;
    }
    if (!allowed.has(mem.type)) {
      rejected.push({ reason: 'type-not-permitted-for-outcome', memory: mem });
      continue;
    }
    accepted.push(mem);
  }
  return { accepted, rejected };
}

export function applyLifecycle(memories, updates = {}) {
  const list = Array.isArray(memories) ? memories.map(normalizeMemory).filter(Boolean) : [];
  const retireIds = new Set(asStringArray(updates.retire));
  const confidenceUpdates = updates.confidence && typeof updates.confidence === 'object' ? updates.confidence : {};
  const newMemories = Array.isArray(updates.add) ? updates.add.map(normalizeMemory).filter(Boolean) : [];

  const retired = [];
  const survivors = [];
  for (const mem of list) {
    if (retireIds.has(mem.id)) {
      retired.push(mem.id);
    } else {
      survivors.push(mem);
    }
  }

  const updated = survivors.map((mem) => {
    if (Object.prototype.hasOwnProperty.call(confidenceUpdates, mem.id)) {
      const delta = confidenceUpdates[mem.id];
      if (typeof delta === 'number' && Number.isFinite(delta)) {
        return { ...mem, confidence: clamp01(mem.confidence + delta) };
      }
    }
    return mem;
  });

  const existingIds = new Set(updated.map((m) => m.id));
  const appended = [];
  for (const mem of newMemories) {
    if (existingIds.has(mem.id)) continue;
    existingIds.add(mem.id);
    appended.push(mem);
  }

  return { memories: [...updated, ...appended], retired, appended: appended.map((m) => m.id) };
}

export function summarize(memories) {
  const list = Array.isArray(memories) ? memories.map(normalizeMemory).filter(Boolean) : [];
  const counts = {};
  for (const t of MEMORY_TYPES) counts[t] = 0;
  let active = 0;
  for (const mem of list) {
    if (mem.retired) continue;
    active += 1;
    counts[mem.type] += 1;
  }
  return { total: list.length, active, counts };
}

function formatRetrieved(items) {
  if (items.length === 0) return 'No governed memory matched the current task context.';
  return items
    .map((m, i) => {
      const head = `${i + 1}. [${m.type}] ${m.routingCategory} @ ${m.scope} (score=${m.score.toFixed(3)}, confidence=${m.confidence.toFixed(2)})`;
      return m.content ? `${head}\n   ${m.content}` : head;
    })
    .join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.systemPrompt) {
    throw new Error('healthflow-governed-memory requires ctx.systemPrompt');
  }
  const weights = normalizeWeights(config.weights);
  const budget = normalizeBudget(config.budget);
  const state = {
    memories: Array.isArray(config.memories) ? config.memories.map(normalizeMemory).filter(Boolean) : [],
    context: normalizeContext(config.context),
  };

  const service = {
    setContext(next) {
      state.context = normalizeContext(next);
    },
    getContext() {
      return { ...state.context };
    },
    addMemories(list) {
      const added = [];
      const existing = new Set(state.memories.map((m) => m.id));
      for (const raw of Array.isArray(list) ? list : []) {
        const mem = normalizeMemory(raw);
        if (!mem || existing.has(mem.id)) continue;
        existing.add(mem.id);
        state.memories.push(mem);
        added.push(mem.id);
      }
      return added;
    },
    retrieve(overrides = {}) {
      return retrieve(state.memories, overrides.context || state.context, {
        weights: overrides.weights || weights,
        budget: overrides.budget || budget,
      });
    },
    writeback(candidates, outcome) {
      const { accepted, rejected } = filterWriteback(candidates, outcome);
      const added = service.addMemories(accepted);
      return { added, rejected };
    },
    lifecycle(updates) {
      const result = applyLifecycle(state.memories, updates);
      state.memories = result.memories;
      return { retired: result.retired, appended: result.appended };
    },
    snapshot() {
      return { memories: state.memories.map((m) => ({ ...m })), context: { ...state.context } };
    },
    summary() {
      return summarize(state.memories);
    },
  };

  ctx.provide('healthflowGovernedMemory', service);

  ctx.systemPrompt.section({
    name: 'healthflow-governed-memory',
    order: 60,
    text: () => {
      const items = service.retrieve();
      const stats = service.summary();
      return [
        'Governed EHR experience memory (HealthFlow-style, bounded retrieval):',
        `active memories: ${stats.active} / ${stats.total}`,
        formatRetrieved(items),
      ].join('\n');
    },
  });

  ctx.systemPrompt.context({
    name: 'healthflow-governed-memory-context',
    order: 60,
    text: () => {
      const c = state.context;
      return [
        `taskFamily=${c.taskFamily ?? 'none'}`,
        `datasetSignature=${c.datasetSignature ?? 'none'}`,
        `schemaTags=${c.schemaTags.join(',') || 'none'}`,
        `riskTags=${c.riskTags.join(',') || 'none'}`,
      ].join('; ');
    },
  });

  return service;
}

export function makeMemory(partial) {
  const base = {
    id: partial && partial.id ? partial.id : randomUUID(),
    type: partial && partial.type,
    routingCategory: partial && partial.routingCategory,
    scope: partial && partial.scope,
    taskFamily: partial && partial.taskFamily,
    datasetSignature: partial && partial.datasetSignature,
    schemaTags: partial && partial.schemaTags,
    riskTags: partial && partial.riskTags,
    operationTags: partial && partial.operationTags,
    confidence: partial && partial.confidence,
    outcome: partial && partial.outcome,
    content: partial && partial.content,
  };
  return normalizeMemory(base);
}
