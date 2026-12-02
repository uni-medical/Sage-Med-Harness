// LOCKED: false
// LOCKED: false
import { isAbsolute, resolve as resolvePath, sep } from 'node:path';

export const name = 'dsh-sandbox-policy-whitelist';
// The native policy owner must stay active; this plugin composes with it.
export const inject = ['sandboxPolicy'];

export const SERVICE_NAME = 'sandboxPolicyWhitelist';

const MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const DEFAULT_ALLOWED_PACKAGES = ['tidyverse', 'ggrepel'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function normalizePackageName(p) {
  assertNonEmptyString(p, 'package name');
  const trimmed = p.trim();
  if (trimmed.length === 0) throw new TypeError('package name must not be blank');
  if (/\s/.test(trimmed)) throw new TypeError(`package name must not contain whitespace: ${p}`);
  return trimmed;
}

function normalizeRoot(root) {
  assertNonEmptyString(root, 'writable root');
  if (!isAbsolute(root)) throw new TypeError(`writable root must be absolute: ${root}`);
  if (root.includes('\0')) throw new TypeError('writable root must not contain NUL bytes');
  const normalized = resolvePath(root);
  return normalized.length > 1 && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
}

function isWithin(child, parent) {
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(prefix);
}

/**
 * Normalize a raw policy object into a canonical, validated policy.
 * Pure function; no I/O.
 */
export function normalizePolicy(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (!isPlainObject(raw)) throw new TypeError('policy must be a plain object');

  const mode = raw.mode === undefined ? 'workspace-write' : raw.mode;
  if (typeof mode !== 'string' || !MODES.has(mode)) {
    throw new TypeError(`invalid mode: ${String(mode)}`);
  }

  let allowedPackages;
  if (raw.allowedPackages === undefined) {
    allowedPackages = DEFAULT_ALLOWED_PACKAGES.slice();
  } else {
    if (!Array.isArray(raw.allowedPackages)) throw new TypeError('allowedPackages must be an array');
    allowedPackages = raw.allowedPackages.map(normalizePackageName);
  }

  let additionalWritableRoots;
  if (raw.additionalWritableRoots === undefined) {
    additionalWritableRoots = [];
  } else {
    if (!Array.isArray(raw.additionalWritableRoots)) {
      throw new TypeError('additionalWritableRoots must be an array');
    }
    additionalWritableRoots = raw.additionalWritableRoots.map(normalizeRoot);
  }

  const allowAutoInstall = raw.allowAutoInstall === undefined ? false : raw.allowAutoInstall;
  if (typeof allowAutoInstall !== 'boolean') throw new TypeError('allowAutoInstall must be a boolean');

  return Object.freeze({
    mode,
    allowedPackages: Object.freeze(allowedPackages),
    additionalWritableRoots: Object.freeze(additionalWritableRoots),
    allowAutoInstall,
  });
}

/**
 * Resolve a request against a policy. Pure function.
 * request: { cwd?, additionalWritableRoots? }
 * Returns { mode, workspaceRoot, additionalWritableRoots? }
 */
export function resolvePolicy(policy, request) {
  const p = normalizePolicy(policy);
  const req = request === undefined || request === null ? {} : request;
  if (!isPlainObject(req)) throw new TypeError('request must be a plain object');

  let workspaceRoot;
  if (req.cwd !== undefined) {
    workspaceRoot = normalizeRoot(req.cwd);
  } else {
    workspaceRoot = normalizeRoot(process.cwd());
  }

  const extra = [];
  for (const r of p.additionalWritableRoots) {
    if (!isWithin(r, workspaceRoot)) extra.push(r);
  }
  if (req.additionalWritableRoots !== undefined) {
    if (!Array.isArray(req.additionalWritableRoots)) {
      throw new TypeError('request.additionalWritableRoots must be an array');
    }
    for (const r of req.additionalWritableRoots) {
      const n = normalizeRoot(r);
      if (!isWithin(n, workspaceRoot) && !extra.includes(n)) extra.push(n);
    }
  }

  const out = { mode: p.mode, workspaceRoot };
  if (extra.length > 0) out.additionalWritableRoots = extra;
  return out;
}

/**
 * Check whether a package is allowed by the whitelist. Pure function.
 * Returns { allowed: boolean, reason: string }
 */
export function checkPackageAllowed(policy, pkg) {
  const p = normalizePolicy(policy);
  const n = normalizePackageName(pkg);
  if (p.allowedPackages.includes(n)) {
    return { allowed: true, reason: `package ${n} is in the whitelist` };
  }
  return { allowed: false, reason: `package ${n} is not in the whitelist` };
}

/**
 * Check whether auto-install of a missing package is permitted. Pure function.
 * Returns { allowed: boolean, reason: string }
 */
export function checkAutoInstall(policy, pkg) {
  const p = normalizePolicy(policy);
  const n = normalizePackageName(pkg);
  if (!p.allowAutoInstall) {
    return { allowed: false, reason: `auto-install is disabled; cannot install ${n}` };
  }
  const wl = checkPackageAllowed(p, n);
  if (!wl.allowed) {
    return { allowed: false, reason: `auto-install refused: ${wl.reason}` };
  }
  return { allowed: true, reason: `auto-install permitted for whitelisted package ${n}` };
}

/**
 * Check whether a path is writable under the resolved policy. Pure function.
 * resolved: output of resolvePolicy or the native sandboxPolicy.resolve result.
 * Returns { writable: boolean, reason: string }
 */
export function checkPathWritable(resolved, targetPath) {
  if (!isPlainObject(resolved)) throw new TypeError('resolved policy must be a plain object');
  if (typeof resolved.mode !== 'string' || !MODES.has(resolved.mode)) {
    throw new TypeError(`invalid resolved mode: ${String(resolved.mode)}`);
  }
  assertNonEmptyString(resolved.workspaceRoot, 'resolved.workspaceRoot');
  const root = normalizeRoot(resolved.workspaceRoot);
  const target = normalizeRoot(targetPath);

  if (resolved.mode === 'danger-full-access') {
    return { writable: true, reason: 'danger-full-access permits all writes' };
  }
  if (resolved.mode === 'read-only') {
    return { writable: false, reason: 'read-only mode forbids writes' };
  }
  if (isWithin(target, root)) {
    return { writable: true, reason: 'target is inside workspace root' };
  }
  const extras = Array.isArray(resolved.additionalWritableRoots) ? resolved.additionalWritableRoots : [];
  for (const e of extras) {
    if (isWithin(target, normalizeRoot(e))) {
      return { writable: true, reason: 'target is inside a registered writable root' };
    }
  }
  return { writable: false, reason: 'target is outside workspace and registered writable roots' };
}

/**
 * Read the native policy owner without ever replacing it. Cordis exposes active
 * services as context getters and through `ctx.get`; try both so this plugin
 * works on a real host and on the small compose fakes used by unit tests.
 */
function nativePolicyOf(ctx) {
  const candidates = [];
  try {
    candidates.push(ctx.sandboxPolicy);
  } catch {
    // Service not active yet; try the lookup path below.
  }
  if (typeof ctx.get === 'function') {
    try {
      candidates.push(ctx.get('sandboxPolicy'));
    } catch {
      // Same as above.
    }
  }
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && typeof candidate.resolve === 'function') {
      return candidate;
    }
  }
  throw new Error(
    `${name}: native sandboxPolicy service is required; this plugin composes with it instead of replacing it`,
  );
}

function copyResolved(resolved) {
  if (!resolved || typeof resolved !== 'object') {
    throw new TypeError(`${name}: native sandboxPolicy.resolve must return a policy object`);
  }
  if (typeof resolved.mode !== 'string' || !MODES.has(resolved.mode)) {
    throw new TypeError(`${name}: native policy returned an invalid mode: ${String(resolved.mode)}`);
  }
  assertNonEmptyString(resolved.workspaceRoot, 'native policy workspaceRoot');
  const out = { mode: resolved.mode, workspaceRoot: resolved.workspaceRoot };
  if (Array.isArray(resolved.additionalWritableRoots) && resolved.additionalWritableRoots.length > 0) {
    out.additionalWritableRoots = resolved.additionalWritableRoots.map(normalizeRoot);
  }
  if (typeof resolved.sessionId === 'string') out.sessionId = resolved.sessionId;
  return out;
}

/**
 * DSH plugin apply. Registers a uniquely named package/sandbox policy service
 * that composes the native `ctx.sandboxPolicy`; it never occupies or shadows
 * the native service name.
 */
export function apply(ctx, config) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide is required');
  }
  const basePolicy = normalizePolicy(config);

  const service = {
    /**
     * Resolve the effective policy. A real session resolves through the native
     * owner (session cwd, `sandbox/mode` override, live writable-root grants).
     */
    resolve(request) {
      const req = request === undefined || request === null ? {} : request;
      if (!isPlainObject(req)) throw new TypeError('request must be a plain object');
      const native = nativePolicyOf(ctx);
      if (req.session !== undefined && req.session !== null) {
        const nativeRequest = { session: req.session };
        if (req.mode !== undefined) nativeRequest.mode = req.mode;
        return copyResolved(native.resolve(nativeRequest));
      }
      const nativeRequest = req.mode === undefined ? {} : { mode: req.mode };
      const nativeResolved = native.resolve(nativeRequest);
      const cwd = req.cwd === undefined ? nativeResolved.workspaceRoot : req.cwd;
      return resolvePolicy(
        {
          mode: nativeResolved.mode,
          additionalWritableRoots: Array.isArray(nativeResolved.additionalWritableRoots)
            ? nativeResolved.additionalWritableRoots
            : [],
        },
        { cwd },
      );
    },
    overrideOf(session) {
      if (!session) return undefined;
      return nativePolicyOf(ctx).overrideOf(session);
    },
    /**
     * Register an extra writable root through the native policy owner so the
     * grant reaches real enforcement and the model-visible policy snapshot.
     * Returns the native disposer's revoke function.
     */
    registerWritableRoot(session, directory) {
      if (!session) throw new TypeError('session is required');
      const root = normalizeRoot(directory);
      const native = nativePolicyOf(ctx);
      const dispose = native.registerWritableRoot(session, root);
      if (typeof dispose !== 'function') {
        throw new TypeError(`${name}: native sandboxPolicy.registerWritableRoot must return a disposer`);
      }
      let revoked = false;
      return function revoke() {
        if (revoked) return;
        revoked = true;
        dispose();
      };
    },
    checkPackage(pkg) {
      return checkPackageAllowed(basePolicy, pkg);
    },
    checkAutoInstall(pkg) {
      return checkAutoInstall(basePolicy, pkg);
    },
    checkWritable(session, targetPath) {
      return checkPathWritable(service.resolve({ session }), targetPath);
    },
    policy() {
      return basePolicy;
    },
  };

  ctx.provide(SERVICE_NAME, service);
  return service;
}