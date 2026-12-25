// LOCKED: false
export const name = 'macama-risk-aware-task-routing';
export const inject = ['tools'];

export const TOOL_SUBMIT = 'macamaRiskRouteSubmit';
export const TOOL_STATE_READ = 'macamaRiskRouteStateRead';

const PREFIX = 'macamaRiskRoute';
const NO_SESSION = '__macamaRiskRoute_no_session__';

export function normalizeTaskRequest(input) {
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return { ok: false, error: 'arguments must be a valid JSON object string' };
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'arguments must be a JSON object or object' };
  }
  return { ok: true, value };
}

function validateRequest(req) {
  if (typeof req.controlEnabled !== 'boolean') {
    return 'missing or invalid controlEnabled; host must explicitly provide boolean controlEnabled';
  }
  if (typeof req.taskId !== 'string' || req.taskId.trim().length === 0) {
    return 'missing or invalid taskId';
  }
  if (typeof req.lowRiskProtocolTask !== 'boolean') {
    return 'missing or invalid lowRiskProtocolTask; host must explicitly provide boolean lowRiskProtocolTask';
  }
  if (typeof req.highImpact !== 'boolean') {
    return 'missing or invalid highImpact; host must explicitly provide boolean highImpact';
  }
  if (typeof req.chartDataExtraction !== 'boolean') {
    return 'missing or invalid chartDataExtraction; host must explicitly provide boolean chartDataExtraction';
  }
  return null;
}

export function decideTaskRouting(input) {
  const parsed = normalizeTaskRequest(input);
  if (!parsed.ok) {
    return { allow: false, reason: PREFIX + ': ' + parsed.error, state: null };
  }
  const req = parsed.value;
  const invalid = validateRequest(req);
  if (invalid) {
    return { allow: false, reason: PREFIX + ': ' + invalid, state: null };
  }
  const base = { taskId: req.taskId, controlEnabled: req.controlEnabled };
  const low = req.lowRiskProtocolTask;
  const high = req.highImpact;
  const chart = req.chartDataExtraction;
  if (req.controlEnabled === false) {
    const lowOnly = low === true && high === false && chart === false;
    return {
      allow: true,
      reason: null,
      state: {
        ...base,
        route: lowOnly ? 'ai-agent' : 'default-delegation',
        aiAllowed: true,
        gate: 'none',
        requiresResearcherVerification: false,
        requiredTool: null
      }
    };
  }
  if (chart === true) {
    return {
      allow: false,
      reason: PREFIX + ': quantitative chart-data extraction is reserved for domain researchers using professional graphing software; AI auto-delegation is blocked',
      state: {
        ...base,
        route: 'researcher-verification',
        aiAllowed: false,
        gate: 'professional-graphing-software',
        requiresResearcherVerification: true,
        requiredTool: 'professional-graphing-software'
      }
    };
  }
  if (high === true) {
    return {
      allow: false,
      reason: PREFIX + ': high-impact step affecting effect-size estimation or statistical conclusions requires domain-researcher verification; AI auto-delegation is blocked',
      state: {
        ...base,
        route: 'researcher-verification',
        aiAllowed: false,
        gate: 'researcher-verification',
        requiresResearcherVerification: true,
        requiredTool: null
      }
    };
  }
  if (low === true) {
    return {
      allow: true,
      reason: null,
      state: {
        ...base,
        route: 'ai-agent',
        aiAllowed: true,
        gate: 'none',
        requiresResearcherVerification: false,
        requiredTool: null
      }
    };
  }
  return {
    allow: false,
    reason: PREFIX + ': task attributes do not match any risk-aware routing rule; blocked fail-closed',
    state: {
      ...base,
      route: 'blocked-unclassified',
      aiAllowed: false,
      gate: 'blocked-unclassified',
      requiresResearcherVerification: false,
      requiredTool: null
    }
  };
}

function normalizeSessionKey(key) {
  return typeof key === 'string' && key.length > 0 ? key : NO_SESSION;
}

export function sessionKeyOfExec(exec) {
  const candidates = [
    exec?.agent?.session?.id,
    exec?.agent?.sessionId,
    exec?.session?.id,
    typeof exec?.session === 'string' ? exec.session : null,
    exec?.sessionId
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) {
      return candidate;
    }
  }
  return NO_SESSION;
}

export function createRoutingStateStore() {
  const bySession = new Map();
  const maxRecords = 50;
  return {
    record(sessionKey, state) {
      if (!state || typeof state.taskId !== 'string' || state.taskId.length === 0) {
        return;
      }
      const key = normalizeSessionKey(sessionKey);
      let session = bySession.get(key);
      if (!session) {
        session = { records: new Map(), latestTaskId: null };
        bySession.set(key, session);
      }
      if (!session.records.has(state.taskId) && session.records.size >= maxRecords) {
        const oldest = session.records.keys().next().value;
        session.records.delete(oldest);
      }
      session.records.set(state.taskId, { ...state });
      session.latestTaskId = state.taskId;
    },
    read(sessionKey, taskId) {
      const key = normalizeSessionKey(sessionKey);
      const session = bySession.get(key);
      const requested = typeof taskId === 'string' && taskId.length > 0 ? taskId : null;
      if (!session) {
        return { found: false, taskId: requested, state: null };
      }
      const id = requested || session.latestTaskId;
      const state = id ? session.records.get(id) : null;
      if (!state) {
        return { found: false, taskId: requested, state: null };
      }
      return { found: true, taskId: id, state: { ...state } };
    },
    clearAll() {
      bySession.clear();
    }
  };
}

export function apply(ctx, config = {}) {
  const store = createRoutingStateStore();
  const prefix = PREFIX;

  const handleGuard = (exec) => {
    if (!exec || exec.name !== TOOL_SUBMIT) {
      return undefined;
    }
    try {
      const parsed = normalizeTaskRequest(exec.arguments);
      if (!parsed.ok) {
        return prefix + ': ' + parsed.error;
      }
      const decision = decideTaskRouting(parsed.value);
      const sessionKey = sessionKeyOfExec(exec);
      if (decision.state) {
        store.record(sessionKey, decision.state);
      }
      if (decision.allow) {
        return undefined;
      }
      return decision.reason || (prefix + ': blocked');
    } catch (error) {
      return prefix + ': routing gate error; blocked fail-closed: ' + String(error);
    }
  };

  const dispose = ctx.tools.guard(handleGuard);
  ctx.effect(() => () => {
    if (typeof dispose === 'function') {
      dispose();
    }
    store.clearAll();
  });

  ctx.tools.register({
    name: TOOL_SUBMIT,
    description: 'Submit a synthetic task-routing request to the MacAma risk-aware gate. With controlEnabled true, low-risk, repetitive, protocol-driven tasks are allowed to AI agents, while high-impact and quantitative chart-data extraction requests are blocked before execution for domain-researcher verification; chart extraction is marked for professional graphing software. With controlEnabled false, the default delegation path is allowed without the human gate.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Synthetic task identifier for later state lookup.' },
        controlEnabled: { type: 'boolean', description: 'Explicit host-provided on/off state of the routing control.' },
        lowRiskProtocolTask: { type: 'boolean', description: 'Whether this is a low-risk, repetitive, protocol-driven task.' },
        highImpact: { type: 'boolean', description: 'Whether the step directly affects effect-size estimation or statistical conclusions.' },
        chartDataExtraction: { type: 'boolean', description: 'Whether the step is quantitative chart-data extraction.' }
      },
      required: ['taskId', 'controlEnabled', 'lowRiskProtocolTask', 'highImpact', 'chartDataExtraction']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const decision = decideTaskRouting(args);
      const sessionKey = sessionKeyOfExec(exec);
      if (decision.state) {
        store.record(sessionKey, decision.state);
      }
      if (!decision.allow) {
        throw new Error(decision.reason || (prefix + ': blocked'));
      }
      return decision.state;
    }
  });

  ctx.tools.register({
    name: TOOL_STATE_READ,
    description: 'Read the latest or task-specific MacAma risk-aware routing/gating state for the current isolated session.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Optional task identifier; omit to read the latest routing state.' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args = {}, exec) => {
      const taskId = args && typeof args.taskId === 'string' ? args.taskId : undefined;
      return store.read(sessionKeyOfExec(exec), taskId);
    }
  });
}
