// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from './index.mjs';
let runtimeProbeSequence = 0;
test('positive', () => {
  const initial = plugin.createPipeState();
  const payload = { token: 'raw-result-value', size: 4096 };
  const step = plugin.applyTaskResult(
    initial,
    { sessionId: 'session-positive', taskId: 'task-positive', intermediate: true, result: payload },
    () => 'key-positive-1'
  );
  assert.equal(step.outcome.stored, true);
  assert.equal(step.outcome.key, 'key-positive-1');
  assert.deepEqual(plugin.getSessionKeys(step.state, 'session-positive'), ['key-positive-1']);
  const entry = plugin.readPipeEntry(step.state, 'session-positive', 'key-positive-1');
  assert.ok(entry);
  assert.equal(entry.taskId, 'task-positive');
  assert.deepEqual(entry.result, payload);
  const prompt = plugin.renderPipeSection(step.state, 'session-positive');
  assert.ok(prompt.includes('key-positive-1'));
  assert.equal(prompt.includes('raw-result-value'), false);
  assert.equal(plugin.getSessionKeys(initial, 'session-positive').length, 0);
});
test('negative', () => {
  const initial = plugin.createPipeState();
  let keyCalls = 0;
  const payload = { token: 'direct-result-value', size: 1024 };
  const step = plugin.applyTaskResult(
    initial,
    { sessionId: 'session-negative', taskId: 'task-negative', intermediate: false, result: payload },
    () => {
      keyCalls += 1;
      return 'key-not-used';
    }
  );
  assert.equal(keyCalls, 0);
  assert.equal(step.outcome.stored, false);
  assert.equal(step.outcome.key, null);
  assert.equal(step.state, initial);
  assert.deepEqual(plugin.getSessionKeys(step.state, 'session-negative'), []);
  assert.equal(plugin.renderPipeSection(step.state, 'session-negative'), '');
  assert.deepEqual(plugin.extractPipeKeys({ sections: [{ text: plugin.renderPipeSection(step.state, 'session-negative') }] }), []);
});
test('accumulates-keys-in-order', () => {
  const first = plugin.applyTaskResult(
    plugin.createPipeState(),
    { sessionId: 'session-order', taskId: 'task-one', intermediate: true, result: { value: 'one' } },
    () => 'key-one'
  );
  const second = plugin.applyTaskResult(
    first.state,
    { sessionId: 'session-order', taskId: 'task-two', intermediate: true, result: { value: 'two' } },
    () => 'key-two'
  );
  assert.deepEqual(plugin.getSessionKeys(second.state, 'session-order'), ['key-one', 'key-two']);
  const prompt = plugin.renderPipeSection(second.state, 'session-order');
  assert.deepEqual(plugin.extractPipeKeys({ sections: [{ text: prompt }] }), ['key-one', 'key-two']);
  assert.equal(prompt.includes('value'), false);
});
test('session-isolation', () => {
  const a = plugin.applyTaskResult(
    plugin.createPipeState(),
    { sessionId: 'session-a', taskId: 'task-a', intermediate: true, result: { value: 'a' } },
    () => 'key-a'
  );
  const b = plugin.applyTaskResult(
    a.state,
    { sessionId: 'session-b', taskId: 'task-b', intermediate: true, result: { value: 'b' } },
    () => 'key-b'
  );
  assert.deepEqual(plugin.getSessionKeys(b.state, 'session-a'), ['key-a']);
  assert.deepEqual(plugin.getSessionKeys(b.state, 'session-b'), ['key-b']);
  assert.equal(plugin.renderPipeSection(b.state, 'session-a').includes('key-b'), false);
  assert.equal(plugin.renderPipeSection(b.state, 'session-c'), '');
  assert.equal(plugin.readPipeEntry(b.state, 'session-b', 'key-a'), null);
});
test('session-resolution-and-extraction', () => {
  assert.equal(plugin.resolveSessionId(null), 'default');
  assert.equal(plugin.resolveSessionId({ session: { id: 'direct-session' }, agent: { session: { id: 'ignored-agent' } } }), 'direct-session');
  assert.equal(plugin.resolveSessionId({ agent: { session: { id: 'agent-session' } } }), 'agent-session');
  assert.equal(plugin.resolveSessionId({ exec: { agent: { session: { id: 'exec-session' } } } }), 'exec-session');
  const step = plugin.applyTaskResult(
    plugin.createPipeState(),
    { sessionId: 'session-x', taskId: 'task-x', intermediate: true, result: { value: 'x' } },
    () => 'key-x'
  );
  const text = plugin.renderPipeSection(step.state, 'session-x');
  assert.deepEqual(plugin.extractPipeKeys({ sections: [{ text: 'prefix' }, { text }], contexts: [] }), ['key-x']);
  assert.deepEqual(plugin.extractPipeKeys({ sections: [] }), []);
});
test('invalid-input', () => {
  assert.throws(() => plugin.validateRecordArgs(null), /plain object/);
  assert.throws(() => plugin.validateRecordArgs({ taskId: '   ', intermediate: true, result: 1 }), /taskId/);
  assert.throws(() => plugin.validateRecordArgs({ taskId: 'task', intermediate: 'true', result: 1 }), /intermediate/);
  assert.throws(() => plugin.validateRecordArgs({ taskId: 'task', intermediate: true }), /result is required/);
  assert.throws(() => plugin.applyTaskResult({ sessions: {} }, { sessionId: 's', taskId: 't', intermediate: true, result: 1 }, () => 'k'), /invalid Data Pipe state/);
  assert.throws(() => plugin.applyTaskResult(plugin.createPipeState(), { sessionId: 's', taskId: 't', intermediate: true, result: 1 }, () => ''), /generated key/);
  const first = plugin.applyTaskResult(plugin.createPipeState(), { sessionId: 's', taskId: 't1', intermediate: true, result: 1 }, () => 'same-key');
  assert.throws(() => plugin.applyTaskResult(first.state, { sessionId: 's', taskId: 't2', intermediate: true, result: 2 }, () => 'same-key'), /duplicate Data Pipe key/);
});
export async function runtimeCheck(ctx, assert) {
  const uniqueTag = 'cm-' + Date.now().toString(36) + '-' + (++runtimeProbeSequence);
  const callRecord = async (label, args) => {
    const callId = uniqueTag + '-' + label;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: plugin.RECORD_TOOL_NAME,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result for ' + label);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const before = await ctx.systemPrompt.assemble({});
  const beforeKeys = plugin.extractPipeKeys(before);
  const directPayload = { marker: 'direct-value-' + uniqueTag, size: 2048 };
  const directOutcome = await callRecord('direct', {
    taskId: uniqueTag + '-direct',
    intermediate: false,
    result: directPayload
  });
  assert.equal(directOutcome.stored, false);
  assert.equal(directOutcome.key, null);
  const afterDirect = await ctx.systemPrompt.assemble({});
  const afterDirectKeys = plugin.extractPipeKeys(afterDirect);
  assert.deepEqual(afterDirectKeys, beforeKeys);
  assert.equal(JSON.stringify(afterDirect).includes('direct-value-' + uniqueTag), false);
  const intermediatePayload = { marker: 'intermediate-value-' + uniqueTag, size: 4096 };
  const intermediateOutcome = await callRecord('intermediate', {
    taskId: uniqueTag + '-intermediate',
    intermediate: true,
    result: intermediatePayload
  });
  assert.equal(intermediateOutcome.stored, true);
  assert.equal(typeof intermediateOutcome.key, 'string');
  assert.ok(intermediateOutcome.key.length > 0);
  assert.equal(beforeKeys.includes(intermediateOutcome.key), false);
  const afterPositive = await ctx.systemPrompt.assemble({});
  const afterPositiveKeys = plugin.extractPipeKeys(afterPositive);
  assert.ok(afterPositiveKeys.includes(intermediateOutcome.key), 'Task Planner prompt includes the Data Pipe key');
  assert.equal(afterPositiveKeys.length, beforeKeys.length + 1);
  assert.equal(JSON.stringify(afterPositive).includes('intermediate-value-' + uniqueTag), false);
}