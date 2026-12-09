// LOCKED: false
// LOCKED: false
/**
 * med-permissions-role-tool-allowlist
 *
 * A permissions extension for the DSH tool pipeline. The paper (Virtual Biotech,
 * bioRxiv 2026.02.23.707551) gives the CSO an orchestration-only surface and
 * hands each scientist/office agent a division-specific tool subset. This plugin
 * keeps that contract at the point where it matters: every tool execution is
 * admitted by a role -> tool policy before the host dispatches it.
 *
 * Enforcement is `ctx.tools.guard(...)`, the native monotonic denial hook of the
 * real tool pipeline. The plugin never replaces the agent loop. Sessions without
 * a declared role fail closed.
 *
 * Role carrier: the host records the composed agent preset on the session
 * (`agentPreset`, durable across resume). A deployment that composes presets per
 * division names them after the declared role. Deployments that use other preset
 * ids can bind roles explicitly through `service.bindRole(sessionId, role)`.
 */
import { randomUUID } from 'node:crypto';

export const name = 'med-permissions-role-tool-allowlist';
export const inject = ['tools'];

export const SERVICE_KEY = 'medPermissionsRoleToolAllowlist';
const AUDIT_LIMIT = 500;

const EXTERNAL_TOOL_PATTERN = /(^|[._:-])(web[._:-]?(search|fetch)|fetch[._:-]?url|browse|http[._:-]?get|url[._:-]?fetch)([._:-]|$)/i;
// Tools that read data or execute code. The CSO must never call these directly;
// a role that is not granted data access must not call them either.
const DATA_TOOL_PATTERN = new RegExp(
  '(^|[._:-])('
  + 'query|sql|db|database|dataset|table|data'
  + '|read|read[._:-]?(file|image)|file[._:-]?read'
  + '|write|write[._:-]?file|edit|apply[._:-]?patch|str[._:-]?replace[._:-]?editor'
  + '|glob|grep|bash|shell|terminal|exec(ute)?|run[._:-]?code|script|mcp'
  + ')([._:-]|$)',
  'i',
);

/**
 * Default division policies. They ship with the plugin because the installer
 * writes a plugin patch without a configuration block; an empty registry would
 * deny every call and make the allow path unreachable.
 */
export const DEFAULT_ROLE_POLICIES = Object.freeze([
  Object.freeze({
    role: 'cso',
    orchestrator: true,
    // The CSO delegates; it never reads data, edits files or runs shell commands.
    allow: [],
    deny: [],
    allowExternalTools: false,
    allowDataAccess: false,
  }),
  Object.freeze({
    role: 'chief-of-staff',
    orchestrator: false,
    allow: ['read', 'glob', 'grep', 'web_search', 'web_fetch', 'todo_write', 'present'],
    deny: ['bash', 'write', 'edit', 'apply_patch'],
    allowExternalTools: true,
    allowDataAccess: true,
  }),
  Object.freeze({
    role: 'statistical-genetics',
    orchestrator: false,
    allow: ['read', 'read_image', 'glob', 'grep', 'bash', 'write', 'edit', 'apply_patch'],
    deny: [],
    allowExternalTools: false,
    allowDataAccess: true,
  }),
  Object.freeze({
    role: 'single-cell-atlas',
    orchestrator: false,
    // Read-only analysis division: it may run tools but may not mutate files.
    allow: ['read', 'read_image', 'glob', 'grep', 'bash'],
    deny: ['write', 'edit', 'apply_patch'],
    allowExternalTools: false,
    allowDataAccess: true,
  }),
  Object.freeze({
    role: 'clinical-trialist',
    orchestrator: false,
    allow: ['read', 'glob', 'grep', 'web_search', 'web_fetch'],
    deny: ['bash', 'write', 'edit', 'apply_patch'],
    allowExternalTools: true,
    allowDataAccess: true,
  }),
  Object.freeze({
    role: 'scientific-reviewer',
    orchestrator: false,
    // Reviewer feedback re-enters the loop, but the reviewer only reads.
    allow: ['read', 'glob', 'grep'],
    deny: ['write', 'edit', 'apply_patch', 'bash'],
    allowExternalTools: false,
    allowDataAccess: true,
  }),
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeName(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function toNameSet(list) {
  const set = new Set();
  if (!Array.isArray(list)) return set;
  for (const item of list) {
    const normalized = normalizeName(item);
    if (normalized) set.add(normalized);
  }
  return set;
}

function matchesAny(set, toolName) {
  if (set.has(toolName)) return true;
  for (const pattern of set) {
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (prefix.length > 0 && toolName.startsWith(prefix)) return true;
    }
  }
  return false;
}

function isExternalTool(toolName) {
  return EXTERNAL_TOOL_PATTERN.test(toolName);
}

// The task planner is not a data or execution surface: it only rewrites the
// agent's own todo list, so an orchestrator may always call it.
const PLANNER_TOOL_PATTERN = /^todo[._:-]?write$/i;

function isDataTool(toolName) {
  if (PLANNER_TOOL_PATTERN.test(toolName)) return false;
  return DATA_TOOL_PATTERN.test(toolName);
}

/**
 * Normalize a raw role policy declaration into a canonical, immutable shape.
 * Throws on structurally invalid input so misconfiguration fails loudly.
 */
export function normalizeRolePolicy(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('role policy must be a plain object');
  }
  const role = normalizeName(raw.role);
  if (!role) {
    throw new TypeError('role policy requires a non-empty role name');
  }
  const allow = toNameSet(raw.allow);
  const deny = toNameSet(raw.deny);
  const allowExternalTools = raw.allowExternalTools === true;
  const allowDataAccess = raw.allowDataAccess === true;
  const orchestrator = raw.orchestrator === true;
  if (orchestrator && allowDataAccess) {
    throw new TypeError(`orchestrator role "${role}" must not be granted data access`);
  }
  return Object.freeze({
    role,
    allow: Object.freeze([...allow]),
    deny: Object.freeze([...deny]),
    allowExternalTools,
    allowDataAccess,
    orchestrator,
  });
}

/**
 * Build a policy registry from a list of role declarations.
 * Later declarations for the same role replace earlier ones.
 */
export function buildPolicyRegistry(rolePolicies) {
  if (!Array.isArray(rolePolicies)) {
    throw new TypeError('rolePolicies must be an array');
  }
  const registry = new Map();
  for (const raw of rolePolicies) {
    const normalized = normalizeRolePolicy(raw);
    registry.set(normalized.role, normalized);
  }
  return registry;
}

/**
 * Deterministic authorization decision for a single tool invocation.
 *
 * Precedence is deliberate and stable:
 *   1. missing role / missing tool / unknown role (fail closed)
 *   2. explicit deny list ("explicitly-denied" wins over every capability flag)
 *   3. orchestrator data/execution ban
 *   4. data-access flag
 *   5. external-tools flag
 *   6. non-empty allow list
 * Returns { allowed, reason, role, tool }.
 */
export function evaluateToolAccess(registry, role, toolName) {
  if (!(registry instanceof Map)) {
    throw new TypeError('registry must be a Map');
  }
  const normalizedRole = normalizeName(role);
  if (!normalizedRole) {
    return { allowed: false, reason: 'missing-role', role: null, tool: null };
  }
  const normalizedTool = normalizeName(toolName);
  if (!normalizedTool) {
    return { allowed: false, reason: 'missing-tool', role: normalizedRole, tool: null };
  }
  const policy = registry.get(normalizedRole);
  if (!policy) {
    return { allowed: false, reason: 'unknown-role', role: normalizedRole, tool: normalizedTool };
  }
  if (matchesAny(toNameSet(policy.deny), normalizedTool)) {
    return { allowed: false, reason: 'explicitly-denied', role: normalizedRole, tool: normalizedTool };
  }
  if (policy.orchestrator && isDataTool(normalizedTool)) {
    return { allowed: false, reason: 'orchestrator-no-data-access', role: normalizedRole, tool: normalizedTool };
  }
  if (!policy.allowDataAccess && isDataTool(normalizedTool)) {
    return { allowed: false, reason: 'data-access-disabled', role: normalizedRole, tool: normalizedTool };
  }
  if (!policy.allowExternalTools && isExternalTool(normalizedTool)) {
    return { allowed: false, reason: 'external-tools-disabled', role: normalizedRole, tool: normalizedTool };
  }
  if (policy.allow.length > 0 && !matchesAny(toNameSet(policy.allow), normalizedTool)) {
    return { allowed: false, reason: 'not-in-allowlist', role: normalizedRole, tool: normalizedTool };
  }
  return { allowed: true, reason: 'allowed', role: normalizedRole, tool: normalizedTool };
}

/**
 * Filter a tool list down to the tools visible to a role.
 * Accepts strings or objects with a `name` field; returns the same element type.
 */
export function filterToolsForRole(registry, role, tools) {
  if (!Array.isArray(tools)) {
    throw new TypeError('tools must be an array');
  }
  const result = [];
  for (const tool of tools) {
    const toolName = typeof tool === 'string' ? tool : isPlainObject(tool) ? tool.name : null;
    if (!normalizeName(toolName)) continue;
    const decision = evaluateToolAccess(registry, role, toolName);
    if (decision.allowed) result.push(tool);
  }
  return result;
}

/**
 * Produce a structured, prompt-ready description of a role's permissions.
 */
export function describeRolePolicy(registry, role) {
  if (!(registry instanceof Map)) {
    throw new TypeError('registry must be a Map');
  }
  const normalizedRole = normalizeName(role);
  if (!normalizedRole) {
    throw new TypeError('role must be a non-empty string');
  }
  const policy = registry.get(normalizedRole);
  if (!policy) {
    return {
      role: normalizedRole,
      known: false,
      allow: [],
      deny: [],
      allowExternalTools: false,
      allowDataAccess: false,
      orchestrator: false,
      summary: `Role "${normalizedRole}" has no declared tool policy; all tool access is denied.`,
    };
  }
  const lines = [];
  lines.push(`Role: ${policy.role}`);
  if (policy.orchestrator) {
    lines.push('This role is an orchestrator and must not access data or execute analyses directly.');
  }
  lines.push(policy.allow.length > 0
    ? `Allowed tools: ${policy.allow.join(', ')}`
    : 'Allowed tools: unrestricted by allowlist (subject to deny and capability flags).');
  if (policy.deny.length > 0) {
    lines.push(`Denied tools: ${policy.deny.join(', ')}`);
  }
  lines.push(`External retrieval tools: ${policy.allowExternalTools ? 'permitted' : 'disabled'}`);
  lines.push(`Data access tools: ${policy.allowDataAccess ? 'permitted' : 'disabled'}`);
  return {
    role: policy.role,
    known: true,
    allow: [...policy.allow],
    deny: [...policy.deny],
    allowExternalTools: policy.allowExternalTools,
    allowDataAccess: policy.allowDataAccess,
    orchestrator: policy.orchestrator,
    summary: lines.join('\n'),
  };
}

/**
 * Resolve the durable role carrier recorded on a real session.
 * The host stamps `agentPreset` on the session header when it composes a
 * per-division agent; older/forward-compatible hosts may expose role fields.
 * @param {unknown} agent - live DSH Agent (or any object with `.session`).
 * @param {unknown} [presets] - optional `ctx.agentPresets` service.
 * @returns {string|null} declared role candidate, or null when unbound.
 */
export function extractSessionRole(agent, presets) {
  let session;
  try {
    session = isPlainObject(agent) ? agent.session : undefined;
  } catch {
    return null;
  }
  if (!session) return null;
  if (presets && typeof presets.presetForSession === 'function') {
    try {
      const selected = normalizeName(presets.presetForSession(session));
      if (selected) return selected;
    } catch {
      // fall through to the header field
    }
  }
  let header;
  try {
    header = session.header;
  } catch {
    return null;
  }
  if (!isPlainObject(header)) return null;
  return normalizeName(header.agentPreset)
    || normalizeName(header.role)
    || normalizeName(header.agentRole);
}

/**
 * Model-facing denial text. It always carries the policy decision reason as a
 * substring, so a denial can be traced back to the exact rule that produced it.
 */
export function formatDenialMessage(decision) {
  const role = normalizeName(decision && decision.role) || 'unbound';
  const tool = normalizeName(decision && decision.tool) || 'unknown-tool';
  const reason = normalizeName(decision && decision.reason) || 'denied';
  return `Permission denied by the med-permissions role tool policy: role=${role} tool=${tool} reason=${reason}. `
    + 'This role is not allowed to call this tool; delegate the work to a role that holds it.';
}

/**
 * Build the native `ctx.tools.guard` callback.
 *
 * @param {object} options
 * @param {Map<string, object>} options.registry - normalized role policies.
 * @param {(entry: object) => void} options.auditDenial - violation recorder.
 * @param {(sessionId: string|null, execution: object) => string|null} [options.resolveRole]
 * @returns {(execution: object) => string | {reason: string} | undefined}
 */
export function createToolGuard(options = {}) {
  const { registry, auditDenial, resolveRole } = options;
  if (!(registry instanceof Map)) {
    throw new TypeError('registry must be a Map');
  }
  if (typeof auditDenial !== 'function') {
    throw new TypeError('auditDenial must be a function');
  }
  return function roleToolGuard(execution) {
    const safeExecution = isPlainObject(execution) ? execution : {};
    const agent = safeExecution.agent;
    const sessionId = isPlainObject(agent) && normalizeName(agent.id) ? agent.id : null;
    let role = null;
    try {
      role = typeof resolveRole === 'function' ? resolveRole(sessionId, safeExecution) : null;
    } catch {
      role = null; // a broken resolver must never turn into an allow
    }
    const decision = evaluateToolAccess(registry, role, safeExecution.name);
    if (decision.allowed) return undefined;
    const tool = decision.tool ?? normalizeName(safeExecution.name) ?? 'unknown-tool';
    const reason = formatDenialMessage({ ...decision, tool });
    auditDenial({
      sessionId,
      role: decision.role,
      tool,
      reason: decision.reason,
      callId: normalizeName(safeExecution.callId),
      at: Date.now(),
    });
    return { reason };
  };
}

/**
 * Create the runtime policy service bound to a registry and an audit log.
 * The service also owns the explicit session -> role binding table used by the
 * guard when a deployment does not name its agent presets after roles.
 */
export function createPolicyService(registry, auditLog) {
  if (!(registry instanceof Map)) {
    throw new TypeError('registry must be a Map');
  }
  if (!Array.isArray(auditLog)) {
    throw new TypeError('auditLog must be an array');
  }
  const bindings = new Map();
  return Object.freeze({
    evaluate(role, toolName) {
      return evaluateToolAccess(registry, role, toolName);
    },
    filterTools(role, tools) {
      return filterToolsForRole(registry, role, tools);
    },
    describe(role) {
      return describeRolePolicy(registry, role);
    },
    listRoles() {
      return [...registry.keys()].sort();
    },
    audit() {
      return auditLog.map((entry) => ({ ...entry }));
    },
    /**
     * Explicitly bind one live session to a declared role. Intended for
     * deployments whose agent preset ids differ from the policy role names.
     */
    bindRole(sessionId, role) {
      const id = normalizeName(sessionId);
      const normalizedRole = normalizeName(role);
      if (!id) throw new TypeError('sessionId must be a non-empty string');
      if (!normalizedRole) throw new TypeError('role must be a non-empty string');
      bindings.set(id, normalizedRole);
      return normalizedRole;
    },
    unbindRole(sessionId) {
      const id = normalizeName(sessionId);
      return id ? bindings.delete(id) : false;
    },
    roleOf(sessionId) {
      const id = normalizeName(sessionId);
      return id ? (bindings.get(id) ?? null) : null;
    },
  });
}

function providedService(ctx) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      return ctx.reflect.get(SERVICE_KEY);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Read the host preset registry without declaring it in `inject`.
 * `inject` is resolved before `apply`, so listing an optional service there
 * would keep the whole permission extension from activating when a deployment
 * ships a base profile without the preset registry. Reading through the
 * reflection layer is allowed without injection and returns undefined when the
 * service is absent or not active yet, which fails closed (unbound role).
 */
function readAgentPresets(ctx) {
  try {
    if (!ctx || !ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
    const presets = ctx.reflect.get('agentPresets');
    return presets && typeof presets.presetForSession === 'function' ? presets : undefined;
  } catch {
    return undefined;
  }
}

function recordDenial(auditLog, entry) {
  auditLog.push({
    id: randomUUID(),
    sessionId: normalizeName(entry.sessionId) ? entry.sessionId : null,
    role: normalizeName(entry.role) || null,
    tool: normalizeName(entry.tool) || 'unknown-tool',
    reason: normalizeName(entry.reason) || 'denied',
    callId: normalizeName(entry.callId) || null,
    at: typeof entry.at === 'number' ? entry.at : Date.now(),
  });
  if (auditLog.length > AUDIT_LIMIT) {
    auditLog.splice(0, auditLog.length - AUDIT_LIMIT);
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  // Re-entrant: a Profile may already host this Entry (for example while its own
  // runtimeCheck runs against the installed instance). Never re-provide a service.
  const existing = providedService(ctx);
  if (existing) return existing;

  if (typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide is required to publish the permission service');
  }
  if (!ctx.tools || typeof ctx.tools.guard !== 'function') {
    throw new TypeError('ctx.tools.guard is required: the permission policy must gate the real DSH tool pipeline');
  }

  const rolePolicies = Array.isArray(config.rolePolicies) ? config.rolePolicies : DEFAULT_ROLE_POLICIES;
  const registry = buildPolicyRegistry(rolePolicies);
  if (registry.size === 0) {
    throw new TypeError('at least one role policy is required; an empty registry would deny every call');
  }
  const auditLog = [];
  const service = createPolicyService(registry, auditLog);

  ctx.provide(SERVICE_KEY, service);
  ctx.tools.guard(createToolGuard({
    registry,
    auditDenial(entry) {
      recordDenial(auditLog, entry);
    },
    resolveRole(sessionId, execution) {
      const bound = service.roleOf(sessionId);
      if (bound) return bound;
      // Resolve the preset registry at guard time; it may activate after this
      // extension and is intentionally not part of `inject`.
      return extractSessionRole(execution && execution.agent, readAgentPresets(ctx));
    },
  }));

  return service;
}