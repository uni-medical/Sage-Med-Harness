// LOCKED: false
// LOCKED: false
import { isAbsolute, resolve as resolvePath, sep } from 'node:path';

export const name = 'openscientist-airgap-sandbox-policy';

/**
 * The native @deepseek-ai/dsh-sandbox-policy service owns the `sandboxPolicy`
 * slot. This entry must NOT provide a second `sandboxPolicy`: a duplicate
 * provide makes the native sandbox-policy and @deepseek-ai/dsh-permission-presets
 * entries fail to activate, and the bash executor stays unconfined. This entry
 * therefore decorates the live native service in place with the air-gapped
 * network policy queries, and keeps the native three-mode resolution,
 * per-session cwd boundary and per-session writable-root registration as the
 * single enforcing contract consumed by dsh-bash-sandbox / dsh-fs-sandbox.
 */
export const inject = ['sandboxPolicy'];

const MODES = ['read-only', 'workspace-write', 'danger-full-access'];
const NETWORK_SERVICE = 'openscientistAirgapSandboxPolicy.network';
const DECORATION = Symbol.for('openscientist-airgap-sandbox-policy.decoration');
/**
 * Declarative identifiers, not verified endpoints. The paper's completely
 * air-gapped mode assumes a local PubMed copy and locally hosted inference;
 * this entry records that posture without reaching the network or starting a
 * server, so operators can see which local resources the policy assumes.
 */
const DEFAULT_LOCAL_LITERATURE_SOURCE = 'local-pubmed-copy';
const DEFAULT_LOCAL_INFERENCE_ENDPOINT = 'local-inference';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeHost(host) {
  if (typeof host !== 'string' || host.trim().length === 0) {
    throw new TypeError('host must be a non-empty string');
  }
  return host.trim().toLowerCase();
}

function optionalNonEmptyString(value, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(field + ' must be a non-empty string');
  }
  return value.trim();
}

function normalizeRoot(root) {
  if (typeof root !== 'string' || root.length === 0) {
    throw new TypeError('path must be a non-empty string');
  }
  if (!isAbsolute(root)) throw new TypeError('path must be absolute: ' + root);
  return resolvePath(root);
}

function isWithin(child, parent) {
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(prefix);
}

function sameNetworkPolicy(a, b) {
  if (a.allowNetwork !== b.allowNetwork) return false;
  if (a.localLiteratureSource !== b.localLiteratureSource) return false;
  if (a.localInferenceEndpoint !== b.localInferenceEndpoint) return false;
  if (a.allowedHosts.length !== b.allowedHosts.length) return false;
  return a.allowedHosts.every((host, index) => host === b.allowedHosts[index]);
}

/**
 * Build the air-gapped network policy snapshot. Defaults follow the paper's
 * completely air-gapped posture: egress closed, empty allowlist, and the local
 * literature / inference resources declared. `allowNetwork` and `allowedHosts`
 * are an adaptation: the paper defines neither a host allowlist nor an approval
 * flow, so this is engineering policy, not a paper reproduction.
 *
 * @param {object} [config]
 * @returns {Readonly<{allowNetwork: boolean, allowedHosts: readonly string[], localLiteratureSource: string, localInferenceEndpoint: string}>}
 */
export function createNetworkPolicy(config = {}) {
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  if (config.allowNetwork !== undefined && typeof config.allowNetwork !== 'boolean') {
    throw new TypeError('allowNetwork must be a boolean');
  }
  const allowedHosts = [];
  if (config.allowedHosts !== undefined) {
    if (!Array.isArray(config.allowedHosts)) throw new TypeError('allowedHosts must be an array');
    for (const host of config.allowedHosts) {
      const normalized = normalizeHost(host);
      if (!allowedHosts.includes(normalized)) allowedHosts.push(normalized);
    }
  }
  return Object.freeze({
    allowNetwork: config.allowNetwork === true,
    allowedHosts: Object.freeze(allowedHosts),
    localLiteratureSource:
      optionalNonEmptyString(config.localLiteratureSource, 'localLiteratureSource') ??
      DEFAULT_LOCAL_LITERATURE_SOURCE,
    localInferenceEndpoint:
      optionalNonEmptyString(config.localInferenceEndpoint, 'localInferenceEndpoint') ??
      DEFAULT_LOCAL_INFERENCE_ENDPOINT,
  });
}

/**
 * Decide whether a host may be contacted under the air-gapped policy.
 * A closed network rejects everything; an open network admits everything; a
 * closed network with an allowlist admits only the listed hosts.
 */
export function canReachHost(policy, host) {
  if (!isPlainObject(policy)) throw new TypeError('network policy must be an object');
  const normalized = normalizeHost(host);
  if (policy.allowNetwork === true) return true;
  return Array.isArray(policy.allowedHosts) && policy.allowedHosts.includes(normalized);
}

/**
 * Decide whether a path may be written under a resolved sandbox policy.
 * This is a pure reference helper for the three-mode contract; the actual
 * enforcement stays with the host's native sandbox consumers.
 */
export function canWritePath(policy, targetPath) {
  if (!isPlainObject(policy)) throw new TypeError('policy must be an object');
  if (!MODES.includes(policy.mode)) throw new RangeError('unknown sandbox mode: ' + policy.mode);
  if (policy.mode === 'danger-full-access') return true;
  if (policy.mode === 'read-only') return false;
  const target = normalizeRoot(targetPath);
  const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])];
  return roots.some((root) => isWithin(target, normalizeRoot(root)));
}

function release(service, record) {
  if (record.refs <= 0) return;
  record.refs -= 1;
  if (record.refs > 0) return;
  for (const [method, descriptor] of record.descriptors) {
    if (descriptor) Object.defineProperty(service, method, descriptor);
    else delete service[method];
  }
  delete service[DECORATION];
}

/**
 * Decorate the live native sandboxPolicy service with air-gapped network
 * queries. The service identity, `defaultMode`, `resolve`, `overrideOf` and
 * `registerWritableRoot` stay untouched, so native sandbox consumers keep
 * working. Multiple decorations sharing one network policy are reference
 * counted; the last disposer restores the original service shape.
 *
 * @param {object} service live native sandboxPolicy service
 * @param {Readonly<object>} policy output of createNetworkPolicy
 * @returns {{policy: Readonly<object>, dispose: () => void}}
 */
export function decorateSandboxPolicy(service, policy) {
  if (typeof service !== 'object' || service === null) {
    throw new TypeError('sandboxPolicy service is required');
  }
  if (!isPlainObject(policy)) throw new TypeError('network policy must be an object');
  for (const method of ['resolve', 'overrideOf', 'registerWritableRoot']) {
    if (typeof service[method] !== 'function') {
      throw new TypeError(
        'sandboxPolicy.' + method + ' must be a function; mount @deepseek-ai/dsh-sandbox-policy first',
      );
    }
  }
  if (!MODES.includes(service.defaultMode)) {
    throw new TypeError('sandboxPolicy.defaultMode must be a known sandbox mode');
  }

  const existing = service[DECORATION];
  if (existing && typeof existing === 'object') {
    if (!sameNetworkPolicy(existing.policy, policy)) {
      throw new TypeError('sandboxPolicy is already decorated with a different airgap network policy');
    }
    existing.refs += 1;
    return { policy: existing.policy, dispose: () => release(service, existing) };
  }

  const record = { policy, refs: 1, descriptors: new Map() };
  for (const method of ['canReachHost', 'networkPolicy']) {
    record.descriptors.set(method, Object.getOwnPropertyDescriptor(service, method));
    Object.defineProperty(service, method, {
      configurable: true,
      enumerable: false,
      writable: true,
      value:
        method === 'canReachHost'
          ? (host) => canReachHost(record.policy, host)
          : () => record.policy,
    });
  }
  Object.defineProperty(service, DECORATION, {
    configurable: true,
    enumerable: false,
    value: record,
  });
  return { policy: record.policy, dispose: () => release(service, record) };
}

/**
 * Decorate the live native sandboxPolicy service in place.
 *
 * `apply` deliberately returns `undefined`. Cordis interprets a value returned
 * from a plugin body as a plugin effect, and the live service is a traced proxy
 * owned by the native sandbox-policy fiber: handing it back as an effect makes
 * that fiber re-run `[Service.init]` outside its own injection scope
 * ("cannot get property sessionProjections without inject") and the entry never
 * activates. The decoration is installed through `ctx.provide` / `ctx.effect`
 * side effects only.
 */
export function apply(ctx, config = {}) {
  if (!isPlainObject(ctx)) throw new TypeError('ctx is required');
  if (config.defaultMode !== undefined) {
    throw new TypeError(
      'defaultMode belongs to @deepseek-ai/dsh-sandbox-policy config.mode; this entry only decorates the live service',
    );
  }
  const service = ctx.sandboxPolicy;
  if (service === undefined || service === null) {
    throw new TypeError(
      'ctx.sandboxPolicy is required; mount @deepseek-ai/dsh-sandbox-policy before this entry',
    );
  }
  const decoration = decorateSandboxPolicy(service, createNetworkPolicy(config));
  const alias = {
    canReachHost: (host) => canReachHost(decoration.policy, host),
    networkPolicy: () => decoration.policy,
  };
  if (typeof ctx.provide === 'function') ctx.provide(NETWORK_SERVICE, alias);
  if (typeof ctx.effect === 'function') ctx.effect(() => decoration.dispose);
}