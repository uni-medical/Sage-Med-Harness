// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, buildGenerationSchedule, codeIdeaWithRetries, detectDuplicate, reviewIdea, runPipeline, verifyParameters } from './index.mjs';

const ideaA = {
  title: 'lymphocyte density in tumor core',
  hypothesis: 'CD8 T-cell density predicts survival',
  implementation: 'compute density per tumor patch',
};
const ideaD = {
  title: 'eosinophil bridging distance to tumor cells',
  hypothesis: 'eosinophil proximity marks an immune-excluded state',
  implementation: 'measure distance to the nearest tumor cell',
};

test('buildGenerationSchedule covers every group, level and cycle', () => {
  const schedule = buildGenerationSchedule();
  assert.equal(schedule.length, 64);
  assert.equal(schedule[0].globalCycle, 0);
  assert.equal(schedule[0].cellTypeGroupId, 'exactly-1');
  assert.equal(schedule[0].creativity, 'basic');
  assert.equal(schedule[0].ideasPerCycle, 10);
  assert.deepEqual(schedule.map((c) => c.globalCycle), Array.from({ length: 64 }, (_, i) => i));
  assert.equal(schedule[63].cellTypeMax, 7);
  assert.equal(schedule[4].creativity, 'advanced');

  const custom = buildGenerationSchedule({
    cellTypeGroups: [
      { id: 'one', min: 1, max: 1 },
      { id: 'two-three', min: 2, max: 3 },
    ],
    creativityLevels: ['basic', 'advanced'],
    ideasPerCycle: 2,
    cyclesPerLevel: 2,
  });
  assert.equal(custom.length, 8);
  assert.deepEqual(
    [custom[0].cellTypeMin, custom[0].cellTypeMax, custom[0].creativity, custom[0].ideasPerCycle],
    [1, 1, 'basic', 2],
  );
  assert.deepEqual([custom[3].cellTypeMin, custom[3].cellTypeMax, custom[3].creativity], [1, 1, 'advanced']);
});

test('buildGenerationSchedule rejects invalid configuration', () => {
  assert.throws(
    () => buildGenerationSchedule({ cellTypeGroups: [{ id: 'bad', min: 3, max: 2 }] }),
    /max must be >= min/i,
  );
  assert.throws(() => buildGenerationSchedule({ ideasPerCycle: 0 }), /positive integer/i);
  assert.throws(() => buildGenerationSchedule({ creativityLevels: [] }), TypeError);
});

test('detectDuplicate uses the >8/10 composite threshold', () => {
  assert.equal(detectDuplicate('lymphocyte density in tumor core', [ideaA]).bestScore, 10);
  assert.equal(detectDuplicate('lymphocyte density in tumor core', [ideaA]).duplicate, true);

  const exactEight = detectDuplicate('edge case', [{ uid: 'u1', title: 'edge case t' }], {
    scorer: () => 8,
  });
  assert.equal(exactEight.duplicate, false);
  assert.equal(exactEight.bestUid, 'u1');
  assert.equal(detectDuplicate('edge case', [{ uid: 'u1', title: 'x' }], { scorer: () => 8.01 }).duplicate, true);
  assert.throws(() => detectDuplicate('x', [], { threshold: Number.NaN }), /threshold/i);
});

test('reviewIdea applies the guidelines reviewer and structural defaults', () => {
  const ok = reviewIdea(ideaA, 'focus on immune context');
  assert.equal(ok.pass, true);
  const bad = reviewIdea({ title: 'no detail' }, 'g');
  assert.equal(bad.pass, false);
  assert.ok(bad.reasons.length >= 1);

  const rejected = reviewIdea(ideaA, 'g', () => ({ pass: false, reasons: ['x'] }));
  assert.equal(rejected.pass, false);
  assert.deepEqual(rejected.reasons, ['x']);
  assert.throws(() => reviewIdea({}, 'g', () => ({})), TypeError);
  assert.throws(() => reviewIdea({}, 'g', () => ({ pass: 'yes' })), TypeError);
});

test('verifyParameters keeps exactly-80-percent series and excludes the rest', () => {
  const { verified, excluded } = verifyParameters([
    { name: 'good', values: [1, 2, 3, 4, 5] },
    { name: 'edge-80-percent', values: [0, 0, 0, 0, 7] },
    { name: 'bad-over-80-percent', values: [0, 0, 0, 0, 0, 9] },
    { name: 'missing-values', values: [1, null, 3] },
    { name: 'text-value', values: [1, 'a', 3] },
    { name: 'no-measurements', values: [] },
  ]);
  assert.deepEqual(verified.map((v) => v.name), ['good', 'edge-80-percent', 'missing-values']);
  assert.deepEqual(excluded.map((e) => e.name), ['bad-over-80-percent', 'text-value', 'no-measurements']);
  assert.equal(excluded.find((e) => e.name === 'bad-over-80-percent').reason.includes('0.833'), true);
});

test('verifyParameters rejects bad arguments', () => {
  assert.throws(() => verifyParameters([], { zeroNaRatio: 2 }), /zeroNaRatio/i);
  assert.throws(() => verifyParameters('nope'), /array/i);
  assert.throws(() => verifyParameters([{ name: 'x', values: [1] }], { zeroNaRatio: -1 }), /zeroNaRatio/i);
});

test('codeIdeaWithRetries retries on error and gives up after the attempt budget', async () => {
  const instructions = [];
  const res = await codeIdeaWithRetries(
    { title: 't' },
    {
      codeRunner: async () => ({ ok: false, code: 'bad', stdout: 'NameError', elapsedMs: 5 }),
      reviewer: (_idea, _code, _stdout, instruction) => {
        instructions.push(instruction);
        return { code: 'fixed' };
      },
    },
    { maxAttempts: 3 },
  );
  assert.equal(res.status, 'failed');
  assert.deepEqual(res.attempts.map((a) => a.attempt), [1, 2, 3]);
  assert.deepEqual(instructions, ['fix the error', 'fix the error']);
  assert.equal(res.attempts.every((a) => a.ok === false), true);
});

test('codeIdeaWithRetries asks for a faster implementation after the timeout', async () => {
  const instructions = [];
  let calls = 0;
  const res = await codeIdeaWithRetries(
    { title: 't' },
    {
      codeRunner: async () => {
        calls += 1;
        return { ok: true, code: 'slow', elapsedMs: 61000 };
      },
      reviewer: (_idea, _code, _stdout, instruction) => {
        instructions.push(instruction);
        return { code: 'faster' };
      },
    },
    { maxAttempts: 2, timeoutMs: 60000 },
  );
  assert.equal(calls, 2);
  assert.equal(res.status, 'failed');
  assert.deepEqual(instructions, ['find a faster implementation']);
});

test('codeIdeaWithRetries stops after a successful run without review', async () => {
  let reviewed = 0;
  const res = await codeIdeaWithRetries(
    { title: 't' },
    {
      codeRunner: async () => ({ ok: true, code: 'ok', stdout: '', elapsedMs: 900 }),
      reviewer: () => {
        reviewed += 1;
        return { code: 'x' };
      },
    },
  );
  assert.equal(res.status, 'coded');
  assert.equal(res.attempts.length, 1);
  assert.equal(reviewed, 0);
});

test('runPipeline sequences scheduling, review, dedupe, refinement, coding and verification', async () => {
  const schedule = {
    cellTypeGroups: [{ id: 'one', min: 1, max: 1 }],
    creativityLevels: ['basic'],
    ideasPerCycle: 1,
    cyclesPerLevel: 2,
  };
  const knownTitles = [];
  const refined = [];
  let genCalls = 0;
  const measured = [
    { name: 'good', values: [1, 2, 3, 4, 5] },
    { name: 'bad-over-80-percent', values: [0, 0, 0, 0, 0, 1] },
  ];
  const result = await runPipeline(
    { taskDescription: 'find prognostic concepts', guidelines: 'focus on immune context', parameters: measured },
    {
      generateIdeas: async ({ cycle, knownTitles: titles }) => {
        genCalls += 1;
        knownTitles.push({ cycle: cycle.globalCycle, titles: [...titles] });
        if (cycle.globalCycle === 0) return [ideaA, { title: 'incomplete idea' }, { ...ideaA }];
        return [{ ...ideaA }, ideaD];
      },
      refineIdea: async (idea, taskDescription) => {
        refined.push({ title: idea.title, taskDescription });
        return { steps: [`refine ${idea.title}`] };
      },
      codeRunner: async () => ({ ok: true, code: 'ok', elapsedMs: 1 }),
    },
    { schedule },
  );

  assert.equal(genCalls, 2);
  assert.deepEqual(knownTitles[0].titles, []);
  assert.deepEqual(knownTitles[1].titles, [ideaA.title]);
  assert.deepEqual(result.rawIdeas.map((i) => i.title), [ideaA.title, ideaD.title]);
  assert.deepEqual(result.rawIdeas.map((i) => i.cycle), [0, 1]);
  assert.equal(new Set(result.rawIdeas.map((i) => i.uid)).size, 2);
  assert.ok(result.rawIdeas.every((i) => typeof i.uid === 'string' && i.uid.length >= 8));
  assert.deepEqual(result.stats, { cycles: 2, rawIdeas: 2, rejected: 1, duplicates: 2, coded: 2, failed: 0 });
  assert.equal(result.duplicates.every((d) => d.score === 10), true);
  assert.equal(result.duplicates.every((d) => d.against === result.rawIdeas[0].uid), true);
  assert.deepEqual(refined.map((r) => r.title), [ideaA.title, ideaD.title]);
  assert.equal(refined.every((r) => r.taskDescription === 'find prognostic concepts'), true);
  assert.deepEqual(result.verified.map((p) => p.name), ['good']);
  assert.deepEqual(result.excluded.map((p) => p.name), ['bad-over-80-percent']);
  assert.deepEqual(result.verification.verified, result.verified);
});

test('runPipeline requires a real task and injected dependencies', async () => {
  await assert.rejects(() => runPipeline({ taskDescription: 'x' }, {}), /generateIdeas/i);
  await assert.rejects(
    () => runPipeline({}, { generateIdeas: async () => [], refineIdea: async () => ({}), codeRunner: async () => ({ ok: true }) }),
    /taskDescription/i,
  );
  await assert.rejects(
    () => runPipeline({ taskDescription: 'x', parameters: 'nope' }, {
      generateIdeas: async () => [],
      refineIdea: async () => ({}),
      codeRunner: async () => ({ ok: true }),
    }, { schedule: { cellTypeGroups: [{ id: 'one', min: 1, max: 1 }], creativityLevels: ['basic'], ideasPerCycle: 1, cyclesPerLevel: 1 } }),
    /parameters/i,
  );
});

test('apply rejects a missing context instead of fabricating one', () => {
  assert.throws(() => apply(undefined), TypeError);
});

/**
 * Independent mechanism check. It runs against the real host context passed by
 * the check harness: the registered service, the assembled prompt section, the
 * model-visible driver tool, and one real tool execution.
 */
export async function runtimeCheck(ctx, assertion = assert, info = {}) {
  const entryId = info.entryId ?? 'spark-pipeline-orchestration';
  assertion.ok(ctx, 'runtimeCheck requires a real DSH ctx');

  const service = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('sparkPipeline') : undefined;
  assertion.ok(service, `the plugin must provide the sparkPipeline service (entry ${entryId})`);
  for (const name of ['buildGenerationSchedule', 'detectDuplicate', 'verifyParameters', 'codeIdeaWithRetries', 'runPipeline']) {
    assertion.equal(typeof service[name], 'function', `sparkPipeline.${name} must be callable`);
  }

  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
  const section = sections.find((candidate) => String(candidate.name).startsWith('sparkPipeline.'));
  assertion.ok(section, 'the SPARK orchestration policy must be in the assembled system prompt');
  for (const pattern of [/SPARK-style/i, /idea generation/i, /duplicate/i, /creativity/i, /three attempts/i, /verification/i, /does not replace the native agent loop/i]) {
    assertion.match(section.text, pattern, `the orchestration policy must explain ${pattern}`);
  }

  const defaults = service.buildGenerationSchedule();
  assertion.equal(defaults.length, 64);
  assertion.equal(defaults[0].cellTypeGroupId, 'exactly-1');
  assertion.equal(defaults[63].cellTypeMax, 7);

  const duplicate = service.detectDuplicate('lymphocyte density in tumor core', [ideaA]);
  assertion.equal(duplicate.duplicate, true);
  assertion.equal(duplicate.bestScore, 10);
  assertion.equal(service.detectDuplicate('eosinophil bridging distance', [ideaA]).duplicate, false);

  const verifiedOnly = service.verifyParameters([
    { name: 'good', values: [1, 2, 3] },
    { name: 'bad', values: [0, 0, 0, 0, 0, 1] },
  ]);
  assertion.deepEqual(verifiedOnly.verified.map((p) => p.name), ['good']);
  assertion.deepEqual(verifiedOnly.excluded.map((p) => p.name), ['bad']);
  let rejectedBadInput = false;
  try {
    service.verifyParameters('not-an-array');
  } catch (error) {
    rejectedBadInput = error instanceof TypeError;
  }
  assertion.equal(rejectedBadInput, true);

  const pipeline = await service.runPipeline(
    { taskDescription: 'runtime check task', parameters: [{ name: 'good', values: [1, 2, 3] }] },
    {
      generateIdeas: async ({ cycle }) => (cycle.globalCycle === 0 ? [ideaA, { title: 'incomplete' }] : []),
      refineIdea: async (idea) => ({ steps: [idea.title] }),
      codeRunner: async () => ({ ok: false, code: 'x', stdout: 'NameError', elapsedMs: 10 }),
      reviewer: () => ({ code: 'revised' }),
    },
    {
      schedule: { cellTypeGroups: [{ id: 'one', min: 1, max: 1 }], creativityLevels: ['basic'], ideasPerCycle: 1, cyclesPerLevel: 1 },
      maxCodeAttempts: 2,
    },
  );
  assertion.deepEqual(pipeline.stats, { cycles: 1, rawIdeas: 1, rejected: 1, duplicates: 0, coded: 0, failed: 1 });
  assertion.deepEqual(pipeline.coded[0].attempts.map((a) => a.attempt), [1, 2]);
  assertion.deepEqual(pipeline.verified.map((p) => p.name), ['good']);

  const definitions = ctx.tools.definitions();
  const projections = definitions.length > 0 ? [] : (typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas() : []);
  const driver = [...definitions, ...projections].find((definition) => /spark/i.test(String(definition.name)));
  assertion.ok(driver, 'the plugin must register a model-visible spark driver tool');
  assertion.equal(typeof driver.parameters, 'object');
  assertion.ok(driver.parameters.properties && driver.parameters.properties.taskDescription, 'the driver must accept a task description');

  const execution = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'spark-runtime-check',
      name: driver.name,
      arguments: JSON.stringify({
        taskDescription: 'runtime check: verify prognostic tissue parameters',
        ideas: [ideaA, ideaD],
        parameters: [
          { name: 'good', values: [1, 2, 3] },
          { name: 'bad', values: [0, 0, 0, 0, 0, 1] },
        ],
        cycles: 2,
      }),
    }],
    signal: new AbortController().signal,
  });
  const first = execution.results[0];
  assertion.equal(first.result.isError, false, 'the spark driver execution must succeed');
  const text = first.result.content.map((block) => block.text ?? '').join('\n');
  assertion.match(text, /idea generation/i);
  assertion.match(text, /parameter verification/i);
  assertion.match(text, /(executed|attempts|stdout|exitCode)/i);
  assertion.deepEqual(first.result.value.verified.map((p) => p.name), ['good']);
  assertion.deepEqual(first.result.value.excluded.map((p) => p.name), ['bad']);
  assertion.equal(first.result.value.stats.cycles, 2);
  assertion.equal(first.result.value.stats.rawIdeas, 2);
  assertion.equal(first.result.value.stats.coded + first.result.value.stats.failed, 2);
  assertion.equal(first.result.value.executed.length >= 2, true);
  assertion.equal(first.result.value.executed.every((entry) => entry.tool === 'bash'), true);
}