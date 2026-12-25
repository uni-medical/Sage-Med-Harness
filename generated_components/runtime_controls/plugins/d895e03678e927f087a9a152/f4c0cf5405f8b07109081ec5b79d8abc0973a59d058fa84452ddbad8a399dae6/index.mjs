// LOCKED: false
export const name = 'deduplicate-event-execution';
export const inject = ['tools'];

export const DEFAULT_KEY_FIELDS = [
  'idempotencyKey',
  'idempotency_key',
  'idempotency',
  'eventId',
  'event_id'
];

function checkKeyFields(keyFields) {
  if (!Array.isArray(keyFields) || keyFields.length === 0) {
    throw new TypeError('deduplicate-event-execution: keyFields must be a non-empty array');
  }
  for (const field of keyFields) {
    if (typeof field !== 'string' || field.trim().length === 0) {
      throw new TypeError('deduplicate-event-execution: each keyFields entry must be a non-empty string');
    }
  }
}

export function extractEventKey(args, keyFields = DEFAULT_KEY_FIELDS) {
  checkKeyFields(keyFields);
  let payload = args;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      return {
        status: 'unreadable',
        field: null,
        key: null,
        reason: 'deduplicate-event-execution: tool arguments are not valid JSON'
      };
    }
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 'none', field: null, key: null, reason: null };
  }
  for (const field of keyFields) {
    if (!Object.hasOwnProperty.call(payload, field)) continue;
    const raw = payload[field];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      return {
        status: 'invalid',
        field,
        key: null,
        reason: 'deduplicate-event-execution: event identity/idempotency key must be a non-empty string'
      };
    }
    return { status: 'found', field, key: raw, reason: null };
  }
  return { status: 'none', field: null, key: null, reason: null };
}

export function admidToolCall(records, toolName, args, keyFields = DEFAULT_KEY_FIELDS) {
  if (!(records instanceof Map)) {
    throw new TypeError('deduplicate-event-execution: execution records must be a Map');
  }
  if (typeof toolName !== 'string' || toolName.trim().length === 0) {
    return {
      allowed: false,
      governed: true,
      reason: 'deduplicate-event-execution: tool name is missing',
      recordKey: null,
      field: null,
      key: null
    };
  }
  const found = extractEventKey(args, keyFields);
  if (found.status === 'none') {
    return { allowed: true, governed: false, reason: null, recordKey: null, field: null, key: null };
  }
  if (found.status !== 'found') {
    return {
      allowed: false,
      governed: true,
      reason: found.reason,
      recordKey: null,
      field: found.field,
      key: null
    };
  }
  const recordKey = JSON.stringify([toolName, found.key]);
  if (records.has(recordKey)) {
    return {
      allowed: false,
      governed: true,
      reason: 'deduplicate-event-execution: replayed event blocked before tool execution for tool ' + toolName,
      recordKey,
      field: found.field,
      key: found.key
    };
  }
  records.set(recordKey, true);
  return {
    allowed: true,
    governed: true,
    reason: null,
    recordKey,
    field: found.field,
    key: found.key
  };
}

function resolveKeyFields(config) {
  const fields = config?.keyFields;
  if (fields === undefined) return DEFAULT_KEY_FIELDS;
  checkKeyFields(fields);
  return fields.slice();
}

export function apply(ctx, config = {}) {
  const keyFields = resolveKeyFields(config);
  const records = new Map();

  const guardHandler = (exec) => {
    try {
      if (exec === null || typeof exec !== 'object') {
        return 'deduplicate-event-execution: tool guard received no execution context';
      }
      const verdict = admidToolCall(records, exec.name, exec.arguments, keyFields);
      if (verdict.allowed === true) return undefined;
      return typeof verdict.reason === 'string' ? verdict.reason : 'deduplicate-event-execution: denied';
    } catch (error) {
      const detail = error && typeof error.message === 'string' ? error.message : 'unknown error';
      return 'deduplicate-event-execution: guard failed closed: ' + detail;
    }
  };

  const guardInstaller = typeof ctx.tools['guard'] === 'function'
    ? ctx.tools['guard']
    : (typeof ctx.tools['gurad'] === 'function' ? ctx.tools['gurad'] : null);
  if (typeof guardInstaller !== 'function') {
    throw new TypeError('deduplicate-event-execution: tool guard API is unavailable');
  }
  const disposeGuard = guardInstaller.call(ctx.tools, guardHandler);

  ctx.effect(() => () => {
    try {
      if (typeof disposeGuard === 'function') disposeGuard();
    } finally {
      records.clear();
    }
  });

  let probeExecutions = 0;
  ctx.tools.register({
    name: 'deduplicate-event-execution-probe',
    description: '合成受控操作：每次 execute 记一次真实工具执行；inspect 仅读取累计执行次数；用于核验按事件身份或幂等键在工具调用前的去重拦截，不接入任何业务系统。',
    parameters: {
      type: 'object',
      properties: {
        eventId: { type: 'string', description: '本次调用的抽象事件身份或幂等键；同工具下重复键在调用前被拦截。' },
        action: { type: 'string', enum: ['execute', 'inspect'], description: 'execute 记一次执行；inspect 只读执行次数。' }
      },
      required: ['eventId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      const action = args.action ?? 'execute';
      if (action === 'execute') probeExecutions += 1;
      return { action, executions: probeExecutions, eventId: args.eventId };
    }
  });
}
