// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, submitToolName, gateToolName, computeFeedback } from './index.mjs';
const baseCandidate = {
  label: 'unknown',
  trace: ['premise A checked', 'style P applied', 'context kept']
};
const cf = [
  { op: 'set-label', text: 'entailed' },
  { op: 'replace', index: 0, text: 'premise A verified' }
];
const cp = [
  { op: 'append', text: 'missing check added' }
];
test('positive', () => {
  const out = computeFeedback(baseCandidate, true, cf, cp);
  assert.deepEqual(out, {
    action: 'refined',
    changed: true,
    candidate: {
      label: 'entailed',
      trace: ['premise A verified', 'style P applied', 'context kept', 'missing check added']
    }
  });
  assert.deepEqual(baseCandidate, {
    label: 'unknown',
    trace: ['premise A checked', 'style P applied', 'context kept']
  });
});
test('negative', () => {
  const out = computeFeedback(baseCandidate, false, cf, cp);
  assert.deepEqual(out, {
    action: 'pass',
    changed: false,
    candidate: {
      label: 'unknown',
      trace: ['premise A checked', 'style P applied', 'context kept']
    }
  });
});
test('feedback preserves untouched fields', () => {
  const candidate = { label: 'x', trace: ['a'], source: 'solver' };
  const out = computeFeedback(candidate, true, [], [{ op: 'append', text: 'b' }]);
  assert.deepEqual(out, {
    action: 'refined',
    changed: true,
    candidate: { label: 'x', trace: ['a', 'b'], source: 'solver' }
  });
});
test('feedback rejects malformed input', () => {
  assert.throws(() => computeFeedback(baseCandidate, 'true', [], []), Error);
  assert.throws(() => computeFeedback(baseCandidate, true, [{ op: 'replace', index: 99, text: 'x' }], []), Error);
  assert.throws(() => computeFeedback(baseCandidate, true, [{ op: 'unknown' }], []), Error);
  assert.throws(() => computeFeedback({ label: 'x', trace: [1] }, true, [], []), Error);
});
test('plugin metadata', () => {
  assert.equal(name, 'carenli-evaluation-feedback');
  assert.deepEqual(inject, ['tools']);
});
export async function runtimeCheck(ctx, assert) {
  const callTool = async (toolName, input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'tool result missing');
    return hit.result;
  };
  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(definitions.some((item) => item.name === submitToolName), 'submit tool is not registered');
  assert.ok(definitions.some((item) => item.name === gateToolName), 'gate tool is not registered');
  const candidateId = globalThis.crypto.randomUUID();
  const candidate = { label: 'unknown', trace: ['premise A checked', 'style P applied'] };
  const submitItem = await callTool(submitToolName, {
    candidateId,
    candidate,
    v: true,
    cf: [{ op: 'set-label', text: 'entailed' }, { op: 'replace', index: 0, text: 'premise A verified' }],
    cp: [{ op: 'append', text: 'missing check added' }]
  });
  assert.equal(submitItem.isError, false, submitItem.error?.message);
  assert.equal(submitItem.value.accepted, true);
  assert.equal(submitItem.value.status, 'flagged');
  const gateItem = await callTool(gateToolName, { candidateId });
  assert.equal(gateItem.isError, false, gateItem.error?.message);
  assert.equal(gateItem.value.allowed, true);
  assert.equal(gateItem.value.action, 'refined');
  assert.equal(gateItem.value.changed, true);
  assert.deepEqual(gateItem.value.candidate, {
    label: 'entailed',
    trace: ['premise A verified', 'style P applied', 'missing check added']
  });
  const clearId = globalThis.crypto.randomUUID();
  const clearSubmit = await callTool(submitToolName, {
    candidateId: clearId,
    candidate: { label: 'unknown', trace: ['premise A checked', 'style P applied'] },
    v: false,
    cf: [{ op: 'set-label', text: 'entailed' }, { op: 'replace', index: 0, text: 'premise A verified' }],
    cp: [{ op: 'append', text: 'missing check added' }]
  });
  assert.equal(clearSubmit.isError, false, clearSubmit.error?.message);
  assert.equal(clearSubmit.value.status, 'clear');
  const clearGate = await callTool(gateToolName, { candidateId: clearId });
  assert.equal(clearGate.isError, false, clearGate.error?.message);
  assert.equal(clearGate.value.allowed, true);
  assert.equal(clearGate.value.action, 'pass');
  assert.equal(clearGate.value.changed, false);
  assert.deepEqual(clearGate.value.candidate, {
    label: 'unknown',
    trace: ['premise A checked', 'style P applied']
  });
  const unknownId = globalThis.crypto.randomUUID();
  const unknownGate = await callTool(gateToolName, { candidateId: unknownId });
  assert.equal(unknownGate.isError, false, unknownGate.error?.message);
  assert.equal(unknownGate.value.allowed, false);
  assert.equal(unknownGate.value.reason, 'no-evaluation');
}
