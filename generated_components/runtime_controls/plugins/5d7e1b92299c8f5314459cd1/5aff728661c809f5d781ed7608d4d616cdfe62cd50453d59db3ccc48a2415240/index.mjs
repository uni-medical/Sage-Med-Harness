// LOCKED: false
export const name = 'role-access-control';

export const inject = ['tools'];

const READ_TOOL = 'role-access-control-read';
const SERVICE_NAME = 'roleAccessControl';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function owns(object, key) {
  return object !== null && object !== undefined && Object.prototype.hasOwnProperty.call(object, key);
}

function isSafeKey(key) {
  return typeof key === 'string' && key.length > 0 && key !== '__proto__' && key !== 'prototype' && key !== 'constructor';
}

export function normalisePolicy(input) {
  if (!isPlainObject(input)) {
    throw new Error('policy must be an object');
  }
  if (!Array.isArray(input.controlledTools)) {
    throw new Error('policy.controlledTools must be an array');
  }
  const controlledTools = [];
  for (const item of input.controlledTools) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new Error('controlledTools must contain non-empty strings');
    }
    if (!controlledTools.includes(item)) {
      controlledTools.push(item);
    }
  }
  if (!isPlainObject(input.roles)) {
    throw new Error('policy.roles must be an object');
  }
  const roles = {};
  for (const roleKey of Object.keys(input.roles)) {
    if (!isSafeKey(roleKey)) {
      throw new Error('invalid role name');
    }
    const roleInput = input.roles[roleKey];
    if (!isPlainObject(roleInput) || !isPlainObject(roleInput.tasks)) {
      throw new Error('each role must contain a tasks object');
    }
    const tasks = {};
    for (const taskKey of Object.keys(roleInput.tasks)) {
      if (!isSafeKey(taskKey)) {
        throw new Error('invalid task name');
      }
      const ruleInput = roleInput.tasks[taskKey];
      if (!isPlainObject(ruleInput) || !Array.isArray(ruleInput.tools) || !Array.isArray(ruleInput.necessaryData)) {
        throw new Error('each task must contain tools and necessaryData arrays');
      }
      const tools = [];
      for (const item of ruleInput.tools) {
        if (typeof item !== 'string' || item.length === 0) {
          throw new Error('task tools must contain non-empty strings');
        }
        if (!tools.includes(item)) {
          tools.push(item);
        }
      }
      const necessaryData = [];
      for (const item of ruleInput.necessaryData) {
        if (!isSafeKey(item)) {
          throw new Error('necessaryData must contain safe non-empty strings');
        }
        if (!necessaryData.includes(item)) {
          necessaryData.push(item);
        }
      }
      tasks[taskKey] = { tools, necessaryData };
    }
    roles[roleKey] = { tasks };
  }
  return { controlledTools, roles };
}

export function evaluateAccess(policy, request) {
  if (policy === null || policy === undefined) {
    return { governed: false, allowed: true, reason: null };
  }
  let norm;
  try {
    norm = normalisePolicy(policy);
  } catch (error) {
    return { governed: true, allowed: false, reason: 'invalid role-permission policy' };
  }
  const req = isPlainObject(request) ? request : {};
  const tool = typeof req.tool === 'string' && req.tool.length > 0 ? req.tool : null;
  if (tool === null) {
    return { governed: true, allowed: false, reason: 'missing tool name' };
  }
  if (!norm.controlledTools.includes(tool)) {
    return { governed: false, allowed: true, reason: null };
  }
  const role = typeof req.role === 'string' && req.role.length > 0 ? req.role : null;
  if (role === null) {
    return { governed: true, allowed: false, reason: 'missing role in access request' };
  }
  if (!isSafeKey(role) || !owns(norm.roles, role)) {
    return { governed: true, allowed: false, reason: 'role is not declared in policy' };
  }
  const task = typeof req.task === 'string' && req.task.length > 0 ? req.task : null;
  if (task === null) {
    return { governed: true, allowed: false, reason: 'missing task in access request' };
  }
  if (!isSafeKey(task) || !owns(norm.roles[role].tasks, task)) {
    return { governed: true, allowed: false, reason: 'task is not declared for role' };
  }
  const rule = norm.roles[role].tasks[task];
  if (!rule.tools.includes(tool)) {
    return { governed: true, allowed: false, reason: 'tool not allowed for role task' };
  }
  const fieldsInput = req.fields;
  const fields = [];
  if (fieldsInput === null || fieldsInput === undefined) {
    if (rule.necessaryData.length > 0) {
      return { governed: true, allowed: false, reason: 'missing data field list' };
    }
  } else {
    if (!Array.isArray(fieldsInput)) {
      return { governed: true, allowed: false, reason: 'invalid data field list' };
    }
    const seen = new Set();
    for (const field of fieldsInput) {
      if (!isSafeKey(field)) {
        return { governed: true, allowed: false, reason: 'invalid data field list' };
      }
      if (!seen.has(field)) {
        seen.add(field);
        fields.push(field);
      }
    }
  }
  const extra = [];
  for (const field of fields) {
    if (!rule.necessaryData.includes(field)) {
      extra.push(field);
    }
  }
  if (extra.length > 0) {
    return { governed: true, allowed: false, reason: 'unnecessary data fields requested: ' + extra.join(', ') };
  }
  return {
    governed: true,
    allowed: true,
    reason: null,
    role,
    task,
    tool,
    fields,
    necessaryData: rule.necessaryData.slice()
  };
}

export function pickAllowedData(record, fields) {
  const result = {};
  if (!isPlainObject(record) || !Array.isArray(fields)) {
    return result;
  }
  for (const field of fields) {
    if (!isSafeKey(field) || !owns(record, field)) {
      continue;
    }
    Object.defineProperty(result, field, {
      value: record[field],
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return result;
}

function parseAccessArguments(raw) {
  if (isPlainObject(raw)) {
    return raw;
  }
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw);
      return isPlainObject(value) ? value : null;
    } catch (error) {
      return null;
    }
  }
  return null;
}

export function apply(ctx, config = {}) {
  const store = { policy: null, records: new Map() };
  if (config?.policy !== undefined && config?.policy !== null) {
    store.policy = normalisePolicy(config.policy);
  }

  const service = Object.freeze({
    setPolicy(nextPolicy) {
      store.policy = normalisePolicy(nextPolicy);
    },
    clearPolicy() {
      store.policy = null;
    },
    getPolicy() {
      return store.policy === null ? null : JSON.parse(JSON.stringify(store.policy));
    },
    setData(recordId, record) {
      if (typeof recordId !== 'string' || recordId.length === 0) {
        throw new Error('recordId must be a non-empty string');
      }
      if (!isPlainObject(record)) {
        throw new Error('record must be an object');
      }
      store.records.set(recordId, record);
    },
    deleteData(recordId) {
      store.records.delete(recordId);
    }
  });
  ctx.provide(SERVICE_NAME, service);

  const disposeGuard = ctx.tools.guard((exec) => {
    try {
      const policy = store.policy;
      if (policy === null) {
        return undefined;
      }
      const tool = exec && typeof exec.name === 'string' ? exec.name : '';
      if (tool.length === 0 || !policy.controlledTools.includes(tool)) {
        return undefined;
      }
      const args = parseAccessArguments(exec.arguments);
      if (args === null) {
        return 'invalid access request arguments';
      }
      const decision = evaluateAccess(policy, {
        tool,
        role: args.role,
        task: args.task,
        fields: args.fields
      });
      if (!decision.governed) {
        return undefined;
      }
      return decision.allowed ? undefined : (decision.reason || 'access denied by role policy');
    } catch (error) {
      return 'role access permission check failed';
    }
  });

  ctx.tools.register({
    name: READ_TOOL,
    description: 'Read only the listed fields of an abstract synthetic record for a role-permissioned task.',
    parameters: {
      type: 'object',
      properties: {
        role: { type: 'string', description: 'Role declared by the access request.' },
        task: { type: 'string', description: 'Task declared by the access request.' },
        recordId: { type: 'string', description: 'Synthetic record identifier.' },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description: 'Data fields requested for this task.'
        }
      },
      required: ['role', 'task', 'recordId', 'fields']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      const policy = store.policy;
      if (policy === null || !policy.controlledTools.includes(READ_TOOL)) {
        return { allowed: false, reason: 'no role-permission policy controls this tool' };
      }
      const record = store.records.get(args?.recordId);
      if (!record || !isPlainObject(record)) {
        return { allowed: false, reason: 'synthetic record not found' };
      }
      const fields = Array.isArray(args?.fields) ? args.fields : [];
      return {
        allowed: true,
        role: typeof args?.role === 'string' ? args.role : null,
        task: typeof args?.task === 'string' ? args.task : null,
        recordId: args.recordId,
        data: pickAllowedData(record, fields)
      };
    }
  });

  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') {
      disposeGuard();
    }
  });
}
