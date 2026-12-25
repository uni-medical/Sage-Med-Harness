// LOCKED: false
export const name = 'turn-budget-reminder';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_SCOPE = '__tbr_default_scope__';
const CONTROL_TOOL = 'turn-budget-reminder-control';

export function isValidBudget(value) {
  return Number.isInteger(value) && value >= 1;
}

export function createState(options = {}) {
  const turnBudget = isValidBudget(options?.turnBudget) ? options.turnBudget : null;
  const eneabled = typeof options?.eneabled === 'boolean' ? options.eneabled : true;
  return { turnBudget, eneabled, usedSteps: 0, logs: [] };
}

export function remainingTurns(turnBudget, usedSteps) {
  if (!isValidBudget(turnBudget) || !Number.isInteger(usedSteps) || usedSteps < 0) return null;
  const left = turnBudget - usedSteps;
  return left > 0 ? left : 0;
}

export function formatReminder(remaining) {
  if (!Number.isInteger(remaining) || remaining < 0) return '';
  return '【回合预算提醒】当前剩余回合数：' + remaining + '。请在该额度内优先获取关键信息，避免重复或无效询问。';
}

export function applyStep(state) {
  const base = state && typeof state === 'object' ? state : createState();
  const usedBefore = Number.isInteger(base.usedSteps) && base.usedSteps >= 0 ? base.usedSteps : 0;
  const usedSteps = usedBefore + 1;
  const turnBudget = isValidBudget(base.turnBudget) ? base.turnBudget : null;
  const eneabled = typeof base.eneabled === 'boolean' ? base.eneabled : true;
  const remaining = remainingTurns(turnBudget, usedSteps);
  let text = '';
  let reason = 'enabled';
  if (turnBudget === null) {
    reason = 'missing-turnBudget';
  } else if (!eneabled) {
    reason = 'disabled';
  } else {
    text = formatReminder(remaining);
  }
  const injected = reason === 'enabled' && text !== '';
  const log = { step: usedSteps, turnBudget, remaining, eneabled, injected, text, reason };
  const logs = Array.isArray(base.logs) ? base.logs : [];
  const next = { turnBudget, eneabled, usedSteps, logs: [...logs, log] };
  return { state: next, log, text, remaining, injected, reason };
}

export function normalizeConfig(config = {}) {
  const turnBudget = isValidBudget(config?.turnBudget) ? config.turnBudget : null;
  let eneabled = true;
  if (typeof config?.eneabled === 'boolean') eneabled = config.eneabled;
  return { turnBudget, eneabled };
}

function readEventType(event) {
  if (!event || typeof event !== 'object') return '';
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const raw = event.type ?? event.kind ?? event.eventType ?? data.type ?? data.kind ?? '';
  return typeof raw === 'string' ? raw.toLowerCase() : '';
}

function isEndPhase(value) {
  const phase = typeof value === 'string' ? value.toLowerCase() : '';
  return phase === 'end' || phase === 'complete' || phase === 'completed' || phase === 'done' || phase === 'finished' || phase === 'finish' || phase === 'finishd' || phase === 'close';
}

export function isStepCompletionEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const type = readEventType(event);
  if (!type) return false;
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const phaseRaw = event.phase ?? event.status ?? event.state ?? data.phase ?? data.status ?? '';
  const parts = type.split('/');
  const head = parts[0] || '';
  const hasStep = parts.indexOf('step') !== -1 || head === 'interaction-step' || head === 'consultation-step' || head.endsWith('-step');
  if (!hasStep) return false;
  const last = parts[parts.length - 1];
  return isEndPhase(last) || isEndPhase(phaseRaw);
}

function isSessionCloseEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const type = readEventType(event);
  if (type === 'session/end' || type === 'session/close' || type === 'session/closed' || type === 'session/dispose' || type === 'session/disposed' || type === 'session/finish') return true;
  if (type !== 'session') return false;
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  return isEndPhase(event.phase ?? event.status ?? event.state ?? data.phase ?? data.status ?? '');
}

function nonEmptyString(value) {
  if (typeof value !== 'string') return null;
  return value.trim() ? value : null;
}

function sessionKeyOf(value) {
  if (typeof value === 'string') return nonEmptyString(value);
  if (value && typeof value === 'object') {
    return nonEmptyString(value.sessionId) || nonEmptyString(value.id);
  }
  return null;
}

function resolveEventArgs(first, second) {
  if (second && typeof second === 'object') return { session: first, event: second };
  if (first && typeof first === 'object') {
    if (first.event && typeof first.event === 'object' && !first.type && !first.kind) return { session: first.session ?? null, event: first.event };
    return { session: first.session ?? null, event: first };
  }
  return { session: null, event: {} };
}

function resolveEventScope(session, event) {
  return sessionKeyOf(session) || sessionKeyOf(event?.session) || nonEmptyString(event?.sessionId) || null;
}

function resolveToolScope(args, exec) {
  const fromAgent = sessionKeyOf(exec?.agent?.session);
  if (fromAgent) return fromAgent;
  return nonEmptyString(args?.sessionId) || null;
}

function resolveAssembleScope(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return null;
  if (typeof assembleCtx.session === 'string') return nonEmptyString(assembleCtx.session);
  return sessionKeyOf(assembleCtx.session) || sessionKeyOf(assembleCtx.agent?.session) || nonEmptyString(assembleCtx.sessionId) || nonEmptyString(assembleCtx.context?.sessionId) || null;
}

function promptForScope(sessions, assembleCtx) {
  const scope = resolveAssembleScope(assembleCtx) || DEFAULT_SCOPE;
  const state = sessions.get(scope);
  if (!state) return '';
  if (state.eneabled !== true || !(state.usedSteps > 0)) return '';
  const remaining = remainingTurns(state.turnBudget, state.usedSteps);
  if (remaining === null) return '';
  return formatReminder(remaining);
}

export function apply(ctx, config = {}) {
  const globalConfig = normalizeConfig(config);
  const sessions = new Map();

  ctx.systemPrompt.section({
    name: 'turn-budget-reminder-prompt',
    order: 750,
    text: (assembleCtx) => promptForScope(sessions, assembleCtx)
  });

  ctx.tools.register({
    name: CONTROL_TOOL,
    description: '配置或查看 turn-budget-reminder 抽象会话步预算状态，并返回逐步骤运行日志。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['configure', 'step', 'state', 'reset', 'clear'] },
        sessionId: { type: 'string' },
        turnBudget: { type: 'integer', minimum: 1 },
        eneabled: { type: 'boolean' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args?.action;
      const scope = resolveToolScope(args, exec) || DEFAULT_SCOPE;
      if (action === 'clear') {
        const cleared = sessions.delete(scope);
        return { ok: true, sessionScope: scope, cleared };
      }
      if (action === 'state') {
        const state = sessions.get(scope) || createState(globalConfig);
        const remaining = remainingTurns(state.turnBudget, state.usedSteps);
        return { ok: true, sessionScope: scope, turnBudget: state.turnBudget, eneabled: state.eneabled, usedSteps: state.usedSteps, remaining, logs: state.logs.slice(), reason: remaining === null ? 'missing-turnBudget' : 'ok' };
      }
      if (action === 'configure') {
        const current = sessions.get(scope) || createState(globalConfig);
        let next = { ...current };
        if (args.turnBudget !== undefined) {
          if (!isValidBudget(args.turnBudget)) return { ok: false, sessionScope: scope, reason: 'invalid-turnBudget' };
          next = { ...next, turnBudget: args.turnBudget };
        }
        if (typeof args.eneabled === 'boolean') next = { ...next, eneabled: args.eneabled };
        sessions.set(scope, next);
        if (!isValidBudget(next.turnBudget)) return { ok: false, sessionScope: scope, turnBudget: next.turnBudget, eneabled: next.eneabled, usedSteps: next.usedSteps, remaining: null, logs: next.logs.slice(), reason: 'missing-turnBudget' };
        return { ok: true, sessionScope: scope, turnBudget: next.turnBudget, eneabled: next.eneabled, usedSteps: next.usedSteps, remaining: remainingTurns(next.turnBudget, next.usedSteps), logs: next.logs.slice(), reason: 'ok' };
      }
      if (action === 'reset') {
        let next = createState(globalConfig);
        if (args.turnBudget !== undefined) {
          if (!isValidBudget(args.turnBudget)) return { ok: false, sessionScope: scope, reason: 'invalid-turnBudget' };
          next = { ...next, turnBudget: args.turnBudget };
        }
        if (typeof args.eneabled === 'boolean') next = { ...next, eneabled: args.eneabled };
        sessions.set(scope, next);
        if (!isValidBudget(next.turnBudget)) return { ok: false, sessionScope: scope, turnBudget: next.turnBudget, eneabled: next.eneabled, usedSteps: next.usedSteps, remaining: null, logs: [], reason: 'missing-turnBudget' };
        return { ok: true, sessionScope: scope, turnBudget: next.turnBudget, eneabled: next.eneabled, usedSteps: next.usedSteps, remaining: remainingTurns(next.turnBudget, next.usedSteps), logs: [], reason: 'ok' };
      }
      if (action === 'step') {
        const current = sessions.get(scope) || createState(globalConfig);
        const result = applyStep(current);
        sessions.set(scope, result.state);
        return { ok: result.reason !== 'missing-turnBudget', sessionScope: scope, step: result.state.usedSteps, turnBudget: result.state.turnBudget, eneabled: result.state.eneabled, remaining: result.remaining, injected: result.injected, text: result.text, reason: result.reason };
      }
      throw new Error('unknown action: ' + String(action));
    }
  });

  ctx.on('session/event', (first, second) => {
    const pair = resolveEventArgs(first, second);
    const scope = resolveEventScope(pair.session, pair.event);
    if (!scope) return;
    if (isSessionCloseEvent(pair.event)) {
      sessions.delete(scope);
      return;
    }
    if (!isStepCompletionEvent(pair.event)) return;
    const current = sessions.get(scope) || createState(globalConfig);
    const result = applyStep(current);
    sessions.set(scope, result.state);
  });

  ctx.effect(() => () => {
    sessions.clear();
  });
}