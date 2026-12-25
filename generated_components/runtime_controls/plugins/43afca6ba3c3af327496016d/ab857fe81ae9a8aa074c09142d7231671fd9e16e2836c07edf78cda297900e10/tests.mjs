// LOCKED: false
import * as testNs from 'node:test';
import * as assertNs from 'node:assert/strict';
import { deciderIteration, advanсeRevisionAfterTurnEnd, parseIterationConfig, isPositiveIterationCount } from './index.mjs';

const test = typeof testNs.default === 'function' ? testNs.default : testNs.test;
const assert = typeof assertNs.default === 'function' ? assertNs.default : (assertNs.strict ?? assertNs);

test('positive', () => {
  const decision = deciderIteration({ phase: 'idle', iteration: 0, maxIterations: 2, iterate: true, valid: false, hasFailureReport: true });
  assert.equal(decision.action, 'iterate');
  assert.equal(decision.nextIteration, 1);
  assert.equal(decision.dispatchProjectManager, true);
  const revision = advanсeRevisionAfterTurnEnd({ phase: 'awaiting-revision', pending: ['agent-a'], sessionId: 'agent-a' });
  assert.equal(revision.removed, true);
  assert.deepEqual(revision.nextPending, []);
  assert.equal(revision.triggerTester, true);
});

test('negative', () => {
  const decision = deciderIteration({ phase: 'idle', iteration: 0, maxIterations: 2, iterate: false, valid: false, hasFailureReport: true });
  assert.equal(decision.action, 'disabled');
  assert.equal(decision.nextIteration, 0);
  assert.equal(decision.dispatchProjectManager, false);
  const validDecision = deciderIteration({ phase: 'awaiting-tester', iteration: 1, maxIterations: 2, iterate: true, valid: true, hasFailureReport: false });
  assert.equal(validDecision.action, 'stop-valid');
  assert.equal(validDecision.nextIteration, 1);
  assert.equal(validDecision.dispatchProjectManager, false);
  const wrongSession = advanсeRevisionAfterTurnEnd({ phase: 'awaiting-revision', pending: ['agent-a', 'agent-b'], sessionId: 'agent-x' });
  assert.equal(wrongSession.removed, false);
  assert.deepEqual(wrongSession.nextPending, ['agent-a', 'agent-b']);
  assert.equal(wrongSession.triggerTester, false);
});

test('max iterations bound', () => {
  const atMax = deciderIteration({ phase: 'awaiting-tester', iteration: 2, maxIterations: 2, iterate: true, valid: false, hasFailureReport: true });
  assert.equal(atMax.action, 'stop-max');
  assert.equal(atMax.nextIteration, 2);
  assert.equal(atMax.dispatchProjectManager, false);
  const below = deciderIteration({ phase: 'awaiting-tester', iteration: 1, maxIterations: 2, iterate: true, valid: false, hasFailureReport: true });
  assert.equal(below.action, 'iterate');
  assert.equal(below.nextIteration, 2);
  assert.equal(below.dispatchProjectManager, true);
});

test('phase order and missing report', () => {
  const ignored = deciderIteration({ phase: 'awaiting-revision', iteration: 1, maxIterations: 3, iterate: true, valid: false, hasFailureReport: true });
  assert.equal(ignored.action, 'ignored');
  assert.equal(ignored.nextIteration, 1);
  assert.equal(ignored.dispatchProjectManager, false);
  const noReport = deciderIteration({ phase: 'awaiting-tester', iteration: 1, maxIterations: 3, iterate: true, valid: false, hasFailureReport: false });
  assert.equal(noReport.action, 'invalid-input');
  assert.equal(noReport.nextIteration, 1);
  assert.equal(noReport.dispatchProjectManager, false);
  const invalidMax = deciderIteration({ phase: 'idle', iteration: 0, maxIterations: 0, iterate: true, valid: false, hasFailureReport: true });
  assert.equal(invalidMax.action, 'invalid-input');
  assert.equal(invalidMax.nextIteration, 0);
  assert.equal(invalidMax.dispatchProjectManager, false);
});

test('config parsing', () => {
  const objectParsed = parseIterationConfig({ maxIterations: 3, iterate: true });
  assert.equal(objectParsed.ok, true);
  assert.equal(objectParsed.value.maxIterations, 3);
  const serialized = JSON.stringify({ maxIterations: 2, iterate: false });
  const stringParsed = parseIterationConfig(serialized);
  assert.equal(stringParsed.ok, true);
  assert.equal(stringParsed.value.maxIterations, 2);
  assert.equal(stringParsed.value.iterate, false);
  assert.equal(parseIterationConfig(undefined).ok, false);
  assert.equal(parseIterationConfig('').ok, false);
  assert.equal(parseIterationConfig('{bad}').ok, false);
  assert.equal(parseIterationConfig([]).ok, false);
  assert.equal(isPositiveIterationCount(1), true);
  assert.equal(isPositiveIterationCount(0), false);
  assert.equal(isPositiveIterationCount(-1), false);
  assert.equal(isPositiveIterationCount(1.5), false);
  assert.equal(isPositiveIterationCount('2'), false);
});

test('revision completion', () => {
  const first = advanсeRevisionAfterTurnEnd({ phase: 'awaiting-revision', pending: ['a', 'b'], sessionId: 'a' });
  assert.equal(first.removed, true);
  assert.deepEqual(first.nextPending, ['b']);
  assert.equal(first.triggerTester, false);
  const second = advanсeRevisionAfterTurnEnd({ phase: 'awaiting-revision', pending: ['b'], sessionId: 'b' });
  assert.equal(second.removed, true);
  assert.deepEqual(second.nextPending, []);
  assert.equal(second.triggerTester, true);
  const wrongPhase = advanсeRevisionAfterTurnEnd({ phase: 'awaiting-pm', pending: ['a'], sessionId: 'a' });
  assert.equal(wrongPhase.removed, false);
  assert.deepEqual(wrongPhase.nextPending, ['a']);
  assert.equal(wrongPhase.triggerTester, false);
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const loopOn = 'tfi-on-' + unique;
  const loopOff = 'tfi-off-' + unique;
  const loopMiss = 'tfi-miss-' + unique;
  const pmSessionId = 'tfi-pm-' + unique;
  const testerSessionId = 'tfi-tester-' + unique;
  let created = null;
  try {
    created = await ctx.agents.create({ sessionId: pmSessionId });
    assert.ok(created && created.agent, 'ctx.agents.create must return an object with agent');
    const defs = await ctx.tools.definitions(created.agent);
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions(agent) must return an array');
    const names = defs.map((def) => typeof def === 'string' ? def : def?.name);
    assert.ok(names.includes('testerFailureIterationReport'), 'testerFailureIterationReport must be registered');
    assert.ok(names.includes('testerFailureIterationReassign'), 'testerFailureIterationReassign must be registered');
    await Promise.resolve();
    const sameFailure = 'synthetic non-sensitive validation failure: constraint c1 is violated';
    const outputs = { candidate: 'synthetic-output-v1' };
    const callOnId = globalThis.crypto.randomUUID();
    const batchOn = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callOnId, name: 'testerFailureIterationReport', arguments: JSON.stringify({ loopId: loopOn, valid: false, failureReport: sameFailure, agentOutputs: outputs, config: { maxIterations: 2, iterate: true, projectManagerSessionId: pmSessionId, testerSessionId: testerSessionId } }) }],
      signal: new AbortController().signal,
      agent: created.agent
    });
    const hitOn = batchOn.results.find((r) => r.callId === callOnId);
    assert.ok(hitOn, 'report call result missing');
    const itemOn = hitOn.result;
    assert.equal(itemOn.isError, false, itemOn.error?.message);
    assert.equal(itemOn.value.action, 'iterate');
    assert.equal(itemOn.value.iteration, 1);
    assert.equal(itemOn.value.maxIterations, 2);
    assert.equal(itemOn.value.iterate, true);
    assert.equal(itemOn.value.followups.length, 1);
    assert.equal(itemOn.value.followups[0].kind, 'project-manager');
    assert.equal(itemOn.value.followups[0].sessionId, pmSessionId);
    const callOffId = globalThis.crypto.randomUUID();
    const batchOff = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callOffId, name: 'testerFailureIterationReport', arguments: JSON.stringify({ loopId: loopOff, valid: false, failureReport: sameFailure, agentOutputs: outputs, config: { maxIterations: 2, iterate: false, projectManagerSessionId: pmSessionId, testerSessionId: testerSessionId } }) }],
      signal: new AbortController().signal
    });
    const hitOff = batchOff.results.find((r) => r.callId === callOffId);
    assert.ok(hitOff, 'disabled report call result missing');
    const itemOff = hitOff.result;
    assert.equal(itemOff.isError, false, itemOff.error?.message);
    assert.equal(itemOff.value.action, 'disabled');
    assert.equal(itemOff.value.iteration, 0);
    assert.equal(itemOff.value.iterate, false);
    assert.equal(itemOff.value.followups.length, 0);
    const callMissId = globalThis.crypto.randomUUID();
    const batchMiss = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callMissId, name: 'testerFailureIterationReport', arguments: JSON.stringify({ loopId: loopMiss, valid: false, failureReport: sameFailure, config: { iterate: true, projectManagerSessionId: pmSessionId, testerSessionId: testerSessionId } }) }],
      signal: new AbortController().signal
    });
    const hitMiss = batchMiss.results.find((r) => r.callId === callMissId);
    assert.ok(hitMiss, 'missing config call result missing');
    const itemMiss = hitMiss.result;
    assert.equal(itemMiss.isError, false, itemMiss.error?.message);
    assert.equal(itemMiss.value.action, 'missing-config');
    assert.equal(itemMiss.value.followups.length, 0);
  } finally {
    try {
      if (created && typeof created.dispose === 'function') {
        await created.dispose();
      }
    } catch (error) {
      void error;
    }
  }
}