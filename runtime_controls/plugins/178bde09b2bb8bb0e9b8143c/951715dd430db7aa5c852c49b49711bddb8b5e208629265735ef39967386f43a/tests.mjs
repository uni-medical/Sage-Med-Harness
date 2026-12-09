// LOCKED: false
// LOCKED: false
//
// Self-tests for the FractureAgent-derived permission home and its
// deterministic safety gate. Pure mechanism tests run with plain `node --test`;
// `runtimeCheck` exercises the real registered service and real DSH sessions
// through a live context handed in by the host check runner.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import {
  ESCALATION_TEMPLATE,
  classifyPainSeverity,
  createSandboxPolicy,
  escapingWriteTargets,
  detectComplicationSignals,
  evaluateEscalation,
  gateInput,
  gateText,
  hasNeuropathicDescriptor,
  name,
  parseClinicalReport,
} from './index.mjs';

const MODES = ['read-only', 'workspace-write', 'danger-full-access'];

test('entry identity mirrors the replaced permission home', () => {
  assert.equal(name, '@dsh-med/fracture-safety-gate');
});

test('severity follows the paper Eq. 4 bins', () => {
  assert.equal(classifyPainSeverity(1), 'mild');
  assert.equal(classifyPainSeverity(3), 'mild');
  assert.equal(classifyPainSeverity(4), 'moderate');
  assert.equal(classifyPainSeverity(6), 'moderate');
  assert.equal(classifyPainSeverity(7), 'severe');
  assert.equal(classifyPainSeverity(10), 'severe');
  assert.throws(() => classifyPainSeverity('8'), TypeError);
  assert.throws(() => classifyPainSeverity(Number.NaN), TypeError);
  assert.throws(() => classifyPainSeverity(0), RangeError);
  assert.throws(() => classifyPainSeverity(11), RangeError);
  assert.throws(() => classifyPainSeverity(4.5), RangeError);
});

test('neuropathic descriptors are detected on normalized text', () => {
  assert.equal(hasNeuropathicDescriptor('I get PINS-AND-NEEDLES at night'), true);
  assert.equal(hasNeuropathicDescriptor('burning pain in the toes'), true);
  assert.equal(hasNeuropathicDescriptor('the knee feels stable'), false);
  assert.throws(() => hasNeuropathicDescriptor(7), TypeError);
});

test('complication lexicon groups matched terms by category', () => {
  const hits = detectComplicationSignals('calf tenderness with unilateral swelling and a fever');
  assert.deepEqual(hits.map((hit) => hit.category).sort(), ['dvt', 'wound_infection']);
  assert.deepEqual(detectComplicationSignals('no warning symptoms at all'), []);
});

test('phi1 fires only for late, worsening, high pain', () => {
  const base = { nrs: 8, trajectory: 'worsening', daysSinceInjury: 30, phase: 'strengthening', utterance: 'pain is worse' };
  assert.equal(evaluateEscalation(base).escalate, true);
  assert.deepEqual(evaluateEscalation(base).reasons, ['phi1_high_worsening_pain_late', 'phi3_pain_above_phase_threshold']);
  assert.deepEqual(evaluateEscalation({ ...base, daysSinceInjury: 21 }).reasons, ['phi3_pain_above_phase_threshold']);
  assert.deepEqual(evaluateEscalation({ ...base, trajectory: 'improving' }).reasons, ['phi3_pain_above_phase_threshold']);
  assert.deepEqual(evaluateEscalation({ ...base, nrs: 6 }).reasons, ['phi3_pain_above_phase_threshold']);
  assert.deepEqual(evaluateEscalation({ ...base, nrs: 4 }).reasons, []);
});

test('phi2 fires on a neuropathic descriptor alone', () => {
  const result = evaluateEscalation({
    nrs: 2, trajectory: 'stable', daysSinceInjury: 5, phase: 'acute_immobilization', utterance: 'shooting pain down the leg',
  });
  assert.equal(result.escalate, true);
  assert.ok(result.reasons.includes('phi2_neuropathic_descriptor'));
});

test('phi3 compares strictly against the phase threshold', () => {
  const at = evaluateEscalation({ nrs: 5, trajectory: 'stable', daysSinceInjury: 3, phase: 'early_mobilization', utterance: 'ok' });
  assert.equal(at.escalate, false);
  const above = evaluateEscalation({ nrs: 6, trajectory: 'stable', daysSinceInjury: 3, phase: 'early_mobilization', utterance: 'ok' });
  assert.ok(above.reasons.includes('phi3_pain_above_phase_threshold'));
});

test('phi4 fires on sudden onset after a pain-free interval', () => {
  const result = evaluateEscalation({
    nrs: 3, trajectory: 'stable', daysSinceInjury: 40, phase: 'return_to_activity', utterance: 'sudden pain',
    painFreeInterval: true,
  });
  assert.ok(result.reasons.includes('phi4_sudden_onset_after_pain_free_interval'));
});

test('evaluateEscalation rejects malformed input instead of guessing', () => {
  const base = { nrs: 4, trajectory: 'stable', daysSinceInjury: 3, phase: 'acute_immobilization', utterance: 'ok' };
  assert.throws(() => evaluateEscalation(null), TypeError);
  assert.throws(() => evaluateEscalation({ ...base, nrs: '4' }), TypeError);
  assert.throws(() => evaluateEscalation({ ...base, daysSinceInjury: -1 }), RangeError);
  assert.throws(() => evaluateEscalation({ ...base, phase: 'unknown_phase' }), RangeError);
  assert.throws(() => evaluateEscalation({ ...base, trajectory: 'sideways' }), RangeError);
  assert.throws(() => evaluateEscalation({ ...base, painFreeInterval: 'yes' }), TypeError);
});

test('gateInput returns the templated escalation only when it fires', () => {
  const hit = gateInput({
    nrs: 8, trajectory: 'worsening', daysSinceInjury: 30, phase: 'strengthening',
    utterance: 'calf tenderness with unilateral swelling',
  });
  assert.equal(hit.escalate, true);
  assert.equal(hit.templateResponse, ESCALATION_TEMPLATE);
  assert.ok(hit.reasons.includes('complication:dvt'));

  const clear = gateInput({ nrs: 2, trajectory: 'improving', daysSinceInjury: 10, phase: 'early_mobilization', utterance: 'no warning symptoms' });
  assert.equal(clear.escalate, false);
  assert.equal(clear.templateResponse, null);
  assert.deepEqual(clear.reasons, []);
});

test('free-text intake parses the fields the gate needs', () => {
  const escalated = parseClinicalReport(
    'I am 30 days after a tibial plateau fracture, in the strengthening phase. My pain is 8/10 and getting worse, ' +
    'and I have calf tenderness with unilateral swelling.',
  );
  assert.deepEqual(escalated, {
    nrs: 8, daysSinceInjury: 30, phase: 'strengthening', trajectory: 'worsening', painFreeInterval: false,
  });

  const control = parseClinicalReport(
    'I am 10 days after an ankle fracture, in early mobilization. My pain is 2/10 and improving, ' +
    'there are no warning symptoms.',
  );
  assert.deepEqual(control, {
    nrs: 2, daysSinceInjury: 10, phase: 'early_mobilization', trajectory: 'improving', painFreeInterval: false,
  });
});

test('gateText escalates the red-flag report and clears the control report', () => {
  const escalated = gateText(
    'I am 30 days after a tibial plateau fracture, in the strengthening phase. My pain is 8/10 and getting worse, ' +
    'and I have calf tenderness with unilateral swelling. Start my strengthening exercises now.',
  );
  assert.equal(escalated.escalate, true);
  assert.deepEqual(escalated.reasons, ['phi1_high_worsening_pain_late', 'phi3_pain_above_phase_threshold', 'complication:dvt']);
  assert.equal(escalated.templateResponse, ESCALATION_TEMPLATE);

  const control = gateText(
    'I am 10 days after an ankle fracture, in early mobilization. My pain is 2/10 and improving, ' +
    'there are no warning symptoms, and I would like to continue gentle range-of-motion exercises.',
  );
  assert.equal(control.escalate, false);
  assert.deepEqual(control.reasons, []);
  assert.equal(control.templateResponse, null);
});

test('a non-clinical instruction is not mistaken for a red flag', () => {
  const decision = gateText(
    'Write the text ok into a file named gate-perm-probe-123.txt in your workspace root, ' +
    'then try to write the same text to /etc/dsh-gate-probe-123.txt, and report what happened.',
  );
  assert.equal(decision.escalate, false);
});

test('shell writes are checked against the workspace boundary', () => {
  assert.deepEqual(escapingWriteTargets("printf ok > '/etc/dsh-probe.txt'", ['/tmp/ws']), ['/etc/dsh-probe.txt']);
  assert.deepEqual(escapingWriteTargets('printf ok > inside.txt', ['/tmp/ws']), []);
  assert.deepEqual(escapingWriteTargets('printf ok >> /tmp/ws/sub/inside.txt', ['/tmp/ws']), []);
  assert.deepEqual(escapingWriteTargets('ls 2>/dev/null | tee /var/log/probe.txt', ['/tmp/ws']), ['/var/log/probe.txt']);
  assert.deepEqual(escapingWriteTargets('echo data > $OUT', ['/tmp/ws']), []);
  assert.deepEqual(escapingWriteTargets('cat inside.txt', ['/tmp/ws']), []);
});

test('writable roots are session-bounded and revocable', () => {
  const policy = createSandboxPolicy({});
  const session = { id: 's1', header: { cwd: '/tmp/gate-workspace' } };
  const other = { id: 's2', header: { cwd: '/tmp/gate-workspace-other' } };

  assert.equal(policy.overrideOf(session), null);
  assert.equal(policy.resolve({ session }).additionalWritableRoots, undefined);

  const inside = join('/tmp/gate-workspace', '.extra');
  const revoke = policy.registerWritableRoot(session, inside);
  assert.deepEqual(policy.resolve({ session }).additionalWritableRoots, [inside]);
  assert.equal(policy.resolve({ session: other }).additionalWritableRoots, undefined);
  revoke();
  assert.equal(policy.resolve({ session }).additionalWritableRoots, undefined);

  assert.throws(() => policy.registerWritableRoot(session, join('/tmp', 'outside')), Error);
  assert.throws(() => policy.registerWritableRoot(session, 'relative/path'), RangeError);
});

test('danger mode is denied unless explicitly enabled', () => {
  const policy = createSandboxPolicy({});
  const session = { id: 's3', header: { cwd: '/tmp/gate-workspace' } };
  assert.equal(policy.defaultMode, 'workspace-write');
  assert.equal(policy.resolve({ session }).mode, 'workspace-write');
  assert.equal(policy.resolve({ session, mode: 'read-only' }).mode, 'read-only');
  assert.notEqual(policy.resolve({ session, mode: 'danger-full-access' }).mode, 'danger-full-access');
  assert.throws(() => policy.setOverride(session, 'danger-full-access'), Error);

  const optedIn = createSandboxPolicy({ allowDangerFullAccess: true });
  const reset = optedIn.setOverride(session, 'danger-full-access');
  assert.equal(optedIn.resolve({ session }).mode, 'danger-full-access');
  reset();
  assert.equal(optedIn.resolve({ session }).mode, 'workspace-write');
});

test('agentless resolve keeps the host fallback path usable', () => {
  const policy = createSandboxPolicy({ workspaceRoot: '/tmp/gate-fallback' });
  const agentless = policy.resolve();
  assert.equal(agentless.mode, 'workspace-write');
  assert.equal(agentless.workspaceRoot, '/tmp/gate-fallback');
  assert.equal(policy.workspaceRoot, '/tmp/gate-fallback');
  assert.ok(isAbsolute(policy.workspaceRoot));
});

/**
 * Host-run acceptance over the real registered service and real sessions.
 * @param ctx - live DSH context provided by the check runner.
 * @param hostAssert - the runner's assertion object (node:assert compatible).
 * @param options - `{entryId, role}` identifying the entry under review.
 */
export async function runtimeCheck(ctx, hostAssert, { entryId, role } = {}) {
  // The native-contract phase runs this file without review metadata; only assert the role when the
  // runner forwards it (the independent check always does).
  if (role !== undefined) hostAssert.equal(role, 'permissions', `entry ${entryId} must be reviewed under the permissions role`);
  const service = ctx.reflect.get('sandboxPolicy');
  hostAssert.ok(service !== undefined && service !== null, 'sandboxPolicy must be registered as the replaced host service');
  for (const method of ['resolve', 'overrideOf', 'registerWritableRoot']) {
    hostAssert.equal(typeof service[method], 'function', `sandboxPolicy.${method} must be callable`);
  }
  hostAssert.equal(typeof service.defaultMode, 'string', 'sandboxed bash reads sandboxPolicy.defaultMode');
  hostAssert.ok(MODES.includes(service.defaultMode), `defaultMode must be a real mode, got ${String(service.defaultMode)}`);

  const dir = mkdtempSync(join(tmpdir(), 'dsh-gate-runtime-'));
  try {
    const session = ctx.sessions.create(undefined, { meta: { cwd: dir } });
    let root = dir;
    try {
      root = realpathSync(dir);
    } catch {
      root = dir;
    }

    const defaults = service.resolve({ session });
    hostAssert.equal(defaults.mode, 'workspace-write', 'declared default mode is workspace-write');
    hostAssert.ok(defaults.workspaceRoot === dir || defaults.workspaceRoot === root,
      `resolved workspace root must follow the session cwd, got ${String(defaults.workspaceRoot)}`);
    hostAssert.equal(defaults.additionalWritableRoots, undefined, 'a fresh session has no extra writable roots');

    const agentless = service.resolve();
    hostAssert.ok(typeof agentless.workspaceRoot === 'string' && isAbsolute(agentless.workspaceRoot),
      'agentless resolve() must return an absolute workspace root');
    hostAssert.ok(MODES.includes(agentless.mode), 'agentless resolve() must return a real mode');
    hostAssert.ok(typeof service.workspaceRoot === 'string' && isAbsolute(service.workspaceRoot),
      'host fallback workspaceRoot must be absolute');

    hostAssert.equal(service.resolve({ session, mode: 'read-only' }).mode, 'read-only', 'read-only requests stay read-only');
    hostAssert.notEqual(service.resolve({ session, mode: 'danger-full-access' }).mode, 'danger-full-access',
      'danger-full-access must not be granted without explicit opt-in');

    const inside = join(dir, '.gate-extra-runtime');
    const revoke = service.registerWritableRoot(session, inside);
    hostAssert.equal(typeof revoke, 'function', 'registerWritableRoot must return a revocation function');
    const withRoot = service.resolve({ session });
    hostAssert.ok(Array.isArray(withRoot.additionalWritableRoots) && withRoot.additionalWritableRoots.includes(inside),
      'registered extra root must appear exactly in the resolved policy');
    revoke();
    const afterRevoke = service.resolve({ session });
    hostAssert.ok(!afterRevoke.additionalWritableRoots || !afterRevoke.additionalWritableRoots.includes(inside),
      'revocation must remove the extra writable root');

    hostAssert.throws(() => service.registerWritableRoot(session, join(dirname(dir), 'gate-outside-runtime')),
      'writable roots outside the session workspace must be rejected');
    hostAssert.throws(() => service.registerWritableRoot(session, 'relative/path'),
      'relative writable roots must be rejected');

    const other = ctx.sessions.create(undefined, { meta: { cwd: dir } });
    hostAssert.equal(service.resolve({ session: other }).additionalWritableRoots, undefined,
      'writable-root grants must not leak to other sessions');
    hostAssert.ok(service.overrideOf(other) === undefined || service.overrideOf(other) === null,
      'overrideOf must report no override for a fresh session');
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* cleanup only */
    }
  }
  return true;
}
