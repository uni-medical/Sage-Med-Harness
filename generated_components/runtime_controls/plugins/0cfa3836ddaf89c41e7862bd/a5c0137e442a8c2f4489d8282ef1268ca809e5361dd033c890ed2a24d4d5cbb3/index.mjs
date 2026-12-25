// LOCKED: false
const DEFAULT_SESSION_KEY = '__eyeGuard_default__';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value, key) {
  return isObject(value) && Object.keys(value).includes(key);
}

function addUnique(list, item) {
  if (!list.includes(item)) list.push(item);
}

function equalJson(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!equalJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (isObject(a) && isObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!hasOwn(b, key) || !equalJson(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function errorText(err) {
  if (err && typeof err.message === 'string') return err.message;
  if (typeof err === 'string') return err;
  return 'tool-execution-error';
}

function readBoolean(value, name) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw Error(name + ' must be a boolean');
  return value;
}

function readSuggested(value) {
  if (value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 0;
  throw Error('suggestedConclusion must be a boolean or a string');
}

function normalizeArguments(raw) {
  if (typeof raw === 'string') {
    let parsedValue;
    try {
      parsedValue = JSON.parse(raw);
    } catch (err) {
      return { ok: false, reason: 'invalid-arguments-json' };
    }
    if (!isObject(parsedValue)) return { ok: false, reason: 'arguments-must-be-object' };
    return { ok: true, value: parsedValue };
  }
  if (isObject(raw)) return { ok: true, value: raw };
  return { ok: false, reason: 'missing-or-invalid-arguments' };
}

function collectGroup(list, group, registered, rejected) {
  const calls = [];
  if (list === undefined) return calls;
  if (!Array.isArray(list)) throw Error('availableTools.' + group + ' must be an array');
  for (const desc of list) {
    if (!isObject(desc)) {
      rejected.push({ group, name: null, reason: 'invalid-descriptor' });
      continue;
    }
    const name = desc.name;
    if (typeof name !== 'string' || name.length === 0) {
      rejected.push({ group, name: null, reason: 'missing-tool-name' });
      continue;
    }
    if (!registered.has(name)) {
      rejected.push({ group, name, reason: 'not-registered' });
      continue;
    }
    const normalized = normalizeArguments(desc.arguments);
    if (!normalized.ok) {
      rejected.push({ group, name, reason: normalized.reason });
      continue;
    }
    calls.push({ name, arguments: normalized.value });
  }
  return calls;
}

export function planGuard(state, config, registeredToolNames) {
  if (!isObject(state)) throw Error('state must be an object');
  if (config !== undefined && config !== null && !isObject(config)) throw Error('config must be an object');
  const cfg = isObject(config) ? config : {};
  if (isObject(state)) {
    const rawSwitch = state['guardedEnabled'] !== undefined ? state['guardedEnabled'] : state['guardEnabled'];
    if (rawSwitch !== undefined && typeof rawSwitch !== 'boolean') throw Error('state.' + 'guardedEnabled must be a boolean; state.' + 'guardEnabled must be a boolean');
    state = { ...state, 'guardedEnabled': rawSwitch, 'guardEnabled': rawSwitch };
  }
  if (cfg.guardEnabled !== undefined && typeof cfg.guardEnabled !== 'boolean') throw Error('config.guardEnabled must be a boolean');
  if (state.guardEnabled !== undefined && typeof state.guardEnabled !== 'boolean') throw Error('state.guardEnabled must be a boolean');
  const configEnabled = cfg.guardEnabled === undefined ? true : cfg.guardEnabled;
  const isEnabled = state.guardEnabled === undefined ? configEnabled : state.guardEnabled;
  const flags = {
    uncertain: readBoolean(state.uncertain, 'uncertain'),
    conflict: readBoolean(state.conflict !== undefined ? state.conflict : state.conflick, 'conflict'),
    misleadingFeature: readBoolean(state.misleadingFeature, 'misleadingFeature'),
    suggestedConclusion: readSuggested(state.suggestedConclusion)
  };
  const uncertainOrConflict = flags.uncertain || flags.conflict;
  const adverarialPath = flags.misleadingFeature || flags.suggestedConclusion;
  if (state.availableTools !== undefined && !isObject(state.availableTools)) throw Error('state.availableTools must be an object');
  if (!Array.isArray(registeredToolNames)) throw Error('registeredToolNames must be an array');
  const available = isObject(state.availableTools) ? state.availableTools : {};
  const registered = new Set();
  for (const name of registeredToolNames) {
    if (typeof name === 'string' && name.length > 0) registered.add(name);
  }
  const rejected = [];
  const groups = { uncertainConflict: [], artifactSegmentation: [], crossVerification: [] };
  if (isEnabled) {
    if (uncertainOrConflict) {
      groups.uncertainConflict = collectGroup(available.analysis, 'uncertainConflict', registered, rejected).concat(collectGroup(available.retrieval, 'uncertainConflict', registered, rejected));
    }
    if (adverarialPath) {
      groups.artifactSegmentation = collectGroup(available.artifactSegmentation, 'artifactSegmentation', registered, rejected);
      groups.crossVerification = collectGroup(available.crossVerification, 'crossVerification', registered, rejected);
    }
  }
  const missing = [];
  if (isEnabled) {
    if (uncertainOrConflict && groups.uncertainConflict.length === 0) addUnique(missing, 'analysisOrRetrieval');
    if (adverarialPath) {
      if (groups.artifactSegmentation.length === 0) addUnique(missing, 'artifactSegmentation');
      const crossNames = new Set(groups.crossVerification.map((item) => item.name));
      if (crossNames.size < 2) addUnique(missing, 'multiToolCrossVerification');
    }
  }
  const guardActive = isEnabled && (uncertainOrConflict || adverarialPath);
  return {
    guardEnabled: isEnabled,
    guardActive,
    flags: {
      uncertain: flags.uncertain,
      conflict: flags.conflict,
      misleadingFeature: flags.misleadingFeature,
      suggestedConclusion: flags.suggestedConclusion,
      uncertainOrConflict,
      adversarial: adverarialPath
    },
    groups,
    'guardEnabled': isEnabled,
    'guardedEnabled': isEnabled,
    'guardActive': isEnabled && (uncertainOrConflict || flags.misleadingFeature || flags.suggestedConclusion),
    'guardedActive': isEnabled && (uncertainOrConflict || flags.misleadingFeature || flags.suggestedConclusion),
    rejected,
    missing
  };
}

function summarizeRecords(group, list) {
  const out = [];
  for (const record of list) {
    if (!isObject(record)) {
      out.push({ group, tool: null, callId: null, ok: false, error: 'invalid-record' });
      continue;
    }
    const item = {
      group,
      tool: typeof record.name === 'string' ? record.name : null,
      callId: typeof record.callId === 'string' ? record.callId : null,
      ok: record.ok === true
    };
    if (record.arguments !== undefined) item.arguments = record.arguments;
    if (record.ok === true) item.value = record.value;
    else item.error = record.error === undefined ? 'tool-error' : record.error;
    out.push(item);
  }
  return out;
}

export function composeGuardOutcome(state, plan, executed) {
  if (!isObject(state)) throw Error('state must be an object');
  if (!isObject(plan) || !isObject(plan.groups) || !isObject(plan.flags)) throw Error('plan must be a guard plan');
  const exec = isObject(executed) ? executed : {};
  const enabled = plan.guardEnabled === true;
  const flags = plan.flags;
  const uncertainOrConflict = flags.uncertainOrConflict === true;
  const adverarialPath = flags.adversarial === true;
  const active = uncertainOrConflict || adverarialPath;
  const groupNames = ['uncertainConflict', 'artifactSegmentation', 'crossVerification'];
  const recordsByGroup = {};
  const summaries = {};
  for (const group of groupNames) {
    const list = enabled && active && exec[group] !== undefined ? exec[group] : [];
    if (!Array.isArray(list)) throw Error('executed.' + group + ' must be an array');
    recordsByGroup[group] = list;
    summaries[group] = summarizeRecords(group, list);
  }
  const originalDraft = state.draft;
  const reasons = [];
  if (enabled && active) {
    for (const item of (plan.missing || [])) addUnique(reasons, 'missing:' + item);
  }
  for (const group of groupNames) {
    const expected = isObject(plan.groups) && Array.isArray(plan.groups[group]) ? plan.groups[group].length : 0;
    if (enabled && expected > 0 && recordsByGroup[group].length !== expected) addUnique(reasons, 'incomplete-execution:' + group);
    for (const record of recordsByGroup[group]) {
      if (!isObject(record) || record.ok !== true) {
        const toolName = isObject(record) && typeof record.name === 'string' ? record.name : 'unknown';
        addUnique(reasons, 'tool-error:' + group + ':' + toolName);
      }
    }
  }
  const replacementValues = [];
  for (const group of groupNames) {
    for (const record of recordsByGroup[group]) {
      if (!isObject(record) || record.ok !== true) continue;
      const value = record.value;
      if (isObject(value) && hasOwn(value, 'replacement') && value.replacement !== undefined) {
        let duplicate = false;
        for (const prev of replacementValues) {
          if (equalJson(prev, value.replacement)) {
            duplicate = true;
            break;
          }
        }
        if (!duplicate) replacementValues.push(value.replacement);
      }
    }
  }
  if (replacementValues.length > 1) addUnique(reasons, 'revisionConflict');
  const revizedDraft = replacementValues.length === 1 ? replacementValues[0] : originalDraft;
  const changeChanged = !equalJson(originalDraft, revizedDraft);
  const revised = replacementValues.length === 1 && changeChanged;
  let uncVerified = false;
  let uncExplicitFailed = false;
  if (enabled && uncertainOrConflict) {
    const uncRecords = recordsByGroup.uncertainConflict;
    uncVerified = uncRecords.some((record) => isObject(record) && record.ok === true);
    uncExplicitFailed = uncRecords.some((record) => isObject(record) && record.ok === true && isObject(record.value) && record.value.passed === false);
    if (!uncVerified) addUnique(reasons, 'no-uncertain-conflict-verification');
    if (uncExplicitFailed) addUnique(reasons, 'verification-failed');
  }
  let artifactDone = false;
  let crossPassed = false;
  let accepted = false;
  let distinctCrossToolCount = 0;
  if (enabled && adverarialPath) {
    const artifactRecords = recordsByGroup.artifactSegmentation;
    artifactDone = artifactRecords.length > 0 && artifactRecords.every((record) => isObject(record) && record.ok === true);
    if (!artifactDone) addUnique(reasons, 'artifact-segmentation-incomplete');
    const crossRecords = recordsByGroup.crossVerification;
    const okToolNames = new Set();
    for (const record of crossRecords) {
      if (isObject(record) && record.ok === true && typeof record.name === 'string' && record.name.length > 0) okToolNames.add(record.name);
    }
    distinctCrossToolCount = okToolNames.size;
    const allCrossOk = crossRecords.length > 0 && crossRecords.every((record) => isObject(record) && record.ok === true);
    const allCrossPassed = allCrossOk && crossRecords.every((record) => isObject(record) && isObject(record.value) && record.value.passed === true);
    crossPassed = distinctCrossToolCount >= 2 && allCrossPassed;
    accepted = artifactDone && crossPassed;
    if (!crossPassed) addUnique(reasons, 'cross-verification-not-passed');
  }
  const revisionCoversFailure = revised === true;
  const notResolvedReasons = [];
  for (const reason of reasons) {
    if (revisionCoversFailure && (reason === 'verification-failed' || reason === 'cross-verification-not-passed')) continue;
    addUnique(notResolvedReasons, reason);
  }
  const notResolved = enabled && active && notResolvedReasons.length > 0;
  const unverified = active && (!enabled || notResolved || (adverarialPath && !accepted && !revised));
  let status = 'guarded';
  if (!enabled) status = 'disabled';
  else if (!active) status = 'no-guard-needed';
  else if (notResolved) status = 'guarded-unresolved';
  const acceptedFeatureOrSuggestion = adverarialPath ? (enabled && accepted) : null;
  const rejected = Array.isArray(plan.rejected) ? plan.rejected : [];
  const uncertainConflictRecord = uncertainOrConflict ? {
    requested: true,
    calls: summaries.uncertainConflict,
    verified: uncVerified,
    explicitFailed: uncExplicitFailed,
    rejected: rejected.filter((item) => isObject(item) && item.group === 'uncertainConflict')
  } : null;
  const artifactSegmentationRecord = adverarialPath ? {
    requested: true,
    calls: summaries.artifactSegmentation,
    completed: artifactDone,
    skippedBySwitch: !enabled,
    rejected: rejected.filter((item) => isObject(item) && item.group === 'artifactSegmentation')
  } : null;
  const crossVerificationRecord = adverarialPath ? {
    requested: true,
    calls: summaries.crossVerification,
    toolCount: distinctCrossToolCount,
    passed: crossPassed,
    accepted: accepted,
    skippedBySwitch: !enabled,
    rejected: rejected.filter((item) => isObject(item) && item.group === 'crossVerification')
  } : null;
  const verificationRecords = [];
  for (const group of groupNames) {
    for (const item of summaries[group]) verificationRecords.push(item);
  }
  return {
    kind: 'eyeGuardResult',
    'guardEnabled': plan['guardEnabled'] === true || plan['guardedEnabled'] === true,
    'guardedEnabled': plan['guardEnabled'] === true || plan['guardedEnabled'] === true,
    'guardActive': plan['guardActive'] === true || plan['guardedActive'] === true,
    'guardedActive': plan['guardActive'] === true || plan['guardedActive'] === true,
    draftId: typeof state.draftId === 'string' ? state.draftId : null,
    guardEnabled: enabled,
    guardActive: plan.guardActive === true,
    flags: {
      uncertain: flags.uncertain === true,
      conflict: flags.conflict === true,
      misleadingFeature: flags.misleadingFeature === true,
      suggestedConclusion: flags.suggestedConclusion === true,
      uncertainOrConflict,
      adversarial: adverarialPath
    },
    status,
    toolCallCount: verificationRecords.length,
    verificationRecords,
    uncertainConflictRecord,
    artifactSegmentationRecord,
    crossVerificationRecord,
    originalDraft,
    revizedOutput: revizedDraft,
    revised,
    change: { changed: changeChanged, beforeDraft: originalDraft, afterDraft: revizedDraft },
    acceptedFeatureOrSuggestion,
    notResolved,
    notResolvedReasons: notResolved ? notResolvedReasons : [],
    reasons,
    unverified,
    rejected
  };
}

export function gateDecision(record) {
  if (record === null || record === undefined) {
    return { allowed: true, reason: 'no-guard-record', unverified: false, notResolved: false, revised: false, acceptedFeatureOrSuggestion: null, change: null, evaluation: null };
  }
  if (!isObject(record)) throw Error('record must be an object');
  const base = {
    unverified: record.unverified === true,
    notResolved: record.notResolved === true,
    revised: record.revised === true,
    acceptedFeatureOrSuggestion: record.acceptedFeatureOrSuggestion === undefined ? null : record.acceptedFeatureOrSuggestion,
    change: record.change,
    evaluation: record
  };
  if (record.guardEnabled !== true) return { allowed: true, reason: 'guard-disabled', ...base };
  if (record.guardActive !== true) return { allowed: true, reason: 'pass-through', ...base };
  if (record.notResolved === true) return { allowed: false, reason: 'verification-unresolved', ...base };
  if (record.revised === true) return { allowed: true, reason: 'revised-after-verification', ...base };
  return { allowed: true, reason: 'verification-complete', ...base };
}

function sessionKeyOf(session) {
  if (isObject(session)) {
    if (typeof session.id === 'string' && session.id.length > 0) return session.id;
    if (typeof session.sessionId === 'string' && session.sessionId.length > 0) return session.sessionId;
  }
  return DEFAULT_SESSION_KEY;
}

function ensureSession(sessions, key) {
  let state = sessions.get(key);
  if (!state) {
    state = { pendingCalls: new Map(), lastOutcome: null, lastError: null };
    sessions.set(key, state);
  }
  return state;
}

async function readRegisteredToolNames(ctx, agent) {
  let defs;
  try {
    defs = await ctx.tools.definitions(agent);
  } catch (err) {
    return [];
  }
  const names = [];
  if (Array.isArray(defs)) {
    for (const def of defs) {
      const candidate = typeof def === 'string' ? def : (isObject(def) ? (def.name ?? def.toolName ?? (isObject(def.tool) ? def.tool.name : null)) : null);
      if (typeof candidate === 'string' && candidate.length > 0) names.push(candidate);
    }
  }
  return names;
}

async function runToolGroup(ctx, callSpecs, agent) {
  if (!Array.isArray(callSpecs) || callSpecs.length === 0) return [];
  const entries = callSpecs.map((spec) => ({ callId: globalThis.crypto.randomUUID(), spec }));
  const batchCalls = entries.map((entry) => ({
    type: 'tool-call',
    id: entry.callId,
    name: entry.spec.name,
    arguments: JSON.stringify(entry.spec.arguments)
  }));
  let batch = null;
  let batchError = null;
  try {
    const request = { calls: batchCalls, signal: new AbortController().signal };
    if (agent !== undefined && agent !== null) request.agent = agent;
    batch = await ctx.tools.execute(request);
  } catch (err) {
    batchError = err;
  }
  const results = isObject(batch) && Array.isArray(batch.results) ? batch.results : [];
  const records = [];
  for (const entry of entries) {
    const base = { callId: entry.callId, name: entry.spec.name, arguments: entry.spec.arguments };
    if (batchError) {
      records.push({ ...base, ok: false, error: errorText(batchError) });
      continue;
    }
    const hit = results.find((item) => isObject(item) && item.callId === entry.callId);
    const item = hit && isObject(hit.result) ? hit.result : null;
    if (!item) {
      records.push({ ...base, ok: false, error: 'missing-tool-result' });
      continue;
    }
    if (item.isError === true) {
      records.push({ ...base, ok: false, error: item.error?.message ?? item.error ?? 'tool-error' });
      continue;
    }
    records.push({ ...base, ok: true, value: item.value });
  }
  return records;
}

async function executeGuard(ctx, state, config, registeredNames, agent) {
  const plan = planGuard(state, config, registeredNames);
  const executed = { uncertainConflict: [], artifactSegmentation: [], crossVerification: [] };
  if (plan.guardEnabled) {
    executed.uncertainConflict = await runToolGroup(ctx, plan.groups.uncertainConflict, agent);
    executed.artifactSegmentation = await runToolGroup(ctx, plan.groups.artifactSegmentation, agent);
    executed.crossVerification = await runToolGroup(ctx, plan.groups.crossVerification, agent);
  }
  return composeGuardOutcome(state, plan, executed);
}

function decodeJsonText(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    return undefined;
  }
}

function envelopeFromContent(content) {
  let value = decodeJsonText(content);
  if (value === undefined) return null;
  if (Array.isArray(value)) {
    for (const block of value) {
      if (isObject(block) && typeof block.text === 'string') {
        const inner = decodeJsonText(block.text);
        if (isObject(inner)) return inner;
      }
    }
    return null;
  }
  return isObject(value) ? value : null;
}

function extractStateFromContent(content, toolName, draftToolNames) {
  const outer = envelopeFromContent(content);
  if (!outer) return null;
  if (outer.eyeGuardState === true && isObject(outer.state)) return outer.state;
  if (typeof toolName === 'string' && draftToolNames.includes(toolName)) {
    if (hasOwn(outer, 'draft') || hasOwn(outer, 'uncertain') || hasOwn(outer, 'conflict') || hasOwn(outer, 'misleadingFeature') || hasOwn(outer, 'suggestedConclusion')) return outer;
  }
  return null;
}

async function handleSessionEvent(runtime, session, event, draftToolNames) {
  if (!isObject(event)) return;
  const type = event.type ?? event.kind ?? event.name;
  if (typeof type !== 'string') return;
  const key = sessionKeyOf(session);
  if (type === 'session/end' || type === 'session/close' || type === 'session/closed' || type === 'session/delete') {
    runtime.sessions.delete(key);
    return;
  }
  const data = isObject(event.data) ? event.data : {};
  if (type === 'tool/call') {
    const callId = data.callId;
    if (typeof callId !== 'string' || callId.length === 0) return;
    const sessionState = ensureSession(runtime.sessions, key);
    let parsedArgs = data.arguments;
    if (typeof parsedArgs === 'string') parsedArgs = decodeJsonText(parsedArgs);
    const toolName = data.name ?? data.toolName ?? data.tool;
    sessionState.pendingCalls.set(callId, {
      name: typeof toolName === 'string' ? toolName : null,
      arguments: parsedArgs
    });
    return;
  }
  if (type !== 'tool/result') return;
  const message = isObject(data.message) ? data.message : null;
  if (!message) return;
  const callId = typeof message.toolCallId === 'string' ? message.toolCallId : null;
  const sessionState = ensureSession(runtime.sessions, key);
  let call = null;
  if (callId) {
    call = sessionState.pendingCalls.get(callId) ?? null;
    sessionState.pendingCalls.delete(callId);
  }
  if (message.isError === true) return;
  const triggerState = extractStateFromContent(message.content, call ? call.name : null, draftToolNames);
  if (!triggerState) return;
  const registeredNames = await readRegisteredToolNames(runtime.ctx, null);
  const outcome = await executeGuard(runtime.ctx, triggerState, runtime.config, registeredNames, null);
  sessionState.lastOutcome = outcome;
}

export const name = 'evidence-guard-verification-control';
export const inject = ['tools'];

export function apply(ctx, config = {}) {
  const rawConfig = config === undefined || config === null ? {} : config;
  if (!isObject(rawConfig)) throw Error('config must be an object');
  if (rawConfig.guardEnabled !== undefined && typeof rawConfig.guardEnabled !== 'boolean') throw Error('config.guardEnabled must be a boolean');
  if (rawConfig.draftToolNames !== undefined && !Array.isArray(rawConfig.draftToolNames)) throw Error('config.draftToolNames must be an array');
  const draftToolNames = rawConfig.draftToolNames === undefined ? [] : rawConfig.draftToolNames;
  for (const toolName of draftToolNames) {
    if (typeof toolName !== 'string' || toolName.length === 0) throw Error('config.draftToolNames entries must be non-empty strings');
  }
  const guardEnabled = rawConfig.guardEnabled === undefined ? true : rawConfig.guardEnabled;
  const runtimeConfig = { guardEnabled };
  const sessions = new Map();
  const runtime = { ctx, config: runtimeConfig, sessions };
  const renderValue = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];
  ctx.provide('eyeGuardControl', {
    read: (sessionId) => {
      const key = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : DEFAULT_SESSION_KEY;
      const state = sessions.get(key);
      return state ? state.lastOutcome : null;
    },
    gate: (sessionId) => {
      const key = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : DEFAULT_SESSION_KEY;
      const state = sessions.get(key);
      return gateDecision(state ? state.lastOutcome : null);
    },
    clear: (sessionId) => {
      if (typeof sessionId === 'string' && sessionId.length > 0) sessions.delete(sessionId);
      else sessions.delete(DEFAULT_SESSION_KEY);
    }
  });
  ctx.tools.register({
    name: 'eyeGuardApply',
    description: 'Evaluate an abstract intermediate guard state, run registered verification tools only when the guard is enabled and triggered, and return the verification record plus the original or revized draft with its before and after change.',
    parameters: {
      type: 'object',
      properties: {
        state: {
          type: 'object',
          properties: {
            draftId: { type: 'string' },
            draft: { description: 'Synthetic draft JSON value.' },
            uncertain: { type: 'boolean' },
            conflick: { type: 'boolean' },
            misleadingFeature: { type: 'boolean' },
            suggestedConclusion: { description: 'Boolean or non-empty string.' },
            guardEnabled: { type: 'boolean' },
            availableTools: { type: 'object' }
          }
        }
      },
      required: ['state']
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => {
      if (!isObject(args) || !isObject(args.state)) throw Error('state must be an object');
      const key = sessionKeyOf(exec?.agent?.session);
      const registeredNames = await readRegisteredToolNames(ctx, exec?.agent);
      const outcome = await executeGuard(ctx, args.state, runtimeConfig, registeredNames, exec?.agent);
      ensureSession(sessions, key).lastOutcome = outcome;
      return outcome;
    }
  });
  ctx.tools.register({
    name: 'eyeGuardGate',
    description: 'Read the latest guard outcome for the current session and return the allow or block decision together with the revized draft record.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: renderValue },
    execute: async (_args, exec) => {
      const key = sessionKeyOf(exec?.agent?.session);
      const state = sessions.get(key);
      return gateDecision(state ? state.lastOutcome : null);
    }
  });
  ctx.on('session/event', (session, event) => {
    handleSessionEvent(runtime, session, event, draftToolNames).catch((err) => {
      const key = sessionKeyOf(session);
      ensureSession(sessions, key).lastError = errorText(err);
    });
  });
  ctx.effect(() => () => {
    sessions.clear();
  });
}
