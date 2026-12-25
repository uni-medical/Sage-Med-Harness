// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import {
  name,
  inject,
  toolName,
  validateRunConfig,
  createRunState,
  mergeArtifacts,
  markSubmitted,
  checkTimeout,
  snapshotState
} from './index.mjs';

function makeValidatedConfig(overrides = {}) {
  return validateRunConfig({
    wallTimeLimitMs: 100,
    terminalPriority: 'timeout',
    expectedOutputs: [
      { caseId: 'case-a', path: 'out/a.mask' },
      { caseId: 'case-b', path: 'out/b.mask' }
    ],
    ...overrides
  });
}

test('plugin exports', () => {
  assert.equal(name, 'med-wall-timeout-artifact-eval');
  assert.equal(JSON.stringify(inject), JSON.stringify(['tools']));
  assert.equal(toolName, 'medWallTimeoutArtifactEval');
});

test('positive', () => {
  const config = makeValidatedConfig();
  assert.equal(config.ok, true);
  let state = createRunState({
    sessionId: 'session-positive',
    wallTimeLimitMs: config.wallTimeLimitMs,
    terminalPriority: config.terminalPriority,
    expectedOutputs: config.expectedOutputs,
    startedAtMs: 1000
  });
  const merged = mergeArtifacts(state, [
    { path: 'out/a.mask', writtenAtMs: 1100 },
    { path: 'out/b.mask', writtenAtMs: 1101 }
  ]);
  assert.equal(merged.ok, true);
  state = merged.state;
  const before = checkTimeout(state, 1099);
  assert.equal(before.action, 'none');
  const atLimit = checkTimeout(state, 1100);
  assert.equal(atLimit.action, 'cancel');
  assert.equal(atLimit.state.status, 'timedout');
  assert.equal(atLimit.state.terminatedAtMs, 1100);
  assert.equal(atLimit.state.evaluation.timeBoundaryApplied, true);
  assert.equal(JSON.stringify(atLimit.state.evaluation.includedArtifacts), JSON.stringify(['out/a.mask']));
  assert.equal(JSON.stringify(atLimit.state.evaluation.excludedArtifacts), JSON.stringify(['out/b.mask']));
  assert.equal(JSON.stringify(atLimit.state.evaluation.missingOutputs), JSON.stringify(['out/b.mask']));
  assert.equal(JSON.stringify(atLimit.state.evaluation.zeroCases), JSON.stringify(['case-b']));
  assert.equal(atLimit.state.evaluation.caseScores['case-b'], 0);
  assert.equal(atLimit.state.evaluation.caseScores['case-a'], undefined);
  const snap = snapshotState(atLimit.state);
  assert.equal(typeof JSON.stringify(snap), 'string');
  assert.equal(snap.status, 'timedout');
});

test('negative', () => {
  const config = makeValidatedConfig();
  let state = createRunState({
    sessionId: 'session-negative',
    wallTimeLimitMs: config.wallTimeLimitMs,
    terminalPriority: config.terminalPriority,
    expectedOutputs: config.expectedOutputs,
    startedAtMs: 1000
  });
  const merged = mergeArtifacts(state, [{ path: 'out/a.mask', writtenAtMs: 1040 }]);
  assert.equal(merged.ok, true);
  state = merged.state;
  const submitted = markSubmitted(state, 1050);
  assert.equal(submitted.ok, true);
  state = submitted.state;
  assert.equal(state.status, 'submitted');
  const afterDeadline = checkTimeout(state, 1300);
  assert.equal(afterDeadline.action, 'none');
  assert.equal(afterDeadline.state.status, 'submitted');
  const evaluation = afterDeadline.state.evaluation;
  assert.equal(evaluation.timeBoundaryApplied, false);
  assert.equal(JSON.stringify(evaluation.includedArtifacts), JSON.stringify(['out/a.mask']));
  assert.equal(JSON.stringify(evaluation.missingOutputs), JSON.stringify([]));
  assert.equal(JSON.stringify(evaluation.zeroCases), JSON.stringify([]));
});

test('explicit terminal priority and config validation', () => {
  const noLimit = validateRunConfig({
    terminalPriority: 'timeout',
    expectedOutputs: [{ caseId: 'case-a', path: 'out/a.mask' }]
  });
  assert.equal(noLimit.ok, false);
  const noPriority = validateRunConfig({
    wallTimeLimitMs: 100,
    expectedOutputs: [{ caseId: 'case-a', path: 'out/a.mask' }]
  });
  assert.equal(noPriority.ok, false);
  const zeroLimit = validateRunConfig({
    wallTimeLimitMs: 0,
    terminalPriority: 'timeout',
    expectedOutputs: [{ caseId: 'case-a', path: 'out/a.mask' }]
  });
  assert.equal(zeroLimit.ok, false);
  const emptyOutputs = validateRunConfig({
    wallTimeLimitMs: 100,
    terminalPriority: 'timeout',
    expectedOutputs: []
  });
  assert.equal(emptyOutputs.ok, false);
  const duplicatePath = validateRunConfig({
    wallTimeLimitMs: 100,
    terminalPriority: 'timeout',
    expectedOutputs: [
      { caseId: 'case-a', path: 'out/a.mask' },
      { caseId: 'case-b', path: 'out/a.mask' }
    ]
  });
  assert.equal(duplicatePath.ok, false);

  const timeCfg = makeValidatedConfig({ terminalPriority: 'timeout' });
  let state = createRunState({
    sessionId: 'session-priority-timeout',
    wallTimeLimitMs: timeCfg.wallTimeLimitMs,
    terminalPriority: timeCfg.terminalPriority,
    expectedOutputs: timeCfg.expectedOutputs,
    startedAtMs: 1000
  });
  assert.equal(markSubmitted(state, 1100).ok, false);
  assert.equal(checkTimeout(state, 1100).action, 'cancel');

  const submissionCfg = makeValidatedConfig({ terminalPriority: 'submission' });
  state = createRunState({
    sessionId: 'session-priority-submission',
    wallTimeLimitMs: submissionCfg.wallTimeLimitMs,
    terminalPriority: submissionCfg.terminalPriority,
    expectedOutputs: submissionCfg.expectedOutputs,
    startedAtMs: 1000
  });
  assert.equal(checkTimeout(state, 1100).action, 'none');
  const submittedAtDeadline = markSubmitted(state, 1100);
  assert.equal(submittedAtDeadline.ok, true);
  assert.equal(checkTimeout(submittedAtDeadline.state, 1101).action, 'none');
});

test('artifact validation and late-write filtering', () => {
  const config = makeValidatedConfig();
  let state = createRunState({
    sessionId: 'session-artifacts',
    wallTimeLimitMs: config.wallTimeLimitMs,
    terminalPriority: config.terminalPriority,
    expectedOutputs: config.expectedOutputs,
    startedAtMs: 1000
  });
  assert.equal(mergeArtifacts(state, [{ path: 'out/a.mask' }]).ok, false);
  assert.equal(mergeArtifacts(state, 'not-an-array').ok, false);
  assert.equal(mergeArtifacts(state, [{ path: '', writtenAtMs: 1000 }]).ok, false);
  const merged = mergeArtifacts(state, [{ path: 'out/a.mask', writtenAtMs: 1050 }]);
  assert.equal(merged.ok, true);
  state = merged.state;
  const atLimit = checkTimeout(state, 1100);
  assert.equal(atLimit.action, 'cancel');
  const late = mergeArtifacts(atLimit.state, [{ path: 'out/b.mask', writtenAtMs: 1200 }]);
  assert.equal(late.ok, true);
  assert.equal(JSON.stringify(late.state.evaluation.includedArtifacts), JSON.stringify(['out/a.mask']));
  assert.equal(JSON.stringify(late.state.evaluation.excludedArtifacts), JSON.stringify(['out/b.mask']));
  assert.equal(JSON.stringify(late.state.evaluation.missingOutputs), JSON.stringify(['out/b.mask']));
  assert.equal(JSON.stringify(late.state.evaluation.zeroCases), JSON.stringify(['case-b']));
});

export async function runtimeCheck(ctx, assert) {
  const id = globalThis.crypto.randomUUID();
  const createdList = [];

  async function callTool(agent, input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify(input)
        }
      ],
      signal: new AbortController().signal,
      agent
    });
    const hit = batch.results.find((result) => result.callId === callId);
    assert.ok(hit, 'tool result exists');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  try {
    const positiveCreated = await ctx.agents.create({
      sessionId: 'med-wt-pos-' + id,
      signal: new AbortController().signal
    });
    createdList.push(positiveCreated);
    const positiveAgent = positiveCreated.agent;
    assert.ok(positiveAgent, 'positive agent created');

    const positiveCaseA = 'case-a-' + id;
    const positiveCaseB = 'case-b-' + id;
    const positiveOutA = 'out/' + id + '/a.mask';
    const positiveOutB = 'out/' + id + '/b.mask';
    let value = await callTool(positiveAgent, {
      action: 'start',
      wallTimeLimitMs: 500,
      terminalPriority: 'timeout',
      expectedOutputs: [
        { caseId: positiveCaseA, path: positiveOutA },
        { caseId: positiveCaseB, path: positiveOutB }
      ]
    });
    assert.equal(value.ok, true, value.error);
    value = await callTool(positiveAgent, {
      action: 'artifacts',
      artifacts: [{ path: positiveOutA, writtenAtMs: Date.now() }]
    });
    assert.equal(value.ok, true, value.error);
    await delay(650);
    value = await callTool(positiveAgent, { action: 'state' });
    assert.equal(value.ok, true, value.error);
    assert.equal(value.state.status, 'timedout');
    assert.equal(value.state.cancelRequested, true);
    assert.equal(value.state.evaluation.timeBoundaryApplied, true);
    assert.equal(JSON.stringify(value.state.evaluation.includedArtifacts), JSON.stringify([positiveOutA]));
    assert.equal(JSON.stringify(value.state.evaluation.missingOutputs), JSON.stringify([positiveOutB]));
    assert.equal(JSON.stringify(value.state.evaluation.zeroCases), JSON.stringify([positiveCaseB]));

    const negativeCreated = await ctx.agents.create({
      sessionId: 'med-wt-neg-' + id,
      signal: new AbortController().signal
    });
    createdList.push(negativeCreated);
    const negativeAgent = negativeCreated.agent;
    assert.ok(negativeAgent, 'negative agent created');

    const negativeCaseA = 'case-a-' + id;
    const negativeCaseB = 'case-b-' + id;
    const negativeOutA = 'out/' + id + '/na.mask';
    const negativeOutB = 'out/' + id + '/nb.mask';
    value = await callTool(negativeAgent, {
      action: 'start',
      wallTimeLimitMs: 500,
      terminalPriority: 'timeout',
      expectedOutputs: [
        { caseId: negativeCaseA, path: negativeOutA },
        { caseId: negativeCaseB, path: negativeOutB }
      ]
    });
    assert.equal(value.ok, true, value.error);
    value = await callTool(negativeAgent, {
      action: 'artifacts',
      artifacts: [{ path: negativeOutA, writtenAtMs: Date.now() }]
    });
    assert.equal(value.ok, true, value.error);
    value = await callTool(negativeAgent, { action: 'submitted' });
    assert.equal(value.ok, true, value.error);
    assert.equal(value.state.status, 'submitted');
    await delay(650);
    value = await callTool(negativeAgent, { action: 'state' });
    assert.equal(value.ok, true, value.error);
    assert.equal(value.state.status, 'submitted');
    assert.equal(value.state.evaluation.timeBoundaryApplied, false);
    assert.equal(JSON.stringify(value.state.evaluation.zeroCases), JSON.stringify([]));
  } finally {
    for (const created of createdList) {
      if (created && typeof created.dispose === 'function') {
        await created.dispose();
      }
    }
  }
}
