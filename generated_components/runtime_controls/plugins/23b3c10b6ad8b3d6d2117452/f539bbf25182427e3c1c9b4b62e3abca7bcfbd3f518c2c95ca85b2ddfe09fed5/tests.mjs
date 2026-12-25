// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateStageGate, stageGateToolName } from './index.mjs';

function initialState() {
  return { stageNames: ['stage-a', 'stage-b', 'stage-c'], stageIndex: 0 };
}

test('positive', () => {
  const initial = initialState();
  const passed = evaluateStageGate({ state: initial, judgment: 1, gateEnabled: true });
  assert.equal(passed.advanced, true);
  assert.equal(passed.outcome, 'advanced');
  assert.equal(passed.stageIndex, 1);
  assert.equal(passed.nextStageOpen, true);
  assert.deepEqual(passed.state, { stageNames: ['stage-a', 'stage-b', 'stage-c'], stageIndex: 1 });
  const blocked = evaluateStageGate({ state: initial, judgment: 0, gateEnabled: true });
  assert.equal(blocked.advanced, false);
  assert.equal(blocked.outcome, 'held');
  assert.equal(blocked.stageIndex, 0);
  assert.equal(blocked.nextStageOpen, false);
  assert.deepEqual(blocked.state, initial);
  assert.deepEqual(initial, { stageNames: ['stage-a', 'stage-b', 'stage-c'], stageIndex: 0 });
});

test('negative', () => {
  const initial = initialState();
  const enabledBlocked = evaluateStageGate({ state: initial, judgment: 0, gateEnabled: true });
  assert.equal(enabledBlocked.stageIndex, 0);
  assert.equal(enabledBlocked.advanced, false);
  const disabledAdvanced = evaluateStageGate({ state: initial, judgment: 0, gateEnabled: false });
  assert.equal(disabledAdvanced.outcome, 'gate-disabled');
  assert.equal(disabledAdvanced.advanced, true);
  assert.equal(disabledAdvanced.stageIndex, 1);
  assert.equal(disabledAdvanced.nextStageOpen, true);
  assert.deepEqual(disabledAdvanced.state, { stageNames: ['stage-a', 'stage-b', 'stage-c'], stageIndex: 1 });
});

test('advances one stage at a time', () => {
  const start = { stageNames: ['s1', 's2', 's3', 's4'], stageIndex: 0 };
  const first = evaluateStageGate({ state: start, judgment: 1 });
  assert.equal(first.stageIndex, 1);
  const second = evaluateStageGate({ state: first.state, judgment: 1 });
  assert.equal(second.stageIndex, 2);
  assert.deepEqual(second.state, { stageNames: ['s1', 's2', 's3', 's4'], stageIndex: 2 });
  const held = evaluateStageGate({ state: second.state, judgment: 0 });
  assert.equal(held.stageIndex, 2);
  const serialized = evaluateStageGate({ state: JSON.stringify(start), judgment: 1 });
  assert.equal(serialized.stageIndex, 1);
});

test('terminal stage is not terminated by this gate', () => {
  const last = { stageNames: ['s1', 's2'], stageIndex: 1 };
  const result = evaluateStageGate({ state: last, judgment: 1 });
  assert.equal(result.outcome, 'terminal-stage-unspecified');
  assert.equal(result.advanced, false);
  assert.equal(result.stageIndex, 1);
  assert.equal(result.nextStageOpen, false);
  assert.deepEqual(result.state, last);
});

test('invalid inputs are rejected', () => {
  const base = initialState();
  assert.throws(() => evaluateStageGate({ state: base, judgment: 2 }), /judgment/);
  assert.throws(() => evaluateStageGate({ state: base, judgment: true }), /judgment/);
  assert.throws(() => evaluateStageGate({ state: { stageNames: [], stageIndex: 0 }, judgment: 1 }), /stageNames/);
  assert.throws(() => evaluateStageGate({ state: { stageNames: ['a', 'a'], stageIndex: 0 }, judgment: 1 }), /unique/);
  assert.throws(() => evaluateStageGate({ state: { stageNames: ['a'], stageIndex: 1 }, judgment: 1 }), /stageIndex/);
  assert.throws(() => evaluateStageGate({ state: base, judgment: 1, gateEnabled: 'yes' }), /gateEnabled/);
  assert.throws(() => evaluateStageGate({ state: '{bad json', judgment: 1 }), /valid JSON/);
});

export async function runtimeCheck(ctx, assert) {
  async function runGate(input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: stageGateToolName,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'gate tool result must be returned');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const unique = globalThis.crypto.randomUUID();
  const start = {
    stageNames: [`stage-${unique}-1`, `stage-${unique}-2`, `stage-${unique}-3`],
    stageIndex: 0
  };

  const held = await runGate({ state: start, judgment: 0 });
  assert.equal(held.outcome, 'held');
  assert.equal(held.advanced, false);
  assert.equal(held.stageIndex, 0);
  assert.equal(held.nextStageOpen, false);
  assert.equal(held.state.stageIndex, 0);

  const advanced = await runGate({ state: start, judgment: 1 });
  assert.equal(advanced.outcome, 'advanced');
  assert.equal(advanced.advanced, true);
  assert.equal(advanced.stageIndex, 1);
  assert.equal(advanced.nextStageOpen, true);
  assert.equal(advanced.state.stageIndex, 1);
  assert.equal(advanced.state.stageNames[1], start.stageNames[1]);

  const heldAgain = await runGate({ state: advanced.state, judgment: 0 });
  assert.equal(heldAgain.outcome, 'held');
  assert.equal(heldAgain.advanced, false);
  assert.equal(heldAgain.stageIndex, 1);
  assert.equal(heldAgain.nextStageOpen, false);

  const terminal = await runGate({
    state: { stageNames: start.stageNames, stageIndex: 2 },
    judgment: 1
  });
  assert.equal(terminal.outcome, 'terminal-stage-unspecified');
  assert.equal(terminal.advanced, false);
  assert.equal(terminal.stageIndex, 2);
  assert.equal(terminal.nextStageOpen, false);
}
