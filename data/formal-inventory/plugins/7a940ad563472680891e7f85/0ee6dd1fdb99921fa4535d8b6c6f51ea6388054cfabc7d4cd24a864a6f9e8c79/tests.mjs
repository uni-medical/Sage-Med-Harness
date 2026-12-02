// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeEdvRecord,
  effectiveConfidence,
  needsRevalidation,
  detectConflicts,
  resolveConflict,
  selectStrategy,
  buildTeamPlan,
  appendLog,
  synthesize,
  runDirectorLoop,
  createDirectorSession,
  apply,
  name,
  inject,
} from './index.mjs';

const countOf = (text, needle) => text.split(needle).length - 1;

test('exports name and inject', () => {
  assert.equal(name, 'cxragent-director');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeEdvRecord normalizes confidence and evidence arrays', () => {
  const rec = normalizeEdvRecord({
    conclusion: 'Pneumonia',
    supportiveEvidence: 'right upper lobe opacity',
    refutingEvidence: [],
    confidence: 'high',
  }, 'CheXagent');
  assert.equal(rec.tool, 'CheXagent');
  assert.equal(rec.conclusion, 'Pneumonia');
  assert.deepEqual([...rec.supportiveEvidence], ['right upper lobe opacity']);
  assert.deepEqual([...rec.refutingEvidence], []);
  assert.equal(rec.confidence, 'High');
});

test('normalizeEdvRecord rejects missing conclusion', () => {
  assert.throws(() => normalizeEdvRecord({ confidence: 'High' }, 'T'), TypeError);
});

test('normalizeEdvRecord rejects non-object', () => {
  assert.throws(() => normalizeEdvRecord(null, 'T'), TypeError);
});

test('effectiveConfidence downgrades on refuting evidence', () => {
  const rec = normalizeEdvRecord({
    conclusion: 'Cardiomegaly',
    supportiveEvidence: ['enlarged silhouette', 'widened mediastinum'],
    refutingEvidence: ['normal cardiothoracic ratio'],
    confidence: 'High',
  }, 'T');
  assert.equal(effectiveConfidence(rec), 'Medium');
});

test('effectiveConfidence forces Low when refuting >= supportive', () => {
  const rec = normalizeEdvRecord({
    conclusion: 'Effusion',
    supportiveEvidence: ['blunted angle'],
    refutingEvidence: ['sharp angle', 'no meniscus'],
    confidence: 'High',
  }, 'T');
  assert.equal(effectiveConfidence(rec), 'Low');
});

test('needsRevalidation true for Low or any refuting evidence', () => {
  const low = normalizeEdvRecord({ conclusion: 'X', confidence: 'Low' }, 'T');
  assert.equal(needsRevalidation(low), true);
  const refuted = normalizeEdvRecord({
    conclusion: 'Y',
    supportiveEvidence: ['a', 'b'],
    refutingEvidence: ['c'],
    confidence: 'High',
  }, 'T');
  assert.equal(needsRevalidation(refuted), true);
  const clean = normalizeEdvRecord({
    conclusion: 'Z',
    supportiveEvidence: ['a'],
    confidence: 'High',
  }, 'T');
  assert.equal(needsRevalidation(clean), false);
});

test('detectConflicts finds same-tool disagreement', () => {
  const a = normalizeEdvRecord({ conclusion: 'Pneumonia', confidence: 'High' }, 'CheXagent');
  const b = normalizeEdvRecord({ conclusion: 'No finding', confidence: 'High' }, 'CheXagent');
  const { conflicts } = detectConflicts([a, b]);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].left, 'pneumonia');
  assert.equal(conflicts[0].right, 'no finding');
});

test('detectConflicts ignores different-tool conclusions', () => {
  const a = normalizeEdvRecord({ conclusion: 'Pneumonia', confidence: 'High' }, 'A');
  const b = normalizeEdvRecord({ conclusion: 'No finding', confidence: 'High' }, 'B');
  const { conflicts } = detectConflicts([a, b]);
  assert.equal(conflicts.length, 0);
});

test('resolveConflict picks stronger evidence', () => {
  const res = resolveConflict({
    left: 'pneumonia',
    right: 'no finding',
    leftConfidence: ['High'],
    rightConfidence: ['Low'],
  });
  assert.equal(res.winner, 'pneumonia');
  assert.equal(res.loser, 'no finding');
  assert.equal(res.cautious, false);
});

test('resolveConflict marks tie as cautious', () => {
  const res = resolveConflict({
    left: 'a',
    right: 'b',
    leftConfidence: ['Medium'],
    rightConfidence: ['Medium'],
  });
  assert.equal(res.winner, null);
  assert.equal(res.cautious, true);
});

test('selectStrategy returns Skip for empty records', () => {
  assert.equal(selectStrategy({ records: [] }), 'Skip');
});

test('selectStrategy returns Probe on ambiguity', () => {
  assert.equal(selectStrategy({ records: [{}], conflicts: [], ambiguous: true }), 'Probe');
});

test('selectStrategy returns Dispatch for multi-facet', () => {
  assert.equal(selectStrategy({ records: [{}], conflicts: [], multiFacet: true }), 'Dispatch');
});

test('selectStrategy returns Relay by default', () => {
  assert.equal(selectStrategy({ records: [{}], conflicts: [] }), 'Relay');
});

test('buildTeamPlan rejects invalid strategy', () => {
  assert.throws(() => buildTeamPlan('Bogus', []), TypeError);
});

test('buildTeamPlan Skip yields empty members', () => {
  const plan = buildTeamPlan('Skip', [{ role: 'Cardiologist', mission: 'assess heart' }]);
  assert.equal(plan.members.length, 0);
});

test('buildTeamPlan Relay keeps members', () => {
  const plan = buildTeamPlan('Relay', [{ role: 'Cardiologist', mission: 'assess heart' }]);
  assert.equal(plan.members.length, 1);
  assert.equal(plan.members[0].role, 'Cardiologist');
});

test('buildTeamPlan rejects oversized team', () => {
  const roles = Array.from({ length: 9 }, (_, i) => ({ role: `R${i}`, mission: `M${i}` }));
  assert.throws(() => buildTeamPlan('Dispatch', roles), RangeError);
});

test('appendLog bounds log length', () => {
  let log = [];
  for (let i = 0; i < 300; i += 1) {
    log = appendLog(log, [{ i }]);
  }
  assert.equal(log.length, 256);
  assert.equal(log[log.length - 1].i, 299);
});

test('synthesize separates accepted, cautious, rejected', () => {
  const high = normalizeEdvRecord({ conclusion: 'A', supportiveEvidence: ['x'], confidence: 'High' }, 'T1');
  const refuted = normalizeEdvRecord({
    conclusion: 'B',
    supportiveEvidence: ['x', 'y'],
    refutingEvidence: ['z'],
    confidence: 'High',
  }, 'T2');
  const low = normalizeEdvRecord({ conclusion: 'C', confidence: 'Low' }, 'T3');
  const out = synthesize([high, refuted, low], 'team', 'mem');
  assert.equal(out.accepted.length, 1);
  assert.equal(out.cautious.length, 1);
  assert.equal(out.rejected.length, 1);
  assert.equal(out.cautiousWording, true);
});

test('runDirectorLoop stops when think says stop', async () => {
  const result = await runDirectorLoop({
    query: 'q',
    image: 'img',
    think: async () => ({ continue: false }),
    invoke: async () => [],
  });
  assert.equal(result.iterations.length, 1);
  assert.equal(result.iterations[0].continued, false);
  assert.equal(result.strategy, 'Skip');
});

test('runDirectorLoop executes one tool round and validates', async () => {
  let calls = 0;
  const result = await runDirectorLoop({
    query: 'q',
    image: 'img',
    think: async ({ iteration }) => {
      if (iteration === 0) return { continue: true, tools: ['CheXagent'] };
      return { continue: false };
    },
    invoke: async () => {
      calls += 1;
      return [{ tool: 'CheXagent', conclusion: 'Pneumonia', supportiveEvidence: ['opacity'], confidence: 'High' }];
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].conclusion, 'Pneumonia');
  assert.equal(result.log.length, 1);
  assert.equal(result.strategy, 'Skip');
});

test('runDirectorLoop rejects continue without tools', async () => {
  await assert.rejects(
    runDirectorLoop({
      query: 'q',
      image: 'img',
      think: async () => ({ continue: true, tools: [] }),
      invoke: async () => [],
    }),
    TypeError,
  );
});

test('runDirectorLoop requires team callback when strategy is not Skip', async () => {
  await assert.rejects(
    runDirectorLoop({
      query: 'q',
      image: 'img',
      think: async ({ iteration }) => (iteration === 0 ? { continue: true, tools: ['T'] } : { continue: false }),
      invoke: async () => [
        { tool: 'T', conclusion: 'A', confidence: 'High' },
        { tool: 'T', conclusion: 'B', confidence: 'High' },
      ],
      roles: [{ role: 'R', mission: 'M' }],
    }),
    TypeError,
  );
});

test('runDirectorLoop invokes team for Probe strategy', async () => {
  let teamCalled = false;
  const result = await runDirectorLoop({
    query: 'q',
    image: 'img',
    think: async ({ iteration }) => (iteration === 0 ? { continue: true, tools: ['T'] } : { continue: false }),
    invoke: async () => [
      { tool: 'T', conclusion: 'A', confidence: 'High' },
      { tool: 'T', conclusion: 'B', confidence: 'High' },
    ],
    roles: [{ role: 'R', mission: 'M' }],
    team: async ({ strategy }) => {
      teamCalled = true;
      return { strategy, answers: ['x'] };
    },
  });
  assert.equal(teamCalled, true);
  assert.equal(result.strategy, 'Probe');
  assert.deepEqual(result.teamOutput.answers, ['x']);
});

test('runDirectorLoop honors an explicit final Dispatch strategy', async () => {
  const teamCalls = [];
  const result = await runDirectorLoop({
    query: 'q',
    image: 'img',
    think: async ({ iteration }) => (iteration === 0 ? { continue: true, tools: ['T'] } : { continue: false, strategy: 'Dispatch' }),
    invoke: async () => [{ tool: 'T', conclusion: 'A', confidence: 'High' }],
    roles: [{ role: 'R', mission: 'M' }],
    team: async ({ strategy, plan, image, query }) => {
      teamCalls.push({ strategy, plan, image, query });
      return { parallel: ['x'] };
    },
  });
  assert.equal(result.strategy, 'Dispatch');
  assert.equal(teamCalls.length, 1);
  assert.equal(teamCalls[0].strategy, 'Dispatch');
  assert.equal(teamCalls[0].plan.members[0].role, 'R');
  assert.equal(teamCalls[0].image, 'img');
  assert.equal(teamCalls[0].query, 'q');
  assert.deepEqual(result.synthesis.teamOutput.parallel, ['x']);
});

test('runDirectorLoop honors an explicit final Relay strategy', async () => {
  const teamCalls = [];
  const result = await runDirectorLoop({
    query: 'q',
    image: 'img',
    think: async ({ iteration }) => (iteration === 0 ? { continue: true, tools: ['T'] } : { continue: false, strategy: 'Relay' }),
    invoke: async () => [{ tool: 'T', conclusion: 'A', confidence: 'High' }],
    roles: [{ role: 'R', mission: 'M' }],
    team: async ({ strategy }) => {
      teamCalls.push(strategy);
      return { answers: ['x'] };
    },
  });
  assert.equal(result.strategy, 'Relay');
  assert.deepEqual(teamCalls, ['Relay']);
});

test('runDirectorLoop honors an explicit final Skip strategy over conflicts', async () => {
  let teamCalled = false;
  const result = await runDirectorLoop({
    query: 'q',
    image: 'img',
    think: async ({ iteration }) => (iteration === 0 ? { continue: true, tools: ['T'] } : { continue: false, strategy: 'Skip' }),
    invoke: async () => [
      { tool: 'T', conclusion: 'A', confidence: 'High' },
      { tool: 'T', conclusion: 'B', confidence: 'High' },
    ],
    roles: [{ role: 'R', mission: 'M' }],
    team: async () => {
      teamCalled = true;
      return { answers: ['x'] };
    },
  });
  assert.equal(result.strategy, 'Skip');
  assert.equal(teamCalled, false);
  assert.equal(result.teamPlan.members.length, 0);
  assert.equal(result.teamOutput, null);
});

test('runDirectorLoop rejects an invalid final strategy', async () => {
  await assert.rejects(
    runDirectorLoop({
      query: 'q',
      image: 'img',
      think: async () => ({ continue: false, strategy: 'Nonsense' }),
      invoke: async () => [],
    }),
    TypeError,
  );
});

test('runDirectorLoop derives Dispatch for two clean multi-facet records', async () => {
  const result = await runDirectorLoop({
    query: 'q',
    image: 'img',
    think: async ({ iteration }) => (iteration === 0 ? { continue: true, tools: ['A', 'B'] } : { continue: false }),
    invoke: async () => [
      { tool: 'A', conclusion: 'Alpha', confidence: 'High' },
      { tool: 'B', conclusion: 'Beta', confidence: 'High' },
    ],
  });
  assert.equal(result.strategy, 'Dispatch');
  assert.equal(result.teamOutput, null);
});

test('runDirectorLoop rejects maxIterations outside the bound', async () => {
  await assert.rejects(
    runDirectorLoop({
      query: 'q',
      image: 'img',
      maxIterations: 0,
      think: async () => ({ continue: false }),
      invoke: async () => [],
    }),
    RangeError,
  );
});

test('createDirectorSession exposes state and setResult', () => {
  const s = createDirectorSession({ id: 's1', query: 'q' });
  assert.equal(s.id, 's1');
  assert.equal(s.getState().result, null);
  s.setResult({ strategy: 'Relay', records: [], log: [] });
  assert.equal(s.getState().strategy, 'Relay');
});

function fakeContext() {
  const provided = {};
  const sections = [];
  const effects = [];
  return {
    provided,
    sections,
    effects,
    ctx: {
      provide: (k, v) => { provided[k] = v; },
      systemPrompt: { section: (s) => sections.push(s) },
      effect: (fn) => effects.push(fn),
    },
  };
}

test('apply registers service and prompt section on a fake ctx', () => {
  const { provided, sections, effects, ctx } = fakeContext();
  apply(ctx, {});
  assert.ok(provided.cxragentDirector);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'cxragent-director/state');
  assert.equal(typeof sections[0].text, 'function');
  assert.equal(effects.length, 1);
});

test('prompt section reports empty and active director state once each', () => {
  const { provided, sections, ctx } = fakeContext();
  apply(ctx, {});
  const svc = provided.cxragentDirector;
  const section = sections[0];

  const empty = section.text();
  assert.equal(countOf(empty, 'no active orchestration session'), 1);

  const session = svc.createSession({ id: 'runtime-review', query: 'review prompt' });
  session.setResult({ strategy: 'Probe', records: [{}, {}], log: [] });
  const active = section.text();
  assert.equal(countOf(active, 'runtime-review'), 1);
  assert.equal(countOf(active, 'strategy=Probe'), 1);
  assert.equal(countOf(active, 'validatedRecords=2'), 1);
  assert.equal(countOf(active, 'no active orchestration session'), 0);
});

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration');
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect must be available');
  const svc = ctx.reflect.get('cxragentDirector');
  assert.ok(svc, 'cxragentDirector service must be provided');
  assert.equal(ctx.reflect.get('cxragentDirector'), svc, 'service lookup must be stable');
  assert.equal(typeof svc.run, 'function');
  assert.equal(typeof svc.createSession, 'function');

  const teamCalls = [];
  const result = await svc.run({
    query: 'runtime check',
    image: 'placeholder',
    think: async ({ iteration }) => (
      iteration === 0 ? { continue: true, tools: ['ToolA'] } : { continue: false, strategy: 'Dispatch' }
    ),
    invoke: async () => [
      { tool: 'ToolA', conclusion: 'FindingX', supportiveEvidence: ['sign1'], confidence: 'High' },
    ],
    roles: [{ role: 'Reviewer', mission: 'verify the finding' }],
    team: async ({ strategy, plan, image, query }) => {
      teamCalls.push({ strategy, plan, image, query });
      return { answers: ['ok'] };
    },
  });
  assert.equal(result.strategy, 'Dispatch');
  assert.equal(result.records.length, 1);
  assert.equal(teamCalls.length, 1);
  assert.equal(teamCalls[0].strategy, 'Dispatch');
  assert.equal(teamCalls[0].plan.members[0].role, 'Reviewer');
  assert.equal(teamCalls[0].image, 'placeholder');
  assert.equal(teamCalls[0].query, 'runtime check');
  assert.deepEqual(result.synthesis.teamOutput.answers, ['ok']);

  const session = svc.createSession({ id: 'runtime-check', query: 'runtime check' });
  session.setResult(result);
  assert.equal(session.getState().strategy, 'Dispatch');
  assert.equal(session.getState().records.length, 1);

  let rejected = false;
  try {
    await svc.run({
      query: 'bad',
      image: 'x',
      think: async () => ({ continue: true, tools: [] }),
      invoke: async () => [],
    });
  } catch (err) {
    rejected = err instanceof TypeError;
  }
  assert.equal(rejected, true, 'empty tool list must be rejected');

  const assembled = await ctx.systemPrompt.assemble({});
  const joined = (assembled.sections || []).map((s) => s.text).join('\n');
  assert.equal(countOf(joined, 'strategy=Dispatch'), 1);
  assert.equal(countOf(joined, 'validatedRecords=1'), 1);
  assert.equal(countOf(joined, 'no active orchestration session'), 0);
  assert.ok(joined.includes('runtime-check'));
}