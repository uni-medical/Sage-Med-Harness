// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  createInitialState,
  isTerminationAction,
  isStepEndEvent,
  extractStepInput,
  evaluateStep,
} from './index.mjs';

test('positive', () => {
  const initial = createInitialState();
  const firstHistory = [{ action: { type: 'tool' }, observation: 'ok' }];
  const first = evaluateStep(initial, {
    action: { type: 'tool' },
    isTermination: false,
    history: firstHistory,
  });
  assert.equal(first.continue, true);
  assert.equal(first.state.running, true);
  assert.equal(first.finalAnswer, undefined);

  const finalAnswer = [{ id: 'answer-1' }];
  const terminal = evaluateStep(first.state, {
    action: { type: 'termination' },
    isTermination: true,
    history: [...firstHistory, { action: { type: 'termination' }, observation: null }],
    finalAnswer,
  });
  assert.equal(terminal.continue, false);
  assert.equal(terminal.alreadyTerminated, false);
  assert.equal(terminal.state.running, false);
  assert.deepEqual(terminal.finalAnswer, finalAnswer);
  assert.deepEqual(terminal.state.finalAnswer, finalAnswer);

  const after = evaluateStep(terminal.state, {
    action: { type: 'tool' },
    isTermination: false,
    history: [],
  });
  assert.equal(after.continue, false);
  assert.equal(after.alreadyTerminated, true);
  assert.deepEqual(after.finalAnswer, finalAnswer);
});

test('negative', () => {
  const initial = createInitialState();
  const history = [{ action: { type: 'tool' }, observation: 'ok' }];
  const step = { action: { type: 'tool' }, isTermination: false, history };
  const result = evaluateStep(initial, step);
  assert.equal(result.continue, true);
  assert.equal(result.state.running, true);
  assert.equal(result.finalAnswer, undefined);
  assert.equal(result.alreadyTerminated, undefined);
  assert.equal(history.length, 1);
  assert.deepEqual(history[0], { action: { type: 'tool' }, observation: 'ok' });
});

test('plugin metadata', () => {
  assert.equal(name, 'med-orchestration-step-gate');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('agents'));
});

test('termination marker boundary', () => {
  assert.equal(isTerminationAction({ type: 'tool' }, false), false);
  assert.equal(isTerminationAction({ type: 'tool' }, undefined), false);
  assert.equal(isTerminationAction({ type: 'termination' }, undefined), true);
  assert.equal(isTerminationAction({ kind: 'terminate' }, undefined), true);
  assert.equal(isTerminationAction({ isTermination: true }, undefined), true);
  assert.equal(isTerminationAction(null, true), true);
  assert.equal(isTerminationAction(null, undefined), false);
});

test('step event boundary', () => {
  assert.equal(isStepEndEvent({ type: 'step/end' }), true);
  assert.equal(isStepEndEvent({ type: 'step' }), true);
  assert.equal(isStepEndEvent({ type: 'step/start' }), false);
  assert.equal(isStepEndEvent({ type: 'turn/end' }), false);
  assert.equal(isStepEndEvent(null), false);
});

test('step event extraction', () => {
  const history = [{ action: { type: 'tool' }, observation: 'ok' }];
  const finalAnswer = [{ id: 'answer-2' }];
  const input = extractStepInput({
    type: 'step/end',
    action: { type: 'termination' },
    history,
    finalAnswer,
  });
  assert.equal(input.isTermination, true);
  assert.deepEqual(input.history, history);
  assert.deepEqual(input.finalAnswer, finalAnswer);

  const wrapped = extractStepInput({
    type: 'step/end',
    data: {
      ai: { type: 'tool' },
      isTermination: false,
      Hi: [],
    },
  });
  assert.equal(wrapped.isTermination, false);
  assert.equal(wrapped.action.type, 'tool');
});

test('invalid input', () => {
  assert.throws(() => extractStepInput(null), /step event must be an object/);
  assert.throws(() => extractStepInput({ type: 'step/end' }), /current action/);
  assert.throws(() => evaluateStep(null, null), /step input must be an object/);
  assert.throws(() => evaluateStep(null, { isTermination: false }), /current action/);
  assert.throws(
    () => evaluateStep(null, { action: { type: 'tool' }, isTermination: 'yes' }),
    /boolean termination marker/,
  );
  assert.throws(
    () => evaluateStep({ running: 'yes' }, { action: { type: 'tool' }, isTermination: false }),
    /boolean running field/,
  );
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medOrchStepGate');
  assert.ok(service && typeof service.applyStep === 'function', 'medOrchStepGate service must be registered');
  const sessionId = `medOrchRuntime-${globalThis.crypto.randomUUID()}`;
  let created;
  try {
    created = await ctx.agents.create({ sessionId });
    assert.ok(created && created.agent, 'a real host agent must be created for the orchestration probe');
    await Promise.resolve();
    assert.equal(service.tracksAgent(sessionId), true, 'the plugin must capture the real agent/created lifecycle event');
    assert.equal(service.isTerminated(sessionId), false, 'the newly initialized session must still be running');

    const nonTermination = service.applyStep(sessionId, {
      action: { type: 'tool' },
      isTermination: false,
      history: [{ action: { type: 'tool' }, observation: 'ok' }],
    });
    assert.equal(nonTermination.continue, true, 'a non-termination step must allow the next step');
    assert.equal(service.isTerminated(sessionId), false, 'a normal step must not terminate the session');

    const finalAnswer = [{ id: 'answer-real-1' }];
    const terminal = service.applyStep(sessionId, {
      action: { type: 'termination' },
      isTermination: true,
      history: [
        { action: { type: 'tool' }, observation: 'ok' },
        { action: { type: 'termination' }, observation: null },
      ],
      finalAnswer,
    });
    assert.equal(terminal.continue, false, 'a termination step must stop further step scheduling');
    assert.deepEqual(terminal.finalAnswer, finalAnswer, 'the decision must pass Y through without rewriting it');
    assert.equal(service.isTerminated(sessionId), true, 'the session must be marked terminated');

    const after = service.applyStep(sessionId, {
      action: { type: 'tool' },
      isTermination: false,
      history: [],
    });
    assert.equal(after.continue, false, 'no later step may be scheduled after termination');
    assert.equal(after.alreadyTerminated, true, 'a later step must observe the already-terminated state');
  } finally {
    try {
      if (service && typeof service.reset === 'function') service.reset(sessionId);
    } catch (error) {
    }
    if (created) {
      try {
        if (typeof created.dispose === 'function') {
          await created.dispose();
        } else if (created.agent && typeof created.agent.dispose === 'function') {
          await created.agent.dispose();
        }
      } catch (error) {
      }
    }
  }
}
