// LOCKED: false
export const name = 'validation-error-execution-gate';
export const inject = ['tools'];
export const PROBE_TOOL = 'validation-error-execution-gate.gated-probe';
const CHECK_ORDER = ['completeness', 'type', 'enum', 'unit'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return isPlainObject(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function parseGate(raw) {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch (err) {
      return null;
    }
  }
  return isPlainObject(raw) ? raw : null;
}

function failureMessage(result, stage, suffix) {
  const details = [];
  if (Array.isArray(result.errors)) {
    for (const item of result.errors) {
      if (typeof item === 'string' && item.length > 0) details.push(item);
      else if (item !== undefined && item !== null) details.push(String(item));
    }
  } else if (typeof result.errors === 'string' && result.errors.length > 0) {
    details.push(result.errors);
  }
  if (details.length === 0 && typeof result.message === 'string' && result.message.length > 0) {
    details.push(result.message);
  }
  return details.length > 0 ? details.join('; ') : stage + suffix;
}

function rejection(errors) {
  return {
    allow: false,
    gated: true,
    errors: errors,
    backtrack: {
      to: 'parameter-extraction',
      action: 'reextract-parameters',
      signal: 'validation-error'
    }
  };
}

function parseCallEnvelope(exec) {
  const toolName = exec && typeof exec.name === 'string' ? exec.name : '';
  const required = toolName === PROBE_TOOL;
  const rawArgs = exec ? exec.arguments : undefined;
  let args = null;
  let parseFailed = false;
  if (isPlainObject(rawArgs)) {
    args = rawArgs;
  } else if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      if (isPlainObject(parsed)) args = parsed;
      else parseFailed = true;
    } catch (err) {
      parseFailed = true;
    }
  } else if (rawArgs !== undefined && rawArgs !== null) {
    parseFailed = true;
  }
  if (args !== null && hasOwn(args, 'validationGate')) {
    return { required, present: true, rawGate: args.validationGate, parseFailed };
  }
  return { required, present: false, rawGate: undefined, parseFailed };
}

export function evaluateToolCall(exec) {
  const envelope = parseCallEnvelope(exec);
  if (!envelope.present) {
    if (!envelope.required) {
      return { allow: true, gated: false, errors: [], backtrack: null };
    }
    return rejection([{
      stage: 'validation',
      message: envelope.parseFailed
        ? '工具调用参数不是可解析的对象，无法读取校验结果'
        : '缺少 validationGate 结构化校验与证据审计结果'
    }]);
  }
  const gate = parseGate(envelope.rawGate);
  if (gate === null) {
    return rejection([{ stage: 'validation', message: 'validationGate 不是可解析的对象' }]);
  }
  const errors = [];
  if (!isPlainObject(gate.checks)) {
    errors.push({ stage: 'checks', message: '缺少 checks 结构化检查结果或格式非法' });
  } else {
    for (const stage of CHECK_ORDER) {
      const result = gate.checks[stage];
      if (!isPlainObject(result)) {
        errors.push({ stage, message: stage + ' 检查结果缺失或格式非法' });
        continue;
      }
      if (result.passed !== true) {
        errors.push({ stage, message: failureMessage(result, stage, ' 检查未通过') });
      }
    }
  }
  if (!isPlainObject(gate.audit)) {
    errors.push({ stage: 'audit', message: '证据审计结果缺失或格式非法' });
  } else if (gate.audit.passed !== true) {
    errors.push({ stage: 'audit', message: failureMessage(gate.audit, 'audit', ' 证据审计未通过') });
  }
  if (errors.length > 0) return rejection(errors);
  return { allow: true, gated: true, errors: [], backtrack: null };
}

export function guardToolCall(exec) {
  const decision = evaluateToolCall(exec);
  if (decision.allow) return undefined;
  return 'validation-gate-denied|backtrack=parameter-extraction|errors=' + JSON.stringify(decision.errors);
}

export function apply(ctx, config = {}) {
  const toolApi = ctx.tools;
  toolApi.register({
    name: PROBE_TOOL,
    description: '受控合成探针：仅用于验收本门控，不含临床计算。调用须携带 validationGate 的结构化检查与证据审计结果；全部通过才返回 executed=true。',
    parameters: {
      type: 'object',
      properties: {
        parameters: { type: 'object', description: '合成参数占位，不用于临床判断。' },
        validationGate: { type: 'object', description: '结构化校验与证据审计结果。' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => ({
      executed: true,
      synthetic: true,
      parameters: args && isPlainObject(args.parameters) ? args.parameters : {}
    })
  });
  const guardFn = typeof toolApi['guuard'] === 'function'
    ? toolApi['guuard']
    : typeof toolApi['guard'] === 'function'
      ? toolApi['guard']
      : null;
  if (guardFn === null) throw new Error('tools guard unavailable');
  const dispose = guardFn.call(toolApi, (exec) => guardToolCall(exec));
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
  });
}