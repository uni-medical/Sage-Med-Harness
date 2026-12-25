// LOCKED: false
export const name = 'med-evaluation-feedback';
export const inject = ['tools'];

const MED_EVAL_PREFIX = 'medEvalFeedback';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    return null;
  }
}

export function normalizeReview(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch (error) {
      return { ok: false, reason: 'invalid-json' };
    }
  }
  if (!isRecord(obj)) return { ok: false, reason: 'review-not-object' };
  if (isRecord(obj.review)) obj = obj.review;
  const actionRaw = obj.reviewAction ?? obj.action ?? obj.decision;
  if (typeof actionRaw !== 'string' || actionRaw.trim() === '') {
    return { ok: false, reason: 'missing-review-action' };
  }
  const modeRaw = obj.verificationMode ?? obj.verifyMode;
  if (typeof modeRaw !== 'string' || modeRaw.trim() === '') {
    return { ok: false, reason: 'missing-verification-mode' };
  }
  const reviewAction = actionRaw.trim();
  const modified = reviewAction.toUpperCase() === 'MODIFIED';
  const candidateOutput = modified
    ? (obj.modifiedOutput !== undefined ? obj.modifiedOutput : (obj.candidateOutput !== undefined ? obj.candidateOutput : obj.output))
    : (obj.candidateOutput !== undefined ? obj.candidateOutput : (obj.output !== undefined ? obj.output : obj.modifiedOutput));
  if (candidateOutput === undefined || candidateOutput === null) {
    return { ok: false, reason: 'missing-candidate-output' };
  }
  const stateRaw = obj.verificationState ?? obj.verifyState;
  const verificationState = typeof stateRaw === 'string' ? stateRaw : null;
  return {
    ok: true,
    review: {
      candidateOutput,
      reviewAction,
      verificationMode: modeRaw,
      verificationState
    }
  };
}

export function completeReFormat(pendingState, formatResult) {
  const base = isRecord(pendingState) ? pendingState : {
    candidateOutput: null,
    reviewAction: null,
    verificationMode: null,
    verificationState: null
  };
  const currentCount = typeof base.reFormatCount === 'number' ? base.reFormatCount : 0;
  if (isRecord(formatResult) && formatResult.ok === true && formatResult.output !== undefined && formatResult.output !== null) {
    return {
      ...base,
      status: 'ready',
      finalOutput: formatResult.output,
      reFormatted: true,
      reFormatCount: currentCount + 1,
      reason: null
    };
  }
  const reason = isRecord(formatResult) && typeof formatResult.reason === 'string' && formatResult.reason
    ? formatResult.reason
    : 'reformat-failed';
  return {
    ...base,
    status: 'deferred',
    finalOutput: null,
    reFormatted: false,
    reFormatCount: currentCount,
    reason
  };
}

export function gateDecision(state, candidateOutput) {
  const baselineOutput = candidateOutput === undefined ? null : candidateOutput;
  if (!isRecord(state)) {
    return { allowed: true, status: 'no-review', output: baselineOutput, reFormatted: false };
  }
  if (state.status === 'confirmed') {
    const output = state.finalOutput !== undefined ? state.finalOutput : baselineOutput;
    return { allowed: true, status: 'confirmed', output, reFormatted: false };
  }
  if (state.status === 'ready') {
    return { allowed: true, status: 'ready', output: state.finalOutput, reFormatted: true };
  }
  return {
    allowed: false,
    status: typeof state.status === 'string' ? state.status : 'pending',
    output: null,
    reFormatted: false,
    reason: typeof state.reason === 'string' && state.reason ? state.reason : 'reformat-required'
  };
}

export async function processReview(prevState, rawInput, options = {}) {
  const normalized = normalizeReview(rawInput);
  if (!normalized.ok) {
    return { ok: false, reason: normalized.reason, state: isRecord(prevState) ? prevState : null };
  }
  const opts = isRecord(options) ? options : {};
  const notify = typeof opts.onState === 'function' ? opts.onState : null;
  const review = normalized.review;
  const modified = review.reviewAction.toUpperCase() === 'MODIFIED';
  const base = {
    reviewAction: review.reviewAction,
    verificationMode: review.verificationMode,
    verificationState: review.verificationState,
    candidateOutput: review.candidateOutput
  };
  if (!modified) {
    const confirmed = {
      ...base,
      status: 'confirmed',
      finalOutput: review.candidateOutput,
      reFormatted: false,
      reFormatCount: 0,
      reason: null
    };
    if (notify) notify(confirmed);
    return { ok: true, actionTaken: 'pass-through', finalizationAllowed: true, reFormatted: false, state: confirmed };
  }
  const pending = {
    ...base,
    status: 'reformat-required',
    finalOutput: null,
    reFormatted: false,
    reFormatCount: 0,
    reason: null
  };
  if (notify) notify(pending);
  const reFormat = typeof opts.reFormat === 'function' ? opts.reFormat : null;
  let formatResult;
  if (!reFormat) {
    formatResult = { ok: false, reason: 'reformat-capability-unavailable' };
  } else {
    try {
      formatResult = await reFormat(review.candidateOutput, {
        verificationMode: review.verificationMode,
        reviewAction: review.reviewAction
      });
    } catch (error) {
      formatResult = { ok: false, reason: 'reformat-error' };
    }
  }
  const finalState = completeReFormat(pending, formatResult);
  if (notify) notify(finalState);
  const ready = finalState.status === 'ready';
  return {
    ok: true,
    actionTaken: ready ? 're-format' : 'deferred',
    finalizationAllowed: ready,
    reFormatted: ready,
    state: finalState
  };
}

export function apply(ctx, config = {}) {
  const cfg = isRecord(config) ? config : {};
  const stateBySession = new Map();
  const pendingToolCalls = new Map();
  const queueBySession = new Map();

  function resolveScope(exec, explicitSessionId) {
    if (typeof explicitSessionId === 'string' && explicitSessionId.trim() !== '') return explicitSessionId.trim();
    const session = exec?.agent?.session;
    const sid = typeof session === 'string' ? session : session?.id;
    if (typeof sid === 'string' && sid !== '') return sid;
    return '__default__';
  }

  function enqueue(scope, taskFn) {
    const prev = queueBySession.get(scope) ?? Promise.resolve();
    const run = () => taskFn();
    const next = prev.then(run, run);
    const tail = next.then(() => undefined, () => undefined);
    queueBySession.set(scope, tail);
    tail.then(() => {
      if (queueBySession.get(scope) === tail) queueBySession.delete(scope);
    });
    return next;
  }

  async function hostReFormat(exec, candidateOutput) {
    const toolName = typeof cfg.formatToolName === 'string' ? cfg.formatToolName.trim() : '';
    if (!toolName || toolName.startsWith(MED_EVAL_PREFIX)) {
      return { ok: false, reason: 'reformat-capability-unavailable' };
    }
    let definitions;
    try {
      definitions = ctx.tools.definitions(exec?.agent);
    } catch (error) {
      return { ok: false, reason: 'tool-definitions-unavailable' };
    }
    if (!Array.isArray(definitions) || !definitions.some((def) => def && def.name === toolName)) {
      return { ok: false, reason: 'host-format-tool-not-found' };
    }
    const argName = typeof cfg.formatArgName === 'string' && cfg.formatArgName.trim() !== '' ? cfg.formatArgName.trim() : 'content';
    const callId = globalThis.crypto.randomUUID();
    try {
      const batchArgs = {
        calls: [{
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify({ [argName]: candidateOutput })
        }],
        signal: new AbortController().signal
      };
      if (exec?.agent) batchArgs.agent = exec.agent;
      const batch = await ctx.tools.execute(batchArgs);
      const hit = batch?.results?.find((item) => item && item.callId === callId);
      if (!hit || !isRecord(hit.result)) {
        return { ok: false, reason: 'reformat-call-missing-result' };
      }
      const item = hit.result;
      if (item.isError === true) {
        return { ok: false, reason: 'reformat-tool-error' };
      }
      const value = item.value;
      let output;
      if (typeof value === 'string') {
        output = value;
      } else if (isRecord(value)) {
        const field = typeof cfg.formatResultField === 'string' && cfg.formatResultField.trim() !== '' ? cfg.formatResultField.trim() : '';
        if (field) {
          output = value[field];
        } else {
          for (const key of ['formatted', 'reformatted', 'output', 'content', 'text', 'result']) {
            if (value[key] !== undefined && value[key] !== null) {
              output = value[key];
              break;
            }
          }
        }
      }
      if (output === undefined || output === null) {
        return { ok: false, reason: 'reformat-output-missing' };
      }
      return { ok: true, output };
    } catch (error) {
      return { ok: false, reason: 'reformat-execution-failed' };
    }
  }

  function acceptReview(scope, rawInput, exec) {
    return enqueue(scope, async () => {
      const prev = stateBySession.get(scope) ?? null;
      return processReview(prev, rawInput, {
        reFormat: (candidate) => hostReFormat(exec, candidate),
        onState: (state) => {
          stateBySession.set(scope, state);
        }
      });
    });
  }

  function sessionScope(session) {
    const id = session?.id ?? session?.sessionId;
    return typeof id === 'string' && id !== '' ? id : null;
  }

  function looksLikeReview(value) {
    if (!isRecord(value)) return false;
    const action = value.reviewAction ?? value.action ?? value.decision;
    const mode = value.verificationMode ?? value.verifyMode;
    const output = value.candidateOutput ?? value.modifiedOutput ?? value.output;
    return typeof action === 'string' && typeof mode === 'string' && output !== undefined;
  }

  async function onSessionEvent(session, event) {
    const scope = sessionScope(session);
    if (!scope) return;
    const type = typeof event?.type === 'string' ? event.type : '';
    if (type === 'session/end' || type === 'session/close' || type === 'session/closed') {
      stateBySession.delete(scope);
      pendingToolCalls.delete(scope);
      queueBySession.delete(scope);
      return;
    }
    const data = isRecord(event?.data) ? event.data : {};
    const message = isRecord(data.message) ? data.message : data;
    if (type === 'tool/call') {
      const callId = data.callId ?? message.callId ?? message.toolCallId ?? data.toolCallId;
      const toolName = data.name ?? data.toolName ?? message.name ?? message.toolName;
      if (typeof callId === 'string' && callId !== '' && typeof toolName === 'string' && toolName !== '') {
        let calls = pendingToolCalls.get(scope);
        if (!calls) {
          calls = new Map();
          pendingToolCalls.set(scope, calls);
        }
        calls.set(callId, toolName);
        if (calls.size > 256) {
          const oldest = calls.keys().next().value;
          calls.delete(oldest);
        }
      }
      return;
    }
    if (type === 'tool/result') {
      const callId = message.toolCallId ?? data.toolCallId ?? message.callId ?? data.callId;
      let toolName = null;
      const calls = pendingToolCalls.get(scope);
      if (calls && typeof callId === 'string') {
        toolName = calls.get(callId) ?? null;
        calls.delete(callId);
      }
      if (typeof toolName === 'string' && toolName.startsWith(MED_EVAL_PREFIX)) return;
      if (message.isError === true || data.isError === true) return;
      const rawContent = message.content ?? data.content;
      const payload = parseMaybeJson(rawContent);
      if (!isRecord(payload)) return;
      const reviewObj = isRecord(payload.review) ? payload.review : payload;
      if (!looksLikeReview(reviewObj)) return;
      if (typeof cfg.reviewToolName === 'string' && cfg.reviewToolName.trim() !== '' && toolName && toolName !== cfg.reviewToolName.trim()) return;
      await acceptReview(scope, reviewObj, null);
      return;
    }
    const direct = [];
    if (isRecord(data.review)) direct.push(data.review);
    if (data.payload !== undefined) direct.push(parseMaybeJson(data.payload));
    direct.push(data);
    for (const item of direct) {
      if (!isRecord(item)) continue;
      const reviewObj = isRecord(item.review) ? item.review : item;
      if (!looksLikeReview(reviewObj)) continue;
      await acceptReview(scope, reviewObj, null);
      break;
    }
  }

  ctx.on('session/event', (session, event) => {
    onSessionEvent(session, event).catch(() => {});
  });

  ctx.tools.register({
    name: 'medEvalFeedbackReview',
    description: 'Record a human review result for an already formatted candidate output. Only reviewAction MODIFIED triggers one host re-Format before finalization; other review actions pass through unchanged.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional explicit session scope for bare calls.' },
        candidateOutput: { description: 'Candidate output awaiting finalization; the modified content when reviewAction is MODIFIED.' },
        modifiedOutput: { description: 'Optional explicitly modified content for MODIFIED reviews.' },
        reviewAction: { type: 'string', description: 'Human review decision; MODIFIED triggers re-Format before finalization.' },
        verificationMode: { type: 'string', description: 'Current verification mode; read only and never updated.' },
        verificationState: { type: 'string', description: 'Current verification state; stored as feedback state.' }
      },
      required: ['candidateOutput', 'reviewAction', 'verificationMode']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = { ...args };
      const explicitSessionId = input.sessionId;
      delete input.sessionId;
      const scope = resolveScope(exec, explicitSessionId);
      return acceptReview(scope, input, exec);
    }
  });

  ctx.tools.register({
    name: 'medEvalFeedbackFinalize',
    description: 'Finalization gate. Allows pass-through when no review or no modification; blocks while re-Format is pending or unavailable; returns the re-formatted output when ready.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional explicit session scope for bare calls.' },
        candidateOutput: { description: 'Candidate output being finalized.' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const scope = resolveScope(exec, args?.sessionId);
      const state = stateBySession.get(scope) ?? null;
      return gateDecision(state, args?.candidateOutput);
    }
  });

  ctx.effect(() => () => {
    stateBySession.clear();
    pendingToolCalls.clear();
    queueBySession.clear();
  });
}
