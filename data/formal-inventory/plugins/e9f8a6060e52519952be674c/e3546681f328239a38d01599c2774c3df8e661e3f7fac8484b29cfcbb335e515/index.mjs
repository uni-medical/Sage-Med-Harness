// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'stam-state-memory';
export const inject = ['systemPrompt'];

const RELATION_TYPES = [
  'restatement',
  'same-condition-thread',
  'drug-interaction',
  'systemic-link',
  'causal',
  'treatment-for',
  'monitoring-for',
];

const DIRECTED_RELATIONS = new Set(['causal', 'treatment-for', 'monitoring-for']);

const DEFAULT_CONFIG = {
  activeBudget: 8,
  historyBudget: 4,
  impactSemanticBudget: 12,
  impactGraphBudget: 12,
  storeGateThreshold: 0.35,
  historyNecessityThreshold: 0.5,
  deletionThreshold: 0.85,
  protectedKeys: [],
  sectionName: 'stam-state-memory',
  sectionOrder: 40,
  contextName: 'stam-state-memory',
  contextOrder: 40,
};

function normalizeConfig(config) {
  const cfg = { ...DEFAULT_CONFIG };
  if (config && typeof config === 'object') {
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (config[key] !== undefined) cfg[key] = config[key];
    }
  }
  if (!Number.isInteger(cfg.activeBudget) || cfg.activeBudget < 0) {
    throw new Error('stam-state-memory: activeBudget must be a non-negative integer');
  }
  if (!Number.isInteger(cfg.historyBudget) || cfg.historyBudget < 0) {
    throw new Error('stam-state-memory: historyBudget must be a non-negative integer');
  }
  if (!Number.isInteger(cfg.impactSemanticBudget) || cfg.impactSemanticBudget < 0) {
    throw new Error('stam-state-memory: impactSemanticBudget must be a non-negative integer');
  }
  if (!Number.isInteger(cfg.impactGraphBudget) || cfg.impactGraphBudget < 0) {
    throw new Error('stam-state-memory: impactGraphBudget must be a non-negative integer');
  }
  for (const key of ['storeGateThreshold', 'historyNecessityThreshold', 'deletionThreshold']) {
    if (typeof cfg[key] !== 'number' || Number.isNaN(cfg[key])) {
      throw new Error(`stam-state-memory: ${key} must be a number`);
    }
  }
  if (!Array.isArray(cfg.protectedKeys)) {
    throw new Error('stam-state-memory: protectedKeys must be an array');
  }
  if (typeof cfg.sectionName !== 'string' || cfg.sectionName.length === 0) {
    throw new Error('stam-state-memory: sectionName must be a non-empty string');
  }
  if (typeof cfg.contextName !== 'string' || cfg.contextName.length === 0) {
    throw new Error('stam-state-memory: contextName must be a non-empty string');
  }
  return cfg;
}

function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

function termFrequency(tokens) {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
}

function cosineSimilarity(aText, bText) {
  if (typeof aText !== 'string' || typeof bText !== 'string') return 0;
  if (aText === bText) return tokenize(aText).length > 0 ? 1 : 0;
  const a = termFrequency(tokenize(aText));
  const b = termFrequency(tokenize(bText));
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  for (const [k, v] of a) {
    if (b.has(k)) dot += v * b.get(k);
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function stableId(prefix, text) {
  const h = createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
  return `${prefix}-${h}`;
}

// Deterministic atomic extraction: one assertion per clause.
// Each assertion: { id, key, value, polarity, status, text, sourceIndex }
function extractAtomicMemories(entryText, sourceIndex = 0) {
  if (typeof entryText !== 'string') {
    throw new Error('stam-state-memory: entryText must be a string');
  }
  const clauses = entryText
    .split(/[.;\n]+/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  const out = [];
  for (const clause of clauses) {
    const lower = clause.toLowerCase();
    const negated = /\b(denies|no longer|not|without|resolved|discontinued|stopped|negative for)\b/.test(lower);
    const resolved = /\b(resolved|discontinued|stopped|no longer)\b/.test(lower);
    const keyMatch = clause.match(/^([a-z][a-z0-9 _-]{1,40}?)\s*(?:[:=]|\bis\b|\bwas\b|\bnow\b)/i);
    let key = keyMatch ? keyMatch[1].trim().toLowerCase().replace(/\s+/g, '-') : null;
    if (!key) {
      const words = tokenize(clause);
      key = words.length > 0 ? words.slice(0, 2).join('-') : 'unknown';
    }
    out.push({
      id: stableId('m', `${sourceIndex}:${clause}`),
      key,
      value: clause,
      polarity: negated ? 'negative' : 'positive',
      status: resolved ? 'resolved' : 'ongoing',
      text: clause,
      sourceIndex,
    });
  }
  return out;
}

// Clinical role hints let the relation linker connect a medication assertion to
// the condition it treats (and a monitoring assertion to what it monitors),
// rather than only linking assertions that share literal tokens.
function classifyClinicalRole(text) {
  const lower = typeof text === 'string' ? text.toLowerCase() : '';
  return {
    medication: /\b(dose|dosage|mg|mcg|units?|medication|prescription|tablet|capsule|infusion|injection|drug|therapy|regimen)\b/.test(lower),
    monitoring: /\b(monitor|monitoring|lab|labs|test|tests|panel|measurement|measurements|screen|screening)\b/.test(lower),
    condition: /\b(pain|pressure|elevated|hypertension|hypotension|diabetes|infection|fever|symptom|symptoms|condition|diagnosis|disease|syndrome|swelling|edema|nausea|fatigue|dyspnea|breath|resolved)\b/.test(lower),
  };
}

function inferRelationType(a, b) {
  if (a.key === b.key) return 'restatement';
  const aTokens = new Set(tokenize(a.text));
  const bTokens = new Set(tokenize(b.text));
  let shared = 0;
  for (const t of aTokens) if (bTokens.has(t)) shared += 1;
  if (shared >= 2) return 'same-condition-thread';
  const aRole = classifyClinicalRole(a.text);
  const bRole = classifyClinicalRole(b.text);
  if ((aRole.medication && bRole.condition) || (aRole.condition && bRole.medication)) {
    return 'treatment-for';
  }
  if ((aRole.monitoring && bRole.condition) || (aRole.condition && bRole.monitoring)) {
    return 'monitoring-for';
  }
  if (aRole.medication && bRole.medication) return 'drug-interaction';
  if (aRole.monitoring || bRole.monitoring) return 'monitoring-for';
  if (/treat|therapy|regimen/.test(a.text.toLowerCase()) || /treat|therapy|regimen/.test(b.text.toLowerCase())) {
    return 'treatment-for';
  }
  return 'systemic-link';
}

function isClinicalAffinity(type) {
  return type === 'drug-interaction' || type === 'causal' || type === 'treatment-for' || type === 'monitoring-for';
}

// Directed relations point from the treating/monitoring/causing assertion to
// the condition it applies to. Undirected relations keep the new-memory-first
// orientation used by the rest of the write path.
function relationEndpoints(type, newMemory, activeMemory) {
  if (type === 'treatment-for' || type === 'monitoring-for') {
    const newRole = classifyClinicalRole(newMemory.text);
    const activeRole = classifyClinicalRole(activeMemory.text);
    const roleKey = type === 'treatment-for' ? 'medication' : 'monitoring';
    if (newRole[roleKey] && !activeRole[roleKey]) {
      return { from: newMemory.id, to: activeMemory.id };
    }
    if (!newRole[roleKey] && activeRole[roleKey]) {
      return { from: activeMemory.id, to: newMemory.id };
    }
  }
  return { from: newMemory.id, to: activeMemory.id };
}

function linkRelations(newMemories, activeMemories, similarityFn) {
  const edges = [];
  for (const nm of newMemories) {
    const scored = activeMemories
      .map((am) => ({
        am,
        score: similarityFn(nm.text, am.text),
        type: inferRelationType(nm, am),
      }))
      .filter((x) => x.score > 0 || isClinicalAffinity(x.type))
      .sort((x, y) => y.score - x.score || (x.am.id < y.am.id ? -1 : 1));
    const top = scored.slice(0, 3);
    for (const { am, score, type } of top) {
      const weight = score > 0 ? score : 0.05;
      const endpoints = relationEndpoints(type, nm, am);
      edges.push({
        ...endpoints,
        type,
        directed: DIRECTED_RELATIONS.has(type),
        weight,
      });
    }
  }
  return edges;
}

function impactRetrieval(newMemories, activeMemories, historyMemories, edges, cfg, similarityFn) {
  const pool = [...activeMemories, ...historyMemories];
  const semantic = pool
    .map((m) => {
      let best = 0;
      for (const nm of newMemories) {
        const s = similarityFn(nm.text, m.text);
        if (s > best) best = s;
      }
      return { m, score: best };
    })
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score || (x.m.id < y.m.id ? -1 : 1))
    .slice(0, cfg.impactSemanticBudget);

  const newIds = new Set(newMemories.map((m) => m.id));
  const graphScores = new Map();
  for (const e of edges) {
    let neighborId;
    if (newIds.has(e.from) && !newIds.has(e.to)) neighborId = e.to;
    else if (newIds.has(e.to) && !newIds.has(e.from)) neighborId = e.from;
    else continue;
    const prev = graphScores.get(neighborId) || 0;
    if (e.weight > prev) graphScores.set(neighborId, e.weight);
  }
  const graph = [...graphScores.entries()]
    .map(([id, score]) => ({ m: pool.find((p) => p.id === id), score }))
    .filter((x) => x.m)
    .sort((x, y) => y.score - x.score || (x.m.id < y.m.id ? -1 : 1))
    .slice(0, cfg.impactGraphBudget);

  const union = new Map();
  for (const { m, score } of semantic) union.set(m.id, { m, score, channel: 'semantic' });
  for (const { m, score } of graph) {
    if (!union.has(m.id)) union.set(m.id, { m, score, channel: 'graph' });
  }
  return [...union.values()].sort((x, y) => y.score - x.score || (x.m.id < y.m.id ? -1 : 1));
}

// Deterministic state transition: decide which ACTIVE memories are superseded.
function decideTransitions(newMemories, candidates) {
  const transitions = [];
  for (const nm of newMemories) {
    for (const { m } of candidates) {
      if (m.store !== 'active') continue;
      if (m.key !== nm.key) continue;
      if (m.id === nm.id) continue;
      const superseded =
        (nm.polarity === 'negative' && m.polarity === 'positive') ||
        (nm.status === 'resolved' && m.status !== 'resolved') ||
        (nm.polarity === 'positive' && m.polarity === 'positive' && nm.text !== m.text);
      if (superseded) {
        const reason = nm.status === 'resolved'
          ? 'resolved-by-newer-evidence'
          : nm.polarity === 'negative'
            ? 'negated-by-newer-evidence'
            : 'superseded-by-newer-value';
        transitions.push({
          memoryId: m.id,
          reason,
          successorId: nm.id,
        });
      }
    }
  }
  const seen = new Set();
  return transitions.filter((t) => {
    if (seen.has(t.memoryId)) return false;
    seen.add(t.memoryId);
    return true;
  });
}

function createStore() {
  return {
    active: [],
    history: [],
    edges: [],
    transitions: [],
    deleted: [],
    nextSourceIndex: 0,
  };
}

function writeEntry(store, entryText, cfg, similarityFn) {
  const newMemories = extractAtomicMemories(entryText, store.nextSourceIndex);
  store.nextSourceIndex += 1;
  if (newMemories.length === 0) return { added: [], transitions: [] };

  const edges = linkRelations(newMemories, store.active, similarityFn);
  const candidates = impactRetrieval(newMemories, store.active, store.history, edges, cfg, similarityFn);
  const transitions = decideTransitions(newMemories, candidates);

  const transitionByMemory = new Map(transitions.map((t) => [t.memoryId, t]));
  const moved = [];
  const remainingActive = [];
  for (const m of store.active) {
    const t = transitionByMemory.get(m.id);
    if (t) {
      moved.push({
        ...m,
        store: 'history',
        transitionReason: t.reason,
        successorId: t.successorId,
        archivedAt: store.nextSourceIndex,
      });
    } else {
      remainingActive.push(m);
    }
  }

  const added = newMemories.map((m) => ({
    ...m,
    store: m.status === 'resolved' ? 'history' : 'active',
    transitionReason: m.status === 'resolved' ? 'resolved-at-write' : null,
    successorId: null,
    archivedAt: m.status === 'resolved' ? store.nextSourceIndex : null,
  }));

  store.active = [...remainingActive, ...added.filter((m) => m.store === 'active')];
  store.history = [...store.history, ...moved, ...added.filter((m) => m.store === 'history')];
  store.edges = [...store.edges, ...edges];
  store.transitions = [...store.transitions, ...transitions];

  return { added, transitions };
}

function retrieveFrom(store, query, budget, similarityFn) {
  if (budget <= 0) return [];
  return store
    .map((m) => ({ m, score: similarityFn(query, m.text) }))
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score || (x.m.id < y.m.id ? -1 : 1))
    .slice(0, budget);
}

function storeGate(query, activeHits, historyHits, cfg, similarityFn) {
  if (historyHits.length === 0) return { serveHistory: false, reason: 'no-history-candidates' };
  const bestActive = activeHits.length > 0 ? activeHits[0].score : 0;
  const bestHistory = historyHits[0].score;
  const necessity = bestHistory - bestActive;
  const serveHistory = bestHistory >= cfg.storeGateThreshold && necessity >= cfg.historyNecessityThreshold;
  return {
    serveHistory,
    reason: serveHistory ? 'history-necessary' : 'active-sufficient',
    bestActive,
    bestHistory,
    necessity,
  };
}

function readPath(store, query, cfg, similarityFn) {
  const activeHits = retrieveFrom(store.active, query, cfg.activeBudget, similarityFn);
  const historyHits = retrieveFrom(store.history, query, cfg.historyBudget, similarityFn);
  const gate = storeGate(query, activeHits, historyHits, cfg, similarityFn);
  return {
    active: activeHits,
    history: gate.serveHistory ? historyHits : [],
    gate,
  };
}

function deletionGate(store, cfg, scoreFn) {
  const protectedSet = new Set(cfg.protectedKeys);
  const removed = [];
  const kept = [];
  for (const m of store.history) {
    if (protectedSet.has(m.key)) {
      kept.push(m);
      continue;
    }
    const score = scoreFn(m);
    if (score >= cfg.deletionThreshold) removed.push({ ...m, deletionScore: score });
    else kept.push(m);
  }
  store.history = kept;
  store.deleted = [...store.deleted, ...removed];
  return removed;
}

function defaultDeletionScore(m) {
  const text = m.text.toLowerCase();
  if (/\b(temporary|transient|short-lived|next-day|planned)\b/.test(text)) return 0.95;
  if (/\b(ongoing|persistent|chronic|longitudinal|baseline)\b/.test(text)) return 0.05;
  return 0.4;
}

function renderActive(store) {
  if (store.active.length === 0) return 'ACTIVE: (empty)';
  const lines = store.active.map((m) => `- [${m.key}] ${m.text}`);
  return `ACTIVE (current state):\n${lines.join('\n')}`;
}

function renderHistory(hits) {
  if (hits.length === 0) return '';
  const lines = hits.map(({ m }) => {
    const succ = m.successorId ? ` -> successor ${m.successorId}` : '';
    const reason = m.transitionReason ? ` (reason: ${m.transitionReason})` : '';
    return `- [${m.key}] ${m.text}${reason}${succ}`;
  });
  return `HISTORY (superseded/resolved, for historical questions only):\n${lines.join('\n')}`;
}

function messageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content.trim();
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  const store = createStore();
  const similarityFn = cosineSimilarity;

  // The live host does not pass the current user query to prompt assembly. The
  // prompt is claimed from the durable inbox before assembly, so track that
  // real event per Agent and use it only for that Agent's next assembly.
  const claimedQueries = new Map();
  const rememberClaim = ({ agent, message, turn } = {}) => {
    if (!agent || typeof agent.id !== 'string') return;
    const text = messageText(message);
    if (text.length === 0) {
      claimedQueries.delete(agent.id);
      return;
    }
    claimedQueries.set(agent.id, {
      text,
      messageId: message && typeof message.id === 'string' ? message.id : null,
      turn,
    });
  };
  const discardClaim = ({ agent, message } = {}) => {
    if (!agent || typeof agent.id !== 'string') return;
    const claim = claimedQueries.get(agent.id);
    if (!claim) return;
    if (!message || claim.messageId === null || claim.messageId === message.id) {
      claimedQueries.delete(agent.id);
    }
  };
  const endTurn = (session, event) => {
    if (!event || event.type !== 'turn/end' || !event.data) return;
    for (const [agentId, claim] of claimedQueries) {
      if (agentId === session.id && claim.turn === event.data.turn) claimedQueries.delete(agentId);
    }
  };
  if (typeof ctx.on === 'function') {
    ctx.on('agent/inbox/claimed', rememberClaim, { global: true });
    ctx.on('agent/inbox/discarded', discardClaim, { global: true });
    ctx.on('session/event', endTurn, { global: true });
  }

  const service = {
    write(entryText) {
      return writeEntry(store, entryText, cfg, similarityFn);
    },
    read(query) {
      if (typeof query !== 'string') throw new Error('stam-state-memory: query must be a string');
      return readPath(store, query, cfg, similarityFn);
    },
    runDeletionGate(scoreFn) {
      return deletionGate(store, cfg, scoreFn || defaultDeletionScore);
    },
    snapshot() {
      return {
        active: store.active.map((m) => ({ ...m })),
        history: store.history.map((m) => ({ ...m })),
        edges: store.edges.map((e) => ({ ...e })),
        transitions: store.transitions.map((t) => ({ ...t })),
        deleted: store.deleted.map((m) => ({ ...m })),
      };
    },
    config: { ...cfg },
  };

  ctx.provide('stamStateMemory', service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: cfg.sectionName,
      order: cfg.sectionOrder,
      text: () => renderActive(store),
    });
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: cfg.contextName,
      order: cfg.contextOrder,
      text: (assembleContext) => {
        const agent = assembleContext && assembleContext.agent;
        if (!agent || typeof agent.id !== 'string') return '';
        const claim = claimedQueries.get(agent.id);
        if (!claim || claim.text.length === 0) return '';
        const result = readPath(store, claim.text, cfg, similarityFn);
        return renderHistory(result.history);
      },
    });
  }

  return service;
}

export const __test__ = {
  RELATION_TYPES,
  DIRECTED_RELATIONS,
  DEFAULT_CONFIG,
  normalizeConfig,
  tokenize,
  cosineSimilarity,
  extractAtomicMemories,
  classifyClinicalRole,
  inferRelationType,
  linkRelations,
  impactRetrieval,
  decideTransitions,
  createStore,
  writeEntry,
  retrieveFrom,
  storeGate,
  readPath,
  deletionGate,
  defaultDeletionScore,
  renderActive,
  renderHistory,
  messageText,
};