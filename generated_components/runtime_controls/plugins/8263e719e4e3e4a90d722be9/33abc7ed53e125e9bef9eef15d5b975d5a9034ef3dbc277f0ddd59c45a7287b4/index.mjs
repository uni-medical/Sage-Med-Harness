// LOCKED: false
export const name = 'artifact-state-switch-control';
export const inject = ['systemPrompt', 'tools'];

export const ARTIFACT_TYPES = Object.freeze(['personal_photo', 'generic_nostalgic']);

const DEFAULT_KEY = 'artifact-state-switch-control:default';
const SESSION_PREFIX = 'session:';
const TOP_K = 5;
const MIN_ROUNDS = 4;
const MAX_ROUNDS = 5;

function isString(value) {
  return typeof value === 'string' && value.length > 0;
}

function validateVector(vector, label) {
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error(`${label} must be a non-empty array of finite numbers`);
  }
  for (const value of vector) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`${label} must contain only finite numbers`);
    }
  }
  return vector.length;
}

function normalizeArtifacts(artifacts) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new Error('artiFacts must be a non-empty array');
  }
  const seen = new Set();
  let dim = 0;
  const normalized = [];
  for (const item of artifacts) {
    if (!item || typeof item !== 'object') {
      throw new Error('each artifact must be an object');
    }
    if (!isString(item.id)) {
      throw new Error('each artifact requires a non-empty string id');
    }
    if (seen.has(item.id)) {
      throw new Error(`artifact id must be unique: ${item.id}`);
    }
    if (!ARTIFACT_TYPES.includes(item.type)) {
      throw new Error(`unsupported artifact type: ${item.type}`);
    }
    if (typeof item.description !== 'string') {
      throw new Error('each artifact requires a string description');
    }
    const itemDim = validateVector(item.vector, `artifact ${item.id} vector`);
    if (dim === 0) {
      dim = itemDim;
    } else if (itemDim !== dim) {
      throw new Error('all artifact vectors must have equal length');
    }
    seen.add(item.id);
    const record = {
      id: item.id,
      type: item.type,
      description: item.description,
      vector: item.vector.slice(),
    };
    if (isString(item.modelId)) {
      record.modelId = item.modelId;
    }
    if (item.state === 'first' || item.state === 'second') {
      record.state = item.state;
    }
    normalized.push(record);
  }
  return normalized;
}

function normalizeModelStatePairs(pairs) {
  if (!Array.isArray(pairs)) {
    throw new Error('modelStatePairs must be an array');
  }
  const normalized = [];
  for (const pair of pairs) {
    if (!pair || typeof pair !== 'object') {
      throw new Error('each modelStatePairs entry must be an object');
    }
    if (!isString(pair.modelId) || !isString(pair.firstArtifactId) || !isString(pair.secondArtifactId)) {
      throw new Error('modelStatePairs entries require modelId, firstArtifactId, secondArtifactId strings');
    }
    normalized.push({
      modelId: pair.modelId,
      firstArtifactId: pair.firstArtifactId,
      secondArtifactId: pair.secondArtifactId,
    });
  }
  return normalized;
}

function alternateType(type) {
  if (type === 'personal_photo') {
    return 'generic_nostalgic';
  }
  if (type === 'generic_nostalgic') {
    return 'personal_photo';
  }
  throw new Error(`unsupported artifact type: ${type}`);
}

export function cosineSimilarity(left, right) {
  const leftDim = validateVector(left, 'left vector');
  const rightDim = validateVector(right, 'right vector');
  if (leftDim !== rightDim) {
    throw new Error('cosineSimilarity: vectors must have equal length');
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < leftDim; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  if (leftNorm === 0 || rightNorm === 0) {
    throw new Error('cosineSimilarity: vectors must have non-zero norm');
  }
  const value = dot / Math.sqrt(leftNorm * rightNorm);
  return Math.max(-1, Math.min(1, value));
}

export function createArtifactState(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('createArtifactState: input object required');
  }
  const artiFacts = normalizeArtifacts(input.artiFacts);
  const modelStatePairs = normalizeModelStatePairs(input.modelStatePairs ?? []);
  if (!isString(input.currentArtifactId)) {
    throw new Error('currentArtifactId must be a non-empty string');
  }
  const current = artiFacts.find((item) => item.id === input.currentArtifactId);
  if (!current) {
    throw new Error(`currentArtifactId not found: ${input.currentArtifactId}`);
  }
  let roundsOnCurrent = 0;
  if (input.roundsOnCurrent !== undefined) {
    if (!Number.isInteger(input.roundsOnCurrent) || input.roundsOnCurrent < 0) {
      throw new Error('roundsOnCurrent must be a non-negative integer');
    }
    roundsOnCurrent = input.roundsOnCurrent;
  }
  const shownArtifactIds = [];
  if (input.shownArtifactIds !== undefined) {
    if (!Array.isArray(input.shownArtifactIds)) {
      throw new Error('shownArtifactIds must be an array of strings');
    }
    for (const id of input.shownArtifactIds) {
      if (!isString(id)) {
        throw new Error('shownArtifactIds must contain non-empty strings');
      }
      if (!shownArtifactIds.includes(id)) {
        shownArtifactIds.push(id);
      }
    }
  }
  if (!shownArtifactIds.includes(current.id)) {
    shownArtifactIds.push(current.id);
  }
  let typeHistory = [current.type];
  if (input.typeHistory !== undefined) {
    if (!Array.isArray(input.typeHistory)) {
      throw new Error('typeHistory must be an array of artifact types');
    }
    for (const type of input.typeHistory) {
      if (!ARTIFACT_TYPES.includes(type)) {
        throw new Error(`unsupported artifact type in typeHistory: ${type}`);
      }
    }
    typeHistory = input.typeHistory.slice();
  }
  return {
    currentArtifactId: current.id,
    roundsOnCurrent,
    shownArtifactIds,
    typeHistory,
    artiFacts,
    modelStatePairs,
    pending: null,
    lastDecision: null,
  };
}

export function retrieveArtifactCandidates(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('retrieveArtifactCandidates: input object required');
  }
  const artiFacts = normalizeArtifacts(input.artiFacts);
  const modelStatePairs = normalizeModelStatePairs(input.modelStatePairs ?? []);
  if (!isString(input.currentArtifactId)) {
    throw new Error('currentArtifactId must be a non-empty string');
  }
  const current = artiFacts.find((item) => item.id === input.currentArtifactId);
  if (!current) {
    throw new Error(`currentArtifactId not found: ${input.currentArtifactId}`);
  }
  const shown = [];
  if (input.shownArtifactIds !== undefined) {
    if (!Array.isArray(input.shownArtifactIds)) {
      throw new Error('shownArtifactIds must be an array of strings');
    }
    for (const id of input.shownArtifactIds) {
      if (!isString(id)) {
        throw new Error('shownArtifactIds must contain non-empty strings');
      }
      shown.push(id);
    }
  }
  const pair = modelStatePairs.find((item) => item.firstArtifactId === current.id);
  if (pair) {
    const second = artiFacts.find((item) => item.id === pair.secondArtifactId);
    if (!second) {
      throw new Error(`model second state not found: ${pair.secondArtifactId}`);
    }
    return {
      branch: 'model_second',
      modelId: pair.modelId,
      candidates: [{
        id: second.id,
        type: second.type,
        description: second.description,
        score: null,
        isModelState: true,
      }],
    };
  }
  const latestDim = validateVector(input.latestUtteranceVector, 'latestUtteranceVector');
  const shownSet = new Set(shown);
  const scored = [];
  for (let index = 0; index < artiFacts.length; index += 1) {
    const item = artiFacts[index];
    if (item.id === current.id || shownSet.has(item.id)) {
      continue;
    }
    if (item.vector.length !== latestDim) {
      throw new Error(`artifact ${item.id} vector length must match latestUtteranceVector: vectors must have equal length`);
    }
    scored.push({
      item,
      index,
      score: cosineSimilarity(input.latestUtteranceVector, item.vector),
    });
  }
  scored.sort((left, right) => (right.score - left.score) || (left.index - right.index));
  const candidates = scored.slice(0, TOP_K).map((entry) => ({
    id: entry.item.id,
    type: entry.item.type,
    description: entry.item.description,
    score: entry.score,
    isModelState: false,
  }));
  return {
    branch: 'cosine_top5',
    modelId: null,
    candidates,
  };
}

export function prepareArtifactRound(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('prepareArtifactRound: input object required');
  }
  const state = input.state;
  if (!state || typeof state !== 'object') {
    throw new Error('prepareArtifactRound: state required');
  }
  if (input.latestUtterance !== undefined && typeof input.latestUtterance !== 'string') {
    throw new Error('latestUtterance must be a string');
  }
  if (!isString(state.currentArtifactId)) {
    throw new Error('state.currentArtifactId must be a non-empty string');
  }
  if (!Number.isInteger(state.roundsOnCurrent) || state.roundsOnCurrent < 0) {
    throw new Error('state.roundsOnCurrent must be a non-negative integer');
  }
  const current = state.artiFacts.find((item) => item.id === state.currentArtifactId);
  if (!current) {
    throw new Error(`current artifact not found: ${state.currentArtifactId}`);
  }
  const nextRounds = state.roundsOnCurrent + 1;
  const retrieved = retrieveArtifactCandidates({
    currentArtifactId: state.currentArtifactId,
    artiFacts: state.artiFacts,
    modelStatePairs: state.modelStatePairs,
    latestUtteranceVector: input.latestUtteranceVector,
    shownArtifactIds: state.shownArtifactIds,
  });
  const isModelFirstState = retrieved.branch === 'model_second';
  const introduceRequired = nextRounds >= MIN_ROUNDS && nextRounds <= MAX_ROUNDS;
  const modelSecondStatePriority = introduceRequired && isModelFirstState;
  const typeMustAlternate = introduceRequired && !isModelFirstState;
  const requiredNextType = typeMustAlternate ? alternateType(current.type) : null;
  let candidates = retrieved.candidates;
  if (typeMustAlternate) {
    candidates = candidates.filter((candidate) => candidate.type === requiredNextType);
  }
  const pending = {
    branch: retrieved.branch,
    modelId: retrieved.modelId,
    currentArtifactId: current.id,
    currentType: current.type,
    isModelFirstState,
    roundsOnCurrent: nextRounds,
    introduceRequired,
    typeMustAlternate,
    requiredNextType,
    switchRequired: introduceRequired,
    modelSecondStatePriority,
    candidates,
    latestUtterance: input.latestUtterance ?? '',
  };
  const nextState = {
    ...state,
    roundsOnCurrent: nextRounds,
    pending,
  };
  const result = {
    ok: true,
    action: 'prepare',
    branch: pending.branch,
    modelId: pending.modelId,
    currentArtifactId: pending.currentArtifactId,
    currentType: pending.currentType,
    isModelFirstState: pending.isModelFirstState,
    roundsOnCurrent: pending.roundsOnCurrent,
    introduceRequired: pending.introduceRequired,
    typeMustAlternate: pending.typeMustAlternate,
    requiredNextType: pending.requiredNextType,
    switchRequired: pending.switchRequired,
    modelSecondStatePriority: pending.modelSecondStatePriority,
    decisionOptions: pending.introduceRequired ? ['switch'] : ['keep', 'switch'],
    candidates: pending.candidates,
  };
  return { state: nextState, result };
}

export function applyArtifactSelection(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('applyArtifactSelection: input object required');
  }
  const decision = input.decision;
  if (decision !== 'keep' && decision !== 'switch') {
    throw new Error('decision must be keep or switch');
  }
  const state = input.state;
  if (!state || typeof state !== 'object') {
    return {
      state: null,
      result: { ok: false, action: 'select', decision, reason: 'no_state' },
    };
  }
  const pending = state.pending;
  if (!pending) {
    return {
      state,
      result: {
        ok: false,
        action: 'select',
        decision,
        reason: 'no_pending_round',
        currentArtifactId: state.currentArtifactId,
      },
    };
  }
  if (decision === 'keep') {
    if (pending.switchRequired) {
      return {
        state,
        result: {
          ok: false,
          action: 'select',
          decision: 'keep',
          reason: 'introduce_new_artifact_required',
          currentArtifactId: state.currentArtifactId,
          roundsOnCurrent: state.roundsOnCurrent,
          introduceRequired: pending.introduceRequired,
        },
      };
    }
    const nextState = {
      ...state,
      pending: null,
      lastDecision: { decision: 'keep', nextArtifactId: null },
    };
    return {
      state: nextState,
      result: {
        ok: true,
        action: 'select',
        decision: 'keep',
        currentArtifactId: state.currentArtifactId,
        nextArtifactId: null,
        roundsOnCurrent: state.roundsOnCurrent,
        introduceRequired: pending.introduceRequired,
      },
    };
  }
  if (!isString(input.nextArtifactId)) {
    throw new Error('nextArtifactId is required when decision is switch');
  }
  const candidate = pending.candidates.find((item) => item.id === input.nextArtifactId);
  if (!candidate) {
    return {
      state,
      result: {
        ok: false,
        action: 'select',
        decision: 'switch',
        reason: 'next_artifact_not_in_candidates',
        nextArtifactId: input.nextArtifactId,
      },
    };
  }
  if (pending.typeMustAlternate && candidate.type !== pending.requiredNextType) {
    return {
      state,
      result: {
        ok: false,
        action: 'select',
        decision: 'switch',
        reason: 'type_must_alternate',
        requiredNextType: pending.requiredNextType,
        candidateType: candidate.type,
      },
    };
  }
  const record = state.artiFacts.find((item) => item.id === candidate.id);
  if (!record) {
    return {
      state,
      result: {
        ok: false,
        action: 'select',
        decision: 'switch',
        reason: 'selected_artifact_not_found',
        nextArtifactId: input.nextArtifactId,
      },
    };
  }
  const shownArtifactIds = state.shownArtifactIds.includes(record.id)
    ? state.shownArtifactIds.slice()
    : [...state.shownArtifactIds, record.id];
  const typeHistory = [...state.typeHistory, record.type];
  const nextState = {
    ...state,
    currentArtifactId: record.id,
    roundsOnCurrent: 0,
    shownArtifactIds,
    typeHistory,
    pending: null,
    lastDecision: { decision: 'switch', nextArtifactId: record.id },
  };
  return {
    state: nextState,
    result: {
      ok: true,
      action: 'select',
      decision: 'switch',
      previousArtifactId: state.currentArtifactId,
      currentArtifactId: record.id,
      nextArtifactId: record.id,
      artifactType: record.type,
      roundsOnCurrent: 0,
      introduceRequired: pending.introduceRequired,
    },
  };
}

export function buildArtifactPromptText(state) {
  if (!state || typeof state !== 'object') {
    return '';
  }
  const current = Array.isArray(state.artiFacts)
    ? state.artiFacts.find((item) => item.id === state.currentArtifactId)
    : undefined;
  const currentType = current ? current.type : 'unknown';
  let isFirst = false;
  if (state.pending) {
    isFirst = Boolean(state.pending.isModelFirstState);
  } else if (Array.isArray(state.modelStatePairs)) {
    isFirst = state.modelStatePairs.some((pair) => pair.firstArtifactId === state.currentArtifactId);
  }
  const lines = [
    '[artifact-state-switch-control]',
    `current_artifact: ${state.currentArtifactId}`,
    `current_type: ${currentType}`,
    `is_model_first_state: ${isFirst ? 'true' : 'false'}`,
    `rounds_on_current: ${state.roundsOnCurrent}`,
  ];
  if (state.pending) {
    lines.push(`candidate_branch: ${state.pending.branch}`);
    lines.push(`introduce_new_artifact_required: ${state.pending.introduceRequired ? 'true' : 'false'}`);
    if (state.pending.modelSecondStatePriority) {
      lines.push('model_second_state_priority: true');
    }
    if (state.pending.requiredNextType) {
      lines.push(`required_next_type: ${state.pending.requiredNextType}`);
    }
    lines.push(`type_must_alternate: ${state.pending.typeMustAlternate ? 'true' : 'false'}`);
    lines.push(`switch_required: ${state.pending.switchRequired ? 'true' : 'false'}`);
    lines.push('candidates:');
    if (!state.pending.candidates || state.pending.candidates.length === 0) {
      lines.push('- (none)');
    } else {
      for (const candidate of state.pending.candidates) {
        const score = candidate.score === null || candidate.score === undefined
          ? 'n/a'
          : candidate.score.toFixed(6);
        lines.push(`- ${candidate.id} | ${candidate.type} | score=${score} | ${String(candidate.description ?? '')}`);
      }
    }
    if (state.pending.switchRequired) {
      lines.push('decision: switch required; choose one listed candidate.');
    } else {
      lines.push('decision: choose keep or switch based on the conversation; if switching choose one listed candidate.');
    }
  } else {
    lines.push('pending_round: none');
    if (state.lastDecision) {
      const suffix = state.lastDecision.nextArtifactId ? ` -> ${state.lastDecision.nextArtifactId}` : '';
      lines.push(`last_decision: ${state.lastDecision.decision}${suffix}`);
    }
  }
  return lines.join(String.fromCharCode(10));
}

function sessionKeyFromExec(exec) {
  const session = exec?.agent?.session;
  const id = session?.id ?? session?.sessionId;
  return isString(id) ? `${SESSION_PREFIX}${id}` : DEFAULT_KEY;
}

function sessionKeyFromAssembly(assemblyCtx) {
  const values = [
    assemblyCtx?.agent?.session?.id,
    assemblyCtx?.agent?.session?.sessionId,
    assemblyCtx?.session?.id,
    assemblyCtx?.session?.sessionId,
    assemblyCtx?.sessionId,
    assemblyCtx?.agent?.sessionId,
  ];
  for (const value of values) {
    if (isString(value)) {
      return `${SESSION_PREFIX}${value}`;
    }
  }
  return DEFAULT_KEY;
}

export function apply(ctx, config = {}) {
  const states = new Map();

  ctx.systemPrompt.section({
    name: 'artifact-state-switch-control-state',
    order: 700,
    text: (assemblyCtx) => {
      const key = sessionKeyFromAssembly(assemblyCtx);
      return buildArtifactPromptText(states.get(key));
    },
  });

  ctx.tools.register({
    name: 'artifactStateSwitchControl',
    description: 'Maintain synthetic artifact display state and inject candidate sets and 4-5 round rotation constraints. Actions: init (currentArtifactId, artiFacts, modelStatePairs; optional shownArtifactIds, roundsOnCurrent, typeHistory), prepare (latestUtteranceVector when the current artifact is not a 3D model first state), select (decision and nextArtifactId for switch), reset.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['init', 'prepare', 'select', 'reset'] },
        currentArtifactId: { type: 'string' },
        artiFacts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              type: { type: 'string', enum: ARTIFACT_TYPES },
              description: { type: 'string' },
              vector: { type: 'array', items: { type: 'number' } },
              modelId: { type: 'string' },
              state: { type: 'string', enum: ['first', 'second'] },
            },
            required: ['id', 'type', 'description', 'vector'],
          },
        },
        modelStatePairs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              modelId: { type: 'string' },
              firstArtifactId: { type: 'string' },
              secondArtifactId: { type: 'string' },
            },
            required: ['modelId', 'firstArtifactId', 'secondArtifactId'],
          },
        },
        shownArtifactIds: { type: 'array', items: { type: 'string' } },
        roundsOnCurrent: { type: 'integer', minimum: 0 },
        typeHistory: { type: 'array', items: { type: 'string', enum: ARTIFACT_TYPES } },
        latestUtterance: { type: 'string' },
        latestUtteranceVector: { type: 'array', items: { type: 'number' } },
        decision: { type: 'string', enum: ['keep', 'switch'] },
        nextArtifactId: { type: 'string' },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const key = sessionKeyFromExec(exec);
      const action = args?.action;
      try {
        if (action === 'init') {
          const state = createArtifactState({
            currentArtifactId: args.currentArtifactId,
            artiFacts: args.artiFacts,
            modelStatePairs: args.modelStatePairs,
            shownArtifactIds: args.shownArtifactIds,
            roundsOnCurrent: args.roundsOnCurrent,
            typeHistory: args.typeHistory,
          });
          states.set(key, state);
          const current = state.artiFacts.find((item) => item.id === state.currentArtifactId);
          return {
            ok: true,
            action: 'init',
            currentArtifactId: state.currentArtifactId,
            currentType: current.type,
            roundsOnCurrent: state.roundsOnCurrent,
            shownArtifactIds: state.shownArtifactIds.slice(),
            typeHistory: state.typeHistory.slice(),
          };
        }
        if (action === 'prepare') {
          if (!states.has(key)) {
            return { ok: false, action: 'prepare', reason: 'no_state' };
          }
          const prepared = prepareArtifactRound({
            state: states.get(key),
            latestUtteranceVector: args?.latestUtteranceVector,
            latestUtterance: args?.latestUtterance,
          });
          states.set(key, prepared.state);
          return prepared.result;
        }
        if (action === 'select') {
          const currentState = states.has(key) ? states.get(key) : null;
          const applied = applyArtifactSelection({
            state: currentState,
            decision: args?.decision,
            nextArtifactId: args?.nextArtifactId,
          });
          if (applied.result.ok) {
            states.set(key, applied.state);
          }
          return applied.result;
        }
        if (action === 'reset') {
          states.delete(key);
          return { ok: true, action: 'reset', cleared: true };
        }
        return { ok: false, action: action ?? null, reason: 'unsupported_action' };
      } catch (error) {
        return {
          ok: false,
          action: action ?? null,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  ctx.effect(() => () => {
    states.clear();
  });
}