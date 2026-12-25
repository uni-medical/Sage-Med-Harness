// LOCKED: false
export const name = 'tool-only-data-access';
export const inject = ['tools'];

const CLASSES = ['metadata', 'aggregate', 'records'];
const DEFAULT_TOKENS = {
  metadata: ['metadata'],
  aggregate: ['aggregate', 'aggregate-statistics'],
  records: ['records', 'record', 'raw-records', 'raw-record', 'patient-records', 'patient-record']
};

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNameList(value) {
  if (typeof value === 'string') {
    const token = value.trim();
    return token === '' ? null : [token];
  }
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (typeof item !== 'string') return null;
      const token = item.trim();
      if (token === '') return null;
      out.push(token);
    }
    return out;
  }
  return null;
}

function addAll(target, values) {
  for (let i = 0; i < values.length; i += 1) target.add(values[i]);
}

function errorPolicy(message) {
  return {
    error: message,
    requestField: 'dataClass',
    tokensByClass: new Map(),
    allowedClasses: new Set(),
    capabilitiyTools: null,
    recordTools: new Set()
  };
}

export function normalizePolicy(config = {}) {
  const raw = config === undefined ? {} : config;
  if (!isPlainObject(raw)) return errorPolicy('configuration-error: data access policy must be an object');
  let requestField = 'dataClass';
  if (raw.requestField !== undefined) {
    if (typeof raw.requestField !== 'string' || raw.requestField.trim() === '') {
      return errorPolicy('configuration-error: requestField must be a non-empty string');
    }
    requestField = raw.requestField.trim();
  }
  if (raw.classTokens !== undefined && !isPlainObject(raw.classTokens)) {
    return errorPolicy('configuration-error: classTokens must be an object');
  }
  const tokensByClass = new Map();
  for (let i = 0; i < CLASSES.length; i += 1) {
    const cls = CLASSES[i];
    let list = DEFAULT_TOKENS[cls];
    if (raw.classTokens !== undefined && raw.classTokens[cls] !== undefined) {
      list = toNameList(raw.classTokens[cls]);
      if (list === null) return errorPolicy('configuration-error: classTokens.' + cls + ' must be a string or an array of non-empty strings');
    }
    for (let j = 0; j < list.length; j += 1) {
      const token = list[j];
      if (tokensByClass.has(token)) return errorPolicy('configuration-error: class token ' + token + ' is mapped to more than one class');
      tokensByClass.set(token, cls);
    }
  }
  let allowedList = ['metadata', 'aggregate'];
  if (raw.allowedClasses !== undefined) {
    if (!Array.isArray(raw.allowedClasses)) return errorPolicy('configuration-error: allowedClasses must be an array');
    allowedList = [];
    for (let i = 0; i < raw.allowedClasses.length; i += 1) {
      const cls = raw.allowedClasses[i];
      if (cls !== 'metadata' && cls !== 'aggregate') {
        return errorPolicy('configuration-error: allowedClasses may contain only metadata and aggregate');
      }
      allowedList.push(cls);
    }
  }
  let capabilitiyTools = null;
  if (raw.capabilityTools !== undefined) {
    if (!isPlainObject(raw.capabilityTools)) return errorPolicy('configuration-error: capabilityTools must be an object');
    const cap = { metadata: new Set(), aggregate: new Set() };
    const capClasses = ['metadata', 'aggregate'];
    for (let i = 0; i < capClasses.length; i += 1) {
      const cls = capClasses[i];
      if (raw.capabilityTools[cls] !== undefined) {
        const names = toNameList(raw.capabilityTools[cls]);
        if (names === null) return errorPolicy('configuration-error: capabilityTools.' + cls + ' must be a string or an array of non-empty strings');
        addAll(cap[cls], names);
      }
    }
    capabilitiyTools = cap;
  }
  const recordTools = new Set();
  if (raw.recordTools !== undefined) {
    const names = toNameList(raw.recordTools);
    if (names === null) return errorPolicy('configuration-error: recordTools must be a string or an array of non-empty strings');
    addAll(recordTools, names);
  }
  return {
    error: null,
    requestField,
    tokensByClass,
    allowedClasses: new Set(allowedList),
    capabilitiyTools,
    recordTools
  };
}

function parseArguments(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) return { ok: true, value: parsed };
      return { ok: false, value: null };
    } catch (error) {
      return { ok: false, value: null };
    }
  }
  if (isPlainObject(raw)) return { ok: true, value: raw };
  return { ok: false, value: null };
}

function deny(reason) {
  return { action: 'deny', class: null, reason };
}

function decideWithPolicy(exec, policy) {
  if (!policy || policy.error) return deny(policy && policy.error ? policy.error : 'configuration-error: missing policy');
  if (!isPlainObject(exec)) return deny('invalid tool execution context');
  if (typeof exec.name !== 'string' || exec.name.trim() === '') return deny('missing tool name');
  const toolName = exec.name;
  if (policy.recordTools.has(toolName)) return deny('record-level raw data access is denied');
  const parsed = parseArguments(exec.arguments);
  if (!parsed.ok) return deny('invalid tool arguments for data access check');
  const args = parsed.value;
  if (!(policy.requestField in args)) return { action: 'allow', class: null, reason: null };
  const token = args[policy.requestField];
  if (typeof token !== 'string' || token.trim() === '') return deny('invalid data class request');
  const cls = policy.tokensByClass.get(token);
  if (cls === undefined) return deny('unknown data class request');
  if (cls === 'records') return deny('record-level raw data access is denied');
  if (!policy.allowedClasses.has(cls)) return deny('data class ' + cls + ' is not allowed by runtime policy');
  if (policy.capabilitiyTools !== null) {
    const toolSet = policy.capabilitiyTools[cls];
    if (toolSet === undefined || !toolSet.has(toolName)) return deny('tool capability ' + toolName + ' is not configured for ' + cls + ' access');
  }
  return { action: 'allow', class: cls, reason: null };
}

export function decideDataRequest(exec, config = {}) {
  return decideWithPolicy(exec, normalizePolicy(config));
}

export function createDataGate(config = {}) {
  const policy = normalizePolicy(config);
  return {
    policy,
    check(exec) {
      return decideWithPolicy(exec, policy);
    }
  };
}

export function installGuard(registerGuard, config = {}) {
  if (typeof registerGuard !== 'function') throw new Error('ctx.tools.guard is required');
  const gate = createDataGate(config);
  const dispose = registerGuard((exec) => {
    try {
      const decision = gate.check(exec);
      if (decision.action === 'allow') return undefined;
      return decision.reason === null ? 'data access denied' : decision.reason;
    } catch (error) {
      return 'data access check failed';
    }
  });
  return { policy: gate.policy, check: gate.check, dispose };
}

export function apply(ctx, config = {}) {
  const gate = createDataGate(config);
  const wrappedNames = new Set();
  const originalRegister = ctx.tools.register;
  if (typeof originalRegister === 'function') {
    try {
      ctx.tools.register = function (definition) {
        if (isPlainObject(definition) && typeof definition.execute === 'function') {
          const toolName = typeof definition.name === 'string' ? definition.name : '';
          const originalExecute = definition.execute;
          const wrapped = {};
          for (const key in definition) wrapped[key] = definition[key];
          wrapped.execute = async function (args, exec) {
            let decision;
            try {
              decision = gate.check({ name: toolName, arguments: args });
            } catch (error) {
              void error;
              decision = deny('data access check failed');
            }
            if (decision && decision.action === 'allow') return originalExecute.call(this, args, exec);
            const reason = decision && typeof decision.reason === 'string' && decision.reason !== ''
              ? decision.reason
              : 'data access denied';
            return { allowed: false, reason };
          };
          if (toolName !== '') wrappedNames.add(toolName);
          return originalRegister.call(ctx.tools, wrapped);
        }
        return originalRegister.call(ctx.tools, definition);
      };
    } catch (error) {
      void error;
    }
  }
  const dispose = ctx.tools.guard((exec) => {
    try {
      if (isPlainObject(exec) && typeof exec.name === 'string' && wrappedNames.has(exec.name)) return undefined;
      const decision = gate.check(exec);
      if (decision.action === 'allow') return undefined;
      return decision.reason === null ? 'data access denied' : decision.reason;
    } catch (error) {
      return 'data access check failed';
    }
  });
  ctx.effect(() => () => {
    if (typeof originalRegister === 'function') {
      try {
        ctx.tools.register = originalRegister;
      } catch (error) {
        void error;
      }
    }
    if (typeof dispose === 'function') {
      try {
        dispose();
      } catch (error) {
        void error;
      }
    }
  });
}
