// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyDispatchEvent,
  createDispatchState,
  buildDispatchInstruction,
  composePrompt,
  readActiveInstruction,
  sessionKeyFromAssemble,
  DEFAULT_SESSION_KEY,
  TOOL_NAME
} from './index.mjs';
const SEP = String.fromCharCode(10) + String.fromCharCode(10);
const EXPECTED = 'canonical-dispatch:v1 phase=review step=s1 :: run deterministic check';
test('positive', () => {
  const sessionKey = 'session:positive';
  let state = createDispatchState();
  const first = applyDispatchEvent(state, sessionKey, {
    mode: 'dispatch',
    phase: 'review',
    stepId: 's1',
    basePrompt: 'review step prompt',
    dispatchRequest: 'run deterministic check'
  });
  state = first.state;
  assert.equal(first.result.created, true);
  assert.equal(first.result.reused, false);
  assert.equal(first.result.recordFound, true);
  assert.equal(first.result.recordVersion, 1);
  assert.equal(first.result.dispatchInstruction, EXPECTED);
  assert.equal(first.result.promp, 'review step prompt' + SEP + EXPECTED);
  assert.equal(first.result.stepKey, '["review","s1"]');
  const reissue = applyDispatchEvent(state, sessionKey, {
    mode: 'reissue',
    phase: 'review',
    stepId: 's1',
    basePrompt: 'review step prompt with added framing'
  });
  state = reissue.state;
  assert.equal(reissue.result.reused, true);
  assert.equal(reissue.result.created, false);
  assert.equal(reissue.result.recordFound, true);
  assert.equal(reissue.result.recordVersion, 1);
  assert.equal(reissue.result.dispatchInstruction, EXPECTED);
  assert.equal(reissue.result.promp, 'review step prompt with added framing' + SEP + EXPECTED);
  assert.equal(readActiveInstruction(state, sessionKey), EXPECTED);
  assert.equal(state.sessions[sessionKey].activeStepKey, '["review","s1"]');
  const stepKeys = Object.keys(state.sessions[sessionKey].steps);
  assert.equal(stepKeys.length, 1);
  assert.equal(stepKeys[0], '["review","s1"]');
  assert.equal(state.sessions[sessionKey].steps[stepKeys[0]].version, 1);
  assert.equal(state.sessions[sessionKey].steps[stepKeys[0]].dispatchInstruction, EXPECTED);
});
test('negative', () => {
  const sessionKey = 'session:negative';
  let state = createDispatchState();
  const firstReissue = applyDispatchEvent(state, sessionKey, {
    mode: 'reissue',
    phase: 'review',
    stepId: 's2',
    basePrompt: 'host default reissued prompt'
  });
  state = firstReissue.state;
  assert.equal(firstReissue.result.recordFound, false);
  assert.equal(firstReissue.result.reused, false);
  assert.equal(firstReissue.result.created, false);
  assert.equal(firstReissue.result.recordVersion, null);
  assert.equal(firstReissue.result.dispatchInstruction, null);
  assert.equal(firstReissue.result.promp, 'host default reissued prompt');
  assert.equal(Object.keys(state.sessions).length, 0);
  assert.equal(readActiveInstruction(state, sessionKey), '');
  const secondReissue = applyDispatchEvent(state, sessionKey, {
    mode: 'reissue',
    phase: 'review',
    stepId: 's2',
    basePrompt: 'host default reissued prompt v2'
  });
  assert.equal(secondReissue.result.dispatchInstruction, null);
  assert.equal(secondReissue.result.promp, 'host default reissued prompt v2');
});
test('disabled rule leaves prompts at host default', () => {
  const sessionKey = 'session:disabled';
  let state = createDispatchState();
  const first = applyDispatchEvent(state, sessionKey, {
    mode: 'dispatch', phase: 'review', stepId: 's3', basePrompt: 'first default prompt', dispatchRequest: 'run check'
  }, { ruleEnabled: false });
  state = first.state;
  assert.equal(first.result.created, false);
  assert.equal(first.result.dispatchInstruction, null);
  assert.equal(first.result.promp, 'first default prompt');
  const second = applyDispatchEvent(state, sessionKey, {
    mode: 'reissue', phase: 'review', stepId: 's3', basePrompt: 'second default prompt'
  }, { ruleEnabled: false });
  assert.equal(second.result.dispatchInstruction, null);
  assert.equal(second.result.promp, 'second default prompt');
  assert.equal(Object.keys(second.state.sessions).length, 0);
});
test('repeated dispatch signal never rewrites a saved step instruction', () => {
  const sessionKey = 'session:repeat';
  let state = createDispatchState();
  const first = applyDispatchEvent(state, sessionKey, {
    mode: 'dispatch', phase: 'review', stepId: 'r1', basePrompt: 'first prompt', dispatchRequest: 'first request'
  });
  state = first.state;
  const second = applyDispatchEvent(state, sessionKey, {
    mode: 'dispatch', phase: 'review', stepId: 'r1', basePrompt: 'changed prompt', dispatchRequest: 'rewritten request'
  });
  state = second.state;
  assert.equal(second.result.created, false);
  assert.equal(second.result.reused, true);
  assert.equal(second.result.recordVersion, 1);
  assert.equal(second.result.dispatchInstruction, 'canonical-dispatch:v1 phase=review step=r1 :: first request');
  assert.equal(second.result.promp, 'changed prompt' + SEP + 'canonical-dispatch:v1 phase=review step=r1 :: first request');
  assert.equal(Object.keys(state.sessions[sessionKey].steps).length, 1);
});
test('state is isolated per session and step', () => {
  let state = createDispatchState();
  const a = applyDispatchEvent(state, 'session:a', { mode: 'dispatch', phase: 'review', stepId: 'a1', basePrompt: 'A', dispatchRequest: 'A request' });
  state = a.state;
  const b = applyDispatchEvent(state, 'session:b', { mode: 'dispatch', phase: 'review', stepId: 'b1', basePrompt: 'B', dispatchRequest: 'B request' });
  state = b.state;
  assert.equal(readActiveInstruction(state, 'session:a'), 'canonical-dispatch:v1 phase=review step=a1 :: A request');
  assert.equal(readActiveInstruction(state, 'session:b'), 'canonical-dispatch:v1 phase=review step=b1 :: B request');
  assert.equal(Object.keys(state.sessions['session:a'].steps).length, 1);
  assert.equal(Object.keys(state.sessions['session:b'].steps).length, 1);
});
test('reissue without a saved record clears active instruction for that session only', () => {
  let state = createDispatchState();
  const a = applyDispatchEvent(state, 'session:a', { mode: 'dispatch', phase: 'review', stepId: 'a1', basePrompt: 'A', dispatchRequest: 'A task' });
  state = a.state;
  const b = applyDispatchEvent(state, 'session:b', { mode: 'dispatch', phase: 'review', stepId: 'b1', basePrompt: 'B', dispatchRequest: 'B task' });
  state = b.state;
  const aReissue = applyDispatchEvent(state, 'session:a', { mode: 'reissue', phase: 'review', stepId: 'a2', basePrompt: 'A reissue default' });
  state = aReissue.state;
  assert.equal(aReissue.result.dispatchInstruction, null);
  assert.equal(aReissue.result.promp, 'A reissue default');
  assert.equal(readActiveInstruction(state, 'session:a'), '');
  assert.equal(readActiveInstruction(state, 'session:b'), 'canonical-dispatch:v1 phase=review step=b1 :: B task');
  assert.equal(Object.keys(state.sessions['session:a'].steps).length, 1);
});
test('canonical instruction format is stable and input validation is strict', () => {
  assert.equal(buildDispatchInstruction(' review ', ' step-1 ', '  run check  '), 'canonical-dispatch:v1 phase=review step=step-1 :: run check');
  assert.equal(composePrompt('', 'I'), 'I');
  assert.equal(composePrompt('base', ''), 'base');
  const base = createDispatchState();
  assert.throws(() => applyDispatchEvent(base, 's', null), /event/);
  assert.throws(() => applyDispatchEvent(base, 's', { mode: 'other', phase: 'p', stepId: 's', basePrompt: 'x' }), /mode/);
  assert.throws(() => applyDispatchEvent(base, 's', { mode: 'dispatch', phase: '', stepId: 's', basePrompt: 'x', dispatchRequest: 'r' }), /phase/);
  assert.throws(() => applyDispatchEvent(base, 's', { mode: 'dispatch', phase: 'p', stepId: 's', basePrompt: 'x' }), /dispatchRequest/);
  assert.throws(() => applyDispatchEvent(base, 's', { mode: 'reissue', phase: 'p', stepId: 's' }), /basePrompt/);
  assert.throws(() => buildDispatchInstruction('p', 's', '   '), /dispatchRequest/);
});
test('assemble context resolves session keys consistently', () => {
  assert.equal(sessionKeyFromAssemble({}), DEFAULT_SESSION_KEY);
  assert.equal(sessionKeyFromAssemble({ sessionId: 'abc' }), 'session:abc');
  assert.equal(sessionKeyFromAssemble({ session: { id: 's-1' } }), 'session:s-1');
  assert.equal(sessionKeyFromAssemble({ agent: { session: { id: 7 } } }), 'session:7');
});
function collectStrings(value, out, depth) {
  if (depth > 8 || value === null || value === undefined) {
    return;
  }
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectStrings(value[i], out, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      collectStrings(value[keys[i]], out, depth + 1);
    }
  }
}
function assembledText(assembled) {
  const out = [];
  collectStrings(assembled, out, 0);
  return out.join(String.fromCharCode(10));
}
export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID();
  const phase = 'runtime-check-' + suffix;
  const stepA = 'step-a-' + suffix;
  const stepB = 'step-b-' + suffix;
  const expected = 'canonical-dispatch:v1 phase=' + phase + ' step=' + stepA + ' :: run deterministic check';
  const callIdA = globalThis.crypto.randomUUID();
  const batchA = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callIdA,
      name: TOOL_NAME,
      arguments: JSON.stringify({
        mode: 'dispatch',
        phase,
        stepId: stepA,
        basePrompt: 'runtime step prompt',
        dispatchRequest: 'run deterministic check'
      })
    }],
    signal: new AbortController().signal
  });
  const hitA = batchA.results.find((r) => r.callId === callIdA);
  assert.ok(hitA, 'first dispatch result missing');
  const itemA = hitA.result;
  assert.equal(itemA.isError, false, itemA.error?.message);
  const first = itemA.value;
  assert.equal(first.created, true);
  assert.equal(first.reused, false);
  assert.equal(first.dispatchInstruction, expected);
  assert.equal(first.promp, 'runtime step prompt' + SEP + expected);
  const beforeText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(beforeText.includes(expected), 'assembled prompt must include the saved dispatch instruction');
  const callIdB = globalThis.crypto.randomUUID();
  const batchB = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callIdB,
      name: TOOL_NAME,
      arguments: JSON.stringify({
        mode: 'reissue',
        phase,
        stepId: stepA,
        basePrompt: 'runtime step prompt with reworded framing'
      })
    }],
    signal: new AbortController().signal
  });
  const hitB = batchB.results.find((r) => r.callId === callIdB);
  assert.ok(hitB, 'reissue result missing');
  const itemB = hitB.result;
  assert.equal(itemB.isError, false, itemB.error?.message);
  const second = itemB.value;
  assert.equal(second.reused, true);
  assert.equal(second.created, false);
  assert.equal(second.recordVersion, 1);
  assert.equal(second.dispatchInstruction, expected);
  assert.equal(second.promp, 'runtime step prompt with reworded framing' + SEP + expected);
  const afterText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterText.includes(expected), 'assembled prompt after reissue must include the same dispatch instruction');
  const callIdC = globalThis.crypto.randomUUID();
  const batchC = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callIdC,
      name: TOOL_NAME,
      arguments: JSON.stringify({
        mode: 'reissue',
        phase,
        stepId: stepB,
        basePrompt: 'runtime host default prompt'
      })
    }],
    signal: new AbortController().signal
  });
  const hitC = batchC.results.find((r) => r.callId === callIdC);
  assert.ok(hitC, 'no-record reissue result missing');
  const itemC = hitC.result;
  assert.equal(itemC.isError, false, itemC.error?.message);
  const third = itemC.value;
  assert.equal(third.recordFound, false);
  assert.equal(third.reused, false);
  assert.equal(third.dispatchInstruction, null);
  assert.equal(third.promp, 'runtime host default prompt');
  const negativeText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.equal(negativeText.includes(expected), false, 'no saved step must not reuse a stale dispatch instruction');
}