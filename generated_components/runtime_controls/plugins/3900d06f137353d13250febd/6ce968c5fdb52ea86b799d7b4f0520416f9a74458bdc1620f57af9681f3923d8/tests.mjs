// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name as pluginName,
  inject,
  apply,
  parseLoopLimit,
  normalizeConcepts,
  isCovered,
  buildRewritePrompt,
  evaluateSelfCorrection,
  resolveIterationCount,
  nextSelfCorrectionState
} from './index.mjs';

const baseInput = {
  loopId: 'loop-1',
  reportText: 'synthetic generated report text',
  targetConcepts: ['concept-a'],
  currentFindings: [],
  disprepancy: true,
  discrepancySections: ['finding-a'],
  iterationCount: 0
};

test('positive', () => {
  const decision = evaluateSelfCorrection({ ...baseInput }, 2);
  assert.equal(decision.action, 'replan_act', 'unresolved discrepancy below limit must trigger Re-Plan/Act');
  assert.equal(decision.triggered, true);
  assert.equal(decision.nextIteration, 1);
  assert.ok(decision.prompt.includes('finding-a'), 'prompt must target the discrepancy section');
  const state = nextSelfCorrectionState(null, decision, 'loop-1');
  assert.deepEqual(state, { loopId: 'loop-1', iterationCount: 1 });
});

test('negative', () => {
  const input = { ...baseInput, disprepancy: false };
  const decision = evaluateSelfCorrection(input, 2);
  assert.equal(decision.action, 'handback');
  assert.equal(decision.triggered, false);
  assert.equal(decision.reason, 'no_discrepancy');
  const state = nextSelfCorrectionState({ loopId: 'loop-1', iterationCount: 0 }, decision, 'loop-1');
  assert.equal(state, null);
});

test('iteration limit termination', () => {
  const decision = evaluateSelfCorrection({ ...baseInput, iterationCount: 2 }, 2);
  assert.equal(decision.action, 'handback');
  assert.equal(decision.triggered, false);
  assert.equal(decision.reason, 'iteration_limit');
});

test('coverage termination', () => {
  const decision = evaluateSelfCorrection({ ...baseInput, currentFindings: ['concept-a'] }, 2);
  assert.equal(decision.action, 'handback');
  assert.equal(decision.triggered, false);
  assert.equal(decision.reason, 'target_covered');
});

test('missing loop limit is blocked without default', () => {
  const decision = evaluateSelfCorrection({ ...baseInput }, undefined);
  assert.equal(decision.action, 'blocked');
  assert.equal(decision.triggered, false);
  assert.equal(decision.reason, 'missing_or_invalid_loop_limit');
  assert.equal(decision.missingConfig, 'loopLimit');
  const previous = { loopId: 'loop-1', iterationCount: 0 };
  assert.deepEqual(nextSelfCorrectionState(previous, decision, 'loop-1'), previous);
});

test('discrepancy section is required', () => {
  const decision = evaluateSelfCorrection({ ...baseInput, discrepancySections: [] }, 2);
  assert.equal(decision.action, 'blocked');
  assert.equal(decision.triggered, false);
  assert.equal(decision.reason, 'missing_discrepancy_sections');
});

test('invalid iteration count is blocked', () => {
  const decision = evaluateSelfCorrection({ ...baseInput, iterationCount: -1 }, 2);
  assert.equal(decision.action, 'blocked');
  assert.equal(decision.reason, 'invalid_iteration_count');
});

test('configuration parsing and concept coverage', () => {
  assert.equal(parseLoopLimit(1), 1);
  assert.equal(parseLoopLimit(0), null);
  assert.equal(parseLoopLimit(undefined), null);
  assert.deepEqual(normalizeConcepts([' a ', 'b', 'a', '']), ['a', 'b']);
  assert.equal(isCovered(['a', 'b'], ['b', 'a', 'c']), true);
  assert.equal(isCovered(['a', 'd'], ['b', 'a']), false);
  const prompt = buildRewritePrompt(['sec-1', 'sec-1', 'sec-2']);
  assert.ok(prompt.includes('sec-1'));
  assert.ok(prompt.includes('sec-2'));
  assert.equal(buildRewritePrompt([]), null);
});

test('state transition with stored count', () => {
  const previous = { loopId: 'loop-1', iterationCount: 1 };
  assert.equal(resolveIterationCount(previous, 0), 1);
  assert.equal(resolveIterationCount(null, 0), 0);
  const decision = evaluateSelfCorrection({ ...baseInput, iterationCount: 1 }, 1);
  assert.equal(decision.action, 'handback');
  assert.equal(decision.reason, 'iteration_limit');
  assert.equal(nextSelfCorrectionState(previous, decision, 'loop-1'), null);
});

test('plugin exports', () => {
  assert.equal(pluginName, 'medpao-self-correction-loop-control');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const token = globalThis.crypto.randomUUID();
  const requestSessionId = 'medpao-selfcheck-' + token;
  let handle = null;
  try {
    handle = await ctx.agents.create({ sessionId: requestSessionId });
    const agent = handle.agent;
    assert.ok(agent, 'agent creation must return an agent');
    const sessionId = typeof agent.session?.id === 'string' && agent.session.id.length > 0
      ? agent.session.id
      : agent.id;
    const signal = new AbortController().signal;

    const readHit = (batch, callId) => {
      const hit = batch.results.find((entry) => entry.callId === callId);
      assert.ok(hit, 'missing tool result for ' + callId);
      const item = hit.result;
      assert.equal(item.isError, false, item.error?.message);
      return item.value;
    };

    const cfgCallId = 'cfg-' + token;
    const cfgBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: cfgCallId,
        name: 'medpao_self_correction_config',
        arguments: JSON.stringify({ loopLimit: 1, sessionId })
      }],
      signal,
      agent
    });
    const cfgValue = readHit(cfgBatch, cfgCallId);
    assert.equal(cfgValue.ok, true, 'loop limit configuration must succeed');
    assert.equal(cfgValue.loopLimit, 1);

    const sectionToken = 'section-' + token;
    const stepArgs = {
      loopId: 'loop-' + token,
      reportText: 'synthetic report text ' + token,
      targetConcepts: ['concept-' + token],
      currentFindings: [],
      disprepancy: true,
      discrepancySections: [sectionToken],
      iterationCount: 0
    };

    const step1Id = 'step1-' + token;
    const batch1 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: step1Id, name: 'medpao_self_correction_step', arguments: JSON.stringify(stepArgs) }],
      signal,
      agent
    });
    const value1 = readHit(batch1, step1Id);
    assert.equal(value1.action, 'replan_act');
    assert.equal(value1.triggered, true);
    assert.equal(value1.delivered, true);
    assert.ok(value1.prompt.includes(sectionToken), 'prompt must mention the discrepancy section');

    const history1 = await ctx.sessionQuery.readSession(sessionId);
    const text1 = JSON.stringify(history1);
    assert.ok(text1.includes(JSON.stringify(value1.prompt)), 'targeted rewrite prompt must appear in the real session');
    const beforeCount = text1.split(sectionToken).length - 1;
    assert.ok(beforeCount > 0, 'session must contain the appended prompt');

    const step2Id = 'step2-' + token;
    const batch2 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: step2Id, name: 'medpao_self_correction_step', arguments: JSON.stringify({ ...stepArgs, iterationCount: 0 }) }],
      signal,
      agent
    });
    const value2 = readHit(batch2, step2Id);
    assert.equal(value2.action, 'handback');
    assert.equal(value2.triggered, false);
    assert.equal(value2.reason, 'iteration_limit');
    const text2 = JSON.stringify(await ctx.sessionQuery.readSession(sessionId));
    assert.equal(text2.split(sectionToken).length - 1, beforeCount, 'at loop limit no additional rewrite prompt may appear');

    const noSectionToken = 'section-none-' + token;
    const step3Id = 'step3-' + token;
    const batch3 = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: step3Id,
        name: 'medpao_self_correction_step',
        arguments: JSON.stringify({
          ...stepArgs,
          loopId: 'loop-none-' + token,
          disprepancy: false,
          discrepancySections: [noSectionToken]
        })
      }],
      signal,
      agent
    });
    const value3 = readHit(batch3, step3Id);
    assert.equal(value3.action, 'handback');
    assert.equal(value3.triggered, false);
    assert.equal(value3.reason, 'no_discrepancy');
    const text3 = JSON.stringify(await ctx.sessionQuery.readSession(sessionId));
    assert.equal(text3.split(noSectionToken).length - 1, 0, 'without discrepancy no rewrite prompt may appear');
  } finally {
    if (handle && typeof handle.dispose === 'function') await handle.dispose();
  }
}
