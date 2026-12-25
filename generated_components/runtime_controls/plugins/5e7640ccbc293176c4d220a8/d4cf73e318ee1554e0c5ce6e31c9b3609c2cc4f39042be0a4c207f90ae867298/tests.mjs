// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SERVICE_NAME,
  createStageEpisode,
  normalizeStageEvent,
  processStageEpisodeEvent,
  queryGateForEpisode
} from './index.mjs';

test('positive', () => {
  const sessionId = 'unit-positive';
  const initial = createStageEpisode({ sessionId, stageId: 'stage-a' });
  const finalize = processStageEpisodeEvent(initial, {
    sessionId,
    stageId: 'stage-a',
    type: 'tool/call',
    toolName: 'finalize_decision'
  });
  assert.equal(finalize.state.terminated, true);
  assert.equal(finalize.state.reason, 'finalize_decision');
  assert.equal(finalize.signal?.reason, 'finalize_decision');
  assert.equal(queryGateForEpisode(finalize.state, true).allowed, false);
  const laterQuery = processStageEpisodeEvent(finalize.state, {
    sessionId,
    stageId: 'stage-a',
    type: 'tool/call',
    toolName: 'query_labs'
  });
  assert.equal(laterQuery.signal, null);
  assert.equal(queryGateForEpisode(laterQuery.state, true).allowed, false);
});

test('negative', () => {
  const sessionId = 'unit-negative';
  const initial = createStageEpisode({ sessionId, stageId: 'stage-a' });
  const finalize = processStageEpisodeEvent(initial, {
    sessionId,
    stageId: 'stage-a',
    type: 'tool/call',
    toolName: 'finalize_decision'
  }, { enabled: false });
  assert.equal(finalize.signal, null);
  assert.equal(finalize.state.terminated, false);
  assert.equal(queryGateForEpisode(finalize.state, false).allowed, true);
  let state = null;
  for (let i = 0; i < 60; i += 1) {
    const result = processStageEpisodeEvent(state, {
      sessionId,
      stageId: 'stage-b',
      type: 'turn/end'
    }, { enabled: false });
    assert.equal(result.signal, null);
    state = result.state;
  }
  assert.equal(state, null);
  assert.equal(queryGateForEpisode(state, false).allowed, true);
});

test('turn-limit-boundary', () => {
  const sessionId = 'unit-limit';
  let state = null;
  for (let i = 1; i < 60; i += 1) {
    const result = processStageEpisodeEvent(state, {
      sessionId,
      stageId: 'stage-l',
      type: 'turn/end'
    });
    assert.equal(result.signal, null);
    assert.equal(result.state.turnCount, i);
    state = result.state;
  }
  assert.equal(state.turnCount, 59);
  assert.equal(queryGateForEpisode(state, true).allowed, true);
  const sixtieth = processStageEpisodeEvent(state, {
    sessionId,
    stageId: 'stage-l',
    type: 'turn/end'
  });
  assert.equal(sixtieth.state.turnCount, 60);
  assert.equal(sixtieth.state.reason, 'max_turns');
  assert.equal(sixtieth.signal?.reason, 'max_turns');
  assert.equal(queryGateForEpisode(sixtieth.state, true).allowed, false);
  const lateFinalize = processStageEpisodeEvent(sixtieth.state, {
    sessionId,
    stageId: 'stage-l',
    type: 'tool/call',
    toolName: 'finalize_decision'
  });
  assert.equal(lateFinalize.signal, null);
  assert.equal(lateFinalize.state.reason, 'max_turns');
});

test('finalize-before-sixty', () => {
  const sessionId = 'unit-finalize-first';
  let state = null;
  for (let i = 0; i < 59; i += 1) {
    state = processStageEpisodeEvent(state, {
      sessionId,
      stageId: 'stage-f',
      type: 'turn/end'
    }).state;
  }
  assert.equal(state.turnCount, 59);
  const finalize = processStageEpisodeEvent(state, {
    sessionId,
    stageId: 'stage-f',
    type: 'tool/call',
    toolName: 'finalize_decision'
  });
  assert.equal(finalize.state.terminated, true);
  assert.equal(finalize.state.reason, 'finalize_decision');
  assert.equal(finalize.state.turnCount, 60);
  const turnEnd = processStageEpisodeEvent(finalize.state, {
    sessionId,
    stageId: 'stage-f',
    type: 'turn/end'
  });
  assert.equal(turnEnd.signal, null);
  assert.equal(turnEnd.state.turnCount, 60);
});

test('event-normalization-and-query-call', () => {
  const normalized = normalizeStageEvent({
    sessionId: 'unit-ev',
    stageId: 's',
    type: 'tool/call',
    data: { toolName: 'finalize_decision' }
  });
  assert.equal(normalized.kind, 'finalize');
  assert.equal(normalized.toolName, 'finalize_decision');
  const queryCall = processStageEpisodeEvent(null, {
    sessionId: 'unit-ev',
    stageId: 's',
    type: 'tool/call',
    toolName: 'query_drug'
  });
  assert.equal(queryCall.state.turnCount, 0);
  assert.equal(queryCall.state.terminated, false);
  assert.equal(queryCall.signal, null);
  assert.equal(queryGateForEpisode(queryCall.state, true).allowed, true);
});

test('restart-and-cleanup', () => {
  const sessionId = 'unit-restart';
  const initial = createStageEpisode({ sessionId, stageId: 's1' });
  const terminated = processStageEpisodeEvent(initial, {
    sessionId,
    stageId: 's1',
    type: 'tool/call',
    toolName: 'finalize_decision'
  }).state;
  const restarted = processStageEpisodeEvent(terminated, {
    sessionId,
    stageId: 's2',
    type: 'stage/start'
  });
  assert.equal(restarted.state.stageId, 's2');
  assert.equal(restarted.state.terminated, false);
  assert.equal(restarted.state.turnCount, 0);
  assert.equal(queryGateForEpisode(restarted.state, true).allowed, true);
  const ended = processStageEpisodeEvent(restarted.state, {
    sessionId,
    type: 'session/end'
  });
  assert.equal(ended.state, null);
  assert.equal(ended.cleanup, true);
  assert.throws(() => processStageEpisodeEvent(null, { type: 'turn/end' }), /sessionId/);
});

export async function runtimeCheck(ctx, assert) {
  const runtime = ctx.reflect.get(SERVICE_NAME);
  assert.ok(runtime, 'stageEpisodeTerminationRuntime service must be registered');
  const nonce = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const sidFinal = 'runtime-final-' + nonce;
  const sidLimit = 'runtime-limit-' + nonce;
  try {
    const before = runtime.queryGate(sidFinal, 'stage-a');
    assert.equal(before.allowed, true, 'query must be allowed before finalize');
    const finalResult = runtime.handleStageEvent({
      sessionId: sidFinal,
      stageId: 'stage-a',
      type: 'tool/call',
      toolName: 'finalize_decision'
    });
    assert.equal(finalResult.signal?.reason, 'finalize_decision', 'finalize must emit termination signal');
    const after = runtime.queryGate(sidFinal, 'stage-a');
    assert.equal(after.allowed, false, 'query must be blocked after finalize');
    assert.equal(after.terminated, true, 'episode must be terminated after finalize');

    for (let i = 0; i < 59; i += 1) {
      runtime.handleStageEvent({
        sessionId: sidLimit,
        stageId: 'stage-b',
        type: 'turn/end'
      });
    }
    const at59 = runtime.queryGate(sidLimit, 'stage-b');
    assert.equal(at59.allowed, true, 'query must remain allowed after 59 turns');
    assert.equal(at59.turnCount, 59, 'turn count must be 59');
    const limitResult = runtime.handleStageEvent({
      sessionId: sidLimit,
      stageId: 'stage-b',
      type: 'turn/end'
    });
    assert.equal(limitResult.signal?.reason, 'max_turns', '60th turn must emit max_turns signal');
    const at60 = runtime.queryGate(sidLimit, 'stage-b');
    assert.equal(at60.allowed, false, 'query must be blocked after 60 turns');
  } finally {
    runtime.handleStageEvent({ sessionId: sidFinal, type: 'session/end' });
    runtime.handleStageEvent({ sessionId: sidLimit, type: 'session/end' });
  }
}
