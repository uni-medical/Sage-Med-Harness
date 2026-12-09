// LOCKED: false
// LOCKED: false
export const name = 'dart-cloud-session-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'dartCloudSessionMemory';
const MAX_EVENTS = 500;
const MAX_RESPONSES = 200;
const MAX_PROMPT_RESPONSES = 10;
const MAX_PROMPT_VALUE_LENGTH = 400;

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
  return value;
}

function cloneJson(value, label) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (err) {
    throw new TypeError(`${label} must be JSON-serializable`);
  }
}

const PROCESSING_LOCATIONS = new Set(['browser', 'cloud', 'robot']);

export function createActivityModule(spec) {
  assertPlainObject(spec, 'activity module');
  const id = assertNonEmptyString(spec.id, 'activity module id');
  const title = assertNonEmptyString(spec.title, 'activity module title');
  if (!Array.isArray(spec.steps) || spec.steps.length === 0) {
    throw new TypeError('activity module steps must be a non-empty array');
  }
  const steps = spec.steps.map((step, index) => {
    assertPlainObject(step, `step[${index}]`);
    const stepId = assertNonEmptyString(step.id, `step[${index}].id`);
    const responses = Array.isArray(step.responses) ? step.responses : [];
    const normalizedResponses = responses.map((r, ri) => {
      assertPlainObject(r, `step[${index}].responses[${ri}]`);
      return {
        id: assertNonEmptyString(r.id, `step[${index}].responses[${ri}].id`),
        type: typeof r.type === 'string' && r.type ? r.type : 'text',
        required: r.required === true,
      };
    });
    const robotBehaviors = Array.isArray(step.robotBehaviors) ? step.robotBehaviors : [];
    const normalizedBehaviors = robotBehaviors.map((b, bi) => {
      assertPlainObject(b, `step[${index}].robotBehaviors[${bi}]`);
      return {
        command: assertNonEmptyString(b.command, `step[${index}].robotBehaviors[${bi}].command`),
        at: typeof b.at === 'string' && b.at ? b.at : 'step-start',
      };
    });
    const location = step.processingLocation === undefined ? 'cloud' : step.processingLocation;
    if (!PROCESSING_LOCATIONS.has(location)) {
      throw new TypeError(`step[${index}].processingLocation must be one of browser|cloud|robot`);
    }
    return { id: stepId, responses: normalizedResponses, robotBehaviors: normalizedBehaviors, processingLocation: location };
  });
  const version = Number.isInteger(spec.version) && spec.version > 0 ? spec.version : 1;
  return { id, title, version, steps };
}

export function createActivityRegistry(initialModules = []) {
  if (!Array.isArray(initialModules)) {
    throw new TypeError('initialModules must be an array');
  }
  const modules = new Map();
  const registry = {
    register(spec) {
      const mod = createActivityModule(spec);
      const existing = modules.get(mod.id);
      if (existing && existing.version >= mod.version) {
        throw new Error(`activity module ${mod.id} already registered at version ${existing.version}`);
      }
      modules.set(mod.id, mod);
      return mod;
    },
    get(id) {
      assertNonEmptyString(id, 'activity module id');
      return modules.get(id) || null;
    },
    list() {
      return [...modules.values()].sort((a, b) => a.id.localeCompare(b.id));
    },
    size() {
      return modules.size;
    },
  };
  for (const spec of initialModules) {
    registry.register(spec);
  }
  return registry;
}

export function createSessionStore(options = {}) {
  const maxEvents = Number.isInteger(options.maxEvents) && options.maxEvents > 0 ? options.maxEvents : MAX_EVENTS;
  const maxResponses = Number.isInteger(options.maxResponses) && options.maxResponses > 0 ? options.maxResponses : MAX_RESPONSES;
  const sessions = new Map();

  function ensure(userId, sessionId) {
    assertNonEmptyString(userId, 'userId');
    assertNonEmptyString(sessionId, 'sessionId');
    const key = `${userId}::${sessionId}`;
    let record = sessions.get(key);
    if (!record) {
      record = {
        userId,
        sessionId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        currentActivityId: null,
        currentStepIndex: 0,
        completedActivityIds: [],
        responses: [],
        events: [],
        artifacts: [],
      };
      sessions.set(key, record);
    }
    return record;
  }

  function touch(record) {
    record.updatedAt = new Date().toISOString();
  }

  const store = {
    startSession(userId, sessionId) {
      const record = ensure(userId, sessionId);
      touch(record);
      return cloneJson(record, 'session record');
    },
    getSession(userId, sessionId) {
      assertNonEmptyString(userId, 'userId');
      assertNonEmptyString(sessionId, 'sessionId');
      const record = sessions.get(`${userId}::${sessionId}`);
      return record ? cloneJson(record, 'session record') : null;
    },
    listSessions(userId) {
      assertNonEmptyString(userId, 'userId');
      return [...sessions.values()]
        .filter((r) => r.userId === userId)
        .map((r) => ({ sessionId: r.sessionId, updatedAt: r.updatedAt, currentActivityId: r.currentActivityId }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    setProgress(userId, sessionId, activityId, stepIndex) {
      assertNonEmptyString(activityId, 'activityId');
      if (!Number.isInteger(stepIndex) || stepIndex < 0) {
        throw new TypeError('stepIndex must be a non-negative integer');
      }
      const record = ensure(userId, sessionId);
      record.currentActivityId = activityId;
      record.currentStepIndex = stepIndex;
      touch(record);
      return cloneJson(record, 'session record');
    },
    completeActivity(userId, sessionId, activityId) {
      assertNonEmptyString(activityId, 'activityId');
      const record = ensure(userId, sessionId);
      if (!record.completedActivityIds.includes(activityId)) {
        record.completedActivityIds.push(activityId);
      }
      if (record.currentActivityId === activityId) {
        record.currentActivityId = null;
        record.currentStepIndex = 0;
      }
      touch(record);
      return cloneJson(record, 'session record');
    },
    recordResponse(userId, sessionId, activityId, stepId, responseId, value) {
      assertNonEmptyString(activityId, 'activityId');
      assertNonEmptyString(stepId, 'stepId');
      assertNonEmptyString(responseId, 'responseId');
      const record = ensure(userId, sessionId);
      record.responses.push({
        activityId,
        stepId,
        responseId,
        value: cloneJson(value, 'response value'),
        at: new Date().toISOString(),
      });
      if (record.responses.length > maxResponses) {
        record.responses.splice(0, record.responses.length - maxResponses);
      }
      touch(record);
      return cloneJson(record, 'session record');
    },
    recordEvent(userId, sessionId, type, payload = {}) {
      assertNonEmptyString(type, 'event type');
      assertPlainObject(payload, 'event payload');
      const record = ensure(userId, sessionId);
      record.events.push({ type, payload: cloneJson(payload, 'event payload'), at: new Date().toISOString() });
      if (record.events.length > maxEvents) {
        record.events.splice(0, record.events.length - maxEvents);
      }
      touch(record);
      return cloneJson(record, 'session record');
    },
    recordArtifact(userId, sessionId, artifact) {
      assertPlainObject(artifact, 'artifact');
      const key = assertNonEmptyString(artifact.key, 'artifact key');
      const record = ensure(userId, sessionId);
      record.artifacts.push({
        key,
        contentType: typeof artifact.contentType === 'string' ? artifact.contentType : 'application/octet-stream',
        bytes: Number.isFinite(artifact.bytes) ? artifact.bytes : 0,
        at: new Date().toISOString(),
      });
      touch(record);
      return cloneJson(record, 'session record');
    },
    resume(userId, sessionId) {
      const record = store.getSession(userId, sessionId);
      if (!record) {
        return { found: false, resumePoint: null };
      }
      return {
        found: true,
        resumePoint: {
          currentActivityId: record.currentActivityId,
          currentStepIndex: record.currentStepIndex,
          completedActivityIds: record.completedActivityIds.slice(),
          lastUpdatedAt: record.updatedAt,
        },
      };
    },
  };
  return store;
}

function formatResponseValue(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch (err) {
    text = String(value);
  }
  if (typeof text !== 'string') text = String(text);
  return text.length > MAX_PROMPT_VALUE_LENGTH ? `${text.slice(0, MAX_PROMPT_VALUE_LENGTH)}...` : text;
}

export function summarizeSession(record, registry) {
  if (!record) {
    return 'No persisted session state for this user yet.';
  }
  const lines = [];
  lines.push(`Session ${record.sessionId} (user ${record.userId}) last updated ${record.updatedAt}.`);
  if (record.currentActivityId) {
    const mod = registry ? registry.get(record.currentActivityId) : null;
    const title = mod ? mod.title : record.currentActivityId;
    lines.push(`In progress: ${title} at step index ${record.currentStepIndex}.`);
  } else {
    lines.push('No activity currently in progress.');
  }
  if (record.completedActivityIds.length > 0) {
    lines.push(`Completed activities: ${record.completedActivityIds.join(', ')}.`);
  }
  lines.push(
    `Recorded responses: ${record.responses.length}; events: ${record.events.length}; artifacts: ${record.artifacts.length}.`,
  );
  if (record.responses.length > 0) {
    lines.push('Recorded response values (most recent 10):');
    for (const response of record.responses.slice(-MAX_PROMPT_RESPONSES)) {
      lines.push(
        `- ${response.activityId}/${response.stepId}/${response.responseId} = ${formatResponseValue(response.value)}`,
      );
    }
  }
  return lines.join('\n');
}

export function summarizeRegistry(registry) {
  const mods = registry.list();
  if (mods.length === 0) {
    return 'No activity modules registered.';
  }
  return mods
    .map((m) => `- ${m.id} v${m.version}: ${m.title} (${m.steps.length} steps)`)
    .join('\n');
}

function normalizeSessionRef(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.userId !== 'string' || value.userId.trim() === '') return null;
  if (typeof value.sessionId !== 'string' || value.sessionId.trim() === '') return null;
  return { userId: value.userId, sessionId: value.sessionId };
}

function sessionIdOf(context) {
  if (!context || typeof context !== 'object') return null;
  const subject = context.agent && typeof context.agent === 'object' ? context.agent : context.scope;
  if (!subject || typeof subject !== 'object') return null;
  for (const candidate of [subject.sessionId, subject.session?.header?.id, subject.session?.id, subject.id]) {
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return null;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const cfg = config && typeof config === 'object' ? config : {};
  const registry = createActivityRegistry(Array.isArray(cfg.modules) ? cfg.modules : []);
  const store = createSessionStore({
    maxEvents: cfg.maxEvents,
    maxResponses: cfg.maxResponses,
  });

  // Session state is addressed by the host Session id. startSession() binds the
  // session that new writes belong to, so prompt assembly for an agent reads the
  // state of that agent's session instead of a static configuration value.
  const bindings = new Map();
  let defaultBinding = normalizeSessionRef(cfg.activeSession);
  if (defaultBinding) bindings.set(defaultBinding.sessionId, defaultBinding);

  function bind(userId, sessionId) {
    const binding = { userId, sessionId };
    bindings.set(sessionId, binding);
    defaultBinding = binding;
    return { ...binding };
  }

  function unbind(sessionId) {
    if (sessionId === undefined) {
      bindings.clear();
      defaultBinding = null;
      return;
    }
    assertNonEmptyString(sessionId, 'sessionId');
    bindings.delete(sessionId);
    if (defaultBinding && defaultBinding.sessionId === sessionId) defaultBinding = null;
  }

  function bindSession(userId, sessionId) {
    assertNonEmptyString(userId, 'userId');
    assertNonEmptyString(sessionId, 'sessionId');
    const record = store.startSession(userId, sessionId);
    bind(userId, sessionId);
    return record;
  }

  function currentBinding(context) {
    const sessionId = sessionIdOf(context);
    if (sessionId !== null) {
      return bindings.get(sessionId) || null;
    }
    return defaultBinding;
  }

  const service = {
    registry,
    store,
    registerModule: (spec) => registry.register(spec),
    listModules: () => registry.list(),
    startSession: (userId, sessionId) => {
      const record = store.startSession(userId, sessionId);
      bind(userId, sessionId);
      return record;
    },
    bindSession,
    activateSession: (userId, sessionId) => bindSession(userId, sessionId),
    unbindSession: (sessionId) => {
      unbind(sessionId);
      return defaultBinding ? { ...defaultBinding } : null;
    },
    activeSession: () => (defaultBinding ? { ...defaultBinding } : null),
    resume: (userId, sessionId) => store.resume(userId, sessionId),
    setProgress: (userId, sessionId, activityId, stepIndex) =>
      store.setProgress(userId, sessionId, activityId, stepIndex),
    completeActivity: (userId, sessionId, activityId) => store.completeActivity(userId, sessionId, activityId),
    recordResponse: (userId, sessionId, activityId, stepId, responseId, value) =>
      store.recordResponse(userId, sessionId, activityId, stepId, responseId, value),
    recordEvent: (userId, sessionId, type, payload) => store.recordEvent(userId, sessionId, type, payload),
    recordArtifact: (userId, sessionId, artifact) => store.recordArtifact(userId, sessionId, artifact),
    getSession: (userId, sessionId) => store.getSession(userId, sessionId),
    summarize: (userId, sessionId) => summarizeSession(store.getSession(userId, sessionId), registry),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}State`,
      order: 40,
      text: (context = {}) => {
        const binding = currentBinding(context);
        const parts = ['Recorded session state (user + session keyed):'];
        if (binding) {
          parts.push(summarizeSession(store.getSession(binding.userId, binding.sessionId), registry));
        } else {
          parts.push('No active session bound to this context.');
        }
        parts.push('Registered activity modules:');
        parts.push(summarizeRegistry(registry));
        return parts.join('\n');
      },
    });
  }

  return service;
}

export default { name, inject, apply };