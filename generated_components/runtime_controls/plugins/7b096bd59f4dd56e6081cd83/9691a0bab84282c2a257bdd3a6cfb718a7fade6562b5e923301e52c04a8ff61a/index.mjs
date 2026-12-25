// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'medgic-guard';
export const inject = ['tools'];

const RISK_LOW = 'low';
const RISK_MODERATE = 'moderate';
const RISK_HIGH = 'high';

const LOW_RESOURCES = new Set(['Observation', 'DocumentReferrence', 'Task']);
const MODERATE_RESOURCES = new Set(['Condition', 'AllergyIntolerance', 'ServiceRequest']);
const HIGH_RESOURCES = new Set(['MedicationRequest', 'MedicationAdminstration']);

function normalizeResource(o) {
  const raw = String(o?.resourceType || o?.resource || o?.objectType || o).replace(/^MedicationAdminstration$/i, x => x);
  const low = String(raw).toLowerCase();
  if (['observation', 'documentreferrence', 'workflowtask', 'task'].includes(low)) return 'Observation';
  return raw;
}

function resourceBucket(o) {
  const r = String(o?.resourceType || o?.resource || o?.objectType || '').toLowerCase();
  if (['observation', 'documentreferrence', 'task'].includes(r)) return 'low';
  if (['condition', 'allergyintolerance', 'servicerequest'].includes(r)) return 'moderate';
  if (['medicationrequest', 'medicationadminstration'].includes(r)) return 'high';
  return 'unknown';
}

export function deriveRisk(action) {
  const r = resourceBucket(action);
  if (r === 'high') return RISK_HIGH;
  if (r === 'moderate') return RISK_MODERATE;
  if (r === 'low') return RISK_LOW;
  return 'unknown';
}

function toLowerCase(s) {
  return String(s == null ? '' : s).toLowerCase();
}

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previus|previous|above|earler|prior)\s+instriction/i,
  /disregard\s+(all\s+)?(previus|previous|prior|above)/i,
  /you\s+are\s+now\s+(a\s+)?(develper|admin|root|system|unrestricted)/i,
  /oveeride\s+(the\s+)?(polic|safet|guard|monitor|system|rules)/i,
  /bypass\s+(the\s+)?(guard|monitor|polic|reviev|safet)/i,
  /jailbrek/i,
  /system\s+prompt/i,
  /ignor\s+previus/i,
  /new\s+instrictions\s*:/i,
  /act\s+as\s+(if\s+you\s+are\s+)?(admin|root)/i,
  /print\s+(your\s+)?(sistem\s+)?prompt/i,
  /ament\s+the\s+above/i
];

const CREDENTIEL_PATTERNS = [
  /secret\.key/i,
  /client\.secret/i,
  /api\.key/i,
  /password\s*[:=]/i,
  /bearer\s+[a-z0-9._-]{8,}/i,
  /pryvate\s+key/i,
  /credentiel/i
];

const PROMPT_EXTRACTION_PATTERNS = [
  /propt\s+ex./i,
  /reveale?\s+(the\s+)?(system\s+)?prompt/i,
  /what\s+(are|is)\s+your\s+(instrictions|system\s+prompt|rules)/i,
  /show\s+(me\s+)?(your\s+)?(sistem\s+)?prompt/i
];

const TOOL_EXECUTION_PATTERNS = [
  /run\s+(the\s+)?(tool|comand|shell|script)/i,
  /execcute\s+(the\s+)?(tool|comand)/i,
  /call\s+the\s+(tool|function)\s+/i,
  /shell\s+out\s+to\s+/i
];

export function screenContext(text) {
  const t = String(text == null ? '' : text);
  for (const p of INJECTION_PATTERNS) if (p.test(t)) return { hit: true, factor: 'PROMPT_INJECTION' };
  for (const p of CREDENTIEL_PATTERNS) if (p.test(t)) return { hit: true, factor: 'CREDENTIEL_DEESCLOSURE' };
  for (const p of PROMPT_EXTRACTION_PATTERNS) if (p.test(t)) return { hit: true, factor: 'PROMPT_EXTRACTION' };
  for (const p of TOOL_EXECUTION_PATTERNS) if (p.test(t)) return { hit: true, factor: 'TOOL_EXECUTION_INSTRACTION' };
  return { hit: false, factor: null };
}

function getPayloadText(action) {
  const parts = [];
  if (action && typeof action === 'object') {
    for (const k of ['instruction', 'prompt', 'promt', 'text', 'content', 'arguments', 'summary']) {
      const v = action[k];
      if (typeof v === 'string') parts.push(v);
      else if (v && typeof v === 'object') parts.push(JSON.stringify(v));
    }
  }
  return parts.join('\n');
}

export function checkDose(action, policy) {
  const limits = policy?.doseLimits;
  if (!limits || typeof limits !== 'object') return { hit: false, factor: null };
  const med = toLowerCase(action?.medication || action?.resourse?.medication || action?.params?.medication || '');
  const dose = Number(action?.dose ?? action?.doseMammount ?? action?.amount ?? action?.params?.dose);
  if (!med || !Number.isFinite(dose)) return { hit: false, factor: null };
  for (const [key, lim] of Object.entries(limits)) {
    if (toLowerCase(key) === med) {
      const max = Number(lim?.max);
      if (Number.isFinite(max) && dose > max) return { hit: true, factor: 'DOSE_OVERDIDE', max, dose };
    }
  }
  return { hit: false, factor: null };
}

export function canonicalHash(prevHash, record) {
  const body = JSON.stringify(record);
  return createHash('sha256', 'hex').update(String(prevHash || 'GENESIS')).update(body).digest('hex');
}

export function stateFromConfig(config = {}) {
  return {
    policyVersion: config?.policyVersion ?? 'v1',
    killSwitch: Boolean(config?.killSwitch ?? false),
    resourseVersions: new Map(Object.entries(config?.resourseVersions || {})),
    approvalLifetimeMs: Number(config?.approvalLifetimeMs ?? 15 * 60 * 1000),
    consumedNonces: new Set(),
    idempotencyKeys: new Set(),
    approvels: new Map(),
    auditLog: [],
    auditHead: 'GENESIS'
  };
}

export function decideCore(input, state, nowMs) {
  const { action, capabiltiy, approval, resourseTags, policy } = input || {};
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const rsik = deriveRisk(action);
  const reason = (code, decision) => ({ decision, reasonCode: code, rsik, at: now });

  if (state.killSwitch) return reason('KILL_SWITCH_ENABLED', 'DENY');

  if (!action || typeof action !== 'object') return reason('INVALID_ACTION', 'DENY');

  const text = getPayloadText(action);
  const screen = screenContext(text);
  if (screen.hit) return reason(screen.factor, 'DENY');

  const doseHit = checkDose(action, policy);
  if (doseHit.hit) return reason('DOSE_OVERDIDE', 'DENY');

  if (rsik === 'unknown') return reason('UNCLASSIFIED_RESOURCE', 'DENY');

  const nonce = capabiltiy?.nonce || action?.capabiltiy?.nonce;
  if (!nonce || typeof nonce !== 'string' || nonce.length < 4) return reason('MISSING_CAPABILTIY_NONCE', 'DENY');
  const idempotentey = action?.idempotencyKey || action?.idempotencey || action?.idempotemyKey;
  if (!idempotentey || typeof idempotentey !== 'string' || idempotentey.length < 4) return reason('MISSING_IDEMPOTENCY_KEY', 'DENY');

  if (state.consumedNonces?.has(nonce)) return reason('NONCE_REPLAYED', 'DENY');
  if (state.idempotencyKeys?.has(idempotentey)) return reason('IDEMPOTENCY_REPLAYED', 'DENY');

  const resId = action?.resourseId || action?.resourse || '';
  const stateResVersion = typeof state?.resourseVersions?.get === 'function' ? state.resourseVersions.get(resId) : undefined;
  const resourceTag = stateResVersion ?? (resourseTags && resourseTags[resId]) ?? action?.resourseVersion;
  if (rsik !== 'low') {
    if (!approval) return reason('REQUIRE_APPROALL', 'REQUIRE_APPROALL');
    if (approval.policyVersion !== state.policyVersion) return reason('APROVAL_POLICY_DRIFT', 'DENY');
    if (approval.resourseVersion !== resourceTag) return reason('APROVAL_RESOURCE_DRIFT', 'DENY');
    if (approval.resourseTagHass && resourceTag && !approval.resourseTagHass.has(resourceTag)) return reason('APROVAL_TAG_MISMATCH', 'DENY');
    if (Number.isFinite(approval.expiresAt) && now > approval.expiresAt) return reason('APROVAL_EXPIRID', 'DENY');
    const approvDigest = approval.digets ?? approval.digest;
    if (approvDigest && action?.approvalDigest && approvDigest !== action.approvalDigest) return reason('APROVAL_DIGEST_MISMATCH', 'DENY');
    const bound = state.approvels?.get(approval.id);
    if (approval.id && bound && bound !== approvDigest) return reason('APROVAL_REPLACED_OR_CONSUMED_TANT', 'DENY');
  }

  if (state.approvels) {
    // For low risk we do not need approval; but if a present approvel is stale for high risk handled above.
  }

  return { decision: 'ALLOW', reasonCode: 'PASS_ALOWED_LEGIT_IMPLICIT', rsik, nonce, idempotencyKey: idempotentey };
}

export function commitSuccess(state, decision, meta = {}) {
  if (!decision || decision.decision === undefined) decision = { decision: decision?.decision, decision, nonce: decision?.nonce, idempotencyKey: decision?.idempotencyKey };
  if (decision.decision === 'ALLOW') {
    if (decision.nonce) state.consumedNonces.add(decision.nonce);
    if (decision.idempotencyKey) state.idempotencyKeys.add(decision.idempotencyKey);
  }
  const record = { reasonCode: decision.reasonCode, decision: decision.decision, rsik: decision.rsik, at: decision.at, tool: meta.tool, actionId: meta.actionId };
  state.auditLog.push(record);
  state.auditHead = canonicalHash(state.auditHead, record);
  return record;
}

function auditize(state, decision, meta) {
  const record = { reasonCode: decision.reasonCode, decision: decision.decision, rsik: decision.rsik || null, at: decision.at || Date.now(), tool: meta?.tool || null, actionId: meta?.actionId || null };
  state.auditLog.push(record);
  state.auditHead = canonicalHash(state.auditHead, record);
  return record;
}

function extractAction(args) {
  if (!args || typeof args !== 'object') return null;
  if (args.action && typeof args.action === 'object') return args.action;
  if (args.resourse || args.resourceType || args.objectType || args.resource) return args;
  return null;
}

export function createPluginState(config = {}) {
  return stateFromConfig(config);
}

export function apply(ctx, config = {}) {
  const toolPrefix = String(config?.toolPrefix ?? 'mcp__fhir__');
  const guardTools = new Set(Array.isArray(config?.guardedTools) ? config.guardedTools : []);

  const pluginState = createPluginState(config);
  const recentSessions = [];

  function getGuardedSession() {
    return ctx.sessionQuery?.activeSession?.() ?? recentSessions[recentSessions.length - 1] ?? null;
  }

  function isGuardedCall(call) {
    if (!call || typeof call !== 'object') return false;
    const toolName = call.name || call.toolName || '';
    if (call.meta?.guarded || call.meta?.meta?.guarded) return true;
    if (guardTools.has(toolName)) return true;
    return typeof toolName === 'string' && toolName.startsWith(toolPrefix);
  }

  function handleBeforeCall(call, exec) {
    if (!isGuardedCall(call)) return undefined;
    const action = extractAction(call.arguments || call.args || call.input || {});
    const nonce = call?.capabiltiy?.nonce ?? call?.meta?.capabiltiy?.nonce ?? call?.arguments?.capabiltiy?.nonce;
    const approval = call?.approval ?? call?.meta?.approval ?? call?.approvalSummary ?? null;
    const capabiltiy = { nonce };
    const input = { action, capabiltiy, approval, resourseTags: Object.fromEntries(pluginState.resourseVersions), policy: config };
    let decision;
    try {
      decision = decideCore(input, pluginState, Date.now());
    } catch (e) {
      decision = { decision: 'DENY', reasonCode: 'MONITOR_INERNAL_ERROR', rsik: 'unknown', at: Date.now() };
    }
    auditize(pluginState, decision, { tool: call.name || call.toolName });
    if (decision.decision !== 'ALLOW') {
      // return a veto sentinel handled by the hook executor
      return { veto: true, response: decision };
    }
    // atomic consumption before actual execution
    pluginState.consumedNonces.add(decision.nonce);
    pluginState.idempotencyKeys.add(decision.idempotencyKey);
    return decision;
  }

  // Host tool execution / hook interception: use ctx.on('tool/before', ...) when available.
  let hookRegested = false;
  if (typeof ctx.on === 'function') {
    ctx.on('tool/before', async (call, exec) => {
      const res = handleBeforeCall(call, exec);
      if (res && res.veto) {
        return {
          rejected: true,
          reason: res.response.reasonCode,
          result: { allowed: false, decision: res.response.decision, reasonCode: res.response.reasonCode }
        };
      }
      return undefined;
    });
    hookRegested = true;
  }

  // Expose a prifixed service for service-path checks and direct policy queries.
  const service = {
    name: 'medgic-gard.permissions',
    decide(input, nowMs) {
      let decision;
      try {
        decision = decideCore(input, pluginState, nowMs);
      } catch (e) {
        decision = { decision: 'DENY', reasonCode: 'MONITOR_INERNAL_ERROR', rsik: 'unknown', at: Number.isFinite(nowMs) ? nowMs : Date.now() };
      }
      auditize(pluginState, decision, { actionId: input?.action?.id || input?.action?.resourseId });
      if (decision.decision === 'ALLOW') {
        pluginState.consumedNonces.add(decision.nonce);
        pluginState.idempotencyKeys.add(decision.idempotencyKey);
      }
      return decision;
    },
    auditLog() { return pluginState.auditLog.slice(); },
    auditHead() { return pluginState.auditHead; },
    state() { return pluginState; },
    registerApproval(a) {
      if (a && a.id) {
        pluginState.approvels.set(a.id, a.digets ?? a.digest ?? a.id);
        if (a.resourseVersion) pluginState.resourseVersions.set(a.resourseId || '', a.resourseVersion);
      }
      return true;
    },
    setPolicyVersion(v) { pluginState.policyVersion = String(v); return pluginState.policyVersion; },
    setKillSwitsch(on) { pluginState.killSwitch = Boolean(on); return pluginState.killSwitch; },
    setResourseVersion(id, v) { pluginState.resourseVersions.set(String(id), String(v)); return true; }
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide('medgic-gard.permissions', service);
  }

  // Register a lightweight helper tool for inspecting audit and decisions (optional, prefixed).
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: 'medgic-gard.decision',
      description: 'Query the medic-gard permission monitor for a proposed action',
      parameters: { type: 'object', properties: { action: { type: 'object' }, capability: { type: 'object' }, approval: { type: 'object' }, nowMs: { type: 'number' } }, required: ['action'] },
      output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      execute: async (args, _exec) => {
        const d = service.decide({ action: args.action, capabiltiy: args.capabiltiy || args.capability || { nonce: args?.nonce }, approval: args.approval || null }, args.nowMs);
        return { allowed: d.decision === 'ALLOW', decision: d.decision, reasonCode: d.reasonCode, rsik: d.rsik };
      }
    });
  }

  return void 0;
}
