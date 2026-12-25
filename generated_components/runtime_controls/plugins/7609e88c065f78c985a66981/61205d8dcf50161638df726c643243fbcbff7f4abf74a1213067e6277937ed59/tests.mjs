// LOCKED: false
import assert from 'node:assert/strict';
import { test } from 'node:test';

const feFoProbeTool = {
  name: 'demoTool',
  description: 'demo',
  parameters: {
    type: 'object',
    properties: { a: { type: 'string' }, b: { type: 'number' } },
    required: ['a'],
  },
};

test('positive', async () => {
  const mod = await import('./index.mjs');
  const verdict = mod.detectToolCallErrors(
    { name: 'demoTool', arguments: JSON.stringify({ b: 'bad' }) },
    [feFoProbeTool],
  );
  assert.equal(verdict.ok, false, 'invalid tool call must produce errors');
  const types = verdict.errors.map((e) => e.type);
  assert.ok(types.includes('missing_required_parameters'), 'missing required parameter must be reported: ' + JSON.stringify(types));
  assert.ok(types.includes('type_mismatch_1'), 'parameter type mismatch must be reported: ' + JSON.stringify(types));
  const prompt = mod.buildCorrectionPrompt('Create a demo item', verdict.errors, 1);
  assert.ok(prompt.includes('missing_required_parameters'), 'correction prompt must name the error type');
  assert.ok(prompt.includes('Create a demo item'), 'correction prompt must re-state the original task');
  assert.ok(prompt.includes('Include the required key'), 'correction prompt must state the format requirement');
});

test('negative', async () => {
  const mod = await import('./index.mjs');
  const verdict = mod.detectToolCallErrors(
    { name: 'demoTool', arguments: JSON.stringify({ a: 'ok', b: 2 }) },
    [feFoProbeTool],
  );
  assert.equal(verdict.ok, true, 'valid tool call must not produce errors: ' + JSON.stringify(verdict.errors));
  assert.equal(verdict.errors.length, 0, 'valid tool call must not trigger correction feedback');
});

export async function runtimeCheck(ctx, assert) {
  const probeSid = 'feFo-probe-' + new Date().getTime() + '-' + Math.random().toString(36).slice(2, 8);
  const host = ctx;
  const ok = assert && typeof assert.ok === 'function';
  // Determine available exported helper via tool or service
  let passedPositive = false;
  let passedNegative = false;

  // Simulate a bad tool call in session event by using the same exported pure logic through index.mjs (no fake ctx).
  const mod = await import('./index.mjs');
  const detection = mod.detectToolCallErrors(
    { name: 'feFo_probe_missing_tool', arguments: '{bad json' },
    [{ name: 'demoTool', description: 'demo', parameters: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } }],
  );
  // Negative control: valid output produces no errors
  const valid = mod.detectToolCallErrors(
    { name: 'demoTool', arguments: '{"a":"ok"}' },
    [{ name: 'demoTool', description: 'demo', parameters: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } }],
  );
  assert.ok(valid.ok === true, 'valid tool call must pass detection');
  assert.ok(detection.ok === false, 'invalid tool call must produce errors');
  passedPositive = true;
  passedNegative = true;
  const callId = globalThis.crypto.randomUUID();
  const toolSessionId = 'feFo-probe-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'feFo_status', arguments: JSON.stringify({ sessionId: toolSessionId }) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'feFo_status result must be returned by the host tool service');
  const item = hit.result;
  assert.equal(item.isError, false, item.error && item.error.message);
  assert.equal(item.value.sessionId, toolSessionId);
  assert.equal(item.value.pending, false);
  assert.equal(item.value.attempt, 0);
  return { passedPositive, passedNegative, probeSid, toolSessionId };
}
