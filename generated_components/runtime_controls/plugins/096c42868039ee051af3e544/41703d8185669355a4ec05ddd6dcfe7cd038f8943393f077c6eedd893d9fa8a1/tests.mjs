// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createStageState,
  recordToolCall,
  recordToolResponse,
  observationForStage,
  renderStageObservation
} from './index.mjs';

function makeState(clinicalEvents = []) {
  return createStageState({
    stageId: 'stage-1',
    sessionId: 'session-1',
    clinicalEvents
  });
}

function hasText(value, needle, seen = []) {
  if (typeof value === 'string') return value.includes(needle);
  if (value === null || typeof value !== 'object') return false;
  if (seen.includes(value)) return false;
  seen.push(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasText(item, needle, seen)) return true;
    }
    return false;
  }
  if (value instanceof Map) {
    for (const entry of value) {
      if (hasText(entry[0], needle, seen)) return true;
      if (hasText(entry[1], needle, seen)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    let child;
    try {
      child = value[key];
    } catch (error) {
      continue;
    }
    if (hasText(child, needle, seen)) return true;
  }
  return false;
}

test('positive', () => {
  const state = makeState([{ event: 'STAGE_SECRET' }]);
  assert.equal(renderStageObservation(state), 'interactive_observation=[]');
  assert.deepEqual(observationForStage(state), []);
  assert.equal(renderStageObservation(state).includes('STAGE_SECRET'), false);

  const called = recordToolCall(state, {
    callId: 'call-1',
    query: { tool: 'patient', q: 'Q_MARK' }
  });
  assert.equal(called.ok, true, called.reason);
  assert.equal(called.seq, 0);

  const beforeReply = renderStageObservation(state);
  assert.equal(beforeReply, 'interactive_observation=[]');
  assert.equal(beforeReply.includes('Q_MARK'), false);
  assert.equal(beforeReply.includes('STAGE_SECRET'), false);

  const answered = recordToolResponse(state, {
    callId: 'call-1',
    response: { text: 'R_MARK' }
  });
  assert.equal(answered.ok, true, answered.reason);
  assert.equal(answered.committed, 1);

  assert.deepEqual(observationForStage(state), [
    { query: { tool: 'patient', q: 'Q_MARK' }, response: { text: 'R_MARK' } }
  ]);
  const expectedText = 'interactive_observation=' + JSON.stringify([
    { query: { tool: 'patient', q: 'Q_MARK' }, response: { text: 'R_MARK' } }
  ]);
  assert.equal(renderStageObservation(state), expectedText);
  assert.equal(renderStageObservation(state).includes('Q_MARK'), true);
  assert.equal(renderStageObservation(state).includes('R_MARK'), true);
  assert.equal(renderStageObservation(state).includes('STAGE_SECRET'), false);
});

test('negative', () => {
  const state = makeState([{ event: 'DIRECT_STAGE_EVENT' }]);
  const held = renderStageObservation(state);
  assert.equal(held, 'interactive_observation=[]');
  assert.equal(held.includes('DIRECT_STAGE_EVENT'), false);

  const direct = renderStageObservation(state, 'direct');
  const expectedDirect = 'interactive_observation_direct=' + JSON.stringify([
    { event: 'DIRECT_STAGE_EVENT' }
  ]);
  assert.equal(direct, expectedDirect);
  assert.equal(direct.includes('DIRECT_STAGE_EVENT'), true);
});

test('responses commit only in call order', () => {
  const state = makeState([]);
  assert.equal(recordToolCall(state, { callId: 'a', query: 'Q_A' }).ok, true);
  assert.equal(recordToolCall(state, { callId: 'b', query: 'Q_B' }).ok, true);

  const b = recordToolResponse(state, { callId: 'b', response: 'R_B' });
  assert.equal(b.ok, true);
  assert.equal(b.committed, 0);
  assert.deepEqual(observationForStage(state), []);

  const a = recordToolResponse(state, { callId: 'a', response: 'R_A' });
  assert.equal(a.ok, true);
  assert.equal(a.committed, 2);
  assert.deepEqual(observationForStage(state), [
    { query: 'Q_A', response: 'R_A' },
    { query: 'Q_B', response: 'R_B' }
  ]);
});

test('invalid call and response events are rejected without appending', () => {
  const state = makeState([]);
  const unknown = recordToolResponse(state, { callId: 'missing', response: 'R' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'unknown callId');

  assert.equal(recordToolCall(state, { callId: 'c', query: 'Q' }).ok, true);
  const duplicateCall = recordToolCall(state, { callId: 'c', query: 'Q2' });
  assert.equal(duplicateCall.ok, false);
  assert.equal(duplicateCall.reason, 'duplicate tool call');

  assert.equal(recordToolResponse(state, { callId: 'c', response: 'R' }).ok, true);
  const duplicateResponse = recordToolResponse(state, { callId: 'c', response: 'R2' });
  assert.equal(duplicateResponse.ok, false);
  assert.equal(duplicateResponse.reason, 'duplicate tool response');
  assert.deepEqual(observationForStage(state), [{ query: 'Q', response: 'R' }]);

  const missingQuery = recordToolCall(state, { callId: 'd' });
  assert.equal(missingQuery.ok, false);
  assert.equal(missingQuery.reason, 'missing query');
});

test('stage creation requires stage and session identifiers', () => {
  assert.throws(() => createStageState({ sessionId: 's' }), (error) =>
    error instanceof Error && error.message.includes('missing stageId')
  );
  assert.throws(() => createStageState({ stageId: 'g' }), (error) =>
    error instanceof Error && error.message.includes('missing sessionId')
  );
  assert.throws(() => createStageState({ stageId: 'g', sessionId: 's', clinicalEvents: 'nope' }), (error) =>
    error instanceof Error && error.message.includes('clinicalEvents')
  );
});

test('plugin surface', () => {
  assert.equal(name, 'interactive-info-withholding-plugin');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('interactiveInfoWithholding');
  assert.ok(service, 'interactiveInfoWithholding service is not registered');
  assert.equal(typeof service.openStage, 'function');
  assert.equal(typeof service.recordToolCall, 'function');
  assert.equal(typeof service.recordToolResponse, 'function');

  const token = globalThis.crypto.randomUUID();
  const stageId = 'interactive-stage-' + token;
  const sessionId = 'interactive-session-' + token;
  const callId = 'interactive-call-' + token;
  const withheldMarker = 'WITHHELD_STAGE_EVENT_' + token;
  const queryMarker = 'QUERY_' + token;
  const answerMarker = 'ANSWER_' + token;
  let opened = false;
  try {
    const open = service.openStage({
      stageId,
      sessionId,
      clinicalEvents: [{ marker: withheldMarker }]
    });
    assert.equal(open.ok, true, open.reason);
    opened = true;

    const initial = await ctx.systemPrompt.assemble({});
    assert.equal(hasText(initial, withheldMarker), false, 'withheld stage event leaked into initial observation');
    assert.equal(hasText(initial, 'interactive_observation=[]'), true, 'dynamic observation section was not assembled');

    const call = service.recordToolCall({
      stageId,
      callId,
      query: { q: queryMarker }
    });
    assert.equal(call.ok, true, call.reason);

    const beforeReply = await ctx.systemPrompt.assemble({});
    assert.equal(hasText(beforeReply, queryMarker), false, 'query exposed before its response');
    assert.equal(hasText(beforeReply, answerMarker), false, 'answer exposed before it exists');
    assert.equal(hasText(beforeReply, withheldMarker), false, 'withheld stage event leaked after call');

    const reply = service.recordToolResponse({
      stageId,
      callId,
      response: { r: answerMarker }
    });
    assert.equal(reply.ok, true, reply.reason);
    assert.equal(reply.committed, 1);

    const afterReply = await ctx.systemPrompt.assemble({});
    assert.equal(hasText(afterReply, queryMarker), true, 'query missing from accumulated observation');
    assert.equal(hasText(afterReply, answerMarker), true, 'response missing from accumulated observation');
    assert.equal(hasText(afterReply, withheldMarker), false, 'withheld stage event leaked after response');

    const observed = service.getObservation({ stageId });
    assert.equal(observed.ok, true, observed.reason);
    assert.deepEqual(observed.observation, [
      { query: { q: queryMarker }, response: { r: answerMarker } }
    ]);
  } finally {
    if (opened) service.closeStage({ stageId });
  }
}
