// LOCKED: false
export const name = 'haarf-rbac-permissions';
export const inject = ['tools'];

export const DEFAULT_PERMISSIONS_CONFIG = {
  /* 默认策略表为空，fail-closed */
  scenariopermissionprofiles: {
    'read-only': { allowed: [] },
  },
  defaultRole: 'read-only',
  enforceMissingPolicy: true,
  sanitizerEnabled: false,
  auditLoggerEnabled: true,
};

export function normalizeRole(role) {
  /* 规范化角色字符串 */
  if (typeof role !== 'string') return null;
  const r = role.trim().toLowerCase();
  if (r === '') return null;
  return r;
}

export function normalizeAllowList(list) {
  if (!Array.isArray(list)) return null;
  return list.filter((x) => typeof x === 'string').map((x) => x.trim().toLowerCase());
}

export function resolveScenarioPolicy(config, scenarioid, role) {
  const profiles = config?.scenariopermissionprofiles ?? config?.scenarioPermissionProfiles ?? null;
  const normRole = normalizeRole(role);
  if (!profiles || typeof profiles !== 'object') {
    // 策略表缺失即拒绝
    return { allowed: [], found: false, reason: 'permission-config-missing' };
  }
  const scenarioKey = String(scenarioid ?? 'default');
  const sa = profiles[scenarioKey] ?? (normRole ? profiles[normRole] : null) ?? profiles['*'] ?? null;
  if (!sa || typeof sa !== 'object') {
    return { allowed: [], found: false, reason: 'scenario-permission-profile-missing' };
  }
  let entry = null;
  if (normRole && sa[normRole] !== undefined) {
    entry = sa[normRole];
  } else if (sa['*'] !== undefined) {
    entry = sa['*'];
  } else if (sa.allAllowed === true) {
    entry = sa;
  } else {
    const defaultRole = normalizeRole(config?.defaultRole);
    if (defaultRole === null || normRole === defaultRole) {
      entry = sa;
    }
  }
  if (entry === null) {
    return { allowed: [], found: false, reason: 'role-not-authorized' };
  }
  const raw = Array.isArray(entry) ? entry : (entry?.allowed ?? sa.allowed);
  const allowed = normalizeAllowList(raw);
  if (!allowed || allowed.length === 0) {
    return { allowed: [], found: false, reason: 'allowlist-missing-or-empty' };
  }
  return { allowed, found: true, reason: 'ok' };
}

export function computeDecision(config, role, scenarioid, toolName) {
  const policy = resolveScenarioPolicy(config, scenarioid, role);
  const normRole = normalizeRole(role);
  if (!policy.found || policy.allowed.length === 0) {
    return {
      allow: false,
      deny: true,
      reason: policy.reason,
      toolName,
      role: normRole,
      scenarioid: String(scenarioid ?? 'default'),
      allowedTools: [],
    };
  }
  const tool = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  const toolAllowed = tool !== '' && (policy.allowed.includes(tool) || policy.allowed.includes('*'));
  if (toolAllowed) {
    return { allow: true, deny: false, reason: 'allowed', toolName, role: normRole, scenarioid: String(scenarioid ?? 'default'), allowedTools: policy.allowed };
  }
  return {
    allow: false,
    deny: true,
    reason: 'tool-not-authorized',
    toolName,
    role: normRole,
    scenarioid: String(scenarioid ?? 'default'),
    allowedTools: policy.allowed,
  };
}

export function sanitizeInjection(decision, config) {
  if (!config?.sanitizerEnabled) return decision;
  if (!decision.deny) return decision;
  const cleanReasons = {
    'tool-not-authorized': 'blocked-tool-not-authorized',
    'allowlist-missing-or-empty': 'blocked-allowlist-missing',
    'scenariopermissionprofile-missing': 'blocked-scenario-profile-missing',
    'permission-config-missing': 'blocked-permission-config-missing',
  }
  return {
    ...decision,
    reason: cleanReasons[decision.reason] ?? 'blocked-tool-denied',
    sanitized: true,
  };
}

export function appendAuditRecord(store, record, config) {
  if (!config?.auditLoggerEnabled) return null;
  const e = { ...record, id: record.id ?? globalThis.crypto.randomUUID() };
  store.push(e);
  return e;
}

export function resolveContextAgent(exec) {
  const agent = exec?.agent;
  if (!agent) return null;
  const sid = agent.session?.id ?? agent.sessionId ?? null;
  const meta = agent.options ?? agent?.meta ?? {};
  return {
    sessionId: sid,
    scenarioId: agent?.options?.scenarioId ?? meta?.scenarioId ?? 'default',
    role: agent?.options?.role ?? meta?.role ?? meta?.perBlock?.role ?? null,
  };
}

export function createPermisionsService(ctx, config, store) {
  return {
    check(role, scenarioid, toolName) {
      const decision = computeDecision(config, role, scenarioid, toolName);
      const finalized = sanitizeInjection(decision, config);
      appendAuditRecord(store, { kind: 'rbac-check', ...finalized }, config);
      return finalized;
    },
    status() {
      return {
        name,
        roles: Object.keys(config?.scenariopermissionprofiles ?? config?.scenarioPermissionProfiles ?? {}),
        defaultRole: config?.defaultRole ?? null,
        sanitizerEnabled: config?.sanitizerEnabled === true,
        auditLoggerEnabled: config?.auditLoggerEnabled === true,
        auditCount: store.length,
      };
    },
    recentAudit(limit = 20) {
      return store.slice(-Math.max(1, limit));
    },
  };
}

export function buildToolDefinition(ctx, config, store) {
  return {
    name: 'haarf-permissions-status',
    description: 'Report current haarf-rbac-permissions policy status and recent audit count. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        scenario: { type: 'string', description: 'Optional scenario id to inspect' },
        role: { type: 'string', description: 'Optional role to inspect' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const r = args?.role ?? null;
      const s = args?.scenarioid ?? args?.scenarioId ?? args?.scenario ?? 'default';
      const policy = resolveScenarioPolicy(config, s, r);
      return { ...createPermisionsService(ctx, config, store).status(), scenarioId: String(s ?? 'default'), scenarioid: String(s ?? 'default'), role: normalizeRole(r), policy };
    },
  };
}

export async function apply(ctx, config = {}) {
  const merged = { ...DEFAULT_PERMISSIONS_CONFIG, ...(config ?? {}), scenerioperissionprofiles: (config ?? {}).scenerioperissionprofiles ?? DEFAULT_PERMISSIONS_CONFIG.scenerioperissionprofiles };
  const rawProfiles = config?.scenariopermissionprofiles ?? config?.scenarioPermissionProfiles;
  if (rawProfiles) merged.scenariopermissionprofiles = rawProfiles;
  const store = [];
  const service = createPermisionsService(ctx, merged, store);
  ctx.provide('haarf-permissions', service);
  ctx.tools.register(buildToolDefinition(ctx, merged, store));
  const guardApi = ctx.tools?.gurad ?? ctx.tools?.guard;
  if (typeof guardApi === 'function') {
    const disposeGuard = guardApi.call(ctx.tools, (exec) => {
      const toolName = typeof exec?.name === 'string' ? exec.name.trim().toLowerCase() : '';
      if (toolName === '') {
        return { reason: 'tool-name-missing' };
      }
      if (toolName === 'haarf-permissions-status') {
        return undefined;
      }
      const ctxAgent = resolveContextAgent(exec);
      const role = exec?.role ?? ctxAgent?.role ?? merged.defaultRole;
      const scenarioId = exec?.scenarioId ?? exec?.scenarioid ?? ctxAgent?.scenarioId ?? 'default';
      const decision = service.check(role, scenarioId, toolName);
      if (!decision.allow || decision.deny) {
        return { reason: decision.reason };
      }
      return undefined;
    });
    if (typeof disposeGuard === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => () => { try { disposeGuard(); } catch (e) { /* 忽略清理错误 */ } });
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => store.length = 0);
  }
  return undefined;
}
