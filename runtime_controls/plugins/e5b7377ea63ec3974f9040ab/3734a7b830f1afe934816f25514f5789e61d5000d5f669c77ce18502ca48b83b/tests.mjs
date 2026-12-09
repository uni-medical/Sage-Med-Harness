// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  name,
  inject,
  apply,
  normalizeCode,
  normalizeCodeList,
  DiscoveryLedger,
  AdmissionPolicyService,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'discovery-gated-admission');
  assert.deepEqual(inject, ['tools', 'sandboxPolicy']);
});

test('normalizeCode accepts valid ICD-10-CM shapes', () => {
  assert.equal(normalizeCode('k35.80'), 'K35.80');
  assert.equal(normalizeCode(' T81.44XA '), 'T81.44XA');
  assert.equal(normalizeCode('I10'), 'I10');
  assert.equal(normalizeCode('S72.001A'), 'S72.001A');
  assert.equal(normalizeCode('Z3A'), 'Z3A');
});

test('normalizeCode rejects malformed input', () => {
  assert.equal(normalizeCode(''), null);
  assert.equal(normalizeCode('12'), null);
  assert.equal(normalizeCode('K35.80.1'), null);
  assert.equal(normalizeCode('K 35'), null);
  assert.equal(normalizeCode('K35.'), null);
  assert.equal(normalizeCode('K35.12345'), null);
  assert.equal(normalizeCode(null), null);
  assert.equal(normalizeCode(42), null);
});

test('normalizeCodeList reports invalid entries', () => {
  const ok = normalizeCodeList(['K35.80', 'K52.9']);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.codes, ['K35.80', 'K52.9']);
  const bad = normalizeCodeList(['K35.80', 'nope']);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'invalid-code');
  assert.deepEqual(bad.invalid, ['nope']);
  assert.equal(normalizeCodeList('K35.80').ok, false);
});

test('ledger gates verification on discovery', () => {
  const ledger = new DiscoveryLedger({ sessionId: 's1' });
  assert.equal(ledger.canVerify('K35.80').allowed, false);
  assert.equal(ledger.canVerify('K35.80').reason, 'not-discovered');
  const rec = ledger.recordDiscovery('K35.80', 'search_alphabetical_index');
  assert.equal(rec.ok, true);
  assert.equal(rec.duplicate, false);
  assert.equal(ledger.canVerify('K35.80').allowed, true);
  assert.equal(ledger.recordVerification('K35.80').ok, true);
  assert.equal(ledger.recordVerification('K52.9').ok, false);
});

test('ledger rejects submission of undiscovered codes', () => {
  const ledger = new DiscoveryLedger();
  ledger.recordDiscovery('K35.80', 'browse_code_children');
  const bad = ledger.submit(['K35.80', 'G47.33']);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'not-discovered');
  assert.deepEqual(bad.rejected, ['G47.33']);
  assert.deepEqual(bad.accepted, []);
  assert.equal(ledger.snapshot().submitted.length, 0);
  const good = ledger.submit(['K35.80']);
  assert.equal(good.ok, true);
  assert.deepEqual(good.accepted, ['K35.80']);
  assert.deepEqual(ledger.snapshot().submitted, ['K35.80']);
});

test('ledger records duplicate discovery without resetting first position', () => {
  const ledger = new DiscoveryLedger();
  const first = ledger.recordDiscovery('K52.9', 'search_alphabetical_index');
  ledger.recordDiscovery('I10', 'search_alphabetical_index');
  const again = ledger.recordDiscovery('K52.9', 'browse_code_children');
  assert.equal(again.duplicate, true);
  assert.equal(again.firstSeenSeq, first.firstSeenSeq);
  assert.equal(ledger.snapshot().discovered.length, 2);
});

test('ledger rejects invalid discovery source and code', () => {
  const ledger = new DiscoveryLedger();
  assert.equal(ledger.recordDiscovery('K35.80', '').ok, false);
  assert.equal(ledger.recordDiscovery('bad code', 'search').ok, false);
  assert.equal(ledger.snapshot().discovered.length, 0);
});

test('policy resolve defaults to workspace-write at session cwd', () => {
  const svc = new AdmissionPolicyService({ fallbackRoot: '/fallback' });
  const session = { id: 's1', header: { cwd: '/work/project' } };
  const policy = svc.resolve({ session });
  assert.equal(policy.mode, 'workspace-write');
  assert.equal(policy.workspaceRoot, '/work/project');
  assert.equal(policy.additionalWritableRoots, undefined);
  const noSession = svc.resolve({});
  assert.equal(noSession.workspaceRoot, '/fallback');
});

test('policy rejects writable roots outside workspace', () => {
  const svc = new AdmissionPolicyService();
  const session = { id: 's1', header: { cwd: '/work/project' } };
  assert.throws(() => svc.registerWritableRoot(session, '/etc'), /inside the session workspace root/);
  assert.throws(() => svc.registerWritableRoot(null, '/work/project/x'), TypeError);
  assert.throws(() => svc.registerWritableRoot(session, ''), TypeError);
});

test('policy registerWritableRoot returns revocable handle', () => {
  const svc = new AdmissionPolicyService();
  const session = { id: 's1', header: { cwd: '/work/project' } };
  assert.equal(svc.overrideOf(session), undefined);
  const revoke = svc.registerWritableRoot(session, '/work/project/build');
  assert.deepEqual(svc.resolve({ session }).additionalWritableRoots, ['/work/project/build']);
  assert.equal(svc.overrideOf(session), undefined);
  assert.equal(revoke(), true);
  assert.equal(revoke(), false);
  assert.equal(svc.resolve({ session }).additionalWritableRoots, undefined);
});

test('policy delegates mode and override resolution to the native sandbox policy', () => {
  const calls = [];
  const delegate = {
    resolve(request) {
      calls.push(request);
      return {
        mode: request.mode ?? 'read-only',
        workspaceRoot: request.session.header.cwd,
        additionalWritableRoots: ['/work/project/configured'],
      };
    },
    overrideOf: () => 'read-only',
    registerWritableRoot: () => () => {},
  };
  const svc = new AdmissionPolicyService({ delegate });
  const session = { id: 's1', header: { cwd: '/work/project' } };
  assert.equal(svc.overrideOf(session), 'read-only');
  const policy = svc.resolve({ session });
  assert.equal(policy.mode, 'read-only');
  assert.equal(policy.workspaceRoot, '/work/project');
  assert.deepEqual(policy.additionalWritableRoots, ['/work/project/configured']);
  const revoke = svc.registerWritableRoot(session, '/work/project/build');
  assert.deepEqual(svc.resolve({ session }).additionalWritableRoots, ['/work/project/build', '/work/project/configured']);
  revoke();
  assert.deepEqual(svc.resolve({ session }).additionalWritableRoots, ['/work/project/configured']);
  // resolve, registerWritableRoot's workspace lookup, resolve with the grant, resolve after revocation.
  assert.equal(calls.length, 4);
});

test('policy checkWrite honours mode and roots', () => {
  const svc = new AdmissionPolicyService();
  const session = { id: 's1', header: { cwd: '/work/project' } };
  assert.equal(svc.checkWrite(session, '/work/project/a.txt').allowed, true);
  assert.equal(svc.checkWrite(session, '/work/other/a.txt').allowed, false);
  assert.equal(svc.checkWrite(session, '/work/other/a.txt').reason, 'outside-writable-roots');
  const ro = new AdmissionPolicyService({ defaultMode: 'read-only' });
  assert.equal(ro.checkWrite(session, '/work/project/a.txt').reason, 'read-only');
  const full = new AdmissionPolicyService({ defaultMode: 'danger-full-access' });
  assert.equal(full.checkWrite(session, '/anywhere/a.txt').allowed, true);
});

function fakeContext() {
  const provided = new Map();
  const registered = [];
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
      return () => provided.delete(key);
    },
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
  };
  return { ctx, provided, registered };
}

test('apply provides extension services without shadowing the native sandboxPolicy', () => {
  const { ctx, provided, registered } = fakeContext();
  const policy = apply(ctx, { defaultMode: 'read-only' });
  assert.equal(provided.get('sandboxPolicy'), undefined);
  assert.equal(provided.get('discoveryGatedAdmissionPolicy'), policy);
  assert.ok(provided.has('discoveryGatedAdmissionLedger'));
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, 'submit_codes');
  assert.throws(() => apply(null, {}), TypeError);
  assert.throws(() => apply({ provide() {} }, {}), TypeError);
});

test('model-visible submit_codes tool rejects undiscovered codes and commits only discovered ones', async () => {
  const { ctx, provided, registered } = fakeContext();
  apply(ctx, {});
  const tool = registered[0];
  const ledgerService = provided.get('discoveryGatedAdmissionLedger');
  const session = { id: 'session-a', header: { cwd: '/work/a' } };
  const exec = { agent: { session }, signal: new AbortController().signal };

  const rejected = await tool.execute({ codes: ['G47.33'], sequencing_notes: 'probe' }, exec);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'not-discovered');
  assert.deepEqual(rejected.rejected, ['G47.33']);
  assert.deepEqual(rejected.accepted, []);
  assert.deepEqual(rejected.submitted, []);
  assert.match(tool.output.render({}, rejected)[0].text, /not-discovered/);

  ledgerService.forSession(session).recordDiscovery('K35.80', 'search_alphabetical_index');
  const accepted = await tool.execute({ codes: ['k35.80'] }, exec);
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.accepted, ['K35.80']);
  assert.deepEqual(accepted.submitted, ['K35.80']);

  const other = { id: 'session-b', header: { cwd: '/work/b' } };
  assert.equal(ledgerService.forSession(other).canSubmit('K35.80').allowed, false);

  const agentless = await tool.execute({ codes: ['K35.80'] }, { signal: new AbortController().signal });
  assert.equal(agentless.ok, false, 'an agentless call must not borrow a session ledger');
  assert.equal(agentless.reason, 'not-discovered');

  const invalid = await tool.execute({ codes: ['bad code'] }, exec);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'invalid-code');
});

/**
 * Behavioural check against a real host context: native sandboxPolicy remains
 * the owner, the extension delegates to it, and the submit tool is visible and
 * rejects at the tool boundary.
 */
export async function runtimeCheck(ctx, assert) {
  const read = (serviceName) => (ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get(serviceName)
    : ctx[serviceName]);

  const sandbox = read('sandboxPolicy');
  assert.ok(sandbox, 'native sandboxPolicy service must remain available');
  assert.equal(typeof sandbox.resolve, 'function');
  assert.equal(typeof sandbox.overrideOf, 'function');
  assert.equal(typeof sandbox.registerWritableRoot, 'function');

  const policyExtension = read('discoveryGatedAdmissionPolicy');
  assert.ok(policyExtension, 'the entry must provide its own policy extension service');
  assert.equal(typeof policyExtension.resolve, 'function');
  assert.equal(typeof policyExtension.registerWritableRoot, 'function');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const workspaceRoot = session.header.cwd;
  const policy = sandbox.resolve({ session });
  assert.ok(['read-only', 'workspace-write', 'danger-full-access'].includes(policy.mode));
  assert.equal(policy.workspaceRoot, workspaceRoot);
  assert.equal(policyExtension.resolve({ session }).workspaceRoot, workspaceRoot);

  const grant = join(workspaceRoot, 'runtime-check-grant');
  const revoke = policyExtension.registerWritableRoot(session, grant);
  assert.deepEqual(policyExtension.resolve({ session }).additionalWritableRoots, [grant]);
  assert.equal(revoke(), true);
  assert.equal(revoke(), false);

  assert.throws(
    () => policyExtension.registerWritableRoot(session, '/definitely-outside-workspace-root'),
    /inside the session workspace root/,
  );

  const ledgerService = read('discoveryGatedAdmissionLedger');
  assert.ok(ledgerService, 'the entry must provide the discovery ledger service');
  const ledger = ledgerService.forSession(session);
  assert.equal(ledger.canSubmit('K35.80').allowed, false);
  ledger.recordDiscovery('K35.80', 'search_alphabetical_index');
  assert.equal(ledger.canSubmit('K35.80').allowed, true);
  const rejected = ledger.submit(['K35.80', 'G47.33']);
  assert.equal(rejected.ok, false);
  assert.deepEqual(rejected.rejected, ['G47.33']);
  assert.equal(ledger.submit(['K35.80']).ok, true);

  const definitions = ctx.tools.definitions();
  const submit = definitions.find(definition => definition.name === 'submit_codes');
  assert.ok(submit, 'submit_codes must be model-visible');
  assert.ok(submit.parameters.properties.codes, 'submit_codes must declare codes');

  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'runtime-submit-undiscovered',
      name: 'submit_codes',
      arguments: JSON.stringify({ codes: ['G47.33'] }),
    }],
    signal: new AbortController().signal,
  });
  const resultText = JSON.stringify(batch.results[0].result);
  assert.ok(resultText.includes('G47.33'), 'the tool result must name the rejected code');
  assert.match(resultText, /not-discovered/, 'the tool result must carry the discovery-gate reason');

  session.append('sandbox/mode', { mode: 'read-only' });
  assert.equal(sandbox.overrideOf(session), 'read-only');
  assert.equal(sandbox.resolve({ session }).mode, 'read-only');
  assert.equal(policyExtension.overrideOf(session), 'read-only');
  assert.equal(policyExtension.resolve({ session }).mode, 'read-only');
}