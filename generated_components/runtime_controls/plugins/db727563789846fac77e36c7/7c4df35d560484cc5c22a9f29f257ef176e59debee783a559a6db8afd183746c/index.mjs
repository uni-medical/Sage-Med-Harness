// LOCKED: false
import crypto from 'node:crypto';

export const name = 'stam-context-memory';
export const inject = ['systemPrompt', 'tools'];

export const DEFAULTS = {
  simThreshold: 0.35,
  graphThreshold: 0.2,
  impactCandidateLimit: 24,
  activeBudget: 8,
  historyBudget: 4,
  gateLambda: 0.45,
  gateMaxQuerySimilarity: 0.55,
  extractor: 'local'
};

function norm(s) {
  return (typeof s === 'string' ? s : '')
    .toLowerCase()
    .replace(/[`~!@#$%^&*\\|;\:{}_"<>?\/\['\]\-]/g, ' ')
    .replace(/[：；（）【】《》、，。！？]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokens(s) {
  const n = norm(s);
  return n ? n.split(' ').filter(Boolean) : [];
}

const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'and', 'or', 'in', 'on', 'is', 'are', 'was', 'were', 'be', 'been', 'has', 'have', 'had', 'patient', 'pt', 'with', 'for', 'at', 'as', 'by', 'from', 'that', 'this', 'it', 'its']);

function contentTokens(s) {
  return tokens(s).filter(t => !STOP.has(t));
}

export function tokenSet(s) {
  return new Set(contentTokens(s));
}

export function jaccardsimilar(a, b) {
  const A = tokenSet(a);
  const B = tokenSet(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  return inter / (A.size + B.size - inter);
}

export function cosineTokens(a, b) {
  const A = new Map();
  const B = new Map();
  const ta = contentTokens(a);
  const tb = contentTokens(b);
  for (const t of ta) A.set(t, (A.get(t) ?? 0) + 1);
  for (const t of tb) B.set(t, (B.get(t) ?? 0) + 1);
  if (A.size === 0 || B.size === 0) return 0;
  const na = Math.sqrt([...A.values()].reduce((s, v) => s + v * v, 0));
  const nb = Math.sqrt([...B.values()].reduce((s, v) => s + v * v, 0));
  let dot = 0;
  for (const [t, v] of A) if (B.has(t)) dot += v * B.get(t);
  return dot / (na * nb);
}

/** Lexical similarity: 0.7 cosine + 0.3 jaccard of content tokens. */
export function similarity(a, b) {
  return 0.7 * cosineTokens(a, b) + 0.3 * jaccardsimilar(a, b);
}

export function splitAtomic(entryText) {
  const raw = typeof entryText === 'string' ? entryText : (entryText?.text ?? '');
  const parts = raw.split(/(?<=[^0-9])[.。;；\n]+|(?<=[0-9])[。;；\n]+/).map(p => p.trim()).filter(p => p.length > 0);
  return parts.map(p => ({ text: p }));
}

const UPDATE_SIG = /(increase|decrease|discontinu|stop|start|switch|change|resolv|resol|new|starts?|now|postpon|hold|reduce|replaced|initiate|added|discontinued|withdrawn?|交接|改为|停用|新增|更换)/i;
const EARLIER_SIG = /(no longer|not now|previous|former|earlier|historal|old|was|过去的|曾|早期|原)/i;

/**
 * Judgement used by the update step: does `newAtomText` establish that `oldText`
 * no longer describes the current state?
 *  - Only an atom that signals a state change can supersede.
 *  - The old memory must be a lexical variant of the same subject: the shared
 *    content words must cover at least half of the old assertion's content words.
 *    A shared subject word is therefore required even when the new atom carries
 *    a reformulated value ("10 units" -> "20 units daily"), while two assertions
 *    that only share an incidental token are not treated as the same subject.
 */
export function detectSupersession(newAtomText, oldText) {
  if (!UPDATE_SIG.test(newAtomText)) return null;
  const nt = [...new Set(contentTokens(newAtomText))];
  const ot = [...new Set(contentTokens(oldText))];
  if (nt.length === 0 || ot.length === 0) return null;
  const nset = new Set(nt);
  const shared = ot.filter(t => nset.has(t));
  if (shared.length === 0) return null;
  const coverage = shared.length / ot.length;
  if (coverage < 0.5) return null;
  if (EARLIER_SIG.test(newAtomText) && similarity(newAtomText, oldText) >= 0.7) {
    return { reason: 'describes earlier state', current: false };
  }
  return { reason: 'supersession by new evidence', current: false, supersede: true };
}

function hashId(prefix) {
  return prefix + '-' + crypto.randomUUID().slice(0, 8);
}

export function createStore() {
  return {
    active: [],
    history: [],
    graph: [],
    queriesSeen: 0
  };
}

function ensureStore(stores, sessionId) {
  const id = sessionId ?? 'default';
  if (!stores.has(id)) stores.set(id, createStore());
  return stores.get(id);
}

function graphNeighbors(store, memoryId) {
  const nbrs = new Map();
  for (const e of store.graph) {
    if (e.from === memoryId) nbrs.set(e.to, Math.max(nbrs.get(e.to) ?? 0, e.weight));
    if (e.to === memoryId) nbrs.set(e.from, Math.max(nbrs.get(e.from) ?? 0, e.weight));
  }
  return nbrs;
}

function linkRelations(store, newId, newText, targetStoreIds) {
  const linked = [];
  for (const id of targetStoreIds) {
    const all = [...store.active, ...store.history];
    const target = all.find(m => m.id === id);
    if (!target) continue;
    const w = similarity(newText, target.text);
    if (w >= DEFAULTS.graphThreshold) {
      store.graph.push({ from: newId, to: id, type: w > 0.6 ? 'strong' : 'related', weight: Number(w.toFixed(3)) });
      linked.push(id);
    }
  }
  return linked;
}

function retrieveImpacts(store, atomText, cfg) {
  const sims = [];
  for (const m of [...store.active, ...store.history]) {
    const s = similarity(atomText, m.text);
    if (s >= cfg.simThreshold) sims.push({ id: m.id, score: s, channel: 'semantic' });
  }
  sims.sort((a, b) => b.score - a.score);
  const seen = new Map();
  for (const c of sims.slice(0, DEFAULTS.impactCandidateLimit)) {
    seen.set(c.id, { id: c.id, score: c.score, channel: c.channel });
  }
  const seedIds = [...seen.keys()];
  for (const sid of seedIds) {
    for (const [nid, w] of graphNeighbors(store, sid)) {
      if (seen.has(nid)) continue;
      if (w >= DEFAULTS.graphThreshold) {
        seen.set(nid, { id: nid, score: w, channel: 'graph' });
      }
    }
  }
  return [...seen.values()];
}

export function applyUpdate(store, entryText, cfg) {
  const conf = { ...DEFAULTS, ...(cfg ?? {}) };
  const atoms = splitAtomic(entryText);
  const created = [];
  const transitions = [];
  const deleteProposals = [];
  for (const atom of atoms) {
    const atomId = hashId('m');
    const record = { id: atomId, text: atom.text, store: 'ACTIVE', createdAt: Date.now ? Date.now() : 0 };
    // A memory describing an earlier state goes straight to HISTORY (STAM: "it may be incorporated directly into HISTORY")
    // and does not supersede anything on its own.
    const describesEarlier = EARLIER_SIG.test(atom.text) && !UPDATE_SIG.test(atom.text);
    const candidates = retrieveImpacts(store, atom.text, conf);
    const transitioned = [];
    const newIsUpdater = UPDATE_SIG.test(atom.text);
    for (const c of candidates) {
      if (describesEarlier) break;
      if (!newIsUpdater) continue;
      const old = [...store.active, ...store.history].find(m => m.id === c.id);
      if (!old) continue;
      if (old.store !== 'ACTIVE') continue;
      const verdict = detectSupersession(atom.text, old.text);
      if (verdict && verdict.current === false && verdict.supersede) {
        if (old.store === 'ACTIVE') {
          old.store = 'HISTORY';
          old.replacedBy = atomId;
          old.reason = verdict.reason;
          transitioned.push({ from: old.id, to: atomId, reason: verdict.reason });
          const idx = store.active.findIndex(m => m.id === old.id);
          if (idx >= 0) store.active.splice(idx, 1);
          store.history.push(old);
        }
      }
    }
    if (describesEarlier) record.store = 'HISTORY';
    (describesEarlier ? store.history : store.active).push(record);
    // Graph links are only added to ACTIVE memories; relations of HISTORY memories are preserved but never extended.
    linkRelations(store, atomId, atom.text, candidates.map(c => c.id), conf);
    created.push(record);
    transitions.push(...transitioned);
    if (/no longer useful|obsolete|not needed|可删除/i.test(atom.text)) {
      deleteProposals.push({ id: atomId, reason: 'updater delete proposal (not applied)' });
    }
  }
  return { created, transitions, deleteProposals };
}

export function storeGate(query, store, cfg) {
  const conf = { ...DEFAULTS, ...(cfg ?? {}) };
  const qt = tokenSet(query);
  if (qt.size === 0 || store.history.length === 0) return { includeHistory: false, score: 0 };
  let bestACtive = 0;
  for (const m of store.active) {
    const s = similarity(query, m.text);
    if (s > bestACtive) bestACtive = s;
  }
  let bestHistory = 0;
  for (const h of store.history) {
    const s = similarity(query, h.text);
    if (s > bestHistory) bestHistory = s;
  }
  const include = bestHistory >= conf.gateLambda && bestHistory + conf.gateLambda - conf.gateMaxQuerySimilarity > bestACtive;
  return { includeHistory: include, score: Number(bestHistory.toFixed(4)) };
}

function ranked(storeSelection, query, budget) {
  return storeSelection
    .map(m => ({ m, s: similarity(query, m.text) }))
    .filter(x => x.s > 0)
    .sort((a, b) => b.s - a.s || a.m.id.localeCompare ? a.m.id.localeCompare(b.m.id) : 0)
    .slice(0, budget)
    .map(x => x.m);
}

export function retrieveEvidence(query, store, cfg) {
  const conf = { ...DEFAULTS, ...(cfg ?? {}) };
  const gate = storeGate(query, store, conf);
  const activeHits = ranked(store.active, query, conf.activeBudget);
  const histHits = gate.includeHistory ? ranked(store.history, query, conf.historyBudget) : [];
  return { gate, active: activeHits, history: histHits };
}

export function renderEvidence(query, store, cfg) {
  const ev = retrieveEvidence(query, store, cfg);
  const lines = ['[STAM Memory Evidence]'];
  lines.push('Query: ' + query);
  if (ev.active.length > 0) {
    lines.push('ACTIVE:');
    for (const m of ev.active) lines.push('- ' + m.text);
  } else {
    lines.push('ACTIVE: (none)');
  }
  if (ev.gate.includeHistory) {
    lines.push('HISTORY:');
    if (ev.history.length > 0) {
      for (const h of ev.history) {
        const suc = h.replacedBy ? ' [superseded by ' + h.replacedBy + ']' : '';
        lines.push('- ' + h.text + suc);
      }
    } else lines.push('HISTORY: (none)');
  } else {
    lines.push('HISTORY: omitted by store gate (score ' + ev.gate.score + ')');
  }
  return lines.join('\n');
}

function findSupersession(store, atomText, cfg) {
  // Prefer a clean supersession verdict over a "describes earlier state" one.
  const all = [...store.active, ...store.history];
  let currentReason = null;
  for (const c of retrieveImpacts(store, atomText, cfg)) {
    const old = all.find(m => m.id === c.id);
    if (!old || old.store !== 'ACTIVE') continue;
    const verdict = detectSupersession(atomText, old.text);
    if (!verdict) continue;
    if (verdict.supersede) return { id: old.id, verdict };
    if (verdict.current === false) return { id: old.id, verdict };
    if (!currentReason) currentReason = { id: old.id, verdict };
  }
  return currentReason;
}

export function createPlugin() {
  const stores = new Map();
  const sections = [];
  const tools = [];

  function resolveSessionId(exec) {
    return exec?.agent?.session?.id ?? 'default';
  }

  function currentQuery(sessionId) {
    const s = stores.get(sessionId);
    return s?.lastQuery ?? '';
  }

  return {
    stores,
    sections,
    tools,
    resolveSessionId,
    currentQuery,
    recordQuery(sessionId, query) {
      const st = ensureStore(stores, sessionId);
      st.lastQuery = query;
      st.queriesSeen += 1;
      return st;
    },
    ingestEntry(sessionId, entryText, cfg) {
      const st = ensureStore(stores, sessionId);
      return applyUpdate(st, entryText, cfg);
    },
    assembleSection(config) {
      const cfg = { ...DEFAULTS, ...(config ?? {}) };
      return (assembleCtx) => {
        const sid = assembleCtx?.session?.id ?? assembleCtx?.sessionId ?? 'default';
        const st = stores.get(sid);
        const q = st?.lastQuery ?? '';
        if (!st) return '[STAM Memory Evidence]\nACTIVE: (empty)'; 
        return renderEvidence(q, st, cfg);
      };
    }
  };
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const p = createPlugin();

  const sectionDef = {
    name: 'stam-context-memory-evidence',
    order: 850,
    text: p.assembleSection(cfg)
  };
  ctx.systemPrompt.section(sectionDef);
  p.sections.push(sectionDef.name);

  const ingestTool = {
    name: 'stam_memory_ingest',
    description: 'Ingest a new clinical session entry into the state-transition-aware memory.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        entry: { type: 'string' }
      },
      required: ['sessionId', 'entry']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (typeof args.sessionId !== 'string' || typeof args.entry !== 'string') {
        throw new Error('sessionId and entry must be strings');
      }
      const effective = args.sessionId === '' ? p.resolveSessionId(exec) : args.sessionId;
      const res = p.ingestEntry(effective, args.entry, cfg);
      return { sessionId: effective, ...res };
    }
  };
  ctx.tools?.register?.(ingestTool);

  const setQueryTool = {
    name: 'stam_memory_query',
    description: 'Record the current question so the store gate and evidence retrieval can be recomputed.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        query: { type: 'string' }
      },
      required: ['sessionId', 'query']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (typeof args.query !== 'string') throw new Error('query must be string');
      const effective = args.sessionId === '' ? p.resolveSessionId(exec) : args.sessionId;
      const st = p.recordQuery(effective, args.query);
      const ev = retrieveEvidence(args.query, st, cfg);
      return {
        sessionId: effective,
        gate: ev.gate,
        active: ev.active.map(m => ({ id: m.id, text: m.text })),
        history: ev.history.map(m => ({ id: m.id, text: m.text, replacedBy: m.replacedBy ?? null, reason: m.reason ?? null }))
      };
    }
  };
  ctx.tools?.register?.(setQueryTool);

  const viewTool = {
    name: 'stam_memory_state',
    description: 'Read the maintained memory state (ACTIVE, HISTORY, graph edges) for a session.',
    parameters: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const effective = args.sessionId === '' ? p.resolveSessionId(exec) : args.sessionId;
      const st = ensureStore(p.stores, effective);
      return {
        sessionId: effective,
        active: st.active.map(m => ({ id: m.id, text: m.text })),
        history: st.history.map(m => ({ id: m.id, text: m.text, reason: m.reason ?? null, replacedBy: m.replacedBy ?? null })),
        graphEdges: st.graph.length
      };
    }
  };
  ctx.tools?.register?.(viewTool);

  return;
}
