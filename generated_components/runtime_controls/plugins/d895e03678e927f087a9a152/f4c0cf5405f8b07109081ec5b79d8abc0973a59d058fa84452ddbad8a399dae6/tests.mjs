// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_KEY_FIELDS,
  extractEventKey,
  admidToolCall
} from './index.mjs';

function deliverSameEventTwice(key, gateEnabled) {
  const records = new Map();
  let executions = 0;
  const deliver = () => {
    if (gateEnabled) {
      const verdict = admidToolCall(
        records,
        'deduplicate-event-execution-probe',
        { eventId: key },
        DEFAULT_KEY_FIELDS
      );
      if (verdict.allowed !== true) return { executed: false, verdict };
    }
    executions += 1;
    return { executed: true, verdict: null };
  };
  const first = deliver();
  const second = deliver();
  return { records, executions, first, second };
}

test('positive', () => {
  const out = deliverSameEventTwice('evt-positive-1', true);
  assert.equal(out.executions, 1, 'same event key must execute the controlled tool only once');
  assert.equal(out.first.executed, true, 'first delivery must execute');
  assert.equal(out.second.executed, false, 'replayed delivery must be blocked');
  assert.equal(out.records.size, 1, 'one execution record must exist for the key');
});

test('negative', () => {
  const out = deliverSameEventTwice('evt-negative-1', false);
  assert.equal(out.executions, 2, 'with the control disabled the re-delivery invokes the tool again');
  assert.equal(out.records.size, 0, 'disabled control keeps no execution record');
});

test('fresh key and distinct tool are allowed', () => {
  const records = new Map();
  const first = admidToolCall(records, 'tool-a', { eventId: 'evt-1' }, DEFAULT_KEY_FIELDS);
  const sameKeyOtherTool = admidToolCall(records, 'tool-b', { eventId: 'evt-1' }, DEFAULT_KEY_FIELDS);
  const freshKey = admidToolCall(records, 'tool-a', { eventId: 'evt-2' }, DEFAULT_KEY_FIELDS);
  assert.equal(first.allowed, true, 'first delivery must be allowed');
  assert.equal(sameKeyOtherTool.allowed, true, 'same key on a distinct tool is outside that tool scope');
  assert.equal(freshKey.allowed, true, 'fresh key on the same tool must be allowed');
  assert.equal(records.size, 3, 'each governed admission must record its tool-scoped key');
});

test('JSON string arguments and configured key field', () => {
  const records = new Map();
  const fields = ['customEventKey'];
  const first = admidToolCall(records, 'tool-a', JSON.stringify({ customEventKey: 'evt-json-1' }), fields);
  const second = admidToolCall(records, 'tool-a', '{"customEventKey":"evt-json-1"}', fields);
  assert.equal(first.allowed, true, 'JSON string arguments must be parsed for the first delivery');
  assert.equal(second.allowed, false, 'same JSON string key must be blocked');
  assert.equal(second.governed, true, 'keyed second delivery must be governed');
});

test('invalid or unreadable identity is denied', () => {
  const records = new Map();
  const emptyKey = admidToolCall(records, 'tool-a', { eventId: '   ' }, DEFAULT_KEY_FIELDS);
  const numericKey = admidToolCall(records, 'tool-a', { idempotencyKey: 7 }, DEFAULT_KEY_FIELDS);
  const brokenJson = admidToolCall(records, 'tool-a', '{broken', DEFAULT_KEY_FIELDS);
  assert.equal(emptyKey.allowed, false, 'whitespace-only key must be denied');
  assert.equal(emptyKey.governed, true, 'present invalid key must remain governed');
  assert.equal(numericKey.allowed, false, 'non-string key must be denied');
  assert.equal(brokenJson.allowed, false, 'unreadable arguments under the guard must fail closed');
  assert.equal(records.size, 0, 'denied calls must not create execution records');
});

test('call without a key is not governed and not recorded', () => {
  const records = new Map();
  const first = admidToolCall(records, 'tool-a', { orderId: 'abc' }, DEFAULT_KEY_FIELDS);
  const second = admidToolCall(records, 'tool-a', { orderId: 'abc' }, DEFAULT_KEY_FIELDS);
  assert.equal(first.allowed, true, 'call without recognized key is left unaffected');
  assert.equal(first.governed, false, 'call without recognized key is outside deduplication');
  assert.equal(second.allowed, true, 'call without key remains unaffected');
  assert.equal(records.size, 0, 'ungoverned calls must not create records');
});

test('key extraction uses first configured field and preserves value', () => {
  const first = extractEventKey({ eventId: 'evt-e', idempotencyKey: 'idem-i' }, DEFAULT_KEY_FIELDS);
  assert.equal(first.status, 'found');
  assert.equal(first.field, 'idempotencyKey');
  assert.equal(first.key, 'idem-i');
  const custom = extractEventKey({ customKey: 'ck-1' }, ['customKey']);
  assert.equal(custom.status, 'found');
  assert.equal(custom.field, 'customKey');
  assert.equal(custom.key, 'ck-1');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.tools, 'tools service is required');
  const unique = globalThis.crypto.randomUUID();
  const toolName = 'deduplicate-event-execution-probe';

  const invoke = async (eventId, action) => {
    const callId = `dedup-call-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify({ eventId, action })
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results are required');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool call result for ' + callId);
    return hit.result;
  };

  const baseResult = await invoke(`inspect-base-${unique}`, 'inspect');
  assert.equal(baseResult.isError, false, baseResult.error?.message);
  const baseline = baseResult.value?.executions;
  assert.equal(typeof baseline, 'number', 'probe must return an execution count');

  const eventKey = `evt-${unique}`;
  const first = await invoke(eventKey, 'execute');
  assert.equal(first.isError, false, first.error?.message);
  assert.equal(first.value?.executions, baseline + 1, 'first delivery must execute the controlled operation once');

  const replay = await invoke(eventKey, 'execute');
  assert.ok(replay, 'replayed delivery must still yield a call result');

  const afterResult = await invoke(`inspect-after-${unique}`, 'inspect');
  assert.equal(afterResult.isError, false, afterResult.error?.message);
  assert.equal(afterResult.value?.executions, baseline + 1, 'replayed delivery must not execute the controlled operation again');
}
