// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_ATTEMPTS,
  beginRecord,
  buildFollowupPayload,
  commitResend,
  evaluateResponse,
  markDispatchFailure,
  parseStructured,
  validateValue
} from './index.mjs';

const SCHEMA = {
  type: 'object',
  properties: {
    value: { type: 'integer' },
    label: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } }
  },
  required: ['value', 'label'],
  additionalProperties: false
};

test('positive', () => {
  let record = beginRecord({
    requestId: 'positive-request',
    sessionId: 'positive-session',
    prompt: 'Respond with JSON.',
    outputSchema: SCHEMA
  });
  assert.equal(record.status, 'awaiting_response');
  assert.equal(record.attempts, 1);
  const first = evaluateResponse(record, 'this is not json', { turnActive: false });
  assert.equal(first.outcome, 'resend');
  assert.equal(first.error, 'invalid_json');
  assert.equal(first.record.attempts, 1);
  record = commitResend(first.record);
  assert.equal(record.attempts, 2);
  assert.equal(record.status, 'awaiting_response');
  const payload = buildFollowupPayload('Respond with JSON.', 'followup-1');
  assert.deepEqual(payload, {
    id: 'followup-1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Respond with JSON.' }]
  });
  const second = evaluateResponse(record, JSON.stringify({ value: 5, label: 'ok' }), { turnActive: false });
  assert.equal(second.outcome, 'success');
  assert.equal(second.record.status, 'succeeded');
  assert.equal(second.record.attempts, 2);
  assert.deepEqual(second.result, { value: 5, label: 'ok' });
});

test('negative', () => {
  const record = beginRecord({
    requestId: 'negative-request',
    sessionId: 'negative-session',
    prompt: 'Respond with JSON.',
    outputSchema: SCHEMA
  });
  const result = evaluateResponse(record, JSON.stringify({ value: 5, label: 'ok' }), { turnActive: false });
  assert.equal(result.outcome, 'success');
  assert.equal(result.record.status, 'succeeded');
  assert.equal(result.record.attempts, 1);
  assert.deepEqual(result.result, { value: 5, label: 'ok' });
});

test('three-failure-limit', () => {
  assert.equal(MAX_ATTEMPTS, 3);
  let record = beginRecord({
    requestId: 'limit-request',
    sessionId: 'limit-session',
    prompt: 'Respond with JSON.',
    outputSchema: SCHEMA
  });
  let decision = evaluateResponse(record, 'bad-1', { turnActive: false });
  assert.equal(decision.outcome, 'resend');
  record = commitResend(decision.record);
  assert.equal(record.attempts, 2);
  decision = evaluateResponse(record, 'bad-2', { turnActive: false });
  assert.equal(decision.outcome, 'resend');
  record = commitResend(decision.record);
  assert.equal(record.attempts, 3);
  decision = evaluateResponse(record, 'bad-3', { turnActive: false });
  assert.equal(decision.outcome, 'failed');
  assert.equal(decision.record.status, 'failed');
  assert.equal(decision.record.failureKind, 'parse_exhausted');
  assert.equal(decision.record.attempts, 3);
  assert.equal(decision.error, 'invalid_json');
});

test('turn-active-queues-retry', () => {
  const record = beginRecord({
    requestId: 'queue-request',
    sessionId: 'queue-session',
    prompt: 'Respond with JSON.',
    outputSchema: SCHEMA
  });
  const queued = evaluateResponse(record, 'bad', { turnActive: true });
  assert.equal(queued.outcome, 'queue');
  assert.equal(queued.record.status, 'retry_queued');
  assert.equal(queued.record.attempts, 1);
  const advanced = commitResend(queued.record);
  assert.equal(advanced.status, 'awaiting_response');
  assert.equal(advanced.attempts, 2);
});

test('schema-validation', () => {
  const parsed = parseStructured(JSON.stringify({ value: 4, label: 'x', tags: ['a', 'b'] }), SCHEMA);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, { value: 4, label: 'x', tags: ['a', 'b'] });
  const missing = parseStructured(JSON.stringify({ value: 4 }), SCHEMA);
  assert.equal(missing.ok, false);
  assert.ok(missing.error.includes('required'));
  const extra = parseStructured(JSON.stringify({ value: 4, label: 'x', unknown: 1 }), SCHEMA);
  assert.equal(extra.ok, false);
  assert.ok(extra.error.includes('additional'));
  const wrong = parseStructured(JSON.stringify({ value: '4', label: 'x' }), SCHEMA);
  assert.equal(wrong.ok, false);
  const badItem = parseStructured(JSON.stringify({ value: 4, label: 'x', tags: [1] }), SCHEMA);
  assert.equal(badItem.ok, false);
  assert.equal(validateValue({ value: 4, label: 'x' }, SCHEMA), null);
  assert.throws(() => beginRecord({ requestId: 'r', sessionId: 's', prompt: 'p', outputSchema: null }), /outputSchema/);
  assert.throws(() => parseStructured('{}', null), /outputSchema/);
  const failed = markDispatchFailure({ requestId: 'r', sessionId: 's', status: 'awaiting_response', attempts: 1 }, 'no agent');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failureKind, 'dispatch');
  assert.equal(failed.attempts, 1);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('parseFailureRequestRetry');
  assert.ok(service, 'parseFailureRequestRetry service must be registered');
  const token = globalThis.crypto.randomUUID();
  const requestId = 'runtime-request-' + token;
  const sessionId = 'runtime-session-' + token;
  const outputSchema = {
    type: 'object',
    properties: {
      value: { type: 'integer' },
      label: { type: 'string' }
    },
    required: ['value', 'label'],
    additionalProperties: false
  };
  try {
    const b = service.begin({ requestId, sessionId, prompt: 'Return value and label as JSON.', outputSchema });
    assert.equal(b.accepted, true);
    assert.equal(b.status, 'awaiting_response');
    assert.equal(b.attempts, 1);
    const d = service.submit({ requestId, sessionId, responseText: JSON.stringify({ value: 7, label: 'ok' }) });
    assert.equal(d.accepted, true);
    assert.equal(d.status, 'succeeded');
    assert.equal(d.attempts, 1);
    assert.equal(d.resent, false);
    assert.deepEqual(d.result, { value: 7, label: 'ok' });
    const p = service.status({ requestId, sessionId });
    assert.equal(p.status, 'succeeded');
    assert.equal(p.attempts, 1);
    service.clear({ requestId, sessionId });
    const r = service.status({ requestId, sessionId });
    assert.equal(r.status, 'not_found');
  } finally {
    if (service && typeof service.clear === 'function') {
      service.clear({ requestId, sessionId });
    }
  }
}