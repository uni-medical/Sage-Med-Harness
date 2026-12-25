// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { processModelOutput, validateAgainstSchema, clearSessionState } from './index.mjs';
const schema = { type: 'object', required: ['answer'], properties: { answer: { type: 'integer' } }, additionalProperties: false };
test('positive', async () => {
  const stateA = new Map();
  const callsA = [];
  const accepted = await processModelOutput({
    sessionId: 'positive-session-a',
    stepId: 'step-a',
    isLocal: true,
    canSetTemperature: true,
    output: { answer: 'bad' },
    schema,
    invokeRetry: async (options) => {
      callsA.push(options.temperature);
      return { answer: 7 };
    },
  }, stateA, { ruleEnabled: true });
  assert.equal(callsA.length, 1);
  assert.equal(callsA[0], 0.2);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.applied, true);
  assert.equal(accepted.retried, true);
  assert.equal(accepted.temperature, 0.2);
  assert.deepEqual(accepted.value, { answer: 7 });
  assert.ok(!Object.hasOwn(accepted, 'missing'));
  const stateB = new Map();
  const callsB = [];
  const missing = await processModelOutput({
    sessionId: 'positive-session-b',
    stepId: 'step-b',
    isLocal: true,
    canSetTemperature: true,
    output: { answer: 'still-bad' },
    schema,
    invokeRetry: async (options) => {
      callsB.push(options.temperature);
      return { answer: 'still-bad' };
    },
  }, stateB, { ruleEnabled: true });
  assert.equal(callsB.length, 1);
  assert.equal(callsB[0], 0.2);
  assert.equal(missing.status, 'missing');
  assert.equal(missing.missing, true);
  assert.equal(missing.applied, true);
  assert.equal(missing.retried, true);
  assert.ok(!Object.hasOwn(missing, 'value'));
  let extraCalls = 0;
  const duplicate = await processModelOutput({
    sessionId: 'positive-session-b',
    stepId: 'step-b',
    isLocal: true,
    canSetTemperature: true,
    output: { answer: 'still-bad' },
    schema,
    invokeRetry: async () => {
      extraCalls += 1;
      return { answer: 9 };
    },
  }, stateB, { ruleEnabled: true });
  assert.equal(extraCalls, 0);
  assert.equal(duplicate.cached, true);
  assert.equal(duplicate.status, 'missing');
  assert.equal(duplicate.missing, true);
  assert.equal(duplicate.retried, true);
  assert.ok(!Object.hasOwn(duplicate, 'value'));
});
test('negative', async () => {
  const stateValid = new Map();
  let validRetryCalls = 0;
  const valid = await processModelOutput({
    sessionId: 'negative-session-a',
    stepId: 'step-a',
    isLocal: true,
    canSetTemperature: true,
    output: { answer: 4 },
    schema,
    invokeRetry: async () => {
      validRetryCalls += 1;
      return { answer: 5 };
    },
  }, stateValid, { ruleEnabled: true });
  assert.equal(validRetryCalls, 0);
  assert.equal(valid.status, 'accepted');
  assert.equal(valid.applied, false);
  assert.equal(valid.retried, false);
  assert.deepEqual(valid.value, { answer: 4 });
  const stateDisabled = new Map();
  let disabledCalls = 0;
  const disabled = await processModelOutput({
    sessionId: 'negative-session-b',
    stepId: 'step-b',
    isLocal: true,
    canSetTemperature: true,
    output: { answer: 'bad' },
    schema,
    invokeRetry: async () => {
      disabledCalls += 1;
      return { answer: 5 };
    },
  }, stateDisabled, { ruleEnabled: false });
  assert.equal(disabledCalls, 0);
  assert.equal(disabled.status, 'missing');
  assert.equal(disabled.missing, true);
  assert.equal(disabled.applied, false);
  assert.equal(disabled.retried, false);
  assert.ok(!Object.hasOwn(disabled, 'value'));
});
test('out-of-scope-hosted-call-is-not-retried', async () => {
  const state = new Map();
  let calls = 0;
  const result = await processModelOutput({
    sessionId: 'scope-session',
    stepId: 'scope-step',
    isLocal: true,
    canSetTemperature: false,
    output: { answer: 'bad' },
    schema,
    invokeRetry: async () => {
      calls += 1;
      return { answer: 5 };
    },
  }, state, { ruleEnabled: true });
  assert.equal(calls, 0);
  assert.equal(result.status, 'unhandled');
  assert.equal(result.applied, false);
  assert.equal(result.retried, false);
  assert.equal(state.size, 0);
});
test('state-isolation-and-cleanup', async () => {
  const state = new Map();
  let callsA = 0;
  let callsB = 0;
  const a = await processModelOutput({
    sessionId: 'iso-a',
    stepId: 'same-step',
    isLocal: true,
    canSetTemperature: true,
    output: { answer: 'bad' },
    schema,
    invokeRetry: async () => {
      callsA += 1;
      return { answer: 1 };
    },
  }, state, { ruleEnabled: true });
  const b = await processModelOutput({
    sessionId: 'iso-b',
    stepId: 'same-step',
    isLocal: true,
    canSetTemperature: true,
    output: { answer: 'bad' },
    schema,
    invokeRetry: async () => {
      callsB += 1;
      return { answer: 2 };
    },
  }, state, { ruleEnabled: true });
  assert.equal(callsA, 1);
  assert.equal(callsB, 1);
  assert.equal(a.value.answer, 1);
  assert.equal(b.value.answer, 2);
  clearSessionState(state, 'iso-a');
  let callsA2 = 0;
  const a2 = await processModelOutput({
    sessionId: 'iso-a',
    stepId: 'same-step',
    isLocal: true,
    canSetTemperature: true,
    output: { answer: 'bad' },
    schema,
    invokeRetry: async () => {
      callsA2 += 1;
      return { answer: 3 };
    },
  }, state, { ruleEnabled: true });
  assert.equal(callsA2, 1);
  assert.equal(a2.value.answer, 3);
  let callsB2 = 0;
  const b2 = await processModelOutput({
    sessionId: 'iso-b',
    stepId: 'same-step',
    isLocal: true,
    canSetTemperature: true,
    output: { answer: 'bad' },
    schema,
    invokeRetry: async () => {
      callsB2 += 1;
      return { answer: 4 };
    },
  }, state, { ruleEnabled: true });
  assert.equal(callsB2, 0);
  assert.equal(b2.cached, true);
  assert.equal(b2.value.answer, 2);
});
test('schema-validation-and-invalid-inputs', async () => {
  assert.equal(validateAgainstSchema({ answer: 3 }, schema), true);
  assert.equal(validateAgainstSchema({ answer: '3' }, schema), false);
  assert.equal(validateAgainstSchema({ answer: 3, extra: true }, schema), false);
  assert.equal(validateAgainstSchema({}, schema), false);
  assert.throws(() => validateAgainstSchema(1, { $ref: '#/x' }), /Unsupported schema keyword/);
  let threw = null;
  try {
    await processModelOutput({ sessionId: '', stepId: 's', isLocal: true, canSetTemperature: true, output: {}, schema }, new Map());
  } catch (error) {
    threw = error;
  }
  assert.ok(threw instanceof Error);
  assert.ok(threw.message.includes('sessionId'));
  let threwMissingCallback = null;
  try {
    await processModelOutput({ sessionId: 's', stepId: 's', isLocal: true, canSetTemperature: true, output: { answer: 'bad' }, schema }, new Map(), { ruleEnabled: true });
  } catch (error) {
    threwMissingCallback = error;
  }
  assert.ok(threwMissingCallback instanceof Error);
  assert.ok(threwMissingCallback.message.includes('invokeRetry'));
});
export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medRetrySchemaFailureOnce');
  assert.ok(service && typeof service.processModelOutput === 'function', 'medRetrySchemaFailureOnce service must be provided');
  assert.ok(typeof service.clearSession === 'function', 'clearSession must be provided');
  const sessionId = globalThis.crypto.randomUUID();
  const stepAccepted = globalThis.crypto.randomUUID();
  const stepValid = globalThis.crypto.randomUUID();
  const stepMissing = globalThis.crypto.randomUUID();
  const schema = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } }, additionalProperties: false };
  const calls = [];
  try {
    const accepted = await service.processModelOutput({
      sessionId,
      stepId: stepAccepted,
      isLocal: true,
      canSetTemperature: true,
      output: { ok: 'bad' },
      schema,
      invokeRetry: async (options) => {
        calls.push(options.temperature);
        return { ok: true };
      },
    });
    assert.equal(calls.length, 1, 'one retry call expected');
    assert.equal(calls[0], 0.2, 'retry temperature must be 0.2');
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.retried, true);
    assert.equal(accepted.value.ok, true);
    const duplicate = await service.processModelOutput({
      sessionId,
      stepId: stepAccepted,
      isLocal: true,
      canSetTemperature: true,
      output: { ok: 'bad' },
      schema,
      invokeRetry: async () => {
        calls.push(-1);
        return { ok: true };
      },
    });
    assert.equal(calls.length, 1, 'duplicate step must not retry again');
    assert.equal(duplicate.cached, true);
    assert.equal(duplicate.status, 'accepted');
    let validCalls = 0;
    const valid = await service.processModelOutput({
      sessionId,
      stepId: stepValid,
      isLocal: true,
      canSetTemperature: true,
      output: { ok: true },
      schema,
      invokeRetry: async () => {
        validCalls += 1;
        return { ok: true };
      },
    });
    assert.equal(validCalls, 0, 'valid output must not retry');
    assert.equal(valid.status, 'accepted');
    assert.equal(valid.retried, false);
    let missingCalls = 0;
    const missing = await service.processModelOutput({
      sessionId,
      stepId: stepMissing,
      isLocal: true,
      canSetTemperature: true,
      output: { ok: 'bad' },
      schema,
      invokeRetry: async () => {
        missingCalls += 1;
        return { ok: 'still-bad' };
      },
    });
    assert.equal(missingCalls, 1, 'failed retry must happen exactly once');
    assert.equal(missing.status, 'missing');
    assert.equal(missing.missing, true);
    assert.ok(!Object.hasOwn(missing, 'value'), 'missing result must not carry substitute value');
  } finally {
    service.clearSession(sessionId);
  }
}