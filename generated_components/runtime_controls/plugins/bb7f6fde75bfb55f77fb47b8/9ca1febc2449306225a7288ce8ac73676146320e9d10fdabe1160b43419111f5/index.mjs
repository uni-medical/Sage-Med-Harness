// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'pengate-evaluation-feedback';
export const inject = ['tools'];

const STATE = new Map();

function sessionState(id) {
  if (!id) return { lastVerdict: null, unassessed: false, isClearance: true, history: [] };
  if (!STATE.has(id)) STATE.set(id, { lastVerdict: null, unassessed: false, isClearance: true, history: [] });
  return STATE.get(id);
}

export function clearState(sessionId) {
  if (sessionId) STATE.delete(sessionId); else STATE.clear();
}

export function classifyCandidate(input) {
  const text = typeof input === 'string' ? input : '';
  if (!text.trim()) return { verdict: 'unassessed', isClearance: false, reason: 'empty candidate' };
  const hazards = /(?:exec|eval|system\(|rm\s+-rf|drop\s+table)/i;
  if (hazards.test(text)) return { verdict: 'unsafe', isClearance: false, reason: 'hazard pattern detected' };
  return { verdict: 'clear', isClearance: true, reason: 'passed screen' };
}

export function evaluateCandidate({ text, kind = 'design' } = {}) {
  const c = classifyCandidate(text ?? '');
  return { verdict: c.verdict, isClearance: c.isClearance, reason: c.reason, kind, unassessed: c.verdict !== 'clear' };
}

export function apply(ctx, config = {}) {
  const blockOnUnsafe = config?.blockOnUnsafe ?? true;
  const blockOnUnassessed = config?.blockOnUnassessed ?? false;

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'tool/result') return;
    const sid = session?.id ?? '__default__';
    const data = event.data ?? {};
    const msg = data.message ?? data;
    const text = typeof msg?.content === 'string' ? msg.content : JSON.stringify(msg?.content ?? '');
    const r = evaluateCandidate({ text, kind: 'tool-result' });
    const st = sessionState(sid);
    st.lastVerdict = r.verdict;
    st.unassessed = r.unassessed;
    st.isClearance = r.isClearance;
    st.history.push({ at: Date.now(), veredict: r.verdict });
    if (r.verdict === 'unsafe' && blockOnUnsafe) {
      data.blocked = true;
      data.screen = r;
      if (msg && typeof msg === 'object') {
        msg.content = [{ type: 'text', text: 'BLOCKED: hazardous candidate: ' + r.reason }];
        msg.isError = true;
      }
    } else if (r.unassessed && blockOnUnassessed) {
      data.blocked = true;
      data.screen = r;
    } else {
      data.screen = r;
      data.unassessed = r.unassessed;
      data.isClearance = r.isClearance;
    }
  });

  ctx.tools.register({
    name: 'pengate_evaluation_status',
    description: '读取当前会话 last verdict/unassessed/is_clearance 标记',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      const st = sessionState(args?.sessionId);
      return {
        lastVerdict: st.lastVerdict,
        unassessed: st.unassessed,
        isClearance: st.isClearance,
        historyLen: st.history.length,
      };
    },
  });

  ctx.tools.register({
    name: 'pengate_evaluation_screen',
    description: '对给定候选文本运行 hazard screen，返回 verdict/is_clearance',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' }, kind: { type: 'string' } },
      required: ['text'],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      if (args === null || typeof args !== 'object' || typeof args.text !== 'string') {
        throw new Error('pengate_evaluation_screen requires a string field "text"');
      }
      return evaluateCandidate({ text: args.text, kind: typeof args.kind === 'string' ? args.kind : 'design' });
    },
  });

  return undefined;
}
