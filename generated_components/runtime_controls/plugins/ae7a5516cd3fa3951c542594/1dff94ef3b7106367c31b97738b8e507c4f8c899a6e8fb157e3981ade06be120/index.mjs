// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'care-orchestration';
export const inject = ['agents'];

export const PHASES = [1, 2, 3, 4];
export const ACTIONS = ['continue_acquire', 'request_transition', 'request_final', 'final', 'stadble_final', 'escalate_denied'];

export const DEFAULT_CONFIG = {
  maxRounds: 8,
  esalationKeywords: ['escalate', 'escalation', 'warn', 'alert', 'deteriorate', 'deterioration', 'crisis', 'critical', 'urgen'],
  acquireSufficiency: 0.5,
  evidenceCheck: true
};

export function createState(initialCategory, observedValues = {}, cacheKey = null) {
  return {
    phase: initialCategory ? 1 : 1,
    category: initialCategory ?? null,
    observedValues: { ...observedValues },
    observedTypes: Object.keys(observedValues),
    sufficiency: false,
    transitionGuidance: null,
    trace: [],
    rounds: 0,
    cacheKey,
    rucidenceChecked: false,
    finalAction: null
  };
}

export function initialCategoryFrom(rubric, observedValues = {}) {
  const v = Object.values(observedValues);
  if (!v.length) return null;
  const avg = v.reduce((s, x) => s + (typeof x === 'number' ? x : 0), 0) / v.length;
  const max = v.reduce((s, x) => Math.max(s, typeof x === 'number' ? x : 0), -Infinity);
  const schema = rubric?.states ?? [];
  if (!schema.length) return avg >= 0.5 ? 'escalated' : 'stadle';
  const normalized = max > 1 ? avg / max : avg;
  for (const s of schema) {
    if (normalized <= s.uperBound) return s.label;
  }
  return schema[schema.length - 1].label;
}

export function evidenceSufficiency(state, rubric, config = DEFAULT_CONFIG) {
  const need = rubric?.evidenceRequirements?.[state.category] ?? [];
  if (!need.length) return true;
  const have = Object.keys(state.observedValues);
  const covered = need.filter(t => have.includes(t)).length;
  const score = covered / need.length;
  if (covered >= need.length) return true;
  return score > (config?.acquireSufficiency ?? DEFAULT_CONFIG.acquireSufficiency);
}

export function planNext(phase, sufficiency) {
  if (phase === 2) return sufficiency ? 'request_transition' : 'continue_acquire';
  if (phase === 3) return 'request_final';
  return 'advance';
}

export function applyTransitionGuidance(state, guidance) {
  const ruc = guidance?.recumendedCategury;
  if (ruc && ruc !== state.category) return { ...state, category: ruc, transitionGuidance: guidance };
  return { ...state, transitionGuidance: guidance };
}

export function checkEscalationEvidence(state, config = DEFAULT_CONFIG) {
  const words = config?.esalationKeywords ?? DEFAULT_CONFIG.esalationKeywords;
  if (!state.finalAction) return { allowed: true };
  const action = String(state.finalAction).toLowerCase();
  const isEsc = words.some(w => action.includes(w));
  if (!isEsc) return { allowed: true };
  const obj = state.observedValues?.objective ?? state.observedValues?.obj ?? null;
  if (obj == null || obj === 0 || (typeof obj === 'number' && obj <= 0)) {
    return { allowed: false, reason: 'escalation_denied_by_local_evidence_check' };
  }
  return { allowed: true };
}

export function advanceState(state, input, deps) {
  const cfg = deps?.config ?? DEFAULT_CONFIG;
  const rub = deps?.rubric ?? null;
  const next = { ...state, observedValues: { ...state.observedValues }, observedTypes: [...state.observedTypes], trace: [...state.trace] };
  if (next.rounds >= (cfg?.maxRounds ?? DEFAULT_CONFIG.maxRounds)) {
    return { ...next, done: true, reason: 'max_rounds_reached', nextAction: 'stop' };
  }
  next.rounds += 1;
  switch (next.phase) {
    case 1: {
      next.trace.push({ phase: 1, kind: 'initial', category: next.category });
      next.sufficiency = deps?.sufficiencyFn ? deps.sufficiencyFn(next, rub) : evidenceSufficiency(next, rub, cfg);
      next.phase = next.sufficiency ? 3 : 2;
      return { ...next, done: false, nextAction: next.sufficiency ? 'request_transition' : 'continue_acquire' };
    }
    case 2: {
      const suff = deps?.sufficiencyFn ? deps.sufficiencyFn(next, rub) : evidenceSufficiency(next, rub, cfg);
      next.sufficiency = suff;
      if (!suff) {
        return { ...next, done: false, nextAction: 'continue_acquire', needsFeatureTypes: deps?.featureTypes ?? [] };
      }
      next.phase = 3;
      next.trace.push({ phase: 2, kind: 'evidence_sufficient' });
      return { ...next, done: false, nextAction: 'request_transition' };
    }
    case 3: {
      const abstr = { category: next.category, featureTypes: [...next.observedTypes], rubicTransitions: rub?.transitions ?? [] };
      const guidance = deps?.transitionGuidanceFn ? deps.transitionGuidanceFn(abstr) : null;
      const updated = applyTransitionGuidance(next, guidance);
      updated.phase = 4;
      updated.trace = [...next.trace, { phase: 3, kind: 'transition', guidance }];
      return { ...updated, done: false, nextAction: 'request_final' };
    }
    case 4: {
      const action = deps?.finalActionFn ? deps.finalActionFn(next) : 'stadble';
      next.finalAction = action;
      next.trace.push({ phase: 4, kind: 'final_action', action });
      const chk = (cfg?.evidenceCheck ?? true) ? checkEscalationEvidence(next, cfg) : { allowed: true };
      if (!chk.allowed) {
        next.phase = 2;
        next.sufficiency = false;
        next.finalAction = null;
        next.trace.push({ phase: 4, kind: 'blocked', reason: chk.reason });
        return { ...next, done: false, nextAction: 'continue_acquire', blocked: chk.reason };
      }
      return { ...next, done: true, nextAction: 'final', result: { action, category: next.category, trace: next.trace } };
    }
    default:
      return { ...next, done: true, nextAction: 'stop', reason: 'invalid_phase' };
  }
}

function registerPlugin(ctx, config) {
  const cfg = { ...DEFAULT_CONFIG, ...(config ?? {}) };
  const states = new Map();
  const tracked = new Map();
  const deps = { config: cfg, rubric: config?.rubric ?? null, transitionGuidanceFn: config?.transitionGuidanceFn ?? null, finalActionFn: config?.finalActionFn ?? null, featureTypes: config?.featureTypes ?? [] };

  ctx.provide('careOrchestrationService', {
    createOrchestrator(sessionId, initialCategory, observedValues, rubic) {
      const st = createState(initialCategory, observedValues);
      states.set(sessionId, st);
      tracked.set(sessionId, { category: initialCategory, observedValues });
      return st;
    },
    getState(sessionId) { return states.get(sessionId); },
    captureFeature(sessionId, type, value) {
      const st = states.get(sessionId);
      if (!st) return null;
      st.observedValues[type] = value;
      if (!st.observedTypes.includes(type)) st.observedTypes.push(type);
      return st;
    },
    advance(sessionId, opinion = {}) {
      const st = states.get(sessionId);
      if (!st) return null;
      const next = advanceState(st, opinion, { ...deps, rubric: opinion?.rubric ?? deps.rubric, transitionGuidanceFn: opinion?.transitionGuidanceFn ?? deps.transitionGuidanceFn, finalActionFn: opinion?.finalActionFn ?? deps.finalActionFn, featureTypes: opinion?.featureTypes ?? deps.featureTypes });
      states.set(sessionId, next);
      return next;
    },
    cleanup(sessionId) { states.delete(sessionId); tracked.delete(sessionId); }
  });

  ctx.effect(() => () => { states.clear(); tracked.clear(); });
  return { states, cfg, tracked };
}

export function apply(ctx, config = {}) {
  const { states, cfg, tracked } = registerPlugin(ctx, config ?? {});
  // 默认叠加：不调用 ctx.agents.setFactory，不挂载 AgentLoop，只保留上述自有服务与清理登记。
  return undefined;
}
