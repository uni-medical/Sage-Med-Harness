// LOCKED: false
export const name = 'wrong-tool-reselect';
export const inject = ['agents', 'tools'];

const reviewEventType = 'review/tool-selection';
const reviewReportTool = 'wrongToolReselectReport';

export function resolveActive(config) {
  const value = config?.active;
  if (value === undefined) return true;
  return value === true;
}

export function evaluateReselection(input) {
  const data = input ?? {};
  if (data.active !== true) return { action: 'ignore', reason: 'disabled' };
  if (data.wrongToolSelection !== true) return { action: 'ignore', reason: 'not_wrong_tool_selection' };
  if (typeof data.feedback !== 'string' || data.feedback.trim() === '') {
    return { action: 'ignore', reason: 'missing_feedback' };
  }
  if (typeof data.sessionId !== 'string' || data.sessionId === '') {
    return { action: 'ignore', reason: 'missing_session' };
  }
  if (data.hasAgent !== true) return { action: 'ignore', reason: 'agent_unavailable' };
  return { action: 'reselect', sessionId: data.sessionId, feedback: data.feedback };
}

export function buildReselectionText(feedback) {
  return 'Reviewer reported that the previous tool selection was wrong. Re-select the tools using this feedback:\n' + feedback;
}

export function extractReviewEvent(event, sessionId) {
  if (!event || event.type !== reviewEventType) return null;
  const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : event;
  const sid = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : sessionId;
  if (typeof sid !== 'string' || sid === '') return null;
  return {
    sessionId: sid,
    wrongToolSelection: data.wrongToolSelection,
    feedback: data.feedback,
    decisionId: typeof data.decisionId === 'string' ? data.decisionId : undefined
  };
}

function agentSessionId(agent) {
  if (typeof agent?.id === 'string' && agent.id !== '') return agent.id;
  if (typeof agent?.session?.id === 'string' && agent.session.id !== '') return agent.session.id;
  return null;
}

export function apply(ctx, config = {}) {
  if (!ctx.agents || !ctx.tools) return;
  const active = resolveActive(config);
  const agents = new Map();

  const rememberAgent = (agent) => {
    const sid = agentSessionId(agent);
    if (sid) agents.set(sid, agent);
    return sid;
  };

  const findAgent = (sessionId, exec) => {
    const direct = exec?.agent;
    if (direct && agentSessionId(direct) === sessionId) {
      rememberAgent(direct);
      return direct;
    }
    return agents.get(sessionId) ?? null;
  };

  const handleReview = (review, exec) => {
    const agent = findAgent(review?.sessionId, exec);
    const decision = evaluateReselection({
      active,
      wrongToolSelection: review?.wrongToolSelection,
      feedback: review?.feedback,
      sessionId: review?.sessionId,
      hasAgent: Boolean(agent)
    });
    if (decision.action !== 'reselect') {
      return { triggered: false, reason: decision.reason };
    }
    const requestId = globalThis.crypto.randomUUID();
    try {
      agent.followup({
        id: requestId,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: buildReselectionText(decision.feedback) }]
      });
    } catch (error) {
      return {
        triggered: false,
        reason: 'followup_failed',
        message: error instanceof Error ? error.message : String(error)
      };
    }
    return {
      triggered: true,
      sessionId: decision.sessionId,
      decisionId: review?.decisionId ?? null,
      requestId
    };
  };

  ctx.tools.register({
    name: reviewReportTool,
    description: 'Report an abstract Reviewer judgement on Decider tool selection. When wrongToolSelection is true and feedback is non-empty, re-enter the matching session agent with a reselection followup.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session/agent id whose Decider selected tools.' },
        wrongToolSelection: { type: 'boolean', description: 'Explicit Review signal that the Decider selected wrong tools.' },
        feedback: { type: 'string', description: 'Existing Reviewer reflection feedback for the Decider decision.' },
        decisionId: { type: 'string', description: 'Optional identifier of the reviewed Decider decision.' }
      },
      required: ['sessionId', 'wrongToolSelection', 'feedback']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => handleReview({
      sessionId: args?.sessionId,
      wrongToolSelection: args?.wrongToolSelection,
      feedback: args?.feedback,
      decisionId: args?.decisionId
    }, exec)
  });

  const offAgent = ctx.on('agent/created', (payload) => {
    rememberAgent(payload?.agent);
  }, { global: true });

  const offSession = ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== reviewEventType) return;
    const review = extractReviewEvent(event, session.id);
    if (!review) return;
    review.sessionId = session.id;
    handleReview(review, null);
  }, { global: true });

  ctx.effect(() => () => {
    agents.clear();
    if (typeof offAgent === 'function') offAgent();
    if (typeof offSession === 'function') offSession();
  });
}