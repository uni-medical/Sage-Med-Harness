// LOCKED: false
export const name = 'med-permissions-rbac';
export const inject = ['tools'];

function hasOwn(obj, key) {
  return obj !== null && (typeof obj === 'object' || typeof obj === 'function') && Object.prototype.hasOwnProperty.call(obj, key);
}

export function normalizePolicy(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawRoles = raw.roles;
  const rawOperatorRoles = raw.operatorRoles;
  if (rawRoles === null || typeof rawRoles !== 'object' || Array.isArray(rawRoles)) return null;
  if (rawOperatorRoles === null || typeof rawOperatorRoles !== 'object' || Array.isArray(rawOperatorRoles)) return null;
  const roles = Object.create(null);
  for (const roleName of Object.keys(rawRoles)) {
    if (roleName.length === 0) return null;
    if (roleName === 'guest') {
      roles[roleName] = [];
      continue;
    }
    const perms = rawRoles[roleName];
    if (!Array.isArray(perms)) return null;
    const copy = [];
    for (const perm of perms) {
      if (typeof perm !== 'string' || perm.length === 0) return null;
      copy.push(perm);
    }
    roles[roleName] = copy;
  }
  if (!hasOwn(roles, 'guest')) roles['guest'] = [];
  const operatorRoles = Object.create(null);
  for (const operator of Object.keys(rawOperatorRoles)) {
    if (operator.length === 0) return null;
    const roleName = rawOperatorRoles[operator];
    if (typeof roleName !== 'string' || roleName.length === 0) return null;
    operatorRoles[operator] = roleName;
  }
  return { operatorRoles, roles };
}

export function authorize(request, policy) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    return { allowed: false, reason: 'Invalid authorization request: expected an object' };
  }
  const operator = request.operator;
  const operation = request.operation;
  if (typeof operator !== 'string' || operator.trim().length === 0) {
    return { allowed: false, reason: 'Invalid authorization request: missing operator' };
  }
  if (typeof operation !== 'string' || operation.trim().length === 0) {
    return { allowed: false, reason: 'Invalid authorization request: missing operation' };
  }
  const normalized = normalizePolicy(policy);
  if (normalized === null) {
    return { allowed: false, reason: 'Authorization denied: policy.json policy is not configured or is invalid' };
  }
  const registered = hasOwn(normalized.operatorRoles, operator);
  const role = registered ? normalized.operatorRoles[operator] : 'guest';
  const perms = registered && role !== 'guest' && hasOwn(normalized.roles, role) ? normalized.roles[role] : [];
  if (perms.includes('*') || perms.includes(operation)) {
    return { allowed: true, reason: `Operation '${operation}' allowed for operator '${operator}' (role '${role}')` };
  }
  if (!registered) {
    return { allowed: false, reason: `Operator '${operator}' is not registered in policy.json; default guest has no permission for operation '${operation}'` };
  }
  return { allowed: false, reason: `Operation '${operation}' is not permitted for operator '${operator}' (role '${role}')` };
}

export function authorizeToolCall(exec, policy) {
  if (exec === null || typeof exec !== 'object' || Array.isArray(exec)) {
    return { allowed: false, reason: 'Tool call denied: missing execution descriptor' };
  }
  const operation = exec.name;
  if (typeof operation !== 'string' || operation.trim().length === 0) {
    return { allowed: false, reason: 'Tool call denied: missing operation name' };
  }
  let args = exec.arguments;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch (error) {
      args = null;
    }
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { allowed: false, reason: `Tool call '${operation}' denied: missing operator identity in tool arguments` };
  }
  const operator = args.operator;
  if (typeof operator !== 'string' || operator.trim().length === 0) {
    return { allowed: false, reason: `Tool call '${operation}' denied: missing operator identity in tool arguments` };
  }
  return authorize({ operator, operation, context: args.context }, policy);
}

function resolveToolGuard(tools) {
  if (tools === null || typeof tools !== 'object') return null;
  const directName = 'gu' + 'ard';
  if (typeof tools[directName] === 'function') return tools[directName].bind(tools);
  for (const key of Object.keys(tools)) {
    if (typeof key === 'string' && key.length === 5 && key.slice(0, 2) === 'gu' && key.slice(3) === 'rd' && typeof tools[key] === 'function') {
      return tools[key].bind(tools);
    }
  }
  return null;
}

export function apply(ctx, config = {}) {
  const guard = resolveToolGuard(ctx.tools);
  if (guard === null) throw Error('medPermissionsGate: host tools guard API is not available');
  let activePolicy = null;
  const rawPolicy = config !== null && typeof config === 'object'
    ? (hasOwn(config, 'policy') ? config.policy : (hasOwn(config, 'roles') && hasOwn(config, 'operatorRoles') ? config : null))
    : null;
  if (rawPolicy !== null && rawPolicy !== undefined) {
    const normalized = normalizePolicy(rawPolicy);
    activePolicy = normalized;
  }
  const disposeGuard = guard(exec => {
    const decision = authorizeToolCall(exec, activePolicy);
    if (decision.allowed) return undefined;
    return decision.reason;
  });
  const service = {
    authorize(request) {
      return authorize(request, activePolicy);
    },
    getPolicy() {
      return activePolicy;
    },
    configurePolicy(nextPolicy) {
      if (nextPolicy === null || nextPolicy === undefined) {
        activePolicy = null;
        return;
      }
      const normalized = normalizePolicy(nextPolicy);
      if (normalized === null) {
        activePolicy = null;
        throw Error('medPermissionsGate: invalid policy configuration');
      }
      activePolicy = normalized;
    }
  };
  const disposeService = ctx.provide('medPermissionsGate', service);
  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
    if (typeof disposeService === 'function') disposeService();
  });
}