// LOCKED: false
export const name = 'med-schema-validation-gate';
export const inject = ['tools'];

const ENTER_TOOL_NAME = 'medSchemaGateEnterDownstream';
const SET_TOOL_NAME = 'medSchemaGateControl';

const controlState = { gateEnabled: null };

export function normalizeGraph(value) {
  if (typeof value === 'string') {
    let parsedValue;
    try {
      parsedValue = JSON.parse(value);
    } catch (error) {
      return { ok: false, value: null };
    }
    if (parsedValue !== null && typeof parsedValue === 'object' && !Array.isArray(parsedValue)) {
      return { ok: true, value: parsedValue };
    }
    return { ok: false, value: null };
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return { ok: true, value };
  }
  return { ok: false, value: null };
}

export function parseToolArguments(raw) {
  if (typeof raw === 'string') {
    let parsedValue;
    try {
      parsedValue = JSON.parse(raw);
    } catch (error) {
      return null;
    }
    if (parsedValue !== null && typeof parsedValue === 'object' && !Array.isArray(parsedValue)) return parsedValue;
    return null;
  }
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return null;
}

export function evaluateGate(input) {
  const gateEnabled = input?.gateEnabled;
  const validationPassed = input?.validationPassed;
  const graph = input?.graph;
  if (gateEnabled !== true && gateEnabled !== false) {
    return {
      allowed: false,
      gated: false,
      errorType: 'GateConfigurationError',
      phase: 'gate-control-missing',
      reason: 'medSchemaValidationGate: gateEnabled must be explicitly configured as true or false'
    };
  }
  if (gateEnabled === false) {
    return {
      allowed: true,
      gated: false,
      phase: 'gate-disabled-pass-through',
      graph
    };
  }
  const normalized = normalizeGraph(graph);
  if (!normalized.ok) {
    return {
      allowed: false,
      gated: true,
      errorType: 'ValidationError',
      phase: 'validation-terminated',
      reason: 'ValidationError: flowchart graph is missing or invalid'
    };
  }
  if (validationPassed !== true) {
    return {
      allowed: false,
      gated: true,
      errorType: 'ValidationError',
      phase: 'validation-terminated',
      reason: 'ValidationError: Val(Ghat) != 1'
    };
  }
  return {
    allowed: true,
    gated: true,
    phase: 'downstream-admitted',
    graph: normalized.value
  };
}

export function apply(ctx, config = {}) {
  const initial = config?.gateEnabled;
  if (initial !== undefined && typeof initial !== 'boolean') {
    throw new Error('med-schema-validation-gate: config.gateEnabled must be boolean when provided');
  }
  controlState.gateEnabled = initial === undefined ? null : initial;

  ctx.tools.register({
    name: SET_TOOL_NAME,
    description: 'Set the med-schema-validation-gate switch explicitly. No default gate state is assumed.',
    parameters: {
      type: 'object',
      properties: {
        gateEnabled: { type: 'boolean', description: 'true enforces Val(Ghat)=1 before downstream entry; false disables this gate judgement.' }
      },
      required: ['gateEnabled']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      if (typeof args.gateEnabled !== 'boolean') throw new Error('gateEnabled must be boolean');
      controlState.gateEnabled = args.gateEnabled;
      return { gateEnabled: controlState.gateEnabled, configured: true };
    }
  });

  ctx.tools.register({
    name: ENTER_TOOL_NAME,
    description: 'Gated synthetic boundary into the downstream stage. The tool guard denies execution with a ValidationError reason when gateEnabled=true and Val(Ghat)!=1; when gateEnabled=false it passes the object through without gate termination.',
    parameters: {
      type: 'object',
      properties: {
        graph: { type: ['object', 'string'], description: 'Parsed flowchart graph as an object or serialized JSON object string.' },
        validationPassed: { type: 'boolean', description: 'Host-supplied hard schema validation result; true only when Val(Ghat)=1.' }
      },
      required: ['graph', 'validationPassed']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      const normalized = normalizeGraph(args.graph);
      if (!normalized.ok) throw new Error('graph must be an object or serialized JSON object string');
      if (typeof args.validationPassed !== 'boolean') throw new Error('validationPassed must be boolean');
      return {
        phase: 'downstream-entered',
        gated: controlState.gateEnabled === true,
        permittedGraph: normalized.value
      };
    }
  });

  const dispose = ctx.tools.guard((exec) => {
    if (exec?.name !== ENTER_TOOL_NAME) return undefined;
    try {
      const args = parseToolArguments(exec?.arguments);
      const decision = evaluateGate({
        gateEnabled: controlState.gateEnabled,
        validationPassed: args?.validationPassed,
        graph: args?.graph
      });
      if (decision.allowed) return undefined;
      return decision.reason;
    } catch (error) {
      return `medSchemaValidationGate: gate decision error: ${error?.message ?? 'unknown error'}`;
    }
  });

  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
  });
}
