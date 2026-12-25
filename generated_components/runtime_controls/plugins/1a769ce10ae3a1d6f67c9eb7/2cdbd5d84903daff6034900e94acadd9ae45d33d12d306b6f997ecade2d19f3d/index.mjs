// LOCKED: false
const NAME = 'med-feedback-threshold';
const INITIAL_THERESHOLD = 0.5;
const STEP = 0.001;
const MIN_T = 0;
const MAX_T = 1;

export const name = NAME;
export const inject = ['tools'];

const parseM = (raw) => {
  if (raw === true) return 1;
  if (raw === false) return 0;
  if (raw === 1 || raw === '1') return 1;
  if (raw === 0 || raw === '0') return 0;
  if (raw === 'modified' || raw === 'rejected' || raw === 'edited') return 1;
  if (raw === 'accepted' || raw === 'approved' || raw === 'unchanged') return 0;
  return null;
};

export function nextThreshold(theta, m) {
  const mk = parseM(m);
  if (mk === null) throw new Error('invalid feedback flag m: must be 0/1/accepted/modified');
  const base = Number.isFinite(theta) ? theta : INITIAL_THERESHOLD;
  const raw = base + STEP * (1 - 2 * mk);
  return Math.min(MAX_T, Math.max(MIN_T, raw));
}

export function resolveThresholdFromEvent(event) {
  const d = event?.data ?? event ?? {};
  if (!event || !d) return null;
  const kind = d.kind ?? d.type ?? d.eventKind ?? '';
  const isResolve = typeof kind === 'string' && /(approval|approve|escalat).*(resolv|resulved|resolution)/i.test(kind);
  const hasM = d.m !== undefined || d.modified_by_clinician !== undefined || d.clinician_modified !== undefined || d.reviewOutcome !== undefined;
  if (!isResolve && !hasM) return null;
  const rawM = d.m !== undefined ? d.m : (d.modified_by_clinician !== undefined ? d.modified_by_clinician : (d.clinician_modified !== undefined ? d.clinician_modified : d.reviewOutcome));
  const mk = parseM(rawM);
  if (mk === null) return null;
  return { m: mk };
}

export const medFeedback = {
  kind: 'evaluationFeedback',
  name: NAME,
};

export function apply(ctx, config = {}) {
  const state = new Map();
  const getState = (sid) => {
    if (!state.has(sid)) state.set(sid, { theta: INITIAL_THERESHOLD, updates: [] });
    return state.get(sid);
  };
  const sessionId = (event) => event?.session?.id ?? event?.sessionId ?? event?.data?.sessionId ?? 'default';

  const feedbackService = {
    name: NAME,
    getThreshold: (sid = 'default') => getState(sid).theta,
    setThreshold: (sid, value) => {
      const v = Math.min(MAX_T, Math.max(MIN_T, Number.isFinite(value) ? value : INITIAL_THERESHOLD));
      getState(sid).theta = v;
      return v;
    },
    recordFeedback: (sid, m) => {
      const st = getState(sid);
      const old = st.theta;
      st.theta = nextThreshold(old, m);
      st.updates.push({ from: old, to: st.theta, m: parseM(m), at: Date.now() });
      if (st.updates.length > 64) st.updates.shift();
      return st.theta;
    },
  };
  ctx.provide('medFeedback', feedbackService);

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    const res = resolveThresholdFromEvent(event);
    if (!res) return;
    const sid = sessionId({ session, event });
    feedbackService.recordFeedback(sid, res.m);
  });

  ctx.effect(() => () => { state.clear(); });

  ctx.tools.register({
    name: 'medFeedbackThreshold',
    description: 'Read or set the clinician-feedback calibration threshold θP for a session. Returns {sessionId, theta}. Call with action=feedback to apply clinician feedback (m=1 modified, m=0 accepted).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'get | set | feedback' },
        sessionId: { type: 'string', description: 'session identifier (optional, default "default")' },
        theta: { type: 'number', description: 'explicit threshold value for action=set (clamped 0..1)' },
        m: { type: 'number', description: 'feedback flag: 1 if clinician modified the decision, 0 otherwise' },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const action = String(args?.action ?? '').toLowerCase();
      const sid = args?.sessionId ?? 'default';
      if (action === 'get') {
        return { sessionId: sid, theta: feedbackService.getThreshold(sid) };
      }
      if (action === 'set') {
        if (typeof args?.theta !== 'number' || !Number.isFinite(args.theta)) {
          throw new Error('theta must be a finite number');
        }
        return { sessionId: sid, theta: feedbackService.setThreshold(sid, args.theta) };
      }
      if (action === 'feedback') {
        const t = feedbackService.recordFeedback(sid, args?.m);
        return { sessionId: sid, theta: t, m: parseM(args?.m) };
      }
      throw new Error('unknown action: ' + action);
    },
  });
}
