// LOCKED: false
export const name = 'critic-missing-label-acceptance';

export const inject = ['tools'];

export const MISSNG_LABEL_CATEGORY = 'missing-fda-label-uncertainty';

const INDEPENDENT_REVIEWER = 'critic';
const TOOL_NAME = 'critic-missing-label-acceptance';

export function configToRule(value) {
  if (value === undefined) return { configured: false, enabled: false };
  if (typeof value !== 'boolean') throw new TypeError('acceptMissingLabelUncertainty must be a boolean when provided');
  return { configured: true, enabled: value };
}

export function decideAcceptance(input) {
  if (input === null || typeof input !== 'object') throw new TypeError('review input must be an object');
  const rule = input.rule;
  if (rule === null || typeof rule !== 'object' || typeof rule.configured !== 'boolean' || typeof rule.enabled !== 'boolean') {
    throw new TypeError('rule must contain boolean configured and enabled fields');
  }
  const responseCategory = input.responseCategory;
  if (typeof responseCategory !== 'string') throw new TypeError('responseCategory must be a string');
  const criticFeedback = input.criticFeedback;
  if (criticFeedback === null || typeof criticFeedback !== 'object') throw new TypeError('criticFeedback must be an object');
  const source = criticFeedback.source;
  const criticDecision = criticFeedback.decision;
  if (typeof source !== 'string' || (criticDecision !== 'accept' && criticDecision !== 'reject')) {
    throw new TypeError('criticFeedback requires source and decision accept or reject');
  }
  let ruleApplied = false;
  let reason = 'rule-unconfigured';
  if (rule.configured) {
    if (!rule.enabled) {
      reason = 'rule-disabled';
    } else if (source !== INDEPENDENT_REVIEWER) {
      reason = 'reviewer-not-independent';
    } else if (responseCategory !== MISSNG_LABEL_CATEGORY) {
      reason = 'response-category-not-matching';
    } else {
      ruleApplied = true;
      reason = 'accepted-missing-fda-label-uncertainty';
    }
  }
  const decision = ruleApplied ? 'accept' : criticDecision;
  const suppressRevisionRequest = ruleApplied && criticDecision === 'reject';
  const revisionRequested = ruleApplied ? false : criticDecision === 'reject';
  return {
    ruleApplied,
    autoAccepted: ruleApplied,
    originalCriticDecision: criticDecision,
    decision,
    suppressRevisionRequest,
    revisionRequested,
    reason
  };
}

export function parseReviewPayload(data) {
  if (data === null || typeof data !== 'object') throw new TypeError('review event data must be an object');
  const responseId = data.responseId;
  const responseCategory = data.responseCategory;
  const criticFeedback = data.criticFeedback;
  if (typeof responseId !== 'string' || responseId.length === 0) throw new TypeError('responseId must be a non-empty string');
  if (typeof responseCategory !== 'string' || responseCategory.length === 0) throw new TypeError('responseCategory must be a non-empty string');
  if (criticFeedback === null || typeof criticFeedback !== 'object') throw new TypeError('criticFeedback must be an object');
  return { responseId, responseCategory, criticFeedback };
}

export function createReviewState(rule = configToRule(undefined)) {
  if (rule === null || typeof rule !== 'object' || typeof rule.configured !== 'boolean' || typeof rule.enabled !== 'boolean') {
    throw new TypeError('rule must contain boolean configured and enabled fields');
  }
  return { rule: { configured: rule.configured, enabled: rule.enabled }, decisions: new Map() };
}

export function processReviewEvent(state, data) {
  if (state === null || typeof state !== 'object' || !(state.decisions instanceof Map)) {
    throw new TypeError('state must contain a decisions Map');
  }
  const payload = parseReviewPayload(data);
  const decision = decideAcceptance({
    rule: state.rule,
    responseCategory: payload.responseCategory,
    criticFeedback: payload.criticFeedback
  });
  state.decisions.set(payload.responseId, decision);
  return { responseId: payload.responseId, ...decision };
}

export function readGate(state, responseId) {
  if (typeof responseId !== 'string' || responseId.length === 0) throw new TypeError('responseId must be a non-empty string');
  const saved = state?.decisions instanceof Map ? state.decisions.get(responseId) : undefined;
  if (saved === undefined) {
    return {
      found: false,
      allowRevision: true,
      decision: null,
      autoAccepted: false,
      suppressRevisionRequest: false,
      revisionRequested: false,
      reason: 'no-acceptance-decision'
    };
  }
  return {
    found: true,
    allowRevision: saved.revisionRequested === true,
    decision: saved.decision,
    autoAccepted: saved.autoAccepted,
    suppressRevisionRequest: saved.suppressRevisionRequest,
    revisionRequested: saved.revisionRequested,
    reason: saved.reason
  };
}

function resolveSessionId(args, exec) {
  const explicit = args?.sessionId;
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;
  const agentSessionId = exec?.agent?.session?.id;
  if (typeof agentSessionId === 'string' && agentSessionId.length > 0) return agentSessionId;
  throw new Error('critic-missing-label-acceptance requires sessionId when no agent session is available');
}

export function apply(ctx, config = {}) {
  const defaultRule = configToRule(config?.acceptMissingLabelUncertainty);
  const sessions = new Map();

  const getState = (sessionId) => {
    let state = sessions.get(sessionId);
    if (state === undefined) {
      state = createReviewState(defaultRule);
      sessions.set(sessionId, state);
    }
    return state;
  };

  ctx.tools.register({
    name: TOOL_NAME,
    description: '控制 Critic 是否接受合成审阅响应中因缺少 FDA 标签信息而声明效应不确定的说明。configure 显式设置本会话接受规则；review 输入独立 Critic 的合成审阅事件并返回接受判定与修订请求状态；gate 读取该响应的 allowRevision 门控结果；reset 清理本会话状态。不读取真实标签库或临床数据。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['configure', 'review', 'gate', 'reset'] },
        sessionId: { type: 'string' },
        enabled: { type: 'boolean' },
        responseId: { type: 'string' },
        responseCategory: { type: 'string', description: '合成审阅事件类别标签；仅 missing-fda-label-uncertainty 触发本规则' },
        criticFeedback: {
          type: 'object',
          properties: {
            source: { type: 'string' },
            decision: { type: 'string', enum: ['accept', 'reject'] }
          },
          required: ['source', 'decision']
        }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (args === null || typeof args !== 'object') throw new Error('args must be an object');
      const action = args.action;
      if (typeof action !== 'string' || action.length === 0) throw new Error('action is required');
      const sessionId = resolveSessionId(args, exec);

      if (action === 'configure') {
        if (typeof args.enabled !== 'boolean') throw new Error('enabled must be a boolean for action configure');
        const state = getState(sessionId);
        state.rule = { configured: true, enabled: args.enabled };
        return { sessionId, rule: { ...state.rule } };
      }

      if (action === 'review') {
        const state = getState(sessionId);
        const result = processReviewEvent(state, {
          responseId: args.responseId,
          responseCategory: args.responseCategory,
          criticFeedback: args.criticFeedback
        });
        return { sessionId, ...result };
      }

      if (action === 'gate') {
        if (typeof args.responseId !== 'string' || args.responseId.length === 0) throw new Error('responseId is required for action gate');
        const state = sessions.get(sessionId);
        const gate = readGate(state, args.responseId);
        return { sessionId, responseId: args.responseId, ...gate };
      }

      if (action === 'reset') {
        const existed = sessions.delete(sessionId);
        return { sessionId, reset: true, existed };
      }

      throw new Error(`unknown action: ${action}`);
    }
  });

  ctx.on('session/event', (session, event) => {
    if (event === null || typeof event !== 'object' || event.type !== 'critic/review-response') return;
    const data = event.data;
    if (data === null || typeof data !== 'object') return;
    const sessionId = session?.id ?? session?.sessionId ?? data.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    try {
      const state = getState(sessionId);
      processReviewEvent(state, data);
    } catch {
    }
  });
}
