// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS, createInitialState, applyCandidateEvaluation, applyStepsUpdate } from './index.mjs';

function initialInput() {
  return {
    currentImplementation: 'impl-current',
    validationSetId: 'val-set-1',
    validationPerformance: 0.8,
    remainingSteps: 2,
    loopActive: true,
    history: []
  };
}

function candidateInput(overrides = {}) {
  return {
    candidateImplementation: 'impl-next',
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: 'val-set-1',
    validationPerformance: 0.9,
    finding: 'failure-finding',
    change: 'code-revision',
    ...overrides
  };
}

test('positive', () => {
  const state = createInitialState(initialInput());
  const outcome = applyCandidateEvaluation(state, candidateInput({ validationPerformance: 0.86 }));
  assert.equal(outcome.decision.accepted, true);
  assert.equal(outcome.decision.reason, 'accepted-next-iteration');
  assert.equal(outcome.decision.loopTerminated, false);
  assert.equal(outcome.state.currentImplementation, 'impl-next');
  assert.equal(outcome.state.validationPerformance, 0.86);
  assert.equal(outcome.state.history.length, 1);
  assert.equal(outcome.state.history[0].finding, 'failure-finding');
  assert.equal(outcome.state.history[0].change, 'code-revision');
  assert.equal(outcome.state.history[0].before, 0.8);
  assert.equal(outcome.state.history[0].after, 0.86);
  assert.equal(outcome.state.loopActive, true);
  assert.equal(state.currentImplementation, 'impl-current');
  assert.equal(state.history.length, 0);
});

test('negative', () => {
  const state = createInitialState(initialInput());
  const before = JSON.stringify(state);
  const outcome = applyCandidateEvaluation(state, candidateInput({ validationPerformance: 0.99 }), { enabled: false });
  assert.equal(outcome.decision.accepted, false);
  assert.equal(outcome.decision.reason, 'plugin-disabled');
  assert.equal(outcome.decision.loopTerminated, false);
  assert.equal(JSON.stringify(outcome.state), before);
  assert.equal(outcome.state.currentImplementation, 'impl-current');
  assert.equal(outcome.state.history.length, 0);
  assert.equal(outcome.state.loopActive, true);
});

test('equal performance is not strictly better', () => {
  const state = createInitialState(initialInput());
  const outcome = applyCandidateEvaluation(state, candidateInput({ validationPerformance: 0.8 }));
  assert.equal(outcome.decision.accepted, false);
  assert.equal(outcome.decision.reason, 'not-strictly-better');
  assert.equal(outcome.decision.loopTerminated, true);
  assert.equal(outcome.state.loopActive, false);
  assert.equal(outcome.state.currentImplementation, 'impl-current');
  assert.equal(outcome.state.validationPerformance, 0.8);
  assert.equal(outcome.state.history.length, 0);
});

test('terminated loop blocks further candidate', () => {
  const state = createInitialState(initialInput());
  const first = applyCandidateEvaluation(state, candidateInput({ validationPerformance: 0.8 }));
  const second = applyCandidateEvaluation(first.state, candidateInput({ validationPerformance: 0.95 }));
  assert.equal(second.decision.accepted, false);
  assert.equal(second.decision.reason, 'loop-not-active');
  assert.equal(JSON.stringify(second.state), JSON.stringify(first.state));
  assert.equal(second.state.currentImplementation, 'impl-current');
  assert.equal(second.state.history.length, 0);
});

test('failed execution rejects even with high performance', () => {
  const state = createInitialState(initialInput());
  const outcome = applyCandidateEvaluation(state, candidateInput({ executedOk: false, validationPerformance: null }));
  assert.equal(outcome.decision.accepted, false);
  assert.equal(outcome.decision.reason, 'program-execution-failed');
  assert.equal(outcome.state.loopActive, false);
  assert.equal(outcome.state.currentImplementation, 'impl-current');
  assert.equal(outcome.state.history.length, 0);
});

test('failed predefined rules rejects even with high performance', () => {
  const state = createInitialState(initialInput());
  const outcome = applyCandidateEvaluation(state, candidateInput({ predefinedRulesOk: false, validationPerformance: 0.99 }));
  assert.equal(outcome.decision.accepted, false);
  assert.equal(outcome.decision.reason, 'predefined-rules-failed');
  assert.equal(outcome.state.loopActive, false);
  assert.equal(outcome.state.currentImplementation, 'impl-current');
  assert.equal(outcome.state.history.length, 0);
});

test('different validation set does not mutate state', () => {
  const state = createInitialState(initialInput());
  const before = JSON.stringify(state);
  const outcome = applyCandidateEvaluation(state, candidateInput({ validationSetId: 'val-set-other', validationPerformance: 0.99 }));
  assert.equal(outcome.decision.accepted, false);
  assert.equal(outcome.decision.reason, 'different-validation-set');
  assert.equal(outcome.decision.loopTerminated, false);
  assert.equal(JSON.stringify(outcome.state), before);
  assert.equal(outcome.state.loopActive, true);
  assert.equal(outcome.state.history.length, 0);
});

test('remaining steps exhausted accepts then terminates', () => {
  const state = createInitialState({ ...initialInput(), remainingSteps: 0 });
  const outcome = applyCandidateEvaluation(state, candidateInput({ validationPerformance: 0.9 }));
  assert.equal(outcome.decision.accepted, true);
  assert.equal(outcome.decision.loopTerminated, true);
  assert.equal(outcome.decision.reason, 'remaining-steps-exhausted');
  assert.equal(outcome.state.loopActive, false);
  assert.equal(outcome.state.currentImplementation, 'impl-next');
  assert.equal(outcome.state.history.length, 1);
});

test('steps update closes loop at zero and never reopens it', () => {
  const state = createInitialState(initialInput());
  const updated = applyStepsUpdate(state, 0);
  assert.equal(updated.remainingSteps, 0);
  assert.equal(updated.loopActive, false);
  const reopened = applyStepsUpdate(updated, 3);
  assert.equal(reopened.remainingSteps, 3);
  assert.equal(reopened.loopActive, false);
  const outcome = applyCandidateEvaluation(reopened, candidateInput({ validationPerformance: 0.95 }));
  assert.equal(outcome.decision.accepted, false);
  assert.equal(outcome.decision.reason, 'loop-not-active');
  assert.equal(outcome.state.currentImplementation, 'impl-current');
  assert.equal(outcome.state.history.length, 0);
});

test('invalid inputs are rejected', () => {
  const state = createInitialState(initialInput());
  assert.throws(() => createInitialState({ ...initialInput(), remainingSteps: -1 }), Error);
  assert.throws(() => applyCandidateEvaluation(state, candidateInput({ candidateImplementation: '' })), Error);
  assert.throws(() => applyCandidateEvaluation(state, candidateInput({ executedOk: true, validationPerformance: null })), Error);
  assert.throws(() => applyCandidateEvaluation(state, candidateInput({ validationSetId: '' })), Error);
  assert.throws(() => applyStepsUpdate(state, -1), Error);
});

export async function runtimeCheck(ctx, assert) {
  const runTag = globalThis.crypto.randomUUID();
  const callTool = async (toolName, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit);
    return hit.result;
  };
  const succeed = (item) => {
    assert.equal(item.isError, false, item.error ? item.error.message : '');
    return item.value;
  };

  let item = await callTool(TOOLS.init, {
    currentImplementation: 'impl-' + runTag + '-A',
    validationSetId: 'val-' + runTag,
    validationPerformance: 0.8,
    remainingSteps: 2,
    loopActive: true,
    history: []
  });
  succeed(item);

  item = await callTool(TOOLS.evaluate, {
    candidateImplementation: 'impl-' + runTag + '-B',
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: 'val-' + runTag,
    validationPerformance: 0.86,
    finding: 'finding-' + runTag,
    change: 'change-' + runTag
  });
  const ack = succeed(item);
  assert.equal(ack.submitted, true);

  item = await callTool(TOOLS.status, {});
  let status = succeed(item);
  assert.equal(status.initialized, true);
  assert.equal(status.lastDecision.accepted, true);
  assert.equal(status.lastDecision.reason, 'accepted-next-iteration');
  assert.equal(status.state.currentImplementation, 'impl-' + runTag + '-B');
  assert.equal(status.state.validationPerformance, 0.86);
  assert.equal(status.state.history.length, 1);
  assert.equal(status.state.history[0].before, 0.8);
  assert.equal(status.state.history[0].after, 0.86);
  assert.equal(status.state.loopActive, true);

  item = await callTool(TOOLS.gate, {});
  let gate = succeed(item);
  assert.equal(gate.allowed, true);

  item = await callTool(TOOLS.evaluate, {
    candidateImplementation: 'impl-' + runTag + '-C',
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: 'val-' + runTag,
    validationPerformance: 0.86,
    finding: 'finding-' + runTag + '-2',
    change: 'change-' + runTag + '-2'
  });
  succeed(item);

  item = await callTool(TOOLS.status, {});
  status = succeed(item);
  assert.equal(status.lastDecision.accepted, false);
  assert.equal(status.lastDecision.reason, 'not-strictly-better');
  assert.equal(status.state.currentImplementation, 'impl-' + runTag + '-B');
  assert.equal(status.state.history.length, 1);
  assert.equal(status.state.loopActive, false);

  item = await callTool(TOOLS.gate, {});
  gate = succeed(item);
  assert.equal(gate.allowed, false);

  item = await callTool(TOOLS.init, {
    currentImplementation: 'impl-' + runTag + '-E',
    validationSetId: 'val-' + runTag + '-E',
    validationPerformance: 0.4,
    remainingSteps: 0,
    loopActive: true,
    history: []
  });
  succeed(item);

  item = await callTool(TOOLS.evaluate, {
    candidateImplementation: 'impl-' + runTag + '-F',
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: 'val-' + runTag + '-E',
    validationPerformance: 0.9,
    finding: 'finding-' + runTag + '-3',
    change: 'change-' + runTag + '-3'
  });
  succeed(item);

  item = await callTool(TOOLS.status, {});
  status = succeed(item);
  assert.equal(status.lastDecision.accepted, true);
  assert.equal(status.lastDecision.reason, 'remaining-steps-exhausted');
  assert.equal(status.lastDecision.loopTerminated, true);
  assert.equal(status.state.currentImplementation, 'impl-' + runTag + '-F');
  assert.equal(status.state.history.length, 1);
  assert.equal(status.state.loopActive, false);

  item = await callTool(TOOLS.gate, {});
  gate = succeed(item);
  assert.equal(gate.allowed, false);

  item = await callTool(TOOLS.init, {
    currentImplementation: 'impl-' + runTag + '-G',
    validationSetId: 'val-' + runTag + '-G',
    validationPerformance: 0.5,
    remainingSteps: 1,
    loopActive: true,
    history: []
  });
  succeed(item);

  item = await callTool(TOOLS.evaluate, {
    candidateImplementation: 'impl-' + runTag + '-H',
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: 'val-' + runTag + '-H',
    validationPerformance: 0.99,
    finding: 'finding-' + runTag + '-4',
    change: 'change-' + runTag + '-4'
  });
  succeed(item);

  item = await callTool(TOOLS.status, {});
  status = succeed(item);
  assert.equal(status.lastDecision.accepted, false);
  assert.equal(status.lastDecision.reason, 'different-validation-set');
  assert.equal(status.state.currentImplementation, 'impl-' + runTag + '-G');
  assert.equal(status.state.loopActive, true);
  assert.equal(status.state.history.length, 0);

  item = await callTool(TOOLS.updateSteps, { remainingSteps: 0 });
  succeed(item);
  item = await callTool(TOOLS.status, {});
  status = succeed(item);
  assert.equal(status.state.loopActive, false);
  assert.equal(status.state.remainingSteps, 0);
  item = await callTool(TOOLS.gate, {});
  gate = succeed(item);
  assert.equal(gate.allowed, false);
}