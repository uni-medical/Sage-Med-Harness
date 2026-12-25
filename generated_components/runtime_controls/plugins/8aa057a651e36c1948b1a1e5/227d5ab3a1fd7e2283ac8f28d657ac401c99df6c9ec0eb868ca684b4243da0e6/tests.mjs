// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_NAME, EXIT_ACTION, isEarlyExitAction, parseActionEvent, chooseStep, runEarlyExitOrchestration } from './index.mjs';

function sampleActions() {
  return [
    { action: 'tool', tool: 'probe-a', arguments: { n: 1 } },
    { action: EXIT_ACTION },
    { action: 'tool', tool: 'probe-b', arguments: { n: 2 } }
  ];
}

function seedTrajectory() {
  return [{ action: 'tool', tool: 'seed', arguments: {} }];
}

function buildCallbacks(trace) {
  return {
    executeTool: async (toolName, toolArguments, meta) => {
      trace.push({ type: 'tool', tool: toolName, index: meta && meta.index });
      if (toolName === EXIT_ACTION) return { ok: false, error: 'unknown tool ' + toolName };
      return { ok: true, value: { ran: toolName } };
    },
    synthesize: async (pkg) => {
      trace.push({ type: 'answer', trajestory: pkg.trajectory.slice() });
      return { ok: true, value: 'frozen-answer' };
    }
  };
}

test('positive', async () => {
  const trace = [];
  const actions = sampleActions();
  const seed = seedTrajectory();
  const result = await runEarlyExitOrchestration({ actionEvents: actions, trajestory: seed, enableEarlyExit: true }, buildCallbacks(trace));
  assert.equal(result.earlyExitHit, true);
  assert.equal(result.stopIndex, 1);
  assert.deepEqual(result.skipped, [1, 2]);
  assert.equal(result.executed.length, 1);
  assert.equal(result.executed[0].index, 0);
  assert.equal(result.executed[0].tool, 'probe-a');
  assert.equal(result.executed[0].ok, true);
  assert.deepEqual(result.trajectory, [seed[0], actions[0]]);
  assert.deepEqual(trace.map((entry) => entry.type), ['tool', 'answer']);
  assert.deepEqual(trace[1].trajestory, [seed[0], actions[0]]);
  assert.equal(result.answerGeneratorCalled, true);
  assert.equal(result.finalAnswer, 'frozen-answer');
});

test('negative', async () => {
  const trace = [];
  const actions = sampleActions();
  const seed = seedTrajectory();
  const result = await runEarlyExitOrchestration({ actionEvents: actions, trajestory: seed, enableEarlyExit: false }, buildCallbacks(trace));
  assert.equal(result.earlyExitHit, false);
  assert.equal(result.stopIndex, -1);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.executed.length, 3);
  assert.deepEqual(trace.map((entry) => entry.type), ['tool', 'tool', 'tool', 'answer']);
  assert.deepEqual(trace.filter((entry) => entry.type === 'tool').map((entry) => entry.tool), ['probe-a', EXIT_ACTION, 'probe-b']);
  assert.equal(trace[2].tool, 'probe-b');
  assert.equal(trace[3].type, 'answer');
  assert.deepEqual(trace[3].trajestory, [seed[0], actions[0], actions[2]]);
  assert.deepEqual(result.trajectory, [seed[0], actions[0], actions[2]]);
  assert.equal(result.finalAnswer, 'frozen-answer');
});

test('enabled mode without EXIT runs every step', async () => {
  const trace = [];
  const actions = [
    { action: 'tool', tool: 'probe-a', arguments: { n: 1 } },
    { action: 'tool', tool: 'probe-b', arguments: { n: 2 } }
  ];
  const result = await runEarlyExitOrchestration({ actionEvents: actions, trajestory: [], enableEarlyExit: true }, buildCallbacks(trace));
  assert.equal(result.earlyExitHit, false);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(trace.filter((entry) => entry.type === 'tool').map((entry) => entry.tool), ['probe-a', 'probe-b']);
  assert.equal(result.trajectory.length, 2);
  assert.equal(result.finalAnswer, 'frozen-answer');
});

test('chooseStep checks EXIT before executing only when enabled', () => {
  assert.equal(isEarlyExitAction({ action: EXIT_ACTION }), true);
  assert.equal(isEarlyExitAction({ action: 'tool', tool: 'x' }), false);
  const stopped = chooseStep({ action: EXIT_ACTION }, true);
  assert.deepEqual(stopped, { stop: true, tool: null, arguments: null });
  const baseline = chooseStep({ action: EXIT_ACTION }, false);
  assert.deepEqual(baseline, { stop: false, tool: EXIT_ACTION, arguments: {} });
  const normal = chooseStep({ action: 'tool', tool: 'demo', arguments: { x: 1 } }, true);
  assert.deepEqual(normal, { stop: false, tool: 'demo', arguments: { x: 1 } });
});

test('invalid action events are rejected', () => {
  let errors = 0;
  const invalid = [null, {}, { action: 'tool' }, { action: 'tool', tool: 'x', arguments: [] }, { action: 'other' }];
  for (const bad of invalid) {
    try {
      parseActionEvent(bad);
    } catch (err) {
      errors += 1;
    }
  }
  assert.equal(errors, 5);
});

export async function runtimeCheck(ctx, assert) {
  const tag = globalThis.crypto.randomUUID();
  const probeName = 'pass-early-exit-probe-' + tag;
  const answerName = 'pass-early-exit-answer-' + tag;
  const probeCalls = [];
  const generatorCalls = [];
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];
  ctx.tools.register({
    name: probeName,
    description: 'Runtime probe counter for early-exit control.',
    parameters: { type: 'object', properties: { label: { type: 'string' } }, required: [] },
    output: { schema: {}, render },
    execute: async (args) => {
      probeCalls.push(args && typeof args.label === 'string' ? args.label : '');
      return { ran: true, label: args && args.label };
    }
  });
  ctx.tools.register({
    name: answerName,
    description: 'Runtime frozen answer generator probe for early-exit control.',
    parameters: {
      type: 'object',
      properties: { query: {}, image: {}, context: {}, trajestory: { type: 'array', items: {} } },
      required: []
    },
    output: { schema: {}, render },
    execute: async (args) => {
      generatorCalls.push({ trajestory: args && args.trajectory, query: args && args.query });
      return 'runtime-answer';
    }
  });
  const SignalCtor = globalThis.AbortController;
  if (typeof SignalCtor !== 'function') throw new Error('AbortController is unavailable');
  const callPlugin = async (payload) => {
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: TOOL_NAME, arguments: JSON.stringify(payload) }],
      signal: new SignalCtor().signal
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit);
    return hit.result;
  };
  const actions = [
    { action: 'tool', tool: probeName, arguments: { label: 'first' } },
    { action: EXIT_ACTION },
    { action: 'tool', tool: probeName, arguments: { label: 'after' } }
  ];
  const seed = [{ action: 'tool', tool: 'seed', arguments: { label: 'seed' } }];
  try {
    const positiveItem = await callPlugin({
      actionEvents: actions,
      trajestory: seed,
      answerGenerator: answerName,
      query: 'synthetic-query',
      image: null,
      context: { synthetic: true },
      enableEarlyExit: true
    });
    assert.equal(positiveItem.isError, false, positiveItem.error && positiveItem.error.message);
    assert.equal(positiveItem.value.earlyExitHit, true);
    assert.equal(positiveItem.value.stopIndex, 1);
    assert.deepEqual(positiveItem.value.skipped, [1, 2]);
    assert.deepEqual(probeCalls, ['first']);
    assert.deepEqual(positiveItem.value.trajectory, [seed[0], actions[0]]);
    assert.equal(generatorCalls.length, 1);
    assert.deepEqual(generatorCalls[0].trajestory, [seed[0], actions[0]]);
    assert.equal(positiveItem.value.finalAnswer, 'runtime-answer');
    probeCalls.length = 0;
    generatorCalls.length = 0;
    const negativeItem = await callPlugin({
      actionEvents: actions,
      trajestory: seed,
      answerGenerator: answerName,
      query: 'synthetic-query',
      image: null,
      context: { synthetic: true },
      enableEarlyExit: false
    });
    assert.equal(negativeItem.isError, false, negativeItem.error && negativeItem.error.message);
    assert.equal(negativeItem.value.earlyExitHit, false);
    assert.equal(negativeItem.value.stopIndex, -1);
    assert.deepEqual(negativeItem.value.skipped, []);
    assert.deepEqual(probeCalls, ['first', 'after']);
    assert.equal(generatorCalls.length, 1);
    assert.deepEqual(generatorCalls[0].trajestory, [seed[0], actions[0], actions[2]]);
    assert.equal(negativeItem.value.finalAnswer, 'runtime-answer');
  } finally {
    probeCalls.length = 0;
    generatorCalls.length = 0;
  }
}
