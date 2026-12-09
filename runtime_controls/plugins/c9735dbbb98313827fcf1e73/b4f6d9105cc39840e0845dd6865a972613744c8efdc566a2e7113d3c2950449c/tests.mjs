// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import {
  name,
  inject,
  apply,
  decorateSandboxPolicy,
  createNetworkPolicy,
  canReachHost,
  canWritePath,
} from './index.mjs';

const NETWORK_SERVICE = 'openscientistAirgapSandboxPolicy.network';

function fakeCtx(service) {
  const provided = new Map();
  const disposers = [];
  return {
    sandboxPolicy: service,
    provided,
    provide(key, value) {
      provided.set(key, value);
    },
    effect(setup) {
      const dispose = setup();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    runDisposers() {
      for (const dispose of disposers.splice(0)) dispose();
    },
  };
}

function fakeNative() {
  return {
    defaultMode: 'workspace-write',
    resolve(request = {}) {
      return {
        mode: request.mode ?? this.defaultMode,
        workspaceRoot: '/fallback-root',
      };
    },
    overrideOf() {
      return undefined;
    },
    registerWritableRoot() {
      return () => {};
    },
  };
}

function canonical(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

test('exports a plugin name and requires the native sandboxPolicy slot', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('sandboxPolicy'));
});

test('network policy defaults to a closed air-gapped posture', () => {
  const policy = createNetworkPolicy();
  assert.equal(policy.allowNetwork, false);
  assert.deepEqual(policy.allowedHosts, []);
  assert.equal(typeof policy.localLiteratureSource, 'string');
  assert.equal(typeof policy.localInferenceEndpoint, 'string');
  assert.equal(canReachHost(policy, 'pubmed.ncbi.nlm.nih.gov'), false);
  assert.equal(canReachHost(policy, 'example.invalid'), false);
});

test('allowed hosts are lowercased, trimmed, deduplicated and exclusive', () => {
  const policy = createNetworkPolicy({ allowedHosts: [' Local.PubMed ', 'local.pubmed', 'mirror.local'] });
  assert.deepEqual(policy.allowedHosts, ['local.pubmed', 'mirror.local']);
  assert.equal(canReachHost(policy, 'LOCAL.pubmed'), true);
  assert.equal(canReachHost(policy, 'pypi.org'), false);
  assert.equal(canReachHost(policy, 'mirror.local'), true);
});

test('allowNetwork admits any host', () => {
  const policy = createNetworkPolicy({ allowNetwork: true, allowedHosts: [] });
  assert.equal(canReachHost(policy, 'example.org'), true);
  assert.equal(canReachHost(policy, 'pubmed.ncbi.nlm.nih.gov'), true);
});

test('local literature and inference declarations can be overridden', () => {
  const policy = createNetworkPolicy({
    localLiteratureSource: 'srv-pubmed:/data/pubmed',
    localInferenceEndpoint: 'unix:/run/llama.sock',
  });
  assert.equal(policy.localLiteratureSource, 'srv-pubmed:/data/pubmed');
  assert.equal(policy.localInferenceEndpoint, 'unix:/run/llama.sock');
});

test('network policy validates its inputs', () => {
  assert.throws(() => createNetworkPolicy({ allowedHosts: 'local.pubmed' }), /allowedHosts must be an array/);
  assert.throws(() => createNetworkPolicy({ allowedHosts: ['  '] }), /non-empty string/);
  assert.throws(() => createNetworkPolicy({ allowNetwork: 'yes' }), /allowNetwork must be a boolean/);
  assert.throws(() => createNetworkPolicy({ localInferenceEndpoint: '' }), /non-empty string/);
  assert.throws(() => canReachHost(createNetworkPolicy(), ''), /non-empty string/);
});

test('canWritePath implements the three-mode contract', () => {
  const workspace = '/tmp/ws';
  const extra = '/tmp/extra';
  const policy = { mode: 'workspace-write', workspaceRoot: workspace, additionalWritableRoots: [extra] };
  assert.equal(canWritePath(policy, '/tmp/ws/a.txt'), true);
  assert.equal(canWritePath(policy, '/tmp/extra/a.txt'), true);
  assert.equal(canWritePath(policy, '/tmp/other/a.txt'), false);
  assert.equal(canWritePath(policy, '/tmp/ws-sibling/a.txt'), false);
  assert.equal(canWritePath({ mode: 'read-only', workspaceRoot: workspace }, '/tmp/ws/a.txt'), false);
  assert.equal(canWritePath({ mode: 'danger-full-access', workspaceRoot: workspace }, '/anywhere/a.txt'), true);
  assert.throws(() => canWritePath({ mode: 'root', workspaceRoot: workspace }, '/tmp/ws/a.txt'), /unknown sandbox mode/);
  assert.throws(() => canWritePath(policy, 'relative.txt'), /absolute/);
});

test('apply decorates the live native service instead of providing a second one', () => {
  const native = fakeNative();
  const ctx = fakeCtx(native);
  const returned = apply(ctx, {});

  assert.equal(
    returned,
    undefined,
    'apply must not return the service: cordis treats a returned value as a plugin effect and the native fiber fails to activate',
  );
  assert.equal(ctx.provided.has('sandboxPolicy'), false, 'must not provide sandboxPolicy again');
  assert.equal(typeof native.canReachHost, 'function');
  assert.equal(typeof native.networkPolicy, 'function');
  assert.equal(native.defaultMode, 'workspace-write');
  assert.equal(native.resolve({ mode: 'read-only' }).mode, 'read-only');
  assert.equal(native.overrideOf(), undefined);

  const alias = ctx.provided.get(NETWORK_SERVICE);
  assert.ok(alias, 'plugin-prefixed network service must be provided');
  assert.deepEqual(alias.networkPolicy(), native.networkPolicy());
  assert.equal(alias.canReachHost('example.invalid'), false);
  assert.equal(alias.canReachHost('pubmed.ncbi.nlm.nih.gov'), false);

  ctx.runDisposers();
  assert.equal('canReachHost' in native, false, 'disposal restores the original service shape');
  assert.equal('networkPolicy' in native, false);
});

test('decoration is reference counted and refuses conflicting network policies', () => {
  const native = fakeNative();
  const first = decorateSandboxPolicy(native, createNetworkPolicy());
  const second = decorateSandboxPolicy(native, createNetworkPolicy());
  assert.equal(typeof native.canReachHost, 'function');
  first.dispose();
  assert.equal(typeof native.canReachHost, 'function');
  second.dispose();
  assert.equal('canReachHost' in native, false);

  const held = decorateSandboxPolicy(native, createNetworkPolicy());
  assert.throws(
    () => decorateSandboxPolicy(native, createNetworkPolicy({ allowNetwork: true })),
    /different airgap network policy/,
  );
  held.dispose();
  assert.equal('canReachHost' in native, false);
});

test('apply rejects a host without the native sandboxPolicy service', () => {
  assert.throws(() => apply({}, {}), /sandboxPolicy is required/);
  assert.throws(() => apply({ sandboxPolicy: { defaultMode: 'workspace-write' } }, {}), /resolve must be a function/);
  assert.throws(
    () => apply(fakeCtx(fakeNative()), { defaultMode: 'read-only' }),
    /defaultMode belongs to/,
  );
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('sandboxPolicy');
  assert.ok(service && typeof service === 'object', 'native sandboxPolicy service must be mounted');
  for (const method of ['resolve', 'overrideOf', 'registerWritableRoot', 'canReachHost', 'networkPolicy']) {
    assert.equal(typeof service[method], 'function', 'sandboxPolicy.' + method + ' must be callable');
  }
  assert.ok(
    ['read-only', 'workspace-write', 'danger-full-access'].includes(service.defaultMode),
    'defaultMode must be a known sandbox mode',
  );

  const workspace = mkdtempSync(join(tmpdir(), 'airgap-self-ws-'));
  const extra = mkdtempSync(join(tmpdir(), 'airgap-self-extra-'));
  try {
    const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } });

    const fallback = service.resolve();
    assert.ok(isAbsolute(fallback.workspaceRoot), 'agentless resolve must give an absolute root');

    const base = service.resolve({ session });
    assert.equal(base.mode, service.defaultMode);
    assert.equal(canonical(base.workspaceRoot), canonical(workspace));
    assert.equal(service.overrideOf(session), undefined);

    session.append('sandbox/mode', { mode: 'read-only' });
    assert.equal(service.overrideOf(session), 'read-only');
    assert.equal(service.resolve({ session }).mode, 'read-only');
    assert.equal(service.resolve({ session, mode: 'workspace-write' }).mode, 'workspace-write');

    const revoke = service.registerWritableRoot(session, extra);
    assert.equal(typeof revoke, 'function');
    assert.ok((service.resolve({ session }).additionalWritableRoots ?? []).includes(extra));
    revoke();
    assert.equal((service.resolve({ session }).additionalWritableRoots ?? []).includes(extra), false);

    const network = service.networkPolicy();
    assert.equal(network.allowNetwork, false);
    assert.deepEqual(network.allowedHosts, []);
    assert.equal(typeof network.localLiteratureSource, 'string');
    assert.equal(typeof network.localInferenceEndpoint, 'string');
    assert.equal(service.canReachHost('example.invalid'), false);
    assert.equal(service.canReachHost('pubmed.ncbi.nlm.nih.gov'), false);

    const alias = ctx.reflect.get(NETWORK_SERVICE);
    assert.ok(alias, 'plugin-prefixed network service must be registered');
    assert.deepEqual(alias.networkPolicy(), network);
    assert.equal(alias.canReachHost('example.invalid'), false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(extra, { recursive: true, force: true });
  }
}