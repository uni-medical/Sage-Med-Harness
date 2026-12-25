// LOCKED: false
export const name = 'evaluation-feedback';
export const inject = ['tools'];

const TOOL_NAME = 'medEvalFeedbackGate';
const REJECTION_CODE = 'query_rejected_low_confidence';
const SESSION_END_EVENTS = new Set(['session/end', 'session/close', 'session/deleted']);
const CANDIDATE_EVENTS = new Set([
  'turn/final',
  'turn/final-response',
  'turn/pre-deliver',
  'turn/before-deliver',
  'turn/deliver',
  'turn/complete',
  'turn/completed',
  'turn/end',
  'assistant/final',
  'assistant/message',
  'response/final',
  'final/response'
]);

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function validateThreshold(tau) {
  return isFiniteNumber(tau) && tau >= 0 && tau <= 1;
}

function isReasoningHistory(value) {
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return false;
}

export function evaluateFinalDelivery(input, tau) {
  if (!validateThreshold(tau)) {
    return {
      decision: 'not_available',
      delivered: false,
      feedbackStatus: 'not_evaluated',
      code: 'missing_or_invalid_config_tau',
      config: 'tau',
      tau: null
    };
  }

  const question = input?.question;
  const reasoningHistory = input?.reasoningHistory;
  const candidateAnswer = input?.candidateAnswer;
  const confidence = input?.confidence;
  const missing = [];

  if (typeof question !== 'string' || question.length === 0) missing.push('question');
  if (!isReasoningHistory(reasoningHistory)) missing.push('reasoningHistory');
  if (typeof candidateAnswer !== 'string' || candidateAnswer.length === 0) missing.push('candidateAnswer');
  if (!isFiniteNumber(confidence) || confidence < 0 || confidence > 1) missing.push('confidence');

  if (missing.length > 0) {
    return {
      decision: 'not_available',
      delivered: false,
      feedbackStatus: 'not_evaluated',
      code: 'missing_input',
      missing,
      tau,
      confidence: isFiniteNumber(confidence) ? confidence : null
    };
  }

  if (confidence >= tau) {
    return {
      decision: 'allow',
      delivered: true,
      feedbackStatus: 'allowed',
      confidence,
      tau,
      finalResponse: candidateAnswer
    };
  }

  return {
    decision: 'reject',
    delivered: false,
    feedbackStatus: 'blocked',
    confidence,
    tau,
    finalResponse: REJECTION_CODE,
    rejection: REJECTION_CODE
  };
}

export function createEvaluationStore() {
  const sessions = new Map();
  const ensure = (sessionId) => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { question: null, lastEvaluation: null, lastKey: null };
      sessions.set(sessionId, state);
    }
    return state;
  };

  return {
    get(sessionId) {
      return sessions.get(sessionId) ?? null;
    },
    setQuestion(sessionId, question) {
      const state = ensure(sessionId);
      state.question = question;
      state.lastEvaluation = null;
      state.lastKey = null;
    },
    record(sessionId, evaluation, key = null, question = null) {
      const state = ensure(sessionId);
      if (question !== null) state.question = question;
      state.lastEvaluation = evaluation;
      state.lastKey = key;
    },
    clear(sessionId) {
      sessions.delete(sessionId);
    },
    clearAll() {
      sessions.clear();
    },
    size() {
      return sessions.size;
    }
  };
}

function firstValue(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function sessionIdOf(session, event) {
  const raw = session?.id ?? session?.sessionId ?? event?.sessionId;
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (isFiniteNumber(raw)) return String(raw);
  return null;
}

function extractCandidate(session, event, state) {
  const data = event?.data ?? {};
  const message = data.message && typeof data.message === 'object' ? data.message : {};
  const type = event?.type;
  const answer = firstString(
    data.candidateAnswer,
    data.proposedAnswer,
    data.finalAnswer,
    (type === 'assistant/message' || message.role === 'assistant') ? message.content : null,
    data.answer,
    data.content
  );
  const confidence = firstValue(
    data.confidence,
    data.confidenceScore,
    data.finalConfidence,
    data.finalConfidenceScore,
    data.c,
    data.C
  );
  const reasoningHistory = firstValue(
    data.reasoningHistory,
    data.reasoning_history,
    data.reasoning,
    data.history,
    data.steps
  );
  const question = firstString(
    data.question,
    data.originalQuestion,
    state?.question ?? null
  );
  return {
    question,
    reasoningHistory,
    candidateAnswer: answer,
    confidence
  };
}

export function apply(ctx, config = {}) {
  const tau = validateThreshold(config?.tau) ? config.tau : null;
  const store = createEvaluationStore();

  ctx.provide('medEvalFeedback', {
    getThreshold: () => tau,
    hasThreshold: () => tau !== null,
    evaluate: (input) => evaluateFinalDelivery(input, tau)
  });

  ctx.effect(() => () => {
    store.clearAll();
  });

  ctx.on('session/event', async (session, event) => {
    const type = event?.type;
    const sessionId = sessionIdOf(session, event);
    if (sessionId === null) return;

    if (type === 'user/message') {
      const data = event?.data ?? {};
      const question = firstString(data.message?.content, data.content, data.text);
      if (question !== null) store.setQuestion(sessionId, question);
      return;
    }

    if (SESSION_END_EVENTS.has(type)) {
      store.clear(sessionId);
      return;
    }

    if (!CANDIDATE_EVENTS.has(type)) return;

    const current = store.get(sessionId);
    const candidate = extractCandidate(session, event, current);
    if (candidate.confidence === null || candidate.candidateAnswer === null) return;

    const key = JSON.stringify([candidate.question, candidate.candidateAnswer, candidate.confidence]);
    if (
      current &&
      current.lastKey === key &&
      current.lastEvaluation &&
      (current.lastEvaluation.decision === 'allow' || current.lastEvaluation.decision === 'reject')
    ) {
      return;
    }

    const evaluation = evaluateFinalDelivery(candidate, tau);
    store.record(sessionId, evaluation, key, candidate.question);

    if (evaluation.decision !== 'reject') return;

    try {
      await session.append('assistant/message', {
        content: REJECTION_CODE,
        message: { role: 'assistant', content: REJECTION_CODE },
        medEvalFeedback: {
          blocked: true,
          confidence: evaluation.confidence,
          tau: evaluation.tau
        }
      }, { surfaceOp: 'append' });
    } catch (error) {
      store.record(sessionId, {
        ...evaluation,
        feedbackStatus: 'blocked_append_failed',
        appendError: typeof error?.message === 'string' ? error.message : 'append_failed'
      }, key, candidate.question);
    }
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Evaluate a candidate final response against the configured reliability threshold tau. Returns allow and the candidate when confidence C >= tau, or reject with a rejection marker when C < tau.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Original user question for this turn.' },
        reasoningHistory: { type: 'string', description: 'Host-provided reasoning history enriched with step-wise confidence signals.' },
        candidateAnswer: { type: 'string', description: 'Proposed final answer to be gated.' },
        confidence: { type: 'number', minimum: 0, maximum: 1, description: 'Host-provided final confidence C in [0,1].' }
      },
      required: ['question', 'reasoningHistory', 'candidateAnswer', 'confidence']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('invalid arguments: object required');
      }
      for (const key of ['question', 'reasoningHistory', 'candidateAnswer', 'confidence']) {
        if (!(key in args)) throw new Error(`missing required argument: ${key}`);
      }
      if (typeof args.question !== 'string') throw new Error('question must be a string');
      if (typeof args.reasoningHistory !== 'string') throw new Error('reasoningHistory must be a string');
      if (typeof args.candidateAnswer !== 'string') throw new Error('candidateAnswer must be a string');
      if (!isFiniteNumber(args.confidence) || args.confidence < 0 || args.confidence > 1) {
        throw new Error('confidence must be a number in [0,1]');
      }

      const result = evaluateFinalDelivery(args, tau);
      const sessionId = sessionIdOf(exec?.agent?.session, null);
      if (sessionId !== null && result.decision !== 'not_available') {
        store.record(sessionId, result, null, args.question);
      }
      return result;
    }
  });
}
