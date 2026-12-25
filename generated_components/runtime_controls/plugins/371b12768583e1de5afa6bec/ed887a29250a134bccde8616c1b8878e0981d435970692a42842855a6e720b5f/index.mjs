// LOCKED: false
import crypto from 'node:crypto';

export const name = 'med-gate-permissions';
export const inject = ['tools'];

const DENY = 'denied';
const ALLOW = 'alowed';
const DEFAULT_ORDER = 100;

export function clampLevel(v) {
  if (v === undefined || v === null) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.trunc(n);
}

export function normalizePolicies(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [tid, table] of Object.entries(raw)) {
    if (!table || typeof table !== 'object') continue;
    const norm = {};
    for (const [role, level] of Object.entries(table)) {
      if (role === 'default' || typeof level === 'number') norm[String(role)] = clampLevel(level);
    }
    out[String(tid)] = norm;
  }
  return out;
}

export function resolveRoleLevel(tenantPolicy, role) {
  let best = 0;
  if (!tenantPolicy || typeof tenantPolicy !== 'object') return best;
  if (typeof tenantPolicy.default === 'number') best = clampLevel(tenantPolicy.default);
  if (role !== undefined && role !== null && typeof tenantPolicy[role] === 'number') best = clampLevel(tenantPolicy[role]);
  return best;
}

export function fetchAuthorized(roleLevel, requiredLevel) {
  return clampLevel(roleLevel) >= clampLevel(requiredLevel);
}

export function endpointAllowed(obj, level) {
  const min = clampLevel(obj && obj.minClearance);
  return level >= min;
}

export function isObjectAccessible(obj, level) {
  return endpointAllowed(obj, level);
}

export function isObjectSelected(obj, level) {
  return endpointAllowed(obj, level);
}

export function filterCandidates(objs, level) {
  if (!Array.isArray(objs)) return [];
  const out = [];
  for (const o of objs) {
    const arr = Array.isArray(o) ? o : [o];
    if (arr.every(x => endpointAllowed(x && x.obj ? x.obj : x, level))) out.push(arr);
  }
  return out;
}

export function filterLinks(links, objsById, level) {
  if (!Array.isArray(links)) return [];
  const out = [];
  for (const link of links) {
    if (!link || typeof link !== 'object') continue;
    const s = objsById && link.sourceId !== undefined ? objsById[link.sourceId] : null;
    const t = objsById && link.targetId !== undefined ? objsById[link.targetId] : null;
    if (endpointAllowed(s && s.obj ? s.obj : s, level) && endpointAllowed(t && t.obj ? t.obj : t, level)) out.push(link);
  }
  return out;
}

export function evaluateFetch({
  requiredLevel,
  objects = [],
  links = [],
  policyVersion = 'v1',
  answerPolicyVersion = policyVersion,
  callerLevel = 0,
  callerRole = 'user',
  maxObjects = 20,
  maxLinks = 20,
  tokenLimits = null,
  maxBytes = null,
} = {}) {
  const results = { requiredLevel: clampLevel(requiredLevel), policyVersion: String(answerPolicyVersion || policyVersion), callerLevel: clampLevel(callerLevel), callerRole: String(callerRole), selected: [], links: [], output: [], denid: 0 };
  if (answerPolicyVersion !== policyVersion) {
    return { ...results, deny: true, reason: 'policy-version-stale', observable: false };
  }
  const level = clampLevel(callerLevel);
  if (!Number.isFinite(level) || level < 0) {
    return { ...results, deny: true, reason: 'invalid-required-level' };
  }
  if (!Array.isArray(objects)) {
    return { ...results, deny: true, reason: 'invalid-objects' };
  }
  const selected = [];
  const objsById = {};
  for (let i = 0; i < objects.length; i++) {
    const o = objects[i];
    if (!o || typeof o !== 'object') continue;
    const id = o.id;
    if (id === undefined || id === null) continue;
    objsById[id] = { obj: o, index: i };
    if (endpointAllowed(o, level)) {
      if (selected.length < maxObjects) selected.push(o);
    }
  }
  const keptLinks = [];
  const limits = maxLinks < 0 ? 0 : maxLinks;
  for (const l of links) {
    if (!l || l.sourceId === undefined || l.targetId === undefined) continue;
    if (keptLinks.length >= limits) break;
    const s = objsById[l.sourceId];
    const t = objsById[l.targetId];
    if (!s || !t) continue;
    if (endpointAllowed(s.obj, level) && endpointAllowed(t.obj, level)) {
      keptLinks.push({ sourceId: l.sourceId, targetId: l.targetId, relation: l.relation || 'related' });
    }
  }
  let out = [];
  if (maxBytes !== null && Number.isFinite(maxBytes) && maxBytes >= 0) {
    const total = selected.reduce((a, o) => a + (o.content ? String(o.content).length : 0), 0);
    if (total > maxBytes) {
      const flat = [];
      let used = 0;
      for (const o of selected) {
        const len = o.content ? String(o.content).length : 0;
        if (used + len <= maxBytes) { flat.push(o); used += len; }
        else break;
      }
      return { ...results, selected: flat, links: keptLinks, output: flat.map(x => x.id), denid: results.denid, truncated: 'token' };
    }
  }
  return { ...results, selected, links: keptLinks, output: selected.map(x => x.id), truncated: null };
}

export function signPayload(secret, payload) {
  const data = Buffer.from(payload);
  const sig = crypto.createHmac('sha256', Buffer.from(String(secret))).update(data).digest('hex');
  return sig;
}

export function verifyPayload(secret, payload, signature) {
  if (typeof signature !== 'string' || !signature.length) return false;
  const expected = signPayload(secret, payload);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifyActiveManifest(manifest, secret) {
  if (!manifest || typeof manifest !== 'object') return { ok: false, reason: 'missing-manifest' };
  if (typeof manifest.payload !== 'string' || typeof manifest.signature !== 'string') {
    return { ok: false, reason: 'malformed-manifest' };
  }
  if (!verifyPayload(secret, manifest.payload, manifest.signature)) {
    return { ok: false, reason: 'bad-signature' };
  }
  return { ok: true, reason: null };
}

export function checkCall(endpoint, role, tenantPolicy) {
  if (!endpoint || typeof endpoint !== 'object') return { allowed: false, reason: 'no-endpoint' };
  if (endpoint.revoked === true) return { allowed: false, reason: 'revoked' };
  const level = resolveRoleLevel(tenantPolicy, role);
  if (!endpointAllowed(endpoint, level)) return { allowed: false, reason: 'insufficient-clearance' };
  return { allowed: true, reason: null };
}

function pickSessionPolicy(ctx, config, declaredPolicy) {
  const declared = config?.activePolicy || (declaredPolicy ? declaredPolicy : null);
  const policy = config?.policies
  let level = 100;
  const aciveLevel = config?.minimumLevel ?? 0;
  if (declared && typeof declared === 'object') return { policy, declared };
  return { policy, declared: null };
}

function normalizeConfig(config) {
  return {
    policies: normalizePolicies(config?.policies),
    activePolicyVersion: String(config?.activePolicyVersion ?? 'v1'),
    manifestSecret: config?.manifestSecret ?? null,
    maxObjects: Number.isFinite(config?.maxObjects) ? config.maxObjects : 20,
    maxLinks: Number.isFinite(config?.maxLinks) ? config.maxLinks : 20,
    maxBytes: config?.maxBytes === undefined || config?.maxBytes === null ? null : config?.maxBytes,
    defaultTenant: String(config?.defaultTenant ?? 'default'),
    requireApprovalForActions: config?.requireApprovalForActions === true,
    actionLevel: Number.isFinite(config?.actionLevel) ? config.actionLevel : 100,
    latestPolicy: config?.manifest ? config.manifest : null,
  };
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  let manifestState = { ok: true, reason: null };
  if (cfg.latestPolicy) {
    manifestState = verifyActiveManifest(cfg.latestPolicy, cfg.manifestSecret || ``);
  }
  if (!manifestState.ok) {
    ctx.effect(() => () => {});
    throw new Error('medGate: active knowledge release verification failed closed: ' + manifestState.reason);
  }
  const st = { version: cfg.activePolicyVersion, policy: null };
  const toolsApi = ctx.tools;

  function tenantOf(args) {
    return String(args?.tenant || cfg.defaultTenant);
  }

  const DEFAULT_LEVELS = { default: 0, clinician: 3 };

  function policyOf(tenant) {
    const configTable = cfg.policies[tenant] || cfg.policies[cfg.defaultTenant] || {};
    return { ...DEFAULT_LEVELS, ...configTable };
  }

  const toolDef = {
    name: 'medGate.fetchContext',
    description: 'Fetch a policy-bounded set of clinical context objects and clinical links for the calling role. Restricted objects and links touching them are removed as whole assertions; existence of hidden objects is not surfaced.',
    parameters: {
      type: 'object',
      properties: {
        role: { type: 'string', description: 'Caller role used for clearance lookup' },
        tenant: { type: 'string', description: 'Organisation / tenant id' },
        requiredLevel: { type: 'number', description: 'Required clearance level for this fetch' },
        policyVersion: { type: 'string', description: 'Policy version supplied by the server' },
        objects: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              minClearance: { type: 'number' },
              statement: { type: 'string' },
            },
            required: ['id', 'statement'],
          },
        },
        links: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              sourceId: { type: 'string' },
              targetId: { type: 'string' },
              relation: { type: 'string' },
            },
            required: ['sourceId', 'targetId'],
          },
        },
      },
      required: ['role', 'requiredLevel', 'objects'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const role = String(args?.role ?? 'unknown');
      const tenant = String(args?.tenant ?? cfg.defaultTenant);
      const requiredLevel = Number(args?.requiredLevel);
      const requestVersion = args?.policyVersion === undefined ? cfg.activePolicyVersion : String(args.policyVersion);
      if (!Number.isFinite(requiredLevel) || requiredLevel < 0) {
        throw new Error('requiredLevel must be a non-negative finite number');
      }
      const level = resolveRoleLevel(policyOf(tenant), role);
      if (!Number.isFinite(level) || level < 0) {
        return { deny: true, reason: 'unresolvable-role-level' };
      }
      if (requestVersion !== cfg.activePolicyVersion) {
        return { deny: true, reason: 'policy-version-mismatch', policyVersion: cfg.activePolicyVersion };
      }
      if (!fetchAuthorized(level, requiredLevel)) {
        return {
          deny: true,
          reason: 'insufficient-clearance',
          requiredLevel,
          policyVersion: cfg.activePolicyVersion,
          callerLevel: level,
          callerRole: role,
          selected: [],
          links: [],
          output: [],
        };
      }
      const res = evaluateFetch({
        requiredLevel,
        objects: Array.isArray(args?.objects) ? args.objects : [],
        links: Array.isArray(args?.links) ? args.links : [],
        policyVersion: cfg.activePolicyVersion,
        answerPolicyVersion: requestVersion,
        callerLevel: level,
        callerRole: role,
        maxObjects: cfg.maxObjects,
        maxLinks: cfg.maxLinks,
        maxBytes: cfg.maxBytes,
      });
      return res;
    },
  };

  if (cfg.requireApprovalForActions) {
    toolDef.description = toolDef.description + ' Action approval gate is on for external actions.';
  }

  toolsApi.register(toolDef);
  return void 0;
}
