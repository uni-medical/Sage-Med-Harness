// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { initRunState, routeNodeEvent, appendErrorTraceback, MAX_ATTEMPTS } from './index.mjs';

const buildState = (retryEnabled) => {
  const init = initRunState({
    runId: 'unit_run',
    nodes: [
      { id: 'step_one', prompt: 'STEP_ONE_PROMPT' },
      { id: 'step_two', prompt: 'STEP_TWO_PROMPT' }
    ],
    retryEnabled
  });
  assert.equal(init.ok, true, init.reason);
  return init.state;
};

test('positive', () => {
  const state = buildState(true);
  const first = routeNodeEvent(state, {
    nodeId: 'step_one',
    status: 'failure',
    errorTraceback: 'ERR_A'
  });
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.decision.action, 'retry');
  assert.equal(first.decision.appededTraceback, true);
  assert.equal(first.decision.prompt, 'STEP_ONE_PROMPT\n\nERR_A');
  assert.equal(first.decision.nextNodeId, 'step_one');
  assert.equal(first.state.currentIndex, 0);
  assert.equal(first.state.attempts.step_one, 1);

  const afterRetry = routeNodeEvent(first.state, {
    nodeId: 'step_one',
    status: 'success'
  });
  assert.equal(afterRetry.decision.action, 'next');
  assert.equal(afterRetry.decision.prompt, 'STEP_TWO_PROMPT');
  assert.equal(afterRetry.decision.appededTraceback, false);
  assert.equal(afterRetry.state.currentIndex, 1);

  const failTwoFirst = routeNodeEvent(afterRetry.state, {
    nodeId: 'step_two',
    status: 'failure',
    errorTraceback: 'ERR_B'
  });
  assert.equal(failTwoFirst.decision.action, 'retry');
  assert.equal(failTwoFirst.decision.prompt, 'STEP_TWO_PROMPT\n\nERR_B');

  const failTwoSecond = routeNodeEvent(failTwoFirst.state, {
    nodeId: 'step_two',
    status: 'failure',
    errorTraceback: 'ERR_C'
  });
  assert.equal(failTwoSecond.ok, true, failTwoSecond.reason);
  assert.equal(failTwoSecond.decision.action, 'skip');
  assert.equal(failTwoSecond.decision.skipNodeId, 'step_two');
  assert.equal(failTwoSecond.decision.completed, true);
  assert.equal(failTwoSecond.decision.prompt, null);
  assert.equal(failTwoSecond.state.completed, true);
});

test('negative', () => {
  const state = buildState(false);
  const first = routeNodeEvent(state, {
    nodeId: 'step_one',
    status: 'failure',
    errorTraceback: 'ERR_A'
  });
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.decision.action, 'none');
  assert.equal(first.decision.appededTraceback, false);
  assert.equal(first.decision.prompt, null);
  assert.equal(first.decision.skipNodeId, null);
  assert.equal(first.state.currentIndex, 0);
  assert.equal(first.state.completed, false);
  assert.equal(first.state.attempts.step_one, undefined);
  assert.equal(first.state.skipNodes.length, 0);

  const success = routeNodeEvent(first.state, {
    nodeId: 'step_one',
    status: 'success'
  });
  assert.equal(success.decision.action, 'next');
  assert.equal(success.decision.prompt, 'STEP_TWO_PROMPT');
});

test('skip advances to following topology node', () => {
  const init = initRunState({
    runId: 'skip_run',
    nodes: [
      { id: 'step_one', prompt: 'ONE' },
      { id: 'step_two', prompt: 'TWO' },
      { id: 'step_three', prompt: 'THREE' }
    ],
    retryEnabled: true
  });
  assert.equal(init.ok, true, init.reason);
  const first = routeNodeEvent(init.state, {
    nodeId: 'step_one',
    status: 'failure',
    errorTraceback: 'E1'
  });
  assert.equal(first.decision.action, 'retry');
  const second = routeNodeEvent(first.state, {
    nodeId: 'step_one',
    status: 'failure',
    errorTraceback: 'E2'
  });
  assert.equal(second.decision.action, 'skip');
  assert.equal(second.decision.skipNodeId, 'step_one');
  assert.equal(second.decision.nextNodeId, 'step_two');
  assert.equal(second.decision.prompt, 'TWO');
  assert.equal(second.decision.completed, false);
  assert.equal(second.state.currentIndex, 1);
  assert.equal(second.state.skipNodes[0], 'step_one');

  const next = routeNodeEvent(second.state, {
    nodeId: 'step_two',
    status: 'success'
  });
  assert.equal(next.decision.action, 'next');
  assert.equal(next.decision.nextNodeId, 'step_three');
});

test('invalid or out-of-order events reject without state damage', () => {
  const badInit = initRunState({
    runId: 'bad',
    nodes: [
      { id: 'same', prompt: 'P' },
      { id: 'same', prompt: 'Q' }
    ],
    retryEnabled: true
  });
  assert.equal(badInit.ok, false);
  assert.equal(badInit.reason, 'node-id-duplicate');

  const state = buildState(true);
  const missing = routeNodeEvent(state, {
    nodeId: 'step_one',
    status: 'failure'
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing-error-traceback');

  const wrongNode = routeNodeEvent(state, {
    nodeId: 'step_two',
    status: 'failure',
    errorTraceback: 'E'
  });
  assert.equal(wrongNode.ok, false);
  assert.equal(wrongNode.reason, 'node-not-current');
  assert.equal(state.currentIndex, 0);
  assert.equal(state.attempts.step_one, undefined);

  const badStatus = routeNodeEvent(state, {
    nodeId: 'step_one',
    status: 'unknown'
  });
  assert.equal(badStatus.ok, false);
  assert.equal(badStatus.reason, 'invalid-status');

  assert.equal(appendErrorTraceback('P', 'T'), 'P\n\nT');
  assert.equal(MAX_ATTEMPTS, 2);

  const oneNode = initRunState({
    runId: 'one',
    nodes: [{ id: 'only', prompt: 'ONLY' }],
    retryEnabled: true
  });
  const done = routeNodeEvent(oneNode.state, {
    nodeId: 'only',
    status: 'success'
  });
  assert.equal(done.decision.action, 'complete');
  assert.equal(done.state.completed, true);
  const afterDone = routeNodeEvent(done.state, {
    nodeId: 'only',
    status: 'success'
  });
  assert.equal(afterDone.ok, false);
  assert.equal(afterDone.reason, 'run-completed');
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID();
  const signal = new AbortController().signal;
  const call = async (input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'node_retry_route',
        arguments: JSON.stringify(input)
      }],
      signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const nodes = [
    { id: 'rc_step_alpha', prompt: 'RC_PROMPT_ALPHA' },
    { id: 'rc_step_beta', prompt: 'RC_PROMPT_BETA' }
  ];
  const enabledRun = 'rc_enabled_' + suffix;
  const disabledRun = 'rc_disabled_' + suffix;
  const skipRun = 'rc_skip_' + suffix;

  const regEnabled = await call({
    action: 'register',
    runId: enabledRun,
    nodes,
    retryEnabled: true
  });
  assert.equal(regEnabled.ok, true, regEnabled.reason);
  assert.equal(regEnabled.retryEnabled, true);

  const failEnabled = await call({
    action: 'node_result',
    runId: enabledRun,
    nodeId: nodes[0].id,
    status: 'failure',
    errorTraceback: 'RC_TRACEBACK_A'
  });
  assert.equal(failEnabled.ok, true, failEnabled.reason);
  assert.equal(failEnabled.decision.action, 'retry');
  assert.equal(failEnabled.decision.appededTraceback, true);
  assert.equal(failEnabled.decision.prompt, nodes[0].prompt + '\n\nRC_TRACEBACK_A');
  assert.equal(failEnabled.decision.nextNodeId, nodes[0].id);
  assert.equal(failEnabled.followupCalled, false);

  const successEnabled = await call({
    action: 'node_result',
    runId: enabledRun,
    nodeId: nodes[0].id,
    status: 'success'
  });
  assert.equal(successEnabled.decision.action, 'next');
  assert.equal(successEnabled.decision.prompt, nodes[1].prompt);
  const completeEnabled = await call({
    action: 'node_result',
    runId: enabledRun,
    nodeId: nodes[1].id,
    status: 'success'
  });
  assert.equal(completeEnabled.decision.action, 'complete');

  const regDisabled = await call({
    action: 'register',
    runId: disabledRun,
    nodes,
    retryEnabled: false
  });
  assert.equal(regDisabled.ok, true, regDisabled.reason);
  const failDisabled = await call({
    action: 'node_result',
    runId: disabledRun,
    nodeId: nodes[0].id,
    status: 'failure',
    errorTraceback: 'RC_TRACEBACK_A'
  });
  assert.equal(failDisabled.ok, true, failDisabled.reason);
  assert.equal(failDisabled.decision.action, 'none');
  assert.equal(failDisabled.decision.appededTraceback, false);
  assert.equal(failDisabled.decision.prompt, null);
  assert.equal(failDisabled.followupCalled, false);
  const successDisabled = await call({
    action: 'node_result',
    runId: disabledRun,
    nodeId: nodes[0].id,
    status: 'success'
  });
  assert.equal(successDisabled.decision.action, 'next');
  await call({
    action: 'node_result',
    runId: disabledRun,
    nodeId: nodes[1].id,
    status: 'success'
  });

  const regSkip = await call({
    action: 'register',
    runId: skipRun,
    nodes,
    retryEnabled: true
  });
  assert.equal(regSkip.ok, true, regSkip.reason);
  const firstSkipFail = await call({
    action: 'node_result',
    runId: skipRun,
    nodeId: nodes[0].id,
    status: 'failure',
    errorTraceback: 'RC_TRACEBACK_1'
  });
  assert.equal(firstSkipFail.decision.action, 'retry');
  const secondSkipFail = await call({
    action: 'node_result',
    runId: skipRun,
    nodeId: nodes[0].id,
    status: 'failure',
    errorTraceback: 'RC_TRACEBACK_2'
  });
  assert.equal(secondSkipFail.ok, true, secondSkipFail.reason);
  assert.equal(secondSkipFail.decision.action, 'skip');
  assert.equal(secondSkipFail.decision.skipNodeId, nodes[0].id);
  assert.equal(secondSkipFail.decision.nextNodeId, nodes[1].id);
  assert.equal(secondSkipFail.decision.prompt, nodes[1].prompt);
  await call({
    action: 'node_result',
    runId: skipRun,
    nodeId: nodes[1].id,
    status: 'success'
  });
}