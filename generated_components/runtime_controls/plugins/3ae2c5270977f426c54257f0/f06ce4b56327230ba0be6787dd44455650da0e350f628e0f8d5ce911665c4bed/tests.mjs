// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, toolName, inject, createLoopState, applyLoopStep, applyTurnEnd } from './index.mjs';

test('positive', () => {
  const initial = createLoopState({ query: 'synthetic-query', goal: 'synthetic-goal' });
  const first = applyLoopStep(initial, {
    observation: 'observation-one',
    sufficiency: 'insufficient',
    controlEnabled: true,
    maxAutoTurns: 4
  });
  assert.equal(first.action, 'continue');
  assert.equal(first.state.pendingContinue, true);
  assert.equal(first.state.terminated, false);
  assert.equal(first.state.log.length, 1);
  assert.equal(first.handoff, null);
  assert.equal(first.autoTurnAllowed, true);
  const second = applyLoopStep(first.state, {
    observation: 'observation-two',
    sufficiency: 'sufficient',
    controlEnabled: true,
    maxAutoTurns: 4
  });
  assert.equal(second.action, 'terminate');
  assert.equal(second.state.pendingContinue, false);
  assert.equal(second.state.log.length, 2);
  assert.equal(second.autoTurnAllowed, false);
  assert.deepEqual(second.handoff.findings, ['observation-one', 'observation-two']);
  assert.equal(second.handoff.query, 'synthetic-query');
  const turn = applyTurnEnd(first.state, { controlEnabled: true, maxAutoTurns: 4 });
  assert.equal(turn.autoTurn, true);
  assert.equal(turn.state.pendingContinue, false);
  assert.equal(turn.state.autoTurns, 1);
  const again = applyTurnEnd(turn.state, { controlEnabled: true, maxAutoTurns: 4 });
  assert.equal(again.autoTurn, false);
});

test('negative', () => {
  const initial = createLoopState({ query: 'synthetic-query', goal: 'synthetic-goal' });
  const insuff = applyLoopStep(initial, {
    observation: 'observation-one',
    sufficiency: 'insufficient',
    controlEnabled: false
  });
  const suff = applyLoopStep(initial, {
    observation: 'observation-one',
    sufficiency: 'sufficient',
    controlEnabled: false
  });
  assert.equal(insuff.action, 'pass-through');
  assert.equal(suff.action, 'pass-through');
  assert.equal(insuff.changed, false);
  assert.equal(suff.changed, false);
  assert.equal(insuff.state, initial);
  assert.equal(suff.state, initial);
  assert.equal(insuff.state.log.length, 0);
  assert.equal(suff.state.log.length, 0);
  assert.equal(insuff.handoff, null);
  assert.equal(suff.handoff, null);
  const armed = { ...initial, pendingContinue: true };
  const turn = applyTurnEnd(armed, { controlEnabled: false });
  assert.equal(turn.autoTurn, false);
  assert.equal(turn.state, armed);
  assert.equal(turn.state.pendingContinue, true);
});

test('cap and argument guards', () => {
  const initial = createLoopState();
  const one = applyLoopStep(initial, {
    observation: 'a',
    sufficiency: 'insufficient',
    controlEnabled: true,
    maxAutoTurns: 1
  });
  assert.equal(one.autoTurnAllowed, true);
  const turn = applyTurnEnd(one.state, { controlEnabled: true, maxAutoTurns: 1 });
  assert.equal(turn.autoTurn, true);
  assert.equal(turn.state.autoTurns, 1);
  const blocked = applyTurnEnd({ ...turn.state, pendingContinue: true }, { controlEnabled: true, maxAutoTurns: 1 });
  assert.equal(blocked.autoTurn, false);
  assert.equal(blocked.reason, 'auto-turn-limit');
  assert.equal(blocked.state.pendingContinue, false);
  assert.throws(() => applyLoopStep(initial, {
    observation: 'a',
    sufficiency: 'unknown',
    controlEnabled: true
  }), Error);
  assert.throws(() => applyLoopStep(initial, {
    sufficiency: 'sufficient',
    controlEnabled: true
  }), Error);
});

test('plugin metadata', () => {
  assert.equal(name, 'tool-loop-terminate');
  assert.equal(toolName, 'tool_loop_terminate');
  assert.equal(inject.length, 1);
  assert.equal(inject[0], 'tools');
});

export async function runtimeCheck(ctx, assert) {
  const created = [];
  try {
    const a = await ctx.agents.create({ sessionId: 'tlt-check-a-' + globalThis.crypto.randomUUID() });
    created.push(a);
    const defs = ctx.tools.definitions(a.agent);
    assert.ok(Array.isArray(defs), 'tool definitions must be an array');
    assert.ok(defs.some((definition) => definition && definition.name === toolName), 'controller tool is not registered');
    const idContinue = globalThis.crypto.randomUUID();
    const batchContinue = await ctx.tools.execute({
      agent: a.agent,
      calls: [{
        type: 'tool-call',
        id: idContinue,
        name: toolName,
        arguments: JSON.stringify({
          query: 'synthetic-query',
          goal: 'synthetic-goal',
          observation: 'synthetic-observation',
          sufficiency: 'insufficient'
        })
      }],
      signal: new AbortController().signal
    });
    const hitContinue = batchContinue.results.find((entry) => entry.callId === idContinue);
    assert.ok(hitContinue, 'continue branch result is missing');
    assert.ok(hitContinue.result, 'continue branch item is missing');
    assert.equal(hitContinue.result.isError, false, hitContinue.result.error?.message);
    const valueContinue = hitContinue.result.value;
    assert.equal(valueContinue.action, 'continue');
    assert.equal(valueContinue.logLength, 1);
    assert.equal(valueContinue.handoff, null);
    assert.equal(valueContinue.autoTurnPending, true);

    const idStop = globalThis.crypto.randomUUID();
    const batchStop = await ctx.tools.execute({
      agent: a.agent,
      calls: [{
        type: 'tool-call',
        id: idStop,
        name: toolName,
        arguments: JSON.stringify({
          query: 'synthetic-query',
          goal: 'synthetic-goal',
          observation: 'synthetic-observation-2',
          sufficiency: 'sufficient'
        })
      }],
      signal: new AbortController().signal
    });
    const hitStop = batchStop.results.find((entry) => entry.callId === idStop);
    assert.ok(hitStop, 'stop branch result is missing');
    assert.ok(hitStop.result, 'stop branch item is missing');
    assert.equal(hitStop.result.isError, false, hitStop.result.error?.message);
    const valueStop = hitStop.result.value;
    assert.equal(valueStop.action, 'terminate');
    assert.equal(valueStop.logLength, 2);
    assert.equal(valueStop.autoTurnPending, false);
    assert.deepEqual(valueStop.handoff.findings, ['synthetic-observation', 'synthetic-observation-2']);

    const b = await ctx.agents.create({ sessionId: 'tlt-check-b-' + globalThis.crypto.randomUUID() });
    created.push(b);
    const idDirect = globalThis.crypto.randomUUID();
    const batchDirect = await ctx.tools.execute({
      agent: b.agent,
      calls: [{
        type: 'tool-call',
        id: idDirect,
        name: toolName,
        arguments: JSON.stringify({
          query: 'synthetic-query',
          goal: 'synthetic-goal',
          observation: 'synthetic-observation',
          sufficiency: 'sufficient'
        })
      }],
      signal: new AbortController().signal
    });
    const hitDirect = batchDirect.results.find((entry) => entry.callId === idDirect);
    assert.ok(hitDirect, 'direct stop result is missing');
    assert.ok(hitDirect.result, 'direct stop item is missing');
    assert.equal(hitDirect.result.isError, false, hitDirect.result.error?.message);
    const valueDirect = hitDirect.result.value;
    assert.equal(valueDirect.action, 'terminate');
    assert.equal(valueDirect.logLength, 1);
    assert.equal(valueDirect.autoTurnPending, false);
    assert.deepEqual(valueDirect.handoff.findings, ['synthetic-observation']);
  } finally {
    for (const item of created) {
      try {
        if (item && typeof item.dispose === 'function') await item.dispose();
      } catch {}
    }
  }
}
