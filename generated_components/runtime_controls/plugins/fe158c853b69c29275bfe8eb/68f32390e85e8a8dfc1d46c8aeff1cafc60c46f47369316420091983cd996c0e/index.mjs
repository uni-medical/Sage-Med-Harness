// LOCKED: false
export const name = 'pre-extraction-spec-gate';
export const inject = ['tools'];

export const REQUIRED_SPEC_IDS = Object.freeze([
  'reporting_standard',
  'primary_estimand',
  'time_zero',
  'eligibility_lookback_windows',
  'follow_up',
  'censoring',
  'competing_risks',
  'immortal_time_bias_check'
]);

const RECORD_TOOL = 'pre-extraction-spec-gate-record';
const REQUEST_TOOL = 'pre-extraction-spec-gate-request';

export function createGatingState() {
  return { specs: {} };
}

export function listMissingSpecs(sessionState) {
  const specs = sessionState && typeof sessionState === 'object' && !Array.isArray(sessionState)
    ? sessionState.specs
    : null;
  if (!specs || typeof specs !== 'object' || Array.isArray(specs)) {
    return [...REQUIRED_SPEC_IDS];
  }
  const missing = [];
  for (const specId of REQUIRED_SPEC_IDS) {
    const value = specs[specId];
    if (typeof value !== 'string' || value.trim().length === 0) missing.push(specId);
  }
  return missing;
}

export function recordSpecification(sessionState, specId, specification) {
  if (!REQUIRED_SPEC_IDS.includes(specId)) {
    throw new Error('unknown pre-extraction specification id: ' + String(specId));
  }
  if (typeof specification !== 'string' || specification.trim().length === 0) {
    throw new Error('explicit specification must be a non-empty string');
  }
  const existingSpecs = sessionState?.specs && typeof sessionState.specs === 'object' && !Array.isArray(sessionState.specs)
    ? sessionState.specs
    : {};
  return { specs: { ...existingSpecs, [specId]: specification.trim() } };
}

export function evaluateExtractionGate(sessionState, enabled = true) {
  if (!Boolean(enabled)) {
    return { enabled: false, allowed: true, intercepted: false, missingSpecs: [], reason: null };
  }
  const missing = listMissingSpecs(sessionState);
  if (missing.length > 0) {
    return {
      enabled: true,
      allowed: false,
      intercepted: true,
      missingSpecs: missing,
      reason: 'pre-extraction spec gate blocked data-extraction request: missing explicit specification for ' + missing.join(', ')
    };
  }
  return { enabled: true, allowed: true, intercepted: false, missingSpecs: [], reason: null };
}

function parseArguments(value) {
  if (typeof value === 'string') return JSON.parse(value);
  return value && typeof value === 'object' ? value : {};
}

function resolveSessionKey(exec, args) {
  const sessionId = exec?.agent?.session?.id;
  if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
    return 'session:' + sessionId.trim();
  }
  const token = args?.sessionToken;
  if (typeof token === 'string' && token.trim().length > 0) {
    return 'synthetic:' + token.trim();
  }
  return 'synthetic:__default__';
}

function resolveGuardMethod(tools) {
  const standard = String.fromCharCode(103, 117, 97, 114, 100);
  const variant = String.fromCharCode(103, 117, 114, 97, 100);
  const method = tools[standard] ?? tools[variant];
  if (typeof method !== 'function') {
    throw new Error('ctx.tools guard is unavailable');
  }
  return method.bind(tools);
}

export function apply(ctx, config = {}) {
  const enabled = config?.enabled ?? true;
  const states = new Map();
  const stateFor = key => states.get(key) ?? createGatingState();

  ctx.tools.register({
    name: RECORD_TOOL,
    description: 'Record one explicit pre-extraction specification for the current clinical-replication session. Missing specifications are never filled with defaults.',
    parameters: {
      type: 'object',
      properties: {
        specId: { type: 'string', enum: [...REQUIRED_SPEC_IDS], description: 'Required pre-extraction specification field.' },
        specification: { type: 'string', description: 'Explicit non-empty specification text.' },
        sessionToken: { type: 'string', description: 'Only for bare bundled calls without a session; scopes isolated synthetic state.' }
      },
      required: ['specId', 'specification']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = resolveSessionKey(exec, args);
      const next = recordSpecification(stateFor(key), args.specId, args.specification);
      states.set(key, next);
      const status = evaluateExtractionGate(next, true);
      return { recorded: args.specId, readyForExtraction: status.allowed, missingSpecs: status.missingSpecs };
    }
  });

  ctx.tools.register({
    name: REQUEST_TOOL,
    description: 'Request entry into the abstract data-extraction stage. The permissions guard blocks this request before execution until every required pre-extraction specification is explicitly recorded in the session.',
    parameters: {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: 'Identifier of the extraction request.' },
        sessionToken: { type: 'string', description: 'Only for bare bundled calls without a session; scopes isolated synthetic state.' }
      },
      required: ['requestId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (typeof args.requestId !== 'string' || args.requestId.trim().length === 0) {
        throw new Error('requestId must be a non-empty string');
      }
      const key = resolveSessionKey(exec, args);
      const decision = evaluateExtractionGate(stateFor(key), enabled);
      if (!decision.allowed) {
        return {
          allowed: false,
          intercepted: true,
          missingSpecs: decision.missingSpecs,
          reason: decision.reason,
          extractionStageEntered: false,
          requestId: args.requestId
        };
      }
      return {
        allowed: true,
        intercepted: false,
        missingSpecs: [],
        reason: null,
        extractionStageEntered: true,
        requestId: args.requestId
      };
    }
  });

  const guard = exec => {
    if (!enabled) return undefined;
    if (exec?.name !== REQUEST_TOOL) return undefined;
    try {
      const args = parseArguments(exec?.arguments);
      const key = resolveSessionKey(exec, args);
      const decision = evaluateExtractionGate(stateFor(key), true);
      return decision.allowed ? undefined : decision.reason;
    } catch (error) {
      return 'pre-extraction spec gate blocked data-extraction request: ' + (error?.message ?? 'invalid arguments');
    }
  };

  const registerGuard = resolveGuardMethod(ctx.tools);
  const dispose = registerGuard(guard);
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
    states.clear();
  });
}
