// LOCKED: false
export const name = 'med-citation-graph-expansion';
export const inject = ['tools'];

const DEFAULT_SESSION_KEY = '__med_citation_graph_default_session__';

function isString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseEndpoint(value, fallbackDoi = null) {
  if (isString(value)) {
    return { paperId: value.trim(), doi: isString(fallbackDoi) ? fallbackDoi.trim() : null };
  }
  if (value && typeof value === 'object') {
    const rawId = value.paperId ?? value.id;
    if (!isString(rawId)) return null;
    const doi = isString(value.doi) ? value.doi.trim() : (isString(fallbackDoi) ? fallbackDoi.trim() : null);
    return { paperId: rawId.trim(), doi };
  }
  return null;
}

function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (isString(value) && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function normalizeCandidateList(candidates) {
  const source = Array.isArray(candidates) ? candidates : [];
  const map = new Map();
  for (const raw of source) {
    let paperId = null;
    let doi = null;
    let citer = false;
    let citee = false;
    let seedPaperIds = [];
    if (isString(raw)) {
      paperId = raw.trim();
    } else if (raw && typeof raw === 'object') {
      if (isString(raw.paperId)) paperId = raw.paperId.trim();
      if (isString(raw.doi)) doi = raw.doi.trim();
      citer = raw.citer === true;
      citee = raw.citee === true;
      seedPaperIds = uniqueStrings(Array.isArray(raw.seedPaperIds) ? raw.seedPaperIds.map((entry) => isString(entry) ? entry.trim() : '') : []);
    }
    if (!paperId) continue;
    let current = map.get(paperId);
    if (!current) {
      current = { paperId, doi, citer, citee, seedPaperIds };
      map.set(paperId, current);
    } else {
      if (!current.doi && doi) current.doi = doi;
      if (citer) current.citer = true;
      if (citee) current.citee = true;
      current.seedPaperIds = uniqueStrings(current.seedPaperIds.concat(seedPaperIds));
    }
  }
  return Array.from(map.values());
}

function collectSeedPaperIds(chunks) {
  const seeds = new Set();
  const source = Array.isArray(chunks) ? chunks : [];
  for (const raw of source) {
    if (isString(raw)) {
      seeds.add(raw.trim());
      continue;
    }
    if (raw && typeof raw === 'object' && isString(raw.paperId)) {
      seeds.add(raw.paperId.trim());
    }
  }
  return seeds;
}

function hasSeed(chunks) {
  return collectSeedPaperIds(chunks).size > 0;
}

function addNeighbor(byId, neighbor, kind, seedPaperId) {
  let candidate = byId.get(neighbor.paperId);
  let added = 0;
  if (!candidate) {
    candidate = { paperId: neighbor.paperId, doi: neighbor.doi ?? null, citer: false, citee: false, seedPaperIds: [] };
    byId.set(neighbor.paperId, candidate);
    added = 1;
  }
  if (!candidate.doi && neighbor.doi) candidate.doi = neighbor.doi;
  if (kind === 'citer') candidate.citer = true;
  else candidate.citee = true;
  if (!candidate.seedPaperIds.includes(seedPaperId)) candidate.seedPaperIds.push(seedPaperId);
  return added;
}

export function expandCitationCandidates(input = {}) {
  const active = !(input && input.active === false);
  const seedSet = collectSeedPaperIds(input?.relevantChunks);
  const candidates = normalizeCandidateList(input?.candidates);
  if (!active || seedSet.size === 0) {
    return { didExpand: false, addedCount: 0, candidates, seedPaperIds: Array.from(seedSet) };
  }
  const byId = new Map();
  for (const candidate of candidates) byId.set(candidate.paperId, candidate);
  const edges = Array.isArray(input?.citationEdges) ? input.citationEdges : [];
  let addedCount = 0;
  for (const edge of edges) {
    if (!edge || typeof edge !== 'object') continue;
    const from = parseEndpoint(edge.from, edge.fromDoi ?? null);
    const to = parseEndpoint(edge.to, edge.toDoi ?? null);
    if (!from || !to) continue;
    if (seedSet.has(from.paperId) && !seedSet.has(to.paperId)) {
      addedCount += addNeighbor(byId, to, 'citee', from.paperId);
    }
    if (seedSet.has(to.paperId) && !seedSet.has(from.paperId)) {
      addedCount += addNeighbor(byId, from, 'citer', to.paperId);
    }
  }
  return { didExpand: true, addedCount, candidates: Array.from(byId.values()), seedPaperIds: Array.from(seedSet) };
}

function parseJsonIfString(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new Error('argument must be valid JSON');
  }
}

function parseArguments(args) {
  const value = parseJsonIfString(args);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('arguments must be an object');
  }
  return value;
}

function parseArrayInput(value, field) {
  if (value === undefined) return undefined;
  const parsed = parseJsonIfString(value);
  if (!Array.isArray(parsed)) throw new Error(field + ' must be an array');
  return parsed;
}

function parseChunks(value) {
  const raw = parseArrayInput(value, 'relevantChunks');
  if (raw === undefined) return undefined;
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('relevantChunks items must be objects');
    }
    if (!isString(item.paperId)) throw new Error('each chunk requires a non-empty paperId');
    if (item.chunkId !== undefined && typeof item.chunkId !== 'string') {
      throw new Error('chunkId must be a string');
    }
    if (item.doi !== undefined && typeof item.doi !== 'string') {
      throw new Error('chunk doi must be a string');
    }
    return { ...item, paperId: item.paperId.trim() };
  });
}

function parseEdges(value) {
  const raw = parseArrayInput(value, 'citationEdges');
  if (raw === undefined) return undefined;
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('citationEdges items must be objects');
    }
    if (!isString(item.from) || !isString(item.to)) {
      throw new Error('each citation edge requires non-empty from and to strings');
    }
    if (item.fromDoi !== undefined && typeof item.fromDoi !== 'string') {
      throw new Error('fromDoi must be a string');
    }
    if (item.toDoi !== undefined && typeof item.toDoi !== 'string') {
      throw new Error('toDoi must be a string');
    }
    return { ...item, from: item.from.trim(), to: item.to.trim() };
  });
}

function sessionKey(exec) {
  const session = exec?.agent?.session;
  if (session && typeof session === 'object' && isString(session.id)) return session.id;
  if (typeof session === 'string' && isString(session)) return session;
  const agentId = exec?.agent?.id;
  if (isString(agentId)) return agentId;
  return DEFAULT_SESSION_KEY;
}

function emptyState() {
  return { relevantChunks: [], citationEdges: [], candidates: [], pending: false };
}

function snapshot(state, active, didExpand, addedCount) {
  return { active, didExpand, addedCount, pending: state.pending, candidates: state.candidates };
}

export function apply(ctx, config = {}) {
  const cfg = config ?? {};
  const active = cfg.active !== false;
  const sessions = new Map();

  ctx.tools.register({
    name: 'medCitationGraph',
    description: 'Synthetic citation graph expansion control. Adds citers and citees of relevant chunks to the session candidate state. action=expand runs now; seed queues for the next session turn/end; read returns state. active=false leaves candidates unchanged.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['expand', 'seed', 'read'], description: 'expand runs traversal now; seed queues for the next turn/end; read returns current state' },
        relevantChunks: {
          type: 'array',
          items: {
            type: 'object',
            properties: { chunkId: { type: 'string' }, paperId: { type: 'string' }, doi: { type: 'string' } },
            required: ['paperId']
          }
        },
        citationEdges: {
          type: 'array',
          items: {
            type: 'object',
            properties: { from: { type: 'string' }, to: { type: 'string' }, fromDoi: { type: 'string' }, toDoi: { type: 'string' } },
            required: ['from', 'to']
          }
        }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = parseArguments(args);
      const action = input.action;
      if (action !== 'expand' && action !== 'seed' && action !== 'read') {
        throw new Error('action must be expand, seed or read');
      }
      const key = sessionKey(exec);
      let state = sessions.get(key);
      if (!state) {
        state = emptyState();
        sessions.set(key, state);
      }
      if (action === 'read') {
        return snapshot(state, active, false, 0);
      }
      const chunks = parseChunks(input.relevantChunks);
      const edges = parseEdges(input.citationEdges);
      if (!active) {
        return snapshot(state, false, false, 0);
      }
      if (action === 'seed') {
        if (chunks !== undefined) state.relevantChunks = chunks;
        if (edges !== undefined) state.citationEdges = edges;
        state.pending = hasSeed(state.relevantChunks);
        return snapshot(state, true, false, 0);
      }
      if (chunks !== undefined) state.relevantChunks = chunks;
      if (edges !== undefined) state.citationEdges = edges;
      const result = expandCitationCandidates({
        active: true,
        relevantChunks: state.relevantChunks,
        citationEdges: state.citationEdges,
        candidates: state.candidates
      });
      state.candidates = result.candidates;
      state.pending = false;
      return { active: true, didExpand: result.didExpand, addedCount: result.addedCount, pending: false, candidates: state.candidates };
    }
  });

  ctx.on('session/event', (session, event) => {
    if (!active || !event || event.type !== 'turn/end') return;
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return;
    const state = sessions.get(sessionId);
    if (!state || !state.pending) return;
    const result = expandCitationCandidates({
      active: true,
      relevantChunks: state.relevantChunks,
      citationEdges: state.citationEdges,
      candidates: state.candidates
    });
    state.candidates = result.candidates;
    state.pending = false;
  }, { global: true });

  ctx.effect(() => () => {
    sessions.clear();
  });
}
