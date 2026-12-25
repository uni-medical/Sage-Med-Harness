// LOCKED: false
export const name = 'evaluation-feedback';
export const inject = ['tools'];

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('invalid ' + field + ': expected non-empty string');
  }
  return value.trim();
}

function optionalText(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('invalid ' + field + ': expected string');
  const text = value.trim();
  if (text === '') throw new Error('invalid ' + field + ': expected non-empty string');
  return text;
}

export function evaluateProposal(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid candidate proposal: expected object');
  }
  const candidateId = requireText(input.candidateId, 'candidateId');
  const mainHypothesis = requireText(input.mainHypothesis, 'mainHypothesis');
  requireText(input.testDescription, 'testDescription');
  requireText(input.nullSubHypothesis, 'nullSubHypothesis');
  requireText(input.alternativeSubHypothesis, 'alternativeSubHypothesis');
  requireText(input.why, 'why');
  requireText(input.selfCritique, 'selfCritique');
  if (typeof input.relevant !== 'boolean') {
    throw new Error('invalid relevant: expected boolean relevance verdict');
  }
  let score = null;
  if (input.score !== undefined && input.score !== null) {
    if (typeof input.score !== 'number' || !Number.isFinite(input.score)) {
      throw new Error('invalid score: expected finite number');
    }
    score = input.score;
  }
  const reason = optionalText(input.reason, 'reason');
  const relevant = input.relevant;
  return {
    candidateId,
    mainHypothesis,
    relevance: relevant ? 'relevant' : 'not-relevant',
    relevant,
    score,
    reason,
    handoffStatus: relevant ? 'passed' : 'blocked',
  };
}

export function handoffDecision(feedback) {
  if (!feedback || typeof feedback !== 'object') {
    return {
      candidateId: null,
      mainHypothesis: null,
      relevant: null,
      relevance: null,
      score: null,
      reason: null,
      handoffStatus: 'missing',
      allowExecution: false,
    };
  }
  const allowed = feedback.relevant === true && feedback.handoffStatus === 'passed';
  return {
    candidateId: typeof feedback.candidateId === 'string' ? feedback.candidateId : null,
    mainHypothesis: typeof feedback.mainHypothesis === 'string' ? feedback.mainHypothesis : null,
    relevant: feedback.relevant === true,
    relevance: feedback.relevant === true ? 'relevant' : 'not-relevant',
    score: typeof feedback.score === 'number' ? feedback.score : null,
    reason: typeof feedback.reason === 'string' ? feedback.reason : null,
    handoffStatus: allowed ? 'passed' : (typeof feedback.candidateId === 'string' ? 'blocked' : 'missing'),
    allowExecution: allowed,
  };
}

export function apply(ctx, config = {}) {
  const sessionStates = new Map();
  const defaultKey = '__evalFeedback_default__';

  function sessionKey(session) {
    if (typeof session === 'string' && session.trim() !== '') return session;
    if (session && typeof session === 'object') {
      if (typeof session.id === 'string' && session.id.trim() !== '') return session.id;
      if (typeof session.sessionId === 'string' && session.sessionId.trim() !== '') return session.sessionId;
    }
    return defaultKey;
  }

  function storeFor(session) {
    const key = sessionKey(session);
    let store = sessionStates.get(key);
    if (!store) {
      store = new Map();
      sessionStates.set(key, store);
    }
    return store;
  }

  function submitProposal(session, args) {
    const feedback = evaluateProposal(args);
    storeFor(session).set(feedback.candidateId, feedback);
    return feedback;
  }

  function requestHandoff(session, candidateId) {
    const id = requireText(candidateId, 'candidateId');
    const feedback = storeFor(session).get(id) || null;
    return { ...handoffDecision(feedback), candidateId: id };
  }

  function clearFeedback(session, candidateId) {
    const id = requireText(candidateId, 'candidateId');
    const key = sessionKey(session);
    const store = storeFor(session);
    const cleared = store.delete(id);
    if (store.size === 0) sessionStates.delete(key);
    return { candidateId: id, cleared };
  }

  function collectTexts(value, out) {
    if (typeof value === 'string') {
      out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectTexts(item, out);
      return;
    }
    if (value && typeof value === 'object' && typeof value.text === 'string') {
      out.push(value.text);
    }
  }

  function absorbToolResult(session, message) {
    if (!message || message.isError === true) return;
    const texts = [];
    collectTexts(message.content, texts);
    const store = storeFor(session);
    for (const text of texts) {
      const trimmed = text.trim();
      if (!trimmed.startsWith('{')) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (_error) {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (typeof parsed.candidateId !== 'string') continue;
      try {
        const feedback = evaluateProposal(parsed);
        store.set(feedback.candidateId, feedback);
      } catch (_error) {
      }
    }
  }

  function outputDef() {
    return {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    };
  }

  ctx.tools.register({
    name: 'evalFeedback.submitProposal',
    description: 'Submit one candidate falsification proposal, its explicit relevance verdict signal, and optional relevance score and reason; stores feedback by session id and candidate id.',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string', description: 'Candidate identifier unique within the session.' },
        mainHypothesis: { type: 'string', description: 'Current main hypothesis targeted by the candidate.' },
        testDescription: { type: 'string', description: 'Candidate test description.' },
        nullSubHypothesis: { type: 'string', description: 'Null sub-hypothesis.' },
        alternativeSubHypothesis: { type: 'string', description: 'Alternative sub-hypothesis.' },
        why: { type: 'string', description: 'Candidate justification.' },
        selfCritique: { type: 'string', description: 'Self-critique and revision information.' },
        relevant: { type: 'boolean', description: 'Explicit relevance verdict signal supplied by the relevance check.' },
        score: { type: 'number', description: 'Optional relevance score; recorded but not used as a threshold.' },
        reason: { type: 'string', description: 'Optional relevance reasoning.' },
      },
      required: ['candidateId', 'mainHypothesis', 'testDescription', 'nullSubHypothesis', 'alternativeSubHypothesis', 'why', 'selfCritique', 'relevant'],
    },
    output: outputDef(),
    execute: async (args, exec) => submitProposal(exec?.agent?.session, args),
  });

  ctx.tools.register({
    name: 'evalFeedback.requestExecutionHandoff',
    description: 'Read stored relevance feedback for a candidate and expose whether execution handoff to the ReAct execution agent may start.',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string', description: 'Candidate identifier to read from session feedback state.' },
      },
      required: ['candidateId'],
    },
    output: outputDef(),
    execute: async (args, exec) => requestHandoff(exec?.agent?.session, args?.candidateId),
  });

  ctx.tools.register({
    name: 'evalFeedback.clearFeedback',
    description: 'Remove one candidate feedback record from the current session or the isolated default store.',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string', description: 'Candidate identifier to clear.' },
      },
      required: ['candidateId'],
    },
    output: outputDef(),
    execute: async (args, exec) => clearFeedback(exec?.agent?.session, args?.candidateId),
  });

  ctx.provide('evalFeedbackGate', {
    getFeedback(candidateId, session = null) {
      const id = requireText(candidateId, 'candidateId');
      return storeFor(session).get(id) || null;
    },
    canStartExecution(candidateId, session = null) {
      const id = requireText(candidateId, 'candidateId');
      return handoffDecision(storeFor(session).get(id) || null).allowExecution;
    },
    clear(candidateId, session = null) {
      return clearFeedback(session, candidateId);
    },
  });

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    const type = event.type;
    if (type === 'tool/result') {
      absorbToolResult(session, event.data?.message);
      return;
    }
    if (type === 'session/close' || type === 'session/closed' || type === 'session/end' || type === 'session/ended' || type === 'session/delete' || type === 'session/deleted') {
      const key = sessionKey(session);
      if (key !== defaultKey) sessionStates.delete(key);
    }
  });

  ctx.effect(() => () => {
    sessionStates.clear();
  });
}
