// LOCKED: false
export const name = 'vera-flow-orchestration';
export const inject = [];
export const SERVICE_NAME = 'veraFlowOrchestration';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copyPlanItem(item) {
  return { actionId: item.actionId, question: item.question, target: item.target };
}

function copyPlanItems(items) {
  return items.map(copyPlanItem);
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function normalizeInterpretation(input) {
  if (!isObject(input)) return { ok: false, reason: 'invalid-interpretation' };
  const f = input.f;
  const z = input.z;
  const r = input.r;
  if (f !== 'yes-no' && f !== 'description') return { ok: false, reason: 'invalid-answer-form' };
  if (typeof z !== 'string' || z.length === 0) return { ok: false, reason: 'invalid-semantic-intent' };
  if (r !== 'direct' && r !== 'multi-step') return { ok: false, reason: 'invalid-route' };
  return { ok: true, value: { f, z, r } };
}

export function routeBranch(input, active = true) {
  const checked = normalizeInterpretation(input);
  if (!checked.ok) return checked;
  const f = checked.value.f;
  const z = checked.value.z;
  const r = checked.value.r;
  if (!active) {
    return {
      ok: true,
      dispatch: {
        route: 'direct',
        requestedRoute: r,
        controlApplied: false,
        bypassVisualEvidence: true,
        conditions: { f, z },
        stages: [{ stage: 'answer-generation' }]
      }
    };
  }
  if (r === 'direct') {
    return {
      ok: true,
      dispatch: {
        route: 'direct',
        requestedRoute: 'direct',
        controlApplied: true,
        bypassVisualEvidence: true,
        conditions: { f, z },
        stages: [{ stage: 'answer-generation' }]
      }
    };
  }
  return {
    ok: true,
    dispatch: {
      route: 'multi-step',
      requestedRoute: 'multi-step',
      controlApplied: true,
      bypassVisualEvidence: false,
      guide: { f, z },
      stages: [
        { stage: 'visual-evidence-construction', guidedBy: { f, z } },
        { stage: 'evidence-review' },
        { stage: 'evidence-fusion' }
      ]
    }
  };
}

function normalizePlan(plan) {
  if (!Array.isArray(plan)) return { ok: false, reason: 'invalid-plan' };
  const items = [];
  for (let index = 0; index < plan.length; index += 1) {
    const raw = plan[index];
    if (!isObject(raw)) return { ok: false, reason: 'invalid-plan-item' };
    const actionId = raw.actionId;
    const question = raw.question;
    let target = raw.target;
    if (typeof actionId !== 'string' || actionId.length === 0) return { ok: false, reason: 'invalid-action-id' };
    if (typeof question !== 'string') return { ok: false, reason: 'invalid-step-question' };
    if (target === undefined) target = null;
    if (target !== null && typeof target !== 'string') return { ok: false, reason: 'invalid-step-target' };
    items.push({ actionId, question, target });
  }
  return { ok: true, items };
}

function samePlan(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index].actionId !== right[index].actionId) return false;
    if (left[index].question !== right[index].question) return false;
    if (left[index].target !== right[index].target) return false;
  }
  return true;
}

function sameActionSequence(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index].actionId !== right[index].actionId) return false;
  }
  return true;
}

export function createPlanSnapshot(plan) {
  const normalized = normalizePlan(plan);
  if (!normalized.ok) return normalized;
  return { ok: true, items: copyPlanItems(normalized.items) };
}

function snapshotItemsOf(snapshot) {
  if (Array.isArray(snapshot)) return snapshot;
  if (isObject(snapshot) && Array.isArray(snapshot.items)) return snapshot.items;
  return null;
}

export function checkRevision(snapshot, revisedPlan, active = true) {
  const snapshotItems = snapshotItemsOf(snapshot);
  const snap = normalizePlan(snapshotItems);
  if (!snap.ok) return { allowed: false, reason: 'invalid-snapshot' };
  const revised = normalizePlan(revisedPlan);
  if (!revised.ok) return { allowed: false, reason: revised.reason };
  const unchanged = samePlan(snap.items, revised.items);
  if (!active) {
    return {
      allowed: true,
      changed: !unchanged,
      enforced: false,
      items: copyPlanItems(revised.items)
    };
  }
  if (unchanged) {
    return {
      allowed: true,
      changed: false,
      enforced: true,
      items: copyPlanItems(snap.items)
    };
  }
  if (!sameActionSequence(snap.items, revised.items)) {
    return {
      allowed: false,
      changed: true,
      enforced: true,
      reason: 'plan-lock:action-identity-or-order',
      items: copyPlanItems(snap.items)
    };
  }
  return {
    allowed: false,
    changed: true,
    enforced: true,
    reason: 'plan-lock:plan-item-change',
    items: copyPlanItems(snap.items)
  };
}

export function checkStep(snapshot, step, completedCount, active = true) {
  const snapshotItems = snapshotItemsOf(snapshot);
  const snap = normalizePlan(snapshotItems);
  if (!snap.ok) return { ok: false, reason: 'invalid-snapshot' };
  if (!isObject(step)) return { ok: false, reason: 'invalid-step' };
  if (!Number.isInteger(step.index) || typeof step.actionId !== 'string' || step.actionId.length === 0) {
    return { ok: false, reason: 'invalid-step' };
  }
  if (!active) {
    return { ok: true, enforced: false, index: step.index, actionId: step.actionId };
  }
  if (!Number.isInteger(completedCount)) return { ok: false, reason: 'invalid-completed-count' };
  if (step.index !== completedCount) {
    return { ok: false, reason: 'plan-lock:out-of-order', expectedIndex: completedCount, actualIndex: step.index };
  }
  if (step.index < 0 || step.index >= snap.items.length) return { ok: false, reason: 'step-out-of-range' };
  const expectedAction = snap.items[step.index].actionId;
  if (expectedAction !== step.actionId) {
    return { ok: false, reason: 'plan-lock:action-mismatch', expectedAction, actualAction: step.actionId };
  }
  return { ok: true, enforced: true, index: step.index, actionId: step.actionId, expectedAction };
}

export function conditionStep(snapshot, index, priorEvidence, completedCount, active = true) {
  const snapshotItems = snapshotItemsOf(snapshot);
  const snap = normalizePlan(snapshotItems);
  if (!snap.ok) return { ok: false, reason: 'invalid-snapshot' };
  if (!Number.isInteger(index) || index < 0 || index >= snap.items.length) {
    return { ok: false, reason: 'step-out-of-range' };
  }
  if (!Array.isArray(priorEvidence)) return { ok: false, reason: 'invalid-prior-evidence' };
  if (active) {
    if (!Number.isInteger(completedCount)) return { ok: false, reason: 'invalid-completed-count' };
    if (index !== completedCount) {
      return { ok: false, reason: 'plan-lock:out-of-order', expectedIndex: completedCount, actualIndex: index };
    }
  }
  let prior;
  try {
    prior = cloneJson(priorEvidence);
  } catch (_error) {
    return { ok: false, reason: 'invalid-prior-evidence' };
  }
  return {
    ok: true,
    enforced: active,
    step: copyPlanItem(snap.items[index]),
    conditioning: { priorEvidence: prior }
  };
}

function readFlag(config, key, fallback) {
  const value = config === null || config === undefined ? undefined : config[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new TypeError('config.' + key + ' must be a boolean');
  return value;
}

export function apply(ctx, config = {}) {
  const enableRouteBranch = readFlag(config, 'enableRouteBranch', true);
  const enablePlanLock = readFlag(config, 'enablePlanLock', true);
  const sessions = new Map();

  function validSessionId(sessionId) {
    return typeof sessionId === 'string' && sessionId.length > 0;
  }

  function stateFor(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { dispatch: null, plan: null, evidence: [] };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function clearSession(sessionId) {
    sessions.delete(sessionId);
  }

  const service = {
    controls: Object.freeze({ routeBranch: enableRouteBranch, planLock: enablePlanLock }),

    submitInterpretation(sessionId, interpretation) {
      if (!validSessionId(sessionId)) return { ok: false, reason: 'invalid-session-id' };
      const branch = routeBranch(interpretation, enableRouteBranch);
      if (!branch.ok) return branch;
      const state = stateFor(sessionId);
      state.dispatch = cloneJson(branch.dispatch);
      return { ok: true, dispatch: cloneJson(branch.dispatch) };
    },

    getRoute(sessionId) {
      if (!validSessionId(sessionId)) return { ok: false, reason: 'invalid-session-id' };
      const state = sessions.get(sessionId);
      return { ok: true, dispatch: state && state.dispatch !== null ? cloneJson(state.dispatch) : null };
    },

    lockPlan(sessionId, plan) {
      if (!validSessionId(sessionId)) return { ok: false, reason: 'invalid-session-id' };
      const snapshot = createPlanSnapshot(plan);
      if (!snapshot.ok) return snapshot;
      const state = stateFor(sessionId);
      if (state.plan !== null && enablePlanLock) {
        return { ok: false, reason: 'plan-lock:already-locked' };
      }
      state.plan = copyPlanItems(snapshot.items);
      return { ok: true, plan: copyPlanItems(state.plan) };
    },

    getPlan(sessionId) {
      if (!validSessionId(sessionId)) return { ok: false, reason: 'invalid-session-id' };
      const state = sessions.get(sessionId);
      return { ok: true, plan: state && state.plan !== null ? copyPlanItems(state.plan) : null };
    },

    prepareStep(sessionId, index) {
      if (!validSessionId(sessionId)) return { ok: false, reason: 'invalid-session-id' };
      const state = sessions.get(sessionId);
      if (!state || state.plan === null) return { ok: false, reason: 'no-plan' };
      const conditioned = conditionStep(state.plan, index, state.evidence, state.evidence.length, enablePlanLock);
      if (!conditioned.ok) return conditioned;
      return {
        ok: true,
        index,
        step: conditioned.step,
        conditioning: conditioned.conditioning,
        controlApplied: enablePlanLock
      };
    },

    submitStep(sessionId, step) {
      if (!validSessionId(sessionId)) return { ok: false, reason: 'invalid-session-id' };
      const state = sessions.get(sessionId);
      if (!state || state.plan === null) return { ok: false, reason: 'no-plan' };
      if (!isObject(step) || step.observation === undefined) return { ok: false, reason: 'invalid-step' };
      const checked = checkStep(state.plan, step, state.evidence.length, enablePlanLock);
      if (!checked.ok) return checked;
      let observation;
      let status = null;
      try {
        observation = cloneJson(step.observation);
        if (step.status !== undefined) status = cloneJson(step.status);
      } catch (_error) {
        return { ok: false, reason: 'non-json-step' };
      }
      const record = { index: step.index, actionId: step.actionId, observation, status };
      state.evidence.push(record);
      return { ok: true, record: cloneJson(record), nextIndex: state.evidence.length };
    },

    requestRevision(sessionId, revisedPlan) {
      if (!validSessionId(sessionId)) return { allowed: false, reason: 'invalid-session-id' };
      const state = sessions.get(sessionId);
      if (!state || state.plan === null) return { allowed: false, reason: 'no-plan' };
      const decision = checkRevision(state.plan, revisedPlan, enablePlanLock);
      if (decision.allowed && decision.changed && !enablePlanLock) {
        state.plan = copyPlanItems(decision.items);
      }
      return decision;
    },

    resetSession(sessionId) {
      if (!validSessionId(sessionId)) return { ok: false, reason: 'invalid-session-id' };
      clearSession(sessionId);
      return { ok: true };
    }
  };

  ctx.provide(SERVICE_NAME, service);
  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string') return;
    if (event && event.type === 'turn/end') clearSession(session.id);
  }, { global: true });
  ctx.effect(() => () => { sessions.clear(); });
}
