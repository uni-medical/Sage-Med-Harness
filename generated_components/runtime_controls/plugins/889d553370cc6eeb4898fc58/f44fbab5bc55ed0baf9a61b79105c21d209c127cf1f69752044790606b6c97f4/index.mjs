// LOCKED: false
export const name = 'user-approval-execution-gate';
export const inject = ['tools'];
export const TOOLS = {
  action: 'user-approval-gate-action',
  followup: 'user-approval-gate-followup',
  decision: 'user-approval-gate-decision',
  inspect: 'user-approval-gate-inspect',
};

const DEFAULT_SCOPE = 'default';
const MODES = ['grant', 'request', 'amend', 'interrupt'];

export function createGateState() {
  return { scopes: new Map() };
}

function bucketOf(state, scope, create) {
  let bucket = state.scopes.get(scope);
  if (!bucket && create) {
    bucket = { actions: new Map(), executions: [] };
    state.scopes.set(scope, bucket);
  }
  return bucket || null;
}

function recordOf(state, scope, actionId) {
  const bucket = bucketOf(state, scope, false);
  return bucket ? bucket.actions.get(actionId) || null : null;
}

function readActionArgs(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.actionId !== 'string' || raw.actionId.length === 0) return null;
  if (typeof raw.action !== 'string' || typeof raw.payload !== 'string') return null;
  return { actionId: raw.actionId, action: raw.action, payload: raw.payload };
}

function readFollowupArgs(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.actionId !== 'string' || raw.actionId.length === 0) return null;
  if (typeof raw.label !== 'string') return null;
  return { actionId: raw.actionId, label: raw.label };
}

function registerPending(state, scope, args) {
  const bucket = bucketOf(state, scope, true);
  const existing = bucket.actions.get(args.actionId);
  if (existing) return existing;
  const rec = {
    actionId: args.actionId,
    proposed: { action: args.action, payload: args.payload },
    selected: { action: args.action, payload: args.payload },
    decision: null,
    status: 'pending',
    executed: false,
    followups: [],
  };
  bucket.actions.set(args.actionId, rec);
  return rec;
}

export function gateActionCall(state, scope, raw) {
  const args = readActionArgs(raw);
  if (!args) return 'invalid-action-request';
  const bucket = bucketOf(state, scope, true);
  let rec = bucket.actions.get(args.actionId);
  if (!rec) rec = registerPending(state, scope, args);
  if (rec.status === 'pending') return 'awaiting-user-decision';
  if (rec.status === 'interrupted') return 'action-interrupted';
  if (rec.status === 'ready') return undefined;
  if (rec.status === 'executed') return 'already-executed';
  return 'action-not-approved';
}

export function gateFollowupCall(state, scope, raw) {
  const args = readFollowupArgs(raw);
  if (!args) return 'invalid-followup-request';
  const rec = recordOf(state, scope, args.actionId);
  if (!rec) return 'action-not-pending';
  if (rec.status === 'pending') return 'awaiting-user-decision';
  if (rec.status === 'interrupted') return 'action-interrupted';
  if (rec.status === 'ready' || rec.status === 'executed') return undefined;
  return 'action-not-approved';
}

export function applyUserDecision(state, scope, raw) {
  if (!raw || typeof raw !== 'object') return { applied: false, reason: 'invalid-decision' };
  if (typeof raw.actionId !== 'string' || raw.actionId.length === 0) return { applied: false, reason: 'invalid-action-id' };
  if (!MODES.includes(raw.decision)) return { applied: false, reason: 'invalid-decision' };
  if (raw.modifiedAction !== undefined && typeof raw.modifiedAction !== 'string') return { applied: false, reason: 'invalid-modification' };
  if (raw.modifiedPayload !== undefined && typeof raw.modifiedPayload !== 'string') return { applied: false, reason: 'invalid-modification' };
  const rec = recordOf(state, scope, raw.actionId);
  if (!rec) return { applied: false, reason: 'unknown-action' };
  if (rec.status === 'executed') return { applied: false, reason: 'already-executed' };
  if (rec.status === 'interrupted') return { applied: false, reason: 'already-interrupted' };
  if (raw.decision === 'interrupt') {
    rec.status = 'interrupted';
    rec.decision = 'interrupt';
    return { applied: true, actionId: rec.actionId, status: rec.status, decision: rec.decision };
  }
  if (raw.decision === 'amend') {
    const hasAction = typeof raw.modifiedAction === 'string' && raw.modifiedAction.length > 0;
    const hasPayload = typeof raw.modifiedPayload === 'string';
    if (!hasAction && !hasPayload) return { applied: false, reason: 'missing-modification' };
    if (hasAction) rec.selected.action = raw.modifiedAction;
    if (hasPayload) rec.selected.payload = raw.modifiedPayload;
    rec.decision = 'amend';
    rec.status = 'ready';
    return {
      applied: true,
      actionId: rec.actionId,
      status: rec.status,
      decision: rec.decision,
      selected: { action: rec.selected.action, payload: rec.selected.payload },
    };
  }
  rec.decision = raw.decision;
  rec.status = 'ready';
  return {
    applied: true,
    actionId: rec.actionId,
    status: rec.status,
    decision: rec.decision,
    selected: { action: rec.selected.action, payload: rec.selected.payload },
  };
}

export function executeAction(state, scope, raw) {
  const args = readActionArgs(raw);
  if (!args) return { executed: false, reason: 'invalid-action-request' };
  const rec = recordOf(state, scope, args.actionId);
  if (!rec) {
    const bucket = bucketOf(state, scope, true);
    bucket.executions.push({ actionId: args.actionId, kind: 'action', action: args.action, payload: args.payload, gated: false });
    return { executed: true, actionId: args.actionId, action: args.action, payload: args.payload, gated: false };
  }
  if (rec.status === 'pending') return { executed: false, reason: 'awaiting-user-decision' };
  if (rec.status === 'interrupted') return { executed: false, reason: 'action-interrupted' };
  if (rec.executed) return { executed: false, reason: 'already-executed' };
  if (rec.status !== 'ready') return { executed: false, reason: 'action-not-approved' };
  const chosen = rec.selected;
  const bucket = bucketOf(state, scope, true);
  bucket.executions.push({ actionId: rec.actionId, kind: 'action', action: chosen.action, payload: chosen.payload, gated: true });
  rec.executed = true;
  rec.status = 'executed';
  return { executed: true, actionId: rec.actionId, action: chosen.action, payload: chosen.payload, gated: true };
}

export function executeFollowup(state, scope, raw) {
  const args = readFollowupArgs(raw);
  if (!args) return { logged: false, reason: 'invalid-followup-request' };
  const rec = recordOf(state, scope, args.actionId);
  const bucket = bucketOf(state, scope, true);
  if (!rec) {
    bucket.executions.push({ actionId: args.actionId, kind: 'followup', label: args.label, gated: false });
    return { logged: true, actionId: args.actionId, label: args.label, gated: false };
  }
  if (rec.status === 'pending') return { logged: false, reason: 'awaiting-user-decision' };
  if (rec.status === 'interrupted') return { logged: false, reason: 'action-interrupted' };
  if (rec.status !== 'ready' && rec.status !== 'executed') return { logged: false, reason: 'action-not-approved' };
  bucket.executions.push({ actionId: args.actionId, kind: 'followup', label: args.label, gated: true });
  rec.followups.push(args.label);
  return { logged: true, actionId: args.actionId, label: args.label, gated: true };
}

export function inspectScope(state, scope) {
  const bucket = bucketOf(state, scope, false);
  if (!bucket) return { actions: [], executions: [] };
  const actions = [];
  for (const rec of bucket.actions.values()) {
    actions.push({
      actionId: rec.actionId,
      proposed: { action: rec.proposed.action, payload: rec.proposed.payload },
      selected: { action: rec.selected.action, payload: rec.selected.payload },
      decision: rec.decision,
      status: rec.status,
      executed: rec.executed,
      followups: [...rec.followups],
    });
  }
  return { actions, executions: bucket.executions.map(item => ({ ...item })) };
}

function scopeOf(exec) {
  const session = exec?.agent?.session;
  const sid = session?.id ?? session?.header?.id ?? exec?.sessionId;
  return typeof sid === 'string' && sid.length > 0 ? sid : DEFAULT_SCOPE;
}

function parseHostArgs(raw) {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return null;
    }
  }
  if (raw && typeof raw === 'object') return raw;
  return null;
}

function guardCall(state, exec) {
  try {
    const toolName = exec?.name;
    if (toolName !== TOOLS.action && toolName !== TOOLS.followup) return undefined;
    const scope = scopeOf(exec);
    const args = parseHostArgs(exec?.arguments);
    if (toolName === TOOLS.action) return gateActionCall(state, scope, args);
    return gateFollowupCall(state, scope, args);
  } catch (error) {
    return 'user-approval-gate: failed-closed';
  }
}

export function apply(ctx, config = {}) {
  const state = createGateState();
  let dispose;
  if (typeof ctx.tools.guard === 'function') {
    dispose = ctx.tools.guard(exec => guardCall(state, exec));
  } else if (typeof ctx.tools['guard'] === 'function') {
    dispose = ctx.tools['guard'](exec => guardCall(state, exec));
  } else {
    throw new Error('user-approval-gate: host tool guard is unavailable');
  }
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
    state.scopes.clear();
  });
  ctx.tools.register({
    name: TOOLS.action,
    description: '受用户审批门控的合成动作执行器：首次调用登记待执行动作并拦截；仅在用户 grant/request/amend 后执行生效版本；interrupt 后不执行。只处理抽象合成状态。',
    parameters: {
      type: 'object',
      properties: {
        actionId: { type: 'string' },
        action: { type: 'string' },
        payload: { type: 'string' },
      },
      required: ['actionId', 'action', 'payload'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => executeAction(state, scopeOf(exec), args),
  });
  ctx.tools.register({
    name: TOOLS.followup,
    description: '受用户审批门控的后续合成工具操作：仅在对应动作已经批准、请求或修改且未中断时记录后续操作。',
    parameters: {
      type: 'object',
      properties: {
        actionId: { type: 'string' },
        label: { type: 'string' },
      },
      required: ['actionId', 'label'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => executeFollowup(state, scopeOf(exec), args),
  });
  ctx.tools.register({
    name: TOOLS.decision,
    description: '记录用户对合成待执行动作的决定：grant 批准、request 明确请求、amend 执行前修改、interrupt 中断。',
    parameters: {
      type: 'object',
      properties: {
        actionId: { type: 'string' },
        decision: { type: 'string', enum: ['grant', 'request', 'amend', 'interrupt'] },
        modifiedAction: { type: 'string' },
        modifiedPayload: { type: 'string' },
      },
      required: ['actionId', 'decision'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => applyUserDecision(state, scopeOf(exec), args),
  });
  ctx.tools.register({
    name: TOOLS.inspect,
    description: '读取当前会话作用域内的合成动作及其执行记录，用于核对审批门控效果。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => inspectScope(state, scopeOf(exec)),
  });
}
