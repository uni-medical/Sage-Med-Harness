// LOCKED: false
export const name = 'within-episode-self-improvement';
export const inject = ['tools'];

const SERVIC = 'withinEpisodeSelfImprovement';
const TOOL_DRAFT = 'within-episode-self-improvement-draft';
const TOOL_CHECK = 'within-episode-self-improvement-check';
const TOOL_PLAN = 'within-episode-self-improvement-plan';

function hasOwn(obj, key) {
  return obj != null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

function isObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function parseJsonish(value, label) {
  if (typeof value === 'string') {
    try {
      return { ok: true, value: JSON.parse(value) };
    } catch {
      return { ok: false, error: label + ' must be valid JSON' };
    }
  }
  return { ok: true, value };
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let text = '';
    for (const part of content) {
      if (part && typeof part.text === 'string') text += part.text;
    }
    return text.length > 0 ? text : null;
  }
  if (isObject(content) && typeof content.text === 'string') return content.text;
  return null;
}

export function validateDraftPayload(raw, configSwitch) {
  const rawParsed = parseJsonish(raw, 'draft payload');
  if (!rawParsed.ok) return { ok: false, error: rawParsed.error };
  const payload = rawParsed.value;
  if (!isObject(payload)) return { ok: false, error: 'draft payload must be an object' };
  if (!isNonEmptyString(payload.requestId)) return { ok: false, error: "draft payload requires non-empty string 'requestId'" };
  const contextParsed = parseJsonish(payload.context, 'context');
  if (!contextParsed.ok) return { ok: false, error: contextParsed.error };
  if (!isObject(contextParsed.value)) return { ok: false, error: "draft payload requires object 'context'" };
  const draftRaw = hasOwn(payload, 'draft_plan') ? payload.draft_plan : payload.draftPlan;
  const draftParsed = parseJsonish(draftRaw, 'draft_plan');
  if (!draftParsed.ok) return { ok: false, error: draftParsed.error };
  if (!isObject(draftParsed.value)) return { ok: false, error: "draft payload requires object 'draft_plan'" };
  let switchValue;
  if (hasOwn(payload, 'enable_self_improve')) {
    if (typeof payload.enable_self_improve !== 'boolean') {
      return { ok: false, error: "draft payload 'enable_self_improve' must be a boolean" };
    }
    switchValue = payload.enable_self_improve;
  } else if (configSwitch === undefined) {
    return { ok: false, error: "missing required switch 'enable_self_improve' (provide it in the draft payload or plugin config)" };
  } else if (typeof configSwitch !== 'boolean') {
    return { ok: false, error: "plugin config 'enable_self_improve' must be a boolean" };
  } else {
    switchValue = configSwitch;
  }
  try {
    return {
      ok: true,
      payload: {
        requestId: payload.requestId,
        context: cloneJson(contextParsed.value),
        draftPlan: cloneJson(draftParsed.value),
        enableSelfImprove: switchValue,
        submissionId: isNonEmptyString(payload.submissionId) ? payload.submissionId : null
      }
    };
  } catch {
    return { ok: false, error: 'draft payload must be JSON-serializable' };
  }
}

export function validateCheckPayload(raw) {
  const rawParsed = parseJsonish(raw, 'check payload');
  if (!rawParsed.ok) return { ok: false, error: rawParsed.error };
  const payload = rawParsed.value;
  if (!isObject(payload)) return { ok: false, error: 'check payload must be an object' };
  if (!isNonEmptyString(payload.requestId)) return { ok: false, error: "check payload requires non-empty string 'requestId'" };
  if (!hasOwn(payload, 'requiresRefinement')) {
    return { ok: false, error: "check payload requires explicit boolean 'requiresRefinement' (no automatic threshold is defined in the source)" };
  }
  if (typeof payload.requiresRefinement !== 'boolean') {
    return { ok: false, error: "check payload 'requiresRefinement' must be a boolean" };
  }
  return {
    ok: true,
    payload: {
      requestId: payload.requestId,
      requiresRefinement: payload.requiresRefinement,
      submissionId: isNonEmptyString(payload.submissionId) ? payload.submissionId : null
    }
  };
}

export function shouldRegeneratePlan(enableSelfImprove, requiresRefinement) {
  if (typeof enableSelfImprove !== 'boolean' || typeof requiresRefinement !== 'boolean') {
    throw new Error('shouldRegeneratePlan requires boolean enableSelfImprove and requiresRefinement values');
  }
  return enableSelfImprove === true && requiresRefinement === true;
}

export function createPlanState(validDraft) {
  if (!isObject(validDraft) || !isNonEmptyString(validDraft.requestId) || !isObject(validDraft.context) || !isObject(validDraft.draftPlan) || typeof validDraft.enableSelfImprove !== 'boolean') {
    throw new Error('createPlanState requires a validated draft payload');
  }
  return {
    requestId: validDraft.requestId,
    context: cloneJson(validDraft.context),
    enableSelfImprove: validDraft.enableSelfImprove,
    draftPlan: cloneJson(validDraft.draftPlan),
    activePlan: cloneJson(validDraft.draftPlan),
    activeVersion: 1,
    rerunCount: 0,
    status: 'draft',
    refinementEvents: [],
    lastCheck: null,
    lastError: null
  };
}

export function applyRegeneratedPlan(state, improvedPlan) {
  if (!isObject(state)) return { ok: false, error: 'invalid request state' };
  if (!isObject(improvedPlan)) return { ok: false, error: 'regenerated plan must be a JSON object; the existing draft remains active' };
  let improved;
  try {
    improved = cloneJson(improvedPlan);
  } catch {
    return { ok: false, error: 'regenerated plan must be JSON-serializable; the existing draft remains active' };
  }
  const previousVersion = state.activeVersion;
  const nextVersion = previousVersion + 1;
  const event = {
    requestId: state.requestId,
    iteration: state.rerunCount + 1,
    priorDraftVersion: previousVersion,
    replacedByVersion: nextVersion,
    replacesDraft: true
  };
  return {
    ok: true,
    event,
    state: {
      ...state,
      activePlan: improved,
      activeVersion: nextVersion,
      rerunCount: state.rerunCount + 1,
      status: 'regenerated',
      lastError: null,
      refinementEvents: [...state.refinementEvents, event]
    }
  };
}

export function apply(ctx, config = {}) {
  const safeConfig = config || {};
  const configSwitch = hasOwn(safeConfig, 'enable_self_improve') ? safeConfig.enable_self_improve : undefined;
  const statesBySession = new Map();
  const processedBySession = new Map();
  const pendingByRequest = new Map();
  const pendingToolCalls = new Map();
  let generator = null;

  function keyOf(sessionId, requestId) {
    return sessionId + '\u0000' + requestId;
  }

  function stateMap(sessionId) {
    let map = statesBySession.get(sessionId);
    if (!map) {
      map = new Map();
      statesBySession.set(sessionId, map);
    }
    return map;
  }

  function processedSet(sessionId) {
    let set = processedBySession.get(sessionId);
    if (!set) {
      set = new Set();
      processedBySession.set(sessionId, set);
    }
    return set;
  }

  function wasProcessed(sessionId, submissionId) {
    if (!submissionId) return false;
    const set = processedBySession.get(sessionId);
    return !!set && set.has(submissionId);
  }

  function markProcessed(sessionId, submissionId) {
    if (submissionId) processedSet(sessionId).add(submissionId);
  }

  function withSubmissionId(raw) {
    if (isObject(raw)) {
      if (isNonEmptyString(raw.submissionId)) return raw;
      return { ...raw, submissionId: globalThis.crypto.randomUUID() };
    }
    return raw;
  }

  function sessionIdOf(exec) {
    const id = exec && exec.agent && exec.agent.session && exec.agent.session.id;
    return isNonEmptyString(id) ? id : null;
  }

  function processDraft(sessionId, raw) {
    const valid = validateDraftPayload(raw, configSwitch);
    if (!valid.ok) return { accepted: false, sessionId, error: valid.error };
    const subId = valid.payload.submissionId;
    if (wasProcessed(sessionId, subId)) {
      return { accepted: false, sessionId, requestId: valid.payload.requestId, error: 'duplicate submissionId' };
    }
    const map = stateMap(sessionId);
    if (map.has(valid.payload.requestId)) {
      return { accepted: false, sessionId, requestId: valid.payload.requestId, error: 'a draft plan already exists for this request' };
    }
    markProcessed(sessionId, subId);
    const state = createPlanState(valid.payload);
    map.set(state.requestId, state);
    return {
      accepted: true,
      sessionId,
      requestId: state.requestId,
      enable_self_improve: state.enableSelfImprove,
      activeVersion: state.activeVersion,
      activePlan: cloneJson(state.activePlan),
      status: state.status
    };
  }

  async function processCheck(sessionId, raw) {
    const valid = validateCheckPayload(raw);
    if (!valid.ok) return { accepted: false, sessionId, error: valid.error };
    const subId = valid.payload.submissionId;
    if (wasProcessed(sessionId, subId)) {
      return { accepted: false, sessionId, requestId: valid.payload.requestId, error: 'duplicate submissionId' };
    }
    const map = statesBySession.get(sessionId);
    const initial = map ? map.get(valid.payload.requestId) : null;
    if (!initial) {
      return { accepted: false, sessionId, requestId: valid.payload.requestId, error: 'no draft plan for this request' };
    }
    markProcessed(sessionId, subId);
    const requires = valid.payload.requiresRefinement;
    const decision = shouldRegeneratePlan(initial.enableSelfImprove, requires);
    initial.lastCheck = {
      enable_self_improve: initial.enableSelfImprove,
      requiresRefinement: requires,
      decision
    };
    if (!decision) {
      return {
        accepted: true,
        sessionId,
        requestId: initial.requestId,
        regenerated: false,
        activeVersion: initial.activeVersion,
        activePlan: cloneJson(initial.activePlan),
        reason: requires ? 'enable_self_improve is off' : 'internal check does not require refinement'
      };
    }
    if (typeof generator !== 'function') {
      initial.lastError = 'missing generator callback: register it with withinEpisodeSelfImprovement.setGenerator(fn)';
      return {
        accepted: true,
        sessionId,
        requestId: initial.requestId,
        regenerated: false,
        error: 'missing_generator_callback',
        reason: initial.lastError,
        activeVersion: initial.activeVersion,
        activePlan: cloneJson(initial.activePlan)
      };
    }
    initial.status = 'pending';
    const key = keyOf(sessionId, initial.requestId);
    const previousJob = pendingByRequest.get(key);
    const run = async () => {
      const liveMap = statesBySession.get(sessionId);
      const current = liveMap ? liveMap.get(valid.payload.requestId) : null;
      if (!current) {
        return { accepted: false, sessionId, requestId: valid.payload.requestId, error: 'request state disappeared before regeneration' };
      }
      if (!shouldRegeneratePlan(current.enableSelfImprove, requires)) {
        current.status = current.activeVersion > 1 ? 'regenerated' : 'draft';
        return { accepted: true, sessionId, requestId: current.requestId, regenerated: false, activeVersion: current.activeVersion, activePlan: cloneJson(current.activePlan) };
      }
      const input = {
        context: cloneJson(current.context),
        priorDraft: cloneJson(current.activePlan),
        requestId: current.requestId,
        iteration: current.rerunCount + 1
      };
      let improved;
      try {
        improved = await generator(input);
      } catch (err) {
        current.lastError = 'generator callback failed: ' + (err && err.message ? err.message : String(err));
        current.status = current.activeVersion > 1 ? 'regenerated' : 'draft';
        return { accepted: true, sessionId, requestId: current.requestId, regenerated: false, error: 'generator_callback_failed', reason: current.lastError, activeVersion: current.activeVersion, activePlan: cloneJson(current.activePlan) };
      }
      const applied = applyRegeneratedPlan(current, improved);
      if (!applied.ok) {
        current.lastError = applied.error;
        current.status = current.activeVersion > 1 ? 'regenerated' : 'draft';
        return { accepted: true, sessionId, requestId: current.requestId, regenerated: false, error: 'invalid_generated_plan', reason: applied.error, activeVersion: current.activeVersion, activePlan: cloneJson(current.activePlan) };
      }
      liveMap.set(current.requestId, applied.state);
      return {
        accepted: true,
        sessionId,
        requestId: applied.state.requestId,
        regenerated: true,
        activeVersion: applied.state.activeVersion,
        activePlan: cloneJson(applied.state.activePlan),
        refinement: cloneJson(applied.event)
      };
    };
    const base = previousJob ? previousJob.catch(() => undefined) : Promise.resolve();
    const job = base.then(run);
    pendingByRequest.set(key, job);
    try {
      return await job;
    } finally {
      if (pendingByRequest.get(key) === job) pendingByRequest.delete(key);
    }
  }

  const service = {
    setGenerator(fn) {
      if (fn !== null && typeof fn !== 'function') throw new Error('generator must be a function or null');
      const previous = generator;
      generator = fn;
      return previous;
    },
    clearGenerator() {
      generator = null;
    },
    hasGenerator() {
      return typeof generator === 'function';
    },
    submitDraft(sessionId, raw) {
      if (!isNonEmptyString(sessionId)) throw new Error('sessionId must be a non-empty string');
      return processDraft(sessionId, withSubmissionId(raw));
    },
    submitCheck(sessionId, raw) {
      if (!isNonEmptyString(sessionId)) throw new Error('sessionId must be a non-empty string');
      return processCheck(sessionId, withSubmissionId(raw));
    },
    getRequestState(sessionId, requestId) {
      if (!isNonEmptyString(sessionId) || !isNonEmptyString(requestId)) return null;
      const map = statesBySession.get(sessionId);
      const state = map ? map.get(requestId) : null;
      if (!state) return null;
      return cloneJson({
        requestId: state.requestId,
        enable_self_improve: state.enableSelfImprove,
        context: state.context,
        draftPlan: state.draftPlan,
        activePlan: state.activePlan,
        activeVersion: state.activeVersion,
        rerunCount: state.rerunCount,
        status: state.status,
        refinementEvents: state.refinementEvents,
        lastCheck: state.lastCheck,
        lastError: state.lastError
      });
    },
    async getActivePlan(sessionId, requestId) {
      if (!isNonEmptyString(sessionId) || !isNonEmptyString(requestId)) return null;
      const job = pendingByRequest.get(keyOf(sessionId, requestId));
      if (job) {
        try {
          await job;
        } catch {
          // keep reading the current state below
        }
      }
      const map = statesBySession.get(sessionId);
      const state = map ? map.get(requestId) : null;
      if (!state) return null;
      return {
        requestId: state.requestId,
        enable_self_improve: state.enableSelfImprove,
        activeVersion: state.activeVersion,
        activePlan: cloneJson(state.activePlan),
        draftPlan: cloneJson(state.draftPlan),
        rerunCount: state.rerunCount,
        status: state.status,
        refinementEvents: cloneJson(state.refinementEvents),
        lastCheck: state.lastCheck ? cloneJson(state.lastCheck) : null,
        lastError: state.lastError
      };
    },
    clearRequest(sessionId, requestId) {
      const map = statesBySession.get(sessionId);
      if (map) map.delete(requestId);
      pendingByRequest.delete(keyOf(sessionId, requestId));
    },
    clearSession(sessionId) {
      statesBySession.delete(sessionId);
      processedBySession.delete(sessionId);
      const prefix = sessionId + '\u0000';
      for (const key of [...pendingByRequest.keys()]) {
        if (key.startsWith(prefix)) pendingByRequest.delete(key);
      }
      for (const key of [...pendingToolCalls.keys()]) {
        if (key.startsWith(prefix)) pendingToolCalls.delete(key);
      }
    }
  };
  ctx.provide(SERVIC, service);

  ctx.effect(() => () => {
    statesBySession.clear();
    processedBySession.clear();
    pendingByRequest.clear();
    pendingToolCalls.clear();
    generator = null;
  });

  ctx.tools.register({
    name: TOOL_DRAFT,
    description: 'Submit a synthetic context and initial draft plan for one within-episode request. The explicit enable_self_improve boolean (or plugin config) is recorded; no clinical data or judgment is involved.',
    parameters: {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: 'Identifier of the synthetic in-flight request.' },
        context: { type: ['object', 'string'], description: 'Synthetic patient context JSON object or serialized JSON string.' },
        draft_plan: { type: ['object', 'string'], description: 'Initial synthetic draft plan JSON object or serialized JSON string.' },
        enable_self_improve: { type: 'boolean', description: 'Explicit within-episode refinement switch; the source gives no default.' },
        submissionId: { type: 'string', description: 'Optional deduplication id.' }
      },
      required: ['requestId', 'context', 'draft_plan']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = sessionIdOf(exec);
      const raw = withSubmissionId(args);
      const valid = validateDraftPayload(raw, configSwitch);
      if (!valid.ok) {
        if (String(valid.error).includes('enable_self_improve')) {
          return { accepted: false, error: valid.error, required: 'enable_self_improve' };
        }
        throw new Error(valid.error);
      }
      if (!sessionId) return processDraft('local', raw);
      const existingMap = statesBySession.get(sessionId);
      if (existingMap && existingMap.has(valid.payload.requestId)) {
        return { accepted: false, sessionId, requestId: valid.payload.requestId, error: 'a draft plan already exists for this request' };
      }
      const subId = valid.payload.submissionId;
      if (wasProcessed(sessionId, subId)) {
        return { accepted: false, sessionId, requestId: valid.payload.requestId, error: 'duplicate submissionId' };
      }
      return {
        accepted: true,
        processing: 'session/event',
        __withinEpisodeSelfImprovement: {
          kind: 'draft',
          submissionId: subId,
          payload: {
            requestId: valid.payload.requestId,
            context: valid.payload.context,
            draft_plan: valid.payload.draftPlan,
            enable_self_improve: valid.payload.enableSelfImprove,
            submissionId: subId
          }
        }
      };
    }
  });

  ctx.tools.register({
    name: TOOL_CHECK,
    description: 'Submit the explicit internal-check decision for a pending within-episode request. When enable_self_improve is on and requiresRefinement is true, the plugin calls the host-supplied regeneration callback with the same synthetic context and prior draft, replaces the active plan, and records the refinement event.',
    parameters: {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: 'Identifier of the same synthetic request.' },
        requiresRefinement: { type: 'boolean', description: 'Explicit synthetic internal-check decision; no automatic threshold is defined in the source.' },
        submissionId: { type: 'string', description: 'Optional deduplication id.' }
      },
      required: ['requestId', 'requiresRefinement']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = sessionIdOf(exec);
      const raw = withSubmissionId(args);
      const valid = validateCheckPayload(raw);
      if (!valid.ok) throw new Error(valid.error);
      if (!sessionId) return processCheck('local', raw);
      const existingMap = statesBySession.get(sessionId);
      const existing = existingMap ? existingMap.get(valid.payload.requestId) : null;
      if (!existing) {
        return { accepted: false, sessionId, requestId: valid.payload.requestId, error: 'no draft plan for this request' };
      }
      const subId = valid.payload.submissionId;
      if (wasProcessed(sessionId, subId)) {
        return { accepted: false, sessionId, requestId: valid.payload.requestId, error: 'duplicate submissionId' };
      }
      return {
        accepted: true,
        processing: 'session/event',
        __withinEpisodeSelfImprovement: {
          kind: 'check',
          submissionId: subId,
          payload: {
            requestId: valid.payload.requestId,
            requiresRefinement: valid.payload.requiresRefinement,
            submissionId: subId
          }
        }
      };
    }
  });

  ctx.tools.register({
    name: TOOL_PLAN,
    description: 'Read the active plan for a within-episode request. The returned active plan and version differ from the initial draft only when the host-supplied refinement control regenerated and replaced it.',
    parameters: {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: 'Identifier of the synthetic request.' }
      },
      required: ['requestId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isObject(args) || !isNonEmptyString(args.requestId)) throw new Error("plan tool requires non-empty string 'requestId'");
      const sessionId = sessionIdOf(exec) || 'local';
      const requestId = args.requestId;
      const job = pendingByRequest.get(keyOf(sessionId, requestId));
      if (job) {
        try {
          await job;
        } catch {
          // keep reading the current state below
        }
      }
      const map = statesBySession.get(sessionId);
      const state = map ? map.get(requestId) : null;
      if (!state) {
        return { found: false, sessionId, requestId, reason: 'no draft plan for this request' };
      }
      return {
        found: true,
        sessionId,
        requestId: state.requestId,
        enable_self_improve: state.enableSelfImprove,
        activeVersion: state.activeVersion,
        activePlan: cloneJson(state.activePlan),
        draftPlan: cloneJson(state.draftPlan),
        rerunCount: state.rerunCount,
        status: state.status,
        refinementEvents: cloneJson(state.refinementEvents),
        lastCheck: state.lastCheck ? cloneJson(state.lastCheck) : null,
        lastError: state.lastError
      };
    }
  });

  ctx.on('session/event', async (session, event) => {
    try {
      const sessionId = session && isNonEmptyString(session.id) ? session.id : null;
      if (!sessionId) return;
      const type = event && event.type;
      const data = event && event.data ? event.data : {};
      if (type === 'tool/call') {
        const callId = data.callId;
        const toolName = hasOwn(data, 'name') ? data.name : data.toolName;
        if (isNonEmptyString(callId) && (toolName === TOOL_DRAFT || toolName === TOOL_CHECK)) {
          pendingToolCalls.set(keyOf(sessionId, callId), toolName);
        }
        return;
      }
      if (type !== 'tool/result') return;
      if (!isObject(data.message)) return;
      const message = data.message;
      const callId = hasOwn(message, 'toolCallId') ? message.toolCallId : message.callId;
      const callKey = isNonEmptyString(callId) ? keyOf(sessionId, callId) : null;
      const observedToolName = callKey ? pendingToolCalls.get(callKey) : undefined;
      if (callKey) pendingToolCalls.delete(callKey);
      if (message.isError === true) return;
      const text = extractText(message.content);
      if (!text) return;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (!isObject(parsed)) return;
      const marker = parsed.__withinEpisodeSelfImprovement;
      if (!isObject(marker)) return;
      if (observedToolName === TOOL_DRAFT && marker.kind !== 'draft') return;
      if (observedToolName === TOOL_CHECK && marker.kind !== 'check') return;
      if (marker.kind === 'draft') {
        processDraft(sessionId, marker.payload);
      } else if (marker.kind === 'check') {
        await processCheck(sessionId, marker.payload);
      }
    } catch {
      // Session event listeners must not crash host dispatch.
    }
  });

  return;
}
