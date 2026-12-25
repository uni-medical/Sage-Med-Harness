// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, parseMaxInteractions, evaluateTermination, transitionEpisodeState } from './index.mjs';

test('positive', () => {
  const initial = { sessionId: 'positive-episode', terminated: false, taskCompleted: false, stepsExecuted: 0, trigger: null, reason: null };
  const completed = transitionEpisodeState(initial, { type: 'task-completed' }, { maxInteractions: 10 });
  assert.equal(completed.terminated, true, 'task completion must terminate the episode');
  assert.equal(completed.taskCompleted, true, 'task completion flag must be set');
  assert.equal(completed.trigger, 'task-completion', 'trigger must identify task completion');
  assert.equal(completed.stepsExecuted, 0, 'task completion itself must not add steps');
  const afterTermination = transitionEpisodeState(completed, { type: 'step' }, { maxInteractions: 10 });
  assert.equal(afterTermination.terminated, true, 'terminated episode stays terminated');
  assert.equal(afterTermination.stepsExecuted, 0, 'no further step may execute after termination');
  assert.equal(afterTermination.trigger, 'task-completion', 'original trigger remains recorded');
});

test('negative', () => {
  const initial = { sessionId: 'negative-episode', terminated: false, taskCompleted: false, stepsExecuted: 0, trigger: null, reason: null };
  const inProgress = transitionEpisodeState(initial, { type: 'step' }, { maxInteractions: 5 });
  assert.equal(inProgress.terminated, false, 'unfinished task under budget must not terminate');
  assert.equal(inProgress.taskCompleted, false, 'task must remain incomplete');
  assert.equal(inProgress.stepsExecuted, 1, 'one executed step must be counted');
  assert.equal(inProgress.trigger, null, 'no termination trigger may be recorded');
  const noBudget = transitionEpisodeState(initial, { type: 'step' }, { maxInteractions: null });
  assert.equal(noBudget.terminated, false, 'without a configured budget a step must not terminate');
  assert.equal(noBudget.stepsExecuted, 1, 'step still counted when budget is absent');
});

test('max-interactions-branch-explicit-only', () => {
  const initial = { sessionId: 'limit-episode', terminated: false, taskCompleted: false, stepsExecuted: 0, trigger: null, reason: null };
  const below = transitionEpisodeState(initial, { type: 'step', delta: 4 }, { maxInteractions: 5 });
  assert.equal(below.terminated, false, 'below budget must not terminate');
  assert.equal(below.stepsExecuted, 4, 'delta must accumulate');
  const reached = transitionEpisodeState(below, { type: 'step' }, { maxInteractions: 5 });
  assert.equal(reached.terminated, true, 'reaching budget must terminate');
  assert.equal(reached.trigger, 'interaction-budget', 'budget trigger must be recorded');
  assert.equal(reached.stepsExecuted, 5, 'reaching step count must be retained');
  const noBudget = transitionEpisodeState(initial, { type: 'step', delta: 999999 }, { maxInteractions: null });
  assert.equal(noBudget.terminated, false, 'no implicit default budget may terminate');
  assert.equal(noBudget.stepsExecuted, 999999, 'all reported steps are counted without budget');
  const exact = evaluateTermination({ terminated: false, taskCompleted: false, stepsExecuted: 5, maxInteractions: 5 });
  assert.equal(exact.terminated, true, 'step count equal to maxInteractions must terminate');
  assert.equal(exact.trigger, 'interaction-budget', 'step count equal to maxInteractions trigger must be interaction-budget');
  const noCfg = evaluateTermination({ terminated: false, taskCompleted: false, stepsExecuted: 5, maxInteractions: null });
  assert.equal(noCfg.terminated, false, 'null maxInteractions must never terminate');
});

test('parse-max-interactions', () => {
  assert.deepEqual(parseMaxInteractions(undefined), { hasMaxInteractions: false, maxInteractions: null, missingConfig: 'maxInteractions' });
  assert.deepEqual(parseMaxInteractions(null), { hasMaxInteractions: false, maxInteractions: null, missingConfig: 'maxInteractions' });
  assert.deepEqual(parseMaxInteractions(3), { hasMaxInteractions: true, maxInteractions: 3, missingConfig: null });
  assert.throws(() => parseMaxInteractions(0));
  assert.throws(() => parseMaxInteractions(-1));
  assert.throws(() => parseMaxInteractions(1.5));
  assert.throws(() => parseMaxInteractions('3'));
});

test('invalid-inputs', () => {
  const initial = { sessionId: 'invalid-episode', terminated: false, taskCompleted: false, stepsExecuted: 0, trigger: null, reason: null };
  assert.throws(() => transitionEpisodeState(initial, { type: 'unknown' }, { maxInteractions: null }));
  assert.throws(() => transitionEpisodeState(initial, { type: 'step', delta: 0 }, { maxInteractions: null }));
  assert.throws(() => transitionEpisodeState(initial, { type: 'step', delta: -1 }, { maxInteractions: null }));
  assert.throws(() => transitionEpisodeState(initial, { type: 'step', delta: 1.5 }, { maxInteractions: null }));
  assert.throws(() => transitionEpisodeState(initial, { type: 'step' }, { maxInteractions: 0 }));
  assert.throws(() => evaluateTermination({ terminated: false, taskCompleted: false, stepsExecuted: -1, maxInteractions: 5 }));
});

test('reset-clears-terminated-state', () => {
  const terminatedState = { sessionId: 'reset-episode', terminated: true, taskCompleted: true, stepsExecuted: 5, trigger: 'task-completion', reason: 'done' };
  const fresh = transitionEpisodeState(terminatedState, { type: 'reset' }, { maxInteractions: 5 });
  assert.deepEqual(fresh, { sessionId: 'reset-episode', terminated: false, taskCompleted: false, stepsExecuted: 0, trigger: null, reason: null });
});

test('plugin-exports', () => {
  assert.equal(name, 'episode-termination-control');
  assert.deepEqual(inject, ['agents', 'tools']);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('episodeTerminationControl');
  assert.ok(service && typeof service.report === 'function' && typeof service.status === 'function', 'episodeTerminationControl service must be registered');
  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(definitions.some((def) => def?.name === 'episodeTerminationControl_report'), 'episodeTerminationControl_report tool must be registered');
  const createdResources = [];
  const sessionIds = [];
  const toolName = 'episodeTerminationControl_report';
  async function callReport(sessionId, event, stepDelta) {
    const callId = globalThis.crypto.randomUUID();
    const args = { sessionId, event };
    if (stepDelta !== undefined) {
      args.stepDelta = stepDelta;
    }
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'tool batch must contain result for call');
    const result = hit.result;
    assert.equal(result.isError, false, result.error?.message ?? 'tool execution failed');
    return result.value;
  }
  function createUniqueSession(prefix) {
    const id = `${prefix}-${globalThis.crypto.randomUUID()}`;
    sessionIds.push(id);
    return id;
  }
  try {
    const cfg = service.config();
    const sessionFree = createUniqueSession('etc-free');
    const freeInitial = service.status(sessionFree);
    assert.equal(freeInitial.terminated, false, 'fresh session must not be terminated');
    const sessionA = createUniqueSession('etc-done');
    const createdA = await ctx.agents.create({ sessionId: sessionA });
    createdResources.push(createdA);
    assert.ok(createdA?.agent, 'host agent A must be created');
    const beforeTask = service.status(sessionA);
    assert.equal(beforeTask.terminated, false, 'episode without task completion or budget exhaustion must not terminate');
    assert.equal(beforeTask.agentBound, true, 'plugin must have observed host agent creation');
    const taskResult = await callReport(sessionA, 'task-completed');
    assert.equal(taskResult.terminated, true, 'task completion must terminate the episode');
    assert.equal(taskResult.trigger, 'task-completion', 'task completion trigger must be recorded');
    const afterTask = service.status(sessionA);
    assert.equal(afterTask.cancelRequested, true, 'termination must invoke host agent cancel');
    const afterPostStep = await callReport(sessionA, 'step', 1);
    assert.equal(afterPostStep.terminated, true, 'terminated episode must remain terminated');
    assert.equal(afterPostStep.stepsExecuted, 0, 'progress after termination must not execute a step');
    if (cfg.hasMaxInteractions === true) {
      const limit = cfg.maxInteractions;
      const sessionB = createUniqueSession('etc-budget');
      const createdB = await ctx.agents.create({ sessionId: sessionB });
      createdResources.push(createdB);
      assert.ok(createdB?.agent, 'host agent B must be created');
      if (limit > 1) {
        const below = await callReport(sessionB, 'step', limit - 1);
        assert.equal(below.terminated, false, 'steps below configured maxInteractions must not terminate');
        assert.equal(below.stepsExecuted, limit - 1, 'executed steps must accumulate');
      }
      const reached = await callReport(sessionB, 'step', 1);
      assert.equal(reached.terminated, true, 'reaching configured maxInteractions must terminate the episode');
      assert.equal(reached.trigger, 'interaction-budget', 'interaction-budget termination trigger must be recorded');
      const reachedStatus = service.status(sessionB);
      assert.equal(reachedStatus.cancelRequested, true, 'interaction-budget termination must invoke host agent cancel');
    } else {
      const sessionC = createUniqueSession('etc-nobudget');
      const createdC = await ctx.agents.create({ sessionId: sessionC });
      createdResources.push(createdC);
      const many = await callReport(sessionC, 'step', 999999);
      assert.equal(many.terminated, false, 'without host-configured maxInteractions step count must not terminate');
      assert.equal(many.hasMaxInteractions, false, 'missing budget must be reported');
      assert.equal(many.missingConfig, 'maxInteractions', 'missing config name must be reported');
    }
  } finally {
    for (const created of createdResources) {
      try {
        if (typeof created?.dispose === 'function') {
          await created.dispose();
        } else if (typeof created?.agent?.dispose === 'function') {
          await created.agent.dispose();
        }
      } catch {}
    }
    for (const sessionId of sessionIds) {
      try {
        if (typeof service.remove === 'function') {
          service.remove(sessionId);
        } else if (typeof service.reset === 'function') {
          service.reset(sessionId);
        }
      } catch {}
    }
  }
}