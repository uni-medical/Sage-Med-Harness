// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateMaxSteps,
  createRunState,
  applyReasoningStep,
  extractStepInput,
  isStepEndEvent
} from './index.mjs';

test('positive', () => {
  const start = createRunState({ maxSteps: 2, isEnabled: true });
  const first = applyReasoningStep(start, { hasAnswer: false });
  assert.equal(first.state.count, 1);
  assert.equal(first.decision.stop, false);
  assert.equal(first.decision.allowed, true);
  assert.equal(first.state.status, 'running');

  const second = applyReasoningStep(first.state, { hasAnswer: true, answer: 'synthetic-final-answer' });
  assert.equal(second.state.count, 2);
  assert.equal(second.decision.stop, true);
  assert.equal(second.decision.allowed, false);
  assert.equal(second.state.stopped, true);
  assert.equal(second.state.status, 'stopped-with-answer');
  assert.equal(second.state.answer, 'synthetic-final-answer');

  const blocked = applyReasoningStep(second.state, { hasAnswer: true, answer: 'must-not-replace' });
  assert.equal(blocked.state.count, 2);
  assert.equal(blocked.decision.reason, 'already-stopped');
  assert.equal(blocked.state.answer, 'synthetic-final-answer');

  const noAnswerStart = createRunState({ maxSteps: 1, isEnabled: true });
  const noAnswer = applyReasoningStep(noAnswerStart, { hasAnswer: false });
  assert.equal(noAnswer.state.count, 1);
  assert.equal(noAnswer.decision.stop, true);
  assert.equal(noAnswer.state.stopped, true);
  assert.equal(noAnswer.state.status, 'no-answer');
});

test('negative', () => {
  const start = createRunState({ maxSteps: 2, isEnabled: false });
  const first = applyReasoningStep(start, { hasAnswer: false });
  const second = applyReasoningStep(first.state, { hasAnswer: false });
  assert.equal(second.state.count, 2);
  assert.equal(second.state.stopped, false);
  assert.equal(second.decision.stop, false);
  assert.equal(second.decision.allowed, true);
  assert.equal(second.decision.reason, 'disabled');
  assert.equal(second.state.status, 'running');

  const third = applyReasoningStep(second.state, { hasAnswer: true, answer: 'continued-after-limit' });
  assert.equal(third.state.count, 3);
  assert.equal(third.state.stopped, false);
  assert.equal(third.decision.stop, false);
  assert.equal(third.decision.allowed, true);
  assert.equal(third.state.answer, 'continued-after-limit');
  assert.ok(third.state.status !== 'no-answer');
});

test('maximum step validation and boundary', () => {
  assert.equal(validateMaxSteps(1), 1);
  assert.equal(validateMaxSteps(20), 20);
  assert.throws(() => validateMaxSteps(0));
  assert.throws(() => validateMaxSteps(21));
  assert.throws(() => validateMaxSteps(1.5));
  assert.throws(() => validateMaxSteps('5'));
  assert.throws(() => validateMaxSteps(null));
});

test('missing maximum configuration is reported without stop', () => {
  const start = createRunState({});
  assert.equal(start.status, 'missing-config');
  assert.equal(start.missingConfig, 'maxReasoningSteps');
  assert.equal(start.maxSteps, null);
  const stepped = applyReasoningStep(start, { hasAnswer: false });
  assert.equal(stepped.state.count, 1);
  assert.equal(stepped.decision.stop, false);
  assert.equal(stepped.state.stopped, false);
  assert.equal(stepped.state.status, 'missing-config');
  assert.equal(stepped.state.missingConfig, 'maxReasoningSteps');
});

test('answer present before limit is retained when limit is reached', () => {
  const start = createRunState({ maxSteps: 2, isEnabled: true });
  const first = applyReasoningStep(start, { hasAnswer: true, answer: 'early-answer' });
  assert.equal(first.decision.stop, false);
  assert.equal(first.state.hasAnswer, true);
  assert.equal(first.state.answer, 'early-answer');
  const second = applyReasoningStep(first.state, { hasAnswer: false });
  assert.equal(second.decision.stop, true);
  assert.equal(second.state.status, 'stopped-with-answer');
  assert.equal(second.state.answer, 'early-answer');
});

test('step event classification and extraction', () => {
  assert.equal(isStepEndEvent({ type: 'step/end' }), true);
  assert.equal(isStepEndEvent({ type: 'turn/end' }), false);
  assert.equal(isStepEndEvent({ type: 'step/start' }), false);
  const input = extractStepInput({
    type: 'step/end',
    data: { hasAnswer: true, answer: 'event-answer', maxReasoningSteps: 3, enabled: false }
  });
  assert.equal(input.hasAnswer, true);
  assert.equal(input.answer, 'event-answer');
  assert.equal(input.maxSteps, 3);
  assert.equal(input.isEnabled, false);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('reasoningStepLimitStop');
  assert.ok(service, 'reasoningStepLimitStop service must be provided');
  const positiveId = 'rc-pos-' + globalThis.crypto.randomUUID();
  const noAnswerId = 'rc-no-' + globalThis.crypto.randomUUID();
  const disabledId = 'rc-off-' + globalThis.crypto.randomUUID();
  try {
    service.configureRun(positiveId, { maxSteps: 2, isEnabled: true });
    const first = service.recordStep(positiveId, { hasAnswer: false });
    assert.equal(first.count, 1);
    assert.equal(first.decision.stop, false);
    const second = service.recordStep(positiveId, { hasAnswer: true, answer: 'orchestration-answer' });
    assert.equal(second.count, 2);
    assert.equal(second.decision.stop, true);
    assert.equal(second.status, 'stopped-with-answer');
    assert.equal(second.answer, 'orchestration-answer');
    assert.equal(service.getRun(positiveId).status, 'stopped-with-answer');

    service.configureRun(noAnswerId, { maxSteps: 1, isEnabled: true });
    const noAnswer = service.recordStep(noAnswerId, { hasAnswer: false });
    assert.equal(noAnswer.decision.stop, true);
    assert.equal(noAnswer.status, 'no-answer');
    assert.equal(service.getRun(noAnswerId).stopped, true);

    service.configureRun(disabledId, { maxSteps: 2, isEnabled: false });
    service.recordStep(disabledId, { hasAnswer: false });
    const disabled = service.recordStep(disabledId, { hasAnswer: false });
    assert.equal(disabled.count, 2);
    assert.equal(disabled.decision.stop, false);
    assert.equal(disabled.state, undefined);
    assert.equal(disabled.status, 'running');
    assert.equal(service.getRun(disabledId).stopped, false);
  } finally {
    service.clearRun(positiveId);
    service.clearRun(noAnswerId);
    service.clearRun(disabledId);
  }
}
