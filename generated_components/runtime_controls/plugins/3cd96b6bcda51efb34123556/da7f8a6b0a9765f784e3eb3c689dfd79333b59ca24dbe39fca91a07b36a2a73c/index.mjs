// LOCKED: false
export const name = 'checkpoint-visibility-summary';
export const inject = ['systemPrompt', 'tools'];
const DEFAULT_SCOPE = '__checkpoint_visibility_summary_default__';
const VIEW_PREFIX = '[checkpoint-visibility-summary]';
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function assertHour(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(field + ' must be a non-negative finite number');
  }
  return value;
}
function assertSummary(value, field, allowEmpty) {
  if (typeof value !== 'string') {
    throw new Error(field + ' must be a string');
  }
  if (!allowEmpty && value.trim().length === 0) {
    throw new Error(field + ' must be a non-empty string');
  }
  return value;
}
function normalizeEvents(events) {
  if (!Array.isArray(events)) {
    throw new Error('events must be an array');
  }
  return events.map((event, index) => {
    if (!isPlainObject(event)) {
      throw new Error('events[' + index + '] must be an object');
    }
    assertHour(event.hour, 'events[' + index + '].hour');
    return { ...event };
  });
}
export function selectVisibleEvents(events, currentHour) {
  const hour = assertHour(currentHour, 'currentHour');
  const normalized = normalizeEvents(events);
  return normalized.filter((event) => event.hour <= hour);
}
export function buildCheckpointView(input) {
  if (!isPlainObject(input)) {
    throw new Error('view input must be an object');
  }
  const currentHour = assertHour(input.currentHour, 'currentHour');
  const previousSummary = assertSummary(input.previousSummary, 'previousSummary', true);
  const visible = selectVisibleEvents(input.events, currentHour);
  const summaryText = previousSummary.trim().length === 0 ? '(none)' : previousSummary;
  const eventsText = visible.length === 0 ? '(none)' : JSON.stringify(visible);
  return VIEW_PREFIX + '\nCurrent hour: ' + currentHour + '\nPrevious checkpoint summary:\n' + summaryText + '\nVisible synthetic events:\n' + eventsText;
}
export function createCheckpointState(input) {
  if (!isPlainObject(input)) {
    throw new Error('state input must be an object');
  }
  const currentHour = assertHour(input.currentHour, 'currentHour');
  const events = normalizeEvents(input.events);
  const previousSummary = input.previousSummary === undefined ? '' : assertSummary(input.previousSummary, 'previousSummary', true);
  return { currentHour, events, previousSummary, pendingSummary: null };
}
export function commitCheckpointState(state, input) {
  if (!isPlainObject(state) || typeof state.currentHour !== 'number' || !Array.isArray(state.events) || typeof state.previousSummary !== 'string') {
    throw new Error('valid checkpoint state is required');
  }
  if (!isPlainObject(input)) {
    throw new Error('commit input must be an object');
  }
  const summary = assertSummary(input.summary, 'summary', false);
  if (!isPlainObject(input.decision)) {
    throw new Error('decision must be a structured object');
  }
  return {
    currentHour: state.currentHour,
    events: state.events.slice(),
    previousSummary: state.previousSummary,
    pendingSummary: summary
  };
}
export function nextCheckpointState(state, nextHour) {
  if (!isPlainObject(state) || typeof state.currentHour !== 'number' || !Array.isArray(state.events) || typeof state.previousSummary !== 'string') {
    throw new Error('valid checkpoint state is required');
  }
  const hour = assertHour(nextHour, 'hour');
  if (hour <= state.currentHour) {
    throw new Error('next hour must be greater than current hour');
  }
  if (typeof state.pendingSummary !== 'string' || state.pendingSummary.trim().length === 0) {
    throw new Error('checkpoint-not-committed');
  }
  return {
    currentHour: hour,
    events: state.events.slice(),
    previousSummary: state.pendingSummary,
    pendingSummary: null
  };
}
export function renderCheckpointContext(state) {
  if (state === null || state === undefined) {
    return '';
  }
  if (!isPlainObject(state) || typeof state.currentHour !== 'number' || !Array.isArray(state.events) || typeof state.previousSummary !== 'string') {
    throw new Error('valid checkpoint state is required');
  }
  return buildCheckpointView({
    currentHour: state.currentHour,
    events: state.events,
    previousSummary: state.previousSummary
  });
}
function firstScopeId(values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return DEFAULT_SCOPE;
}
function scopeFromExec(exec) {
  return firstScopeId([
    exec?.agent?.session?.id,
    exec?.agent?.session?.sessionId,
    exec?.sessionId
  ]);
}
function scopeFromAssembly(assemblyCtx) {
  return firstScopeId([
    assemblyCtx?.session?.id,
    assemblyCtx?.agent?.session?.id,
    assemblyCtx?.sessionId
  ]);
}
export function apply(ctx, config = {}) {
  const states = new Map();
  const order = Number.isFinite(config?.order) ? config.order : 500;
  ctx.systemPrompt.section({
    name: 'checkpoint-visibility-summary/context',
    order,
    text: (assemblyCtx) => {
      const state = states.get(scopeFromAssembly(assemblyCtx));
      return state ? renderCheckpointContext(state) : '';
    }
  });
  ctx.tools.register({
    name: 'checkpoint-visibility-summary-control',
    description: '在有序合成 checkpoint 上提供可见性截断与摘要滚动控制。operation=start 设定当前小时、合成事件流和可选前序摘要；operation=commit 在提交结构化合成 decision 后保存 agent 写出的短摘要且不修改 decision；operation=next 推进到下一小时并把刚保存摘要作为下一 checkpoint 的可见前序摘要。只处理带 hour 的合成事件与合成摘要。',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['start', 'commit', 'next'] },
        hour: { type: 'number' },
        events: { type: 'array', items: { type: 'object' } },
        previousSummary: { type: 'string' },
        summary: { type: 'string' },
        decision: { type: 'object' }
      },
      required: ['operation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isPlainObject(args)) {
        throw new Error('arguments must be an object');
      }
      const operation = args.operation;
      if (typeof operation !== 'string') {
        throw new Error('operation must be a string');
      }
      const key = scopeFromExec(exec);
      if (operation === 'start') {
        const state = createCheckpointState({
          currentHour: args.hour,
          events: args.events,
          previousSummary: args.previousSummary === undefined ? '' : args.previousSummary
        });
        states.set(key, state);
        return {
          ok: true,
          operation,
          checkpointHour: state.currentHour,
          visibleEventCount: selectVisibleEvents(state.events, state.currentHour).length,
          previousSummary: state.previousSummary
        };
      }
      const current = states.get(key);
      if (!current) {
        return { ok: false, operation, reason: 'checkpoint-not-started' };
      }
      if (operation === 'commit') {
        const next = commitCheckpointState(current, {
          summary: args.summary,
          decision: args.decision
        });
        states.set(key, next);
        return {
          ok: true,
          operation,
          checkpointHour: next.currentHour,
          nextCheckpointSummary: next.pendingSummary
        };
      }
      if (operation === 'next') {
        if (current.pendingSummary === null) {
          return { ok: false, operation, reason: 'checkpoint-not-committed' };
        }
        const hour = assertHour(args.hour, 'hour');
        if (hour <= current.currentHour) {
          return { ok: false, operation, reason: 'next-hour-must-exceed-current' };
        }
        const next = nextCheckpointState(current, hour);
        states.set(key, next);
        return {
          ok: true,
          operation,
          checkpointHour: next.currentHour,
          previousSummary: next.previousSummary
        };
      }
      throw new Error('unsupported operation: ' + operation);
    }
  });
  ctx.effect(() => () => {
    states.clear();
  });
}
