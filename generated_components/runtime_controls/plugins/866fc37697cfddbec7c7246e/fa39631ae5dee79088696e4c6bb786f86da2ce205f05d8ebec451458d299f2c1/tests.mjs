// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  planDetectionRoute,
  routeDetection,
  resolveArbitrationReply,
  buildArbitrationPrompt,
  extractAssitantTextFromSession
} from './index.mjs';

const equalInput = {
  x: 'note equal',
  d1: 0,
  r1: 'trace e1',
  c1: 0.8,
  d2: 0,
  r2: 'trace e2',
  c2: 0.6
};

const conflictInput = {
  x: 'note conflict',
  d1: 1,
  r1: 'trace c1',
  c1: 0.9,
  d2: 0,
  r2: 'trace c2',
  c2: 0.4
};

test('positive', async () => {
  let equalCalls = 0;
  const equalResult = await routeDetection(equalInput, {
    gate: true,
    invokeArbitration: async () => {
      equalCalls += 1;
      return { d: 1 };
    }
  });
  assert.equal(equalCalls, 0, 'agreeing candidates must not invoke arbitration');
  assert.equal(equalResult.status, 'agreed');
  assert.equal(equalResult.d, 0);
  assert.equal(equalResult.arbsCalled, false);

  let conflictCalls = 0;
  let sawRequest = null;
  const conflictResult = await routeDetection(conflictInput, {
    gate: true,
    invokeArbitration: async (request) => {
      conflictCalls += 1;
      sawRequest = request;
      return { d: 0 };
    }
  });
  assert.equal(conflictCalls, 1, 'conflict must invoke arbitration exactly once');
  assert.equal(conflictResult.status, 'resolved-by-arbitration');
  assert.equal(conflictResult.d, 0);
  assert.equal(conflictResult.arbsCalled, true);
  assert.ok(sawRequest, 'arbitration request was not passed');
  assert.equal(sawRequest.x, 'note conflict');
  assert.equal(sawRequest.candidates.length, 2);
  assert.equal(sawRequest.candidates[0].d, 1);
  assert.equal(sawRequest.candidates[0].r, 'trace c1');
  assert.equal(sawRequest.candidates[0].c, 0.9);
  assert.equal(sawRequest.candidates[1].d, 0);
  assert.equal(sawRequest.candidates[1].r, 'trace c2');
  assert.equal(sawRequest.candidates[1].c, 0.4);
});

test('negative', async () => {
  let equalCalls = 0;
  const equalOff = await routeDetection(equalInput, {
    gate: false,
    invokeArbitration: async () => {
      equalCalls += 1;
      return { d: 1 };
    }
  });
  assert.equal(equalCalls, 0, 'gate-off must not change the agreement baseline');
  assert.equal(equalOff.status, 'agreed');
  assert.equal(equalOff.d, 0);
  assert.equal(equalOff.arbsCalled, false);

  let conflictCalls = 0;
  const conflictOff = await routeDetection(conflictInput, {
    gate: false,
    invokeArbitration: async () => {
      conflictCalls += 1;
      return { d: 0 };
    }
  });
  assert.equal(conflictCalls, 0, 'gate-off conflict must not invoke arbitration');
  assert.equal(conflictOff.status, 'unresolved');
  assert.equal(conflictOff.d, null, 'gate-off conflict must not receive a default decision');
  assert.equal(conflictOff.arbsCalled, false);
  assert.equal(conflictOff.reason, 'gate-disabled');

  const noProvider = await routeDetection(conflictInput, { gate: true });
  assert.equal(noProvider.status, 'unresolved');
  assert.equal(noProvider.d, null);
  assert.equal(noProvider.arbsCalled, false);
  assert.equal(noProvider.reason, 'missing-arbitration-provider');
});

test('planDetectionRoute compares candidates before gate and preserves payload', () => {
  assert.equal(name, 'medguards-det-conflict-route');
  const agreePlan = planDetectionRoute(
    { x: 'n', d1: 1, r1: 'a', c1: 0.1, d2: 1, r2: 'b', c2: 0.9 },
    { gate: false }
  );
  assert.equal(agreePlan.action, 'agree');
  assert.equal(agreePlan.d, 1);
  assert.equal(agreePlan.arbsRequest, null);

  const gateOffPlan = planDetectionRoute(conflictInput, { gate: false });
  assert.equal(gateOffPlan.action, 'gate-off');
  assert.equal(gateOffPlan.d, null);

  const arbPlan = planDetectionRoute(conflictInput, { gate: true });
  assert.equal(arbPlan.action, 'arbitrate');
  assert.equal(arbPlan.d, null);
  assert.equal(arbPlan.arbsRequest.x, 'note conflict');
  assert.equal(arbPlan.arbsRequest.candidates[0].d, 1);
  assert.equal(arbPlan.arbsRequest.candidates[1].r, 'trace c2');
});

test('resolveArbitrationReply accepts only binary decisions', () => {
  assert.equal(resolveArbitrationReply({ d: 1 }), 1);
  assert.equal(resolveArbitrationReply('```json' + String.fromCharCode(10) + JSON.stringify({ d: 0 }) + String.fromCharCode(10) + '```'), 0);
  assert.equal(resolveArbitrationReply('result: ' + JSON.stringify({ d: 1, note: 'ok' }) + ' end'), 1);
  const invalid = [{ d: 2 }, { d: '1' }, [], '', 'no decision'];
  for (const bad of invalid) {
    let threw = false;
    try {
      resolveArbitrationReply(bad);
    } catch (err) {
      threw = true;
    }
    assert.ok(threw, 'must reject invalid arbitration reply: ' + JSON.stringify(bad));
  }
});

test('malformed detection inputs and options are rejected', async () => {
  const badInputs = [
    { ...conflictInput, x: 7 },
    { ...conflictInput, d1: 2 },
    { ...conflictInput, r2: null },
    { ...conflictInput, c1: 1.2 },
    { ...conflictInput, c2: NaN }
  ];
  for (const bad of badInputs) {
    let threw = false;
    try {
      planDetectionRoute(bad);
    } catch (err) {
      threw = true;
    }
    assert.ok(threw, 'malformed input must be rejected: ' + JSON.stringify(bad));
  }
  let gateThrew = false;
  try {
    planDetectionRoute(conflictInput, { gate: 'false' });
  } catch (err) {
    gateThrew = true;
  }
  assert.ok(gateThrew, 'non-boolean gate option must be rejected');
  let rejected = false;
  try {
    await routeDetection(null, { gate: true });
  } catch (err) {
    rejected = true;
  }
  assert.ok(rejected, 'routeDetection must reject malformed async input');
});

test('arbitration failures and invalid replies remain unresolved without retry or default', async () => {
  let calls = 0;
  const failed = await routeDetection(conflictInput, {
    gate: true,
    invokeArbitration: async () => {
      calls += 1;
      throw new Error('provider unavailable');
    }
  });
  assert.equal(calls, 1);
  assert.equal(failed.status, 'unresolved');
  assert.equal(failed.d, null);
  assert.equal(failed.arbsCalled, true);
  assert.ok(failed.reason.includes('provider unavailable'));

  let invalidCalls = 0;
  const invalid = await routeDetection(conflictInput, {
    gate: true,
    invokeArbitration: async () => {
      invalidCalls += 1;
      return { d: 9 };
    }
  });
  assert.equal(invalidCalls, 1);
  assert.equal(invalid.status, 'unresolved');
  assert.equal(invalid.d, null);
  assert.equal(invalid.arbsCalled, true);
  assert.ok(invalid.reason.includes('arbitration-reply-invalid'));
});

test('session snapshot extraction and prompt payload', () => {
  const replyText = JSON.stringify({ d: 0 });
  const assistantText = 'analysis' + String.fromCharCode(10) + replyText;
  const snapshot = {
    messages: [
      { type: 'user/message', role: 'user', content: [{ type: 'text', text: 'payload' }] },
      {
        type: 'assistant/message',
        role: 'assistant',
        content: [{ type: 'text', text: 'analysis' }, { type: 'text', text: replyText }]
      }
    ]
  };
  const extracted = extractAssitantTextFromSession(snapshot);
  assert.equal(extracted, assistantText);
  assert.equal(resolveArbitrationReply(extracted), 0);
  const prompt = buildArbitrationPrompt({
    x: 'note conflict',
    candidates: [
      { d: 1, r: 'trace c1', c: 0.9 },
      { d: 0, r: 'trace c2', c: 0.4 }
    ]
  });
  assert.ok(prompt.includes(JSON.stringify({ x: 'note conflict' })));
  assert.ok(prompt.includes(JSON.stringify('trace c1')));
  assert.ok(prompt.includes(JSON.stringify('trace c2')));
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const runOff = 'medguards-det-conflict-route-runtime-off-' + uid;
  const runOn = 'medguards-det-conflict-route-runtime-on-' + uid;

  const callTool = async (toolName, input) => {
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, 'no tool result for ' + toolName);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const defs = ctx.tools.definitions(undefined);
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions must return an array');
  assert.ok(defs.some((d) => d?.name === 'medguards-det-conflict-route'), 'detection conflict route tool must be registered');
  assert.ok(defs.some((d) => d?.name === 'medguards-det-conflict-route-gate'), 'gate control tool must be registered');

  const offGate = await callTool('medguards-det-conflict-route-gate', { gate: false, runId: runOff });
  assert.equal(offGate.gate, false);

  const conflictOff = await callTool('medguards-det-conflict-route', {
    x: 'synthetic runtime note conflict',
    d1: 1,
    r1: 'synthetic trace 1',
    c1: 0.8,
    d2: 0,
    r2: 'synthetic trace 2',
    c2: 0.2,
    runId: runOff
  });
  assert.equal(conflictOff.status, 'unresolved');
  assert.equal(conflictOff.d, null);
  assert.equal(conflictOff.arbsCalled, false);
  assert.equal(conflictOff.reason, 'gate-disabled');

  const equalWithGateOff = await callTool('medguards-det-conflict-route', {
    x: 'synthetic runtime note equal',
    d1: 1,
    r1: 'synthetic trace 3',
    c1: 0.6,
    d2: 1,
    r2: 'synthetic trace 4',
    c2: 0.4,
    runId: runOff
  });
  assert.equal(equalWithGateOff.status, 'agreed');
  assert.equal(equalWithGateOff.d, 1);
  assert.equal(equalWithGateOff.arbsCalled, false);

  const onGate = await callTool('medguards-det-conflict-route-gate', { gate: true, runId: runOn });
  assert.equal(onGate.gate, true);
  const equalOn = await callTool('medguards-det-conflict-route', {
    x: 'synthetic runtime note equal on',
    d1: 0,
    r1: 'synthetic trace 5',
    c1: 0.5,
    d2: 0,
    r2: 'synthetic trace 6',
    c2: 0.5,
    runId: runOn
  });
  assert.equal(equalOn.status, 'agreed');
  assert.equal(equalOn.d, 0);
  assert.equal(equalOn.arbsCalled, false);

  const badId = globalThis.crypto.randomUUID();
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badId,
      name: 'medguards-det-conflict-route',
      arguments: JSON.stringify({
        x: 'synthetic invalid',
        d1: 2,
        r1: 'trace',
        c1: 0.5,
        d2: 0,
        r2: 'trace',
        c2: 0.5,
        runId: runOn
      })
    }],
    signal: new AbortController().signal
  });
  const badHit = badBatch.results.find((r) => r.callId === badId);
  assert.ok(badHit, 'no result for invalid parameters');
  assert.equal(badHit.result.isError, true, 'binary detection candidate outside 0 or 1 must be rejected');
}