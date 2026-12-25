// LOCKED: false
export const name = 'approval-gated-dispatch-gate';
export const inject = ['tools'];
export const APPROVAL_GATE_SERVICE = 'approvalGatedDispatchGate';
export const DEFAULT_SCOPE = '__approval_gated_dispatch_default__';
export const APPROVAL_REQUEST_KIND = 'approval-request';

function nonemptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validState(state) {
  return Boolean(state) && state.sessions instanceof Map;
}

export function createApprovalState() {
  return { sessions: new Map() };
}

export function resolveCandidateId(rawArguments, candidateField) {
  if (!nonemptyString(candidateField)) return null;
  let args = rawArguments;
  if (typeof rawArguments === 'string') {
    try {
      args = JSON.parse(rawArguments);
    } catch {
      return null;
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  if (!Object.prototype.hasOwnProperty.call(args, candidateField)) return null;
  const value = args[candidateField];
  return nonemptyString(value) ? value : null;
}

export function sessionScopeOf(exec) {
  const candidates = [
    exec?.agent?.session?.id,
    exec?.agent?.sessionId,
    exec?.session?.id,
    exec?.sessionId,
    typeof exec?.session === 'string' ? exec.session : null
  ];
  for (const candidate of candidates) {
    if (nonemptyString(candidate)) return candidate;
  }
  return DEFAULT_SCOPE;
}

export function gateDeploymentCall(state, input) {
  if (!validState(state) || !input || !nonemptyString(input.sessionId) || !nonemptyString(input.candidateId)) {
    return { gated: true, allow: false, status: 'invalid', reason: '部署批准门控缺少有效的会话标识或候选标识，按拒绝处理。', request: null };
  }
  const sessionId = input.sessionId;
  const candidateId = input.candidateId;
  let session = state.sessions.get(sessionId);
  const record = session ? session.get(candidateId) : undefined;
  if (record && record.status === 'approved') {
    return { gated: true, allow: true, status: 'approved', reason: null, request: null };
  }
  if (record && record.status === 'rejected') {
    return { gated: true, allow: false, status: 'rejected', reason: '用户已明确拒绝候选模型「' + candidateId + '」的部署，不能放行。', request: null };
  }
  if (record && record.status === 'pending' && record.request) {
    return { gated: true, allow: false, status: 'pending', reason: record.request.message, request: { ...record.request } };
  }
  const request = {
    kind: APPROVAL_REQUEST_KIND,
    sessionId,
    candidateId,
    message: '候选模型「' + candidateId + '」尚未获得用户明确批准；部署调用已拦截，请向用户请求明确批准。'
  };
  if (!session) {
    session = new Map();
    state.sessions.set(sessionId, session);
  }
  session.set(candidateId, { status: 'pending', request });
  return { gated: true, allow: false, status: 'pending', reason: request.message, request: { ...request } };
}

export function applyUserDecision(state, input) {
  if (!validState(state) || !input || !nonemptyString(input.sessionId) || !nonemptyString(input.candidateId) || (input.decision !== 'approved' && input.decision !== 'rejected')) {
    return { ok: false, status: 'invalid', error: '用户批准事件需要 sessionId、candidateId 及 approved 或 rejected 决定。' };
  }
  let session = state.sessions.get(input.sessionId);
  if (!session) {
    session = new Map();
    state.sessions.set(input.sessionId, session);
  }
  session.set(input.candidateId, { status: input.decision, request: null });
  return { ok: true, status: input.decision };
}

export function checkToolCall(state, bindings, exec) {
  const toolName = exec && exec.name;
  if (!nonemptyString(toolName)) {
    return { gated: false, allow: true, status: 'unbound', reason: null, request: null };
  }
  if (!bindings || typeof bindings.get !== 'function') {
    return { gated: true, allow: false, status: 'invalid', reason: '部署调用绑定表不可用，按拒绝处理。', request: null };
  }
  const binding = bindings.get(toolName);
  if (binding === undefined) {
    return { gated: false, allow: true, status: 'unbound', reason: null, request: null };
  }
  if (!binding || !nonemptyString(binding.candidateField)) {
    return { gated: true, allow: false, status: 'invalid', reason: '部署调用绑定缺少非空 candidateField，按拒绝处理。', request: null };
  }
  const candidateId = resolveCandidateId(exec.arguments, binding.candidateField);
  if (candidateId === null) {
    return { gated: true, allow: false, status: 'invalid', reason: '部署调用缺少有效候选标识「' + binding.candidateField + '」，按拒绝处理。', request: null };
  }
  return gateDeploymentCall(state, { sessionId: sessionScopeOf(exec), candidateId });
}

export function apply(ctx, config = {}) {
  const bindings = new Map();
  const state = createApprovalState();

  const registerDeploymentCall = (toolName, candidateField) => {
    if (!nonemptyString(toolName)) throw new Error('approval-gated-dispatch-gate: toolName 必须是非空字符串');
    if (!nonemptyString(candidateField)) throw new Error('approval-gated-dispatch-gate: candidateField 必须是非空字符串');
    const binding = { candidateField };
    bindings.set(toolName, binding);
    return () => {
      if (bindings.get(toolName) === binding) bindings.delete(toolName);
    };
  };

  const configured = config?.deployToolBindings;
  if (configured !== undefined) {
    if (!Array.isArray(configured)) {
      throw new Error('approval-gated-dispatch-gate: deployToolBindings 必须是数组');
    }
    for (const item of configured) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('approval-gated-dispatch-gate: deployToolBindings 每项必须是 { toolName, candidateField }');
      }
      registerDeploymentCall(item.toolName, item.candidateField);
    }
  }

  const disposeGuard = ctx.tools.guard(exec => {
    try {
      const decision = checkToolCall(state, bindings, exec);
      if (decision.allow) return undefined;
      return decision.reason || '部署前未获得用户明确批准，已拦截。';
    } catch (error) {
      return '部署批准门控检查异常，按拒绝处理：' + (error && error.message ? error.message : String(error));
    }
  });

  const service = {
    registerDeploymentCall,
    submitExternalUserDecision(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, status: 'invalid', error: '用户批准事件必须是对象。' };
      }
      return applyUserDecision(state, {
        sessionId: input.sessionId,
        candidateId: input.candidateId,
        decision: input.decision
      });
    },
    pendingApprovalRequests(sessionId) {
      if (!validState(state) || !nonemptyString(sessionId)) return [];
      const session = state.sessions.get(sessionId);
      if (!session) return [];
      const requests = [];
      for (const record of session.values()) {
        if (record && record.status === 'pending' && record.request) {
          requests.push({ ...record.request });
        }
      }
      return requests;
    },
    clearCandidate(sessionId, candidateId) {
      if (!nonemptyString(sessionId) || !nonemptyString(candidateId)) return false;
      const session = state.sessions.get(sessionId);
      if (!session) return false;
      const removed = session.delete(candidateId);
      if (session.size === 0) state.sessions.delete(sessionId);
      return removed;
    },
    clearSession(sessionId) {
      if (!nonemptyString(sessionId)) return false;
      return state.sessions.delete(sessionId);
    }
  };

  ctx.provide(APPROVAL_GATE_SERVICE, service);

  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
    bindings.clear();
    state.sessions.clear();
  });
}
