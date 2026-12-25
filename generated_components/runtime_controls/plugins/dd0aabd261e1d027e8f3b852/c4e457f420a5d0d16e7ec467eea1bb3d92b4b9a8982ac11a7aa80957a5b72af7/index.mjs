// LOCKED: false
export const name = 'psyevo-orchestration';
export const inject = [];
export const SERVICE_NAME = 'psyevoOrchestration';
const END_TYPES = Object.freeze(['turn/end', 'session/end', 'session/ended', 'session/closed', 'session/complete', 'session/completed', 'session/disposed']);
const DEFAULT_MODS = Object.freeze(['cbt', 'bt', 'het', 'pdt', 'pmt']);

export function resolvePolicy(raw) {
  const src = raw == null ? {} : raw;
  if (typeof src !== 'object' || Array.isArray(src)) throw Error('config.policy must be an object');
  const e = src.eligibilitySessions === undefined ? 5 : src.eligibilitySessions;
  if (!Number.isInteger(e) || e < 1) throw Error('config.policy.eligibilitySessions must be a positive integer');
  const p = src.preferencePairs === undefined ? 320 : src.preferencePairs;
  if (!Number.isInteger(p) || p < 1) throw Error('config.policy.preferencePairs must be a positive integer');
  const g = src.minGroups === undefined ? 32 : src.minGroups;
  if (!Number.isInteger(g) || g < 1 || g > p) throw Error('config.policy.minGroups must be an integer in [1, preferencePairs]');
  const f = src.modalityFloor === undefined ? 0.2 : src.modalityFloor;
  if (typeof f !== 'number' || !Number.isFinite(f) || f < 0 || f > 1) throw Error('config.policy.modalityFloor must be in [0, 1]');
  const mods = src.modalities === undefined ? DEFAULT_MODS.slice() : src.modalities;
  if (!Array.isArray(mods) || mods.length === 0) throw Error('config.policy.modalities must be a non-empty array');
  const seen = new Set();
  for (const mod of mods) {
    if (typeof mod !== 'string' || mod.length === 0) throw Error('config.policy.modalities must contain non-empty strings');
    if (seen.has(mod)) throw Error('config.policy.modalities must not contain duplicates');
    seen.add(mod);
  }
  return Object.freeze({ eligibilitySessions: e, preferencePairs: p, minGroups: g, modalityFloor: f, modalities: Object.freeze(mods.slice()) });
}

function cloneJSON(value) {
  const text = JSON.stringify(value);
  if (typeof text !== 'string') throw Error('not-json');
  return JSON.parse(text);
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

export function normalizeEvidenceGraph(graph) {
  if (graph === null || typeof graph !== 'object' || Array.isArray(graph)) return { accepted: false, reason: 'graph-must-be-object' };
  for (const field of ['graphId', 'clientId', 'groupId', 'modity', 'policyVersion']) {
    if (typeof graph[field] !== 'string' || graph[field].length === 0) return { accepted: false, reason: field + '-must-be-nonempty-string' };
  }
  if (!Array.isArray(graph.edges)) return { accepted: false, reason: 'edges-must-be-an-array' };
  if (graph.edges.length === 0) return { accepted: false, reason: 'empty-graph-not-admitted' };
  if (graph.edgeCount !== undefined) {
    if (!Number.isInteger(graph.edgeCount) || graph.edgeCount !== graph.edges.length) return { accepted: false, reason: 'edgeCount-mismatch' };
  }
  let copy;
  try { copy = cloneJSON(graph); } catch (error) { return { accepted: false, reason: 'graph-not-json-serializable' }; }
  return {
    accepted: true,
    entry: { graphId: graph.graphId, clientId: graph.clientId, groupId: graph.groupId, modity: graph.modity, policyVersion: graph.policyVersion, edgeCount: graph.edges.length, graph: copy }
  };
}

export function selectBatch(buffer, rawPolicy) {
  const policy = resolvePolicy(rawPolicy);
  const allowed = new Set(policy.modalities);
  const entries = buffer.filter((entry) => allowed.has(entry.modity) && Number.isInteger(entry.edgeCount) && entry.edgeCount > 0 && entry.edgeCount <= policy.preferencePairs);
  entries.sort((a, b) => a.graphId < b.graphId ? -1 : (a.graphId > b.graphId ? 1 : 0));
  const P = policy.preferencePairs;
  const modDps = policy.modalities.map((mod) => {
    const list = entries.filter((entry) => entry.modity === mod);
    const groups = Array(P + 1).fill(-1);
    const paths = Array(P + 1).fill(null);
    groups[0] = 0;
    list.forEach((entry, idx) => {
      const e = entry.edgeCount;
      for (let s = P - e; s >= 0; s -= 1) {
        if (groups[s] >= 0) {
          const ns = s + e;
          const ng = groups[s] + 1;
          if (ng > groups[ns]) {
            groups[ns] = ng;
            paths[ns] = { idx, prev: paths[s] };
          }
        }
      }
    });
    return { list, groups, paths };
  });
  const req = P * policy.modalityFloor;
  let combGroups = Array(P + 1).fill(-1);
  let combPaths = Array(P + 1).fill(null);
  combGroups[0] = 0;
  modDps.forEach((md, mi) => {
    const nextGroups = Array(P + 1).fill(-1);
    const nextPaths = Array(P + 1).fill(null);
    for (let total = 0; total <= P; total += 1) {
      if (combGroups[total] < 0) continue;
      for (let s = 0; s <= P - total; s += 1) {
        if (md.groups[s] < 0 || s + 1e-9 < req) continue;
        const nt = total + s;
        const ng = combGroups[total] + md.groups[s];
        if (ng > nextGroups[nt]) {
          nextGroups[nt] = ng;
          nextPaths[nt] = { prev: combPaths[total], mi, s };
        }
      }
    }
    combGroups = nextGroups;
    combPaths = nextPaths;
  });
  if (combGroups[P] < policy.minGroups) return null;
  const subSums = Array(policy.modalities.length).fill(0);
  let node = combPaths[P];
  while (node !== null) {
    subSums[node.mi] = node.s;
    node = node.prev;
  }
  const selected = [];
  subSums.forEach((s, mi) => {
    let p = modDps[mi].paths[s];
    while (p !== null) {
      selected.push(modDps[mi].list[p.idx]);
      p = p.prev;
    }
  });
  selected.sort((a, b) => a.graphId < b.graphId ? -1 : (a.graphId > b.graphId ? 1 : 0));
  const modityCounts = {};
  for (const mod of policy.modalities) modityCounts[mod] = 0;
  let edgeTotal = 0;
  for (const entry of selected) {
    edgeTotal += entry.edgeCount;
    modityCounts[entry.modity] += entry.edgeCount;
  }
  return { selected, selectedIds: selected.map((entry) => entry.graphId), edgeTotal, modityCounts, groupCount: selected.length };
}

export function createOrchestrator(options = {}) {
  const policy = resolvePolicy(options.policy);
  let activeAdapterId = options.activeAdapterId === undefined ? null : options.activeAdapterId;
  if (activeAdapterId !== null && (typeof activeAdapterId !== 'string' || activeAdapterId.length === 0)) throw Error('config.activeAdapterId must be a non-empty string or null');
  const learningScope = options.learningScope === undefined ? 'default-shared-adapter' : options.learningScope;
  if (typeof learningScope !== 'string' || learningScope.length === 0) throw Error('config.learningScope must be a non-empty string');
  const ports = { optimize: null, validate: null };
  const buffer = [];
  const sessionStates = new Map();
  const endIds = new Set();
  const endedOrder = [];
  let completedSessions = 0;
  let completedSinceAttempt = 0;
  let updating = false;
  let pending = null;
  let lastResult = null;

  function registerBackends(backends) {
    if (backends === null || typeof backends !== 'object' || Array.isArray(backends)) throw Error('backends must be an object');
    const keys = Object.keys(backends);
    const previous = { optimize: ports.optimize, validate: ports.validate };
    if (keys.includes('optimize')) {
      if (backends.optimize === null) ports.optimize = null;
      else if (typeof backends.optimize === 'function') ports.optimize = backends.optimize;
      else throw Error('backends.optimize must be a function or null');
    }
    if (keys.includes('validate')) {
      if (backends.validate === null) ports.validate = null;
      else if (typeof backends.validate === 'function') ports.validate = backends.validate;
      else throw Error('backends.validate must be a function or null');
    }
    return { optimize: typeof ports.optimize === 'function', validate: typeof ports.validate === 'function', previous };
  }

  if (options.backends !== undefined && options.backends !== null) registerBackends(options.backends);

  function assertSessionId(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw Error('sessionId must be a non-empty string');
  }

  function beginSession(sessionId) {
    assertSessionId(sessionId);
    const existing = sessionStates.get(sessionId);
    if (existing !== undefined) return { sessionId, adapterId: existing.adapterId, alreadyBegan: true };
    const state = { adapterId: activeAdapterId, ended: false };
    sessionStates.set(sessionId, state);
    return { sessionId, adapterId: state.adapterId, alreadyBegan: false };
  }

  function getSessionAdapter(sessionId) {
    assertSessionId(sessionId);
    const state = sessionStates.get(sessionId);
    if (state === undefined) return { captured: false, adapterId: null };
    return { captured: true, adapterId: state.adapterId, ended: state.ended };
  }

  function dropSession(sessionId) {
    sessionStates.delete(sessionId);
  }

  function rememberEnded(sessionId) {
    endIds.add(sessionId);
    endedOrder.push(sessionId);
    if (endedOrder.length > 1024) {
      const old = endedOrder.shift();
      endIds.delete(old);
    }
  }

  function ingestGraph(graph) {
    const normalized = normalizeEvidenceGraph(graph);
    if (!normalized.accepted) return normalized;
    const entry = normalized.entry;
    if (buffer.some((item) => item.graphId === entry.graphId)) return { accepted: false, reason: 'duplicate-graph-id' };
    const groupKey = JSON.stringify([entry.clientId, entry.groupId]);
    if (buffer.some((item) => JSON.stringify([item.clientId, item.groupId]) === groupKey)) return { accepted: false, reason: 'duplicate-client-group' };
    buffer.push(entry);
    return { accepted: true, graphId: entry.graphId, edgeCount: entry.edgeCount, modity: entry.modity };
  }

  async function completeSession(sessionId) {
    assertSessionId(sessionId);
    if (endIds.has(sessionId)) return { status: 'already-completed', sessionId };
    let state = sessionStates.get(sessionId);
    if (state === undefined) {
      beginSession(sessionId);
      state = sessionStates.get(sessionId);
    }
    if (state.ended) return { status: 'already-completed', sessionId };
    rememberEnded(sessionId);
    state.ended = true;
    completedSessions += 1;
    completedSinceAttempt += 1;
    if (updating) {
      dropSession(sessionId);
      const result = { status: 'already-updating', sessionId, completedSinceAttempt };
      lastResult = result;
      return result;
    }
    if (completedSinceAttempt < policy.eligibilitySessions) {
      dropSession(sessionId);
      const result = { status: 'not-eligible', sessionId, completedSinceAttempt, requiredSessions: policy.eligibilitySessions };
      lastResult = result;
      return result;
    }
    const missing = [];
    if (typeof ports.optimize !== 'function') missing.push('backends.optimize');
    if (typeof ports.validate !== 'function') missing.push('backends.validate');
    if (missing.length > 0) {
      dropSession(sessionId);
      const result = { status: 'missing-backend', sessionId, missing, completedSinceAttempt };
      lastResult = result;
      return result;
    }
    const selection = selectBatch(buffer, policy);
    if (selection === null) {
      dropSession(sessionId);
      const result = { status: 'no-admissible-batch', sessionId, completedSinceAttempt };
      lastResult = result;
      return result;
    }
    const selectedIds = new Set(selection.selectedIds);
    for (let i = buffer.length - 1; i >= 0; i -= 1) {
      if (selectedIds.has(buffer[i].graphId)) buffer.splice(i, 1);
    }
    const reserved = selection.selected.slice();
    const frozenBatch = reserved.map((entry) => deepFreeze(cloneJSON(entry.graph)));
    const selectionMeta = { edgeTotal: selection.edgeTotal, groupCount: selection.groupCount, modityCounts: selection.modityCounts, graphIds: selection.selectedIds.slice() };
    const parent = activeAdapterId;
    completedSinceAttempt = 0;
    updating = true;
    const run = (async () => {
      let result = null;
      let restored = false;
      const restore = () => {
        if (restored) return;
        for (const entry of reserved) buffer.push(entry);
        restored = true;
      };
      try {
        const produced = await ports.optimize({ learningScope, sessionId, parentAdapterId: parent, policy, batch: frozenBatch, selection: selectionMeta });
        const producedId = produced === null || typeof produced !== 'object'
          ? null
          : (typeof produced.checkpointId === 'string' && produced.checkpointId.length > 0
            ? produced.checkpointId
            : (typeof produced.checkpointerId === 'string' && produced.checkpointerId.length > 0 ? produced.checkpointerId : null));
        if (producedId === null) throw Error('backends.optimize must return { checkpointId }');
        if (parent !== null && producedId === parent) throw Error('candidate checkpoint must differ from parent');
        const verdict = await ports.validate({ learningScope, sessionId, parentAdapterId: parent, candidateCheckpointId: producedId, policy, batch: frozenBatch, selection: selectionMeta });
        const accepted = verdict === true || (verdict !== null && typeof verdict === 'object' && verdict.accepted === true);
        if (!accepted) {
          restore();
          const reason = verdict !== null && typeof verdict === 'object' && typeof verdict.reason === 'string' ? verdict.reason : 'validation-rejected';
          result = { status: 'rejected', sessionId, parentAdapterId: parent, candidateCheckpointId: producedId, reason, restoredGraphIds: reserved.map((entry) => entry.graphId) };
        } else {
          activeAdapterId = producedId;
          result = { status: 'accepted', sessionId, parentAdapterId: parent, activeAdapterId: producedId, candidateCheckpointId: producedId, edgeTotal: selection.edgeTotal, groupCount: selection.groupCount, modityCounts: selection.modityCounts };
        }
      } catch (error) {
        restore();
        result = { status: 'exception', sessionId, parentAdapterId: parent, reason: error && typeof error.message === 'string' ? error.message : String(error), restoredGraphIds: reserved.map((entry) => entry.graphId) };
      } finally {
        updating = false;
        pending = null;
        lastResult = result;
        dropSession(sessionId);
      }
      return result;
    })();
    pending = run;
    return run;
  }

  function getState() {
    return {
      activeAdapterId,
      learningScope,
      policy: { eligibilitySessions: policy.eligibilitySessions, preferencePairs: policy.preferencePairs, minGroups: policy.minGroups, modalityFloor: policy.modalityFloor, modalities: policy.modalities.slice() },
      bufferGraphIds: buffer.map((entry) => entry.graphId),
      completedSessions,
      completedSinceAttempt,
      updating,
      lastResult: lastResult === null ? null : cloneJSON(lastResult),
      sessions: Array.from(sessionStates.entries()).map(([sessionId, state]) => ({ sessionId, adapterId: state.adapterId, ended: state.ended }))
    };
  }

  function waitIdle() {
    if (pending === null) return Promise.resolve();
    return pending.then(() => undefined, () => undefined);
  }

  return { beginSession, completeSession, ingestGraph, registerBackends, getSessionAdapter, getState, waitIdle };
}

export function apply(ctx, config = {}) {
  const service = createOrchestrator({
    policy: config?.policy,
    activeAdapterId: config?.activeAdapterId,
    learningScope: config?.learningScope,
    backends: config?.backends
  });
  ctx.provide(SERVICE_NAME, service);
  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = session && typeof session.id === 'string' ? session.id : null;
      if (!sessionId) return;
      const type = event && typeof event.type === 'string' ? event.type : '';
      if (END_TYPES.includes(type)) {
        const task = service.completeSession(sessionId);
        if (task && typeof task.catch === 'function') task.catch(() => {});
      } else {
        service.beginSession(sessionId);
      }
    } catch (error) {
    }
  }, { global: true });
}
