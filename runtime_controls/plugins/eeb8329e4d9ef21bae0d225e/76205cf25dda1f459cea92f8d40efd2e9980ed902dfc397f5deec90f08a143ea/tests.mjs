// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_STEPS,
  FINISH_ACTION,
  SERVICE_KEY,
  SECTION_NAME,
  TOOL_NAME,
  createLoopState,
  selectAction,
  recordResult,
  isFinished,
  summarizeMemory,
  renderLoopContext,
  relativeActionName,
  resolveActionName,
  createLoopService,
  createLoopStepTool,
  apply,
} from './index.mjs';

const POOL = ['predict', 'reflect', 'refine'];

function freshState(overrides = {}) {
  return createLoopState({ phenotype: 'Translation', actionPool: POOL, ...overrides });
}

test('createLoopState defaults maxSteps to 20 and appends finish', () => {
  const s = freshState();
  assert.equal(s.maxSteps, DEFAULT_MAX_STEPS);
  assert.equal(s.maxSteps, 20);
  assert.equal(s.stepIndex, 0);
  assert.equal(s.finished, false);
  assert.deepEqual(s.memory, []);
  assert.ok(s.actionPool.some((a) => a.name === FINISH_ACTION));
});

test('createLoopState rejects empty phenotype', () => {
  assert.throws(() => createLoopState({ phenotype: '', actionPool: POOL }), /phenotype/);
});

test('createLoopState rejects empty action pool', () => {
  assert.throws(() => createLoopState({ phenotype: 'X', actionPool: [] }), /actionPool/);
});

test('createLoopState rejects non-positive maxSteps', () => {
  assert.throws(() => createLoopState({ phenotype: 'X', actionPool: POOL, maxSteps: 0 }), /maxSteps/);
  assert.throws(() => createLoopState({ phenotype: 'X', actionPool: POOL, maxSteps: 2.5 }), /maxSteps/);
});

test('createLoopState rejects duplicate action names', () => {
  assert.throws(() => createLoopState({ phenotype: 'X', actionPool: ['a', 'a'] }), /duplicate/);
});

test('selectAction returns current step index and action', () => {
  const s = freshState();
  const sel = selectAction(s, 'predict');
  assert.equal(sel.stepIndex, 0);
  assert.equal(sel.action.name, 'predict');
});

test('selectAction rejects unknown action', () => {
  const s = freshState();
  assert.throws(() => selectAction(s, 'nope'), /unknown action/);
});

test('recordResult appends memory and advances step', () => {
  const s = freshState();
  recordResult(s, 'predict', { genes: ['A'] });
  assert.equal(s.stepIndex, 1);
  assert.equal(s.memory.length, 1);
  assert.equal(s.memory[0].action, 'predict');
  assert.deepEqual(s.memory[0].result, { genes: ['A'] });
});

test('recordResult rejects unknown action', () => {
  const s = freshState();
  assert.throws(() => recordResult(s, 'nope', null), /unknown action/);
});

test('finish action terminates loop and stores final prediction', () => {
  const s = freshState();
  recordResult(s, 'predict', { genes: ['A'] });
  recordResult(s, FINISH_ACTION, { genes: ['A', 'B'] });
  assert.equal(isFinished(s), true);
  assert.equal(s.finishReason, 'finish-action');
  assert.deepEqual(s.finalPrediction, { genes: ['A', 'B'] });
});

test('step limit terminates loop', () => {
  const s = freshState({ maxSteps: 2 });
  recordResult(s, 'predict', null);
  assert.equal(isFinished(s), false);
  recordResult(s, 'reflect', null);
  assert.equal(isFinished(s), true);
  assert.equal(s.finishReason, 'step-limit');
});

test('selectAction after finish throws', () => {
  const s = freshState({ maxSteps: 1 });
  recordResult(s, 'predict', null);
  assert.throws(() => selectAction(s, 'reflect'), /finished/);
});

test('recordResult after finish throws', () => {
  const s = freshState({ maxSteps: 1 });
  recordResult(s, 'predict', null);
  assert.throws(() => recordResult(s, 'reflect', null), /finished/);
});

test('summarizeMemory reports totals and recent tail', () => {
  const s = freshState({ maxSteps: 5 });
  recordResult(s, 'predict', null);
  recordResult(s, 'reflect', null);
  recordResult(s, 'refine', null);
  const sum = summarizeMemory(s, 2);
  assert.equal(sum.total, 3);
  assert.equal(sum.remainingSteps, 2);
  assert.deepEqual(sum.recent.map((r) => r.action), ['reflect', 'refine']);
});

test('summarizeMemory rejects negative limit', () => {
  const s = freshState();
  assert.throws(() => summarizeMemory(s, -1), /limit/);
});

test('renderLoopContext includes phenotype, step and actions', () => {
  const s = freshState();
  recordResult(s, 'predict', null);
  const text = renderLoopContext(s);
  assert.match(text, /Phenotype: Translation/);
  assert.match(text, /Step: 1\/20/);
  assert.match(text, /Available actions: predict, reflect, refine, finish/);
});

test('renderLoopContext keeps one phenotype occurrence when action ids embed it', () => {
  const phenotype = 'phenotype-9f1c';
  const s = createLoopState({
    phenotype,
    actionPool: [`${phenotype}-predict`, `${phenotype}-reflect`],
    maxSteps: 3,
  });
  recordResult(s, `${phenotype}-predict`, null);
  const text = renderLoopContext(s);
  assert.equal(text.split(phenotype).length - 1, 1, 'phenotype must appear exactly once');
  assert.match(text, /Step: 1\/3/);
  assert.match(text, /Remaining steps: 2/);
  assert.match(text, /Available actions: -predict, -reflect, finish/);
  assert.match(text, new RegExp(`${phenotype}-predict`), 'recorded actions keep the exact id');
  assert.doesNotMatch(text, /Phenotype:/, 'header is redundant when the block already names the phenotype');
  assert.equal(relativeActionName(phenotype, `${phenotype}-reflect`), '-reflect');
  assert.equal(relativeActionName(phenotype, FINISH_ACTION), FINISH_ACTION);
});

test('resolveActionName maps relative and bare ids onto pool names', () => {
  const phenotype = 'phenotype-2ab7';
  const s = createLoopState({ phenotype, actionPool: [`${phenotype}-predict`, `${phenotype}-reflect`] });
  assert.equal(resolveActionName(s, `${phenotype}-predict`), `${phenotype}-predict`);
  assert.equal(resolveActionName(s, '-reflect'), `${phenotype}-reflect`);
  assert.equal(resolveActionName(s, 'reflect'), `${phenotype}-reflect`);
  assert.equal(resolveActionName(s, 'nope'), 'nope');
});

test('createLoopStepTool accepts a phenotype-relative action id', async () => {
  const phenotype = 'phenotype-77c1';
  const svc = createLoopService({ maxSteps: 2 });
  const tool = createLoopStepTool(svc);
  svc.start({ phenotype, actionPool: [`${phenotype}-predict`] });
  const value = await tool.execute({ action: '-predict' }, { signal: new AbortController().signal });
  assert.equal(value.action, `${phenotype}-predict`);
  assert.equal(value.stepIndex, 1);
  assert.equal(value.phenotype, phenotype);
});

test('createLoopService tracks rounds independently', () => {
  const svc = createLoopService({ maxSteps: 3 });
  const a = svc.start({ phenotype: 'A', actionPool: POOL, round: 0 });
  const b = svc.start({ phenotype: 'B', actionPool: POOL, round: 1 });
  svc.record(a, 'predict', null);
  assert.equal(svc.get(0).stepIndex, 1);
  assert.equal(svc.get(1).stepIndex, 0);
  assert.equal(svc.get(2), null);
  assert.equal(svc.clear(0), true);
  assert.equal(svc.get(0), null);
});

test('createLoopService.list exposes only the live round', () => {
  const svc = createLoopService({ maxSteps: 3 });
  const a = svc.start({ phenotype: 'A', actionPool: POOL, round: 0 });
  assert.deepEqual(svc.list().map((s) => s.round), [0]);
  const b = svc.start({ phenotype: 'B', actionPool: POOL, round: 1, maxSteps: 2 });
  assert.deepEqual(svc.list().map((s) => s.round), [1]);
  svc.record(b, FINISH_ACTION, { genes: ['B'] });
  assert.deepEqual(svc.list().map((s) => s.round), [0], 'falls back to the newest unfinished round');
  svc.record(a, FINISH_ACTION, null);
  assert.deepEqual(svc.list().map((s) => s.round), [1], 'keeps the most recently started round visible when all rounds finished');
  svc.clear(1);
  assert.deepEqual(svc.list().map((s) => s.round), [0]);
  svc.clear(0);
  assert.deepEqual(svc.list(), []);
});

test('createLoopService.start replaces an existing round and makes it current', () => {
  const svc = createLoopService({ maxSteps: 5 });
  svc.start({ phenotype: 'A', actionPool: POOL, round: 0 });
  svc.start({ phenotype: 'A2', actionPool: POOL, round: 0 });
  const states = svc.list();
  assert.equal(states.length, 1);
  assert.equal(states[0].phenotype, 'A2');
});

test('createLoopStepTool advances exactly one recorded step', async () => {
  const svc = createLoopService({ maxSteps: 3 });
  const tool = createLoopStepTool(svc);
  const state = svc.start({ phenotype: 'Translation', actionPool: POOL });
  const value = await tool.execute(
    { action: 'predict', result: { genes: ['A'] } },
    { signal: new AbortController().signal },
  );
  assert.equal(value.round, 0);
  assert.equal(value.stepIndex, 1);
  assert.equal(value.maxSteps, 3);
  assert.equal(value.remainingSteps, 2);
  assert.equal(value.memoryCount, 1);
  assert.equal(value.finished, false);
  assert.equal(state.memory[0].action, 'predict');
  assert.match(value.context, /Step: 1\/3/);
  const done = await tool.execute(
    { action: FINISH_ACTION, result: { genes: ['A', 'B'] } },
    { signal: new AbortController().signal },
  );
  assert.equal(done.finished, true);
  assert.equal(done.finishReason, 'finish-action');
  assert.deepEqual(done.finalPrediction, { genes: ['A', 'B'] });
});

test('createLoopStepTool rejects unknown actions and steps after termination', async () => {
  const svc = createLoopService({ maxSteps: 3 });
  const tool = createLoopStepTool(svc);
  const state = svc.start({ phenotype: 'X', actionPool: POOL });
  await assert.rejects(
    () => tool.execute({ action: 'nope' }, { signal: new AbortController().signal }),
    /unknown action/,
  );
  assert.equal(state.stepIndex, 0);
  svc.record(state, FINISH_ACTION, null);
  await assert.rejects(
    () => tool.execute({ action: 'predict' }, { signal: new AbortController().signal }),
    /finished/,
  );
});

function fakeCtx() {
  const provided = new Map();
  const registeredTools = [];
  const sections = [];
  return {
    provided,
    registeredTools,
    sections,
    provide(key, value) {
      provided.set(key, value);
    },
    tools: {
      register(definition) {
        registeredTools.push(definition);
        return () => {};
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section);
        return () => {};
      },
    },
  };
}

test('apply provides the service, registers the driving tool and renders live state', () => {
  const ctx = fakeCtx();
  apply(ctx, {});
  const service = ctx.provided.get(SERVICE_KEY);
  assert.ok(service, 'apply must provide the loop service');
  assert.equal(ctx.registeredTools.length, 1);
  assert.equal(ctx.registeredTools[0].name, TOOL_NAME);
  assert.equal(ctx.sections.length, 1);
  assert.equal(ctx.sections[0].name, SECTION_NAME);
  assert.equal(ctx.sections[0].text(), '');
  service.start({ phenotype: 'Translation', actionPool: POOL, maxSteps: 3 });
  const text = ctx.sections[0].text();
  assert.match(text, /Phenotype: Translation/);
  assert.match(text, /Step: 0\/3/);
  assert.match(text, /Remaining steps: 3/);
  assert.match(text, /Available actions:.*finish/);
  assert.match(text, new RegExp(TOOL_NAME));
});

test('apply section renders only the live round while finished rounds exist', () => {
  const ctx = fakeCtx();
  apply(ctx, {});
  const service = ctx.provided.get(SERVICE_KEY);
  const live = service.start({ phenotype: 'Translation', actionPool: POOL, round: 0, maxSteps: 3 });
  service.record(live, 'predict', null);
  const limited = service.start({ phenotype: 'Limited', actionPool: POOL, round: 1, maxSteps: 1 });
  service.record(limited, 'predict', null);
  const finishing = service.start({ phenotype: 'Finishing', actionPool: POOL, round: 2, maxSteps: 4 });
  service.record(finishing, FINISH_ACTION, { genes: ['B'] });
  const text = ctx.sections[0].text();
  assert.match(text, /Phenotype: Translation/);
  assert.match(text, /Step: 1\/3/);
  assert.match(text, /Remaining steps: 2/);
  assert.doesNotMatch(text, /Phenotype: Limited/);
  assert.doesNotMatch(text, /Phenotype: Finishing/);
  service.record(live, 'reflect', null);
  const after = ctx.sections[0].text();
  assert.match(after, /Step: 2\/3/);
  assert.match(after, /Remaining steps: 1/);
  assert.match(after, /Recorded action-result pairs: 2/);
});

function toolText(result) {
  return (result?.content || [])
    .map((block) => (typeof block?.text === 'string' ? block.text : ''))
    .join('\n');
}

let dispatchSeq = 0;

async function dispatchTool(ctx, name, args) {
  dispatchSeq += 1;
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: `perturbo-self-check-${dispatchSeq}`,
        name,
        arguments: JSON.stringify(args),
      },
    ],
    signal: new AbortController().signal,
  });
  const result = batch?.results?.[0]?.result;
  assert.ok(result, 'tool dispatch must return a result');
  return result;
}

async function assembleSection(ctx, assert) {
  const assembled = await ctx.systemPrompt.assemble({});
  const section = (assembled.sections || []).find((s) => s.name === SECTION_NAME);
  assert.ok(section, `${SECTION_NAME} section must be present in the assembled prompt`);
  assert.equal(typeof section.text, 'string');
  return section.text;
}

export async function runtimeCheck(ctx, assert) {
  const service = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : ctx.get(SERVICE_KEY);
  assert.ok(service, 'perturbo:loop service must be provided');

  const round = 900 + Math.floor(Math.random() * 1000);
  const phenotype = `Translation-${round}`;
  const state = service.start({ phenotype, actionPool: ['predict', 'reflect'], round, maxSteps: 3 });
  try {
    const initial = await assembleSection(ctx, assert);
    assert.match(initial, new RegExp(`Phenotype: ${phenotype}`));
    assert.match(initial, /Step: 0\/3/);
    assert.match(initial, /Remaining steps: 3/);
    assert.match(initial, /Available actions:.*finish/);

    const schemas = ctx.tools.schemas();
    assert.ok(
      schemas.some((schema) => schema.name === TOOL_NAME),
      `${TOOL_NAME} must be a model-visible tool`,
    );

    const step = await dispatchTool(ctx, TOOL_NAME, { action: 'predict', result: { genes: ['RPL34'] } });
    assert.equal(step.isError, false);
    assert.equal(step.value.stepIndex, 1);
    assert.equal(step.value.remainingSteps, 2);
    assert.match(step.value.context, /Recorded action-result pairs: 1/);

    const afterStep = await assembleSection(ctx, assert);
    assert.match(afterStep, /Step: 1\/3/);
    assert.match(afterStep, /Remaining steps: 2/);
    assert.equal(afterStep.split(phenotype).length - 1, 1, 'phenotype must appear exactly once');

    const unknown = await dispatchTool(ctx, TOOL_NAME, { action: 'nope' });
    assert.equal(unknown.isError, true);
    assert.match(toolText(unknown), /unknown action/);
    assert.equal(state.stepIndex, 1, 'a rejected action must not advance the round');

    const finished = await dispatchTool(ctx, TOOL_NAME, {
      action: FINISH_ACTION,
      result: { genes: ['RPL34', 'EIF4B'] },
    });
    assert.equal(finished.isError, false);
    assert.equal(finished.value.finished, true);
    assert.equal(finished.value.finishReason, 'finish-action');
    assert.deepEqual(finished.value.finalPrediction, { genes: ['RPL34', 'EIF4B'] });

    const blocked = await dispatchTool(ctx, TOOL_NAME, { action: 'reflect' });
    assert.equal(blocked.isError, true);
    assert.match(toolText(blocked), /finished/);

    const afterFinish = await assembleSection(ctx, assert);
    assert.match(afterFinish, /Loop finished \(finish-action\)/);
    assert.match(afterFinish, /Step: 2\/3/);
    assert.equal(afterFinish.split(phenotype).length - 1, 1, 'phenotype must appear exactly once');

    const prefixed = `${phenotype}-loop`;
    service.start({ phenotype: prefixed, actionPool: [`${prefixed}-predict`], round: round + 1, maxSteps: 2 });
    try {
      const relativeStep = await dispatchTool(ctx, TOOL_NAME, { action: '-predict', result: { genes: ['RPL34'] } });
      assert.equal(relativeStep.isError, false, 'relative action ids must resolve against the round phenotype');
      assert.equal(relativeStep.value.action, `${prefixed}-predict`);
      const prefixedText = await assembleSection(ctx, assert);
      assert.equal(prefixedText.split(prefixed).length - 1, 1, 'phenotype must appear exactly once');
      assert.match(prefixedText, new RegExp(`${prefixed}-predict`), 'the exact recorded action id stays visible');
      assert.match(prefixedText, /Available actions: -predict, finish/);
    } finally {
      service.clear(round + 1);
    }
  } finally {
    service.clear(round);
  }
}