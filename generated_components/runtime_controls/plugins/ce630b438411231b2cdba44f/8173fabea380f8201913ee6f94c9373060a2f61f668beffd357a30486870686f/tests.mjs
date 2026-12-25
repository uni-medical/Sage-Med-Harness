// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeRoutingState,
  changeRoutingEnabled,
  routeNextTool,
  appendToolOutcome
} from './index.mjs';

const CONTROL_TOOL = 'goldStandardRoutingControl';

test('positive', () => {
  const initial = makeRoutingState(['goldA', 'goldB'], true);
  const first = routeNextTool(initial, 'autonomousX');
  assert.equal(first.toolName, 'goldA');
  assert.equal(first.source, 'gold');
  assert.equal(first.forced, true);
  assert.equal(first.stepIndex, 0);
  const afterFirst = appendToolOutcome(initial, first, false);
  assert.equal(afterFirst.history.length, 1);
  assert.equal(initial.history.length, 0);
  const second = routeNextTool(afterFirst, 'autonomousY');
  assert.equal(second.toolName, 'goldB');
  assert.equal(second.source, 'gold');
  assert.equal(second.stepIndex, 1);
});

test('negative', () => {
  const initial = makeRoutingState(['goldA', 'goldB'], false);
  const first = routeNextTool(initial, 'autonomousX');
  assert.equal(first.toolName, 'autonomousX');
  assert.equal(first.source, 'autonomous');
  assert.equal(first.forced, false);
  assert.equal(first.stepIndex, 0);
  const afterFirst = appendToolOutcome(initial, first, false);
  const second = routeNextTool(afterFirst, 'autonomousY');
  assert.equal(second.toolName, 'autonomousY');
  assert.equal(second.source, 'autonomous');
  assert.equal(second.forced, false);
  assert.equal(second.stepIndex, 1);
});

test('exhausted trajectory leaves choice autonomous', () => {
  const initial = makeRoutingState(['goldA'], true);
  const first = routeNextTool(initial, 'autonomousX');
  const afterFirst = appendToolOutcome(initial, first, false);
  const second = routeNextTool(afterFirst, 'autonomousY');
  assert.equal(second.toolName, 'autonomousY');
  assert.equal(second.source, 'autonomous');
  assert.equal(second.forced, false);
  assert.equal(second.stepIndex, 1);
});

test('setEnabled false restores autonomous choice and preserves history', () => {
  const initial = makeRoutingState(['goldA', 'goldB'], true);
  const first = routeNextTool(initial, 'autonomousX');
  const afterFirst = appendToolOutcome(initial, first, false);
  const disabled = changeRoutingEnabled(afterFirst, false);
  assert.equal(disabled.enabled, false);
  assert.equal(afterFirst.enabled, true);
  const second = routeNextTool(disabled, 'autonomousY');
  assert.equal(second.toolName, 'autonomousY');
  assert.equal(second.source, 'autonomous');
  assert.equal(second.stepIndex, 1);
});

test('rejects invalid inputs', () => {
  assert.throws(() => makeRoutingState([], true));
  assert.throws(() => makeRoutingState(['goldA'], 'true'));
  assert.throws(() => makeRoutingState(['goldA', ''], true));
  assert.throws(() => routeNextTool(makeRoutingState(['goldA'], true), ''));
  assert.throws(() => appendToolOutcome(makeRoutingState(['goldA'], true), { stepIndex: 1, toolName: 'goldA', source: 'gold', forced: true }, false));
  assert.throws(() => changeRoutingEnabled(makeRoutingState(['goldA'], true), 1));
});

test('records tool error outcome', () => {
  const initial = makeRoutingState(['goldA'], true);
  const decision = routeNextTool(initial, 'autonomousX');
  const next = appendToolOutcome(initial, decision, true);
  assert.equal(next.history.length, 1);
  assert.equal(next.history[0].isError, true);
  assert.equal(next.history[0].source, 'gold');
  assert.equal(next.history[0].toolName, 'goldA');
});

function probeDef(name) {
  return {
    name,
    description: 'gold-standard-tool-routing runtimeCheck probe',
    parameters: {
      type: 'object',
      properties: { token: { type: 'string' } },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => ({ calledTool: name, token: args?.token ?? null })
  };
}

export async function runtimeCheck(ctx, assert) {
  const tag = String(globalThis.crypto.randomUUID()).replace(/-/g, '').slice(0, 12);
  const goldProbeName = 'goldStandardRoutingProbeGold' + tag;
  const autoProbeName = 'goldStandardRoutingProbeAuto' + tag;
  await ctx.tools.register(probeDef(goldProbeName));
  await ctx.tools.register(probeDef(autoProbeName));

  const call = async (toolName, input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit);
    return hit.result;
  };

  const positiveSession = 'goldRoutingPositive_' + tag;
  const negativeSession = 'goldRoutingNegative_' + tag;

  try {
    const positiveSetup = await call(CONTROL_TOOL, {
      action: 'configure',
      sessionId: positiveSession,
      goldTrajectory: [goldProbeName],
      enabled: true
    });
    assert.equal(positiveSetup.isError, false, positiveSetup.error?.message);
    assert.equal(positiveSetup.value.exists, true);

    const positiveStep = await call(CONTROL_TOOL, {
      action: 'step',
      sessionId: positiveSession,
      autonomousTool: autoProbeName,
      arguments: { token: 'positive-model-args' }
    });
    assert.equal(positiveStep.isError, false, positiveStep.error?.message);
    assert.equal(positiveStep.value.source, 'gold');
    assert.equal(positiveStep.value.selectedTool, goldProbeName);
    assert.equal(positiveStep.value.autonomousTool, autoProbeName);
    assert.equal(positiveStep.value.toolResult.isError, false, positiveStep.value.toolResult.error?.message);
    assert.equal(positiveStep.value.toolResult.value.calledTool, goldProbeName);
    assert.equal(positiveStep.value.toolResult.value.token, 'positive-model-args');

    const negativeSetup = await call(CONTROL_TOOL, {
      action: 'configure',
      sessionId: negativeSession,
      goldTrajectory: [goldProbeName],
      enabled: false
    });
    assert.equal(negativeSetup.isError, false, negativeSetup.error?.message);
    assert.equal(negativeSetup.value.exists, true);

    const negativeStep = await call(CONTROL_TOOL, {
      action: 'step',
      sessionId: negativeSession,
      autonomousTool: autoProbeName,
      arguments: { token: 'negative-model-args' }
    });
    assert.equal(negativeStep.isError, false, negativeStep.error?.message);
    assert.equal(negativeStep.value.source, 'autonomous');
    assert.equal(negativeStep.value.selectedTool, autoProbeName);
    assert.equal(negativeStep.value.toolResult.isError, false, negativeStep.value.toolResult.error?.message);
    assert.equal(negativeStep.value.toolResult.value.calledTool, autoProbeName);
    assert.equal(negativeStep.value.toolResult.value.token, 'negative-model-args');
  } finally {
    for (const sessionId of [positiveSession, negativeSession]) {
      try {
        const resetResult = await call(CONTROL_TOOL, { action: 'reset', sessionId });
        void resetResult;
      } catch (error) {
        void error;
      }
    }
  }
}
