// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'hf-context-memory-e0fffd';
export const inject = ['systemPrompt'];

/** @typedef {Object} MemoryItem @property {string} id @property {string} memory_type @property {string} routing_category @property {string} applicability_scope @property {string=} task_family @property {string=} dataset_signature @property {string[]=} schema_tags @property {string[]=} risk_tags @property {number=} confidence @property {boolean=} active */
/** @typedef {Object} TaskProfile @property {string=} task_family @property {string=} dataset_signature @property {string[]=} schema_tags @property {string[]=} risk_tags @property {string[]=} seen_failure_modes */

export const MEMORY_TYPES = ['safeguard', 'workflow', 'dataset_anchor', 'code_snippet'];
export const WRITEBACK_TYPES = {
  failed: ['safeguard'],
  recovered: ['safeguard', 'workflow', 'code_snippet'],
  success: ['safeguard', 'workflow', 'dataset_anchor', 'code_snippet'],
};
export const SCORE_WEIGHTS = { task: 1, dataset: 1, schema: 1, risk: 1, conf: 1 };
export const GLOBAL_BUDGET = 6;
export const TYPE_BUDGET = 2;

function _toSet(v) {
  return new Set(Array.isArray(v) ? v : []);
}

function _arr(v) {
  return Array.isArray(v) ? v : [];
}

function _overlapScore(a, b) {
  const sa = _toSet(a);
  const sb = _toSet(b);
  if (sa.size === 0 && sb.size === 0) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

/** 资格门控（按记忆类型） */
export function isEligible(item, ct) {
  if (!item || item.active === false) return false;
  const ty = item.memory_type;
  const c = ct || {};
  if (ty === 'safeguard') return _overlapScore(item.risk_tags, c.risk_tags) > 0;
  if (ty === 'dataset_anchor') return !!item.dataset_signature && item.dataset_signature === c.dataset_signature;
  if (ty === 'workflow') return !!item.task_family && item.task_family === c.task_family;
  if (ty === 'code_snippet') return _overlapScore(item.schema_tags, c.schema_tags) > 0;
  return false;
}

/** 归一化加权兼容性评分 */
export function scoreItem(item, ct, weights = SCORE_WEIGHTS) {
  const c = ct || {};
  const stask = item.task_family && item.task_family === c.task_family ? 1 : 0;
  const sdataset = item.dataset_signature && item.dataset_signature === c.dataset_signature ? 1 : 0;
  const sschema = _overlapScore(item.schema_tags, c.schema_tags);
  const srisk = _overlapScore(item.risk_tags, c.risk_tags);
  const raw = Number(item.confidence);
  const sconf = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
  const w = weights || SCORE_WEIGHTS;
  const sumw = (w.task || 0) + (w.dataset || 0) + (w.schema || 0) + (w.risk || 0) + (w.conf || 0);
  if (sumw <= 0) return 0;
  const total = (w.task || 0) * stask + (w.dataset || 0) * sdataset + (w.schema || 0) * sschema + (w.risk || 0) * srisk + (w.conf || 0) * sconf;
  return total / sumw;
}

/** 检索：资格门控 → 评分 → 冲突去重 → 全局/每类预算截断 */
export function retrieve(memories, ct, opts = {}) {
  const K = Number.isInteger(opts.K) ? opts.K : GLOBAL_BUDGET;
  const Ktype = Number.isInteger(opts.Ktype) ? opts.Ktype : TYPE_BUDGET;
  const weights = opts.weights || SCORE_WEIGHTS;
  const el = [];
  for (const it of _arr(memories)) {
    if (!isEligible(it, ct)) continue;
    el.push({ item: it, score: scoreItem(it, ct, weights) });
  }
  el.sort((a, b) => b.score - a.score || String(a.item.id).localeCompare(String(b.item.id)));
  const seen = new Set();
  const dedup = [];
  for (const e of el) {
    const key = e.item.memory_type + '\u0000' + (e.item.routing_category || '') + '\u0000' + (e.item.applicability_scope || '');
    if (seen.has(key)) continue;
    seen.add(key);
    dedup.push(e);
  }
  const perType = {};
  const out = [];
  for (const e of dedup) {
    if (out.length >= K) break;
    const ty = e.item.memory_type;
    const n = perType[ty] || 0;
    if (n >= Ktype) continue;
    perType[ty] = n + 1;
    out.push(e.item);
  }
  return out;
}

/** 终局写回：删除 D_t → 非退役更新 U_t → 门控追加 E_new */
export function applyTerminalUpdate(memories, payload) {
  const dt = _toSet((payload && payload.Dt) || []);
  const keep = [];
  const index = new Map();
  for (const it of _arr(memories)) {
    if (dt.has(it.id)) continue;
    const copy = { ...it };
    index.set(it.id, copy);
    keep.push(copy);
  }
  for (const act of _arr(payload && payload.Ut)) {
    const it = index.get(act.id);
    if (!it) continue;
    if (act.action === 'delete' || act.action === 'retire') continue;
    if (Number.isFinite(act.confidence)) it.confidence = Math.min(1, Math.max(0, act.confidence));
  }
  const ot = payload && payload.outcome;
  const perm = WRITEBACK_TYPES[ot];
  const added = [];
  if (perm) {
    for (const ne of _arr(payload && payload.Enew)) {
      if (!perm.includes(ne.memory_type)) continue;
      const copy = { ...ne, active: ne.active !== false };
      keep.push(copy);
      added.push(copy);
    }
  }
  return { memores: keep, added };
}

function _render(ri) {
  if (!ri || ri.length === 0) return '';
  const lines = ['[hf-context-memory] 本轮规划上下文 Ri：'];
  for (const it of ri) {
    lines.push('- (' + it.memory_type + ') ' + (it.guidance || it.id));
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  const K = config?.K ?? GLOBAL_BUDGET;
  const Ktype = config?.Ktype ?? TYPE_BUDGET;
  const weights = config?.weights ?? SCORE_WEIGHTS;
  let memores = Array.isArray(config?.initialMemores) ? config.initialMemores.map(m => ({ ...m })) : [];
  const state = { ct: null, ris: [] };

  const sectionName = name + '/planning-context';
  const disposeSection = ctx.systemPrompt.section({
    name: sectionName,
    order: 1000,
    text: () => {
      if (!state.ct) return '';
      const ri = retrieve(memores, state.ct, { K, Ktype, weights });
      state.ris.push(ri);
      return _render(ri);
    },
  });

  const onTerminal = (session, payload) => {
    const res = applyTerminalUpdate(memores, payload);
    memores = res.memores;
    return res;
  };
  const onTerminalMsg = (session, payload) => onTerminal(session, payload);
  const offTerminal = ctx.on ? ctx.on(name + '/terminal', onTerminalMsg) : undefined;

  const dispose = () => {
    if (typeof disposeSection === 'function') disposeSection();
    if (typeof offTerminal === 'function') offTerminal();
  };
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose);

  const api = {
    setTaskProfile(ct) { state.ct = ct || null; },
    setMemories(next) { memores = Array.isArray(next) ? next : []; },
    getMemories() { return memores; },
    retieve(ct) { return retrieve(memores, ct || state.ct, { K, Ktype, weights }); },
    applyTerminalUpdate: (payload) => onTerminal(null, payload),
    lastRetrieval: () => state.ris[state.ris.length - 1] || [],
  };
  if (typeof ctx.provide === 'function') ctx.provide(name, api);
  return undefined;
}