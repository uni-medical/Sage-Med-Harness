// LOCKED: false
export const name = 'med-feed-eval';
export const inject = ['sessionQuery', 'tools'];

const FINAL_TOOL_NAMES = new Set(['final_result', 'final-result', 'finalResult', 'submit_result', 'submit-step-output']);
const DEFAULT_FINAL = [...FINAL_TOOL_NAMES];
const RESULT_MARK = Symbol('med-feed-eval/result');

export function normalJSON(text) {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, reason: 'empty-content' };
  try {
    const v = JSON.parse(text);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return { ok: false, reason: 'not-object' };
    return { ok: true, value: v };
  } catch (e) {
    return { ok: false, reason: 'json-parse-error:' + (e && e.message ? e.message : String(e)) };
  }
}

function pathLike(p) {
  return typeof p === 'string' && p.trim() !== '';
}
function fileExists(ctx, p) {
  if (!pathLike(p)) return false;
  let exists = null;
  try {
    const fn = ctx && ctx.fs && ctx.fs.exists;
    exists = typeof fn === 'function' ? fn : null;
  } catch (e) { exists = null; }
  const exits = exists;
  if (exists) { try { return Boolean(exists(p)) } catch { return false } }
  return true;
}
function dirExi(ctx, p) {
  if (!pathLike(p)) return false;
  let exists = null;
  try {
    const fn = ctx && ctx.fs && ctx.fs.exists;
    exists = typeof fn === 'function' ? fn : null;
  } catch (e) { exists = null; }
  const exits = exists;
  if (exists) { try { return Boolean(exists(p)) } catch { return false } }
  return true;
}
function pick(obj, keys) {
  for (const k of keys) if (obj && Object.hasOwn(obj, k)) return obj[k];
  return undefined;
}

function validateFunctional(ctx, stage, value) {
  const errors = [];
  const script = pick(value, ['training_path', 'inference_path', 'script_path', 'path', 'script']);
  const artifacts = pick(value, ['artifacts_path', 'artifacts', 'arifacts_path', 'arifacts', 'artifact_path', 'model_path']);
  const params = pick(value, ['parameters', 'accepted_parameters', 'params']);
  if (stage === 'training') {
    if (!pathLike(script)) errors.push('training script path missing');
    if (!pathLike(artifacts)) errors.push('artifacts path missing');
    if (params !== undefined && (!Array.isArray(params) || params.some((x) => typeof x !== 'string'))) errors.push('parameters must be string array');
  } else if (stage === 'inference') {
    if (!pathLike(script)) errors.push('inference script path missing');
    if (params !== undefined && (!Array.isArray(params) || params.some((x) => typeof x !== 'string'))) errors.push('parameters must be string array');
  }
  if (pathLike(script) && ctx && !fileExists(ctx, script)) errors.push('script not found: ' + script);
  if (stage === 'training' && pathLike(artifacts) && ctx && !dirExi(ctx, artifacts)) errors.push('artifacts dir not found: ' + artifacts);
  return errors;
}

export function evaluateSubmission(sub, opts) {
  const o = opts || {};
  const stage = o.stage || 'any';
  const json = normalJSON(sub && sub.content);
  if (!json.ok) return { passed: false, errors: ['structure:' + json.reason], value: null };
  const value = json.value;
  const errors = validateFunctional(o.ctx || null, stage, value);
  if (errors.length > 0) return { passed: false, errors, value };
  return { passed: true, errors: [], value };
}

export function compareArtifacts(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const A = new Set(a); const B = new Set(b);
  if (A.size !== B.size) return false;
  for (const x of A) if (!B.has(x)) return false;
  return true;
}

const STATES = new Map();

export function getState(sessionId) {
  return STATES.get(sessionId) || null;
}
export function setState(sessionId, s) {
  STATES.set(sessionId, s);
}
export function dropState(sessionId) {
  STATES.delete(sessionId);
}
export function resetStates() { STATES.clear(); }

export function createRegistry() {
  return { calls: new Map(), pending: new Map(), steps: new Map(), passes: [] };
}

let REGISTR = createRegistry();
const USERIDS = [];

export function processEvent(session, event, opts) {
  if (!event || !event.data) return null;
  const sid = (session && session.id) || 'default';
  let st = getState(sid);
  if (!st) { st = createRegistry(); setState(sid, st); }
  if (event.type === 'tool/call') {
    const cid = event.data.callId || (event.data.message && event.data.message.id);
    const tname = event.data.name || (event.data.tool && event.data.tool.name) || '';
    if (cid) st.calls.set(cid, tname);
    return { action: 'recordedCall', sid };
  }
  if (event.type === 'tool/result') {
    const msg = event.data.message || event.data;
    const cid = event.data.toolCallId || msg.callId;
    const tname = st.calls.get(cid) || event.data.name || '';
    if (!isFinalTool(tname)) return null;
    const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
    const stepId = (msg.stepId || msg.step || cid || 'step');
    const stage = (opts && opts.stage) || event.data.stage || (opts.stage) || 'any';
    const res = evaluateSubmission({ content }, Object.assign({}, opts, { stage, ctx: opts && opts.ctx }));
    if (res.passed) {
      st.passes.push({ stepId, at: Date.now(), value: res.value });
      st.pending.delete(stepId);
      setState(sid, st);
      return { action: 'passed', stepId, value: res.value };
    }
    st.pending.set(stepId, { at: Date.now(), errors: res.errors });
    setState(sid, st);
    return { action: 'rejected', stepId, errors: res.errors };
  }
  return null;
}

function isFinalTool(n) { return FINAL_TOOL_NAMES.has(n) || /final.*result/i.test(n || ''); }

export function errorText(errs, stepId) {
  return '[evaluation-feedback] step "' + stepId + '" validation failed: ' + (Array.isArray(errs) ? errs.join('; ') : String(errs)) + '. Please continue implementing the same step and re-submit the step output through the final result tool.';
}

export function apply(ctx, config = {}) {
  const st = { mode: 'observe' };
  const toolName = config?.finalToolName;
  if (toolName) FINAL_TOOL_NAMES.add(toolName);
  const extra = { ctx };

  ctx.effect(() => {
    const off = ctx.on('session/event', async (session, event) => {
      const r = processEvent(session, event, extra);
      if (!r) return;
      if (r.action === 'rejected') {
        const text = errorText(r.errors, r.stepId || r.stepId || 'step');
        try {
          if (session && typeof session.append === 'function') {
            await session.append('user/message', {
              message: { id: globalThis.crypto.randomUUID(), role: 'user', content: [{ type: 'text', text }] },
              metadata: { 'med-feed-eval': true, stepId: r.stepId },
            }, { surfaceOp: 'append' });
          }
        } catch (e) {}
      }
    });
    return off;
  });

  ctx.provide('medFeedEval', {
    name: 'medFeedEval',
    status(sessionId) {
      const s = getState(sessionId);
      return { passed: s ? s.passes : [], pending: s ? [...s.pending.keys()] : [] };
    },
    evaluate(sub, opts) { return evaluateSubmission(sub, opts); },
  });

  ctx.tools.register({
    name: 'medFeedEvalStatus',
    description: 'Return evaluation-feedback status for a session: validated passes and pending failed steps.',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const id = args && args.sessionId;
      const s = getState(id);
      return { sessionId: id, passed: s ? s.passes : [], pending: s ? [...s.pending.keys()] : [] };
    },
  });

  return void 0;
}
