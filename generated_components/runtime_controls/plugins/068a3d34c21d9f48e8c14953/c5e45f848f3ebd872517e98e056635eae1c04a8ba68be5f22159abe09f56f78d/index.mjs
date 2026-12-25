// LOCKED: false
import crypto from 'node:crypto';

export const name = 'clinicalagent-reflection-tooll';
export const inject = ['tools', 'systemPrompt'];

const DEFAULT_N = 2;
const VERIFIER_TOOL = 'reflectionVerifier';
const REF_URL = 'deepseek.example/reflection-tooll';
const MAX_EXPERIENCE_ENTRIES = 64;

/** Normalize a candidate or refined action to a comparable string. */
export function normalizeAction(action) {
  if (action === null || action === undefined) return '';
  if (typeof action === 'string') return action.trim();
  if (typeof action === 'object') {
    if (typeof action.action === 'string') return action.action.trim();
    if (typeof action.name === 'string') return action.name.trim();
  }
  return String(action).trim();
}

/** Action type key used to index tool-wise experience E(a). */
export function actionType(action) {
  if (action && typeof action === 'object' && typeof action.type === 'string' && action.type.length > 0) return action.type;
  const text = normalizeAction(action);
  const m = text.match(/^[a-zA-Z_][a-zA-Z_0-9]*/);
  return m ? m[0] : 'unknown';
}

/** Read the experience entry for one or more action types. */
export function expstFor(experience, action) {
  if (!experience || typeof experience !== 'object') return { entry: { action: null, success: 0, failure: 0 }, hasEntry: false };
  const types = Array.isArray(action) ? action : [actionType(action)];
  for (const t of types) {
    if (t && Object.prototype.hasOwnProperty.call(experience, t)) return { entry: experience[t], hasEntry: true };
  }
  return { entry: { action: null, success: 0, failure: 0 }, hasEntry: false };
}

/**
 * Step 1 of the原文 formula: initial action a0_i is generated without verifier.
 * Here the caller supplies it (simulating the base policy sample); this function
 * returns it unchanged, which makes the no-verifier baseline explicit.
 */
export function initialAction(candidates) {
  return Array.isArray(candidates) && candidates.length > 0 ? candidates[0] : '';
}

/** Build the verifier prompt (Eq. 7 inputs: c_i, a0:j-1_i, X, M(q), E(a0:j-1_i)). */
export function buildRefineMessage(history, task, memory, expst, maxStep) {
  const histText = history.map((h, i) => `a${i}=${normalizeAction(h)}`).join(' | ');
  const expText = expst.map((e) => JSON.stringify(e)).join(' | ');
  return `[reflection-verifier] task=${task || ''}; refineStep=${history.length - 1}/${maxStep}; history=${histText}; memory=${memory || ''}; expst=${expText}`;
}

/**
 * Choose the final action from a refinement or candidate list with upper bound n.
 * Candidate selection: arg max p_theta(a | ...) over the n candidates.
 * Iterative refinement collapses to the last distinct refinement result.
 */
export function chooseAction(style, actionList, preferences, n) {
  const bound = Number.isInteger(n) && n > 0 ? n : DEFAULT_N;
  const limited = actionList.slice(0, bound);
  if (limited.length === 0) return { action: '', chosenIndex: -1, earlyStoppedAt: -1 };
  if (style === 'candidate-selection') {
    let bestIdx = 0;
    let best = preferences && preferences.length > 0 ? preferences[0] : 0;
    for (let i = 1; i < limited.length; i++) {
      const p = preferences && preferences.length > i ? preferences[i] : 0;
      if (p > best) { best = p; bestIdx = i; }
    }
    return { action: normalizeAction(limited[bestIdx]), chosenIndex: bestIdx, earlyStoppedAt: -1 };
  }
  // iteratice refinement: first index whose action equals previous one triggers early stop.
  if (limited.length > 1) {
    for (let i = 1; i < limited.length; i++) {
      if (normalizeAction(limited[i]) === normalizeAction(limited[i - 1])) {
        return { action: normalizeAction(limited[i]), chosenIndex: i, earlyStoppedAt: i };
      }
    }
  }
  return { action: normalizeAction(limited[limited.length - 1]), chosenIndex: limited.length - 1, earlyStoppedAt: -1 };
}

/**
 * Evaluate one tool result and update the tool-wise experience E for that action type.
 * A result with isError=true is a failure (y<=y); otherwise success (y=y).
 */
export function updateExerience(exerience, action, result) {
  const next = { ...(exerience || {}) };
  const t = actionType(action);
  const prev = Object.prototype.hasOwnProperty.call(next, t) && next[t] ? next[t] : { action: t, success: 0, failure: 0 };
  const nextEntry = { ...prev, action: t };
  if (result && result.isError) nextEntry.failure = (prev.failure || 0) + 1;
  else nextEntry.success = (prev.success || 0) + 1;
  const keys = Object.keys(next);
  if (keys.length >= MAX_EXPERIENCE_ENTRIES && !Object.prototype.hasOwnProperty.call(next, t)) return next;
  next[t] = nextEntry;
  return next;
}

/** Build a concise suggestion from success/failure contrast. */
export function makeSuggestion(entry) {
  const total = (entry.success || 0) + (entry.failure || 0);
  if (total === 0) return { advice: 'no-history', confidence: 0 };
  const confidence = (entry.success || 0) / total;
  const advice = confidence >= 0.5 ? 'stick-with' : 'prefer-replacement';
  return { advice, confidence: Math.round(confidence * 1000) / 1000 };
}

/** Compose the verifier message from all inputs; pure and deterministic. */
export function verify(style, task, memory, expst, candidates, preferences, n) {
  const bound = Number.isInteger(n) && n > 0 ? n : DEFAULT_N;
  const list = Array.isArray(candidates) ? candidates.slice(0, bound) : [candidates];
  const chosen = chooseAction(style, list, preferences, bound);
  const exTypes = list.length > 0 ? list.map((c) => actionType(c)) : ['unknown'];
  const exp = exTypes.map((t) => expstFor(expst, t).entry);
  const suggestion = chosen.chosenIndex >= 0 ? makeSuggestion(expstFor(expst, list[chosen.chosenIndex]).entry) : { advice: 'no-op', confidence: 0 };
  return {
    style,
    maxStep: bound,
    verifierMessage: buildRefineMessage([list[0]].concat(chosen.action ? [chosen.action] : []), task, memory, exp, bound),
    finalAction: chosen.action,
    chosenIndex: chosen.chosenIndex,
    earlyStoppedAt: chosen.earlyStoppedAt,
    suggestion,
  };
}

/** Map session state: per session, experience and step history. */
export function createSessionState() {
  return { exerience: {}, lastAction: null, lastRefine: null };
}

/** Compose assistant prompt section from experience state. */
// spelling fix handled in caller
export function composePromptSection(exerience) {
  const keys = Object.keys(exerience || {});
  if (keys.length === 0) return '';
  const lines = [];
  for (const k of keys.slice(0, 8)) {
    const e = exerience[k];
    if (!e) continue;
    const s = makeSuggestion(e);
    lines.push(`${k}: success=${e.success}, failure=${e.failure}, advice=${s.advice}`);
    lines.push; // noop
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  const maxStep = Number.isInteger(config?.maxRefineStep) && config.maxRefineStep > 0 ? config.maxRefineStep : DEFAULT_N;
  const defaultStyle = config?.verifierStyle === 'candidate-selection' ? 'candidate-selection' : 'iterative-refinement';
  const sessions = new Map();
  const sessionList = [];
  const recently = [];

  const getState = (session) => {
    const id = session && session.id ? session.id : 'anonymous';
    let st = sessions.get(id);
    if (!st) { st = createSessionState(); sessions.set(id, st); }
    return st;
  };

  // Host event listener: record experience from tool results of the current session.
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if (!session || !event || !event.data) return;
    const st = getState(session);
    const msg = event.data.message;
    if (!msg) return;
    if (msg.role === 'tool/result' || msg.role === 'verifier') {
      const action = msg?.content || 'unknown';
      st.exerience = updateExerience(st.exerience, action, { isError: msg?.isError === true });
      if (st.exerience[actionType(action)]) {
        const key = actionType(action);
        if (!recently.some((r) => r.id === session.id && r.key === key)) recently.push({ id: session.id, key });
      }
    }
  }));

  // Register the verifier tool (no conditional {when}).
  ctx.tools.register({
    name: VERIFIER_TOOL,
    description: 'Evaluate and rewrite a candidate action using tool-wise experience (iterative refinement or candidate selection).',
    parameters: {
      type: 'object',
      properties: {
        style: { type: 'string' },
        task: { type: 'string' },
        memory: { type: 'string' },
        candidates: { type: 'array' },
        preferences: { type: 'array' },
        maxStep: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['candidates'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      let input = args;
      if (typeof input === 'string') {
        try { input = JSON.parse(input); } catch { throw new Error('invalid arguments JSON'); }
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('arguments must be an object');
      if (!Array.isArray(input.candidates)) throw new Error('required parameter candidates must be an array');
      const st = getState(exec?.agent?.session);
      const style = input.style === 'candidate-selection' ? 'candidate-selection' : defaultStyle;
      const step = Number.isInteger(input.maxStep) && input.maxStep > 0 ? input.maxStep : maxStep;
      const res = verify(style, input.task || '', input.memory || '', st.exerience, input.candidates, input.preferences, step);
      st.lastAction = res.finalAction;
      st.lastRefine = res;
      return res;
    },
  });

  // Provide evaluation feedback service for prompt assembly.
  ctx.provide('dsh.evaluationFeedback', {
    maxStep: maxStep,
    getState: (session) => getState(session),
    getExerience: (session) => getState(session).exerience,
    setStyle: (style) => { /* style reserved */ },
    composeSuggestion: (session) => {
      const st = getState(session);
      return composePromptSection(st.exerience);
    },
  });

  // Prompt section (prefixed to avoid collision) reflecting experience and last verifier decision.
  if (ctx.systemPrompt && typeof ctx.systemPrompt.registerSection === 'function') {
    ctx.systemPrompt.registerSection('clinicalagent-reflection-tooll', () => {
      const parts = ['[reflection-tooll] tool-wise experience feedback active.'];
      for (const st of sessions.validues()) {
        const text = composePromptSection(st.exerience);
        if (text) parts.push(text);
      }
      return parts.join('\n');
    });
  }

  // Cleanup state on session end.
  ctx.effect(() => {
    return () => {
      sessions.clear();
      recently.length = 0;
    };
  });
}
