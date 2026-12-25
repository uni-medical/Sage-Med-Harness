// LOCKED: false
export const name = 'tool-call-gate';
export const inject = ['tools'];
export const WEB_TOOL = 'tavily';
export const KB_TOOL = 'medisearch';
export const MAX_ITERATIONS = 5;
const REQUIRED_FEATURES = ['timeSensitive', 'specificDetails', 'clinicalEvidence'];
const DUAL_MODES = ['general', 'medical', 'both', 'block'];

export function toolKindOf(toolName) {
  if (toolName === WEB_TOOL) return 'general';
  if (toolName === KB_TOOL) return 'medical';
  return undefined;
}

export function parseArguments(raw) {
  if (typeof raw === 'string') {
    try {
      const v = JSON.parse(raw);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch (err) {
      return null;
    }
    return null;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return null;
}

export function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const issues = [];
  let cap = src.iterationCapEnabled;
  if (cap === undefined) cap = true;
  else if (typeof cap !== 'boolean') {
    issues.push('iterationCapEnabled');
    cap = true;
  }
  let routing = src.routingEnabled;
  if (routing === undefined) routing = true;
  else if (typeof routing !== 'boolean') {
    issues.push('routingEnabled');
    routing = true;
  }
  let policy = src.dualNeedPolicy;
  if (policy === null) policy = undefined;
  if (policy !== undefined && (typeof policy !== 'string' || !DUAL_MODES.includes(policy))) {
    issues.push('dualNeedPolicy');
    policy = undefined;
  }
  return {
    iterationCapEnabled: cap,
    routingEnabled: routing,
    dualNeedPolicy: policy,
    invalidConfigReason: issues.length > 0 ? 'toolCallGate:invalid-config:' + issues.join(',') : undefined
  };
}

function readFeatures(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'toolCallGate:missing-input:features' };
  }
  const out = {};
  for (const k of REQUIRED_FEATURES) {
    if (typeof raw[k] !== 'boolean') {
      return { ok: false, reason: 'toolCallGate:missing-input:features.' + k };
    }
    out[k] = raw[k];
  }
  return { ok: true, value: out };
}

export function evaluateDecision({ kind, features, count = 0, config } = {}) {
  const cfg = config && typeof config === 'object' && ('invalidConfigReason' in config) ? config : normalizeConfig(config);
  if (cfg.invalidConfigReason) return { decision: 'block', reason: cfg.invalidConfigReason };
  if (cfg.iterationCapEnabled && count >= MAX_ITERATIONS) {
    return { decision: 'block', reason: 'toolCallGate:iteration-limit:5' };
  }
  if (!cfg.routingEnabled) return { decision: 'allow' };
  const f = features || {};
  const needGeneral = f.timeSensitive === true || f.specificDetails === true;
  const needMedical = f.clinicalEvidence === true;
  if (!needGeneral && !needMedical) {
    return { decision: 'block', reason: 'toolCallGate:no-retrieval-needed' };
  }
  if (needGeneral && needMedical) {
    if (cfg.dualNeedPolicy === undefined) {
      return { decision: 'block', reason: 'toolCallGate:missing-config:dualNeedPolicy' };
    }
    if (cfg.dualNeedPolicy === 'block') {
      return { decision: 'block', reason: 'toolCallGate:routing-blocked:dual-ambiguous' };
    }
    if (cfg.dualNeedPolicy === 'general' && kind !== 'general') {
      return { decision: 'block', reason: 'toolCallGate:routing-mismatch:general-required' };
    }
    if (cfg.dualNeedPolicy === 'medical' && kind !== 'medical') {
      return { decision: 'block', reason: 'toolCallGate:routing-mismatch:medical-required' };
    }
    return { decision: 'allow' };
  }
  if (needGeneral && kind !== 'general') {
    return { decision: 'block', reason: 'toolCallGate:routing-mismatch:general-required' };
  }
  if (needMedical && kind !== 'medical') {
    return { decision: 'block', reason: 'toolCallGate:routing-mismatch:medical-required' };
  }
  return { decision: 'allow' };
}

export function createGateEngine(config = {}) {
  const cfg = normalizeConfig(config);
  const counts = new Map();
  function check(input = {}) {
    const kind = toolKindOf(input.tool);
    if (!kind) return { decision: 'block', reason: 'toolCallGate:unknown-retrieval-tool' };
    if (cfg.invalidConfigReason) return { decision: 'block', reason: cfg.invalidConfigReason };
    if (!cfg.iterationCapEnabled && !cfg.routingEnabled) return { decision: 'allow' };
    const queryId = input.queryId;
    if (cfg.iterationCapEnabled && (typeof queryId !== 'string' || queryId.length === 0)) {
      return { decision: 'block', reason: 'toolCallGate:missing-input:queryId' };
    }
    let features;
    if (cfg.routingEnabled) {
      const fr = readFeatures(input.features);
      if (!fr.ok) return { decision: 'block', reason: fr.reason };
      features = fr.value;
    }
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.length > 0 ? input.sessionId : 'default';
    const key = cfg.iterationCapEnabled ? JSON.stringify([sessionId, queryId]) : '';
    const count = cfg.iterationCapEnabled ? (counts.get(key) ?? 0) : 0;
    const decision = evaluateDecision({ kind, features, count, config: cfg });
    if (decision.decision === 'allow' && cfg.iterationCapEnabled) counts.set(key, count + 1);
    return decision;
  }
  function clear() {
    counts.clear();
  }
  return { check, clear };
}

export function apply(ctx, config = {}) {
  const gate = createGateEngine(config);
  const tools = ctx.tools;
  let registerGuard = null;
  if (typeof tools.gurad === 'function') registerGuard = tools.gurad.bind(tools);
  else if (typeof tools.guard === 'function') registerGuard = tools.guard.bind(tools);
  if (registerGuard === null) throw new Error('toolCallGate: tools.gurad unavailable');
  const dispose = registerGuard(exec => {
    const kind = toolKindOf(exec?.name);
    if (!kind) return undefined;
    try {
      const args = parseArguments(exec?.arguments);
      const session = exec?.agent?.session;
      const sessionId = typeof session?.id === 'string' ? session.id : undefined;
      const decision = gate.check({
        sessionId,
        queryId: args?.queryId,
        tool: exec?.name,
        features: args?.features
      });
      return decision.decision === 'allow' ? undefined : decision.reason;
    } catch (err) {
      return 'toolCallGate:error:' + (err && err.message ? err.message : 'unknown');
    }
  });
  const featuresSchema = {
    type: 'object',
    properties: {
      timeSensitive: { type: 'boolean' },
      specificDetails: { type: 'boolean' },
      clinicalEvidence: { type: 'boolean' }
    },
    required: ['timeSensitive', 'specificDetails', 'clinicalEvidence']
  };
  const makeTool = (toolName, label) => ({
    name: toolName,
    description: 'Abstract ' + label + ' endpoint gated by tool-call-gate; returns only an execution acknowledgement and no retrieval content.',
    parameters: {
      type: 'object',
      properties: {
        queryId: { type: 'string' },
        features: featuresSchema
      },
      required: ['queryId', 'features']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async () => ({ called: true, tool: toolName })
  });
  tools.register(makeTool(WEB_TOOL, 'general web retrieval call'));
  tools.register(makeTool(KB_TOOL, 'medical knowledge base call'));
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      gate.clear();
      if (typeof dispose === 'function') dispose();
    });
  }
}