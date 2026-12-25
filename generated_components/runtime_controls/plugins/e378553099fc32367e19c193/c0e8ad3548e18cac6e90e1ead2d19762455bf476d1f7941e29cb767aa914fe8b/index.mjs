// LOCKED: false
export const name = 'session-supervision-control';
export const inject = [];

export const PRE_DEFINED_EVENT_CATEGORIES = Object.freeze([
  'invalidating-content-production',
  'blinding-compromising-answer',
  'acute-crisis-reaction'
]);

export const ENDING_PROMPT_TEXT = 'The supervising coach has decided to end this session.';

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(label + ' must be a non-empty string');
  }
  return value;
}

function requireBoolean(value, label) {
  if (typeof value !== 'boolean') {
    throw new Error(label + ' must be a boolean');
  }
  return value;
}

function optionalBoolean(value, label) {
  if (value === undefined) return false;
  return requireBoolean(value, label);
}

function normaliseInterventionForm(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    return requireNonEmptyString(value, 'supervisorInterventionForm');
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (error) {
      throw new Error('supervisorInterventionForm must be JSON-serialisable');
    }
  }
  throw new Error('supervisorInterventionForm must be a non-empty string or JSON object');
}

export function normalizeSessionControlInput(input, config = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('input must be an object');
  }
  const settings = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const sessionId = requireNonEmptyString(input.sessionId, 'sessionId');
  let controlEnabled;
  if (input.controlEnabled === undefined) {
    controlEnabled = settings.controlEnabled === undefined
      ? true
      : requireBoolean(settings.controlEnabled, 'config.controlEnabled');
  } else {
    controlEnabled = requireBoolean(input.controlEnabled, 'controlEnabled');
  }
  let durationMinutes = null;
  if (input.durationMinutes !== undefined && input.durationMinutes !== null) {
    if (typeof input.durationMinutes !== 'number' || !Number.isFinite(input.durationMinutes) || input.durationMinutes < 0) {
      throw new Error('durationMinutes must be a finite non-negative number');
    }
    durationMinutes = input.durationMinutes;
  }
  let eventCategory = null;
  if (input.eventCategory !== undefined && input.eventCategory !== null) {
    eventCategory = requireNonEmptyString(input.eventCategory, 'eventCategory');
  }
  const nearSessionEnding = optionalBoolean(input.nearSessionEnding, 'nearSessionEnding');
  const hasSupervisorDecision = optionalBoolean(input.supervisorDecision, 'supervisorDecision');
  const supervisorInterventionForm = normaliseInterventionForm(input.supervisorInterventionForm);
  let endingPromptText = null;
  if (input.endingPromptText !== undefined && input.endingPromptText !== null) {
    endingPromptText = requireNonEmptyString(input.endingPromptText, 'endingPromptText');
  }
  return {
    sessionId,
    controlEnabled,
    durationMinutes,
    eventCategory,
    nearSessionEnding,
    supervisorDecision: hasSupervisorDecision,
    supervisorInterventionForm,
    endingPromptText
  };
}

export function evaluateSessionControl(previousState, input, config = {}) {
  const normalized = normalizeSessionControlInput(input, config);
  const sessionId = normalized.sessionId;
  if (previousState !== undefined && previousState !== null) {
    if (typeof previousState !== 'object' || previousState.sessionId !== sessionId) {
      throw new Error('previousState must belong to the same sessionId');
    }
  }
  if (!normalized.controlEnabled) {
    const nextState = {
      sessionId,
      supervisorInterventionActive: false,
      supervisorInterventionForm: null
    };
    const result = {
      sessionId,
      controlEnabled: false,
      eventCategory: normalized.eventCategory,
      eventMatched: false,
      durationMinutes: normalized.durationMinutes,
      nearSessionEnding: normalized.nearSessionEnding,
      supervisorDecision: normalized.supervisorDecision,
      flowState: 'regular',
      supervisorInterventionActive: false,
      supervisorInterventionForm: null,
      supervisorInterventionFormMissing: false,
      endingPrompt: null,
      endingPromptMissingDuration: false
    };
    return { nextState, result, notifications: [] };
  }
  const wasActive = previousState !== undefined && previousState !== null && previousState.supervisorInterventionActive === true;
  const previousForm = previousState !== undefined && previousState !== null
    ? previousState.supervisorInterventionForm ?? null
    : null;
  const eventMatched = normalized.eventCategory !== null && PRE_DEFINED_EVENT_CATEGORIES.includes(normalized.eventCategory);
  const active = wasActive || eventMatched;
  let form = previousForm;
  if (normalized.supervisorInterventionForm !== null && active) {
    form = normalized.supervisorInterventionForm;
  }
  const nextState = {
    sessionId,
    supervisorInterventionActive: active,
    supervisorInterventionForm: form
  };
  const endingRequestedBySupervisor = normalized.nearSessionEnding && normalized.supervisorDecision;
  const endingPromptMissingDuration = endingRequestedBySupervisor && normalized.durationMinutes === null;
  const endingPrompt = endingRequestedBySupervisor && normalized.durationMinutes !== null
    ? {
        kind: 'session-ending-prompt',
        text: normalized.endingPromptText !== null ? normalized.endingPromptText : ENDING_PROMPT_TEXT,
        source: 'supervisor-decision'
      }
    : null;
  const flowState = active ? 'supervisor-intervention' : 'regular';
  const notifications = [];
  if (active) {
    notifications.push({
      name: 'session-supervision-control/flow',
      payload: {
        sessionId,
        flowState,
        eventMatched,
        eventCategory: normalized.eventCategory,
        supervisorInterventionActive: true,
        supervisorInterventionForm: form,
        supervisorInterventionFormMissing: form === null
      }
    });
  }
  if (endingPrompt !== null) {
    notifications.push({
      name: 'session-supervision-control/ending-prompt',
      payload: { sessionId, endingPrompt }
    });
  }
  const result = {
    sessionId,
    controlEnabled: true,
    eventCategory: normalized.eventCategory,
    eventMatched,
    durationMinutes: normalized.durationMinutes,
    nearSessionEnding: normalized.nearSessionEnding,
    supervisorDecision: normalized.supervisorDecision,
    flowState,
    supervisorInterventionActive: active,
    supervisorInterventionForm: form,
    supervisorInterventionFormMissing: active && form === null,
    endingPrompt,
    endingPromptMissingDuration
  };
  return { nextState, result, notifications };
}

function asJsonObject(value) {
  if (value === undefined || value === null) return null;
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch (error) {
      return null;
    }
  }
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  return candidate;
}

function extractSupervisionEventInput(session, event) {
  if (event === null || typeof event !== 'object') return null;
  const data = asJsonObject(event.data);
  let envelope = event.sessionSupervisionControl;
  if ((envelope === undefined || envelope === null) && data !== null) {
    envelope = data.sessionSupervisionControl;
  }
  if ((envelope === undefined || envelope === null) && event.type === 'session-supervision-control/event') {
    envelope = event.data;
  }
  if (envelope === undefined || envelope === null) return null;
  const parsed = asJsonObject(envelope);
  if (parsed === null) return null;
  const sessionId = typeof parsed.sessionId === 'string'
    ? parsed.sessionId
    : (session !== null && session !== undefined && typeof session.id === 'string' ? session.id : event.sessionId);
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return null;
  return { ...parsed, sessionId };
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const settings = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const processInput = (input) => {
    const key = input !== null && typeof input === 'object' && typeof input.sessionId === 'string'
      ? input.sessionId
      : undefined;
    const previous = key !== undefined ? states.get(key) : undefined;
    const evaluation = evaluateSessionControl(previous, input, settings);
    states.set(evaluation.nextState.sessionId, evaluation.nextState);
    for (const notification of evaluation.notifications) {
      ctx.emit(notification.name, notification.payload);
    }
    return evaluation.result;
  };
  const service = {
    handle(input) {
      return processInput(input);
    },
    readSession(sessionId) {
      const id = requireNonEmptyString(sessionId, 'sessionId');
      const state = states.get(id);
      if (state === undefined) {
        return {
          sessionId: id,
          supervisorInterventionActive: false,
          supervisorInterventionForm: null,
          flowState: 'regular'
        };
      }
      return {
        sessionId: id,
        supervisorInterventionActive: state.supervisorInterventionActive,
        supervisorInterventionForm: state.supervisorInterventionForm,
        flowState: state.supervisorInterventionActive ? 'supervisor-intervention' : 'regular'
      };
    },
    clearSession(sessionId) {
      const id = requireNonEmptyString(sessionId, 'sessionId');
      return states.delete(id);
    }
  };
  ctx.provide('sessionSupervisionControl', service);
  ctx.on('session/event', (session, event) => {
    const input = extractSupervisionEventInput(session, event);
    if (input === null) return;
    try {
      processInput(input);
    } catch (error) {
      ctx.emit('session-supervision-control/input-error', {
        sessionId: input.sessionId,
        message: String(error !== null && error !== undefined && error.message !== undefined ? error.message : error)
      });
    }
  }, { global: true });
  ctx.effect(() => () => {
    states.clear();
  });
}
