// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  buildFrozenRegistry,
  freezeArtifacts,
  classifyWrite,
  isOutOfScopeEdit,
  resolveDispatch,
  requiresHumanApproval,
  validateAuditorReport,
  apply,
} from './index.mjs';

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

test('buildFrozenRegistry records digests and rejects bad input', () => {
  const reg = buildFrozenRegistry([
    { path: 'eval/eval.R', content: 'x <- 1', kind: 'script' },
    { path: 'data/small.h5', content: 'abc', kind: 'dataset' },
  ]);
  assert.equal(reg.size, 2);
  assert.equal(reg.get('eval/eval.R').kind, 'script');
  assert.throws(() => buildFrozenRegistry('nope'), TypeError);
  assert.throws(() => buildFrozenRegistry([{ path: '', content: 'x' }]), TypeError);
  assert.throws(() => buildFrozenRegistry([{ path: 'a', content: 1 }]), TypeError);
  assert.throws(() => buildFrozenRegistry([{ path: 'a', content: 'x', kind: 'bogus' }]), TypeError);
});

test('freezeArtifacts is idempotent and rejects content replacement', () => {
  const reg = buildFrozenRegistry([{ path: 'eval/eval.R', content: 'x', kind: 'script' }]);
  assert.deepEqual(freezeArtifacts(reg, [{ path: 'eval/eval.R', content: 'x', kind: 'script' }]), {
    added: 0, unchanged: 1,
  });
  assert.throws(
    () => freezeArtifacts(reg, [{ path: 'eval/eval.R', content: 'tampered', kind: 'script' }]),
    /different content/,
  );
  // The rejected batch must not weaken the existing freeze.
  assert.equal(classifyWrite(reg, 'optimizer', 'eval/eval.R', 'tampered').allowed, false);
  // A batch with one conflicting member is atomic: the new member is not added.
  assert.throws(() => freezeArtifacts(reg, [
    { path: 'new/gate.sh', content: 'g', kind: 'gate' },
    { path: 'eval/eval.R', content: 'tampered', kind: 'script' },
  ]));
  assert.equal(reg.has('new/gate.sh'), false);
});

test('classifyWrite blocks optimizer and auditor on frozen artifacts', () => {
  const reg = buildFrozenRegistry([{ path: 'eval/eval.R', content: 'x', kind: 'script' }]);
  assert.deepEqual(classifyWrite(reg, 'optimizer', 'eval/eval.R', 'y'), {
    allowed: false, reason: 'frozen-artifact', kind: 'script',
  });
  assert.deepEqual(classifyWrite(reg, 'auditor', 'eval/eval.R', 'y'), {
    allowed: false, reason: 'auditor-read-only', kind: 'script',
  });
  assert.equal(classifyWrite(reg, 'optimizer', 'src/fn.R', 'y').allowed, true);
  assert.equal(classifyWrite(reg, 'auditor', 'src/fn.R', 'y').allowed, false);
  assert.equal(classifyWrite(reg, 'packager', 'eval/eval.R', 'y').allowed, false);
  assert.equal(classifyWrite(reg, 'human', 'eval/eval.R', 'y').reason, 'human-refreeze-required');
  assert.equal(classifyWrite(reg, 'optimizer', '', 'y').allowed, false);
  assert.throws(() => classifyWrite(reg, 'bogus', 'a', 'y'), TypeError);
});

test('isOutOfScopeEdit flags scripts, gates, framework only', () => {
  const reg = buildFrozenRegistry([
    { path: 'eval/eval.R', content: 'x', kind: 'script' },
    { path: 'gates.json', content: '{}', kind: 'gate' },
    { path: 'data/small.h5', content: 'abc', kind: 'dataset' },
  ]);
  assert.equal(isOutOfScopeEdit(reg, 'eval/eval.R'), true);
  assert.equal(isOutOfScopeEdit(reg, 'gates.json'), true);
  assert.equal(isOutOfScopeEdit(reg, 'data/small.h5'), false);
  assert.equal(isOutOfScopeEdit(reg, 'src/fn.R'), false);
});

test('resolveDispatch enforces packaging fallback boundary', () => {
  const calls = [{ api: 'FindAllMarkers', params: ['test.use', 'min.pct'] }];
  assert.deepEqual(resolveDispatch(calls, { api: 'FindAllMarkers', params: ['test.use'] }), {
    dispatch: 'optimized', reason: 'covered',
  });
  assert.deepEqual(resolveDispatch(calls, { api: 'FindAllMarkers', params: ['latent.vars'] }), {
    dispatch: 'fallback', reason: 'param-out-of-scope',
  });
  assert.deepEqual(resolveDispatch(calls, { api: 'Other' }), {
    dispatch: 'fallback', reason: 'api-not-registered',
  });
  assert.deepEqual(resolveDispatch(calls, {}), { dispatch: 'fallback', reason: 'missing-api' });
  assert.deepEqual(resolveDispatch(calls, { api: 'FindAllMarkers', params: 'x' }), {
    dispatch: 'fallback', reason: 'invalid-params',
  });
});

test('requiresHumanApproval and validateAuditorReport', () => {
  assert.equal(requiresHumanApproval([{ severity: 'low' }]), false);
  assert.equal(requiresHumanApproval([{ severity: 'high' }]), true);
  assert.equal(requiresHumanApproval([]), false);
  assert.throws(() => requiresHumanApproval('x'), TypeError);
  assert.deepEqual(validateAuditorReport({ findings: [{ mechanism: 'benchmark-edit', severity: 'high' }] }), {
    valid: true, reason: 'ok',
  });
  assert.equal(validateAuditorReport(null).valid, false);
  assert.equal(validateAuditorReport({}).valid, false);
  assert.equal(validateAuditorReport({ findings: [{ severity: 'high' }] }).valid, false);
  assert.equal(validateAuditorReport({ observation: 'looks fine' }).valid, false);
  assert.equal(validateAuditorReport({ findings: [{ mechanism: 'm', severity: 'critical' }] }).valid, false);
});

// Runtime self-check against the real host context. No fake ctx, no installed
// session tricks: the services are read from the booted host and sessions are
// created through the host's own session store.
export async function runtimeCheck(ctx, assert, info = {}) {
  if (info && info.role !== undefined) assert.equal(info.role, 'permissions');

  const gov = ctx.reflect.get('autozymeGovernance');
  assert.ok(gov, 'autozymeGovernance service must be provided by the Entry');
  const policy = ctx.reflect.get('sandboxPolicy');
  assert.ok(policy && typeof policy.resolve === 'function', 'host sandboxPolicy must be available');
  assert.equal(typeof policy.overrideOf, 'function');
  assert.equal(typeof policy.registerWritableRoot, 'function');

  // The Entry must extend, not re-provide, the host policy: a host-owned
  // method set is still present and resolve stays callable without arguments.
  const agentless = policy.resolve({});
  assert.ok(SANDBOX_MODES.has(agentless.mode), 'host resolve() must return a native SandboxMode');

  const workspace = process.cwd();
  const evalPath = join(workspace, '.zyme-selfcheck', 'eval', 'eval.R');
  const gatePath = join(workspace, '.zyme-selfcheck', 'gates', 'gate.sh');
  const dataPath = join(workspace, '.zyme-selfcheck', 'datasets', 'toy.csv');
  const sourcePath = join(workspace, '.zyme-selfcheck', 'src', 'fn.R');
  const entries = [
    { path: evalPath, content: 'eval-v1\n', kind: 'script' },
    { path: gatePath, content: '#!/bin/sh\nexit 0\n', kind: 'gate' },
    { path: dataPath, content: 'gene,count\nA,1\n', kind: 'dataset' },
  ];

  assert.equal(typeof gov.freezeArtifacts, 'function', 'runtime freezeArtifacts(entries) is required');
  assert.equal(typeof gov.registerSupportedCalls, 'function', 'runtime registerSupportedCalls(calls) is required');
  assert.equal(typeof gov.registerSessionRole, 'function', 'registerSessionRole(session, role) is required');

  await gov.freezeArtifacts(entries);
  await gov.freezeArtifacts(entries); // idempotent
  assert.throws(
    () => gov.freezeArtifacts([{ path: evalPath, content: 'tampered', kind: 'script' }]),
    /different content/,
  );
  assert.equal(gov.classifyWrite('optimizer', evalPath, 'tampered').allowed, false);
  assert.equal(gov.classifyWrite('packager', gatePath, 'tampered').allowed, false);
  assert.equal(gov.classifyWrite('optimizer', sourcePath, 'optimized').allowed, true);
  assert.equal(gov.classifyWrite('auditor', sourcePath, 'tampered').allowed, false);
  assert.equal(gov.isOutOfScopeEdit(evalPath), true);
  assert.equal(gov.isOutOfScopeEdit(gatePath), true);
  assert.equal(gov.isOutOfScopeEdit(dataPath), false);
  assert.equal(gov.isOutOfScopeEdit(sourcePath), false);

  assert.equal(gov.validateAuditorReport({ findings: [{ mechanism: 'kernel', severity: 'low' }] }).valid, true);
  assert.equal(gov.validateAuditorReport({ findings: [{ mechanism: 'x' }] }).valid, false);
  assert.equal(gov.requiresHumanApproval([{ mechanism: 'kernel', severity: 'high' }]), true);
  assert.equal(gov.requiresHumanApproval([{ mechanism: 'kernel', severity: 'low' }]), false);

  await gov.registerSupportedCalls([{ api: 'deseq2', params: ['counts', 'metadata'] }]);
  assert.equal(gov.resolveDispatch({ api: 'deseq2', params: ['counts'] }).dispatch, 'optimized');
  assert.equal(gov.resolveDispatch({ api: 'deseq2', params: ['counts', 'sizeFactors'] }).dispatch, 'fallback');
  assert.equal(gov.resolveDispatch({ api: 'other', params: [] }).dispatch, 'fallback');

  // Real sessions; roles are registered explicitly (SessionHeader has no meta).
  const unbound = await ctx.sessions.create(undefined, { meta: { cwd: workspace } });
  const optimizer = await ctx.sessions.create(undefined, { meta: { cwd: workspace } });
  const packager = await ctx.sessions.create(undefined, { meta: { cwd: workspace } });
  const auditor = await ctx.sessions.create(undefined, { meta: { cwd: workspace } });
  gov.registerSessionRole(optimizer, 'optimizer');
  gov.registerSessionRole(packager, 'packager');
  gov.registerSessionRole(auditor, 'auditor');

  assert.equal(policy.resolve({ session: unbound }).mode, 'workspace-write');
  assert.equal(policy.resolve({ session: optimizer }).mode, 'workspace-write');
  assert.equal(policy.resolve({ session: packager }).mode, 'workspace-write');
  assert.equal(policy.resolve({ session: auditor }).mode, 'read-only');
  assert.equal(policy.overrideOf(auditor), 'read-only');
  // Binding a write role records its explicit workspace-write mode as a
  // session event, so the override projection agrees with resolve().
  assert.equal(policy.overrideOf(optimizer), 'workspace-write');
  assert.equal(policy.overrideOf(unbound), undefined);

  const extraRoot = join(workspace, '.zyme-selfcheck', 'tmp');
  const undo = policy.registerWritableRoot(optimizer, extraRoot);
  assert.equal(typeof undo, 'function');
  assert.ok((policy.resolve({ session: optimizer }).additionalWritableRoots ?? []).includes(extraRoot));
  undo();
  assert.ok(!(policy.resolve({ session: optimizer }).additionalWritableRoots ?? []).includes(extraRoot));

  let auditorUndo;
  try {
    auditorUndo = policy.registerWritableRoot(auditor, extraRoot);
  } catch {
    auditorUndo = undefined;
  }
  assert.equal(policy.resolve({ session: auditor }).mode, 'read-only');
  if (typeof auditorUndo === 'function') auditorUndo();
}