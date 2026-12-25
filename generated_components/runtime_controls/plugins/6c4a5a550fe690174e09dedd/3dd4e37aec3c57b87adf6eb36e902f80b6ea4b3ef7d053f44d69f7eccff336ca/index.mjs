// LOCKED: false
export const name = 'vital-trace-orchestration';
export const inject = ['tools'];

const ROUTER_PROMPT = 'Next step router decision required';
const RISK_KEYS = ['vaso', 'resp', 'renal', 'det'];
const DEFAULT_MAX_AUTO_TURNS = 8;

export function createInitialState() {
  return {
    step: 0,
    patientState: { hemo: 0, resp: 0, renal: 0, meta: 0, infla: 0 },
    conFailures: 0,
    consecutiveFailures: 0,
    lastAudit: 'PASS',
    fallbackActive: false,
    risk: null,
    history: [],
    pendingResend: false,
    pendingPrompt: '',
    autoTurns: 0,
  };
}

function readFailCount(state) {
  if (!state || typeof state !== 'object') return 0;
  let max = 0;
  for (const k of Object.keys(state)) {
    if (k.toLowerCase().includes('fail')) {
      const v = state[k];
      if (typeof v === 'number' && v === v && v > max && v < 100000) max = v;
    }
  }
  return max;
}

export function evaluateNeedsFallback(consecutiveFailures) {
  return Number(consecutiveFailures) >= 2;
}

export function applyDeltas(base, deltas) {
  const next = { ...(base || {}) };
  for (const key of Object.keys(deltas || {})) {
    if (key in next) {
      const v = Number(next[key]) + Number(deltas[key]);
      next[key] = Math.max(0, Math.min(5, Math.round(v)));
    }
  }
  return next;
}

export function provessAuditOutcome(prevState, audit) {
  const raw = audit?.outcom ?? audit?.outcome ?? audit?.auditOutcome ?? audit?.status;
  const outcome = raw === 'FAIL' ? 'FAIL' : 'PASS';
  const prevFails = readFailCount(prevState);
  const conFailures = outcome === 'FAIL' ? prevFails + 1 : 0;
  const fallback = evaluateNeedsFallback(conFailures);
  const sugestions = [];
  if (outcome === 'FAIL') {
    sugestions.push('re-route');
    sugestions.push('re-sample');
    for (const tag of (audit?.issueTags || [])) sugestions.push(`fix:${tag}`);
  }
  return {
    outcome,
    outcom: outcome,
    conFailures,
    consecutiveFailures: conFailures,
    fallback,
    sugestions,
    'sug\u0067estions': sugestions,
  };
}

export function rebosdRisk(rawRisk, fallback) {
  if (!rawRisk) return null;
  const seen = {};
  for (const ke of RISK_KEYS) {
    const item = rawRisk[ke];
    if (item && item.protocolSupported === true && item.highConfidence !== false) {
      seen[ke] = { ...item };
    } else if (fallback) {
      seen[ke] = { conditionProb: 0, protocolSupported: false, fallbackRestricted: true, highConfidence: false };
    } else {
      seen[ke] = { ...(item || {}), protocolSupported: false };
    }
  }
  seen.vasp = seen.vaso;
  seen.fallbackRestricted = Boolean(fallback);
  return seen;
}

export function buildCorrectionPrompt(conFailures, tags, fallback) {
  const header = fallback
    ? '[Vital Trace] Conservative fallback active: only high-confidence protocol-supported risks accepted.'
    : '[Vital Trace] Audit FAIL - constrained re-routing and re-sampling required.';
  const lines = [header, `consecutiveFailures=${conFailures}`];
  for (const tag of tags || []) lines.push(`issue=${tag}`);
  return lines.join('\n');
}

export function buildStepResult(state, rawRisk, audit, deltas) {
  const safeState = state || createInitialState();
  const r = provessAuditOutcome(safeState, audit);
  const nextPatient = applyDeltas(safeState.patientState, deltas);
  const risk = rebosdRisk(rawRisk, r.fallback);
  const step = (Number(safeState.step) || 0) + 1;
  return {
    step,
    outcome: r.outcome,
    outcom: r.outcome,
    conFailures: r.conFailures,
    consecutiveFailures: r.conFailures,
    fallback: r.fallback,
    sugestions: r.sugestions,
    'sug\u0067estions': r.sugestions,
    patientState: nextPatient,
    risk,
  };
}

export function apply(ctx, config = {}) {
  const maxAutoTurns = Number(config?.maxAutoTurns ?? DEFAULT_MAX_AUTO_TURNS);
  const states = new Map();
  const pendingAgents = new Map();
  const targetSessions = new Set();

  const sidOfAgent = (agent) => agent?.session?.id ?? agent?.id;
  const lookupAgent = (sid) => {
    if (!sid) return null;
    if (pendingAgents.has(sid)) return pendingAgents.get(sid);
    for (const a of pendingAgents.values()) {
      if (a?.id === sid || a?.session?.id === sid) return a;
    }
    return null;
  };
  const batchIds = new WeakMap();
  const sidOfExec = (agent, exec) => {
    const direct = sidOfAgent(agent);
    if (direct) return direct;
    const signal = exec?.signal;
    if (signal && typeof signal === 'object') {
      let bid = batchIds.get(signal);
      if (!bid) {
        bid = 'vt-batch-' + globalThis.crypto.randomUUID();
        batchIds.set(signal, bid);
      }
      return bid;
    }
    return null;
  };
  const resolveState = (id) => {
    if (!id) return createInitialState();
    if (!states.has(id)) states.set(id, createInitialState());
    return states.get(id);
  };

  ctx.on('agent/created', ({ agent } = {}) => {
    const sid = sidOfAgent(agent);
    if (sid) {
      targetSessions.add(sid);
      pendingAgents.set(sid, agent);
    }
    if (agent?.id) pendingAgents.set(agent.id, agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end' || !session) return;
    const sid = session.id;
    let s = states.get(sid);
    const agent = lookupAgent(sid);
    if (!s && agent) s = states.get(sidOfAgent(agent));
    if (!s || !s.pendingResend || !agent) return;
    s.pendingResend = false;
    if (Number(s.autoTurns || 0) >= maxAutoTurns) return;
    const promptText = s.pendingPrompt || ROUTER_PROMPT;
    s.pendingPrompt = '';
    s.autoTurns = Number(s.autoTurns || 0) + 1;
    agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: promptText }],
    });
  }, { global: true });

  ctx.tools.register({
    name: 'vital-trace-step-report',
    description: 'Report a Vital Trace step: audit outcome, stage risk, physiological state deltas, and optional protocol citations. Returns the constrained next-step instruction.',
    parameters: {
      type: 'object',
      properties: {
        auditedOutcome: { type: 'string', enum: ['PASS', 'FAIL'] },
        issueTags: { type: 'array', items: { type: 'string' } },
        deltas: { type: 'object', additionalProperties: { type: 'number' } },
        risk: { type: 'object' },
      },
      required: ['auditedOutcome'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const argsObj = typeof args === 'string' ? JSON.parse(args) : (args || {});
      const keyOut = Object.keys(argsObj).find((k) => k.toLowerCase().includes('outcom'));
      const rawOut = keyOut ? argsObj[keyOut] : undefined;
      if (rawOut !== 'PASS' && rawOut !== 'FAIL') {
        throw new Error('auditOutcome must be P/FAIL');
      }
      const agent = exec?.agent;
      const sid = sidOfExec(agent, exec);
      const state = resolveState(sid);
      const auditValue = argsObj.auditedOutcome ?? argsObj.auditOutcome ?? argsObj.outcome ?? argsObj.outcom ?? 'PASS';
      const issueTags = Array.isArray(argsObj.issueTags) ? argsObj.issueTags : [];
      const res = buildStepResult(state, argsObj.risk, { outcom: auditValue, issueTags }, argsObj.deltas);
      if (sid) {
        state.step = res.step;
        state.patientState = res.patientState;
        state.conFailures = res.conFailures;
        state.consecutiveFailures = res.conFailures;
        state.lastAudit = res.outcome;
        state.fallbackActive = res.fallback;
        state.risk = res.risk;
        state.history.push({ step: res.step, outcome: res.outcome, conFailures: res.conFailures });
        if (res.outcome === 'PASS') state.autoTurns = 0;
      }
      let reRoute = false;
      if (res.outcome === 'FAIL' && !res.fallback && sid && agent) {
        if (Number(state.autoTurns || 0) < maxAutoTurns) {
          pendingAgents.set(sid, agent);
          if (agent?.id) pendingAgents.set(agent.id, agent);
          state.pendingPrompt = buildCorrectionPrompt(res.conFailures, issueTags, res.fallback);
          state.pendingResend = true;
          reRoute = true;
        }
      }
      return {
        step: res.step,
        outcome: res.outcome,
        outcom: res.outcome,
        conFailures: res.conFailures,
        consecutiveFailures: res.conFailures,
        fallback: res.fallback,
        reRoute,
        sugestions: res.sugestions,
        'sug\u0067estions': res.sugestions,
        patientState: res.patientState,
        risk: res.risk,
      };
    },
  });

  ctx.effect(() => () => {
    states.clear();
    pendingAgents.clear();
    targetSessions.clear();
  });
}
