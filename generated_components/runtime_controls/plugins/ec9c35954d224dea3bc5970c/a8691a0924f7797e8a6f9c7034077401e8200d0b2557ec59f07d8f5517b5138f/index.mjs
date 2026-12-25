// LOCKED: false
export const name = 'record-scale-severity-conflict-flag';
export const inject = ['tools', 'systemPrompt'];
export const reportToolName = 'recordScaleSeverityConflictFlag.reportAssessment';
export const gateToolName = 'recordScaleSeverityConflictFlag.deliveryGate';
const noSessionScope = '__no_session__';
const conflictReason = 'record-scale-severity-conflict';
const furtherRoute = 'further-investigation';
const standardRoute = 'standard';
function normalizeAssessment(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('assessment must be an object');
  if (typeof input.caseId !== 'string' || input.caseId.trim().length === 0) throw new Error('caseId must be a non-empty string');
  if (typeof input.recordHighSeverity !== 'boolean') throw new Error('recordHighSeverity must be a boolean');
  if (typeof input.selfScaleLowOrZero !== 'boolean') throw new Error('selfScaleLowOrZero must be a boolean');
  if (typeof input.observScaleLowOrZero !== 'boolean') throw new Error('observScaleLowOrZero must be a boolean');
  return { caseId: input.caseId, recordHighSeverity: input.recordHighSeverity, selfScaleLowOrZero: input.selfScaleLowOrZero, observScaleLowOrZero: input.observScaleLowOrZero };
}
export function evaluateSeverityConflict(input) {
  const a = normalizeAssessment(input);
  return a.recordHighSeverity && a.selfScaleLowOrZero && a.observScaleLowOrZero;
}
export function buildDeliveryDecision(caseId, isConflict, known = true) {
  if (isConflict) {
    return {
      allowed: false,
      known,
      caseId,
      conflict: true,
      reason: conflictReason,
      deliveryFlag: { type: 'human-review', required: true, reason: conflictReason },
      deliveryAnnotations: [{ type: 'human-review-required', reason: conflictReason }],
      nextRoute: furtherRoute
    };
  }
  return {
    allowed: true,
    known,
    caseId,
    conflict: false,
    reason: null,
    deliveryFlag: null,
    deliveryAnnotations: [],
    nextRoute: standardRoute
  };
}
export function createConflictStore() {
  const scopes = new Map();
  function normalizeScope(scope) {
    return typeof scope === 'string' && scope.length > 0 ? scope : noSessionScope;
  }
  function getCases(scope) {
    return scopes.get(normalizeScope(scope));
  }
  function ensureCases(scope) {
    const key = normalizeScope(scope);
    let cases = scopes.get(key);
    if (!cases) {
      cases = new Map();
      scopes.set(key, cases);
    }
    return cases;
  }
  return {
    report(scope, input) {
      const isConflict = evaluateSeverityConflict(input);
      const caseId = input.caseId;
      ensureCases(scope).set(caseId, { conflict: isConflict });
      return buildDeliveryDecision(caseId, isConflict, true);
    },
    gate(scope, caseId) {
      if (typeof caseId !== 'string' || caseId.trim().length === 0) throw new Error('caseId must be a non-empty string');
      const cases = getCases(scope);
      const entry = cases ? cases.get(caseId) : undefined;
      return buildDeliveryDecision(caseId, Boolean(entry && entry.conflict), Boolean(entry));
    },
    textFor(scope) {
      const cases = getCases(scope);
      if (!cases) return '';
      const ids = [];
      for (const [caseId, entry] of cases) {
        if (entry.conflict) ids.push(caseId);
      }
      if (ids.length === 0) return '';
      const safeIds = ids.slice(0, 50).map((caseId) => JSON.stringify(caseId));
      return [
        'recordScaleSeverityConflictFlag: conflict cases require human review before final delivery.',
        'Case IDs: ' + safeIds.join(', '),
        'Add a human-review flag with reason record-scale-severity-conflict to the final delivery and route to further-investigation.',
        'Call recordScaleSeverityConflictFlag.deliveryGate before final delivery; if allowed is false, keep the human-review flag and do not emit the routine final result.'
      ].join('\n');
    },
    clear() {
      scopes.clear();
    }
  };
}
export function extractAssessmentFromEvent(event) {
  if (event === null || typeof event !== 'object') return null;
  const data = event.data;
  if (data === null || typeof data !== 'object') return null;
  if (event.type === 'recordScaleSeverityConflictFlag/assessment') {
    if (data.assessment && typeof data.assessment === 'object') return data.assessment;
    return data;
  }
  const namespaced = data.recordScaleSeverityConflictFlagAssessment;
  if (namespaced && typeof namespaced === 'object') return namespaced;
  if (data.toolName === reportToolName && data.assessment && typeof data.assessment === 'object') return data.assessment;
  return null;
}
function readSessionId(value) {
  if (value === null || typeof value !== 'object') return '';
  if (typeof value.id === 'string' && value.id.length > 0) return value.id;
  if (typeof value.sessionId === 'string' && value.sessionId.length > 0) return value.sessionId;
  if (value.session !== value) return readSessionId(value.session);
  return '';
}
function scopeFromSession(session) {
  return readSessionId(session) || noSessionScope;
}
function scopeFromExec(exec) {
  if (exec === null || typeof exec !== 'object') return noSessionScope;
  const agent = exec.agent;
  const agentSession = agent && typeof agent === 'object' ? agent.session : null;
  return readSessionId(agentSession) || readSessionId(exec.session) || noSessionScope;
}
function scopeFromPromptArgs(args) {
  for (const arg of args) {
    if (arg === null || (typeof arg !== 'object' && typeof arg !== 'function')) continue;
    if (typeof arg.sessionId === 'string' && arg.sessionId.length > 0) return arg.sessionId;
    const agent = arg.agent;
    if (agent && typeof agent === 'object') {
      const id = readSessionId(agent.session);
      if (id) return id;
    }
    const session = arg.session;
    if (session && typeof session === 'object') {
      const id = readSessionId(session);
      if (id) return id;
    }
    if (typeof arg.append === 'function') {
      const id = readSessionId(arg);
      if (id) return id;
    }
  }
  return noSessionScope;
}
function registerPromptSection(ctx, store) {
  const sp = ctx.systemPrompt;
  if (sp === null || (typeof sp !== 'object' && typeof sp !== 'function')) return;
  const id = 'recordScaleSeverityConflictFlag.reviewDirective';
  const render = (...args) => store.textFor(scopeFromPromptArgs(args));
  const plain = {
    id,
    name: id,
    title: id,
    priority: 80,
    order: 80,
    content: render,
    render,
    get: render,
    text: render
  };
  const callable = (...args) => render(...args);
  callable.id = id;
  try {
    callable.name = id;
  } catch (error) {
    void error;
  }
  callable.title = id;
  callable.priority = 80;
  callable.order = 80;
  callable.content = callable;
  callable.render = callable;
  callable.get = callable;
  callable.text = callable;
  const disposers = [];
  const attempt = (method, methodArgs) => {
    try {
      const out = method.apply(sp, methodArgs);
      if (typeof out === 'function') disposers.push(out);
      else if (out && typeof out.dispose === 'function') disposers.push(() => out.dispose());
      return true;
    } catch (error) {
      void error;
      return false;
    }
  };
  const registerWith = (method) => {
    if (typeof method !== 'function') return false;
    if (method.length >= 2) {
      return attempt(method, [id, callable]) || attempt(method, [id, plain]) || attempt(method, [plain]);
    }
    if (method.length === 1) {
      return attempt(method, [plain]) || attempt(method, [callable]);
    }
    return attempt(method, [id, callable]) ||
      attempt(method, [id, plain]) ||
      attempt(method, [plain]) ||
      attempt(method, [callable]);
  };
  if (!registerWith(sp.section)) registerWith(sp.context);
  for (const dispose of disposers) ctx.effect(() => dispose);
}
export function apply(ctx, config = {}) {
  void config;
  const store = createConflictStore();
  ctx.tools.register({
    name: reportToolName,
    description: 'Record an abstract synthetic severity-conflict assessment. The boolean fields are host-provided existing severity and scale judgments; no numeric thresholds and no clinical judgment are computed here.',
    parameters: {
      type: 'object',
      properties: {
        caseId: { type: 'string' },
        recordHighSeverity: { type: 'boolean' },
        selfScaleLowOrZero: { type: 'boolean' },
        observScaleLowOrZero: { type: 'boolean' }
      },
      required: ['caseId', 'recordHighSeverity', 'selfScaleLowOrZero', 'observScaleLowOrZero']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => store.report(scopeFromExec(exec), args)
  });
  ctx.tools.register({
    name: gateToolName,
    description: 'Return the delivery gate for a synthetic case. When the recorded synthetic state has a severity conflict, allowed is false and a human-review flag plus further-investigation route are returned; otherwise the standard route is allowed.',
    parameters: {
      type: 'object',
      properties: { caseId: { type: 'string' } },
      required: ['caseId']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => store.gate(scopeFromExec(exec), args?.caseId)
  });
  ctx.on('session/event', (session, event) => {
    const input = extractAssessmentFromEvent(event);
    if (input === null) return;
    try {
      store.report(scopeFromSession(session), input);
    } catch (error) {
      void error;
    }
  });
  registerPromptSection(ctx, store);
  ctx.effect(() => () => { store.clear(); });
}
