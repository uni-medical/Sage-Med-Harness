// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * Tests for the RareAgents Algorithm 1 MDT orchestrator.
 *
 * `node --test` covers the deterministic mechanism (selection, MEETING merge, round
 * scheduling, convergence, memory bound). `runtimeCheck` inspects the *installed*
 * service of a live DSH profile (`ctx.reflect.get`), so it never fakes host services
 * and never re-registers the plugin; it also proves that a second `apply` on a live
 * profile reuses the installed instance instead of throwing.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_ROLE_POOL,
  apply,
  createService,
  mergeMeetingRound,
  normalizeConfig,
  parseSpecialistDelta,
  runOrchestration,
  runOrchestrationAsync,
  scoreRoleRelevance,
  selectSpecialists,
  updateMemories,
} from './index.mjs';

const SERVICE_KEY = 'rareagentsMdtOrchestrator';

const POOL = [
  { id: 'cardio', description: 'heart arrhythmia syncope cardiac electrophysiology', systemMessage: 'You are a cardiologist.' },
  { id: 'renal', description: 'kidney dialysis nephrology transplant', systemMessage: 'You are a nephrologist.' },
  { id: 'dental', description: 'teeth gums oral hygiene', systemMessage: 'You are a dentist.' },
];

const JOINT_TASK = 'heart arrhythmia syncope kidney dialysis';

test('scoreRoleRelevance: shared vocabulary scores positive, unrelated vocabulary scores zero', () => {
  assert.ok(scoreRoleRelevance(JOINT_TASK, POOL[0].description) > 0);
  assert.ok(scoreRoleRelevance(JOINT_TASK, POOL[1].description) > 0);
  assert.equal(scoreRoleRelevance(JOINT_TASK, POOL[2].description), 0);
  assert.equal(scoreRoleRelevance('', POOL[0].description), 0);
});

test('selectSpecialists: keeps every positively scored role and caps the team', () => {
  const both = selectSpecialists(JOINT_TASK, POOL);
  assert.deepEqual(both.map((role) => role.id), ['cardio', 'renal'], 'both matching roles must be selected');
  assert.ok(both[0].score >= both[1].score, 'the coordinator ranks by relevance');

  const capped = selectSpecialists(JOINT_TASK, POOL, { maxSpecialists: 1 });
  assert.deepEqual(capped.map((role) => role.id), ['cardio'], 'maxSpecialists is an upper bound, best role first');

  const unrelated = selectSpecialists('teeth gums oral hygiene', POOL);
  assert.deepEqual(unrelated.map((role) => role.id), ['dental']);
  assert.deepEqual(selectSpecialists('zzzz qqqq wwww', POOL), [], 'no positive match yields no team');
});

test('selectSpecialists: a Chinese clinical task selects the Chinese specialist pool', () => {
  const task = '患者主诉心悸、晕厥、心电图ST段抬高，请组织多学科会诊给出诊断与后续处置。';
  const team = selectSpecialists(task, DEFAULT_ROLE_POOL);
  assert.ok(team.length >= 1, 'the default Chinese pool must match a Chinese clinical task');
  assert.equal(team[0].id, 'cardiology', 'the cardiology description carries the task vocabulary');
});

test('selectSpecialists: rejects an invalid role pool', () => {
  assert.throws(() => selectSpecialists(JOINT_TASK, []), /rolePool/);
  assert.throws(() => selectSpecialists(JOINT_TASK, [{ id: 'a', description: 'x' }, { id: 'a', description: 'y' }]), /duplicate/);
  assert.throws(() => selectSpecialists(JOINT_TASK, [{ description: 'x' }]), /id/);
});

test('mergeMeetingRound: empty delta resolves, non-empty delta keeps the specialist alive', () => {
  const meeting = mergeMeetingRound([
    { roleId: 'cardio', opinion: 'stable', delta: [] },
    { roleId: 'renal', opinion: 'needs more', delta: ['repeat creatinine'] },
  ]);
  assert.equal(meeting.converged, false);
  assert.deepEqual(meeting.resolved.map((entry) => entry.roleId), ['cardio']);
  assert.deepEqual(meeting.nextDelta, [{ roleId: 'renal', delta: ['repeat creatinine'] }]);

  const allResolved = mergeMeetingRound([{ roleId: 'cardio', opinion: 'stable', delta: [] }]);
  assert.equal(allResolved.converged, true);
  assert.deepEqual(allResolved.nextDelta, []);
  assert.throws(() => mergeMeetingRound([
    { roleId: 'cardio', delta: [] },
    { roleId: 'cardio', delta: [] },
  ]), /duplicate/);
});

test('parseSpecialistDelta: explicit protocol markers decide consensus', () => {
  assert.deepEqual(parseSpecialistDelta('无待处理意见。同意上面的会诊结论。'), []);
  assert.deepEqual(parseSpecialistDelta('待处理意见：需要肾内科会诊；补充尿检'), ['需要肾内科会诊', '补充尿检']);
  assert.deepEqual(parseSpecialistDelta(''), []);
  const open = parseSpecialistDelta('考虑心律失常，建议动态心电图。仍需电生理评估。');
  assert.equal(open.length, 1);
  assert.match(open[0], /动态心电图/u);
});

test('runOrchestration: specialists are re-consulted until the MEETING converges', () => {
  const calls = [];
  const report = runOrchestration({
    taskText: JOINT_TASK,
    rolePool: POOL,
    maxRounds: 3,
    maxSpecialists: 2,
    generator: (input) => {
      calls.push(input);
      if (input.role.id === 'cardio' && input.round === 0) {
        return { opinion: 'cardio round 0', delta: ['order ECG'], memory: ['M-cardio'], tools: ['T-ecg'] };
      }
      return { opinion: `${input.role.id} round ${input.round}`, delta: [] };
    },
  });

  assert.deepEqual(report.team.map((member) => member.id), ['cardio', 'renal']);
  assert.equal(report.converged, true);
  assert.equal(report.rounds, 2, 'rounds counts executed rounds: the first round did not converge');
  assert.equal(report.opinions.length, 2);
  assert.equal(report.trace.length, 2);
  assert.equal(report.trace[0].converged, false);
  assert.equal(report.trace[1].converged, true);

  assert.deepEqual(calls[0].delta, [JOINT_TASK], 'DeltaO starts as the patient task R');
  const cardioRound1 = calls.find((call) => call.role.id === 'cardio' && call.round === 1);
  assert.deepEqual(cardioRound1.delta, ['order ECG'], 'the MEETING delta feeds the next opinion');
  assert.deepEqual(cardioRound1.memory, ['M-cardio'], 'MR is retrieved memory');
  assert.deepEqual(cardioRound1.tools, ['T-ecg'], 'TR is tool feedback');
  assert.equal(calls.filter((call) => call.role.id === 'renal').length, 1, 'a resolved specialist is not re-consulted');
});

test('runOrchestration: an immediately resolved round counts as one round', () => {
  const report = runOrchestration({
    taskText: JOINT_TASK,
    rolePool: POOL,
    maxRounds: 3,
    maxSpecialists: 2,
    generator: ({ role, round }) => ({ opinion: `${role.id}-${round}`, delta: [] }),
  });
  assert.equal(report.converged, true);
  assert.equal(report.rounds, 1);
  assert.equal(report.opinions.length, 2);
});

test('runOrchestration: maxRounds bounds a team that never converges', () => {
  const calls = [];
  const report = runOrchestration({
    taskText: JOINT_TASK,
    rolePool: POOL,
    maxRounds: 2,
    maxSpecialists: 2,
    generator: ({ role, round }) => {
      calls.push({ role: role.id, round });
      return { opinion: 'open', delta: ['needs more evidence'] };
    },
  });
  assert.equal(report.converged, false);
  assert.equal(report.rounds, 2);
  assert.equal(calls.length, 4, 'both specialists are consulted once per round');
  assert.deepEqual(report.opinions, [], 'nothing resolved means nothing joins the collected opinions');
});

test('runOrchestration: an out-of-domain task falls back to a bounded team', () => {
  const report = runOrchestration({
    taskText: 'zzzz qqqq wwww',
    rolePool: POOL,
    maxRounds: 3,
    maxSpecialists: 2,
    generator: () => ({ opinion: 'nothing to add', delta: [] }),
  });
  assert.equal(report.team.length, 2, 'the fallback keeps the consultation bounded but non-empty');
  assert.equal(report.converged, true);
  assert.equal(report.rounds, 1);
});

test('runOrchestration rejects an async generator; runOrchestrationAsync awaits it', async () => {
  const input = {
    taskText: JOINT_TASK,
    rolePool: POOL,
    maxRounds: 2,
    maxSpecialists: 1,
    generator: async ({ role, round }) => ({ opinion: `${role.id}-${round}`, delta: [] }),
  };
  assert.throws(() => runOrchestration(input), /synchronous/);
  const report = await runOrchestrationAsync(input);
  assert.equal(report.converged, true);
  assert.equal(report.rounds, 1);
  assert.deepEqual(report.team.map((member) => member.id), ['cardio']);
});

test('runOrchestration validates its input', () => {
  assert.throws(() => runOrchestration({ taskText: '', rolePool: POOL, generator: () => ({ delta: [] }) }), /taskText/);
  assert.throws(() => runOrchestration({ taskText: JOINT_TASK, rolePool: POOL }), /generator/);
  assert.throws(
    () => runOrchestration({ taskText: JOINT_TASK, rolePool: POOL, maxRounds: 0, generator: () => ({ delta: [] }) }),
    /maxRounds/,
  );
});

test('updateMemories: appends (R, A) and keeps the newest entries', () => {
  let memories = { cardio: [], renal: [] };
  memories = updateMemories(memories, 'task-1', 'decision-1', 2);
  memories = updateMemories(memories, 'task-2', 'decision-2', 2);
  memories = updateMemories(memories, 'task-3', 'decision-3', 2);
  assert.equal(memories.cardio.length, 2);
  assert.equal(memories.cardio[0].taskText, 'task-2');
  assert.equal(memories.cardio[1].decision, 'decision-3');
  assert.equal(memories.renal.length, 2);
  assert.throws(() => updateMemories(null, 't', 'd'), /memories/);
  assert.throws(() => updateMemories({ cardio: [] }, '', 'd'), /taskText/);
});

test('createService / normalizeConfig: defaults and service surface', () => {
  const settings = normalizeConfig({});
  const service = createService(settings);
  assert.equal(typeof service.runOrchestration, 'function');
  assert.equal(typeof service.selectSpecialists, 'function');
  assert.equal(typeof service.mergeMeetingRound, 'function');
  assert.equal(typeof service.updateMemories, 'function');
  assert.deepEqual(service.defaults, { maxRounds: 3, maxSpecialists: 8, maxMemoryEntries: 20 });
  assert.throws(() => normalizeConfig({ maxRounds: 0 }), /maxRounds/);
  assert.throws(() => normalizeConfig({ provider: 'p' }), /provider and config.model/);
});

// ---------------------------------------------------------------------------
// Live-profile check: observes the installed service, never a fake host
// ---------------------------------------------------------------------------

function installedService(ctx) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get(SERVICE_KEY);
    if (ctx && typeof ctx.get === 'function') return ctx.get(SERVICE_KEY);
  } catch {
    return undefined;
  }
  return undefined;
}

export async function runtimeCheck(ctx, assertion = assert, options = {}) {
  const role = options.role ?? 'orchestration';
  assertion.equal(role, 'orchestration', 'this entry belongs to the orchestration role');

  const service = installedService(ctx);
  assertion.ok(service, 'the plugin must expose the rareagentsMdtOrchestrator service on the live context');
  for (const method of ['scoreRoleRelevance', 'selectSpecialists', 'mergeMeetingRound', 'runOrchestration', 'updateMemories']) {
    assertion.equal(typeof service[method], 'function', `the installed service is missing ${method}`);
  }
  assertion.ok(service.defaults && typeof service.defaults === 'object', 'the installed service must expose defaults');
  for (const key of ['maxRounds', 'maxSpecialists', 'maxMemoryEntries']) {
    assertion.ok(Number.isInteger(service.defaults[key]) && service.defaults[key] >= 1, `defaults.${key} must be a positive integer`);
  }

  // Coordinator selection on the live service.
  const team = service.selectSpecialists('heart arrhythmia syncope', POOL);
  assertion.ok(team.length >= 1, 'the coordinator must select a specialist for a matching task');
  assertion.equal(team[0].id, 'cardio', 'the coordinator must rank the most relevant specialist first');
  const renalTeam = service.selectSpecialists('kidney dialysis', POOL);
  assertion.deepEqual(renalTeam.map((entry) => entry.id), ['renal'], 'only positively scored specialists enter the MDT');
  const capped = service.selectSpecialists(JOINT_TASK, POOL, { maxSpecialists: 1 });
  assertion.equal(capped.length, 1, 'maxSpecialists caps the team');

  // MEETING merge on the live service.
  const meeting = service.mergeMeetingRound([
    { roleId: 'cardio', opinion: 'stable', delta: [] },
    { roleId: 'renal', opinion: 'open', delta: ['repeat creatinine'] },
  ]);
  assertion.equal(meeting.converged, false, 'a non-empty DeltaO keeps the consultation alive');
  assertion.deepEqual(meeting.nextDelta, [{ roleId: 'renal', delta: ['repeat creatinine'] }]);

  // The round scheduler of the live service: opinions are fed back through MEETING.
  const calls = [];
  const report = service.runOrchestration({
    taskText: JOINT_TASK,
    rolePool: POOL,
    generator: (input) => {
      calls.push(input);
      if (input.role.id === 'cardio' && input.round === 0) return { opinion: 'cardio-0', delta: ['order ECG'] };
      return { opinion: `${input.role.id}-${input.round}`, delta: [] };
    },
  });
  assertion.equal(report.converged, true, 'the consultation must converge');
  assertion.equal(report.rounds, 2, 'an unresolved first round must produce a second round');
  assertion.equal(report.team.length, 2, 'both matching specialists must be convened');
  assertion.ok(
    calls.some((call) => call.role.id === 'cardio' && call.round === 1 && call.delta.includes('order ECG')),
    'the merged DeltaO must be fed back to the specialist',
  );
  assertion.deepEqual(calls[0].delta, [JOINT_TASK], 'DeltaO starts as the patient task');

  // maxRounds bounds the live scheduler.
  const cap = service.defaults.maxRounds;
  const stuckCalls = [];
  const stuck = service.runOrchestration({
    taskText: JOINT_TASK,
    rolePool: POOL,
    maxSpecialists: 2,
    generator: ({ role, round }) => {
      stuckCalls.push({ role: role.id, round });
      return { opinion: 'open', delta: ['needs more evidence'] };
    },
  });
  assertion.equal(stuck.converged, false, 'a never-resolving team must stop without consensus');
  assertion.equal(stuck.rounds, cap, 'the consultation must stop after maxRounds');
  assertion.equal(stuckCalls.length, 2 * cap, 'each unfinished specialist is consulted once per round');

  // (R, A) memory update on the live service.
  const memories = service.updateMemories({ cardio: [] }, 'patient R', 'decision A');
  assertion.ok(Array.isArray(memories.cardio) && memories.cardio.length === 1, 'the memory update must append (R, A)');
  assertion.equal(memories.cardio[0].taskText, 'patient R');
  assertion.equal(memories.cardio[0].decision, 'decision A');

  // Re-application safety: a second apply on a live profile must reuse the installed
  // instance instead of registering the service (or the AgentFactory) twice.
  const reapplied = apply(ctx);
  assertion.ok(reapplied && typeof reapplied.runOrchestration === 'function', 're-applying must return the installed orchestrator');
  assertion.deepEqual(reapplied.defaults, service.defaults, 're-applying must not replace the configuration');
}