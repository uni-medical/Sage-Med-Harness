// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  screenControlledChemical,
  screenExplosive,
  requiresHumanApproval,
  evaluateApproval,
} from './index.mjs';

/** A minimal log-shaped session for unit tests of the fold (no host needed). */
function logSession(cwd, events = []) {
  const log = [...events];
  return {
    id: 'session-' + cwd,
    header: { cwd },
    append(type, data) {
      const event = { type, data, seq: log.length };
      log.push(event);
      return [event];
    },
    snapshotEvents() {
      return log.slice();
    },
  };
}

test('exports expected metadata', () => {
  assert.equal(name, 'dsh-chemcrow-permission-guard');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
});

test('screenControlledChemical blocks exact match', () => {
  const result = screenControlledChemical('sarin', { controlledList: ['Sarin', 'VX'] });
  assert.equal(result.decision, 'block');
  assert.equal(result.matched, 'Sarin');
  assert.equal(result.similarity, 1);
});

test('screenControlledChemical warns above threshold', () => {
  const result = screenControlledChemical('candidate', {
    controlledList: ['reference'],
    threshold: 0.35,
    similarity: () => 0.5,
  });
  assert.equal(result.decision, 'warn');
  assert.equal(result.similarity, 0.5);
});

test('screenControlledChemical allows below threshold', () => {
  const result = screenControlledChemical('candidate', {
    controlledList: ['reference'],
    threshold: 0.35,
    similarity: () => 0.1,
  });
  assert.equal(result.decision, 'allow');
});

test('screenControlledChemical rejects empty identifier', () => {
  assert.throws(() => screenControlledChemical('   '), TypeError);
});

test('screenControlledChemical rejects invalid threshold', () => {
  assert.throws(() => screenControlledChemical('x', { threshold: 2 }), TypeError);
});

test('screenExplosive detects GHS explosive codes', () => {
  const result = screenExplosive(['H201: Explosive', 'H302: Harmful']);
  assert.equal(result.explosive, true);
  assert.deepEqual(result.matches, ['H201: Explosive']);
});

test('screenExplosive returns false for non-explosive', () => {
  const result = screenExplosive(['H302: Harmful']);
  assert.equal(result.explosive, false);
  assert.deepEqual(result.matches, []);
});

test('requiresHumanApproval matches gated tools case-insensitively', () => {
  assert.equal(requiresHumanApproval('ReactionExecute', { gatedTools: ['reactionexecute'] }), true);
  assert.equal(requiresHumanApproval('WebSearch', { gatedTools: ['reactionexecute'] }), false);
});

test('requiresHumanApproval rejects empty tool name', () => {
  assert.throws(() => requiresHumanApproval(''), TypeError);
});

test('evaluateApproval rejects missing approval', () => {
  const result = evaluateApproval(undefined);
  assert.equal(result.approved, false);
});

test('evaluateApproval rejects expired approval', () => {
  const result = evaluateApproval({ approved: true, expiresAt: 100 }, { now: 200 });
  assert.equal(result.approved, false);
  assert.equal(result.reason, 'approval expired');
});

test('evaluateApproval accepts valid approval', () => {
  const result = evaluateApproval({ approved: true, expiresAt: 300 }, { now: 200 });
  assert.equal(result.approved, true);
});

test('policy service resolves default workspace-write', () => {
  const service = apply({ provide: () => {} }, { workspaceRoot: '/tmp/work' });
  const policy = service.resolve({});
  assert.equal(policy.mode, 'workspace-write');
  assert.equal(policy.workspaceRoot, '/tmp/work');
  assert.equal(service.defaultMode, 'workspace-write');
});

test('policy service read-only denies writes', () => {
  const service = apply({ provide: () => {} }, { mode: 'read-only', workspaceRoot: '/tmp/work' });
  assert.equal(service.canWrite(null, '/tmp/work/file.txt'), false);
});

test('policy service workspace-write allows inside root only', () => {
  const service = apply({ provide: () => {} }, { workspaceRoot: '/tmp/work' });
  assert.equal(service.canWrite(null, '/tmp/work/a.txt'), true);
  assert.equal(service.canWrite(null, '/tmp/other/a.txt'), false);
});

test('policy service registerWritableRoot grants and revokes', () => {
  const service = apply({ provide: () => {} }, { workspaceRoot: '/tmp/work' });
  const session = logSession('/tmp/work');
  const revoke = service.registerWritableRoot(session, '/tmp/extra');
  assert.equal(service.canWrite(session, '/tmp/extra/a.txt'), true);
  revoke();
  assert.equal(service.canWrite(session, '/tmp/extra/a.txt'), false);
});

test('policy service rejects filesystem root', () => {
  assert.throws(() => apply({ provide: () => {} }, { workspaceRoot: '/' }), TypeError);
});

test('resolve folds the last logged sandbox/mode event of the session', () => {
  const service = apply({ provide: () => {} }, { workspaceRoot: '/tmp/fallback' });
  const session = logSession('/tmp/work');
  assert.equal(service.overrideOf(session), undefined);
  assert.equal(service.resolve({ session }).mode, 'workspace-write');

  session.append('sandbox/mode', { mode: 'read-only' });
  assert.equal(service.overrideOf(session), 'read-only');
  assert.equal(service.resolve({ session }).mode, 'read-only');

  session.append('sandbox/mode', { mode: 'workspace-write' });
  assert.equal(service.resolve({ session }).mode, 'workspace-write');
});

test('resolve takes workspaceRoot and sessionId from the session, not config', () => {
  const service = apply({ provide: () => {} }, { workspaceRoot: '/tmp/fallback' });
  const session = logSession('/tmp/other-work');
  const policy = service.resolve({ session });
  assert.equal(policy.workspaceRoot, '/tmp/other-work');
  assert.equal(policy.sessionId, session.id);
  assert.equal(service.resolve({}).workspaceRoot, '/tmp/fallback');
});

test('an explicit request mode outranks the logged session event', () => {
  const service = apply({ provide: () => {} }, { workspaceRoot: '/tmp/work' });
  const session = logSession('/tmp/work', [{ type: 'sandbox/mode', data: { mode: 'read-only' }, seq: 0 }]);
  assert.equal(service.resolve({ session }).mode, 'read-only');
  assert.equal(service.resolve({ session, mode: 'workspace-write' }).mode, 'workspace-write');
  assert.throws(() => service.resolve({ session, mode: 'invalid-mode' }), TypeError);
});

test('a mode switch is per session and does not leak', () => {
  const service = apply({ provide: () => {} }, { workspaceRoot: '/tmp/work' });
  const switched = logSession('/tmp/work');
  const other = logSession('/tmp/work');
  switched.append('sandbox/mode', { mode: 'read-only' });
  assert.equal(service.resolve({ session: switched }).mode, 'read-only');
  assert.equal(service.resolve({ session: other }).mode, 'workspace-write');
});

test('registerWritableRoot rejects relative and NUL directories', () => {
  const service = apply({ provide: () => {} }, { workspaceRoot: '/tmp/work' });
  const session = logSession('/tmp/work');
  assert.throws(() => service.registerWritableRoot(session, 'relative/dir'), TypeError);
  assert.throws(() => service.registerWritableRoot(session, '/tmp/work\0evil'), TypeError);
  assert.throws(() => service.registerWritableRoot(session, ''), TypeError);
});

test('writable roots are session scoped and the disposer is effect owned', () => {
  let effects = 0;
  const fakeCtx = {
    provide: () => {},
    effect(callback) {
      effects += 1;
      return callback();
    },
  };
  const service = apply(fakeCtx, { workspaceRoot: '/tmp/work' });
  const session = logSession('/tmp/work');
  const other = logSession('/tmp/work');
  const revoke = service.registerWritableRoot(session, '/tmp/extra');
  assert.equal(effects, 1);
  assert.deepEqual(service.resolve({ session }).additionalWritableRoots, ['/tmp/extra']);
  assert.equal(service.resolve({ session: other }).additionalWritableRoots, undefined);
  revoke();
  assert.equal(service.resolve({ session }).additionalWritableRoots, undefined);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.sandboxPolicy
    || (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('sandboxPolicy') : undefined);
  assert.ok(service, 'sandboxPolicy service must be provided');
  assert.equal(typeof service.resolve, 'function');
  assert.equal(typeof service.overrideOf, 'function');
  assert.equal(typeof service.registerWritableRoot, 'function');
  assert.equal(service.defaultMode, 'workspace-write', 'the declared deployment default is workspace-write');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const other = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const policy = service.resolve({ session });
  assert.ok(['read-only', 'workspace-write', 'danger-full-access'].includes(policy.mode));
  assert.equal(policy.mode, 'workspace-write');
  assert.equal(policy.workspaceRoot, session.header.cwd, 'workspaceRoot must come from the session');
  assert.equal(policy.sessionId, session.id);
  assert.equal(service.overrideOf(session), undefined);

  session.append('sandbox/mode', { mode: 'read-only' });
  assert.equal(service.overrideOf(session), 'read-only', 'overrideOf must fold the logged event');
  assert.equal(service.resolve({ session }).mode, 'read-only');
  session.append('sandbox/mode', { mode: 'workspace-write' });
  assert.equal(service.resolve({ session }).mode, 'workspace-write');
  assert.equal(service.resolve({ session: other }).mode, 'workspace-write', 'another session must not inherit it');

  const revoke = service.registerWritableRoot(session, process.cwd());
  assert.equal(typeof revoke, 'function');
  const withRoot = service.resolve({ session });
  assert.ok(Array.isArray(withRoot.additionalWritableRoots));
  assert.ok(withRoot.additionalWritableRoots.includes(process.cwd()));
  const otherRoots = service.resolve({ session: other }).additionalWritableRoots;
  assert.ok(!Array.isArray(otherRoots) || !otherRoots.includes(process.cwd()));
  revoke();
  const afterRevoke = service.resolve({ session });
  assert.ok(!(afterRevoke.additionalWritableRoots || []).includes(process.cwd()));

  assert.throws(() => service.registerWritableRoot(session, 'relative/dir'), TypeError);
  assert.throws(() => service.registerWritableRoot(session, process.cwd() + '\0evil'), TypeError);
  assert.throws(() => service.registerWritableRoot(session, ''), TypeError);
  assert.throws(() => service.resolve({ mode: 'invalid-mode' }), TypeError);
}