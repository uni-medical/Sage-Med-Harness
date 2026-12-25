// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { beginRun, applyLoopStep, resolveMaxToolCalls, buildVisualPrompt } from './index.mjs';

const IMAGE = { id: 'synthetic-image', width: 2, height: 2, pixels: ['a', 'b', 'c', 'd'] };
const MASK_A = [1, 0, 0, 0];
const MASK_B = [0, 1, 0, 1];

test('positive', () => {
  const started = beginRun({ runId: 'positive-run', image: IMAGE, initialRollout: ['init'], maxToolCalls: 2 }, { controlEnabled: true });
  assert.equal(started.ok, true);
  assert.equal(started.state.status, 'active');
  const first = applyLoopStep(started.state, { action: { kind: 'tool', name: 'synthetic' }, mask: MASK_A }, { controlEnabled: true });
  assert.equal(first.ok, true);
  assert.equal(first.applied, true);
  assert.equal(first.proceed, true);
  assert.equal(first.terminated, false);
  assert.equal(first.toolCalls, 1);
  assert.equal(first.state.rollout.length, 2);
  assert.deepEqual(first.state.rollout[1], { type: 'observation', toolCall: 1, mask: [1, 0, 0, 0] });
  assert.equal(first.visualPrompt.encodedTokens[0], '__med_agentic_mask__');
  assert.equal(first.visualPrompt.encodedTokens[1], 'b');
  assert.deepEqual(first.visualPrompt.mask, [1, 0, 0, 0]);
  assert.deepEqual(first.state.previousObservation, [1, 0, 0, 0]);
  const second = applyLoopStep(first.state, { action: { kind: 'tool' }, mask: MASK_B }, { controlEnabled: true });
  assert.equal(second.ok, true);
  assert.equal(second.terminated, true);
  assert.equal(second.terminationReason, 'max_tool_calls');
  assert.equal(second.proceed, false);
  assert.equal(second.toolCalls, 2);
  assert.equal(second.state.status, 'terminated');
  assert.equal(second.state.finalMask, null);
  assert.equal(second.state.rollout.length, 3);
  assert.deepEqual(second.state.previousObservation, [0, 1, 0, 1]);
  const blocked = applyLoopStep(second.state, { action: { kind: 'tool' }, mask: MASK_A }, { controlEnabled: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'terminated');
  assert.equal(blocked.proceed, false);
  assert.equal(blocked.state.rollout.length, 3);
  const stopStarted = beginRun({ runId: 'positive-stop', image: IMAGE, initialRollout: ['init'], initialObservation: [0, 1, 0, 0], maxToolCalls: 3 }, { controlEnabled: true });
  assert.equal(stopStarted.ok, true);
  const stopped = applyLoopStep(stopStarted.state, { action: { kind: 'stop' } }, { controlEnabled: true });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.terminated, true);
  assert.equal(stopped.terminationReason, 'stop_action');
  assert.equal(stopped.proceed, false);
  assert.equal(stopped.toolCallAllowed, false);
  assert.equal(stopped.toolCalls, 0);
  assert.deepEqual(stopped.finalMask, [0, 1, 0, 0]);
  assert.deepEqual(stopped.state.finalMask, [0, 1, 0, 0]);
  assert.equal(stopped.state.rollout.length, 1);
  assert.equal(stopped.state.visualPrompt, null);
});

test('negative', () => {
  const started = beginRun({ runId: 'negative-run', image: IMAGE, initialRollout: ['init'], initialObservation: MASK_A, maxToolCalls: 1 }, { controlEnabled: false });
  assert.equal(started.ok, true);
  const toolStep = applyLoopStep(started.state, { action: { kind: 'tool' }, mask: MASK_B }, { controlEnabled: false });
  assert.equal(toolStep.ok, true);
  assert.equal(toolStep.applied, false);
  assert.equal(toolStep.intervented, false);
  assert.equal(toolStep.proceed, true);
  assert.equal(toolStep.terminated, false);
  assert.equal(toolStep.state.rollout.length, 1);
  assert.deepEqual(toolStep.state.rollout, ['init']);
  assert.equal(toolStep.state.visualPrompt, null);
  assert.equal(toolStep.state.toolCalls, 0);
  assert.equal(toolStep.state.status, 'active');
  const stopStep = applyLoopStep(started.state, { action: { kind: 'stop' } }, { controlEnabled: false });
  assert.equal(stopStep.ok, true);
  assert.equal(stopStep.applied, false);
  assert.equal(stopStep.terminated, false);
  assert.equal(stopStep.proceed, true);
  assert.equal(stopStep.finalMask, undefined);
  assert.equal(stopStep.state.status, 'active');
  assert.equal(stopStep.state.finalMask, null);
  assert.equal(stopStep.state.rollout.length, 1);
});

test('boundaries', () => {
  const noMax = resolveMaxToolCalls(undefined, undefined);
  assert.equal(noMax.ok, false);
  assert.equal(noMax.reason, 'missing_config:maxToolCalls');
  assert.equal(resolveMaxToolCalls(3, 2).value, 2);
  assert.equal(resolveMaxToolCalls(3, null).value, 3);
  assert.equal(resolveMaxToolCalls(undefined, 4).value, 4);
  assert.equal(resolveMaxToolCalls(0, 4).reason, 'invalid_config:maxToolCalls');
  assert.equal(resolveMaxToolCalls(3, 0).reason, 'invalid_argument:maxToolCalls');
  const missingMax = beginRun({ runId: 'no-max', image: IMAGE }, {});
  assert.equal(missingMax.ok, false);
  assert.equal(missingMax.reason, 'missing_config:maxToolCalls');
  const badImage = beginRun({ runId: 'bad-img', image: { id: 'x', width: 2, height: 2, pixels: ['a'] }, maxToolCalls: 2 }, {});
  assert.equal(badImage.ok, false);
  assert.equal(badImage.reason, 'invalid_image_pixels');
  const started = beginRun({ runId: 'edge', image: IMAGE, initialRollout: ['seed'], maxToolCalls: 2 }, { controlEnabled: true });
  assert.equal(started.ok, true);
  const noPrev = applyLoopStep(started.state, { action: { kind: 'stop' } }, { controlEnabled: true });
  assert.equal(noPrev.ok, false);
  assert.equal(noPrev.reason, 'missing_previous_observation');
  assert.equal(noPrev.proceed, false);
  assert.equal(noPrev.state.status, 'active');
  const badMask = applyLoopStep(started.state, { action: { kind: 'tool' }, mask: [1, 0] }, { controlEnabled: true });
  assert.equal(badMask.ok, false);
  assert.equal(badMask.reason, 'invalid_tool_mask');
  assert.equal(badMask.state.toolCalls, 0);
  const stopStarted = beginRun({ runId: 'stop-mask', image: IMAGE, initialObservation: [1, 0, 0, 0], maxToolCalls: 2 }, {});
  assert.equal(stopStarted.ok, true);
  const stopWithMask = applyLoopStep(stopStarted.state, { action: { kind: 'stop' }, mask: [0, 1, 1, 1] }, { controlEnabled: true });
  assert.equal(stopWithMask.ok, true);
  assert.equal(stopWithMask.toolCallAllowed, false);
  assert.equal(stopWithMask.toolCalls, 0);
  assert.equal(stopWithMask.state.rollout.length, 0);
  assert.deepEqual(stopWithMask.finalMask, [1, 0, 0, 0]);
  const prompt = buildVisualPrompt(IMAGE, [0, 1, 0, 1]);
  assert.equal(prompt.encodedTokens[0], 'a');
  assert.equal(prompt.encodedTokens[1], '__med_agentic_mask__');
  assert.equal(prompt.encodedTokens[2], 'c');
  assert.equal(prompt.encodedTokens[3], '__med_agentic_mask__');
  assert.deepEqual(prompt.mask, [0, 1, 0, 1]);
  const initial = ['seed'];
  const cloned = beginRun({ runId: 'clone', image: IMAGE, initialRollout: initial, maxToolCalls: 1 }, {});
  initial.push('extra');
  assert.equal(cloned.ok, true);
  assert.equal(cloned.state.rollout.length, 1);
});

export async function runtimeCheck(ctx, assert) {
  const uniqueId = (prefix) => prefix + '-' + globalThis.crypto.randomUUID();
  const image = { id: uniqueId('img'), width: 2, height: 2, pixels: ['a', 'b', 'c', 'd'] };
  const invok = async (input) => {
    const callId = uniqueId('call');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'medAgenticLoopControl', arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result not found');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const definitions = ctx.tools.definitions(undefined);
  assert.ok(Array.isArray(definitions), 'definitions must be an array');
  assert.ok(definitions.some((entry) => entry.name === 'medAgenticLoopControl'), 'control tool must be registered');
  const runIds = [];
  try {
    const runId = uniqueId('rt-run');
    runIds.push(runId);
    const began = await invok({ op: 'begin', runId, image, maxToolCalls: 1, initialRollout: ['seed'] });
    assert.equal(began.ok, true, JSON.stringify(began));
    const stepped = await invok({ op: 'step', runId, action: { kind: 'tool', name: 'synthetic' }, mask: [1, 0, 1, 0] });
    assert.equal(stepped.ok, true, JSON.stringify(stepped));
    assert.equal(stepped.toolCalls, 1);
    assert.equal(stepped.terminated, true);
    assert.equal(stepped.terminationReason, 'max_tool_calls');
    assert.equal(stepped.proceed, false);
    const after = await invok({ op: 'status', runId });
    assert.equal(after.ok, true, JSON.stringify(after));
    assert.equal(after.run.rollout.length, 2);
    assert.equal(after.run.rollout[1].mask[0], 1);
    assert.equal(after.run.visualPrompt.encodedTokens[0], '__med_agentic_mask__');
    assert.equal(after.run.visualPrompt.mask[2], 1);
    const blocked = await invok({ op: 'step', runId, action: { kind: 'tool' }, mask: [0, 0, 0, 0] });
    assert.equal(blocked.ok, false, JSON.stringify(blocked));
    assert.equal(blocked.reason, 'terminated');
    const stopRunId = uniqueId('rt-stop');
    runIds.push(stopRunId);
    const stopBegan = await invok({ op: 'begin', runId: stopRunId, image, maxToolCalls: 1, initialRollout: ['seed'], initialObservation: [0, 1, 0, 1] });
    assert.equal(stopBegan.ok, true, JSON.stringify(stopBegan));
    const stopped = await invok({ op: 'step', runId: stopRunId, action: { kind: 'stop' } });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.terminated, true);
    assert.equal(stopped.terminationReason, 'stop_action');
    assert.equal(stopped.toolCallAllowed, false);
    assert.equal(stopped.toolCalls, 0);
    assert.deepEqual(stopped.finalMask, [0, 1, 0, 1]);
    const stopAfter = await invok({ op: 'status', runId: stopRunId });
    assert.equal(stopAfter.ok, true, JSON.stringify(stopAfter));
    assert.equal(stopAfter.run.status, 'terminated');
    assert.equal(stopAfter.run.rollout.length, 1);
    assert.deepEqual(stopAfter.run.finalMask, [0, 1, 0, 1]);
  } finally {
    for (const runId of runIds) {
      try {
        const callId = uniqueId('cleanup');
        await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: callId, name: 'medAgenticLoopControl', arguments: JSON.stringify({ op: 'dispose', runId }) }],
          signal: new AbortController().signal
        });
      } catch {
      }
    }
  }
}