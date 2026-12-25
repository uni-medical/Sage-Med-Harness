// LOCKED: false
export const name = 'vt-memory-bridge';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'vt-memory-bridge';
const DEFAULT_OBSERVE_BUDGET = 24;
const DEFAULT_RANGE = 5;
const DEFAULT_DIMENSIONS = ['shemo', 'sresp', 'srenal', 'smetabolic', 'sinflam'];
const DEFAULT_DELTAS = { '2': 1, '1': 1, '0': 0, '-1': -1, '-2': -1 };

export function clampState(score, range) {
  const r = Number.isInteger(range) && range > 0 ? range : DEFAULT_RANGE;
  const v = Number.isFinite(score) ? score : 0;
  if (v > r) return r;
  if (v < -r) return -r;
  return v;
}

export function emptyState(dims, range) {
  const r = Number.isInteger(range) && range > 0 ? range : DEFAULT_RANGE;
  const out = {};
  for (const d of dims) out[d] = 0;
  return { version: 1, range: r, dims: out, steps: 0 };
}

export function normalizeObservation(rawObservation) {
  if (!rawObservation || typeof rawObservation !== 'object') return null;
  const packet = rawObservation.packet && typeof rawObservation.packet === 'object' ? rawObservation.packet : rawObservation;
  const packageId = String(packet.packageId ?? rawObservation.packageId ?? packet.id ?? rawObservation.id ?? '');
  const routing = rawObservation.routing && typeof rawObservation.routing === 'object' ? rawObservation.routing
    : packet.routing && typeof packet.routing === 'object' ? packet.routing : null;
  const rawEvidence = Array.isArray(rawObservation.evidence) ? rawObservation.evidence
    : Array.isArray(packet.evidence) ? packet.evidence : [];
  const rawActivations = Array.isArray(rawObservation.activations) ? rawObservation.activations
    : Array.isArray(packet.activations) ? packet.activations
    : routing && Array.isArray(routing.activations) ? routing.activations
    : routing && Array.isArray(routing.rules) ? routing.rules
    : [];
  const evidence = Array.isArray(rawEvidence) ? rawEvidence : [];
  const activations = Array.isArray(rawActivations) ? rawActivations : [];
  return { packageId, evidence, activations };
}

export function updateState(state, observation, check, transitions) {
  const range = Number.isInteger(state.range) && state.range > 0 ? state.range : DEFAULT_RANGE;
  const dims = { ...(state.dims ?? {}) };
  const steps = (Number.isFinite(state.steps) ? state.steps : 0) + 1;
  const info = { kind: 'none', rRet: '', conservatine: false, deltas: {} };
  const dimKeys = Object.keys(dims).sort();
  if (dimKeys.length === 0) {
    return { state: { version: 1, range, dims, steps }, info };
  }
  let direction = 0;
  if (observation && typeof observation === 'object') {
    const evs = Array.isArray(observation.evidence) ? observation.evidence : [];
    for (const e of evs) {
      if (!e || typeof e !== 'object') continue;
      const de = Number.parseInt(e.direction ?? 0, 10);
      if (Number.isFinite(de)) direction += de;
    }
    const acts = Array.isArray(observation.activations) ? observation.activations : [];
    for (const s of acts) {
      const de = Number.parseInt(s?.direction ?? s?.set ?? 0, 10);
      if (Number.isFinite(de)) direction += de;
    }
  }
  direction = Math.max(-2, Math.min(2, direction));
  const table = transitions && typeof transitions === 'object' ? transitions : DEFAULT_DELTAS;
  const rawDelta = table[String(direction)];
  let delta = Number.isFinite(rawDelta) ? rawDelta : (direction > 0 ? 1 : direction < 0 ? -1 : 0);
  const checkPassed = !check || typeof check !== 'object' || check.passed !== false;
  info.passad = checkPassed;
  if (delta !== 0) {
    if (!checkPassed && delta > 0) {
      info.conservatine = true;
      delta = Math.floor(delta / 2);
    }
    if (delta !== 0) {
      for (const d of dimKeys) {
        dims[d] = clampState((Number.isFinite(dims[d]) ? dims[d] : 0) + delta, range);
        info.deltas[d] = delta;
      }
    }
  }
  return { state: { version: 1, range, dims, steps }, info };
}

export function renderMemoryFragment(sessionId, state, observation) {
  const dims = state?.dims ?? {};
  const keys = Object.keys(dims).sort();
  if (keys.length === 0) return '';
  const lines = keys.map((d) => d + '=' + dims[d]).join(', ');
  const head = 'Vital Trace 状态记忆（' + PREFIX + '，会话 ' + (sessionId || 'default') + '）';
  const body = '状态向量 {' + lines + '}（range=' + (state.range ?? DEFAULT_RANGE) + ', steps=' + (state.steps ?? 0) + '）';
  return head + '\n' + body;
}

export function apply(ctx, config = {}) {
  const budget = Number.isInteger(config?.observeBudget) && config.observeBudget > 0
    ? config.observeBudget
    : DEFAULT_OBSERVE_BUDGET;
  const stateRange = Number.isInteger(config?.range) && config.range > 0
    ? config.range
    : DEFAULT_RANGE;
  const dimsConfig = Array.isArray(config?.dimensions) && config.dimensions.length > 0
    ? config.dimensions.map(String)
    : DEFAULT_DIMENSIONS;
  const transitions = config?.transitions && typeof config.transitions === 'object'
    ? config.transitions
    : DEFAULT_DELTAS;
  const store = new Map();
  const DEFAULT_KEY = '__default__';

  function getSessionKey(exec) {
    const sid = exec?.agent?.session?.id;
    return Number.isInteger(sid) || (typeof sid === 'string' && sid.length > 0) ? String(sid) : null;
  }

  function getState(sid) {
    const key = sid ?? DEFAULT_KEY;
    let ent = store.get(key);
    if (!ent) {
      ent = emptyState(dimsConfig, stateRange);
      store.set(key, ent);
    }
    return ent;
  }

  function cleanSession(sid) {
    if (sid !== null && sid !== undefined && String(sid).length > 0) {
      store.delete(String(sid));
    }
  }

  const sectionName = PREFIX + '-memory';
  ctx.systemPrompt.section({
    name: sectionName,
    order: 80,
    text: (assembleCtx) => {
      const sid = assembleCtx?.session?.id ?? assembleCtx?.sessionId ?? null;
      const key = sid !== null && sid !== undefined ? String(sid) : DEFAULT_KEY;
      const ent = store.get(key);
      if (!ent) return '';
      return renderMemoryFragment(sid, ent, null);
    },
  });

  ctx.tools.register({
    name: PREFIX + '-memory-observe',
    description: '接收单步结构化观测包并更新有界的持久状态记忆；观测包过大时被拒绝。仅作为通用上下文记忆机制，不包含临床规则。',
    parameters: {
      type: 'object',
      properties: {
        observe: {
          type: 'object',
          description: '单步结构化观测包：包含 packageId、有界数组 evidence（每项含 direction）、可选 activations 与可选 audit（{passed}）。',
          properties: {
            packageId: { type: 'string' },
            evidence: { type: 'array' },
            activations: { type: 'array' },
            audit: { type: 'object' },
          },
        },
      },
      required: ['observe'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || args.observe === undefined || args.observe === null) {
        throw new Error('缺少必填参数 observe');
      }
      let raw = args.observe;
      if (typeof raw === 'string') {
        try {
          raw = JSON.parse(raw);
        } catch {
          throw new Error('observe 不是有效的结构化对象');
        }
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('observe 必须是结构化对象');
      }
      const ob = normalizeObservation(raw);
      if (!ob) throw new Error('observe 不是有效的结构化对象');
      if (ob.evidence.length + ob.activations.length > budget) {
        return {
          allowed: false,
          reason: 'observation-budget-exceeded',
          budget,
          received: ob.evidence.length + ob.activations.length,
        };
      }
      const sid = getSessionKey(exec);
      const cur = getState(sid);
      const next = updateState(cur, ob, raw?.audit ?? null, transitions);
      store.set(sid ?? DEFAULT_KEY, next.state);
      return {
        allowed: true,
        session: sid ?? 'default',
        state: next.state,
        delta: next.info,
        packageId: ob.packageId || null,
      };
    },
  });

  ctx.tools.register({
    name: PREFIX + '-memory-update',
    description: '组装当前会话的有界状态记忆片段并立即注入提示上下文（不重序列化历史）。',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: '可选标注' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (_args, exec) => {
      const sid = getSessionKey(exec);
      const ent = getState(sid);
      const fragment = renderMemoryFragment(sid, ent, null);
      return {
        allowed: true,
        session: sid ?? 'default',
        injected: fragment.length > 0,
        fragment,
        state: ent,
      };
    },
  });

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return;
      if (event.type === 'session/end' || event.type === 'session/delete') {
        cleanSession(session?.id ?? null);
      }
    }, { global: true });
  }

  ctx.effect(() => () => {
    store.clear();
  });
}
