// LOCKED: false
export const name = 'pending-subtask-adaptive-schedule';
export const inject = ['tools'];

const SCORE_THRESHOLD = 0.85;
const own = (obj, key) => obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isIdString = (value) => typeof value === 'string' && value.trim() !== '';
const isFiniteNumber = (value) => typeof value === 'number' && value === value && value !== 1 / 0 && value !== -1 / 0;

function normalizeIdList(value, allowEmpty) {
  if (!Array.isArray(value)) return { ok: false, reason: 'invalid-id-list' };
  if (!allowEmpty && value.length === 0) return { ok: false, reason: 'empty-id-list' };
  const seen = new Set();
  for (const id of value) {
    if (!isIdString(id) || seen.has(id)) return { ok: false, reason: 'invalid-id-list' };
    seen.add(id);
  }
  return { ok: true, ids: [...value] };
}

function normalizeTaskGroup(value) {
  if (!Array.isArray(value) || value.length === 0) return { ok: false, reason: 'invalid-task-group' };
  const seen = new Set();
  for (const id of value) {
    if (!isIdString(id) || seen.has(id)) return { ok: false, reason: 'invalid-task-group' };
    seen.add(id);
  }
  return { ok: true, group: [...value].sort() };
}

function sameTaskGroup(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const as = [...a].sort();
  const bs = [...b].sort();
  for (let i = 0; i < as.length; i += 1) {
    if (as[i] !== bs[i]) return false;
  }
  return true;
}

export function buildPriorRoundState(input) {
  if (!isPlainObject(input)) return { ok: false, reason: 'invalid-prior-round-input' };
  const group = normalizeTaskGroup(input.taskGroup);
  if (!group.ok) return group;
  const pending = normalizeIdList(input.pendingSet, true);
  if (!pending.ok) return pending;
  if (!pending.ids.every((id) => group.group.includes(id))) {
    return { ok: false, reason: 'pending-not-subset-of-task-group' };
  }
  let currentSubtaskId = null;
  if (own(input, 'currentSubtaskId') && input.currentSubtaskId !== null && input.currentSubtaskId !== undefined) {
    if (!isIdString(input.currentSubtaskId)) return { ok: false, reason: 'invalid-current-subtask-id' };
    currentSubtaskId = input.currentSubtaskId;
  }
  let inquiryInstruction = null;
  if (own(input, 'inquiryInstruction')) inquiryInstruction = input.inquiryInstruction ?? null;
  return {
    ok: true,
    state: {
      taskGroup: group.group,
      pendingSet: pending.ids,
      currentSubtaskId,
      inquiryInstruction
    }
  };
}

export function filterPendingSet(pendingSet, scores) {
  const pending = normalizeIdList(pendingSet, true);
  if (!pending.ok) return pending;
  if (!isPlainObject(scores)) return { ok: false, reason: 'invalid-scores' };
  const pendingNext = [];
  const removed = [];
  for (const id of pending.ids) {
    if (!own(scores, id)) return { ok: false, reason: 'missing-score:' + id };
    const score = scores[id];
    if (!isFiniteNumber(score) || score < 0 || score > 1) return { ok: false, reason: 'invalid-score:' + id };
    if (score === SCORE_THRESHOLD) return { ok: false, reason: 'score-equals-threshold-unspecified:' + id };
    if (score > SCORE_THRESHOLD) removed.push(id);
    else pendingNext.push(id);
  }
  return { ok: true, pendingSet: pendingNext, removed };
}

export function selectHighestPriority(pendingSet, priorityBySubtask) {
  const pending = normalizeIdList(pendingSet, false);
  if (!pending.ok) {
    return pending.reason === 'empty-id-list'
      ? { ok: false, reason: 'empty-pending-set-unspecified' }
      : pending;
  }
  if (!isPlainObject(priorityBySubtask)) return { ok: false, reason: 'invalid-priority-map' };
  let bestId = null;
  let bestValue = null;
  let tied = false;
  for (const id of pending.ids) {
    if (!own(priorityBySubtask, id)) return { ok: false, reason: 'missing-priority:' + id };
    const value = priorityBySubtask[id];
    if (!isFiniteNumber(value)) return { ok: false, reason: 'invalid-priority:' + id };
    if (bestId === null || value > bestValue) {
      bestId = id;
      bestValue = value;
      tied = false;
    } else if (value === bestValue) {
      tied = true;
    }
  }
  if (tied) return { ok: false, reason: 'top-priority-tie-unspecified' };
  return { ok: true, currentSubtaskId: bestId };
}

export function applySchedulingRound(previousState, roundInput, options = {}) {
  const active = options?.active !== false;
  if (!active) {
    const prev = isPlainObject(previousState) ? previousState : null;
    return {
      ok: true,
      applied: false,
      reason: 'disabled',
      pendingSet: Array.isArray(prev?.pendingSet) ? [...prev.pendingSet] : null,
      currentSubtaskId: prev?.currentSubtaskId ?? null,
      inquiryInstruction: prev?.inquiryInstruction ?? null
    };
  }
  if (!isPlainObject(previousState) || !Array.isArray(previousState.taskGroup) || !Array.isArray(previousState.pendingSet)) {
    return { ok: false, applied: false, reason: 'no-previous-round' };
  }
  if (!isPlainObject(roundInput)) return { ok: false, applied: false, reason: 'invalid-round-input' };
  const group = normalizeTaskGroup(roundInput.taskGroup);
  if (!group.ok) return { ok: false, applied: false, reason: group.reason };
  if (!sameTaskGroup(previousState.taskGroup, group.group)) {
    return { ok: false, applied: false, reason: 'task-group-changed' };
  }
  if (!own(roundInput, 'dialogContext')) return { ok: false, applied: false, reason: 'missingContext' };
  if (!own(roundInput, 'syntheticCaseState')) return { ok: false, applied: false, reason: 'missingSyntheticState' };
  const filtered = filterPendingSet(previousState.pendingSet, roundInput.scores);
  if (!filtered.ok) return { ok: false, applied: false, reason: filtered.reason };
  if (filtered.pendingSet.length === 0) {
    return { ok: false, applied: false, reason: 'empty-pending-set-unspecified' };
  }
  const selected = selectHighestPriority(filtered.pendingSet, roundInput.priorityBySubtask);
  if (!selected.ok) return { ok: false, applied: false, reason: selected.reason };
  const instruction = {
    kind: 'pending-subtask-inquiry',
    targetSubtaskId: selected.currentSubtaskId,
    dialogContext: roundInput.dialogContext,
    syntheticCaseState: roundInput.syntheticCaseState
  };
  const nextState = {
    taskGroup: group.group,
    pendingSet: filtered.pendingSet,
    currentSubtaskId: selected.currentSubtaskId,
    inquiryInstruction: instruction
  };
  return {
    ok: true,
    applied: true,
    state: nextState,
    pendingSet: filtered.pendingSet,
    removed: filtered.removed,
    currentSubtaskId: selected.currentSubtaskId,
    inquiryInstruction: instruction
  };
}

function maybeParseJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    void error;
    return value;
  }
}

function preparePriorInput(rawInput) {
  const input = {
    taskGroup: maybeParseJson(rawInput.taskGroup),
    pendingSet: maybeParseJson(rawInput.pendingSet)
  };
  if (own(rawInput, 'currentSubtaskId')) input.currentSubtaskId = rawInput.currentSubtaskId;
  if (own(rawInput, 'inquiryInstruction')) input.inquiryInstruction = rawInput.inquiryInstruction;
  return input;
}

function prepareRoundInput(rawInput) {
  const input = {
    taskGroup: maybeParseJson(rawInput.taskGroup),
    scores: maybeParseJson(rawInput.scores),
    priorityBySubtask: maybeParseJson(rawInput.priorityBySubtask)
  };
  if (own(rawInput, 'dialogContext')) input.dialogContext = rawInput.dialogContext;
  if (own(rawInput, 'syntheticCaseState')) input.syntheticCaseState = rawInput.syntheticCaseState;
  return input;
}

export function apply(ctx, config = {}) {
  const active = config?.active !== false;
  const states = new Map();

  function validSessionId(sessionId) {
    return typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId : null;
  }

  function recordForSession(sessionId, input) {
    const result = buildPriorRoundState(preparePriorInput(input ?? {}));
    if (!result.ok) return { ok: false, sessionId, reason: result.reason };
    states.set(sessionId, result.state);
    return { ok: true, sessionId, state: result.state };
  }

  function processForSession(sessionId, rawInput) {
    const previous = states.get(sessionId) ?? null;
    if (!active) {
      const result = applySchedulingRound(previous, null, { active: false });
      return { ...result, sessionId };
    }
    const input = prepareRoundInput(rawInput ?? {});
    const result = applySchedulingRound(previous, input, { active: true });
    if (result.ok && result.applied) states.set(sessionId, result.state);
    return { ...result, sessionId };
  }

  function resolveSessionId(args, exec) {
    const argSessionId = typeof args?.sessionId === 'string' && args.sessionId.trim() !== '' ? args.sessionId : null;
    const agentSessionId = exec?.agent?.session?.id ?? null;
    if (argSessionId && agentSessionId && argSessionId !== agentSessionId) {
      return { error: 'session-id-mismatch' };
    }
    const id = argSessionId || agentSessionId;
    if (typeof id !== 'string' || id.trim() === '') return { error: 'missing-session-id' };
    return { id };
  }

  const service = {
    recordPriorRound: (sessionId, input) => {
      const sid = validSessionId(sessionId);
      return sid ? recordForSession(sid, input) : { ok: false, reason: 'missing-session-id' };
    },
    processRound: (sessionId, input) => {
      const sid = validSessionId(sessionId);
      return sid ? processForSession(sid, input) : { ok: false, reason: 'missing-session-id' };
    },
    readState: (sessionId) => {
      const sid = validSessionId(sessionId);
      return sid ? (states.get(sid) ?? null) : null;
    },
    getInquiryInstruction: (sessionId) => {
      const sid = validSessionId(sessionId);
      if (!sid) return null;
      const state = states.get(sid);
      return state?.inquiryInstruction ?? null;
    },
    clear: (sessionId) => {
      const sid = validSessionId(sessionId);
      return sid ? states.delete(sid) : false;
    }
  };

  ctx.provide('pendingSubtaskAdaptiveSchedule', service);

  ctx.tools.register({
    name: 'pending_subtask_adaptive_schedule',
    description: 'Abstract pending-subtask scheduling control. record_prior_round records previous taskGroup/pendingSet/current instruction; process_round inherits pendingSet only when taskGroup matches previous, removes scores > 0.85, retains scores < 0.85, rejects score == 0.85, selects unique highest priorityBySubtask among retained subtasks, and sets the next abstract inquiry instruction; read_state returns current state and instruction; clear removes session state. Session scoped by explicit sessionId or exec agent session.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['record_prior_round', 'process_round', 'read_state', 'clear'] },
        sessionId: { type: 'string', description: 'Session isolation key; optional when exec.agent.session.id is supplied.' },
        taskGroup: { description: 'Array of unique subtask ids or a JSON-encoded array.' },
        pendingSet: { description: 'Prior pending subtask id array or a JSON-encoded array.' },
        currentSubtaskId: { type: 'string' },
        inquiryInstruction: {},
        scores: { description: 'Object mapping pending subtask id to a number in [0,1], or a JSON-encoded object.' },
        priorityBySubtask: { description: 'External effective priority map id -> finite number (larger means higher priority), or a JSON-encoded object.' },
        dialogContext: {},
        syntheticCaseState: {}
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const resolved = resolveSessionId(args, exec);
      if (!resolved.id) return { ok: false, reason: resolved.error };
      const sessionId = resolved.id;
      if (args.action === 'record_prior_round') return recordForSession(sessionId, args);
      if (args.action === 'process_round') return processForSession(sessionId, args);
      if (args.action === 'read_state') {
        const state = states.get(sessionId) ?? null;
        return { ok: true, sessionId, state, inquiryInstruction: state?.inquiryInstruction ?? null };
      }
      if (args.action === 'clear') return { ok: true, sessionId, cleared: states.delete(sessionId) };
      return { ok: false, sessionId, reason: 'unknown-action' };
    }
  });

  const closeEvents = new Set(['session/end', 'session/ended', 'session/close', 'session/closed', 'session/deleted']);
  ctx.on('session/event', (session, event) => {
    const sid = session?.id;
    if (typeof sid === 'string' && closeEvents.has(event?.type)) states.delete(sid);
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
  });
}
