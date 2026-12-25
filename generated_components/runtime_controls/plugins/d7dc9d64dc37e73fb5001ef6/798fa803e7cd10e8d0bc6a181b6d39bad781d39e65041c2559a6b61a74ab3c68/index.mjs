// LOCKED: false
export const name = 'care-ctx-memory';
export const toolName = 'care-ctx-memory-tool';
export const inject = ['systemPrompt', 'tools'];
export const SECTION_NAME = name + '-context';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseMaybeJson(value, label) {
  let output = value;
  if (typeof output === 'string') {
    try {
      output = JSON.parse(output);
    } catch (err) {
      throw new Error(label + ' must be valid JSON');
    }
  }
  if (!isPlainObject(output)) {
    throw new Error(label + ' must be a JSON object');
  }
  return output;
}

function cloneJsonValue(value, label) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch (err) {
    throw new Error(label + ' must be JSON-serializable');
  }
  if (typeof text !== 'string') {
    throw new Error(label + ' must be JSON-serializable');
  }
  return JSON.parse(text);
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function deepEqualJson(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArray = Array.isArray(a);
  const bArray = Array.isArray(b);
  if (aArray !== bArray) return false;
  if (aArray) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    if (aKeys[i] !== bKeys[i]) return false;
    if (!deepEqualJson(a[aKeys[i]], b[bKeys[i]])) return false;
  }
  return true;
}

function stateOf(rubric, category) {
  for (const state of rubric.states) {
    if (state.id === category) return state;
  }
  return null;
}

function isNormalizedRubric(value) {
  return isPlainObject(value) && Object.isFrozen(value) && Array.isArray(value.states) && value.states.length > 0 && Object.prototype.hasOwnProperty.call(value, 'transitionStructure');
}

function ensureNormalizedRubric(rubric) {
  if (isNormalizedRubric(rubric)) return rubric;
  return normalizeRubric(rubric);
}

export function normalizeRubric(input) {
  const raw = parseMaybeJson(input, 'rubric');
  if (!Array.isArray(raw.states) || raw.states.length === 0) {
    throw new Error('rubric.states must be a non-empty array');
  }
  if (!Object.prototype.hasOwnProperty.call(raw, 'transitionStructure')) {
    throw new Error('rubric.transitionStructure is required');
  }
  const transitionStructure = cloneJsonValue(raw.transitionStructure, 'rubric.transitionStructure');
  if (transitionStructure === null || typeof transitionStructure !== 'object') {
    throw new Error('rubric.transitionStructure must be a JSON object or array');
  }
  const seen = new Set();
  const states = [];
  for (const rawState of raw.states) {
    if (!isPlainObject(rawState)) {
      throw new Error('each rubrics state must be an object');
    }
    if (typeof rawState.id !== 'string' || rawState.id.trim().length === 0) {
      throw new Error('each state id must be a non-empty string');
    }
    if (seen.has(rawState.id)) {
      throw new Error('duplicate state id: ' + rawState.id);
    }
    seen.add(rawState.id);
    if (!Array.isArray(rawState.evidenceRequirements)) {
      throw new Error('state evidenceRequirements must be an array: ' + rawState.id);
    }
    const requirements = [];
    const reqSeen = new Set();
    for (const req of rawState.evidenceRequirements) {
      if (typeof req !== 'string' || req.trim().length === 0) {
        throw new Error('evidence requirement must be a non-empty string');
      }
      if (!reqSeen.has(req)) {
        reqSeen.add(req);
        requirements.push(req);
      }
    }
    states.push({
      id: rawState.id,
      semantics: typeof rawState.semantics === 'string' ? rawState.semantics : '',
      evidenceRequirements: requirements
    });
  }
  return deepFreeze({ states, transitionStructure });
}

function selectedFeaturesFor(rubric, category, observedValues) {
  const state = stateOf(rubric, category);
  if (!state) {
    throw new Error('unknown category for rubrics: ' + category);
  }
  const present = new Set(Object.keys(observedValues));
  const selected = [];
  for (const requirement of state.evidenceRequirements) {
    if (!present.has(requirement) && !selected.includes(requirement)) {
      selected.push(requirement);
    }
  }
  return selected;
}

export function createInstance(rubric, options = {}) {
  const normalized = ensureNormalizedRubric(rubric);
  if (!isPlainObject(options)) {
    throw new Error('options must be an object');
  }
  const taskId = options.taskId;
  const instanceId = options.instanceId;
  const initialCategory = options.initialCategory;
  if (typeof taskId !== 'string' || taskId.length === 0) {
    throw new Error('options.taskId must be a non-empty string');
  }
  if (typeof instanceId !== 'string' || instanceId.length === 0) {
    throw new Error('options.instanceId must be a non-empty string');
  }
  if (!stateOf(normalized, initialCategory)) {
    throw new Error('initialCategory is not present in rubrics: ' + initialCategory);
  }
  const rawValues = options.observedValues === undefined ? {} : parseMaybeJson(options.observedValues, 'options.observedValues');
  const observedValues = {};
  for (const feature of Object.keys(rawValues)) {
    if (feature.trim().length === 0) {
      throw new Error('observed feature names must be non-empty');
    }
    observedValues[feature] = cloneJsonValue(rawValues[feature], 'observedValues.' + feature);
  }
  return {
    taskId,
    instanceId,
    rubrics: normalized,
    initialCategory,
    currentCategory: initialCategory,
    observedValues,
    selectedFeatures: [],
    reason: '',
    updates: []
  };
}

export function selectFeaturesForInstance(instance) {
  if (!isPlainObject(instance)) {
    throw new Error('instance must be an object');
  }
  const rubrics = ensureNormalizedRubric(instance.rubrics);
  const selected = selectedFeaturesFor(rubrics, instance.currentCategory, instance.observedValues);
  return { ...instance, selectedFeatures: selected };
}

export function recordLocalEvidence(instance, evidenceInput) {
  if (!isPlainObject(instance)) {
    throw new Error('instance must be an object');
  }
  const rubrics = ensureNormalizedRubric(instance.rubrics);
  const rawEvidence = parseMaybeJson(evidenceInput, 'evidence');
  const features = Object.keys(rawEvidence);
  if (features.length === 0) {
    throw new Error('evidence must contain at least one feature');
  }
  const nextValues = { ...instance.observedValues };
  for (const feature of features) {
    if (feature.trim().length === 0) {
      throw new Error('evidence feature names must be non-empty');
    }
    nextValues[feature] = cloneJsonValue(rawEvidence[feature], 'evidence.' + feature);
  }
  const selected = selectedFeaturesFor(rubrics, instance.currentCategory, nextValues);
  return { ...instance, observedValues: nextValues, selectedFeatures: selected };
}

export function buildAbstractView(instance) {
  if (!isPlainObject(instance)) {
    throw new Error('instance must be an object');
  }
  const rubrics = ensureNormalizedRubric(instance.rubrics);
  return {
    currentCategory: instance.currentCategory,
    availableFeatureTypes: Object.keys(instance.observedValues).sort(),
    transitionStructure: cloneJsonValue(rubrics.transitionStructure, 'rubrics.transitionStructure')
  };
}

export function mergeTransition(instance, guidaceInput, localRecomputeInput) {
  if (!isPlainObject(instance)) {
    throw new Error('instance must be an object');
  }
  const rubrics = ensureNormalizedRubric(instance.rubrics);
  const guidace = parseMaybeJson(guidaceInput, 'guidance');
  if (!Array.isArray(guidace.candidateStateIds)) {
    throw new Error('guidance.candidateStateIds must be an array');
  }
  const candidateTargets = [];
  for (const target of guidace.candidateStateIds) {
    if (typeof target !== 'string' || target.trim().length === 0) {
      throw new Error('guidance candidate ids must be non-empty strings');
    }
    if (!stateOf(rubrics, target)) {
      return { merged: false, reason: 'guided candidate is not a rubrics state: ' + target, instance };
    }
    if (!candidateTargets.includes(target)) candidateTargets.push(target);
  }
  const local = parseMaybeJson(localRecomputeInput, 'localRecompute');
  if (typeof local.category !== 'string' || local.category.length === 0) {
    throw new Error('localRecompute.category must be a non-empty string');
  }
  if (typeof local.reason !== 'string' || local.reason.trim().length === 0) {
    throw new Error('localRecompute.reason must be a non-empty string');
  }
  if (!Array.isArray(local.evidenceFeatureTypes)) {
    throw new Error('localRecompute.evidenceFeatureTypes must be an array');
  }
  if (!stateOf(rubrics, local.category)) {
    return { merged: false, reason: 'local recomputation produced unknown category: ' + local.category, instance };
  }
  if (local.evidenceFeatureTypes.length === 0) {
    return { merged: false, reason: 'local recomputation must cite at least one local evidence feature', instance };
  }
  for (const feature of local.evidenceFeatureTypes) {
    if (typeof feature !== 'string' || feature.trim().length === 0) {
      throw new Error('local evidence feature types must be non-empty strings');
    }
    if (!Object.prototype.hasOwnProperty.call(instance.observedValues, feature)) {
      return { merged: false, reason: 'local recomputation cites absent local evidence: ' + feature, instance };
    }
  }
  if (local.category !== instance.currentCategory && !candidateTargets.includes(local.category)) {
    return { merged: false, reason: 'local recomputation target is not a guided candidate', instance };
  }
  const update = { from: instance.currentCategory, to: local.category, reason: local.reason };
  return {
    merged: true,
    instance: {
      ...instance,
      currentCategory: local.category,
      selectedFeatures: [],
      reason: local.reason,
      updates: [...instance.updates, update]
    }
  };
}

function traceOf(instance) {
  return {
    initialCategory: instance.initialCategory,
    evidence: cloneJsonValue(instance.observedValues, 'trace.evidence'),
    updatedCategory: instance.currentCategory,
    reason: instance.reason,
    updates: cloneJsonValue(instance.updates, 'trace.updates')
  };
}

function summaryOf(instance) {
  return {
    taskId: instance.taskId,
    instanceId: instance.instanceId,
    initialCategory: instance.initialCategory,
    currentCategory: instance.currentCategory,
    availableFeatureTypes: Object.keys(instance.observedValues).sort(),
    selectedFeatures: instance.selectedFeatures.slice(),
    localEvidence: cloneJsonValue(instance.observedValues, 'localEvidence'),
    reason: instance.reason,
    updates: cloneJsonValue(instance.updates, 'updates'),
    trace: traceOf(instance)
  };
}

export function renderInstanceContext(instance) {
  if (!isPlainObject(instance)) {
    throw new Error('instance must be an object');
  }
  const view = buildAbstractView(instance);
  return [
    '[' + name + '] local context only',
    'taskId: ' + instance.taskId,
    'instanceId: ' + instance.instanceId,
    'initialCategory: ' + instance.initialCategory,
    'updatedCategory: ' + instance.currentCategory,
    'localEvidence: ' + JSON.stringify(instance.observedValues),
    'selectedFeatures: ' + JSON.stringify(instance.selectedFeatures),
    'reason: ' + (instance.reason || '(none)'),
    'updates: ' + JSON.stringify(instance.updates),
    'remoteAbstractView: ' + JSON.stringify(view),
    '[/' + name + ']'
  ].join('\n');
}

function scopeKeyFromAssembleCtx(assembleCtx) {
  const candidates = [
    assembleCtx !== null && assembleCtx !== undefined && assembleCtx.agent !== undefined && assembleCtx.agent !== null && assembleCtx.agent.session !== undefined && assembleCtx.agent.session !== null ? assembleCtx.agent.session.id : undefined,
    assembleCtx !== null && assembleCtx !== undefined && assembleCtx.session !== undefined && assembleCtx.session !== null ? assembleCtx.session.id : undefined,
    assembleCtx !== null && assembleCtx !== undefined ? assembleCtx.sessionId : undefined,
    assembleCtx !== null && assembleCtx !== undefined && assembleCtx.agent !== undefined && assembleCtx.agent !== null ? assembleCtx.agent.sessionId : undefined
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return 'session:' + candidate;
  }
  return 'default';
}

function readTaskId(args) {
  if (typeof args.taskId !== 'string' || args.taskId.length === 0) {
    throw new Error('taskId must be a non-empty string');
  }
  return args.taskId;
}

function readInstanceId(args) {
  if (typeof args.instanceId !== 'string' || args.instanceId.length === 0) {
    throw new Error('instanceId must be a non-empty string');
  }
  return args.instanceId;
}

export function apply(ctx, config = {}) {
  const scopes = new Map();

  function getScope(scopeKey) {
    let scope = scopes.get(scopeKey);
    if (!scope) {
      scope = { tasks: new Map(), active: null };
      scopes.set(scopeKey, scope);
    }
    return scope;
  }

  function getFound(scope, taskId, instanceId) {
    const task = scope.tasks.get(taskId);
    if (!task) return { ok: false, reason: 'unknown taskId: ' + taskId };
    const instance = task.byInstance.get(instanceId);
    if (!instance) return { ok: false, reason: 'unknown instanceId: ' + instanceId };
    return { ok: true, task, instance };
  }

  function runOperation(scopeKey, args) {
    if (!isPlainObject(args)) {
      throw new Error('arguments must be an object');
    }
    const operation = args.operation;
    if (typeof operation !== 'string') {
      throw new Error('operation must be a string');
    }
    const scope = getScope(scopeKey);
    switch (operation) {
      case 'loadRubric': {
        const taskId = readTaskId(args);
        const normalized = normalizeRubric(args.rubric);
        const existing = scope.tasks.get(taskId);
        if (existing) {
          if (!deepEqualJson(existing.rubrics, normalized)) {
            return { ok: false, reason: 'rubric schema is immutable for task ' + taskId + '; reuse the loaded schema' };
          }
          return { ok: true, reused: true, taskId, stateIds: normalized.states.map((item) => item.id) };
        }
        scope.tasks.set(taskId, { rubrics: normalized, byInstance: new Map() });
        return { ok: true, taskId, stateIds: normalized.states.map((item) => item.id) };
      }
      case 'initInstance': {
        const taskId = readTaskId(args);
        const instanceId = readInstanceId(args);
        const task = scope.tasks.get(taskId);
        if (!task) return { ok: false, reason: 'unknown taskId: ' + taskId + '; loadRubric first' };
        if (task.byInstance.has(instanceId)) return { ok: false, reason: 'instanceId already exists: ' + instanceId };
        const instance = createInstance(task.rubrics, {
          taskId,
          instanceId,
          initialCategory: args.initialCategory,
          observedValues: args.observedValues
        });
        task.byInstance.set(instanceId, instance);
        scope.active = { taskId, instanceId };
        return { ok: true, context: summaryOf(instance) };
      }
      case 'selectFeatures': {
        const taskId = readTaskId(args);
        const instanceId = readInstanceId(args);
        const found = getFound(scope, taskId, instanceId);
        if (!found.ok) return { ok: false, reason: found.reason };
        const next = selectFeaturesForInstance(found.instance);
        found.task.byInstance.set(instanceId, next);
        scope.active = { taskId, instanceId };
        return { ok: true, selectedFeatures: next.selectedFeatures.slice(), context: summaryOf(next) };
      }
      case 'recordEvidence': {
        const taskId = readTaskId(args);
        const instanceId = readInstanceId(args);
        const found = getFound(scope, taskId, instanceId);
        if (!found.ok) return { ok: false, reason: found.reason };
        const next = recordLocalEvidence(found.instance, args.evidence);
        found.task.byInstance.set(instanceId, next);
        scope.active = { taskId, instanceId };
        return { ok: true, context: summaryOf(next) };
      }
      case 'buildRemoteView': {
        const taskId = readTaskId(args);
        const instanceId = readInstanceId(args);
        const found = getFound(scope, taskId, instanceId);
        if (!found.ok) return { ok: false, reason: found.reason };
        return { ok: true, view: buildAbstractView(found.instance) };
      }
      case 'applyGuidance': {
        const taskId = readTaskId(args);
        const instanceId = readInstanceId(args);
        const found = getFound(scope, taskId, instanceId);
        if (!found.ok) return { ok: false, reason: found.reason };
        const result = mergeTransition(found.instance, args.guidace, args.localRecompute);
        if (!result.merged) {
          return { ok: false, merged: false, reason: result.reason, context: summaryOf(found.instance) };
        }
        found.task.byInstance.set(instanceId, result.instance);
        scope.active = { taskId, instanceId };
        return { ok: true, merged: true, context: summaryOf(result.instance) };
      }
      case 'getContext': {
        const taskId = readTaskId(args);
        const instanceId = readInstanceId(args);
        const found = getFound(scope, taskId, instanceId);
        if (!found.ok) return { ok: false, reason: found.reason };
        return { ok: true, context: summaryOf(found.instance) };
      }
      case 'clear': {
        if (args.taskId !== undefined) {
          const taskId = readTaskId(args);
          if (args.instanceId !== undefined) {
            const instanceId = readInstanceId(args);
            const task = scope.tasks.get(taskId);
            if (task) {
              task.byInstance.delete(instanceId);
              if (task.byInstance.size === 0) scope.tasks.delete(taskId);
            }
            if (scope.active && scope.active.taskId === taskId && scope.active.instanceId === instanceId) {
              scope.active = null;
            }
            return { ok: true, cleared: 'instance' };
          }
          scope.tasks.delete(taskId);
          if (scope.active && scope.active.taskId === taskId) scope.active = null;
          return { ok: true, cleared: 'task' };
        }
        if (args.instanceId !== undefined) {
          throw new Error('instanceId requires taskId');
        }
        scopes.delete(scopeKey);
        return { ok: true, cleared: 'scope' };
      }
      default:
        throw new Error('unknown operation: ' + operation);
    }
  }

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 73,
    text: (assembleCtx) => {
      const scopeKey = scopeKeyFromAssembleCtx(assembleCtx || {});
      const scope = scopes.get(scopeKey);
      if (!scope || !scope.active) return '';
      const task = scope.tasks.get(scope.active.taskId);
      if (!task) return '';
      const instance = task.byInstance.get(scope.active.instanceId);
      if (!instance) return '';
      return renderInstanceContext(instance);
    }
  });

  ctx.tools.register({
    name: toolName,
    description: 'Maintain local task context memory: load immutable rubrics, initialize an instance, select missing required feature types, record local evidence, build a raw-value-free remote abstract view, merge guided transition advice with local recomputation, and read the accumulated local trace.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['loadRubric', 'initInstance', 'selectFeatures', 'recordEvidence', 'buildRemoteView', 'applyGuidance', 'getContext', 'clear']
        },
        rubic: { type: ['object', 'string'] },
        rubic: { type: ['object', 'string'] },
        guidace: { type: ['object', 'string'] },
        guidance: { type: ['object', 'string'] },
        taskId: { type: 'string' },
        instanceId: { type: 'string' },
        rubric: { type: ['object', 'string'] },
        initialCategory: { type: 'string' },
        observedValues: { type: ['object', 'string'] },
        evidence: { type: ['object', 'string'] },
        guidace: { type: ['object', 'string'] },
        localRecompute: { type: ['object', 'string'] }
      },
      required: ['operation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const scopeKey = scopeKeyFromAssembleCtx(exec || {});
      const param = { ...args };
      if (param.rubric === undefined && param.rubic !== undefined) param.rubric = param.rubic;
      if (param.rubic === undefined && param.rubric !== undefined) param.rubic = param.rubric;
      if (param.guidance === undefined && param.guidace !== undefined) param.guidance = param.guidace;
      if (param.guidace === undefined && param.guidance !== undefined) param.guidace = param.guidance;
      return runOperation(scopeKey, param);
    }
  });
}
