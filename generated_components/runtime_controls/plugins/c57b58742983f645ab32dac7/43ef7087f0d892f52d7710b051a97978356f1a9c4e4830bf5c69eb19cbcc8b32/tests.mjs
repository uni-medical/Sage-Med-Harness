// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, apply, reducePacingInput, PACING_TOOL_NAME } from './index.mjs';

test('positive', () => {
  const initial = {
    instructions: [
      { id: 'syn-a1', timeLimit: 1000 },
      { id: 'syn-b1', timeLimit: 2000 }
    ],
    currentIndex: 0
  };
  let result = reducePacingInput(null, { instructionState: initial, controlSwitch: { active: true } }, false);
  assert.equal(result.action.control, 'hold');
  assert.equal(result.action.intervened, true);
  assert.equal(result.action.progressed, false);
  assert.equal(result.action.mayHostProgress, false);
  assert.equal(result.action.currentIndex, 0);
  assert.equal(result.action.currentInstructionId, 'syn-a1');
  assert.equal(result.action.timeLimit, 1000);
  assert.deepEqual(result.state.instructions.map((item) => item.id), ['syn-a1', 'syn-b1']);
  result = reducePacingInput(result.state, {
    abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: 'syn-a1' }
  }, false);
  assert.equal(result.action.control, 'progress');
  assert.equal(result.action.intervened, true);
  assert.equal(result.action.progressed, true);
  assert.equal(result.action.mayHostProgress, false);
  assert.equal(result.action.currentIndex, 1);
  assert.equal(result.action.currentInstructionId, 'syn-b1');
  assert.equal(result.action.timeLimit, 2000);
});

test('negative', () => {
  const initial = {
    instructions: [
      { id: 'syn-n1', timeLimit: 1000 },
      { id: 'syn-n2', timeLimit: 2000 }
    ],
    currentIndex: 0
  };
  const disabled = reducePacingInput(null, { instructionState: initial, controlSwitch: { active: false } }, true);
  assert.equal(disabled.action.control, 'disabled');
  assert.equal(disabled.action.intervened, false);
  assert.equal(disabled.action.progressed, false);
  assert.equal(disabled.action.mayHostProgress, true);
  assert.equal(disabled.action.currentInstructionId, 'syn-n1');
  const afterEvent = reducePacingInput(disabled.state, {
    abstractEvent: { type: 'completion-time-expired', instructionId: 'syn-n1' }
  }, true);
  assert.equal(afterEvent.action.control, 'disabled');
  assert.equal(afterEvent.action.currentInstructionId, 'syn-n1');
  assert.equal(afterEvent.action.progressed, false);
  assert.equal(afterEvent.action.mayHostProgress, true);
  const missing = reducePacingInput(null, { instructionState: initial }, false);
  assert.equal(missing.action.control, 'disabled');
  assert.equal(missing.action.mayHostProgress, true);
});

test('both abstract event kinds release exactly one instruction', () => {
  const initial = {
    instructions: [
      { id: 'syn-e1', timeLimit: 1000 },
      { id: 'syn-e2', timeLimit: 2000 },
      { id: 'syn-e3', timeLimit: 3000 }
    ],
    currentIndex: 0
  };
  let result = reducePacingInput(null, { instructionState: initial, controlSwitch: { active: true } }, false);
  const first = reducePacingInput(result.state, {
    abstractEvent: { type: 'completion-time-expired', instructionId: 'syn-e1' }
  }, false);
  assert.equal(first.action.control, 'progress');
  assert.equal(first.action.currentInstructionId, 'syn-e2');
  const second = reducePacingInput(first.state, {
    abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: 'syn-e2' }
  }, false);
  assert.equal(second.action.control, 'progress');
  assert.equal(second.action.currentInstructionId, 'syn-e3');
});

test('an event for a previous instruction does not advance the next instruction', () => {
  const initial = {
    instructions: [
      { id: 'syn-s1', timeLimit: 1000 },
      { id: 'syn-s2', timeLimit: 2000 },
      { id: 'syn-s3', timeLimit: 3000 }
    ],
    currentIndex: 0
  };
  let result = reducePacingInput(null, { instructionState: initial, controlSwitch: { active: true } }, false);
  const moved = reducePacingInput(result.state, {
    abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: 'syn-s1' }
  }, false);
  assert.equal(moved.action.control, 'progress');
  assert.equal(moved.action.currentInstructionId, 'syn-s2');
  const stale = reducePacingInput(moved.state, {
    abstractEvent: { type: 'completion-time-expired', instructionId: 'syn-s1' }
  }, false);
  assert.equal(stale.action.control, 'hold');
  assert.equal(stale.action.currentInstructionId, 'syn-s2');
  assert.equal(stale.action.progressed, false);
  const fresh = reducePacingInput(stale.state, {
    abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: 'syn-s2' }
  }, false);
  assert.equal(fresh.action.control, 'progress');
  assert.equal(fresh.action.currentInstructionId, 'syn-s3');
});

test('the last instruction completes without inventing another instruction', () => {
  const initial = {
    instructions: [
      { id: 'syn-l1', timeLimit: 1000 },
      { id: 'syn-l2', timeLimit: 2000 }
    ],
    currentIndex: 0
  };
  let result = reducePacingInput(null, { instructionState: initial, controlSwitch: { active: true } }, false);
  result = reducePacingInput(result.state, {
    abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: 'syn-l1' }
  }, false);
  assert.equal(result.action.control, 'progress');
  result = reducePacingInput(result.state, {
    abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: 'syn-l2' }
  }, false);
  assert.equal(result.action.control, 'complete');
  assert.equal(result.action.progressed, true);
  assert.equal(result.action.currentInstructionId, null);
  assert.equal(result.action.currentIndex, 2);
  assert.equal(result.action.timeLimit, null);
  const after = reducePacingInput(result.state, {
    abstractEvent: { type: 'completion-time-expired', instructionId: 'syn-l2' }
  }, false);
  assert.equal(after.action.control, 'hold');
  assert.equal(after.action.currentInstructionId, null);
  assert.equal(after.action.progressed, false);
});

test('control switch gates the same event through the same state', () => {
  const initial = {
    instructions: [
      { id: 'syn-c1', timeLimit: 1000 },
      { id: 'syn-c2', timeLimit: 2000 }
    ],
    currentIndex: 0
  };
  let result = reducePacingInput(null, { instructionState: initial, controlSwitch: { active: false } }, false);
  assert.equal(result.action.control, 'disabled');
  result = reducePacingInput(result.state, { controlSwitch: { active: true } }, false);
  assert.equal(result.action.control, 'hold');
  assert.equal(result.action.currentInstructionId, 'syn-c1');
  result = reducePacingInput(result.state, {
    abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: 'syn-c1' }
  }, false);
  assert.equal(result.action.control, 'progress');
  assert.equal(result.action.currentInstructionId, 'syn-c2');
  result = reducePacingInput(result.state, { controlSwitch: { active: false } }, false);
  assert.equal(result.action.control, 'disabled');
  const gated = reducePacingInput(result.state, {
    abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: 'syn-c2' }
  }, false);
  assert.equal(gated.action.control, 'disabled');
  assert.equal(gated.action.currentInstructionId, 'syn-c2');
  assert.equal(gated.action.progressed, false);
});

test('serialized JSON inputs and invalid input rejection', () => {
  const result = reducePacingInput(null, {
    instructionState: JSON.stringify({ instructions: [{ id: 'json-1', timeLimit: 'host-time-limit' }], currentIndex: 0 }),
    controlSwitch: JSON.stringify({ active: true })
  }, false);
  assert.equal(result.action.control, 'hold');
  assert.equal(result.action.timeLimit, 'host-time-limit');
  assert.throws(() => reducePacingInput(null, { instructionState: { instructions: [], currentIndex: 0 } }, false), /non-empty array/);
  assert.throws(() => reducePacingInput(null, { instructionState: { instructions: [{ id: 'x' }], currentIndex: 0 } }, false), /timeLimit/);
  assert.throws(() => reducePacingInput(null, { instructionState: { instructions: [{ id: 'x', timeLimit: 1 }], currentIndex: 1 } }, false), /currentIndex/);
  assert.throws(() => reducePacingInput(null, {
    instructionState: { instructions: [{ id: 'x', timeLimit: 1 }], currentIndex: 0 },
    abstractEvent: { type: 'unknown', instructionId: 'x' }
  }, false), /abstractEvent.type/);
  assert.throws(() => reducePacingInput(null, {
    instructionState: { instructions: [{ id: 'x', timeLimit: 1 }], currentIndex: 0 },
    abstractEvent: { type: 'monitoring-confirmed-completion' }
  }, false), /instructionId/);
  assert.throws(() => reducePacingInput(null, {
    instructionState: { instructions: [{ id: 'x', timeLimit: 1 }], currentIndex: 0 },
    controlSwitch: { active: 'yes' }
  }, false), /controlSwitch.active/);
});

test('exports and naming', () => {
  assert.equal(name, 'instruction-pacing-wait-control');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
  assert.equal(PACING_TOOL_NAME, 'instruction-pacing-control');
});

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const idA = 'syn-' + runId + '-a';
  const idB = 'syn-' + runId + '-b';
  const idC = 'syn-' + runId + '-c';
  const idD = 'syn-' + runId + '-d';

  async function invoke(args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: PACING_TOOL_NAME,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch !== null && batch !== undefined && Array.isArray(batch.results), 'tools.execute must return results');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit !== undefined && hit !== null, 'result for the submitted call id must exist');
    const item = hit.result;
    assert.ok(item !== null && item !== undefined, 'call result must exist');
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed');
    return item.value;
  }

  const heldResult = await invoke({
    instructionState: {
      instructions: [
        { id: idA, timeLimit: 1111 },
        { id: idB, timeLimit: 2222 }
      ],
      currentIndex: 0
    },
    controlSwitch: { active: true }
  });
  assert.equal(heldResult.control, 'hold');
  assert.equal(heldResult.intervened, true);
  assert.equal(heldResult.progressed, false);
  assert.equal(heldResult.currentInstructionId, idA);
  assert.equal(heldResult.mayHostProgress, false);

  const progressedResult = await invoke({
    abstractEvent: { type: 'monitoring-confirmed-completion', instructionId: idA }
  });
  assert.equal(progressedResult.control, 'progress');
  assert.equal(progressedResult.currentInstructionId, idB);
  assert.equal(progressedResult.progressed, true);
  assert.equal(progressedResult.mayHostProgress, false);

  const offResult = await invoke({
    instructionState: {
      instructions: [
        { id: idC, timeLimit: 3333 },
        { id: idD, timeLimit: 4444 }
      ],
      currentIndex: 0
    },
    controlSwitch: { active: false }
  });
  assert.equal(offResult.control, 'disabled');
  assert.equal(offResult.currentInstructionId, idC);
  assert.equal(offResult.mayHostProgress, true);

  const offEventResult = await invoke({
    abstractEvent: { type: 'completion-time-expired', instructionId: idC }
  });
  assert.equal(offEventResult.control, 'disabled');
  assert.equal(offEventResult.currentInstructionId, idC);
  assert.equal(offEventResult.progressed, false);
  assert.equal(offEventResult.mayHostProgress, true);
}
