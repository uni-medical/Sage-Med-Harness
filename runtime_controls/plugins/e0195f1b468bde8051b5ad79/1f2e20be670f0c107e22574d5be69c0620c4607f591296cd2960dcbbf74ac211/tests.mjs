// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, name, inject, __test__ } from './index.mjs';

const {
  createOrchestrator,
  createTaskRegistry,
  createDataPipe,
  selectStrategy,
  scoreStrategy,
  buildPlannerPrompt,
  isSufficient,
  validateStrategy,
  validateStep,
  normalizeTaskSpec,
  MAX_STRATEGIES,
  MAX_ROUNDS,
  SECTION_NAME,
  PREFIX
} = __test__;

test('plugin exports name, inject, apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('normalizeTaskSpec rejects invalid input', () => {
  assert.throws(() => normalizeTaskSpec(null), TypeError);
  assert.throws(() => normalizeTaskSpec({}), TypeError);
  assert.throws(() => normalizeTaskSpec({ name: 'a' }), TypeError);
  assert.throws(() => normalizeTaskSpec({ name: '', run: () => 1 }), TypeError);
});

test('normalizeTaskSpec accepts valid spec', () => {
  const spec = normalizeTaskSpec({ name: 't1', run: () => 1, description: 'd', returnsIntermediate: true });
  assert.equal(spec.name, 't1');
  assert.equal(spec.description, 'd');
  assert.equal(spec.returnsIntermediate, true);
});

test('task registry rejects duplicates', () => {
  const reg = createTaskRegistry([{ name: 'a', run: () => 1 }]);
  assert.throws(() => reg.register({ name: 'a', run: () => 2 }), /duplicate/);
  assert.equal(reg.size(), 1);
});

test('data pipe generates unique keys', () => {
  const dp = createDataPipe();
  const k1 = dp.put('t', 1);
  const k2 = dp.put('t', 2);
  assert.notEqual(k1, k2);
  assert.equal(dp.get(k1), 1);
  assert.equal(dp.get(k2), 2);
  assert.equal(dp.size(), 2);
  assert.equal(dp.has(k1), true);
  assert.equal(dp.has('nope'), false);
});

test('validateStep rejects bad input', () => {
  assert.throws(() => validateStep(null), TypeError);
  assert.throws(() => validateStep({}), TypeError);
  assert.throws(() => validateStep({ task: 'a', input: [] }), TypeError);
  assert.deepEqual(validateStep({ task: 'a' }), { task: 'a', input: {} });
});

test('validateStrategy rejects empty steps', () => {
  assert.throws(() => validateStrategy({ id: 's', steps: [] }), TypeError);
  assert.throws(() => validateStrategy({ id: '', steps: [{ task: 'a' }] }), TypeError);
});

test('scoreStrategy penalizes unknown tasks', () => {
  const reg = createTaskRegistry([{ name: 'a', run: () => 1 }]);
  const good = validateStrategy({ id: 'g', steps: [{ task: 'a' }] });
  const bad = validateStrategy({ id: 'b', steps: [{ task: 'zzz' }] });
  assert.ok(scoreStrategy(good, reg) > scoreStrategy(bad, reg));
});

test('selectStrategy picks highest score', () => {
  const reg = createTaskRegistry([{ name: 'a', run: () => 1 }, { name: 'b', run: () => 2 }]);
  const res = selectStrategy([
    { id: 's1', steps: [{ task: 'a' }], pros: [], cons: ['x'] },
    { id: 's2', steps: [{ task: 'a' }, { task: 'b' }], pros: ['p'], cons: [] }
  ], reg);
  assert.equal(res.selected.id, 's2');
  assert.equal(res.candidates.length, 2);
});

test('selectStrategy rejects empty array', () => {
  const reg = createTaskRegistry([]);
  assert.throws(() => selectStrategy([], reg), TypeError);
});

test('selectStrategy enforces the declared three-candidate limit', () => {
  const reg = createTaskRegistry([{ name: 'a', run: () => 1 }]);
  const four = [
    { id: 's1', steps: [{ task: 'a' }] },
    { id: 's2', steps: [{ task: 'a' }] },
    { id: 's3', steps: [{ task: 'a' }] },
    { id: 's4', steps: [{ task: 'a' }] }
  ];
  assert.throws(() => selectStrategy(four, reg), /at most 3/);
  assert.equal(selectStrategy(four.slice(0, MAX_STRATEGIES), reg).candidates.length, MAX_STRATEGIES);
});

test('orchestrator plan rejects more than three candidate strategies', () => {
  const orch = createOrchestrator({ tasks: [{ name: 'a', run: () => 1 }] });
  orch.setQuery('cap-plan');
  assert.throws(() => orch.plan([
    { id: 's1', steps: [{ task: 'a' }] },
    { id: 's2', steps: [{ task: 'a' }] },
    { id: 's3', steps: [{ task: 'a' }] },
    { id: 's4', steps: [{ task: 'a' }] }
  ]), /at most 3/);
});

test('buildPlannerPrompt includes query and tasks', () => {
  const p = buildPlannerPrompt({ query: 'q1', availableTasks: [{ name: 'a', description: 'd' }], history: [], dataKeys: [] });
  assert.ok(p.includes('QUERY: q1'));
  assert.ok(p.includes('- a: d'));
  assert.ok(p.includes('INSTRUCTION'));
});

test('buildPlannerPrompt rejects missing query', () => {
  assert.throws(() => buildPlannerPrompt({}), TypeError);
});

test('isSufficient respects explicit flag and round cap', () => {
  assert.equal(isSufficient({ sufficient: true }), true);
  assert.equal(isSufficient({ sufficient: false, history: [{ task: 'a' }], round: 99 }), false);
  assert.equal(isSufficient({ history: [{ task: 'a' }], round: MAX_ROUNDS }), true);
  assert.equal(isSufficient({ history: [], round: 0 }), false);
});

test('orchestrator executes strategy and records history', async () => {
  const orch = createOrchestrator({
    tasks: [
      { name: 'add', run: ({ input }) => input.a + input.b },
      { name: 'store', run: ({ input }) => input.v, returnsIntermediate: true }
    ]
  });
  orch.setQuery('compute', { x: 1 });
  const res = await orch.execute({ id: 's', steps: [{ task: 'add', input: { a: 2, b: 3 } }, { task: 'store', input: { v: 9 } }] });
  assert.equal(res[0].output, 5);
  assert.ok(res[1].dataKey);
  const snap = orch.snapshot();
  assert.equal(snap.round, 1);
  assert.equal(snap.history.length, 2);
  assert.equal(snap.dataKeys.length, 1);
});

test('orchestrator records task errors without throwing', async () => {
  const orch = createOrchestrator({ tasks: [{ name: 'boom', run: () => { throw new Error('bad'); } }] });
  orch.setQuery('q');
  const res = await orch.execute({ id: 's', steps: [{ task: 'boom' }, { task: 'missing' }] });
  assert.equal(res[0].error, 'bad');
  assert.equal(res[1].error, 'unknown task');
});

test('orchestrator setQuery rejects empty query', () => {
  const orch = createOrchestrator({});
  assert.throws(() => orch.setQuery(''), TypeError);
});

test('orchestrator prompt reflects data pipe keys', async () => {
  const orch = createOrchestrator({ tasks: [{ name: 's', run: () => 1, returnsIntermediate: true }] });
  orch.setQuery('q');
  await orch.execute({ id: 'x', steps: [{ task: 's' }] });
  const p = orch.prompt();
  assert.ok(p.includes('DATA PIPE KEYS:'));
  assert.ok(p.includes('dp_1_s'));
});

test('fresh query keeps the automatic round cap reachable until an explicit decision', async () => {
  const orch = createOrchestrator({ tasks: [{ name: 'a', run: ({ input }) => input.v }] });
  orch.setQuery('cap-query');
  assert.equal(orch.isSufficient(), false);
  assert.equal(orch.snapshot().sufficient, false);
  for (let i = 0; i < MAX_ROUNDS; i += 1) {
    await orch.execute({ id: 'cap-' + i, steps: [{ task: 'a', input: { v: i } }] });
  }
  const snap = orch.snapshot();
  assert.equal(snap.round, MAX_ROUNDS);
  assert.equal(snap.history.length, MAX_ROUNDS);
  assert.equal(orch.isSufficient(), true);
  assert.equal(snap.sufficient, true);

  // Explicit decisions override the cap in both directions.
  assert.equal(orch.markSufficient(false), false);
  assert.equal(orch.isSufficient(), false);
  assert.equal(orch.snapshot().sufficient, false);
  assert.equal(orch.markSufficient(true), true);
  assert.equal(orch.isSufficient(), true);

  // A new query clears the explicit decision and re-arms the cap.
  orch.setQuery('cap-query-2');
  assert.equal(orch.isSufficient(), false);
});

test('apply registers prefixed service and prompt section', () => {
  const provided = {};
  const sections = [];
  const ctx = {
    systemPrompt: { section: (s) => sections.push(s) },
    provide: (k, v) => { provided[k] = v; }
  };
  const orch = apply(ctx, { tasks: [{ name: 'a', run: () => 1 }] });
  assert.ok(provided[PREFIX]);
  assert.equal(provided[PREFIX], orch);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION_NAME);
  assert.ok(SECTION_NAME.startsWith(PREFIX));
  assert.equal(typeof sections[0].text, 'function');
});

test('apply is idempotent on an already installed context', () => {
  const store = {};
  const provided = {};
  const sections = [];
  const ctx = {
    systemPrompt: { section: (s) => sections.push(s) },
    provide: (k, v) => { provided[k] = v; store[k] = v; },
    get: (k) => store[k],
    reflect: { get: (k) => store[k] }
  };
  const first = apply(ctx, { tasks: [{ name: 'a', run: () => 1 }] });
  const second = apply(ctx, { tasks: [{ name: 'b', run: () => 2 }] });
  assert.equal(first, second, 'a second apply must reuse the installed service');
  assert.equal(sections.length, 1, 'the prompt section must be registered exactly once');
  assert.deepEqual(first.listTasks().map((t) => t.name), ['a']);
});

test('prompt section text updates after state change', async () => {
  const sections = [];
  const ctx = { systemPrompt: { section: (s) => sections.push(s) }, provide: () => {} };
  const orch = apply(ctx, { tasks: [{ name: 'a', run: () => 1 }] });
  const before = sections[0].text();
  orch.setQuery('hello');
  await orch.execute({ id: 's', steps: [{ task: 'a' }] });
  const after = sections[0].text();
  assert.notEqual(before, after);
  assert.ok(after.includes('query=hello'));
  assert.ok(after.includes('round=1'));
});

test('MAX_STRATEGIES is 3 per paper', () => {
  assert.equal(MAX_STRATEGIES, 3);
});

/**
 * Behavior of the service that the host already installed through apply().
 * It never applies the plugin again and never fabricates a context.
 */
export async function runtimeCheck(ctx, assertFn) {
  const assert = assertFn || verifyAssert;
  function verifyAssert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

  assert.ok(ctx && typeof ctx === 'object', 'ctx required');

  const present = (value) => typeof value === 'function' ? value : null;
  const readService = () => {
    if (ctx.reflect && present(ctx.reflect.get)) return ctx.reflect.get(PREFIX);
    if (present(ctx.get)) return ctx.get(PREFIX);
    return undefined;
  };
  const orch = readService();
  assert.ok(orch && typeof orch === 'object', 'installed service ' + PREFIX + ' must be readable from the host context');
  for (const method of ['registerTask', 'listTasks', 'setQuery', 'plan', 'execute', 'prompt', 'snapshot', 'markSufficient', 'isSufficient']) {
    assert.equal(typeof orch[method], 'function', 'service.' + method + ' must be callable');
  }
  assert.ok(orch.dataPipe && typeof orch.dataPipe.get === 'function' && typeof orch.dataPipe.has === 'function');

  const assemble = async () => {
    assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'systemPrompt.assemble required');
    const assembled = await ctx.systemPrompt.assemble({});
    const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
    const mine = sections.filter((s) => s && s.name === SECTION_NAME);
    assert.equal(mine.length, 1, 'exactly one ' + SECTION_NAME + ' section must be assembled');
    assert.equal(typeof mine[0].text, 'string');
    return mine[0].text;
  };

  const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const echoTask = 'rc_echo_' + suffix;
  const stashTask = 'rc_stash_' + suffix;
  const query = 'runtime-check-query-' + suffix;
  const metadata = { tag: 'rc', detail: suffix };
  const seen = { order: [] };

  assert.equal(orch.registerTask({
    name: echoTask,
    description: 'inline echo task',
    run: ({ input, query: q, metadata: m, dataPipe }) => {
      seen.query = q;
      seen.metadata = m;
      seen.pipe = dataPipe;
      seen.order.push(echoTask);
      return { echoed: input.value };
    }
  }), echoTask, 'registerTask must return the task name');

  assert.equal(orch.registerTask({
    name: stashTask,
    description: 'intermediate task stored in the data pipe',
    returnsIntermediate: true,
    run: ({ input }) => {
      seen.order.push(stashTask);
      return input.value;
    }
  }), stashTask, 'registerTask must return the intermediate task name');

  const listed = orch.listTasks();
  assert.ok(listed.some((t) => t.name === echoTask), 'echo task must be listed');
  assert.equal(listed.find((t) => t.name === stashTask).returnsIntermediate, true);

  orch.setQuery(query, metadata);
  const planningPrompt = orch.prompt();
  assert.ok(planningPrompt.includes('QUERY: ' + query));
  assert.ok(planningPrompt.includes(echoTask) && planningPrompt.includes(stashTask));
  assert.ok(planningPrompt.includes('3 strategies'));
  assert.ok(planningPrompt.includes('pros and cons'));

  // Independent arithmetic: s1 = 0, s2 = 2, s3 = 1 - 100 = -99.
  const strategies = [
    { id: 's1', steps: [{ task: echoTask }, { task: echoTask }], pros: [], cons: [] },
    { id: 's2', steps: [{ task: echoTask, input: { value: 7 } }], pros: ['fast'], cons: [] },
    { id: 's3', steps: [{ task: stashTask }, { task: 'rc_missing_' + suffix }], pros: [], cons: [] }
  ];
  const selection = orch.plan(strategies);
  assert.equal(selection.candidates.length, 3);
  const scores = Object.fromEntries(selection.candidates.map((c) => [c.id, c.score]));
  assert.deepEqual(scores, { s1: 0, s2: 2, s3: -99 });
  assert.equal(selection.selected.id, 's2');
  assert.equal(selection.score, 2);

  const executed = await orch.execute(selection.selected);
  assert.equal(executed.length, 1);
  assert.deepEqual(executed[0].output, { echoed: 7 });
  assert.equal(seen.query, query);
  assert.deepEqual(seen.metadata, metadata);

  const stashOne = await orch.execute({ id: 'stash-1', steps: [{ task: stashTask, input: { value: 'payload-one-' + suffix } }] });
  const stashTwo = await orch.execute({ id: 'stash-2', steps: [{ task: stashTask, input: { value: 'payload-two-' + suffix } }] });
  const keyOne = stashOne[0].dataKey;
  const keyTwo = stashTwo[0].dataKey;
  assert.equal(typeof keyOne, 'string');
  assert.equal(typeof keyTwo, 'string');
  assert.notEqual(keyOne, keyTwo);
  assert.equal(orch.dataPipe.get(keyOne), 'payload-one-' + suffix);
  assert.equal(orch.dataPipe.get(keyTwo), 'payload-two-' + suffix);
  assert.equal(orch.dataPipe.has(keyOne), true);
  assert.deepEqual(seen.order, [echoTask, stashTask, stashTask], 'tasks must run in plan order');

  const snap = orch.snapshot();
  assert.equal(snap.round, 3, 'three execute() rounds must be counted');
  assert.equal(snap.history.length, 3, 'history must record every executed step');
  assert.equal(snap.dataKeys.length, 2);

  const afterExecutePrompt = orch.prompt();
  assert.ok(afterExecutePrompt.includes('EXECUTED STEPS:'));
  assert.ok(afterExecutePrompt.includes('DATA PIPE KEYS:'));
  assert.ok(afterExecutePrompt.includes(keyOne) && afterExecutePrompt.includes(keyTwo));

  const text = await assemble();
  assert.ok(text.includes('[openCHA orchestrator]'));
  assert.ok(text.includes('query=' + query));
  assert.ok(text.includes('round=3'));
  assert.ok(text.includes('dataPipeKeys=') && text.includes(keyOne) && text.includes(keyTwo));
  assert.ok(text.includes('history=') && text.includes(echoTask) && text.includes(stashTask));
  assert.ok(text.includes('sufficient=false'));

  let rejected = false;
  try { orch.setQuery(''); } catch (err) { rejected = true; }
  assert.ok(rejected, 'empty query must be rejected');

  let emptySteps = false;
  try { await orch.execute({ id: 'bad', steps: [] }); } catch (err) { emptySteps = true; }
  assert.ok(emptySteps, 'empty strategy steps must be rejected');

  let emptyPlan = false;
  try { orch.plan([]); } catch (err) { emptyPlan = true; }
  assert.ok(emptyPlan, 'empty strategy list must be rejected');

  let duplicate = false;
  try { orch.registerTask({ name: echoTask, run: () => 1 }); } catch (err) { duplicate = true; }
  assert.ok(duplicate, 'duplicate task names must be rejected');

  let overCap = false;
  try {
    orch.plan([
      ...strategies,
      { id: 's4', steps: [{ task: echoTask }] }
    ]);
  } catch (err) { overCap = true; }
  assert.ok(overCap, 'more than ' + MAX_STRATEGIES + ' candidate strategies must be rejected');

  const unknown = await orch.execute({ id: 'unknown', steps: [{ task: 'rc_unknown_' + suffix }] });
  assert.equal(unknown[0].error, 'unknown task');

  const boomTask = 'rc_boom_' + suffix;
  orch.registerTask({ name: boomTask, run: () => { throw new Error('boom'); } });
  const threw = await orch.execute({ id: 'boom', steps: [{ task: boomTask }] });
  assert.equal(threw[0].error, 'boom');

  assert.equal(orch.markSufficient(true), true);
  assert.equal(orch.isSufficient(), true);
  assert.ok((await assemble()).includes('sufficient=true'));
  assert.equal(orch.markSufficient(false), false);
  assert.equal(orch.isSufficient(), false);

  // Automatic stop from a fresh query with no explicit decision.
  const capQuery = 'cap-' + suffix;
  orch.setQuery(capQuery);
  assert.equal(orch.isSufficient(), false, 'fresh query must start insufficient');
  for (let i = 0; i < MAX_ROUNDS; i += 1) {
    const res = await orch.execute({ id: 'cap-' + i, steps: [{ task: echoTask, input: { value: i } }] });
    assert.equal(res.length, 1);
  }
  const capSnap = orch.snapshot();
  assert.equal(capSnap.round, MAX_ROUNDS);
  assert.equal(capSnap.history.length, MAX_ROUNDS);
  assert.equal(orch.isSufficient(), true, MAX_ROUNDS + ' rounds without a decision must terminate planning');
  assert.equal(capSnap.sufficient, true);
  assert.equal(orch.markSufficient(false), false);
  assert.equal(orch.isSufficient(), false, 'explicit false must override the round cap');

  const capText = await assemble();
  assert.ok(capText.includes('round=' + MAX_ROUNDS));
  assert.ok(capText.includes('sufficient=false'));

  return { ok: true, sectionName: SECTION_NAME, round: capSnap.round, dataKeys: [keyOne, keyTwo] };
}