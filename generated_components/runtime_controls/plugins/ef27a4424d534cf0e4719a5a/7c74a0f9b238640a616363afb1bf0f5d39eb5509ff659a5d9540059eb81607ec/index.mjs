// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'orchestration';
export const inject = [];

/** 由操作、依赖、执行配置派生的稳定语义指纹字符串（纯函数） */
export function fingerprint(node) {
  const cfg = node.config === undefined ? {} : node.config;
  return JSON.stringify({
    op: String(node.op ?? ''),
    deps: Array.isArray(node.deps) ? [...node.deps].map(String).sort() : [],
    config: cfg,
  });
}

/** 节点稳定语义标识：id 相同且语义指纹一致 */
export function sameIdentity(a, b) {
  return a.id === b.id && fingerprint(a) === fingerprint(b);
}

/**
 * 计算 DAG 中可复用节点集合（纯函数）。
 * 规则（原文）：已完成节点 v 可复用当且仅当其稳定标识与语义指纹未变、所需产物仍可用、且所有父节点可复用。
 * @param {Array} graph 当前 DAG 节点数组，每个节点 { id, op, deps, parentIds, config, completed, artifactsAvailable }
 * @returns {{ reusable: Set, invalidated: Array, mustRerun: Array }}
 */
export function reconcileGraph(graph, previousFingerprints = {}) {
  const byId = new Map();
  for (const n of graph) byId.set(n.id, n);
  const reusable = new Set();
  const invalidated = [];
  // 拓扑排序：按 deps 依赖解析
  const visited = new Set();
  const order = [];
  const visit = (id) => {
    if (visited.has(id)) return;
    visited.add(id);
    const n = byId.get(id);
    if (!n) return;
    for (const d of (n.deps ?? [])) visit(d);
    order.push(id);
  };
  for (const n of graph) visit(n.id);

  for (const id of order) {
    const n = byId.get(id);
    const fp = fingerprint(n);
    const prevFp = previousFingerprints[id];
    const fpUnchanged = prevFp === undefined ? true : prevFp === fp;
    const parentsOk = (n.parentIds ?? []).every((pid) => reusable.has(pid));
    const artifactsOk = n.artifactsAvailable !== false;
    const completed = n.completed !== false;
    if (completed && fpUnchanged && artifactsOk && parentsOk) {
      reusable.add(id);
    } else {
      invalidated.push({ id, reason: !completed ? 'not_completed' : !fpUnchanged ? 'fingerprint_changed' : !artifactsOk ? 'artifacts_missing' : 'parent_unreusable' });
    }
  }
  const mustRerun = graph.filter((n) => !reusable.has(n.id)).map((n) => n.id);
  return { reusable, invalidated, mustRerun };
}

/** 将已编译 TaskDelta 确定性合入 TaskSpec：仅新增或修改的需求被替换，未修改需求原样保留 */
export function mergeTaskSpec(spec, delta) {
  const next = { requirements: [...(spec.requirements ?? [])], version: (spec.version ?? 0) + 1 };
  for (const req of (delta.requirements ?? [])) {
    const idx = next.requirements.findIndex((r) => r.id === req.id);
    if (idx >= 0) {
      next.requirements[idx] = { ...next.requirements[idx], ...req };
    } else {
      next.requirements.push(req);
    }
  }
  return next;
}

/** 语义指纹变更仅当编译后 TaskSpec 中变更需求所影响的节点才能失效（上游依赖被传播） */
export function applyCorrectionToGraph(graph, delta, existingRequirementIds = null, revisionToken = 1) {
  const changedIds = new Set((delta.requirements ?? []).map((r) => r.id));
  const hasBindingMatch = graph.some((n) => {
    const req = n.requirementId ?? n.requirement ?? null;
    return req !== null && changedIds.has(req);
  });
  const changedExisting = existingRequirementIds === null
    ? null
    : [...changedIds].some((id) => existingRequirementIds.has(id));
  const rootIds = new Set(
    graph
      .filter((n) => (n.parentIds ?? []).length === 0 && (n.deps ?? []).length === 0)
      .map((n) => n.id),
  );
  const fallbackToRoots = !hasBindingMatch && (changedExisting === null ? true : changedExisting);
  const next = graph.map((n) => {
    const req = n.requirementId ?? n.requirement ?? null;
    const affected =
      (req !== null && changedIds.has(req)) ||
      (n.deps?.some((d) => changedIds.has(d)) ?? false) ||
      (fallbackToRoots && rootIds.has(n.id));
    if (affected) return { ...n, config: { ...(n.config ?? {}), _dirt: true, _revision: revisionToken } };
    return n;
  });
  return { graph: next, changedIds };
}

/** 队列处理：FIFO 语义序。只有队首且状态为已编译且前一修正已物化后才提交 */
export function queuedNextAttempt(queue, history) {
  if (queue.length === 0) return null;
  const head = queue[0];
  if (!head.compiled) return null;
  if (head.needWaitForPrev && !history.ended) return null;
  return head;
}

function stateKey(session) {
  return session?.id ?? '__default__';
}

function ensureState(store, session) {
  const key = stateKey(session);
  if (!store.has(key)) {
    store.set(key, {
      spec: { requirements: [], version: 0 },
      queue: [],
      graph: [],
      fingerprints: {},
      activeAction: false,
      lastMaterialized: 0,
    });
  }
  return store.get(key);
}

export function createOrchestrationState(initialSpec = { requirements: [], version: 0 }, initialGraph = []) {
  return {
    spec: initialSpec,
    queue: [],
    graph: initialGraph,
    fingerprints: reconcileFingerprints(initialGraph),
    activeAction: false,
    lastMaterialized: 0,
  };
}

/** 提取文本中的修正描述；无修正时返回 null */
export function parseCorrectionText(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/^\s*\[CORRECTION\]\s*(.+)$/);
  if (!m) return null;
  return m[1].trim();
}

/** 入队一条修正；并行模式与活跃动作并发解释 */
export function enQueueCorrection(state, rawText, { parallel = false } = {}) {
  const text = parseCorrectionText(rawText);
  if (!text) return { accepted: false, reason: 'not_a_correction' };
  const entry = {
    id: randomUUID(),
    raw: text,
    arrivedAt: Date.now(),
    compiled: false,
    compiledDelta: null,
    needWaitForPrev: state.queue.some((q) => !q.materialized) || state.queue.length > 0,
  };
  state.queue.push(entry);
  if (parallel) {
    // 首条排队修正的解释可与活跃动作并发，但提交延后
    compileFirstQueued(state);
  }
  return { accepted: true, entry };
}

/** 编译队列中尚未编译的项（仅处理第一条需要编译的） */
export function compileFirstQueued(state) {
  const head = state.queue[0];
  if (!head || head.compiled) return null;
  const delta = compileCorrection(head.raw, state.spec);
  head.compiled = true;
  head.compiledDelta = delta;
  return head;
}

/** 将自然语言修正编译为结构化 TaskDelta（仅提取修改需求，不改其他需求） */
export function compileCorrection(text, spec = null) {
  const requirements = [];
  const reqMatch = text.match(/req\(([A-Za-z0-9_]+)\)/);
  if (reqMatch) {
    requirements.push({ id: reqMatch[1], change: text });
  } else {
    const ids = (spec?.requirements ?? []).map((r) => String(r.id)).filter((id) => id.length > 0);
    const mentioned = ids.filter((id) => text.includes(id)).sort((a, b) => b.length - a.length)[0];
    requirements.push({ id: mentioned ?? ('requirement_' + text.slice(0, 16)), change: text });
  }
  return { requirements };
}

/** 在安全提交边界尝试物化队列首条修正；仅当活跃动作已完成或长时操作到达中断点 */
export function tryMaterialize(state, { atSafeInterruption = false } = {}) {
  if (state.queue.length === 0) {
    return { materialized: false, reason: 'empty_queue' };
  }
  const head = state.queue[0];
  if (head.materialized) {
    state.queue.shift();
    return tryMaterialize(state, { atSafeInterruption });
  }
  if (head.needWaitForPrev && state.lastMaterialized === 0 && head.isNotFirstInBatch) {
    return { materialized: false, reason: 'stale_previous' };
  }
  if (!state.activeAction || atSafeInterruption) {
    if (!head.compiled) compileFirstQueued(state);
    // 前置修正未物化时不能解释后续修正（FIFO 顺序）
    if (head.needWaitForPrev && state.lastMaterialized === 0 && head.isNotFirstInBatch) {
      return { materialized: false, reason: 'stale_previous' };
    }
    const existingIds = new Set((state.spec.requirements ?? []).map((r) => r.id));
    state.spec = mergeTaskSpec(state.spec, head.compiledDelta);
    head.materialized = true;
    state.lastMaterialized = state.lastMaterialized + 1;
    const prevFPs = { ...state.fingerprints };
    const corrected = applyCorrectionToGraph(state.graph, head.compiledDelta, existingIds, state.spec.version);
    state.graph = corrected.graph;
    const reconciliation = reconcileGraph(state.graph, prevFPs);
    state.fingerprints = reconcileFingerprints(state.graph);
    state.queue.shift();
    return {
      materialized: true,
      entryId: head.id,
      specVersion: state.spec.version,
      reusable: reconciliation.reusable,
      mustRerun: reconciliation.mustRerun,
      invalidated: reconciliation.invalidated,
    };
  }
  return { materialized: false, reason: 'active_action_pending' };
}

export function reconcileFingerprints(graph) {
  const out = {};
  for (const n of graph) out[n.id] = fingerprint(n);
  return out;
}

export function markNodeCompleted(state, nodeId, artifactsAvailable = true) {
  const node = state.graph.find((n) => n.id === nodeId);
  if (!node) return false;
  node.completed = true;
  node.artifactsAvailable = artifactsAvailable;
  node.config = node.config;
  return true;
}

export function markActiveAction(state, active) {
  state.activeAction = active;
  return active;
}

export function pendingCorrectionsCount(state) {
  return state.queue.length;
}

export function nextInvalidatedNodes(state) {
  const { mustRerun } = reconcileGraph(state.graph, state.fingerprints);
  return mustRerun;
}

export function runStateMachine(state, event) {
  switch (event.type) {
    case 'correction/arrived': {
      const res = enQueueCorrection(state, event.text, { parallel: event.parallel ?? false });
      return res;
    }
    case 'action/start': {
      state.activeAction = true;
      return { active: true };
    }
    case 'action/end': {
      state.activeAction = false;
      const res = tryMaterialize(state, { atSafeInterruption: event.safeInterruption ?? false });
      return res;
    }
    case 'node/done': {
      markNodeCompleted(state, event.nodeId, event.artifactsAvailable ?? true);
      return { idle: true };
    }
    default:
      return { handled: false };
  }
}

export function apply(ctx, config = {}) {
  const parallelDefault = config?.parallel ?? false;
  const store = new Map();
  const service = {
    name,
    key: stateKey,
    getState(session) {
      return ensureState(store, session);
    },
    create(session, initialSpec, initialGraph) {
      const s = ensureState(store, session);
      Object.assign(s, createOrchestrationState(initialSpec, initialGraph));
      return s;
    },
    enQueue(session, text, options = {}) {
      const s = ensureState(store, session);
      return enQueueCorrection(s, text, { parallel: options.parallel ?? parallelDefault });
    },
    enqueue(session, text, options = {}) {
      return service.enQueue(session, text, options);
    },
    next(session, options = {}) {
      const s = ensureState(store, session);
      return tryMaterialize(s, { atSafeInterruption: options.atSafeInterruption ?? false });
    },
    setActive(session, active) {
      const s = ensureState(store, session);
      return markActiveAction(s, active);
    },
    doneNode(session, nodeId, artifactsAvailable = true) {
      const s = ensureState(store, session);
      return markNodeCompleted(s, nodeId, artifactsAvailable);
    },
    show(session) {
      const s = ensureState(store, session);
      return {
        spec: s.spec,
        graph: s.graph,
        queue: s.queue.map((q) => ({ id: q.id, raw: q.raw, compiled: q.compiled, materialized: q.materialized ?? false })),
        fingerprints: s.fingerprints,
        activeAction: s.activeAction,
      };
    },
    clear(session) {
      store.delete(stateKey(session));
    },
  };

  ctx.effect(() => {
    const handler = (session, event) => {
      if (!session) return;
      if (event?.type === 'turn/end' || event?.type === 'step/end') {
        const s = ensureState(store, session);
        markActiveAction(s, false);
        tryMaterialize(s, { atSafeInterruption: false });
      }
    };
    return ctx.on('session/event', handler, { global: true });
  });

  ctx.provide('orchestrationService', service);
}
