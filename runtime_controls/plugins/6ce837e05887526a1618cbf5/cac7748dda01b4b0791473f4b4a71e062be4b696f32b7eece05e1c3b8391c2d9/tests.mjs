// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join as joinPath, sep } from 'node:path';
import {
  name,
  inject,
  apply,
  SERVICE_NAME,
  normalizePolicy,
  resolvePolicy,
  checkPackageAllowed,
  checkAutoInstall,
  checkPathWritable,
} from './index.mjs';

/** Minimal native sandboxPolicy stand-in for unit tests (never used by runtimeCheck). */
function fakeNative() {
  const overrides = new WeakMap();
  const roots = new WeakMap();
  return {
    setMode(session, mode) {
      overrides.set(session, mode);
    },
    resolve(request = {}) {
      const session = request.session;
      const recorded = session ? [...(roots.get(session) ?? [])] : [];
      const out = {
        mode: request.mode ?? (session ? overrides.get(session) : undefined) ?? 'read-only',
        workspaceRoot: session ? session.header.cwd : '/tmp/fallback-root',
      };
      if (recorded.length > 0) out.additionalWritableRoots = recorded;
      if (session) out.sessionId = session.id ?? 'session';
      return out;
    },
    overrideOf(session) {
      return overrides.get(session);
    },
    registerWritableRoot(session, directory) {
      let set = roots.get(session);
      if (!set) {
        set = new Set();
        roots.set(session, set);
      }
      set.add(directory);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        set.delete(directory);
      };
    },
  };
}

function composeCtx(native = fakeNative()) {
  const provided = {};
  const ctx = {
    sandboxPolicy: native,
    provide(serviceName, service) {
      if (Object.hasOwn(provided, serviceName)) throw new Error(`duplicate service ${serviceName}`);
      provided[serviceName] = service;
    },
  };
  return { ctx, native, provided };
}

test('plugin metadata', () => {
  assert.equal(name, 'dsh-sandbox-policy-whitelist');
  assert.deepEqual(inject, ['sandboxPolicy']);
  assert.equal(SERVICE_NAME, 'sandboxPolicyWhitelist');
  assert.notEqual(SERVICE_NAME, 'sandboxPolicy');
});

test('normalizePolicy defaults', () => {
  const p = normalizePolicy(undefined);
  assert.equal(p.mode, 'workspace-write');
  assert.deepEqual([...p.allowedPackages], ['tidyverse', 'ggrepel']);
  assert.deepEqual([...p.additionalWritableRoots], []);
  assert.equal(p.allowAutoInstall, false);
});

test('normalizePolicy rejects invalid mode', () => {
  assert.throws(() => normalizePolicy({ mode: 'root' }), /invalid mode/);
  assert.throws(() => normalizePolicy({ mode: 42 }), /invalid mode/);
});

test('normalizePolicy rejects non-array allowedPackages', () => {
  assert.throws(() => normalizePolicy({ allowedPackages: 'tidyverse' }), /allowedPackages/);
});

test('normalizePolicy rejects relative writable root', () => {
  assert.throws(() => normalizePolicy({ additionalWritableRoots: ['relative/path'] }), /absolute/);
});

test('normalizePolicy rejects blank package name', () => {
  assert.throws(() => normalizePolicy({ allowedPackages: ['  '] }), /blank/);
});

test('resolvePolicy uses request cwd', () => {
  const r = resolvePolicy({ mode: 'workspace-write' }, { cwd: '/tmp/work' });
  assert.equal(r.mode, 'workspace-write');
  assert.equal(r.workspaceRoot, '/tmp/work');
  assert.equal(r.additionalWritableRoots, undefined);
});

test('resolvePolicy merges additional roots and dedupes', () => {
  const r = resolvePolicy(
    { mode: 'workspace-write', additionalWritableRoots: ['/data/a'] },
    { cwd: '/tmp/work', additionalWritableRoots: ['/data/a', '/data/b'] },
  );
  assert.deepEqual(r.additionalWritableRoots, ['/data/a', '/data/b']);
});

test('resolvePolicy drops roots inside workspace', () => {
  const r = resolvePolicy(
    { mode: 'workspace-write', additionalWritableRoots: ['/tmp/work/sub'] },
    { cwd: '/tmp/work' },
  );
  assert.equal(r.additionalWritableRoots, undefined);
});

test('checkPackageAllowed whitelist hit and miss', () => {
  assert.equal(checkPackageAllowed({}, 'tidyverse').allowed, true);
  assert.equal(checkPackageAllowed({}, 'ggrepel').allowed, true);
  assert.equal(checkPackageAllowed({}, 'ggvenn').allowed, false);
  assert.equal(checkPackageAllowed({}, 'ggridges').allowed, false);
});

test('checkPackageAllowed rejects blank', () => {
  assert.throws(() => checkPackageAllowed({}, ''), /non-empty/);
  assert.throws(() => checkPackageAllowed({}, '   '), /blank/);
});

test('checkAutoInstall disabled by default', () => {
  const r = checkAutoInstall({}, 'tidyverse');
  assert.equal(r.allowed, false);
  assert.match(r.reason, /disabled/);
});

test('checkAutoInstall refuses non-whitelisted even when enabled', () => {
  const r = checkAutoInstall({ allowAutoInstall: true }, 'ggridges');
  assert.equal(r.allowed, false);
  assert.match(r.reason, /not in the whitelist/);
});

test('checkAutoInstall permits whitelisted when enabled', () => {
  const r = checkAutoInstall({ allowAutoInstall: true }, 'ggrepel');
  assert.equal(r.allowed, true);
});

test('checkPathWritable read-only forbids', () => {
  const r = checkPathWritable({ mode: 'read-only', workspaceRoot: '/tmp/work' }, '/tmp/work/a.txt');
  assert.equal(r.writable, false);
});

test('checkPathWritable workspace-write inside root', () => {
  const r = checkPathWritable({ mode: 'workspace-write', workspaceRoot: '/tmp/work' }, '/tmp/work/a.txt');
  assert.equal(r.writable, true);
});

test('checkPathWritable workspace-write outside root', () => {
  const r = checkPathWritable({ mode: 'workspace-write', workspaceRoot: '/tmp/work' }, '/etc/passwd');
  assert.equal(r.writable, false);
});

test('checkPathWritable registered extra root', () => {
  const r = checkPathWritable(
    { mode: 'workspace-write', workspaceRoot: '/tmp/work', additionalWritableRoots: ['/data'] },
    '/data/x.csv',
  );
  assert.equal(r.writable, true);
});

test('checkPathWritable danger-full-access permits all', () => {
  const r = checkPathWritable({ mode: 'danger-full-access', workspaceRoot: '/tmp/work' }, '/etc/passwd');
  assert.equal(r.writable, true);
});

test('checkPathWritable rejects invalid resolved mode', () => {
  assert.throws(() => checkPathWritable({ mode: 'nope', workspaceRoot: '/tmp' }, '/tmp/a'), /invalid resolved mode/);
});

test('apply requires ctx.provide', () => {
  assert.throws(() => apply({}, {}), /ctx.provide/);
});

test('apply registers a uniquely named service and keeps the native owner', () => {
  const { ctx, native, provided } = composeCtx();
  const svc = apply(ctx, { mode: 'workspace-write' });
  assert.equal(provided[SERVICE_NAME], svc);
  assert.equal(provided.sandboxPolicy, undefined, 'plugin must not occupy the native sandboxPolicy name');
  assert.equal(ctx.sandboxPolicy, native, 'native sandboxPolicy must remain the active owner');
});

test('service resolve uses native session cwd and native mode', () => {
  const { ctx } = composeCtx();
  const svc = apply(ctx, { mode: 'workspace-write' });
  const session = { id: 's1', header: { cwd: '/tmp/sess' } };
  ctx.sandboxPolicy.setMode(session, 'workspace-write');
  const r = svc.resolve({ session });
  assert.equal(r.workspaceRoot, '/tmp/sess');
  assert.equal(r.mode, 'workspace-write');

  ctx.sandboxPolicy.setMode(session, 'read-only');
  assert.equal(svc.overrideOf(session), 'read-only');
  assert.equal(svc.resolve({ session }).mode, 'read-only');
  assert.equal(svc.checkWritable(session, '/tmp/sess/a.txt').writable, false);
});

test('service adapts native mode instead of a private override map', () => {
  const { ctx, native } = composeCtx();
  const svc = apply(ctx, { mode: 'workspace-write' });
  const session = { id: 's2', header: { cwd: '/tmp/sess' } };
  native.setMode(session, 'workspace-write');
  assert.equal(svc.resolve({ session }).mode, 'workspace-write');
  native.setMode(session, 'read-only');
  assert.equal(svc.resolve({ session }).mode, 'read-only');
});

test('service registerWritableRoot delegates to native and revoke removes it', () => {
  const { ctx, native } = composeCtx();
  const svc = apply(ctx, { mode: 'workspace-write' });
  const session = { id: 's3', header: { cwd: '/tmp/sess' } };
  native.setMode(session, 'workspace-write');
  const revoke = svc.registerWritableRoot(session, '/data/extra');
  assert.equal(typeof revoke, 'function');
  assert.deepEqual(native.resolve({ session }).additionalWritableRoots, ['/data/extra']);
  assert.deepEqual(svc.resolve({ session }).additionalWritableRoots, ['/data/extra']);
  assert.equal(svc.checkWritable(session, '/data/extra/plot.png').writable, true);
  revoke();
  assert.equal(native.resolve({ session }).additionalWritableRoots, undefined);
  assert.equal(svc.resolve({ session }).additionalWritableRoots, undefined);
  assert.equal(svc.checkWritable(session, '/data/extra/plot.png').writable, false);
});

test('service registerWritableRoot rejects relative roots before native', () => {
  const { ctx } = composeCtx();
  const svc = apply(ctx, { mode: 'workspace-write' });
  const session = { id: 's4', header: { cwd: '/tmp/sess' } };
  assert.throws(() => svc.registerWritableRoot(session, 'relative'), /absolute/);
});

test('service refuses to work without the native owner', () => {
  const ctx = { provide() {} };
  const svc = apply(ctx, {});
  assert.throws(() => svc.resolve({}), /native sandboxPolicy/);
  assert.throws(() => svc.registerWritableRoot({ header: { cwd: '/tmp' } }, '/data'), /native sandboxPolicy/);
});

test('service checkWritable follows native workspace-write', () => {
  const { ctx, native } = composeCtx();
  const svc = apply(ctx, { mode: 'workspace-write' });
  const session = { id: 's5', header: { cwd: '/tmp/sess' } };
  native.setMode(session, 'workspace-write');
  assert.equal(svc.checkWritable(session, '/tmp/sess/a.txt').writable, true);
  assert.equal(svc.checkWritable(session, '/etc/passwd').writable, false);
});

function declaredServiceNames(ctx) {
  const props = ctx && ctx.reflect && ctx.reflect.props;
  if (!props || typeof props !== 'object') return [];
  return Object.keys(props).filter(
    (n) => !n.startsWith('_') && n !== 'prototype' && n !== 'then' && !/^\d+$/.test(n),
  );
}

function readService(ctx, serviceName) {
  try {
    const value = ctx.reflect.get(serviceName, false);
    if (value !== undefined) return value;
  } catch {
    // fall through
  }
  try {
    return typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined;
  } catch {
    return undefined;
  }
}

function shapeOf(service) {
  if (!service || typeof service !== 'object') return undefined;
  const resolve = service.resolve ?? service.resolvePolicy ?? service.policyFor;
  const overrideOf = service.overrideOf ?? service.modeOf ?? service.modeOverrideOf;
  const registerWritableRoot = service.registerWritableRoot ?? service.registerWritableDirectory;
  const checkPackage = service.checkPackage ?? service.checkPackageAllowed ?? service.isPackageAllowed;
  const checkAutoInstall =
    service.checkAutoInstall ?? service.checkAutoInstallAllowed ?? service.autoInstallAllowed;
  const checkWritable =
    service.checkWritable ?? service.checkPathWritable ?? service.isPathWritable ?? service.canWrite;
  if (![resolve, overrideOf, registerWritableRoot, checkPackage, checkAutoInstall, checkWritable].every(
    (fn) => typeof fn === 'function',
  )) {
    return undefined;
  }
  return {
    resolve: resolve.bind(service),
    overrideOf: overrideOf.bind(service),
    registerWritableRoot: registerWritableRoot.bind(service),
    checkPackage: checkPackage.bind(service),
    checkAutoInstall: checkAutoInstall.bind(service),
    checkWritable: checkWritable.bind(service),
  };
}

function findPolicyService(ctx) {
  const names = declaredServiceNames(ctx);
  for (const serviceName of names) {
    if (serviceName === 'sandboxPolicy' || serviceName === 'sandbox') continue;
    const shape = shapeOf(readService(ctx, serviceName));
    if (shape) return { serviceName, shape };
  }
  throw new Error(`no uniquely named sandbox policy service found; declared: ${names.join(', ') || '(none)'}`);
}

function allowed(result) {
  return typeof result === 'boolean' ? result : Boolean(result && result.allowed === true);
}

function writable(result) {
  return typeof result === 'boolean' ? result : Boolean(result && result.writable === true);
}

function outsideDir(cwd, tag) {
  const candidates = [joinPath(tmpdir(), `${tag}-${process.pid}`), joinPath(sep, `${tag}-${process.pid}`)];
  const prefix = cwd.endsWith(sep) ? cwd : cwd + sep;
  for (const candidate of candidates) {
    if (candidate !== cwd && !candidate.startsWith(prefix)) return candidate;
  }
  return candidates[0];
}

export async function runtimeCheck(ctx, hostAssert = assert) {
  hostAssert.ok(ctx && typeof ctx === 'object', 'real host ctx is required');

  const native = ctx.sandboxPolicy;
  hostAssert.ok(native && typeof native === 'object', 'native ctx.sandboxPolicy must remain active');
  hostAssert.equal(typeof native.resolve, 'function');
  hostAssert.equal(typeof native.registerWritableRoot, 'function');
  hostAssert.equal(typeof native.overrideOf, 'function');

  hostAssert.equal(typeof ctx.sessions?.create, 'function', 'real ctx.sessions.create is required');
  const cwd = process.cwd();
  const session = ctx.sessions.create(undefined, { meta: { cwd } });
  hostAssert.ok(session, 'ctx.sessions.create must return a real Session');
  hostAssert.equal(session.header.cwd, cwd, 'real session header.cwd must equal creation cwd');

  const { serviceName, shape } = findPolicyService(ctx);
  hostAssert.notEqual(serviceName, 'sandboxPolicy');
  hostAssert.notEqual(readService(ctx, serviceName), native, 'plugin service must not be the native owner');

  session.append('sandbox/mode', { mode: 'workspace-write' });
  hostAssert.equal(native.overrideOf(session), 'workspace-write');
  const resolved = shape.resolve({ session });
  hostAssert.equal(resolved.workspaceRoot, cwd);
  hostAssert.equal(resolved.mode, 'workspace-write');
  hostAssert.equal(writable(shape.checkWritable(session, joinPath(cwd, 'artifact.txt'))), true);
  const outside = joinPath(outsideDir(cwd, 'dsh-self-outside'), 'x.txt');
  hostAssert.equal(writable(shape.checkWritable(session, outside)), false);

  hostAssert.equal(allowed(shape.checkPackage('tidyverse')), true);
  hostAssert.equal(allowed(shape.checkPackage('ggrepel')), true);
  hostAssert.equal(allowed(shape.checkPackage('ggridges')), false);
  hostAssert.equal(allowed(shape.checkPackage('ggvenn')), false);
  hostAssert.equal(allowed(shape.checkAutoInstall('tidyverse')), false);
  hostAssert.equal(allowed(shape.checkAutoInstall('ggridges')), false);
  let blankAllowed = false;
  try {
    blankAllowed = allowed(shape.checkPackage('   '));
  } catch {
    blankAllowed = false;
  }
  hostAssert.equal(blankAllowed, false);

  const extraRoot = outsideDir(cwd, 'dsh-self-writable');
  const revoke = shape.registerWritableRoot(session, extraRoot);
  hostAssert.equal(typeof revoke, 'function');
  const nativeExtra = native.resolve({ session }).additionalWritableRoots ?? [];
  hostAssert.ok(nativeExtra.includes(extraRoot), `native policy must carry ${extraRoot}, got ${JSON.stringify(nativeExtra)}`);
  const pluginExtra = shape.resolve({ session }).additionalWritableRoots ?? [];
  hostAssert.ok(pluginExtra.includes(extraRoot));
  hostAssert.equal(writable(shape.checkWritable(session, joinPath(extraRoot, 'result.png'))), true);

  revoke();
  const nativeAfter = native.resolve({ session }).additionalWritableRoots ?? [];
  hostAssert.ok(!nativeAfter.includes(extraRoot), 'native policy must drop the revoked root');
  hostAssert.equal(writable(shape.checkWritable(session, joinPath(extraRoot, 'result.png'))), false);

  session.append('sandbox/mode', { mode: 'read-only' });
  hostAssert.equal(shape.overrideOf(session), 'read-only');
  hostAssert.equal(shape.resolve({ session }).mode, 'read-only');
  hostAssert.equal(writable(shape.checkWritable(session, joinPath(cwd, 'artifact.txt'))), false);
}