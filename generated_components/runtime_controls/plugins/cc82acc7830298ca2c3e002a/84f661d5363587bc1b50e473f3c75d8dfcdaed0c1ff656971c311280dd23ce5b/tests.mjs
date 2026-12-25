// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  gatingServiceName,
  isValidTmaxLimit,
  paperTmaxForEnvironment,
  resolveGateOptions,
  resolveGateLimit,
  createGateState,
  evaluateGate,
  advangeGate,
  resetGateState,
  normalizeSessionEvent
} from './index.mjs';

test('positive', () => {
  const finalState = createGateState({ tmax: 4, steps: 1, stopOnFinalAnswer: true, stopOnTmax: true });
  const finalResult = advangeGate(finalState, { kind: 'model-final' });
  assert.equal(finalResult.action, 'stop');
  assert.equal(finalResult.reason, 'final-answer');
  assert.equal(finalResult.state.stopped, true);
  assert.equal(finalResult.state.steps, 1);

  const limitState = createGateState({ tmax: 4, steps: 4 });
  const limitResult = advangeGate(limitState, { kind: 'model-call' });
  assert.equal(limitResult.action, 'stop');
  assert.equal(limitResult.reason, 'tmax');
  assert.equal(limitResult.state.stopped, true);
  assert.equal(limitResult.state.pendingCall, false);
  assert.equal(limitResult.state.steps, 4);
});

test('negative', () => {
  const below = createGateState({ tmax: 4, steps: 1 });
  const callResult = advangeGate(below, { kind: 'model-call' });
  assert.equal(callResult.action, 'continue');
  assert.equal(callResult.state.stopped, false);
  assert.equal(callResult.state.pendingCall, true);
  assert.equal(callResult.state.steps, 1);

  const onlyTmax = createGateState({ tmax: 4, steps: 1, stopOnFinalAnswer: false, stopOnTmax: true });
  const finalAllowed = advangeGate(onlyTmax, { kind: 'model-final' });
  assert.equal(finalAllowed.action, 'continue');
  assert.equal(finalAllowed.state.stopped, false);
  assert.equal(finalAllowed.state.steps, 1);

  const relaxedTmax = createGateState({ tmax: 4, steps: 4, stopOnFinalAnswer: true, stopOnTmax: false });
  const callAllowed = advangeGate(relaxedTmax, { kind: 'model-call' });
  assert.equal(callAllowed.action, 'continue');
  assert.equal(callAllowed.state.stopped, false);
  assert.equal(callAllowed.state.pendingCall, true);
});

test('observation increments one external action and stops at Tmax', () => {
  let result = advangeGate(createGateState({ tmax: 2 }), { kind: 'model-call' });
  assert.equal(result.action, 'continue');
  assert.equal(result.state.steps, 0);
  assert.equal(result.state.pendingCall, true);
  result = advangeGate(result.state, { kind: 'observation' });
  assert.equal(result.action, 'continue');
  assert.equal(result.state.steps, 1);
  assert.equal(result.state.pendingCall, false);
  result = advangeGate(result.state, { kind: 'model-call' });
  assert.equal(result.action, 'continue');
  result = advangeGate(result.state, { kind: 'observation' });
  assert.equal(result.action, 'stop');
  assert.equal(result.reason, 'tmax');
  assert.equal(result.state.steps, 2);
  assert.equal(result.state.stopped, true);
  const extra = advangeGate(result.state, { kind: 'observation' });
  assert.equal(extra.action, 'ignore');
  assert.equal(extra.state.steps, 2);
});

test('duplicate call and extra observation do not inflate depth', () => {
  let result = advangeGate(createGateState({ tmax: 3 }), { kind: 'model-call' });
  assert.equal(result.state.pendingCall, true);
  const duplicate = advangeGate(result.state, { kind: 'tool-call' });
  assert.equal(duplicate.action, 'ignore');
  assert.equal(duplicate.state.pendingCall, true);
  result = advangeGate(duplicate.state, { kind: 'observation' });
  assert.equal(result.state.steps, 1);
  assert.equal(result.state.pendingCall, false);
  const noPending = advangeGate(result.state, { kind: 'observation' });
  assert.equal(noPending.action, 'ignore');
  assert.equal(noPending.state.steps, 1);
});

test('turn reset clears depth and stop flag but preserves limit', () => {
  const stopped = advangeGate(createGateState({ tmax: 4, steps: 4 }), { kind: 'model-call' });
  assert.equal(stopped.action, 'stop');
  const reset = advangeGate(stopped.state, { kind: 'reset' });
  assert.equal(reset.action, 'ignore');
  assert.equal(reset.state.steps, 0);
  assert.equal(reset.state.pendingCall, false);
  assert.equal(reset.state.stopped, false);
  assert.equal(reset.state.reason, null);
  assert.equal(reset.state.tmax, 4);
  const direct = resetGateState({ ...createGateState({ tmax: 2 }), steps: 2, stopped: true, reason: 'tmax', pendingCall: true, lastTurn: 'call' });
  assert.equal(direct.steps, 0);
  assert.equal(direct.stopped, false);
  assert.equal(direct.pendingCall, false);
  assert.equal(direct.reason, null);
});

test('evaluateGate separates final-answer and Tmax gates', () => {
  let verdict = evaluateGate({ steps: 1, tmax: 4, stopOnFinalAnswer: true, stopOnTmax: true }, 'assistant');
  assert.equal(verdict.decision, 'stop');
  assert.equal(verdict.reason, 'final-answer');
  verdict = evaluateGate({ steps: 1, tmax: 4, stopOnFinalAnswer: true, stopOnTmax: true }, 'call');
  assert.equal(verdict.decision, 'continue');
  verdict = evaluateGate({ steps: 4, tmax: 4, stopOnFinalAnswer: false, stopOnTmax: true }, 'call');
  assert.equal(verdict.decision, 'stop');
  assert.equal(verdict.reason, 'tmax');
  verdict = evaluateGate({ steps: 4, tmax: 4, stopOnFinalAnswer: false, stopOnTmax: true }, 'assistant');
  assert.equal(verdict.decision, 'stop');
  assert.equal(verdict.reason, 'tmax');
  verdict = evaluateGate({ steps: 1, tmax: 4, stopOnFinalAnswer: false, stopOnTmax: true }, 'assistant');
  assert.equal(verdict.decision, 'continue');
  verdict = evaluateGate({ steps: 4, tmax: 4, stopOnFinalAnswer: false, stopOnTmax: false }, 'call');
  assert.equal(verdict.decision, 'continue');
  verdict = evaluateGate({ steps: 0, tmax: null, stopOnFinalAnswer: false, stopOnTmax: true, missingConfig: 'tmax' }, 'call');
  assert.equal(verdict.decision, 'stop');
  assert.equal(verdict.reason, 'missing-tmax');
  assert.equal(verdict.missingConfig, 'tmax');
  assert.throws(() => evaluateGate({ steps: 0, tmax: 4 }, 'other'));
});

test('configuration uses paper Tmax bounds and explicit overrides', () => {
  assert.equal(isValidTmaxLimit(1), true);
  assert.equal(isValidTmaxLimit(4), true);
  assert.equal(isValidTmaxLimit(0), false);
  assert.equal(isValidTmaxLimit(-1), false);
  assert.equal(isValidTmaxLimit(1.5), false);
  assert.equal(isValidTmaxLimit('4'), false);
  assert.equal(paperTmaxForEnvironment('continuous tool calling'), 4);
  assert.equal(paperTmaxForEnvironment('interleaved image-text reasoning'), 6);
  assert.equal(paperTmaxForEnvironment('multi-agent collaboration'), 12);
  assert.equal(paperTmaxForEnvironment('clinical simulation'), 12);
  assert.equal(paperTmaxForEnvironment('unknown environment'), null);
  const defaults = resolveGateOptions({});
  assert.equal(defaults.environment, 'continuous-tool-calling');
  assert.equal(defaults.stopOnFinalAnswer, true);
  assert.equal(defaults.stopOnTmax, true);
  assert.equal(defaults.tmax, null);
  let limit = resolveGateLimit(defaults, {}, {});
  assert.equal(limit.environment, 'continuous-tool-calling');
  assert.equal(limit.tmax, 4);
  assert.equal(limit.tmaxSource, 'paper');
  assert.equal(limit.missingConfig, null);
  limit = resolveGateLimit(resolveGateOptions({ environment: 'interleaved-image-text-reasoning' }), {}, {});
  assert.equal(limit.tmax, 6);
  limit = resolveGateLimit(resolveGateOptions({ environment: 'multi-agent collaboration' }), {}, {});
  assert.equal(limit.tmax, 12);
  const explicit = resolveGateOptions({ environment: 'continuous-tool-calling', tmax: 7 });
  limit = resolveGateLimit(explicit, {}, {});
  assert.equal(limit.tmax, 7);
  limit = resolveGateLimit(explicit, { tmax: 2 }, { tmax: 3 });
  assert.equal(limit.tmax, 3);
  assert.equal(limit.tmaxSource, 'event');
  limit = resolveGateLimit(defaults, { environment: 'interleaved image-text reasoning' }, {});
  assert.equal(limit.tmax, 6);
  limit = resolveGateLimit(resolveGateOptions({ environment: 'unlisted env' }), {}, {});
  assert.equal(limit.tmax, null);
  assert.equal(limit.missingConfig, 'environment/tmax');
  const invalid = resolveGateOptions({ tmax: 0 });
  assert.equal(invalid.configError, 'tmax');
  limit = resolveGateLimit(invalid, {}, {});
  assert.equal(limit.tmax, null);
  assert.equal(limit.missingConfig, 'tmax');
  const custom = resolveGateOptions({ environment: 'ward-a', tmaxByEnvironment: { 'ward-a': 9 } });
  limit = resolveGateLimit(custom, {}, {});
  assert.equal(limit.tmax, 9);
});

test('session event classification covers turns, calls, observations and streaming', () => {
  assert.equal(normalizeSessionEvent({ type: 'turn/start' }).kind, 'reset');
  assert.equal(normalizeSessionEvent({ type: 'user/message', data: {} }).kind, 'reset');
  assert.equal(normalizeSessionEvent({ type: 'assistant/message', data: { content: [{ type: 'text', text: 'done' }] } }).kind, 'model-final');
  assert.equal(normalizeSessionEvent({ type: 'assistant/message', data: { content: [{ type: 'tool-call', name: 'x', arguments: {} }] } }).kind, 'model-call');
  assert.equal(normalizeSessionEvent({ type: 'assistant/message', data: { content: [{ type: 'text', text: '<|call|>{"tool":"x"}' }] } }).kind, 'model-call');
  assert.equal(normalizeSessionEvent({ type: 'message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } } }).kind, 'model-final');
  assert.equal(normalizeSessionEvent({ type: 'tool/call', data: {} }).kind, 'tool-call');
  assert.equal(normalizeSessionEvent({ type: 'tool/result', data: {} }).kind, 'observation');
  assert.equal(normalizeSessionEvent({ type: 'observation', data: {} }).kind, 'observation');
  assert.equal(normalizeSessionEvent({ type: 'message', data: { role: 'tool', content: 'result' } }).kind, 'observation');
  assert.equal(normalizeSessionEvent({ type: 'turn/end' }).kind, 'turn-end');
  assert.equal(normalizeSessionEvent({ type: 'assistant/delta', data: { content: '<|call|>' } }).kind, 'ignore');
  assert.equal(normalizeSessionEvent({ type: 'session/end' }).kind, 'session-end');
  assert.equal(normalizeSessionEvent({ type: 'something/else' }).kind, 'ignore');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx is available');
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'agents service is available');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'reflect service is available');
  const gate = ctx.reflect.get(gatingServiceName);
  assert.ok(gate && typeof gate.getState === 'function' && typeof gate.setTmax === 'function', 'termination gate service registered');
  const sessionId = 'med-term-runtime-check-' + globalThis.crypto.randomUUID();
  let created = null;
  try {
    created = await ctx.agents.create({ sessionId, meta: { tmax: 2, environment: 'continuous-tool-calling' } });
    assert.ok(created && created.agent, 'probe agent created');
    await Promise.resolve();
    const agent = created.agent;
    const primary = [agent.session?.id, agent.sessionId, agent.id, sessionId].find((value) => typeof value === 'string' && value.length > 0);
    const lookup = () => gate.getState(sessionId) ?? (primary && primary !== sessionId ? gate.getState(primary) : null);
    const snapshot = lookup();
    assert.ok(snapshot, 'gate state initialised on agent/created from agent metadata');
    assert.equal(snapshot.tmax, 2, 'agent meta tmax preset is read by the gate');
    assert.equal(snapshot.steps, 0);
    assert.equal(snapshot.stopped, false);
    const verdict = evaluateGate({ ...snapshot, steps: 0, stopOnFinalAnswer: true, stopOnTmax: true }, 'assistant');
    assert.equal(verdict.decision, 'stop');
    assert.equal(verdict.reason, 'final-answer');
    const validSet = gate.setTmax(sessionId, 3);
    assert.equal(validSet.ok, true);
    const updated = lookup();
    assert.ok(updated);
    assert.equal(updated.tmax, 3);
    assert.equal(updated.tmaxSource, 'service');
    const invalidSet = gate.setTmax(sessionId, 0);
    assert.equal(invalidSet.ok, false);
    const unchanged = lookup();
    assert.equal(unchanged.tmax, 3);
  } finally {
    if (created) {
      let released = false;
      if (typeof created.dispose === 'function') {
        await created.dispose();
        released = true;
      }
      if (typeof created.agent?.dispose === 'function') {
        await created.agent.dispose();
        released = true;
      }
      if (!released && created.agent && typeof created.agent.cancel === 'function') {
        try { await created.agent.cancel(); } catch (_error) {}
      }
    }
  }
}
