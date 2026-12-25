// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGateState, reduceGateEvent, extractGateEvent } from './index.mjs';

function run(state, event) {
  return reduceGateEvent(state, event);
}

test('positive', () => {
  const iterationId = 'iter-positive';
  const proposalId = 'proposal-positive';
  let state = createGateState();
  let out = run(state, {
    operation: 'propose',
    proposalId,
    iterationId,
    proposal: { tag: 'original' }
  });
  state = out.state;
  assert.equal(out.result.ok, true);
  assert.equal(out.result.outcome, 'pending-review');
  assert.equal(out.result.revision, 1);

  let request = run(state, {
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 1
  });
  assert.equal(request.result.allowed, false);
  assert.equal(request.result.code, 'AWAITING_REVIEW');

  out = run(state, {
    operation: 'decision',
    proposalId,
    iterationId,
    revision: 1,
    decision: 'reject',
    reason: 'coverage reason'
  });
  state = out.state;
  assert.equal(out.result.outcome, 'returned');
  assert.equal(out.result.revisionRequired, true);
  assert.equal(out.result.returnedProposal.reason, 'coverage reason');
  assert.equal(out.result.returnedProposal.proposal.tag, 'original');

  request = run(state, {
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 1
  });
  assert.equal(request.result.allowed, false);
  assert.equal(request.result.code, 'AWAITING_REVISION');
  assert.equal(request.result.reason, 'coverage reason');

  out = run(state, {
    operation: 'revise',
    proposalId,
    iterationId,
    revision: 1,
    proposal: { tag: 'revised' }
  });
  state = out.state;
  assert.equal(out.result.outcome, 'pending-review');
  assert.equal(out.result.revision, 2);
  assert.equal(out.result.returnedFrom, 1);

  request = run(state, {
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 2
  });
  assert.equal(request.result.allowed, false);
  assert.equal(request.result.code, 'AWAITING_REVIEW');

  out = run(state, {
    operation: 'decision',
    proposalId,
    iterationId,
    revision: 2,
    decision: 'release'
  });
  state = out.state;
  assert.equal(out.result.outcome, 'released');
  assert.equal(out.result.releasedProposal.proposal.tag, 'revised');
  assert.equal(out.result.releasedProposal.revision, 2);

  request = run(state, {
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 2
  });
  assert.equal(request.result.allowed, true);
  assert.equal(request.result.outcome, 'released');
  assert.equal(request.result.releasedProposal.proposal.tag, 'revised');
});

test('negative', () => {
  const iterationId = 'iter-negative';
  const proposalId = 'proposal-negative';
  let state = createGateState();
  let out = run(state, {
    operation: 'propose',
    proposalId,
    iterationId,
    proposal: { tag: 'first-pass' }
  });
  state = out.state;

  out = run(state, {
    operation: 'decision',
    proposalId,
    iterationId,
    revision: 1,
    decision: 'release'
  });
  state = out.state;
  assert.equal(out.result.ok, true);
  assert.equal(out.result.outcome, 'released');
  assert.equal(out.result.revisionRequired, undefined);
  assert.equal(out.result.returnedProposal, undefined);
  assert.equal(state.records['p:' + proposalId].revision, 1);

  const request = run(state, {
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 1
  });
  assert.equal(request.result.allowed, true);
  assert.equal(request.result.outcome, 'released');
  assert.equal(request.result.releasedProposal.proposal.tag, 'first-pass');
});

test('unit: reject without non-empty reason is invalid and does not mutate state', () => {
  const iterationId = 'iter-bad';
  const proposalId = 'proposal-bad';
  let out = run(createGateState(), {
    operation: 'propose',
    proposalId,
    iterationId,
    proposal: { tag: 'x' }
  });
  const state = out.state;
  let threw = false;
  try {
    run(state, {
      operation: 'decision',
      proposalId,
      iterationId,
      revision: 1,
      decision: 'reject'
    });
  } catch (error) {
    threw = error instanceof Error && error.message.includes('reason');
  }
  assert.ok(threw, 'reject without reason must be rejected');
  const request = run(state, {
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 1
  });
  assert.equal(request.result.allowed, false);
  assert.equal(request.result.code, 'AWAITING_REVIEW');
});

test('unit: stale decision and stale execution request are blocked', () => {
  const iterationId = 'iter-stale';
  const proposalId = 'proposal-stale';
  let state = createGateState();
  let out = run(state, {
    operation: 'propose',
    proposalId,
    iterationId,
    proposal: { tag: 'one' }
  });
  state = out.state;
  out = run(state, {
    operation: 'decision',
    proposalId,
    iterationId,
    revision: 1,
    decision: 'reject',
    reason: 'needs revision'
  });
  state = out.state;
  out = run(state, {
    operation: 'revise',
    proposalId,
    iterationId,
    revision: 1,
    proposal: { tag: 'two' }
  });
  state = out.state;

  const stale = run(state, {
    operation: 'decision',
    proposalId,
    iterationId,
    revision: 1,
    decision: 'release'
  });
  assert.equal(stale.result.ok, false);
  assert.equal(stale.result.code, 'REVISION_MISMATCH');

  const request = run(stale.state, {
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 2
  });
  assert.equal(request.result.allowed, false);
  assert.equal(request.result.code, 'AWAITING_REVIEW');
});

test('unit: cross-iteration decision and execution request are blocked', () => {
  const iterationId = 'iter-one';
  const proposalId = 'proposal-cross';
  let state = createGateState();
  let out = run(state, {
    operation: 'propose',
    proposalId,
    iterationId,
    proposal: { tag: 'a' }
  });
  state = out.state;
  const decision = run(state, {
    operation: 'decision',
    proposalId,
    iterationId: 'iter-two',
    revision: 1,
    decision: 'release'
  });
  assert.equal(decision.result.ok, false);
  assert.equal(decision.result.code, 'ITERATION_MISMATCH');
  const request = run(state, {
    operation: 'requestExecution',
    proposalId,
    iterationId: 'iter-two',
    revision: 1
  });
  assert.equal(request.result.allowed, false);
  assert.equal(request.result.code, 'ITERATION_MISMATCH');
});

test('unit: unknown proposal execution request is fail-closed', () => {
  const state = createGateState();
  const request = run(state, {
    operation: 'requestExecution',
    proposalId: 'no-such',
    iterationId: 'iter-x'
  });
  assert.equal(request.result.ok, true);
  assert.equal(request.result.allowed, false);
  assert.equal(request.result.code, 'UNKNOWN_PROPOSAL');
  assert.equal(request.state, state);
});

test('unit: reject-revise loop has no implicit revision ceiling', () => {
  const iterationId = 'iter-loop';
  const proposalId = 'proposal-loop';
  let state = createGateState();
  let out = run(state, {
    operation: 'propose',
    proposalId,
    iterationId,
    proposal: { round: 1 }
  });
  state = out.state;
  for (let i = 0; i < 25; i++) {
    const current = i + 1;
    out = run(state, {
      operation: 'decision',
      proposalId,
      iterationId,
      revision: current,
      decision: 'reject',
      reason: 'round ' + current
    });
    assert.equal(out.result.outcome, 'returned');
    state = out.state;
    out = run(state, {
      operation: 'revise',
      proposalId,
      iterationId,
      revision: current,
      proposal: { round: current + 1 }
    });
    assert.equal(out.result.outcome, 'pending-review');
    assert.equal(out.result.revision, current + 1);
    state = out.state;
  }
  const request = run(state, {
    operation: 'requestExecution',
    proposalId,
    iterationId
  });
  assert.equal(request.result.allowed, false);
  assert.equal(request.result.code, 'AWAITING_REVIEW');
  assert.equal(state.records['p:' + proposalId].revision, 26);
});

test('unit: session event extraction only accepts the explicit marker', () => {
  assert.deepEqual(
    extractGateEvent({ type: 'host/event', data: { criticGateLoop: { operation: 'propose' } } }),
    { operation: 'propose' }
  );
  assert.equal(extractGateEvent({ type: 'tool/call', data: { name: 'x' } }), null);
  assert.equal(extractGateEvent(null), null);
});

export async function runtimeCheck(ctx, assert) {
  const seed = globalThis.crypto.randomUUID();

  async function call(input) {
    const callId = 'critic-gate-loop-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'critic-gate-loop',
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing result for ' + callId);
    return hit.result;
  }

  async function okValue(input) {
    const item = await call(input);
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const proposalId = 'runtime-positive-' + seed;
  const iterationId = 'runtime-iteration-' + seed;
  let value = await okValue({
    operation: 'propose',
    proposalId,
    iterationId,
    proposal: { tag: 'original' }
  });
  assert.equal(value.outcome, 'pending-review');
  value = await okValue({
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 1
  });
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'AWAITING_REVIEW');
  value = await okValue({
    operation: 'decision',
    proposalId,
    iterationId,
    revision: 1,
    decision: 'reject',
    reason: 'runtime reason'
  });
  assert.equal(value.outcome, 'returned');
  assert.equal(value.returnedProposal.reason, 'runtime reason');
  value = await okValue({
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 1
  });
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'AWAITING_REVISION');
  value = await okValue({
    operation: 'revise',
    proposalId,
    iterationId,
    revision: 1,
    proposal: { tag: 'revised' }
  });
  assert.equal(value.outcome, 'pending-review');
  assert.equal(value.revision, 2);
  value = await okValue({
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 2
  });
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'AWAITING_REVIEW');
  value = await okValue({
    operation: 'decision',
    proposalId,
    iterationId,
    revision: 2,
    decision: 'release'
  });
  assert.equal(value.outcome, 'released');
  value = await okValue({
    operation: 'requestExecution',
    proposalId,
    iterationId,
    revision: 2
  });
  assert.equal(value.allowed, true);
  assert.equal(value.releasedProposal.proposal.tag, 'revised');
  assert.equal(value.releasedProposal.revision, 2);

  const negativeId = 'runtime-negative-' + seed;
  const negativeIteration = 'runtime-iteration-negative-' + seed;
  await okValue({
    operation: 'propose',
    proposalId: negativeId,
    iterationId: negativeIteration,
    proposal: { tag: 'first-pass' }
  });
  value = await okValue({
    operation: 'decision',
    proposalId: negativeId,
    iterationId: negativeIteration,
    revision: 1,
    decision: 'release'
  });
  assert.equal(value.outcome, 'released');
  assert.equal(value.returnedProposal, undefined);
  assert.equal(value.revisionRequired, undefined);
  value = await okValue({
    operation: 'requestExecution',
    proposalId: negativeId,
    iterationId: negativeIteration,
    revision: 1
  });
  assert.equal(value.allowed, true);
  assert.equal(value.releasedProposal.proposal.tag, 'first-pass');

  const invalidId = 'runtime-invalid-' + seed;
  await okValue({
    operation: 'propose',
    proposalId: invalidId,
    iterationId,
    proposal: { tag: 'no-reason' }
  });
  const invalid = await call({
    operation: 'decision',
    proposalId: invalidId,
    iterationId,
    revision: 1,
    decision: 'reject'
  });
  assert.equal(invalid.isError, true, 'reject without reason must fail');
  assert.ok(invalid.error, 'missing error detail');
  value = await okValue({
    operation: 'requestExecution',
    proposalId: invalidId,
    iterationId,
    revision: 1
  });
  assert.equal(value.allowed, false);
  assert.equal(value.code, 'AWAITING_REVIEW');
}
