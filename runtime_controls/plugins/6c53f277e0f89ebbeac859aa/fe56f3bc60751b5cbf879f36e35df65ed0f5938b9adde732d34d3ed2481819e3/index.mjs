// LOCKED: false
// LOCKED: false
//
// AutoZyme governance/permissions mechanism (Entry role: permissions).
//
// Paper basis (101_autozyme.pdf, Methods "Optimization", "Auditor agent",
// "Packaging"):
//  - gate scripts, the evaluation script and benchmark datasets are frozen
//    BEFORE optimization; the Optimization agent may not modify them;
//  - the Auditor is read-only and its only output is a structured findings
//    report; high-severity findings need human review before advancement;
//  - Packaging records the supported public API calls/parameters, and any
//    uncovered branch falls back to the original upstream implementation;
//  - edits to evaluation/framework/gate files are flagged as out-of-scope
//    (invalid optimization progress).
//
// Host integration: this Entry EXTENDS the deployment's real
// `ctx.sandboxPolicy`; it never provides a second `sandboxPolicy` service.
// Auditor read-only is expressed through the host's own durable mechanism (one
// `sandbox/mode` session event), so `overrideOf`, `resolve` and replay agree.
// Frozen-artifact denial is enforced monotonically at tool dispatch via
// `ctx.tools.guard`.

import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

export const name = 'autozyme-governance-permissions';
// The host owns sandboxPolicy and tools; this Entry only extends their behavior.
export const inject = ['sandboxPolicy', 'tools'];

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const ROLES = new Set(['optimizer', 'auditor', 'packager', 'human']);
const FROZEN_KINDS = new Set(['artifact', 'gate', 'script', 'dataset', 'framework']);
const OUT_OF_SCOPE_KINDS = new Set(['script', 'framework', 'gate']);
// Tools whose arguments name a file that is about to be written.
const MUTATING_TOOLS = new Set(['write', 'edit', 'apply_patch', 'multiedit', 'create_file']);
const PATH_ARGS = ['file_path', 'filePath', 'path', 'target_path', 'targetPath'];

function normalizePath(p) {
  if (typeof p !== 'string' || p.length === 0) return null;
  let s = p.replace(/\\/g, '/');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function digestOf(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

// Pure logic: build a frozen-artifact registry from declarations.
export function buildFrozenRegistry(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const registry = new Map();
  for (const e of entries) {
    if (!e || typeof e !== 'object') throw new TypeError('entry must be an object');
    const path = normalizePath(e.path);
    if (!path) throw new TypeError('entry.path must be a non-empty string');
    if (typeof e.content !== 'string') throw new TypeError('entry.content must be a string');
    const kind = e.kind === undefined ? 'artifact' : e.kind;
    if (!FROZEN_KINDS.has(kind)) {
      throw new TypeError('entry.kind invalid: ' + kind);
    }
    registry.set(path, { path, kind, digest: digestOf(e.content) });
  }
  return registry;
}

function frozenRecord(entry) {
  if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
  const path = normalizePath(entry.path);
  if (!path) throw new TypeError('entry.path must be a non-empty string');
  if (typeof entry.content !== 'string') throw new TypeError('entry.content must be a string');
  const kind = entry.kind === undefined ? 'artifact' : entry.kind;
  if (!FROZEN_KINDS.has(kind)) throw new TypeError('entry.kind invalid: ' + kind);
  return { path, kind, digest: digestOf(entry.content) };
}

// Pure logic: freeze artifacts into an existing live registry.
// Same path + same content is idempotent; same path + different content is a
// re-freeze bypass attempt and is rejected. Validation is atomic: a rejected
// batch leaves the registry exactly as it was.
export function freezeArtifacts(registry, entries) {
  if (!(registry instanceof Map)) throw new TypeError('registry must be a Map');
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const accepted = [];
  const batch = new Map();
  for (const entry of entries) {
    const record = frozenRecord(entry);
    const existing = registry.get(record.path) ?? batch.get(record.path);
    if (existing !== undefined) {
      if (existing.digest !== record.digest) {
        throw new Error('frozen artifact already registered with different content: ' + record.path);
      }
      continue;
    }
    batch.set(record.path, record);
    accepted.push(record);
  }
  for (const record of accepted) registry.set(record.path, record);
  return { added: accepted.length, unchanged: entries.length - accepted.length };
}

// Pure logic: classify a proposed write against the frozen registry.
// Returns {allowed, reason, kind}.
export function classifyWrite(registry, role, targetPath, newContent) {
  if (!(registry instanceof Map)) throw new TypeError('registry must be a Map');
  if (!ROLES.has(role)) throw new TypeError('unknown role: ' + role);
  const path = normalizePath(targetPath);
  if (!path) return { allowed: false, reason: 'invalid-path', kind: null };
  if (typeof newContent !== 'string') return { allowed: false, reason: 'invalid-content', kind: null };

  const frozen = registry.get(path);
  if (frozen) {
    if (role === 'auditor') return { allowed: false, reason: 'auditor-read-only', kind: frozen.kind };
    if (role === 'optimizer') return { allowed: false, reason: 'frozen-artifact', kind: frozen.kind };
    if (role === 'packager') return { allowed: false, reason: 'frozen-artifact', kind: frozen.kind };
    // human may rewrite frozen artifacts, but only through an explicit re-freeze
    return { allowed: true, reason: 'human-refreeze-required', kind: frozen.kind };
  }

  if (role === 'auditor') return { allowed: false, reason: 'auditor-read-only', kind: null };
  return { allowed: true, reason: 'not-frozen', kind: null };
}

// Pure logic: detect out-of-scope edits (framework/eval/gate files) as invalid progress.
export function isOutOfScopeEdit(registry, targetPath) {
  if (!(registry instanceof Map)) throw new TypeError('registry must be a Map');
  const path = normalizePath(targetPath);
  if (!path) return false;
  const frozen = registry.get(path);
  if (!frozen) return false;
  return OUT_OF_SCOPE_KINDS.has(frozen.kind);
}

// Pure logic: packaging fallback boundary.
// supportedCalls: [{api, params:[...]}]; request: {api, params:[...]}
// Returns {dispatch:'optimized'|'fallback', reason}.
export function resolveDispatch(supportedCalls, request) {
  if (!Array.isArray(supportedCalls)) throw new TypeError('supportedCalls must be an array');
  if (!request || typeof request !== 'object') throw new TypeError('request must be an object');
  const api = request.api;
  if (typeof api !== 'string' || api.length === 0) {
    return { dispatch: 'fallback', reason: 'missing-api' };
  }
  const params = request.params === undefined ? [] : request.params;
  if (!Array.isArray(params)) return { dispatch: 'fallback', reason: 'invalid-params' };
  for (const call of supportedCalls) {
    if (!call || call.api !== api) continue;
    const supported = Array.isArray(call.params) ? call.params : [];
    const ok = params.every((p) => supported.includes(p));
    if (ok) return { dispatch: 'optimized', reason: 'covered' };
    return { dispatch: 'fallback', reason: 'param-out-of-scope' };
  }
  return { dispatch: 'fallback', reason: 'api-not-registered' };
}

// Pure logic: auditor finding severity gate.
export function requiresHumanApproval(findings) {
  if (!Array.isArray(findings)) throw new TypeError('findings must be an array');
  for (const f of findings) {
    if (!f || typeof f !== 'object') throw new TypeError('finding must be an object');
    if (f.severity === 'high') return true;
  }
  return false;
}

// Pure logic: validate a structured auditor report shape.
export function validateAuditorReport(report) {
  if (!report || typeof report !== 'object') return { valid: false, reason: 'not-object' };
  if (!Array.isArray(report.findings)) return { valid: false, reason: 'missing-findings' };
  for (const f of report.findings) {
    if (!f || typeof f !== 'object') return { valid: false, reason: 'bad-finding' };
    if (typeof f.mechanism !== 'string' || f.mechanism.length === 0) {
      return { valid: false, reason: 'missing-mechanism' };
    }
    if (!['low', 'medium', 'high'].includes(f.severity)) return { valid: false, reason: 'bad-severity' };
  }
  return { valid: true, reason: 'ok' };
}

// Pure logic: which file paths a mutating tool call is about to write.
function writtenPathsOf(toolName, args) {
  if (!args || typeof args !== 'object') return [];
  const paths = [];
  for (const key of PATH_ARGS) {
    if (typeof args[key] === 'string') paths.push(args[key]);
  }
  if (toolName === 'apply_patch' && typeof args.patch === 'string') {
    const re = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm;
    let match;
    while ((match = re.exec(args.patch)) !== null) paths.push(match[1].trim());
  }
  return [...new Set(paths)];
}

function contentOf(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['content', 'new_string', 'newText', 'text', 'patch']) {
    if (typeof args[key] === 'string') return args[key];
  }
  return '';
}

function denialReason(decision, path, role) {
  if (decision.reason === 'auditor-read-only') {
    return 'auditor is read-only; write to ' + path + ' is denied';
  }
  if (decision.reason === 'frozen-artifact') {
    return 'frozen artifact (' + (decision.kind ?? 'artifact') + '): ' + path
      + ' was frozen before optimization and may not be modified by ' + role;
  }
  return 'write to ' + path + ' is denied: ' + decision.reason;
}

export function apply(ctx, config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const policy = ctx.sandboxPolicy;
  if (!policy || typeof policy.resolve !== 'function' || typeof policy.registerWritableRoot !== 'function') {
    throw new Error('autozyme-governance-permissions: the host sandboxPolicy service is required');
  }
  if (!ctx.tools || typeof ctx.tools.guard !== 'function') {
    throw new Error('autozyme-governance-permissions: the host tools service is required');
  }

  const registry = buildFrozenRegistry(Array.isArray(cfg.frozenArtifacts) ? cfg.frozenArtifacts : []);
  const supportedCalls = [];
  if (Array.isArray(cfg.supportedCalls)) registerSupportedCalls(cfg.supportedCalls);

  // Session role binding. SessionHeader carries no free-form meta, so the role
  // must be registered explicitly by the governance layer.
  const roles = new WeakMap();
  const rolesWeOverrode = new WeakSet();

  function appendMode(session, mode) {
    if (!session || typeof session.append !== 'function') {
      throw new TypeError('registerSessionRole requires a real host Session');
    }
    session.append('sandbox/mode', { mode });
  }

  function registerSessionRole(session, role) {
    if (!session || typeof session !== 'object' || !session.header) {
      throw new TypeError('registerSessionRole requires a real host Session');
    }
    if (!ROLES.has(role)) throw new TypeError('unknown role: ' + role);
    roles.set(session, role);
    if (role === 'auditor') {
      appendMode(session, 'read-only');
      rolesWeOverrode.add(session);
    } else if (role === 'optimizer' || role === 'packager') {
      // The optimization/packaging agents must be able to write inside the
      // workspace; record that as the session's own durable mode.
      appendMode(session, 'workspace-write');
      rolesWeOverrode.delete(session);
    }
    return () => { roles.delete(session); };
  }

  function roleOf(session) {
    const role = session ? roles.get(session) : undefined;
    return ROLES.has(role) ? role : 'optimizer';
  }

  function freezeArtifactsRuntime(entries) {
    return freezeArtifacts(registry, entries);
  }

  function registerSupportedCalls(calls) {
    if (!Array.isArray(calls)) throw new TypeError('calls must be an array');
    const normalized = [];
    for (const call of calls) {
      if (!call || typeof call !== 'object') throw new TypeError('call must be an object');
      if (typeof call.api !== 'string' || call.api.length === 0) {
        throw new TypeError('call.api must be a non-empty string');
      }
      const params = call.params === undefined ? [] : call.params;
      if (!Array.isArray(params) || params.some((p) => typeof p !== 'string')) {
        throw new TypeError('call.params must be an array of strings');
      }
      normalized.push({ api: call.api, params: params.slice() });
    }
    for (const call of normalized) {
      const existing = supportedCalls.find((entry) => entry.api === call.api);
      if (existing === undefined) {
        supportedCalls.push({ api: call.api, params: [...call.params] });
      } else {
        for (const param of call.params) {
          if (!existing.params.includes(param)) existing.params.push(param);
        }
      }
    }
    return supportedCalls.map((entry) => ({ api: entry.api, params: [...entry.params] }));
  }

  // Monotonic tool-dispatch guard: frozen artifacts are rejected after
  // pre-execute policy and before the tool body runs.
  function toolGuard(exec) {
    if (!exec || !MUTATING_TOOLS.has(exec.name)) return undefined;
    const session = exec.agent && exec.agent.session;
    const role = roleOf(session);
    const paths = writtenPathsOf(exec.name, exec.arguments);
    if (paths.length === 0) return undefined;
    const content = contentOf(exec.arguments);
    for (const path of paths) {
      const decision = classifyWrite(registry, role, path, content);
      if (!decision.allowed) return denialReason(decision, normalizePath(path), role);
    }
    return undefined;
  }

  ctx.effect(() => ctx.tools.guard(toolGuard), 'autozyme.governance.toolGuard()');

  ctx.provide('autozymeGovernance', {
    freezeArtifacts: freezeArtifactsRuntime,
    freeze: freezeArtifactsRuntime,
    registerSupportedCalls,
    registerSupportedCall: registerSupportedCalls,
    classifyWrite: (role, path, content) => classifyWrite(registry, role, path, content),
    isOutOfScopeEdit: (path) => isOutOfScopeEdit(registry, path),
    resolveDispatch: (request) => resolveDispatch(supportedCalls, request),
    requiresHumanApproval,
    validateAuditorReport,
    registerSessionRole,
    bindSessionRole: registerSessionRole,
    roleOf,
    registerWritableRoot: (session, directory) => {
      const normalized = normalizePath(directory);
      if (!normalized || !isAbsolute(normalized)) {
        throw new TypeError('directory must be an absolute path');
      }
      return policy.registerWritableRoot(session, normalized);
    },
    frozenEntries: () => [...registry.values()].map((entry) => ({ ...entry })),
    supportedCalls: () => supportedCalls.map((entry) => ({ api: entry.api, params: [...entry.params] })),
  });
}