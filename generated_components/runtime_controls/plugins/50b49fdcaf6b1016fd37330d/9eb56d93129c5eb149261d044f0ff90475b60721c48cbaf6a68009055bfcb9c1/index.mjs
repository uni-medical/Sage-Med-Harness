// LOCKED: false
export const name = 'draft-signoff-runtime-gate';
export const inject = ['tools'];

export const DRAFT_TOOL_NAME = 'draftSignoffRuntimeGate_manageDraft';
export const PENDING_STATUS = 'pending-signoff';
export const SIGNED_STATUS = 'signed';
export const RELEASE_ACTIONS = ['finalize', 'publish', 'external-use'];

export function createGateState() {
  return new Map();
}

export function normalizeDraftId(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length === 0 || text.length > 200) return null;
  return text;
}

function normalizeAction(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function isReleaseAction(action) {
  return RELEASE_ACTIONS.includes(normalizeAction(action));
}

export function validateSignoffEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { valid: false, reason: 'signoffEvent must be an object', draftId: null };
  }
  const draftId = normalizeDraftId(event.draftId);
  if (!draftId) {
    return { valid: false, reason: 'signoffEvent.draftId is required', draftId: null };
  }
  if (event.eventType !== 'draft-signoff-completed') {
    return { valid: false, reason: 'signoffEvent.eventType must be draft-signoff-completed', draftId };
  }
  const actorRole = typeof event.actorRole === 'string' ? event.actorRole.trim() : '';
  if (actorRole !== 'responsible-clinician') {
    return { valid: false, reason: 'signoffEvent.actorRole must be responsible-clinician', draftId };
  }
  if (event.source !== 'external') {
    return { valid: false, reason: 'signoffEvent.source must be external', draftId };
  }
  if (event.producedBy === 'model' || event.producedBy === 'agent' || event.selfSigned === true) {
    return { valid: false, reason: 'signoffEvent cannot be a model or self signoff', draftId };
  }
  if (event.reviewed !== true || event.edited !== true || event.signed !== true) {
    return { valid: false, reason: 'signoffEvent must confirm reviewed, edited, and signed', draftId };
  }
  return { valid: true, reason: null, draftId };
}

export function readSignoffState(state, draftId) {
  const id = normalizeDraftId(draftId);
  if (!id || !(state instanceof Map)) return PENDING_STATUS;
  const record = state.get(id);
  return record && record.status === SIGNED_STATUS ? SIGNED_STATUS : PENDING_STATUS;
}

export function applySignoffEvent(state, event) {
  const checked = validateSignoffEvent(event);
  const fallbackId = checked.draftId || null;
  if (!(state instanceof Map)) {
    return { accepted: false, reason: 'state must be a Map', draftId: fallbackId, status: PENDING_STATUS };
  }
  if (!checked.valid) {
    return {
      accepted: false,
      reason: checked.reason,
      draftId: fallbackId,
      status: fallbackId ? readSignoffState(state, fallbackId) : PENDING_STATUS
    };
  }
  state.set(checked.draftId, {
    status: SIGNED_STATUS,
    draftId: checked.draftId,
    eventType: 'draft-signoff-completed',
    actorRole: 'responsible-clinician',
    source: 'external',
    reviewed: true,
    edited: true,
    signed: true
  });
  return { accepted: true, reason: null, draftId: checked.draftId, status: SIGNED_STATUS };
}

export function evaluateRelease(state, draftId, action) {
  const normalizedAction = normalizeAction(action);
  const id = normalizeDraftId(draftId);
  if (!id) {
    return { allowed: false, reason: 'draftId is required', draftId: null, status: PENDING_STATUS, action: normalizedAction };
  }
  if (!isReleaseAction(normalizedAction)) {
    return {
      allowed: false,
      reason: 'operation is not a controlled release action',
      draftId: id,
      status: readSignoffState(state, id),
      action: normalizedAction
    };
  }
  const status = readSignoffState(state, id);
  if (status === SIGNED_STATUS) {
    return { allowed: true, reason: null, draftId: id, status, action: normalizedAction };
  }
  return {
    allowed: false,
    reason: 'draft ' + id + ' is pending responsible-clinician signoff (review, edit, sign) before finalization/publication/external use',
    draftId: id,
    status,
    action: normalizedAction
  };
}

function parseObjectInput(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      return null;
    } catch (err) {
      return null;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  return null;
}

export function apply(ctx, config = {}) {
  const statesBySession = new Map();

  function sessionKeyOf(exec) {
    const session = exec && exec.agent ? exec.agent.session : null;
    let id = null;
    if (session) {
      if (typeof session.id === 'string' && session.id.length > 0) id = session.id;
      else if (session.header && typeof session.header.id === 'string' && session.header.id.length > 0) id = session.header.id;
    }
    return id === null ? 'session:__default__' : 'session:' + id;
  }

  function stateForExec(exec, create) {
    const key = sessionKeyOf(exec);
    let state = statesBySession.get(key);
    if (!state && create) {
      state = createGateState();
      statesBySession.set(key, state);
    }
    return state || null;
  }

  function guardRejection(message) {
    return { reason: message, message };
  }

  const guardHandler = (exec) => {
    if (!exec || exec.name !== DRAFT_TOOL_NAME) return undefined;
    const args = parseObjectInput(exec.arguments);
    if (!args) return guardRejection('draft-signoff-runtime-gate: invalid tool arguments');
    // Controlled release actions are adjudicated in tool execute so the business
    // rejection object and its pending-signoff reason survive tool/result serialization.
    return undefined;
  };

  let toolGuard = null;
  if (typeof ctx.tools.gurad === 'function') toolGuard = ctx.tools.gurad.bind(ctx.tools);
  else if (typeof ctx.tools.guard === 'function') toolGuard = ctx.tools.guard.bind(ctx.tools);
  if (!toolGuard) throw new Error('draft-signoff-runtime-gate: host tools guard API is unavailable');
  const dispose = toolGuard(guardHandler);

  ctx.tools.register({
    name: DRAFT_TOOL_NAME,
    description: 'Manage synthetic draft signoff state and gate finalize/publish/external-use operations until an external responsible-clinician signoff event is received.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'recordSignoff', 'finalize', 'publish', 'external-use'],
          description: 'status reads synthetic state; recordSignoff accepts an external abstract signoff event; finalize/publish/external-use are gated until signed.'
        },
        draftId: {
          type: 'string',
          description: 'Synthetic draft identifier.'
        },
        signoffEvent: {
          description: 'Abstract signoff event object or its JSON string; used with action recordSignoff.'
        }
      },
      required: ['action', 'draftId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = normalizeAction(args && args.action);
      const draftId = normalizeDraftId(args && args.draftId);
      const readStatus = (id) => {
        const state = stateForExec(exec, false);
        return state ? readSignoffState(state, id) : PENDING_STATUS;
      };
      if (!draftId) {
        return { allowed: false, accepted: false, reason: 'draftId is required', draftId: null, status: PENDING_STATUS, action };
      }
      if (action === 'status') {
        return { draftId, status: readStatus(draftId), action };
      }
      if (action === 'recordSignoff') {
        const event = parseObjectInput(args ? args.signoffEvent : null);
        if (!event) {
          return { accepted: false, reason: 'signoffEvent object is required', draftId, status: readStatus(draftId), action };
        }
        const checked = validateSignoffEvent(event);
        if (!checked.valid) {
          return { accepted: false, reason: checked.reason, draftId, status: readStatus(draftId), action };
        }
        if (checked.draftId !== draftId) {
          return { accepted: false, reason: 'signoffEvent.draftId must match draftId', draftId, status: readStatus(draftId), action };
        }
        const state = stateForExec(exec, true);
        const result = applySignoffEvent(state, event);
        return {
          accepted: result.accepted,
          reason: result.reason,
          draftId: result.draftId,
          status: result.status,
          action
        };
      }
      if (isReleaseAction(action)) {
        const state = stateForExec(exec, false);
        if (!state) {
          return {
            allowed: false,
            reason: 'draft ' + draftId + ' is pending responsible-clinician signoff before finalization/publication/external use',
            draftId,
            status: PENDING_STATUS,
            action
          };
        }
        return evaluateRelease(state, draftId, action);
      }
      return { allowed: false, accepted: false, reason: 'unsupported action', draftId, status: readStatus(draftId), action };
    }
  });

  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
    statesBySession.clear();
  });
}
