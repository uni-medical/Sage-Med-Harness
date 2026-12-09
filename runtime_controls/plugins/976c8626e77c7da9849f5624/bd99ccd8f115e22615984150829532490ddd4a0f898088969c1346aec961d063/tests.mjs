// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import {
  name,
  inject,
  apply,
  normalizeRoot,
  checkWorkspaceAccess,
  checkInteraction,
  createDraftLedger,
  resolveOnPremRoot,
  __internal
} from './index.mjs';

const REVIEWER = { id: 'dr-kim', role: 'reviewer', roles: ['reviewer'] };
const VIEWER = { id: 'audit-tech-7', role: 'viewer', roles: ['viewer'] };

function fakeHost(extra = {}) {
  const provided = new Map();
  const guards = [];
  const handlers = [];
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    on(evt, fn) {
      handlers.push([evt, fn]);
    },
    tools: {
      guard(fn) {
        guards.push(fn);
        return () => {};
      }
    },
    sandboxPolicy: { workspaceRoot: '/srv/yknot-clinic' },
    ...extra
  };
  return { ctx, provided, guards, handlers };
}

test('exports plugin metadata', () => {
  assert.equal(name, 'yknot-permissions-governance');
  assert.deepEqual(inject, ['tools', 'loader']);
  assert.equal(typeof apply, 'function');
  assert.equal(__internal.SERVICE_KEY, 'yknotPermissionsGovernance');
  assert.equal(__internal.AUDIT_RECORD_TYPE, 'plugin:yknot-permissions-governance/audit');
});

test('normalizeRoot rejects invalid input and strips trailing slashes', () => {
  assert.throws(() => normalizeRoot(''), TypeError);
  assert.throws(() => normalizeRoot('relative/path'), TypeError);
  assert.throws(() => normalizeRoot('/'), TypeError);
  assert.throws(() => normalizeRoot(42), TypeError);
  assert.equal(normalizeRoot('/srv/yknot//'), '/srv/yknot');
});

test('checkWorkspaceAccess enforces the on-prem boundary with distinct reasons', () => {
  const policy = { onPremRoot: '/srv/yknot' };
  assert.equal(checkWorkspaceAccess(policy, { cwd: '/srv/yknot' }).allowed, true);
  assert.equal(checkWorkspaceAccess(policy, { cwd: '/srv/yknot/a/b' }).allowed, true);

  const outside = checkWorkspaceAccess(policy, { cwd: '/etc/passwd' });
  const traversal = checkWorkspaceAccess(policy, { cwd: '/srv/yknot/../etc' });
  const prefix = checkWorkspaceAccess(policy, { cwd: '/srv/yknot-evil/x' });
  const relative = checkWorkspaceAccess(policy, { cwd: 'relative/path' });
  const missing = checkWorkspaceAccess(policy, {});
  for (const verdict of [outside, traversal, prefix, relative, missing]) {
    assert.equal(verdict.allowed, false);
    assert.ok(typeof verdict.reason === 'string' && verdict.reason.length > 0);
  }
  const reasons = new Set([outside.reason, traversal.reason, prefix.reason, relative.reason, missing.reason]);
  assert.equal(reasons.size, 5, 'each denial cause must have its own reason');
});

test('checkWorkspaceAccess validates additional writable roots', () => {
  const policy = { onPremRoot: '/srv/yknot' };
  assert.equal(
    checkWorkspaceAccess(policy, {
      cwd: '/srv/yknot/work',
      additionalWritableRoots: ['/srv/yknot/extra']
    }).allowed,
    true
  );
  const outside = checkWorkspaceAccess(policy, {
    cwd: '/srv/yknot/work',
    additionalWritableRoots: ['/srv/yknot/extra', '/var/lib/yyknot']
  });
  assert.equal(outside.allowed, false);
  assert.equal(outside.reason, 'additional-root-outside-on-prem-root');
});

test('checkInteraction allows only predefined EHR actions and blocks freeform input', () => {
  assert.equal(checkInteraction({}, { action: 'draft.create' }).allowed, true);
  assert.equal(checkInteraction({}, { action: 'draft.review' }).allowed, true);
  const arbitrary = checkInteraction({}, { action: 'bash' });
  assert.equal(arbitrary.allowed, false);
  assert.equal(arbitrary.reason, 'action-not-predefined');
  assert.equal(checkInteraction({}, { action: 'bash' }).reason, arbitrary.reason, 'decisions are deterministic');
  assert.equal(checkInteraction({}, { action: 'draft.create', freeform: true }).reason, 'freeform-instruction-blocked');
  assert.equal(checkInteraction({}, {}).reason, 'missing-action');
});

test('draft ledger starts drafts and finalizes once by a reviewer', () => {
  const ledger = createDraftLedger();
  ledger.register('d1');
  assert.equal(ledger.get('d1').state, 'draft');

  const viewer = ledger.review('d1', VIEWER, 'accept');
  assert.equal(viewer.allowed, false);
  assert.equal(viewer.reason, 'reviewer-role-required');
  assert.equal(ledger.get('d1').state, 'draft');

  assert.equal(ledger.review('nope', REVIEWER, 'accept').reason, 'unknown-draft');
  assert.equal(ledger.review('d1', '', 'accept').reason, 'missing-reviewer');
  assert.equal(ledger.review('d1', REVIEWER, 'approve').reason, 'invalid-decision');
  assert.equal(ledger.get('d1').state, 'draft');

  const accepted = ledger.review('d1', REVIEWER, 'accept');
  assert.equal(accepted.allowed, true);
  assert.equal(accepted.state, 'final');
  assert.equal(ledger.get('d1').decision, 'accept');

  const replay = ledger.review('d1', { id: 'dr-lee', role: 'reviewer', roles: ['reviewer'] }, 'reject');
  assert.equal(replay.allowed, false);
  assert.equal(replay.reason, 'already-finalized');
  assert.equal(ledger.get('d1').decision, 'accept', 'the first decision stays authoritative');

  ledger.register('d2');
  assert.equal(ledger.review('d2', { id: 'dr-lee', roles: ['reviewer'] }, 'modify').allowed, true);
  assert.equal(ledger.review('d2', REVIEWER, 'accept').allowed, false);

  ledger.register('d3');
  assert.equal(ledger.review('d3', REVIEWER, 'reject').allowed, true);
  assert.equal(ledger.get('d3').state, 'final');
  assert.equal(ledger.review('d3', REVIEWER, 'accept').allowed, false);
});

test('resolveOnPremRoot honours explicit config and deployment workspace', () => {
  assert.equal(resolveOnPremRoot({}, { onPremRoot: '/srv/yknot/' }), '/srv/yknot');
  const root = resolveOnPremRoot({ sandboxPolicy: { workspaceRoot: '/srv/yknot-policy' } }, {});
  if (process.cwd().startsWith('/')) {
    assert.equal(posix.isAbsolute(root), true);
    assert.notEqual(root, '/');
  }
});

test('apply registers the service, installs the dispatch guard and audits denials', async () => {
  const host = fakeHost();
  const effect = await apply(host.ctx, { onPremRoot: '/srv/yknot' });
  assert.equal(effect, undefined, 'apply must not return an effect cordis would reject');
  const service = host.provided.get(__internal.SERVICE_KEY);
  assert.ok(service, 'apply must publish the service through ctx.provide');
  assert.equal(service.onPremRoot(), '/srv/yknot', 'the effective root is exposed as a stable accessor');
  assert.equal(host.guards.length, 1);
  assert.equal(host.handlers.filter(([evt]) => evt === 'session/event').length, 1);

  const agent = { session: { id: 's1', header: { cwd: '/srv/yknot/work' }, append() {} } };
  const denial = host.guards[0]({ name: 'bash', agent });
  assert.equal(typeof denial, 'string');
  assert.match(denial, /governance/);
  assert.match(denial, /bash/);
  assert.match(denial, /denied/);
  assert.equal(host.guards[0]({ name: 'draft.create', agent }), undefined, 'predefined EHR actions pass the guard');

  const trail = service.auditTrail();
  assert.ok(trail.some((entry) => entry.allowed === false && entry.action === 'bash'));
  assert.ok(trail.some((entry) => entry.allowed === true), 'granted decisions are retained');
});

test('apply persists denials through the native plugin-record contract', async () => {
  const appended = [];
  const session = { id: 's2', header: { cwd: '/srv/yknot/work' }, append() {} };
  const host = fakeHost({
    loader: {
      async import() {
        return {
          appendPluginRecord(target, type, data) {
            appended.push({ session: target, type, data });
            return appended.length;
          }
        };
      }
    }
  });
  await apply(host.ctx, { onPremRoot: '/srv/yknot' });
  host.guards[0]({ name: 'bash', agent: { session } });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].session, session);
  assert.equal(appended[0].type, 'plugin:yknot-permissions-governance/audit');
  assert.equal(appended[0].data.action, 'bash');
  assert.equal(appended[0].data.allowed, false);
});

test('auditTrail hands out copies of the ledger', async () => {
  const host = fakeHost();
  await apply(host.ctx, { onPremRoot: '/srv/yknot' });
  const service = host.provided.get(__internal.SERVICE_KEY);
  service.checkWorkspaceAccess({ cwd: '/srv/yknot/a' });
  const trail = service.auditTrail();
  const before = trail[0].allowed;
  trail[0].allowed = !before;
  trail[0].reason = 'tampered';
  const reread = service.auditTrail();
  assert.equal(reread[0].allowed, before);
  assert.notEqual(reread[0].reason, 'tampered');
});

/**
 * runtimeCheck runs on the real host where this plugin is already mounted. It
 * must never call apply() again: it resolves the registered service and checks
 * the declared decisions against the host's real deployment workspace.
 */
export async function runtimeCheck(ctx, assertion) {
  assertion.ok(ctx && typeof ctx.reflect?.get === 'function', 'real host ctx must expose ctx.reflect.get');

  const nativeSandbox = ctx.reflect.get('sandboxPolicy');
  assertion.ok(nativeSandbox, 'native sandboxPolicy must stay mounted');
  assertion.equal(typeof nativeSandbox.resolve, 'function');

  const service = ctx.reflect.get(__internal.SERVICE_KEY);
  assertion.ok(service, 'governance service must be reachable through ctx.reflect.get');
  assertion.notEqual(service, nativeSandbox, 'governance is an extension, not the native sandbox policy');

  const rootValue = typeof service.onPremRoot === 'function' ? service.onPremRoot() : service.onPremRoot;
  assertion.equal(typeof rootValue, 'string');
  const root = rootValue;
  assertion.equal(root.startsWith('/'), true);
  assertion.notEqual(root, '/');
  assertion.equal(root.endsWith('/'), false);

  assertion.equal(service.checkWorkspaceAccess({ cwd: root }).allowed, true);
  assertion.equal(service.checkWorkspaceAccess({ cwd: root + '/clinic/notes' }).allowed, true);

  const outside = service.checkWorkspaceAccess({ cwd: '/etc/passwd' });
  assertion.equal(outside.allowed, false);
  assertion.ok(typeof outside.reason === 'string' && outside.reason.length > 0);
  assertion.equal(service.checkWorkspaceAccess({ cwd: root + '/../etc' }).reason, 'path-traversal-denied');
  assertion.equal(service.checkWorkspaceAccess({ cwd: root + '-evil/x' }).reason, 'path-prefix-disguise-denied');
  assertion.equal(service.checkWorkspaceAccess({ cwd: 'relative/path' }).reason, 'relative-path-denied');
  assertion.equal(service.checkWorkspaceAccess({}).reason, 'missing-cwd');

  assertion.equal(service.checkInteraction({ action: 'draft.create' }).allowed, true);
  assertion.equal(service.checkInteraction({ action: 'draft.review' }).allowed, true);
  assertion.equal(service.checkInteraction({ action: 'bash' }).allowed, false);
  assertion.equal(
    service.checkInteraction({ action: 'draft.create', freeform: true }).allowed,
    false
  );

  if (typeof ctx.sessions?.create === 'function') {
    let session;
    try {
      session = ctx.sessions.create(undefined, { meta: { cwd: root } });
    } catch {
      session = undefined;
    }
    if (session) {
      assertion.equal(service.checkWorkspaceAccess({ cwd: session.header.cwd }).allowed, true);
    }
  }

  const draftId = 'self-runtime-draft-' + Date.now().toString(36);
  assertion.equal(service.registerDraft(draftId).state, 'draft');
  assertion.equal(service.getDraft(draftId).state, 'draft');

  const viewer = service.reviewDraft(draftId, { id: 'viewer-1', role: 'viewer', roles: ['viewer'] }, 'accept');
  assertion.equal(viewer.allowed, false);
  assertion.equal(service.getDraft(draftId).state, 'draft');

  assertion.equal(service.reviewDraft(draftId, '', 'accept').allowed, false);
  assertion.equal(service.reviewDraft(draftId, REVIEWER, 'approve').allowed, false);

  const accepted = service.reviewDraft(draftId, REVIEWER, 'accept');
  assertion.equal(accepted.allowed, true);
  assertion.equal(accepted.state, 'final');
  assertion.equal(service.getDraft(draftId).decision, 'accept');
  assertion.equal(service.reviewDraft(draftId, REVIEWER, 'reject').allowed, false);
  assertion.equal(service.getDraft(draftId).decision, 'accept');

  const trail = service.auditTrail();
  assertion.ok(Array.isArray(trail));
  assertion.ok(trail.length >= 10);
  for (const entry of trail) {
    assertion.equal(typeof entry.allowed, 'boolean');
    assertion.ok(typeof entry.kind === 'string' && entry.kind.length > 0);
  }
  assertion.ok(trail.some((entry) => entry.allowed === false));
  assertion.ok(trail.some((entry) => entry.allowed === true));

  const firstAllowed = trail[0].allowed;
  trail[0].allowed = !firstAllowed;
  trail[0].reason = 'tampered';
  const reread = service.auditTrail();
  assertion.equal(reread[0].allowed, firstAllowed);
  assertion.notEqual(reread[0].reason, 'tampered');
}