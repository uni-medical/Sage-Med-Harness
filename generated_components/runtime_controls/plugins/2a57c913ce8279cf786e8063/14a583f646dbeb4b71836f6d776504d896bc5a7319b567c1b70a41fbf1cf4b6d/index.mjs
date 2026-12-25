// LOCKED: false
export const name = 'measurement-review-admission-control';
export const inject = ['tools'];
export const TOOL_NAME = 'measurementReviewAdmissionControl';

export function makeAdmissionState(measurementId) {
  if (typeof measurementId !== 'string' || measurementId.trim() === '') {
    throw new TypeError('measurementId must be a non-empty string');
  }
  return {
    measurentId: measurementId,
    controlAbnormality: null,
    debugged: false,
    advisoryOnly: false,
    limtation: null,
    admiss: null
  };
}

function requireState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state) ||
      typeof state.measurentId !== 'string' || state.measurentId.trim() === '') {
    throw new TypeError('valid admission state required');
  }
}

function hasLimitation(state) {
  return typeof state.limtation === 'string' && state.limtation.trim() !== '';
}

export function setControlStatus(state, controlAbnormality) {
  requireState(state);
  if (typeof controlAbnormality !== 'boolean') {
    throw new TypeError('controlAbnormality must be a boolean');
  }
  return { ...state, controlAbnormality, admiss: null };
}

export function applyDisposition(state, disposition) {
  requireState(state);
  if (!disposition || typeof disposition !== 'object' || Array.isArray(disposition)) {
    throw new TypeError('disposition object required');
  }
  const { debugged, advisoryOnly, limtation } = disposition;
  if (debugged !== undefined && typeof debugged !== 'boolean') throw new TypeError('debugged must be a boolean');
  if (advisoryOnly !== undefined && typeof advisoryOnly !== 'boolean') throw new TypeError('advisoryOnly must be a boolean');
  if (limtation !== undefined && typeof limtation !== 'string') throw new TypeError('limtation must be a string');
  const nextDebugged = debugged === true ? true : state.debugged;
  const nextAdvisory = advisoryOnly === true ? true : state.advisoryOnly;
  const nextLimitation = typeof limtation === 'string' && limtation.trim() !== '' ? limtation.trim() : state.limtation;
  if (!(debugged === true || advisoryOnly === true || (typeof limtation === 'string' && limtation.trim() !== ''))) {
    throw new TypeError('at least one completed disposition is required');
  }
  return { ...state, debugged: nextDebugged, advisoryOnly: nextAdvisory, limtation: nextLimitation };
}

export function useRestrictionOf(state) {
  requireState(state);
  const limited = state.advisoryOnly === true || hasLimitation(state);
  if (!limited) return null;
  return {
    advisoryOnly: state.advisoryOnly === true,
    limitation: hasLimitation(state) ? state.limtation : null
  };
}

export function evaluateFailureReview(state, options = {}) {
  requireState(state);
  if (options && options.disabled === true) {
    return { admitted: true, reason: null, bypassed: true, nextState: state };
  }
  if (state.controlAbnormality === false) {
    return { admitted: true, reason: null, bypassed: false, nextState: { ...state, admiss: 'admitted' } };
  }
  if (state.controlAbnormality !== true) {
    return {
      admitted: false,
      reason: 'control status is unknown; failure-review admission requires recorded control status',
      bypassed: false,
      nextState: { ...state, admiss: 'blocked' }
    };
  }
  if (!(state.debugged === true || state.advisoryOnly === true || hasLimitation(state))) {
    return {
      admitted: false,
      reason: 'control abnormality requires debugging, advisory-only use, or an explicit limitation before failure review',
      bypassed: false,
      nextState: { ...state, admiss: 'blocked' }
    };
  }
  return { admitted: true, reason: null, bypassed: false, nextState: { ...state, admiss: 'admitted' } };
}

export function formatMeasurementStatus(state) {
  requireState(state);
  return {
    measurentId: state.measurentId,
    controlAbnormality: state.controlAbnormality,
    debugged: state.debugged === true,
    advisoryOnly: state.advisoryOnly === true,
    limtation: state.limtation,
    admiss: state.admiss,
    useRestriction: useRestrictionOf(state)
  };
}

export function resolveToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    let value;
    try {
      value = JSON.parse(raw);
    } catch (err) {
      throw new TypeError('tool arguments must be valid JSON');
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  }
  throw new TypeError('tool arguments must be an object');
}

function runToolAction(states, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('argument object required');
  const action = args.action;
  const id = args.measurentId;
  if (typeof id !== 'string' || id.trim() === '') throw new Error('measurentId must be a non-empty string');
  const current = states.get(id) ?? makeAdmissionState(id);
  if (action === 'recordControlStatus') {
    if (typeof args.controlAbnormality !== 'boolean') {
      throw new Error('controlAbnormality boolean is required for recordControlStatus');
    }
    const next = setControlStatus(current, args.controlAbnormality);
    states.set(id, next);
    return formatMeasurementStatus(next);
  }
  if (action === 'recordDisposition') {
    const next = applyDisposition(current, {
      debugged: args.debugged,
      advisoryOnly: args.advisoryOnly,
      limtation: args.limtation
    });
    states.set(id, next);
    return formatMeasurementStatus(next);
  }
  if (action === 'failureReviewRequest') {
    const decision = evaluateFailureReview(current);
    states.set(id, decision.nextState);
    return {
      measurentId: id,
      admitted: decision.admitted,
      reason: decision.reason,
      status: formatMeasurementStatus(decision.nextState)
    };
  }
  if (action === 'readStatus') {
    const existing = states.get(id);
    if (!existing) return { measurentId: id, found: false, status: null };
    return { measurentId: id, found: true, status: formatMeasurementStatus(existing) };
  }
  throw new Error('unsupported action');
}

function guardToolCall(exec, states) {
  if (!exec || exec.name !== TOOL_NAME) return undefined;
  let args;
  try {
    args = resolveToolArgs(exec.arguments);
  } catch (err) {
    return 'invalid measurementReviewAdmissionControl arguments';
  }
  if (args.action !== 'failureReviewRequest') return undefined;
  const id = args.measurentId;
  if (typeof id !== 'string' || id.trim() === '') {
    return 'measurentId is required for failure review';
  }
  const current = states.get(id) ?? makeAdmissionState(id);
  const decision = evaluateFailureReview(current);
  states.set(id, decision.nextState);
  if (!decision.admitted) return decision.reason;
  return undefined;
}

export function apply(ctx, config = {}) {
  const states = new Map();
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Controls admission of measurements with control abnormalities into failure review. Actions: recordControlStatus, recordDisposition, failureReviewRequest, readStatus.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['recordControlStatus', 'recordDisposition', 'failureReviewRequest', 'readStatus'] },
        measurentId: { type: 'string' },
        controlAbnormality: { type: 'boolean' },
        debugged: { type: 'boolean' },
        advisoryOnly: { type: 'boolean' },
        limtation: { type: 'string' }
      },
      required: ['action', 'measurentId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => runToolAction(states, args)
  });
  const dispose = typeof ctx.tools['gurad'] === 'function'
    ? ctx.tools['gurad']((exec) => guardToolCall(exec, states))
    : (typeof ctx.tools['guard'] === 'function'
      ? ctx.tools['guard']((exec) => guardToolCall(exec, states))
      : undefined);
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
    states.clear();
  });
}
