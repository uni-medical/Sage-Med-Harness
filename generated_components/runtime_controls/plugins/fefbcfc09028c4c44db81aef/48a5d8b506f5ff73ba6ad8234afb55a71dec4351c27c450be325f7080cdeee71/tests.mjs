// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_NAME,
  computeSynthesis,
  createSessionController,
  resolveSessionKey
} from './index.mjs';

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const observation = (iteration, prompt, f1, critiques = ['c']) => ({
  iteration,
  prompt,
  f1,
  critiques,
  standardProcedure: 'S'
});

test('positive', () => {
  const result = computeSynthesis(
    { iteration: 0, prompt: 'P0', f1: 0.8 },
    observation(1, 'P1', 0.7)
  );
  assert.equal(result.request.status, 'ready');
  assert.equal(result.request.reverted, true);
  assert.equal(result.request.basePrompt, 'P0');
  assert.equal(result.request.baseF1, 0.8);
  assert.equal(result.request.failedPrompt, 'P1');
  assert.deepEqual(result.request.critiques, ['c']);
  assert.equal(result.request.standardProcedure, 'S');
  assert.deepEqual(result.nextState, { iteration: 1, prompt: 'P1', f1: 0.7 });
});

test('negative', () => {
  const result = computeSynthesis(
    { iteration: 0, prompt: 'P0', f1: 0.8 },
    observation(1, 'P1', 0.8)
  );
  assert.equal(result.request.status, 'ready');
  assert.equal(result.request.reverted, false);
  assert.equal(result.request.basePrompt, 'P1');
  assert.equal(result.request.baseF1, 0.8);
  assert.equal(hasOwn(result.request, 'failedPrompt'), false);
  assert.deepEqual(result.nextState, { iteration: 1, prompt: 'P1', f1: 0.8 });
});

test('iteration zero is regular without previous state', () => {
  const result = computeSynthesis(
    null,
    observation(0, 'P0', 0.1, [])
  );
  assert.equal(result.request.status, 'ready');
  assert.equal(result.request.reverted, false);
  assert.equal(result.request.basePrompt, 'P0');
  assert.equal(result.request.baseF1, 0.1);
  assert.equal(hasOwn(result.request, 'failedPrompt'), false);
});

test('greater F1 remains regular', () => {
  const result = computeSynthesis(
    { iteration: 0, prompt: 'P0', f1: 0.5 },
    observation(1, 'P1', 0.6)
  );
  assert.equal(result.request.reverted, false);
  assert.equal(result.request.basePrompt, 'P1');
  assert.equal(hasOwn(result.request, 'failedPrompt'), false);
});

test('t > 0 blocks when previous iteration state is missing or non-adjacent', () => {
  const missing = computeSynthesis(null, observation(1, 'P1', 0.7));
  assert.equal(missing.request.status, 'blocked');
  assert.equal(missing.request.reverted, false);
  assert.deepEqual(missing.request.missing, ['previousPrompt', 'previousF1', 'previousIteration']);
  assert.equal(missing.nextState, null);

  const nonAdjacent = computeSynthesis(
    { iteration: 0, prompt: 'P0', f1: 0.8 },
    observation(2, 'P2', 0.7)
  );
  assert.equal(nonAdjacent.request.status, 'blocked');
  assert.equal(nonAdjacent.nextState.iteration, 0);
});

test('controller keeps failed iteration as next comparison state and isolates sessions', () => {
  const controller = createSessionController();
  const first = controller.process('A', observation(0, 'A0', 0.9));
  assert.equal(first.reverted, false);

  const second = controller.process('A', observation(1, 'A1', 0.8));
  assert.equal(second.reverted, true);
  assert.equal(second.basePrompt, 'A0');
  assert.equal(second.failedPrompt, 'A1');
  assert.deepEqual(controller.getState('A'), { iteration: 1, prompt: 'A1', f1: 0.8 });

  const third = controller.process('A', observation(2, 'A2', 0.79));
  assert.equal(third.reverted, true);
  assert.equal(third.basePrompt, 'A1');
  assert.equal(third.failedPrompt, 'A2');

  const b0 = controller.process('B', observation(0, 'B0', 0.2));
  const b1 = controller.process('B', observation(1, 'B1', 0.3));
  assert.equal(b0.reverted, false);
  assert.equal(b1.reverted, false);
  assert.equal(b1.basePrompt, 'B1');

  assert.equal(controller.clearSession('A'), true);
  assert.equal(controller.getState('A'), null);
  assert.equal(controller.getState('B').prompt, 'B1');
  controller.clearAll();
  assert.equal(controller.size(), 0);
});

test('blocked transition does not advance or create session state', () => {
  const controller = createSessionController();
  const blocked = controller.process('C', observation(1, 'C1', 0.7));
  assert.equal(blocked.status, 'blocked');
  assert.equal(controller.getState('C'), null);
});

test('session key resolution isolates bare calls', () => {
  assert.equal(resolveSessionKey({ sessionId: 'explicit' }, undefined), 'explicit');
  assert.equal(
    resolveSessionKey({ sessionId: 'explicit' }, { agent: { session: { id: 'agent-session' } } }),
    'agent-session'
  );
  assert.equal(resolveSessionKey({}, undefined), 'performance-degradation-revert:default');
});

test('invalid observation is rejected', () => {
  assert.throws(() => computeSynthesis(null, observation(-1, 'P0', 0.5)), /iteration/);
  assert.throws(() => computeSynthesis(null, observation(1.5, 'P0', 0.5)), /iteration/);
  assert.throws(() => computeSynthesis(null, observation(0, 'P0', 1.2)), /f1/);
  assert.throws(
    () => computeSynthesis(null, {
      iteration: 0,
      prompt: 'P0',
      f1: 0.5,
      critiques: 'c',
      standardProcedure: 'S'
    }),
    /critiques/
  );
  assert.throws(
    () => computeSynthesis(null, {
      iteration: 0,
      prompt: '',
      f1: 0.5,
      critiques: [],
      standardProcedure: 'S'
    }),
    /prompt/
  );
});

export async function runtimeCheck(ctx, assert) {
  const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const callTool = async (sessionId, input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ ...input, sessionId })
      }],
      signal: new globalThis.AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool call result not found');
    const item = hit.result;
    assert.ok(item && typeof item === 'object', 'tool result item missing');
    assert.equal(item.isError, false, item.error?.message ?? 'tool returned error');
    assert.ok(item.value && typeof item.value === 'object', 'tool value missing');
    return item.value;
  };

  const positiveSession = 'runtime:performance-degradation-revert:positive:' + globalThis.crypto.randomUUID();
  const negativeSession = 'runtime:performance-degradation-revert:negative:' + globalThis.crypto.randomUUID();

  const pos0 = await callTool(positiveSession, {
    iteration: 0,
    prompt: 'RC positive P0',
    f1: 0.8,
    critiques: ['rc-critique'],
    standardProcedure: 'RC standard procedure'
  });
  assert.equal(pos0.status, 'ready');
  assert.equal(pos0.reverted, false);
  assert.equal(pos0.basePrompt, 'RC positive P0');
  assert.equal(hasOwn(pos0, 'failedPrompt'), false);

  const pos1 = await callTool(positiveSession, {
    iteration: 1,
    prompt: 'RC positive P1',
    f1: 0.7,
    critiques: ['rc-critique'],
    standardProcedure: 'RC standard procedure'
  });
  assert.equal(pos1.status, 'ready');
  assert.equal(pos1.reverted, true);
  assert.equal(pos1.basePrompt, 'RC positive P0');
  assert.equal(pos1.baseF1, 0.8);
  assert.equal(pos1.failedPrompt, 'RC positive P1');
  assert.equal(pos1.critiques.length, 1);
  assert.equal(pos1.critiques[0], 'rc-critique');
  assert.equal(pos1.standardProcedure, 'RC standard procedure');

  const neg0 = await callTool(negativeSession, {
    iteration: 0,
    prompt: 'RC negative P0',
    f1: 0.8,
    critiques: ['rc-critique'],
    standardProcedure: 'RC standard procedure'
  });
  assert.equal(neg0.status, 'ready');
  assert.equal(neg0.reverted, false);

  const neg1 = await callTool(negativeSession, {
    iteration: 1,
    prompt: 'RC negative P1',
    f1: 0.8,
    critiques: ['rc-critique'],
    standardProcedure: 'RC standard procedure'
  });
  assert.equal(neg1.status, 'ready');
  assert.equal(neg1.reverted, false);
  assert.equal(neg1.basePrompt, 'RC negative P1');
  assert.equal(neg1.baseF1, 0.8);
  assert.equal(hasOwn(neg1, 'failedPrompt'), false);
}
