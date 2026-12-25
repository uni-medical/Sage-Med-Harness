// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  evaluateIteration,
  extractIterationState
} from './index.mjs';

test('positive', () => {
  const overLimit = evaluateIteration({ round: 4, maxRounds: 3, finalAnswerProduced: false });
  assert.deepEqual(overLimit, {
    terminate: true,
    reason: 'max-rounds-exceeded',
    round: 4,
    maxRounds: 3
  }, 'a round above maxRounds must terminate');
  const finalAnswer = evaluateIteration({ round: 2, maxRounds: 5, finalAnswerProduced: true });
  assert.equal(finalAnswer.terminate, true);
  assert.equal(finalAnswer.reason, 'final-answer');
});

test('negative', () => {
  const atLimitNotOver = evaluateIteration({ round: 3, maxRounds: 3, finalAnswerProduced: false });
  assert.deepEqual(atLimitNotOver, {
    terminate: false,
    reason: 'continue',
    round: 3,
    maxRounds: 3
  }, 'a round equal to maxRounds has not exceeded the maximum');
  const beforeLimit = evaluateIteration({ round: 2, maxRounds: 5, finalAnswerProduced: false });
  assert.equal(beforeLimit.terminate, false);
  assert.equal(beforeLimit.reason, 'continue');
});

test('boundary changes one condition at a time', () => {
  const notOver = evaluateIteration({ round: 3, maxRounds: 3, finalAnswerProduced: false });
  const over = evaluateIteration({ round: 4, maxRounds: 3, finalAnswerProduced: false });
  assert.equal(notOver.terminate, false);
  assert.equal(over.terminate, true);
  const notFinal = evaluateIteration({ round: 2, maxRounds: 5, finalAnswerProduced: false });
  const finalAnswer = evaluateIteration({ round: 2, maxRounds: 5, finalAnswerProduced: true });
  assert.equal(notFinal.terminate, false);
  assert.equal(finalAnswer.terminate, true);
});

test('missing and invalid iteration facts', () => {
  const missing = evaluateIteration({ round: 2, finalAnswerProduced: false });
  assert.equal(missing.terminate, false);
  assert.equal(missing.reason, 'max-rounds-missing');
  assert.deepEqual(missing.missing, ['maxRounds']);
  const noFinalFact = evaluateIteration({ round: 2, maxRounds: 3 });
  assert.equal(noFinalFact.terminate, false);
  assert.equal(noFinalFact.reason, 'continue');
  assert.throws(() => evaluateIteration(null), TypeError);
  assert.throws(() => evaluateIteration([]), TypeError);
  assert.throws(() => evaluateIteration({ round: '2', maxRounds: 3 }), TypeError);
  assert.throws(() => evaluateIteration({ round: 2, maxRounds: -1 }), TypeError);
  assert.throws(() => evaluateIteration({ round: 2, maxRounds: 3, finalAnswerProduced: 'yes' }), TypeError);
});

test('extract round facts from event envelopes', () => {
  const state = extractIterationState({
    type: 'round/start',
    data: { round: 4, maxRounds: 3, finalAnswerProduced: false }
  });
  assert.deepEqual(state, { finalAnswerProduced: false, round: 4, maxRounds: 3 });
  const finalState = extractIterationState({
    type: 'turn/end',
    payload: { round: 2, maxRounds: 5, finalAnswer: 'final text' }
  });
  assert.deepEqual(finalState, { finalAnswerProduced: true, round: 2, maxRounds: 5 });
  assert.equal(extractIterationState({ type: 'turn/start' }), null);
  assert.equal(extractIterationState(null), null);
});

test('plugin metadata', () => {
  assert.equal(name, 'react-iteration-termination');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('reactIterationTermination');
  assert.ok(service, 'reactIterationTermination service must be provided');
  assert.equal(typeof service.evaluate, 'function');
  assert.equal(typeof service.intervene, 'function');

  const overLimit = service.evaluate({ round: 4, maxRounds: 3, finalAnswerProduced: false });
  assert.equal(overLimit.terminate, true, 'round above max must terminate');
  const atLimit = service.evaluate({ round: 3, maxRounds: 3, finalAnswerProduced: false });
  assert.equal(atLimit.terminate, false, 'round equal to max must continue');
  const finalAnswer = service.evaluate({ round: 1, maxRounds: 5, finalAnswerProduced: true });
  assert.equal(finalAnswer.terminate, true, 'final answer must terminate');

  const sessionId = `react-iteration-termination-${globalThis.crypto.randomUUID()}`;
  let handle;
  try {
    handle = await ctx.agents.create({ sessionId });
    assert.ok(handle && handle.agent, 'ctx.agents.create must return an agent');
    assert.equal(handle.agent.id, sessionId, 'agent id must match its session id');
    const allowed = service.intervene(sessionId, { round: 1, maxRounds: 3, finalAnswerProduced: false });
    assert.equal(allowed.decision.terminate, false, 'allowed iteration must not terminate');
    assert.equal(allowed.intervented, false, 'allowed iteration must not cancel the agent');
    const stopped = service.intervene(sessionId, { round: 4, maxRounds: 3, finalAnswerProduced: false });
    assert.equal(stopped.decision.terminate, true, 'over-limit iteration must terminate');
    assert.equal(stopped.intervented, true, 'terminating iteration must cancel the live session agent');
  } finally {
    if (handle && typeof handle.dispose === 'function') {
      try {
        await handle.dispose();
      } catch (error) {
        // disposal cleanup must not mask assertions
      }
    }
  }
}
