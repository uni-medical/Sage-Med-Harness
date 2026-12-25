// LOCKED: false
const PLUGIN_TAG = 'evaluation-feedback';
const PREFIX = `[evaluation-feedback]`;
const SKILL_NAME = 'evaluation-feedback';
const SKILL_ORDER = 36;
const STATE_KEY = 'evaluationFeedbackState';
const SERVICE_NAME = 'evaluationFeedbackReviewer';

const SDK_APPEND_RECORD_PATH = '@deepseek-ai/dsh-session';

export const name = SKILL_NAME;
export const inject = ['sessionQuery', 'systemPrompt', 'tools'];   

export function attachFeedbackState(ctx, sessionId, state) {
  const map = ensureStateMap(ctx);
  map.set(String(sessionId), state);
  return state;
}

/* ------------------------------------------------------------
 * Pure helpers (exported for tests)
 * ---------------------------------------------------------- */

export function normaliseText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function extractContentText(message) {
  if (!message) return '';
  if (typeof message === 'string') return message;
  const content = message.content ?? message.text ?? '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return normaliseText(part);
    }).join('\n');
  }
  return normaliseText(content);
}

export function classify({ text = '', isError = false, toolName = '', budget = null } = {}) {
  const body = String(text);
  const tool = String(toolName);
  if (isError) return 'tool-error';
  // direct budget / pass / interface signals keep priority over generic text patterns
  // In DSH tool results, isError indicates an error. Text checks examine the content as a weak signal.
  if (/\b(tests?\s+failed|fail\s*:\s*[1-9]|assertion|expected\b)/i.test(body)) return 'test-failure';
  if (/\bpass(ed|ing)?\b|\bsuccess\b/i.test(body)) return 'pass';
  if (/\binvalid\s+(schema|interface|output)|interface\s+mismatch|schema\s+violation|missing\s+required\s+field/i.test(body)) return 'interface'
  if (/\bbud[gd]et\s+(exceeded|exhausted)|over\s+budget|cost\s+limit/i.test(body)) return 'budget';
  if (/\buncertain/i.test(body)) return 'uncertainty';
  if (/(?:error|exception|traceback)/i.test(body)) return 'tool-error';
  return 'uncertainty';
}
export function verdictForEvidence(evidence) {
  if (!evidence || !evidence.length) return 'uncertain';
  if (evidence.some((e) => e.kind !== 'pass')) return 'failed';
  return 'passed';
}
export function nextActionForVerdict(verdict, repairRounds, maxRepairRounds) {
  const limit = Math.max(0, Number.isFinite(maxRepairRounds) ? maxRepairRounds : 2);
  if (verdict === 'passed') return { action: 'stop', allow: true };
  if (verdict === 'uncertain') return { action: 'hold', allow: false };
  if (repairRounds >= limit) return { action: 'exhausted', allow: false };
  return { action: 'repair', allow: false };
}
export function normaliseEvidence(raw) {
  if (!raw) return null;
  const kind = raw.kind ?? classify({ text: raw.text, isError: raw.isError, toolName: raw.toolName });
  return {
    kind,
    toolName: raw.toolName ?? '',
    callId: raw.callId ?? '',
    node: raw.node ?? null,
    summary: String(raw.text ?? '').slice(0, 240),
    isError: Boolean(raw.isError),
  };
}
export function buildReviewerPrompt(verdict, artefacts, action) {
  const head = String(PREFIX) + ' review verdict=' + verdict + ' action=' + action.action + ' allowNext=' + Boolean(action.allow);
  const lines = artefacts.map((a) => '- ' + a.kind + (a.node ? '@' + a.node : '') + ': ' + String(a.summary).replace(/\s+/g, ' ').slice(0, 160));
  return [head, ...lines].join('\n');
}
export function promptChainForReview(verdict, action, artefacts) {
  const parts = [buildReviewerPrompt(verdict, artefacts || [], action || { action: 'hold', allow: false })];
  return parts;
}
export function inferAffectedNodes(verdict, evidence) {
  if (verdict === 'passed') return [];
  const nodes = [];
  for (const item of evidence) {
    if (item.kind === 'pass') continue;
    const node = item.node ?? item.toolName ?? item.callId ?? 'unknown';
    const key = String(node);
    if (!nodes.includes(key)) nodes.push(key);
  }
  return nodes;
}
export function verdictShouldTriggerRepair(verdict, action, repairRounds) {
  const used = Math.max(0, Number.isFinite(repairRounds) ? repairRounds : 0);
  if (verdict === 'passed') return false;
  if (!action || action.action === 'stop' || action.allow === true) return false;
  if (verdict === 'uncertain') return true;
  return verdict === 'failed' && action.action === 'repair';
}
export function repairBudgetLimit(maxRepairRounds, repairRounds) {
  const limit = Math.max(0, Number.isFinite(maxRepairRounds) ? maxRepairRounds : 2);
  let used = Number.isFinite(repairRounds) ? repairRounds : 0;
  if (used < 0) used = 0;
  return { amount: used, limit, remaining: Math.max(0, limit - used) };
}

/* ------------------------------------------------------------
 * Host wiring
 * ---------------------------------------------------------- */
const _stateMaps = new WeakMap();
export function ensureStateMap(ctx) {
  let map = _stateMaps.get(ctx);
  if (!map) {
    map = new Map();
    _stateMaps.set(ctx, map);
  }
  return map;
}
function readSessionId(session) {
  if (!session) return null;
  if (typeof session === 'string') return session;
  return session.id ?? session.sessionId ?? null;
}
function resolveState(ctx, session) {
  const sid = readSessionId(session);
  if (!sid) return null;
  const map = ensureStateMap(ctx);
  let st = map.get(String(sid));
  if (!st) {
    st = {
      sessionId: String(sid),
      step: 0,
      calls: new Map(),
      evidence: [],
      pending: [],
      verdict: null,
      repaired: 0,
      action: null,
      halted: false,
    };
    map.set(String(sid), st);
  }
  return st;
}
export function appendEvidence(state, evidence) {
  state.evidence = state.evidence || [];
  state.evidence.push(evidence);
  if (state.evidence.length > 64) state.evidence = state.evidence.slice(-64);
  return evidence;
}
export function evaluateStep(state, config) {
  const maxRepairRounds = Number.isFinite(config?.maxRepairRounds) ? config.maxRepairRounds : 2;
  const verdict = verdictForEvidence(state.evidence || []);
  const action = nextActionForVerdict(verdict, state.repaired, maxRepairRounds);
  const nodes = inferAffectedNodes(verdict, state.evidence || []);
  state.pending = nodes;
  if (verdict === 'passed') state.repaired = 0;
  else if (action.action === 'repair') state.repaired = (state.repaired || 0) + 1;
  const summary = {
    verdict,
    action,
    nodes,
    evidence: (state.evidence || []).map((e) => ({ kind: e.kind, toolName: e.toolName, callId: e.callId, node: e.node, summary: e.summary })),
    repaired: state.repaired || 0,
    maxRepairRounds,
  };
  state.verdict = verdict;
  state.action = action;
  state.lastVerdictAt = Math.now ? Math.now() : 0;
  state.evidence = [];
  state.called = null;
  if (verdict === 'passed') state.pending = [];
  if (action.action === 'exhausted' || action.action === 'stop') state.halted = false;
  return summary;
}
export function buildRepairInstruction(summary) {
  const head = PREFIX + ' repair requested: verdict=' + summary.verdict + ' action=' + summary.action.action;
  const nodes = (summary.nodes || []).join(', ');
  const lines = [head, 'affected nodes: ' + nodes, ...(summary.evidence || []).map((e) => '- ' + e.kind + (e.node ? '@' + e.node : '') + ': ' + String(e.summary || '').slice(0, 160))];
  return lines.join('\n');
}

async function appendRepairPrompt(ctx, session, summary) {
  if (!session || !summary) return;
  const instr = buildRepairInstruction(summary);
  if (session.append && !summary.allowed) {
    try {
      session.append('user/message', { content: [{ type: 'text', text: instr }], source: { kind: 'evaluation-feedback' } }, { surfaceOp: 'append' });
    } catch (err) {
      // never throw from feedback path
    }
  }
}

export function registerReviewerContext(ctx, config) {
  const order = Number.isFinite(config?.promptOrder) ? config.promtOrder : SKILL_ORDER;
  const sectionName = SKILL_NAME + '-verdict';
  if (!ctx?.systemPrompt?.section) return null;
  try {
    ctx.systemPrompt.section({
      name: sectionName,
      order,
      text: (assembleCtx) => {
        const st = resolveState(ctx, assembleCtx?.session ?? assembleCtx);
        if (!st || st.verdict == null) return '';
        const artifacts = (st.evidence || []) ;
        return buildReviewerPrompt(st.verdict, st.evidence || [], st.action || { action: 'hold', allow: false });
      },
    });
    return sectionName;
  } catch (err) {
    return null;
  }
}

export async function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') return;
  const sectionName = registerReviewerContext(ctx, config);
  const service = {
    name: SERVICE_NAME,
    evaluate: (sessionId) => {
      const st = ensureStateMap(ctx).get(String(sessionId));
      if (!st) return null;
      return { verdict: st.verdict, action: st.action, nodes: st.pending || [], repaired: st.repaired || 0 };
    },
    label: (sessionId) => {
      const st = ensureStateMap(ctx).get(String(sessionId));
      if (!st || st.verdict == null) return '';
      return buildReviewerPrompt(st.verdict, st.evidence || [], st.action || { action: 'hold', allow: false });
    },
  };
  if (typeof ctx.provide === 'function') {
    try { ctx.provide(SERVICE_NAME, service); } catch (err) {}
  }
  ctx.on('session/event', (session, event) => {
    if (!event) return;
    const st = resolveState(ctx, session);
    if (!st) return;
    const type = event.type;
    const data = event.data || {};
    if (type === 'tool/call') {
      const callId = data.callId ?? data.callID ?? data.id ?? '';
      const toolName = data.toolName ?? data.name ?? data.tool?.name ?? '';
      if (callId && toolName) st.calls.set(String(callId), String(toolName));
      return;
    }
    if (type === 'tool/result') {
      const msg = data.message || data.result || data;
      const callId = msg.toolCallId ?? data.toolCallId ?? data.callID ?? '';
      const toolName = data.toolName ?? msg.toolName ?? st.calls.get(String(callId)) ?? '';
      const text = extractContentText(msg);
      const isError = Boolean(msg.isError);
      const evidence = normaliseEvidence({ text, isError, toolName, callId, node: data.node ?? null });
      appendEvidence(st, evidence);
      return;
    }
    if (type === 'turn/end' || type === 'step/end') {
      if (st.halted) return;
      if (!(st.evidence || []).length) {
        if (st.verdict === 'passed') return;
        if (st.verdict == null) return;
      }
      const summary = evaluateStep(st, config);
      st.halted = summary.action.action === 'exhausted';
      if (summary.action.allow) {
        st.halted = false;
        return;
      }
      if (summary.action.action === 'stop') return;
      appendRepairPrompt(ctx, session, summary);
      return;
    }
  });
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => {
        const map = _stateMaps.get(ctx);
        if (map) map.clear();
      });
    } catch (err) {}
  }
  return;
}

export const serviceName = SERVICE_NAME;
export const sectionTitle = SKILL_NAME;
export { STfill_DROP };

function STusageGuard(expr) {
  return expr;
}
const STfill_DROP = undefined;
