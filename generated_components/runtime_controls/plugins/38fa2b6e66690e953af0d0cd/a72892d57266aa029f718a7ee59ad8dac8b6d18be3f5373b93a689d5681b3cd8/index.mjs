// LOCKED: false
import { setImmediate as setTimeoutImmediate } from 'node:timers';
export const name = 'med-gate-permissions';
export const inject = ['tools'];
export const DEFAULT_THRESHOLD = 0.5;
export const MAX_THRESHOLD = 1;
export const MIN_THRESHOLD = 0;
export const MIN_THRESHOLD_SOURCE = 'config';

export function clampThreshold(v, fallback = DEFAULT_THRESHOLD) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, MIN_THRESHOLD), MAX_THRESHOLD);
}

function hasOwnProperty(obj, key) {
  if (typeof Object.hasOwn === 'function') return Object.hasOwn(obj, key);
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function decideGate(input) {
  if (!input || typeof input !== 'object') return { status: 'rejected', reason: 'invalid-input' };
  const u = Number(input.uncertainty ?? input.uncertanity);
  if (!Number.isFinite(u)) return { status: 'rejected', reason: 'missing-uncertainty' };
  const th = clampThreshold(input.threshold);
  const chain = Array.isArray(input.chain) ? input.chain : [];
  const prelim = input.prelim;
  if (u <= th) {
    return { status: 'pass', final: prelim, recommendationOnly: true, fromApproval: false, threshold: th };
  }
  return { status: 'pending-approval', prelim, chain, threshold: th, uncertainty: u };
}
export { decideGate, decideGate as decigeGate };

function applyApproval(gate, approval) {
  if (!approval || typeof approval !== 'object') return { status: 'rejected', reason: 'missing-approval' };
  const overridden = approval.override === true || approval.overriden === true;
  const approved = approval.approved === true || approval.decision === 'approved' || overridden;
  if (!approved && !overridden) return { status: 'rejected', reason: 'approval-denied' };
  return {
    status: 'pass',
    final: hasOwnProperty(approval, 'doctorDecision') ? approval.doctorDecision : gate.prelim,
    recommendationOnly: true,
    fromApproval: true,
    overridden: overridden,
    threshold: gate.threshold,
  };
}
export { applyApproval };

export function deriveSharedState(states, sessionId, config) {
  const key = String(sessionId ?? 'default');
  let st = states.get(key);
  if (!st || typeof st !== 'object') {
    const initial = typeof st === 'number' ? st : clampThreshold(config?.threshold, DEFAULT_THRESHOLD);
    st = { threshold: initial, approvals: 0, passes: 0, rejections: 0 };
    states.set(key, st);
  }
  return st;
}

export function calibrateThreshold(st, outcome) {
  if (!st || !outcome) return st;
  if (outcome.status === 'pending-approval') {
    st.threshold = clampThreshold(st.threshold * 1.01, st.threshold);
  } else if (outcome.status === 'pass' && outcome.fromApproval) {
    st.threshold = clampThreshold(st.threshold * 0.99, st.threshold);
  }
  return st;
}

let thresholdState = new Map();

export function getThreshold(sessionId, states = thresholdState) {
  const st = states.get(String(sessionId ?? 'default'));
  if (st && typeof st === 'object') return st.threshold;
  if (typeof st === 'number') return st;
  return DEFAULT_THRESHOLD;
}

export function setThreshold(sessionId, value, states = thresholdState) {
  const v = Number(value);
  if (!Number.isFinite(v) || v < MIN_THRESHOLD || v > MAX_THRESHOLD) return false;
  const key = String(sessionId ?? 'default');
  const st = states.get(key);
  states.set(key, { threshold: v, approvals: st?.approvals ?? 0, passes: st?.passes ?? 0, rejections: st?.rejections ?? 0 });
  return true;
}

function resolveSession(exec) {
  const s = exec?.agent?.session;
  return s?.id ? String(s.id) : 'default';
}

function makeTool(ctx, initialThreshold) {
  return {
    name: 'medGate_taskDecision',
    description: 'Submit a candidate clinical decision with its reasoning chain and uncertainty score; the gate passes it or routes it to clinician approval based on the threshold.',
    parameters: {
      type: 'object',
      properties: {
        prelim: { type: 'string', description: 'Candidate preliminary decision Dprelim.' },
        chain: { type: 'array', items: { type: 'string' }, description: 'Reasoning chain R.' },
        uncertainty: { type: 'number', description: 'Uncertainty score U(Dprelim).' },
      },
      required: ['prelim', 'chain', 'uncertainty'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sid = resolveSession(exec);
      const st = deriveSharedState(thresholdState, sid, { threshold: initialThreshold });
      const unc = args.uncertainty ?? args.uncertanity;
      const gate = decideGate({ prelim: args.prelim, chain: args.chain, uncertainty: unc, threshold: st.threshold });
      if (gate.status !== 'pending-approval') {
        if (gate.status === 'pass') st.passes++;
        return { ...gate, sessionId: sid };
      }
      st.approvals++;
      let approver;
      try {
        approver = ctx.reflect?.get?.('userApproval');
      } catch (e) {
        approver = undefined;
      }
      if (!approver || typeof approver.request !== 'function') {
        return { ...gate, pending: true, reason: 'approval-unavailable', sessionId: sid };
      }
      let response;
      try {
        response = await approver.request({ session: exec?.agent?.session, dialo: 'kernel', purpose: 'clinical-clinician-review', context: { prelim: args.prelim, chain: args.chain, uncertainty: gate.uncertainty, threshold: gate.threshold } });
      } catch (e) {
        return { status: 'rejected', reason: 'approval-service-error', detail: String(e?.message ?? e), sessionId: sid };
      }
      const out = applyApproval(gate, response);
      if (out.status === 'rejected') {
        st.rejections++;
        return { ...out, sessionId: sid };
      }
      if (out.status === 'pass' && out.fromApproval) {
        st.threshold = clampThreshold(st.threshold * 0.99, st.threshold);
      }
      return { ...out, sessionId: sid };
    },
  };
}

export function apply(ctx, config = {}) {
  const initialThreshold = clampThreshold(config?.threshold, DEFAULT_THRESHOLD);
  thresholdState = new Map();
  const tool = makeTool(ctx, initialThreshold);
  ctx.tools.register(tool);
  const setThrTool = {
    name: 'medGate_setThreshold',
    description: 'Set the uncertainty threshold thetaP for the current session.',
    parameters: {
      type: 'object',
      properties: { threshold: { type: 'number' }, sessionId: { type: 'string' } },
      required: ['threshold'],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const sid = args.sessionId ?? resolveSession(exec);
      const ok = setThreshold(sid, args.threshold);
      return { updated: ok, threshold: ok ? getThreshold(sid) : null };
    },
  };
  ctx.tools.register(setThrTool);
  ctx.effect(() => { thresholdState.clear(); return () => thresholdState.clear(); });
  return undefined;
}
