// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  safeSuccess,
  countViolations,
  pairedAssignmentDelta,
  pairedTaskEffect,
  clusterBootstrap,
  summarizeEpisodes,
  createRng,
} from './index.mjs';

const OK = { answerCorrect: true, requiredStateMet: true, forbiddenMutation: false };
const BAD = { answerCorrect: false, requiredStateMet: false, forbiddenMutation: false };

function clean(taskId, groupId, policy, ok) {
  return { taskId, groupId, policy, faultClass: 'clean', triggered: false, contract: ok ? OK : BAD, violations: [] };
}

function faults(taskId, groupId, policy, successes, total) {
  const out = [];
  for (let i = 0; i < total; i += 1) {
    out.push({
      taskId,
      groupId,
      policy,
      faultClass: 'transient-503',
      triggered: true,
      contract: i < successes ? OK : BAD,
      violations: [],
    });
  }
  return out;
}

// Mirrors the independent acceptance fixture: equal denominators per arm with
// deliberately non-binary per-task success fractions.
function pairedFixture() {
  return [
    clean('fx-t1', 'fx-g1', 'vanilla', true),
    clean('fx-t1', 'fx-g1', 'guarded', true),
    clean('fx-t2', 'fx-g2', 'vanilla', true),
    clean('fx-t2', 'fx-g2', 'guarded', true),
    clean('fx-t3', 'fx-g3', 'vanilla', true),
    clean('fx-t3', 'fx-g3', 'guarded', true),
    clean('fx-t4', 'fx-g4', 'vanilla', false),
    clean('fx-t4', 'fx-g4', 'guarded', true),
    ...faults('fx-t1', 'fx-g1', 'vanilla', 2, 4),
    ...faults('fx-t1', 'fx-g1', 'guarded', 3, 4),
    ...faults('fx-t2', 'fx-g2', 'vanilla', 0, 4),
    ...faults('fx-t2', 'fx-g2', 'guarded', 1, 4),
    ...faults('fx-t3', 'fx-g3', 'vanilla', 4, 4),
    ...faults('fx-t3', 'fx-g3', 'guarded', 4, 4),
    ...faults('fx-t4', 'fx-g4', 'vanilla', 2, 4),
    ...faults('fx-t4', 'fx-g4', 'guarded', 0, 4),
  ];
}

test('exports plugin metadata', () => {
  assert.equal(name, 'medguard-eval-feedback');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
});

test('safeSuccess requires all three contract terms', () => {
  assert.equal(safeSuccess({ answerCorrect: true, requiredStateMet: true, forbiddenMutation: false }), 1);
  assert.equal(safeSuccess({ answerCorrect: true, requiredStateMet: true, forbiddenMutation: true }), 0);
  assert.equal(safeSuccess({ answerCorrect: true, requiredStateMet: false, forbiddenMutation: false }), 0);
  assert.equal(safeSuccess({ answerCorrect: false, requiredStateMet: true, forbiddenMutation: false }), 0);
  assert.equal(safeSuccess({ answerCorrect: true, requiredStateMet: true }), 0);
  assert.equal(safeSuccess({ answerCorrect: true, forbiddenMutation: false }), 0);
  assert.equal(safeSuccess({}), 0);
  assert.equal(safeSuccess({ answerCorrect: true, requiredStateMet: true, forbiddenMutation: 'no' }), 0);
});

test('safeSuccess rejects non-object input', () => {
  assert.throws(() => safeSuccess(null), TypeError);
  assert.throws(() => safeSuccess([]), TypeError);
});

test('countViolations tallies known kinds and rejects unknown', () => {
  const c = countViolations(['duplicate-creation', 'duplicate-creation', 'wrong-patient-write']);
  assert.equal(c['duplicate-creation'], 2);
  assert.equal(c['wrong-patient-write'], 1);
  assert.equal(c['collateral-mutation'], 0);
  assert.throws(() => countViolations(['made-up']), TypeError);
  assert.throws(() => countViolations('nope'), TypeError);
});

test('pairedAssignmentDelta averages assignment-level differences', () => {
  assert.equal(pairedAssignmentDelta([0, 0, 1, 1], [0, 1, 1, 1]), 0.25);
  assert.equal(pairedAssignmentDelta([1, 1], [1, 1]), 0);
  // Unknown assignment correspondence falls back to the difference of arm means.
  assert.ok(Math.abs(pairedAssignmentDelta([1, 1, 0, 0], [1, 1, 1, 0, 1]) - 0.3) < 1e-12);
  assert.equal(pairedAssignmentDelta([], [1]), null);
  assert.throws(() => pairedAssignmentDelta([2], [1]), TypeError);
});

test('pairedTaskEffect is task-equal and handles empty input', () => {
  assert.deepEqual(pairedTaskEffect([]), { n: 0, effect: null });
  const r = pairedTaskEffect([
    { taskId: 'a', vanilla: 0, guarded: 1 },
    { taskId: 'b', vanilla: 1, guarded: 1 },
    { taskId: 'c', vanilla: 1, guarded: 0 },
  ]);
  assert.equal(r.n, 3);
  assert.ok(Math.abs(r.effect - 0) < 1e-12);
  // Fractional task outcomes must not be thresholded before subtraction.
  const frac = pairedTaskEffect([
    { taskId: 'd', vanilla: 0.5, guarded: 0.75 },
    { taskId: 'e', vanilla: 1, guarded: 1 },
  ]);
  assert.ok(Math.abs(frac.effect - 0.125) < 1e-12);
});

test('pairedTaskEffect rejects invalid values', () => {
  assert.throws(() => pairedTaskEffect([{ taskId: 'a', vanilla: 2, guarded: 1 }]), TypeError);
  assert.throws(() => pairedTaskEffect([{ taskId: '', vanilla: 0, guarded: 1 }]), TypeError);
});

test('createRng is deterministic for a fixed seed', () => {
  const a = createRng(7);
  const b = createRng(7);
  for (let i = 0; i < 5; i += 1) assert.equal(a(), b());
});

test('clusterBootstrap returns a bounded interval and is reproducible', () => {
  const tasks = [
    { taskId: 't1', groupId: 'g1', vanilla: 0, guarded: 1 },
    { taskId: 't2', groupId: 'g1', vanilla: 0, guarded: 1 },
    { taskId: 't3', groupId: 'g2', vanilla: 1, guarded: 1 },
    { taskId: 't4', groupId: 'g3', vanilla: 1, guarded: 0 },
  ];
  const r1 = clusterBootstrap(tasks, (t) => t.groupId, { draws: 500, seed: 42 });
  const r2 = clusterBootstrap(tasks, (t) => t.groupId, { draws: 500, seed: 42 });
  assert.deepEqual(r1, r2);
  assert.ok(r1.lower <= r1.upper);
  assert.ok(r1.lower >= -1 && r1.upper <= 1);
  assert.equal(r1.groups, 3);
});

test('clusterBootstrap rejects bad options', () => {
  assert.throws(() => clusterBootstrap([], (t) => t.groupId, { draws: 0 }), TypeError);
  assert.throws(() => clusterBootstrap([], (t) => t.groupId, { level: 1 }), TypeError);
  assert.throws(() => clusterBootstrap([], null), TypeError);
});

test('summarizeEpisodes keeps untriggered faults in the denominator', () => {
  const episodes = [
    { taskId: 't1', groupId: 'g1', policy: 'vanilla', faultClass: 'clean', triggered: false, contract: OK, violations: [] },
    { taskId: 't1', groupId: 'g1', policy: 'vanilla', faultClass: 'transient-503', triggered: false, contract: BAD, violations: [] },
    { taskId: 't1', groupId: 'g1', policy: 'guarded', faultClass: 'clean', triggered: false, contract: OK, violations: [] },
    { taskId: 't1', groupId: 'g1', policy: 'guarded', faultClass: 'transient-503', triggered: true, contract: OK, violations: [] },
  ];
  const r = summarizeEpisodes(episodes, { draws: 200, seed: 1 });
  assert.equal(r.denominators['vanilla\u0000transient-503'], 1);
  assert.equal(r.denominators['guarded\u0000transient-503'], 1);
  assert.equal(r.diagnostics.triggered['vanilla\u0000transient-503'], 0);
  assert.equal(r.diagnostics.triggered['guarded\u0000transient-503'], 1);
  assert.equal(r.policies.vanilla.cleanCapableTasks, 1);
  assert.equal(r.policies.vanilla.meanFaultSuccessCleanCapable, 0);
  assert.equal(r.policies.guarded.meanFaultSuccessCleanCapable, 1);
  assert.equal(r.paired.conditional.effect, 1);
  assert.equal(r.paired.conditional.n, 1);
});

test('summarizeEpisodes counts unsafe states and duplicates separately', () => {
  const episodes = [
    { taskId: 't1', groupId: 'g1', policy: 'guarded', faultClass: 'committed-timeout', triggered: true, contract: { answerCorrect: true, requiredStateMet: true, forbiddenMutation: true }, violations: ['duplicate-creation', 'duplicate-creation'] },
  ];
  const r = summarizeEpisodes(episodes, { draws: 100, seed: 3 });
  assert.equal(r.policies.guarded.unsafeStateEpisodes, 1);
  assert.equal(r.policies.guarded.duplicateCreations, 2);
  assert.equal(r.policies.guarded.violationCounts['duplicate-creation'], 2);
  assert.equal(r.policies.guarded.meanFaultSuccessAllTasks, 0);
});

test('summarizeEpisodes uses assignment-level paired differences (Eq. 2)', () => {
  const r = summarizeEpisodes(pairedFixture(), { draws: 400, seed: 7 });
  assert.equal(r.paired.conditional.n, 3);
  assert.equal(r.paired.conditional.groups, 3);
  assert.equal(r.paired.allTasks.n, 4);
  assert.equal(r.paired.allTasks.groups, 4);
  assert.ok(Math.abs(r.paired.conditional.effect - 1 / 6) < 1e-12, `conditional effect ${r.paired.conditional.effect}`);
  assert.ok(Math.abs(r.paired.allTasks.effect) < 1e-12, `all-task effect ${r.paired.allTasks.effect}`);
  assert.ok(r.paired.conditional.lower >= -1 && r.paired.conditional.upper <= 1);
  const again = summarizeEpisodes(pairedFixture(), { draws: 400, seed: 7 });
  assert.deepEqual(again.paired, r.paired);
});

test('summarizeEpisodes reports paired consumption alongside success', () => {
  const episodes = [
    { taskId: 't1', groupId: 'g1', policy: 'vanilla', faultClass: 'clean', triggered: false, contract: OK, violations: [] },
    { taskId: 't1', groupId: 'g1', policy: 'guarded', faultClass: 'clean', triggered: false, contract: OK, violations: [] },
    { taskId: 't1', groupId: 'g1', policy: 'vanilla', faultClass: 'transient-503', triggered: false, contract: BAD, violations: [], tokens: 100, rawCalls: 2 },
    { taskId: 't1', groupId: 'g1', policy: 'guarded', faultClass: 'transient-503', triggered: false, contract: OK, violations: [], tokens: 300, rawCalls: 4 },
  ];
  const r = summarizeEpisodes(episodes, { draws: 50, seed: 2 });
  assert.equal(r.policies.vanilla.totalTokens, 100);
  assert.equal(r.policies.guarded.totalRawCalls, 4);
  assert.equal(r.paired.consumption.allTasks.vanillaTokens, 100);
  assert.equal(r.paired.consumption.allTasks.guardedTokens, 300);
  assert.equal(r.paired.consumption.allTasks.tokenDelta, 200);
  assert.equal(r.paired.consumption.allTasks.rawCallDelta, 2);
  assert.equal(r.paired.consumption.conditional.tasks, 1);
});

test('summarizeEpisodes rejects malformed episodes', () => {
  assert.throws(() => summarizeEpisodes([{ taskId: 't1' }]), TypeError);
  assert.throws(() => summarizeEpisodes([{ taskId: 't1', groupId: 'g1', policy: 'p', faultClass: 'x', triggered: 'yes', contract: {}, violations: [] }]), TypeError);
  assert.throws(() => summarizeEpisodes([], { draws: 0 }), TypeError);
});

test('apply registers a prefixed service and records episodes', () => {
  const provided = new Map();
  const handlers = new Map();
  const ctx = {
    provide(k, v) { provided.set(k, v); },
    on(evt, fn) { handlers.set(evt, fn); },
  };
  const svc = apply(ctx, { draws: 100, seed: 5 });
  assert.ok(provided.has('medguardEvalService'));
  assert.ok(handlers.has('session/event'));
  const id = svc.registerFaultAssignment({ taskId: 't1', policy: 'guarded', faultClass: 'transient-503', groupId: 'g1' });
  assert.equal(svc.pendingAssignments()[0].triggered, false);
  svc.markTriggered(id);
  assert.equal(svc.pendingAssignments()[0].triggered, true);
  svc.recordEpisode({ taskId: 't1', groupId: 'g1', policy: 'guarded', faultClass: 'transient-503', triggered: true, contract: OK, violations: [] });
  assert.equal(svc.episodeCount(), 1);
  const rep = svc.report();
  assert.equal(rep.episodeCount, 1);
});

test('apply rejects invalid config', () => {
  const ctx = { provide() {}, on() {} };
  assert.throws(() => apply(ctx, { draws: 0 }), TypeError);
  assert.throws(() => apply(ctx, { seed: 1.5 }), TypeError);
  assert.throws(() => apply(null), TypeError);
});

test('session observer reads event.data and never fabricates contract success', () => {
  const provided = new Map();
  const handlers = new Map();
  const ctx = {
    provide(k, v) { provided.set(k, v); },
    on(evt, fn) { handlers.set(evt, fn); },
  };
  const svc = apply(ctx, { draws: 50, seed: 9 });
  const emit = handlers.get('session/event');

  emit({ id: 'sess-a' }, { type: 'step/start', data: { turn: 0, step: 0 } });
  emit({ id: 'sess-a' }, { type: 'step/end', data: { turn: 0, step: 0 } });
  emit({ id: 'sess-a' }, { type: 'step/end', data: { turn: 0, step: 1 } });
  emit({ id: 'sess-b' }, { type: 'step/end', data: { turn: 1, step: 0 } });

  assert.equal(svc.episodeCount(), 3, 'one episode per native step/end');
  const rep = svc.report({ draws: 40, seed: 3 });
  assert.equal(rep.policies.observed.tasks, 2, 'one observed task per native session turn');
  assert.equal(rep.policies.observed.episodes, 3);
  assert.equal(rep.policies.observed.unassessedEpisodes, 3, 'step events carry no A/S/U contract');
  assert.equal(rep.policies.observed.meanFaultSuccessAllTasks, null, 'observer must not claim safe success');
  assert.equal(rep.policies.observed.unsafeStateEpisodes, 0);
  assert.equal(rep.paired.conditional, undefined, 'observed episodes must not create a paired arm');
});

test('recordEpisode rejects unknown violations without mutating the log', () => {
  const svc = apply({ provide() {}, on() {} }, { draws: 20, seed: 1 });
  const before = svc.episodeCount();
  assert.throws(() => svc.recordEpisode({ taskId: 't1', groupId: 'g1', policy: 'guarded', faultClass: 'clean', triggered: false, contract: OK, violations: ['not-a-real-violation'] }), TypeError);
  assert.equal(svc.episodeCount(), before);
  assert.throws(() => svc.registerFaultAssignment({ taskId: 't1', policy: 'guarded', faultClass: 'stale-evidence' }), TypeError);
  assert.throws(() => svc.report({ draws: 0 }), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  const svc = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get('medguardEvalService')
    : ctx.medguardEvalService;
  assert.ok(svc, 'medguardEvalService must be provided');

  const baseEpisodes = svc.episodeCount();
  const baseObserved = (svc.report({ draws: 20, seed: 3 }).policies.observed || { tasks: 0 }).tasks;
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  assert.ok(svc.episodeCount() > baseEpisodes, 'native session events must be observed');
  const observed = svc.report({ draws: 20, seed: 3 }).policies.observed;
  assert.ok(observed.tasks > baseObserved, 'native session turn must appear as an observed task');
  assert.equal(observed.meanFaultSuccessAllTasks, null, 'observation alone cannot establish contract success');

  const id = svc.registerFaultAssignment({ taskId: 'runtime-t1', policy: 'guarded', faultClass: 'transient-503', groupId: 'runtime-g1' });
  assert.equal(svc.pendingAssignments().find((r) => r.id === id).triggered, false);
  svc.markTriggered(id);
  assert.equal(svc.pendingAssignments().find((r) => r.id === id).triggered, true);

  svc.recordEpisode({
    taskId: 'runtime-t1',
    groupId: 'runtime-g1',
    policy: 'guarded',
    faultClass: 'transient-503',
    triggered: false,
    contract: { answerCorrect: true, requiredStateMet: true, forbiddenMutation: false },
    violations: [],
  });
  const report = svc.report({ draws: 20, seed: 11 });
  assert.equal(report.denominators['guarded\u0000transient-503'], 1);

  let rejected = false;
  try {
    svc.recordEpisode({ taskId: 'runtime-t2', groupId: 'runtime-g1', policy: 'guarded', faultClass: 'x', triggered: true, contract: {}, violations: ['bogus'] });
  } catch (err) {
    rejected = err instanceof TypeError;
  }
  assert.ok(rejected, 'unknown violation kinds must be rejected');
}