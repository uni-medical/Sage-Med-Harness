// LOCKED: false
export const name = 'evaluation-feedback';
export const inject = ['tools'];
export const SUBMIT_TOOL_NAME = 'evaluation-feedback-submit';

const PASS_WORDS = ['pass', 'passed', 'ok', 'approve', 'approved', 'success', 'accepted', 'yes', 'true'];
const FAIL_WORDS = ['fail', 'failed', 'failure', 'reject', 'rejected', 'error', 'revise', 'revised', 'redo', 'needs-revision', 'needs revision', 'comment', 'comments', 'feedback', 'no', 'false'];

function textFrom(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map((item) => textFrom(item)).filter((item) => item.length > 0).join('; ');
  if (value && typeof value === 'object') {
    const direct = value.text ?? value.content ?? value.message ?? value.error ?? value.feedback;
    if (typeof direct === 'string') return direct.trim();
    if (direct && typeof direct === 'object') return textFrom(direct);
  }
  return '';
}

export function normalizeState(state) {
  const revision = Number.isInteger(state?.revision) && state.revision >= 0 ? state.revision : 0;
  return {
    candidateId: typeof state?.candidateId === 'string' && state.candidateId ? state.candidateId : null,
    revision,
    pendingFeedback: typeof state?.pendingFeedback === 'string' && state.pendingFeedback ? state.pendingFeedback : null,
    passed: state?.passed === true
  };
}

export function normalizeEvaluation(input) {
  let raw = input;
  if (typeof raw === 'string') raw = { feedback: raw };
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.evaluation && typeof raw.evaluation === 'object' && !Array.isArray(raw.evaluation)) {
    const nested = raw.evaluation;
    raw = { ...nested, candidateId: raw.candidateId ?? nested.candidateId };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { candidateId: null, passed: null, feedback: '' };
  const candidateId = typeof raw.candidateId === 'string' && raw.candidateId ? raw.candidateId : (typeof raw.productId === 'string' && raw.productId ? raw.productId : null);
  let passed = null;
  if (typeof raw.passed === 'boolean') passed = raw.passed;
  else if (typeof raw.pass === 'boolean') passed = raw.pass;
  const verdict = raw.verdict ?? raw.status ?? raw.decision ?? raw.result;
  if (passed === null && typeof verdict === 'boolean') passed = verdict;
  if (passed === null && typeof verdict === 'string') {
    const word = verdict.trim().toLowerCase();
    if (PASS_WORDS.includes(word)) passed = true;
    else if (FAIL_WORDS.includes(word)) passed = false;
  }
  const parts = [];
  for (const key of ['feedback', 'review', 'reviewComments', 'comments', 'comment', 'remark', 'detail', 'details', 'reason', 'message', 'error']) {
    const text = textFrom(raw[key]);
    if (text) parts.push(text);
  }
  for (const key of ['issues', 'errors', 'violations']) {
    const value = raw[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        const text = textFrom(item);
        if (text) parts.push(text);
      }
    } else {
      const text = textFrom(value);
      if (text) parts.push(text);
    }
  }
  if (raw.isError === true) {
    passed = false;
    const text = textFrom(raw.error ?? raw.message ?? raw.detail);
    if (text) parts.push(text);
  }
  const seen = new Set();
  const feedback = parts.filter((part) => {
    if (!part) return false;
    const key = part.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join('; ');
  return { candidateId, passed, feedback };
}

export function buildFeedbackMessage(candidateId, detail) {
  const id = typeof candidateId === 'string' && candidateId ? candidateId : 'candidate';
  const text = typeof detail === 'string' ? detail.trim() : '';
  if (text) return `Quality verification for candidate ${id} failed or returned improvement feedback: ${text}. Revise only this candidate in the current step using this feedback, then submit the revised candidate for re-verification. Do not advance to the next step.`;
  return `Quality verification for candidate ${id} failed or requires revision. Revise only this candidate in the current step and submit the revised candidate for re-verification. Do not advance to the next step.`;
}

export function transitionEvaluation(state, rawEvaluation, fallbackCandidateId = null) {
  const current = normalizeState(state);
  const evaluation = normalizeEvaluation(rawEvaluation);
  const fallback = typeof fallbackCandidateId === 'string' && fallbackCandidateId ? fallbackCandidateId : 'candidate';
  const candidateId = evaluation.candidateId ?? current.candidateId ?? fallback;
  const baseRevision = candidateId === current.candidateId ? current.revision : 0;
  if (evaluation.passed === null && !evaluation.feedback) {
    return {
      state: current,
      result: { candidateId, injected: false, redo: false, passed: null, revision: current.revision, feedbackMessage: null }
    };
  }
  if (evaluation.passed === false || evaluation.feedback.length > 0) {
    const detail = evaluation.feedback || 'quality verification failed';
    const feedbackMessage = buildFeedbackMessage(candidateId, detail);
    const next = { candidateId, revision: baseRevision + 1, pendingFeedback: feedbackMessage, passed: false };
    return {
      state: next,
      result: { candidateId, injected: true, redo: true, passed: false, revision: next.revision, feedbackMessage }
    };
  }
  const next = { candidateId, revision: baseRevision, pendingFeedback: null, passed: true };
  return {
    state: next,
    result: { candidateId, injected: false, redo: false, passed: true, revision: next.revision, feedbackMessage: null }
  };
}

export function parseToolResultContent(content) {
  if (typeof content === 'string') {
    const text = content.trim();
    if (!text) return '';
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        return JSON.parse(text);
      } catch (_error) {
        return text;
      }
    }
    return text;
  }
  if (Array.isArray(content)) {
    const text = content.map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && typeof item.text === 'string') return item.text;
      return '';
    }).filter((item) => item.length > 0).join('\n').trim();
    return parseToolResultContent(text);
  }
  if (content && typeof content === 'object') return content;
  return content ?? null;
}

export function parseEvaluationArgument(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return { ...value };
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ...parsed };
    } catch (_error) {}
    return { feedback: text };
  }
  throw new Error('evaluation must be an object or a JSON/feedback string');
}

export function evaluationRoleForTool(toolName, config = {}) {
  if (typeof toolName !== 'string' || !toolName) return null;
  if (toolName === SUBMIT_TOOL_NAME) return null;
  const evalTools = Array.isArray(config?.evaluationTools) ? config.evaluationTools : [];
  const reviewTools = Array.isArray(config?.reviewTools) ? config.reviewTools : [];
  if (evalTools.length > 0 || reviewTools.length > 0) {
    if (reviewTools.includes(toolName)) return 'reviewer';
    if (evalTools.includes(toolName)) return 'checker';
    return null;
  }
  const lower = toolName.toLowerCase();
  if (/(review|critic|critiqu|comment|refine)/.test(lower)) return 'reviewer';
  if (/(evaluat|eval|verif|verify|check|valid|test)/.test(lower)) return 'checker';
  return null;
}

function hasEvaluationShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const strong = ['passed', 'pass', 'verdict', 'feedback', 'issues', 'review', 'reviewComments', 'comments', 'evaluation'];
  if (keys.some((key) => strong.includes(key))) return true;
  if (keys.includes('status') && typeof value.status === 'string') {
    const status = value.status.trim().toLowerCase();
    if (PASS_WORDS.includes(status) || FAIL_WORDS.includes(status)) return true;
  }
  return false;
}

export function interpretSessionEvent(event, callNames = null, config = {}) {
  const type = event?.type ?? event?.eventType ?? event?.kind ?? '';
  const data = event?.data ?? {};
  if (type === 'tool/call') {
    const msg = data.message && typeof data.message === 'object' && !Array.isArray(data.message) ? data.message : null;
    const callId = data.callId ?? msg?.callId ?? data.toolCallId ?? msg?.toolCallId ?? null;
    let toolName = data.toolName ?? data.name ?? data.tool ?? msg?.toolName ?? msg?.name ?? null;
    if (toolName && typeof toolName === 'object') toolName = toolName.name ?? null;
    return { kind: 'tool-call', callId: typeof callId === 'string' && callId ? callId : null, toolName: typeof toolName === 'string' ? toolName : null };
  }
  if (type !== 'tool/result') return { kind: 'ignore' };
  const msg = data.message && typeof data.message === 'object' && !Array.isArray(data.message) ? data.message : data;
  const callId = msg?.toolCallId ?? msg?.callId ?? data.toolCallId ?? data.callId ?? null;
  const key = typeof callId === 'string' && callId ? callId : null;
  let toolName = key && callNames && typeof callNames === 'object' ? callNames[key] : null;
  if (!toolName) toolName = msg?.toolName ?? data.toolName ?? msg?.name ?? data.name ?? null;
  if (typeof toolName !== 'string') toolName = null;
  if (toolName === SUBMIT_TOOL_NAME) return { kind: 'ignore', callId: key, toolName };
  const isError = msg?.isError === true || data.isError === true;
  const rawContent = msg?.content ?? data.content ?? msg?.text ?? data.text ?? null;
  const parsed = parseToolResultContent(rawContent);
  const structured = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && hasEvaluationShape(parsed);
  const role = evaluationRoleForTool(toolName, config);
  let evaluation = null;
  if (structured) {
    evaluation = { ...parsed };
    if (evaluation.evaluation && typeof evaluation.evaluation === 'object' && !Array.isArray(evaluation.evaluation)) {
      const nested = evaluation.evaluation;
      evaluation = { ...nested, candidateId: evaluation.candidateId ?? nested.candidateId };
    }
  } else {
    const text = typeof parsed === 'string' ? parsed.trim() : '';
    if (role === 'reviewer') evaluation = { feedback: text };
    else if (role === 'checker') {
      if (!isError) return { kind: 'ignore', callId: key, toolName };
      evaluation = { passed: false, feedback: text };
    } else return { kind: 'ignore', callId: key, toolName };
  }
  if (isError) {
    evaluation.passed = false;
    if (!evaluation.feedback && !evaluation.issues) {
      const detail = typeof parsed === 'string' ? parsed.trim() : textFrom(evaluation.error ?? msg?.error ?? data.error ?? rawContent);
      if (detail) evaluation.feedback = detail;
    }
  }
  const normalized = normalizeEvaluation(evaluation);
  if (normalized.passed === null && !normalized.feedback) return { kind: 'ignore', callId: key, toolName };
  return { kind: 'evaluation', callId: key, toolName, evaluation };
}

export function apply(ctx, config = {}) {
  const sessionStates = new Map();
  const callNamesBySession = new Map();

  const resolveSessionId = (session, event) => {
    const value = session?.id ?? session?.sessionId ?? event?.sessionId ?? null;
    return typeof value === 'string' && value ? value : '__default__';
  };

  const getCallNames = (sessionId) => {
    let names = callNamesBySession.get(sessionId);
    if (!names) {
      names = Object.create(null);
      callNamesBySession.set(sessionId, names);
    }
    return names;
  };

  const appendFeedback = async (session, text) => {
    if (!session || typeof session.append !== 'function') return { appended: false, error: 'no live session' };
    const message = { id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
    const payloads = [
      message,
      { message }
    ];
    let lastError = null;
    for (const payload of payloads) {
      try {
        await session.append('user/message', payload, { surfaceOp: 'append' });
        return { appended: true, error: null };
      } catch (error) {
        lastError = error;
      }
    }
    return { appended: false, error: lastError?.message ?? String(lastError) };
  };

  async function processEvaluation(session, sessionId, rawEvaluation) {
    const previous = sessionStates.get(sessionId);
    const fallback = `candidate:${globalThis.crypto.randomUUID()}`;
    const step = transitionEvaluation(previous, rawEvaluation, fallback);
    sessionStates.set(sessionId, step.state);
    let delivery = { appended: false, error: null };
    if (step.result.injected && step.result.feedbackMessage) {
      delivery = await appendFeedback(session, step.result.feedbackMessage);
    }
    return { ...step.result, deliveredToSession: delivery.appended, deliveryError: delivery.error };
  }

  async function handleEvent(session, event) {
    const sessionId = resolveSessionId(session, event);
    const calls = getCallNames(sessionId);
    const interpreted = interpretSessionEvent(event, calls, config);
    if (interpreted.kind === 'tool-call') {
      if (interpreted.callId) calls[interpreted.callId] = interpreted.toolName;
      return;
    }
    if (interpreted.callId) delete calls[interpreted.callId];
    if (interpreted.kind !== 'evaluation') return;
    await processEvaluation(session, sessionId, interpreted.evaluation);
  }

  ctx.on('session/event', async (session, event) => {
    try {
      await handleEvent(session, event);
    } catch (_error) {}
  });

  ctx.tools.register({
    name: SUBMIT_TOOL_NAME,
    description: 'Submit an evaluation result for the current candidate product. On failure or improvement feedback the plugin returns feedback to drive local revision and records the next revision counter; on pass without feedback it clears pending feedback. Shares the same runtime logic as session/event evaluation results.',
    parameters: {
      type: 'object',
      properties: {
        evaluation: {
          type: ['object', 'string'],
          description: 'Evaluation result object or JSON/feedback string with passed, pass, verdict, feedback, issues, and optional candidateId.'
        },
        candidateId: {
          type: 'string',
          description: 'Optional candidate product identifier when the evaluation payload does not include it.'
        }
      },
      required: ['evaluation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
      const evaluation = parseEvaluationArgument(args.evaluation);
      if (typeof args.candidateId === 'string' && args.candidateId && evaluation.candidateId == null) evaluation.candidateId = args.candidateId;
      const session = exec?.agent?.session ?? null;
      const sessionId = resolveSessionId(session, null);
      return await processEvaluation(session, sessionId, evaluation);
    }
  });

  ctx.effect(() => () => {
    sessionStates.clear();
    callNamesBySession.clear();
  });
}
