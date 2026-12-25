// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeGateState,
  configureGateState,
  reviewGateStep,
  configureToolName
} from './index.mjs';

test('positive', () => {
  let state = makeGateState({ reviewToolName: 'audit-review-dequeue', capacityMode: 'capped' });

  const first = reviewGateStep(state, 'audit-review-dequeue', { tick: 11 });
  assert.equal(first.allow, true, 'first review in tick must pass');
  assert.equal(first.state.tick, 11);
  assert.equal(first.state.reviewedThisTick, 1);
  state = first.state;

  const second = reviewGateStep(state, 'audit-review-dequeue', { tick: 11 });
  assert.equal(second.allow, false, 'second review in same tick must be blocked');
  assert.equal(second.state.reviewedThisTick, 1);
  assert.ok(second.reason.includes('audit-one-review-cap'));
  state = second.state;

  const jsonCall = reviewGateStep(state, 'audit-review-dequeue', JSON.stringify({ tick: 11 }));
  assert.equal(jsonCall.allow, false, 'stringified JSON arguments are parsed and still blocked');
  state = jsonCall.state;

  const nextTick = reviewGateStep(state, 'audit-review-dequeue', { tick: 12 });
  assert.equal(nextTick.allow, true, 'new tick resets count and permits one review');
  assert.equal(nextTick.state.tick, 12);
  assert.equal(nextTick.state.reviewedThisTick, 1);

  const otherTool = reviewGateStep(nextTick.state, 'some-other-tool', { tick: 12 });
  assert.equal(otherTool.allow, true);
  assert.equal(otherTool.state, nextTick.state);
});

test('negative', () => {
  const state = makeGateState({ reviewToolName: 'audit-review-dequeue', capacityMode: 'unlimited' });

  const first = reviewGateStep(state, 'audit-review-dequeue', { tick: 3 });
  assert.equal(first.allow, true);
  assert.equal(first.state, state);

  const second = reviewGateStep(first.state, 'audit-review-dequeue', { tick: 3 });
  assert.equal(second.allow, true, 'unlimited mode must allow every review in same tick');
  assert.equal(second.state, state);

  const defaultState = makeGateState({});
  assert.equal(defaultState.capacityMode, 'unlimited');
  assert.equal(defaultState.reviewedThisTick, 0);
  const defaultCall = reviewGateStep(defaultState, defaultState.reviewToolName, { tick: 0 });
  assert.equal(defaultCall.allow, true);
});

test('configuration and fail-closed boundaries', () => {
  const base = makeGateState({ capacityMode: 'capped', reviewToolName: 'audit-review-dequeue' });
  const one = reviewGateStep(base, 'audit-review-dequeue', { tick: 5 });
  assert.equal(one.allow, true);
  const blocked = reviewGateStep(one.state, 'audit-review-dequeue', { tick: 5 });
  assert.equal(blocked.allow, false);

  const changed = configureGateState(blocked.state, { capacityMode: 'unlimited' });
  assert.equal(changed.ok, true);
  assert.equal(changed.state.tick, null);
  assert.equal(changed.state.reviewedThisTick, 0);
  assert.equal(reviewGateStep(changed.state, 'audit-review-dequeue', { tick: 5 }).allow, true);

  const renamed = configureGateState(one.state, { reviewToolName: 'other-review' });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.state.reviewedThisTick, 0);
  assert.equal(renamed.state.reviewToolName, 'other-review');

  const missingTick = reviewGateStep(base, 'audit-review-dequeue', {});
  assert.equal(missingTick.allow, false);
  assert.ok(missingTick.reason.includes('tick'));
  const stringTick = reviewGateStep(base, 'audit-review-dequeue', { tick: '5' });
  assert.equal(stringTick.allow, false);
  const negativeTick = reviewGateStep(base, 'audit-review-dequeue', { tick: -1 });
  assert.equal(negativeTick.allow, false);
  const badJson = reviewGateStep(base, 'audit-review-dequeue', '{not-json');
  assert.equal(badJson.allow, false);
  const badArgType = reviewGateStep(base, 'audit-review-dequeue', [5]);
  assert.equal(badArgType.allow, false);

  const invalidMode = reviewGateStep(makeGateState({ capacityMode: 'sometimes' }), 'audit-review-dequeue', { tick: 1 });
  assert.equal(invalidMode.allow, false);

  const badConfig = configureGateState(base, { capacityMode: 'sometimes' });
  assert.equal(badConfig.ok, false);
  const selfGate = configureGateState(base, { reviewToolName: configureToolName });
  assert.equal(selfGate.ok, false);
  const badChanges = configureGateState(base, null);
  assert.equal(badChanges.ok, false);
  const noChanges = configureGateState(base, {});
  assert.equal(noChanges.ok, true);
  assert.equal(noChanges.state, base);
});

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const probeName = `audit-one-review-cap-probe-${runId}`;
  const hex = String(runId).replace(/[^0-9a-f]/gi, '').slice(0, 8);
  const baseTick = Number.parseInt(hex || '1234', 16);
  let executed = 0;

  const disposeProbe = ctx.tools.register({
    name: probeName,
    description: 'Synthetic probe tool for verifying the audit review capacity guard.',
    parameters: {
      type: 'object',
      properties: {
        tick: { type: 'integer' }
      },
      required: ['tick']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      executed += 1;
      return { probed: true, executed, tick: args.tick };
    }
  });

  const invoke = async (toolName, args) => {
    const callId = `audit-one-review-cap-call-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch?.results?.find(item => item.callId === callId);
    assert.ok(hit, `missing tool-call result for ${toolName}`);
    return hit.result;
  };

  try {
    const setupResult = await invoke(configureToolName, {
      capacityMode: 'capped',
      reviewToolName: probeName
    });
    assert.equal(setupResult.isError, false, setupResult.error?.message);
    assert.equal(setupResult.value?.applied, true);

    const first = await invoke(probeName, { tick: baseTick });
    assert.equal(first.isError, false, first.error?.message);
    assert.equal(first.value?.probed, true);
    assert.equal(executed, 1);

    const second = await invoke(probeName, { tick: baseTick });
    assert.equal(executed, 1, 'second same-tick review must be blocked before the probe tool executes');
    if (second.isError === true) {
      const message = String(second.error?.message ?? '');
      assert.ok(message.includes('audit-one-review-cap'), `blocked review reason missing prefix: ${message}`);
    } else {
      assert.ok(second.value?.probed !== true, 'blocked review must not return probe success');
    }

    const nextTick = await invoke(probeName, { tick: baseTick + 1 });
    assert.equal(nextTick.isError, false, nextTick.error?.message);
    assert.equal(nextTick.value?.probed, true);
    assert.equal(executed, 2);

    const off = await invoke(configureToolName, { capacityMode: 'unlimited' });
    assert.equal(off.isError, false, off.error?.message);
    assert.equal(off.value?.applied, true);

    const freeOne = await invoke(probeName, { tick: baseTick + 1 });
    assert.equal(freeOne.isError, false, freeOne.error?.message);
    assert.equal(freeOne.value?.probed, true);
    assert.equal(executed, 3);

    const freeTwo = await invoke(probeName, { tick: baseTick + 1 });
    assert.equal(freeTwo.isError, false, freeTwo.error?.message);
    assert.equal(freeTwo.value?.probed, true);
    assert.equal(executed, 4);
  } finally {
    if (typeof disposeProbe === 'function') disposeProbe();
  }
}
