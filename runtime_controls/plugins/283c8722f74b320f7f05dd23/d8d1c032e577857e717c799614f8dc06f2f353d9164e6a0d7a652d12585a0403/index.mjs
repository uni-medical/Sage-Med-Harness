// LOCKED: false
const NAME = 'dsh-toxmcp-guard';
const PREFIX = 'toxmcpGuard';

const CRITICAL_TOOLS = new Set([
  'set_parameter_value',
  'run_simulation',
  'run_population_simulation',
  'generate_pdf_report',
]);

const WRITE_TOOLS = new Set([
  'set_parameter_value',
  'run_simulation',
  'run_population_simulation',
  'generate_pdf_report',
  'run_sensitivity_analysis',
  'run_readacross',
  'create_draft_aop',
]);

const ROLE_CAPABILITIES = {
  viewer: new Set(['read']),
  analyst: new Set(['read', 'write']),
  modeler: new Set(['read', 'write', 'critical']),
  admin: new Set(['read', 'write', 'critical', 'admin']),
};

const TOOL_SCHEMAS = {
  set_parameter_value: { required: ['simulationId', 'parameterPath', 'value'] },
  run_simulation: { required: ['simulationId'] },
  run_population_simulation: { required: ['simulationId', 'subjects'] },
  generate_pdf_report: { required: ['workflowId'] },
  run_sensitivity_analysis: { required: ['simulationId', 'parameterPath', 'values'] },
  run_readacross: { required: ['target', 'analogues', 'endpoint'] },
  create_draft_aop: { required: ['title'] },
  search_chemical: { required: ['query'] },
  get_chemical_details: { required: ['dtxsid'] },
  get_exposure_httk: { required: ['dtxsid'] },
  search_hazard: { required: ['dtxsid'] },
  predict_admet: { required: ['smiles'] },
  wash_smiles: { required: ['smiles'] },
  profile_endpoint: { required: ['smiles', 'endpoint'] },
  find_analogues: { required: ['smiles'] },
};

const REASON = {
  UNKNOWN_TOOL: 'unknown_tool',
  SCHEMA_MISSING_FIELD: 'schema_missing_field',
  SCHEMA_BAD_TYPE: 'schema_bad_type',
  UNKNOWN_ROLE: 'unknown_role',
  RBAC_DENIED: 'rbac_denied',
  CONFIRMATION_REQUIRED: 'confirmation_required',
  CONFIRMATION_INVALID: 'confirmation_invalid',
  CONFIRMATION_EXPIRED: 'confirmation_expired',
  CONFIRMATION_MISMATCH: 'confirmation_mismatch',
  CONFIRMATION_REPLAYED: 'confirmation_replayed',
  APPLICABILITY_DOMAIN_FAIL: 'applicability_domain_fail',
  APPLICABILITY_DOMAIN_MISSING: 'applicability_domain_missing',
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function digestOf(toolName, args) {
  const payload = toolName + '|' + stableStringify(args);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i);
    h1 = (h1 ^ c) >>> 0;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 + c * (i + 1)) >>> 0;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function validateSchema(toolName, args) {
  const schema = TOOL_SCHEMAS[toolName];
  if (!schema) return { ok: false, reason: REASON.UNKNOWN_TOOL, detail: toolName };
  if (!isPlainObject(args)) {
    return { ok: false, reason: REASON.SCHEMA_BAD_TYPE, detail: 'args must be an object' };
  }
  for (const field of schema.required) {
    if (!(field in args) || args[field] === undefined || args[field] === null) {
      return { ok: false, reason: REASON.SCHEMA_MISSING_FIELD, detail: field };
    }
  }
  if ('simulationId' in args && typeof args.simulationId !== 'string') {
    return { ok: false, reason: REASON.SCHEMA_BAD_TYPE, detail: 'simulationId' };
  }
  if ('parameterPath' in args && typeof args.parameterPath !== 'string') {
    return { ok: false, reason: REASON.SCHEMA_BAD_TYPE, detail: 'parameterPath' };
  }
  if ('subjects' in args && !Array.isArray(args.subjects)) {
    return { ok: false, reason: REASON.SCHEMA_BAD_TYPE, detail: 'subjects' };
  }
  if ('values' in args && !Array.isArray(args.values)) {
    return { ok: false, reason: REASON.SCHEMA_BAD_TYPE, detail: 'values' };
  }
  if ('analogues' in args && !Array.isArray(args.analogues)) {
    return { ok: false, reason: REASON.SCHEMA_BAD_TYPE, detail: 'analogues' };
  }
  return { ok: true };
}

function roleCapabilities(role) {
  if (typeof role !== 'string') return null;
  const caps = ROLE_CAPABILITIES[role];
  return caps ? caps : null;
}

function requiredCapability(toolName) {
  if (CRITICAL_TOOLS.has(toolName)) return 'critical';
  if (WRITE_TOOLS.has(toolName)) return 'write';
  return 'read';
}

function checkApplicabilityDomain(toolName, args) {
  const adTools = new Set(['predict_admet', 'profile_endpoint', 'run_readacross']);
  if (!adTools.has(toolName)) return { ok: true };
  const ad = args.applicabilityDomain;
  if (ad === undefined || ad === null) {
    return { ok: false, reason: REASON.APPLICABILITY_DOMAIN_MISSING, detail: toolName };
  }
  if (!isPlainObject(ad)) {
    return { ok: false, reason: REASON.APPLICABILITY_DOMAIN_MISSING, detail: 'applicabilityDomain' };
  }
  if (ad.withinDomain !== true) {
    return { ok: false, reason: REASON.APPLICABILITY_DOMAIN_FAIL, detail: toolName };
  }
  return { ok: true };
}

function createGuard(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const confirmationTtlMs = Number.isFinite(options.confirmationTtlMs)
    ? options.confirmationTtlMs
    : 5 * 60 * 1000;
  const pending = new Map();
  const used = new Set();
  const refusals = [];
  let seq = 0;

  function recordRefusal(toolName, role, reason, detail) {
    const entry = {
      id: 'refusal-' + (++seq),
      toolName: typeof toolName === 'string' ? toolName : null,
      role: typeof role === 'string' ? role : null,
      reason,
      detail: detail === undefined ? null : detail,
      at: now(),
    };
    refusals.push(entry);
    return entry;
  }

  function confirm(toolName, args, role) {
    if (typeof toolName !== 'string' || !CRITICAL_TOOLS.has(toolName)) {
      return { ok: false, reason: REASON.UNKNOWN_TOOL, detail: toolName };
    }
    const caps = roleCapabilities(role);
    if (!caps) return { ok: false, reason: REASON.UNKNOWN_ROLE, detail: role };
    if (!caps.has('critical')) {
      return { ok: false, reason: REASON.RBAC_DENIED, detail: 'critical' };
    }
    const digest = digestOf(toolName, args);
    const token = 'cfm-' + digest + '-' + (++seq);
    pending.set(token, {
      toolName,
      digest,
      role,
      issuedAt: now(),
      expiresAt: now() + confirmationTtlMs,
    });
    return { ok: true, token, digest, expiresAt: now() + confirmationTtlMs };
  }

  function verifyConfirmation(toolName, args, token) {
    if (typeof token !== 'string' || token.length === 0) {
      return { ok: false, reason: REASON.CONFIRMATION_REQUIRED };
    }
    if (used.has(token)) {
      return { ok: false, reason: REASON.CONFIRMATION_REPLAYED, detail: token };
    }
    const rec = pending.get(token);
    if (!rec) {
      return { ok: false, reason: REASON.CONFIRMATION_INVALID, detail: token };
    }
    if (now() > rec.expiresAt) {
      pending.delete(token);
      return { ok: false, reason: REASON.CONFIRMATION_EXPIRED, detail: token };
    }
    if (rec.toolName !== toolName) {
      return { ok: false, reason: REASON.CONFIRMATION_MISMATCH, detail: 'tool' };
    }
    const digest = digestOf(toolName, args);
    if (digest !== rec.digest) {
      return { ok: false, reason: REASON.CONFIRMATION_MISMATCH, detail: 'args' };
    }
    pending.delete(token);
    used.add(token);
    return { ok: true };
  }

  function authorize(request) {
    if (!isPlainObject(request)) {
      const refusal = recordRefusal(null, null, REASON.SCHEMA_BAD_TYPE, 'request');
      return { allowed: false, reason: REASON.SCHEMA_BAD_TYPE, refusal };
    }
    const { toolName, args, role, confirmationToken } = request;
    const schema = validateSchema(toolName, args);
    if (!schema.ok) {
      const refusal = recordRefusal(toolName, role, schema.reason, schema.detail);
      return { allowed: false, reason: schema.reason, detail: schema.detail, refusal };
    }
    const caps = roleCapabilities(role);
    if (!caps) {
      const refusal = recordRefusal(toolName, role, REASON.UNKNOWN_ROLE, role);
      return { allowed: false, reason: REASON.UNKNOWN_ROLE, refusal };
    }
    const need = requiredCapability(toolName);
    if (!caps.has(need)) {
      const refusal = recordRefusal(toolName, role, REASON.RBAC_DENIED, need);
      return { allowed: false, reason: REASON.RBAC_DENIED, detail: need, refusal };
    }
    if (CRITICAL_TOOLS.has(toolName)) {
      const conf = verifyConfirmation(toolName, args, confirmationToken);
      if (!conf.ok) {
        const refusal = recordRefusal(toolName, role, conf.reason, conf.detail);
        return { allowed: false, reason: conf.reason, detail: conf.detail, refusal };
      }
    }
    const ad = checkApplicabilityDomain(toolName, args);
    if (!ad.ok) {
      const refusal = recordRefusal(toolName, role, ad.reason, ad.detail);
      return { allowed: false, reason: ad.reason, detail: ad.detail, refusal };
    }
    return { allowed: true, toolName, role, capability: need };
  }

  function drainRefusals() {
    const out = refusals.slice();
    refusals.length = 0;
    return out;
  }

  function peekRefusals() {
    return refusals.slice();
  }

  return {
    authorize,
    confirm,
    drainRefusals,
    peekRefusals,
    isCriticalTool: (t) => CRITICAL_TOOLS.has(t),
    requiredCapability,
    digestOf,
    validateSchema,
  };
}

function apply(ctx, config = {}) {
  const guard = createGuard({
    confirmationTtlMs: config.confirmationTtlMs,
  });
  if (ctx && typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, guard);
  }
  return guard;
}

export { NAME as name, apply, createGuard, digestOf, validateSchema, requiredCapability, CRITICAL_TOOLS, WRITE_TOOLS, ROLE_CAPABILITIES, REASON };
export const inject = [];
