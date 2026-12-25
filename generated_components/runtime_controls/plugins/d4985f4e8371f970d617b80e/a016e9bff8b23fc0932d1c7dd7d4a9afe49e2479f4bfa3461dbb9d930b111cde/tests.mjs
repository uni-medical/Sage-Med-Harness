// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PHASES, ACTION_TYPES, computeControlStep } from './index.mjs';

function makeInput(goalSatisfied, actionType, phase = 'history-taking') {
  return {
    phase,
    internalState: {
      patientContext: { synthetic: true },
      ddx: [],
      knowledgeGaps: [],
      phaseGoalSatisfied: goalSatisfied,
      actionType,
    },
  };
}

test('positive', () => {
  const { state, output } = computeControlStep(null, makeInput(true, 'targeted-inquiry'));
  assert.equal(output.phase, 'ddx-management');
  assert.equal(output.transitioned, true);
  assert.equal(output.actionType, 'targeted-inquiry');
  assert.deepEqual(output.transitionSignal, {
    type: 'phase-transition',
    fromPhase: 'history-taking',
    toPhase: 'ddx-management',
  });
  assert.equal(state.phase, 'ddx-management');
  assert.equal(state.lastActionType, 'targeted-inquiry');
});

test('negative', () => {
  const { state, output } = computeControlStep(null, makeInput(false, 'targeted-inquiry'));
  assert.equal(output.phase, 'history-taking');
  assert.equal(output.transitioned, false);
  assert.equal(output.transitionSignal, null);
  assert.equal(output.actionType, 'targeted-inquiry');
  assert.equal(state.phase, 'history-taking');
});

test('phase order and action vocabulary', () => {
  assert.deepEqual(PHASES, ['history-taking', 'ddx-management', 'follow-up-questions']);
  assert.deepEqual(ACTION_TYPES, [
    'targeted-inquiry',
    'request-multimodal-data',
    'generate-internal-summary-ddx',
    'provide-explanation',
  ]);
});

test('sequential phase advance and terminal phase hold', () => {
  const first = computeControlStep(null, makeInput(true, 'targeted-inquiry', 'history-taking'));
  const second = computeControlStep(first.state, makeInput(true, 'generate-internal-summary-ddx', 'ddx-management'));
  const third = computeControlStep(second.state, makeInput(true, 'provide-explanation', 'follow-up-questions'));

  assert.equal(first.output.phase, 'ddx-management');
  assert.equal(second.output.phase, 'follow-up-questions');
  assert.deepEqual(second.output.transitionSignal, {
    type: 'phase-transition',
    fromPhase: 'ddx-management',
    toPhase: 'follow-up-questions',
  });
  assert.equal(third.output.phase, 'follow-up-questions');
  assert.equal(third.output.transitioned, false);
  assert.equal(third.output.transitionSignal, null);
  assert.equal(third.output.actionType, 'provide-explanation');
});

test('saved phase remains authoritative after initialization', () => {
  const first = computeControlStep(null, makeInput(true, 'targeted-inquiry', 'history-taking'));
  const second = computeControlStep(first.state, makeInput(true, 'provide-explanation', 'history-taking'));
  assert.equal(second.output.phase, 'follow-up-questions');
  assert.equal(second.output.transitioned, true);
});

test('all four host action criteria are accepted', () => {
  for (const actionType of [
    'targeted-inquiry',
    'request-multimodal-data',
    'generate-internal-summary-ddx',
    'provide-explanation',
  ]) {
    const { output } = computeControlStep(null, makeInput(false, actionType, 'ddx-management'));
    assert.equal(output.phase, 'ddx-management');
    assert.equal(output.actionType, actionType);
    assert.equal(output.transitioned, false);
  }
});

test('missing or unknown host criteria are rejected', () => {
  assert.throws(
    () => computeControlStep(null, { phase: 'history-taking', internalState: { actionType: 'targeted-inquiry' } }),
    /phaseGoalSatisfied/,
  );
  assert.throws(
    () => computeControlStep(null, { phase: 'history-taking', internalState: { phaseGoalSatisfied: true } }),
    /actionType/,
  );
  assert.throws(
    () => computeControlStep(null, { phase: 'history-taking', internalState: { phaseGoalSatisfied: true, actionType: 'invented-action' } }),
    /actionType/,
  );
  assert.throws(
    () => computeControlStep(null, { internalState: { phaseGoalSatisfied: true, actionType: 'targeted-inquiry' } }),
    /phase/,
  );
  assert.throws(
    () => computeControlStep(null, { phase: 'unknown-phase', internalState: { phaseGoalSatisfied: true, actionType: 'targeted-inquiry' } }),
    /phase/,
  );
  assert.throws(
    () => computeControlStep({ phase: 'unknown-phase' }, makeInput(false, 'targeted-inquiry')),
    /previous state/,
  );
});

test('controller state stores only control fields', () => {
  const { state } = computeControlStep(null, makeInput(true, 'targeted-inquiry'));
  assert.equal('patientContext' in state, false);
  assert.equal('ddx' in state, false);
  assert.equal('knowledgeGaps' in state, false);
  assert.equal('phase' in state, true);
});

export async function runtimeCheck(ctx, assert) {
  const api = ctx.reflect.get('stateAwareDialogueControl');
  assert.ok(api, 'stateAwareDialogueControl service must be provided');
  assert.equal(typeof api.apply, 'function');
  assert.equal(typeof api.getState, 'function');
  assert.equal(typeof api.clear, 'function');

  const uid = globalThis.crypto.randomUUID();
  const ids = [];
  try {
    const id1 = 'sadc-' + uid + '-a';
    ids.push(id1);
    const output1 = api.apply(id1, {
      phase: 'history-taking',
      internalState: {
        patientContext: { synthetic: true },
        ddx: [],
        knowledgeGaps: [],
        phaseGoalSatisfied: true,
        actionType: 'targeted-inquiry',
      },
    });
    assert.equal(output1.phase, 'ddx-management');
    assert.equal(output1.transitioned, true);
    assert.ok(output1.transitionSignal, 'transition signal required');
    assert.equal(output1.transitionSignal.fromPhase, 'history-taking');
    assert.equal(output1.transitionSignal.toPhase, 'ddx-management');
    assert.equal(output1.actionType, 'targeted-inquiry');
    const state1 = api.getState(id1);
    assert.ok(state1, 'session state must be stored');
    assert.equal(state1.phase, 'ddx-management');

    const id2 = 'sadc-' + uid + '-b';
    ids.push(id2);
    const output2 = api.apply(id2, {
      phase: 'history-taking',
      internalState: {
        patientContext: { synthetic: true },
        ddx: [],
        knowledgeGaps: [],
        phaseGoalSatisfied: false,
        actionType: 'provide-explanation',
      },
    });
    assert.equal(output2.phase, 'history-taking');
    assert.equal(output2.transitioned, false);
    assert.equal(output2.transitionSignal, null);
    assert.equal(output2.actionType, 'provide-explanation');
    const state2 = api.getState(id2);
    assert.ok(state2, 'unsatisfied session state must be stored');
    assert.equal(state2.phase, 'history-taking');

    const id3 = 'sadc-' + uid + '-c';
    ids.push(id3);
    const output3 = api.apply(id3, {
      phase: 'follow-up-questions',
      internalState: {
        patientContext: { synthetic: true },
        ddx: [],
        knowledgeGaps: [],
        phaseGoalSatisfied: true,
        actionType: 'request-multimodal-data',
      },
    });
    assert.equal(output3.phase, 'follow-up-questions');
    assert.equal(output3.transitioned, false);
    assert.equal(output3.transitionSignal, null);
    assert.equal(output3.actionType, 'request-multimodal-data');

    const id4 = 'sadc-' + uid + '-d';
    ids.push(id4);
    let rejected = false;
    try {
      api.apply(id4, {
        phase: 'history-taking',
        internalState: {
          phaseGoalSatisfied: true,
          actionType: 'invented-action',
        },
      });
    } catch (error) {
      rejected = /actionType/.test(String(error?.message ?? error));
    }
    assert.ok(rejected, 'invalid actionType must throw and report field name');
    assert.equal(api.getState(id4), null);
  } finally {
    for (const id of ids) {
      try { api.clear(id); } catch {}
    }
  }
}
