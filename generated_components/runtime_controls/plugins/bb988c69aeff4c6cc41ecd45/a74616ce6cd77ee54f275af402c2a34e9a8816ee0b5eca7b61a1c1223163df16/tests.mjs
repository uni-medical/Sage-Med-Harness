// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, apply, createSessionState, evaluateStopInference } from './index.mjs';

test('positive', () => {
  const initial = createSessionState();
  const firstObservation = { synthetic: true, kind: 'rgb-placeholder', frame: 1 };
  const afterFirst = evaluateStopInference(initial, { allStop: true, observation: firstObservation });
  assert.equal(afterFirst.triggered, false);
  assert.equal(afterFirst.consecutiveCount, 1);
  assert.equal(afterFirst.actions.length, 0);
  assert.equal(afterFirst.candidate, null);
  assert.deepEqual(afterFirst.firstStopObservation, firstObservation);

  const afterSecond = evaluateStopInference(afterFirst.state, { allStop: true, observation: { synthetic: true, kind: 'rgb-placeholder', frame: 2 } });
  assert.equal(afterSecond.triggered, false);
  assert.equal(afterSecond.consecutiveCount, 2);
  assert.equal(afterSecond.actions.length, 0);
  assert.deepEqual(afterSecond.firstStopObservation, firstObservation);

  const afterThird = evaluateStopInference(afterSecond.state, { allStop: true, observation: { synthetic: true, kind: 'rgb-placeholder', frame: 3 } });
  assert.equal(afterThird.triggered, true);
  assert.deepEqual(afterThird.actions, ['stop-robot', 'terminate-navigation-session', 'submit-verification-candidate']);
  assert.deepEqual(afterThird.candidate.firstStopObservation, firstObservation);
  assert.equal(afterThird.state.consecutiveCount, 0);
  assert.equal(afterThird.state.firstStopObservation, null);
  assert.equal(afterThird.state.triggerCount, 1);
});

test('negative', () => {
  const initial = createSessionState();
  const oneStop = evaluateStopInference(initial, { allStop: true, observation: { synthetic: true, frame: 1 } });
  assert.equal(oneStop.triggered, false);
  assert.deepEqual(oneStop.actions, []);
  assert.equal(oneStop.candidate, null);

  const twoStops = evaluateStopInference(oneStop.state, { allStop: true, observation: { synthetic: true, frame: 2 } });
  assert.equal(twoStops.triggered, false);
  assert.deepEqual(twoStops.actions, []);

  const interrupted = evaluateStopInference(twoStops.state, { allStop: false });
  assert.equal(interrupted.triggered, false);
  assert.equal(interrupted.state.consecutiveCount, 0);
  assert.equal(interrupted.state.firstStopObservation, null);

  const firstInSegment = evaluateStopInference(interrupted.state, { allStop: true, observation: { synthetic: true, frame: 3 } });
  const secondInSegment = evaluateStopInference(firstInSegment.state, { allStop: true, observation: { synthetic: true, frame: 4 } });
  assert.equal(secondInSegment.triggered, false);
  assert.equal(secondInSegment.consecutiveCount, 2);
  assert.deepEqual(secondInSegment.actions, []);

  const disabledFirst = evaluateStopInference(initial, { allStop: true, observation: { synthetic: true, frame: 'd1' } }, { enabled: false });
  const disabledSecond = evaluateStopInference(disabledFirst.state, { allStop: true, observation: { synthetic: true, frame: 'd2' } }, { enabled: false });
  const disabledThird = evaluateStopInference(disabledSecond.state, { allStop: true, observation: { synthetic: true, frame: 'd3' } }, { enabled: false });
  assert.equal(disabledThird.triggered, false);
  assert.deepEqual(disabledThird.actions, []);
  assert.equal(disabledThird.candidate, null);
  assert.equal(disabledThird.state.consecutiveCount, 0);
  assert.equal(disabledThird.consecutiveCount, 0);
});

test('first-stop placeholder is submitted when observation is absent', () => {
  const first = evaluateStopInference(createSessionState(), { allStop: true });
  const second = evaluateStopInference(first.state, { allStop: true });
  const third = evaluateStopInference(second.state, { allStop: true });
  assert.equal(third.triggered, true);
  assert.equal(third.candidate.firstStopObservation.synthetic, true);
  assert.equal(third.candidate.firstStopObservation.kind, 'first-stop-rgb-placeholder');
  assert.equal(third.candidate.firstStopObservation.segmentIndex, 1);
});

test('a fourth all-stop starts a new segment and does not retrigger the previous one', () => {
  const first = evaluateStopInference(createSessionState(), { allStop: true, observation: { synthetic: true, frame: 'a' } });
  const second = evaluateStopInference(first.state, { allStop: true, observation: { synthetic: true, frame: 'b' } });
  const third = evaluateStopInference(second.state, { allStop: true, observation: { synthetic: true, frame: 'c' } });
  assert.equal(third.triggered, true);
  const fourth = evaluateStopInference(third.state, { allStop: true, observation: { synthetic: true, frame: 'd' } });
  assert.equal(fourth.triggered, false);
  assert.equal(fourth.consecutiveCount, 1);
  assert.deepEqual(fourth.actions, []);
});

test('invalid inputs are rejected and input state is not mutated', () => {
  const state = createSessionState();
  let threw = false;
  try {
    evaluateStopInference(state, { allStop: 'yes' });
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true);

  threw = false;
  try {
    evaluateStopInference(state, { allStop: true }, { enabled: 'false' });
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true);

  evaluateStopInference(state, { allStop: true, observation: { synthetic: true, frame: 1 } });
  assert.equal(state.consecutiveCount, 0);
  assert.equal(state.firstStopObservation, null);
});

test('module export contract', () => {
  assert.equal(name, 'three-stop-candidate-gate');
  assert.equal(Array.isArray(inject), true);
  assert.equal(inject[0], 'tools');
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const toolName = 'threeStopCandidateGate.submitInference';
  const serviceName = 'threeStopCandidateGate';
  const service = ctx.reflect.get(serviceName);
  assert.ok(service, '必须提供 threeStopCandidateGate 服务');
  assert.equal(typeof service.submitInference, 'function', '服务 submitInference 必须可调用');
  assert.equal(typeof service.getControlOutputs, 'function', '服务 getControlOutputs 必须可调用');

  const definitions = ctx.tools.definitions(undefined);
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) 必须返回数组');
  assert.ok(definitions.some((definition) => definition && definition.name === toolName), '必须注册门控提交工具');

  const Controller = globalThis.AbortController ?? (typeof AbortController === 'function' ? AbortController : null);
  assert.equal(typeof Controller, 'function', 'AbortController 必须可用于创建工具批次信号');

  const runId = globalThis.crypto.randomUUID();
  const sessionId = 'three-stop-gate-runtime-' + runId;
  const toolSessionId = sessionId + '-tool';
  const observed = [];
  let off;
  try {
    off = ctx.on('threeStopCandidateGate/control', (input) => {
      const payload = input && input.sessionId ? input : (input && input.data && input.data.sessionId ? input.data : null);
      if (payload && payload.sessionId === sessionId) observed.push(payload);
    }, { global: true });

    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify({
          sessionId: toolSessionId,
          inference: { allStop: true, observation: { synthetic: true, kind: 'rgb-placeholder', frame: 'tool-first' } },
        }),
      }],
      signal: new Controller().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), '工具批次必须返回 results 数组');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, '工具批次必须包含本次调用');
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : '工具调用不应报错');
    assert.equal(item.value.triggered, false);
    assert.equal(item.value.consecutiveCount, 1);
    assert.equal(item.value.actions.length, 0);
    assert.equal(service.getState(toolSessionId).consecutiveCount, 1);

    const firstObservation = { synthetic: true, kind: 'rgb-placeholder', frame: 'first' };
    const first = service.submitInference(sessionId, { allStop: true, observation: firstObservation });
    assert.equal(first.triggered, false);
    assert.equal(first.consecutiveCount, 1);
    assert.equal(observed.length, 0);

    const second = service.submitInference(sessionId, { allStop: true, observation: { synthetic: true, kind: 'rgb-placeholder', frame: 'second' } });
    assert.equal(second.triggered, false);
    assert.equal(second.consecutiveCount, 2);
    assert.equal(observed.length, 0);

    const third = service.submitInference(sessionId, { allStop: true, observation: { synthetic: true, kind: 'rgb-placeholder', frame: 'third' } });
    assert.equal(third.triggered, true);
    assert.deepEqual(third.actions, ['stop-robot', 'terminate-navigation-session', 'submit-verification-candidate']);
    assert.equal(observed.length, 3);
    assert.deepEqual(observed.map((control) => control.action), ['stop-robot', 'terminate-navigation-session', 'submit-verification-candidate']);
    assert.deepEqual(observed[2].candidate.firstStopObservation, firstObservation);

    const logged = service.getControlOutputs(sessionId);
    assert.equal(logged.length, 3);
    assert.deepEqual(logged.map((control) => control.action), ['stop-robot', 'terminate-navigation-session', 'submit-verification-candidate']);
  } finally {
    if (typeof service.reset === 'function') {
      service.reset(sessionId);
      service.reset(toolSessionId);
    }
    if (typeof off === 'function') off();
    else if (off && typeof off.dispose === 'function') off.dispose();
  }
}
