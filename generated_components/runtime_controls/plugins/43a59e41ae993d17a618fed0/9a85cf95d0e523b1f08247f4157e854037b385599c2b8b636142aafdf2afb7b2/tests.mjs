// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialState,
  setControl,
  validatePlanCheck,
  recordPlanCheck,
  triggerBufferReplay,
  renderPromptContext
} from './index.mjs';

function planEvent(tag) {
  return { category: 'synthetic-plan-event', tag };
}

test('positive', () => {
  const initial = createInitialState();
  const enabled = setControl(initial, true);
  const first = recordPlanCheck(enabled, {
    caseId: 'P-1',
    planEvent: planEvent('P-1'),
    coverage_gate: false,
    confidence: 0.8
  });
  assert.equal(first.allowed, true);
  assert.equal(first.recorded, true);
  assert.equal(first.state.buffered.length, 1);
  assert.equal(first.state.buffered[0].caseId, 'P-1');
  assert.equal(first.state.buffered[0].coverage_gate, false);
  assert.equal(first.state.buffered[0].confidence, 0.8);
  assert.equal(first.state.buffered[0].buffer_flag, true);
  assert.equal(first.state.buffered[0].replayResults.length, 0);

  const second = recordPlanCheck(first.state, {
    caseId: 'P-2',
    planEvent: planEvent('P-2'),
    coverage_gate: false,
    confidence: 0.95
  });
  assert.equal(second.recorded, true);
  assert.equal(second.state.buffered.length, 2);

  const replay = triggerBufferReplay(second.state, 'run-positive');
  assert.equal(replay.allowed, true);
  assert.equal(replay.replayId, 'run-positive');
  assert.equal(replay.replayedCaseIds.length, 2);
  assert.equal(replay.replayedCaseIds[0], 'P-1');
  assert.equal(replay.replayedCaseIds[1], 'P-2');
  assert.equal(replay.results.length, 2);
  assert.equal(replay.results[0].replayId, 'run-positive');
  assert.equal(replay.results[0].caseId, 'P-1');
  assert.equal(replay.results[0].status, 're-injected');
  assert.equal(replay.state.lastReplayId, 'run-positive');
  assert.equal(replay.state.buffered[0].replayResults.length, 1);
  assert.equal(replay.state.buffered[1].replayResults.length, 1);

  assert.equal(second.state.lastReplayId, null);
  assert.equal(second.state.buffered[0].replayResults.length, 0);
  assert.equal(enabled.buffered.length, 0);

  const text = renderPromptContext(replay.state);
  assert.ok(text.includes('run-positive'));
  assert.ok(text.includes('P-1'));
  assert.ok(text.includes('P-2'));
  assert.ok(text.includes('Targeted buffer_replay retry context'));
});

test('negative', () => {
  const enabled = setControl(createInitialState(), true);

  const covered = recordPlanCheck(enabled, {
    caseId: 'N-covered',
    planEvent: planEvent('N-covered'),
    coverage_gate: true,
    confidence: 0.95
  });
  assert.equal(covered.allowed, true);
  assert.equal(covered.recorded, false);
  assert.equal(covered.state.buffered.length, 0);
  assert.equal(renderPromptContext(covered.state), '');

  const low = recordPlanCheck(enabled, {
    caseId: 'N-low',
    planEvent: planEvent('N-low'),
    coverage_gate: false,
    confidence: 0.79
  });
  assert.equal(low.allowed, true);
  assert.equal(low.recorded, false);
  assert.equal(low.state.buffered.length, 0);
  assert.equal(renderPromptContext(low.state), '');

  const disabled = setControl(createInitialState(), false);
  const offRecord = recordPlanCheck(disabled, {
    caseId: 'N-off',
    planEvent: planEvent('N-off'),
    coverage_gate: false,
    confidence: 0.9
  });
  assert.equal(offRecord.allowed, false);
  assert.equal(offRecord.recorded, false);
  assert.equal(offRecord.state.buffered.length, 0);
  const offReplay = triggerBufferReplay(disabled, 'run-off');
  assert.equal(offReplay.allowed, false);
  assert.equal(offReplay.replayedCaseIds.length, 0);
  assert.equal(offReplay.results.length, 0);

  const buffered = recordPlanCheck(enabled, {
    caseId: 'N-held',
    planEvent: planEvent('N-held'),
    coverage_gate: false,
    confidence: 0.9
  });
  assert.equal(buffered.recorded, true);
  assert.equal(buffered.state.lastReplayId, null);
  assert.equal(buffered.state.buffered[0].replayResults.length, 0);

  const oneRun = triggerBufferReplay(buffered.state, 'run-held');
  const disabledAfter = setControl(oneRun.state, false);
  const offAfterRecord = recordPlanCheck(disabledAfter, {
    caseId: 'N-after',
    planEvent: planEvent('N-after'),
    coverage_gate: false,
    confidence: 0.99
  });
  assert.equal(offAfterRecord.recorded, false);
  assert.equal(JSON.stringify(offAfterRecord.state), JSON.stringify(disabledAfter));
  const offAfterReplay = triggerBufferReplay(disabledAfter, 'run-after');
  assert.equal(offAfterReplay.allowed, false);
  assert.equal(JSON.stringify(offAfterReplay.state), JSON.stringify(disabledAfter));
  assert.equal(JSON.stringify(disabledAfter.buffered), JSON.stringify(oneRun.state.buffered));
});

test('unset control refuses operations without mutating state', () => {
  const state = createInitialState();
  const record = recordPlanCheck(state, {
    caseId: 'U-1',
    planEvent: planEvent('U-1'),
    coverage_gate: false,
    confidence: 0.9
  });
  assert.equal(record.allowed, false);
  assert.equal(record.recorded, false);
  assert.equal(record.state.buffered.length, 0);
  const replay = triggerBufferReplay(state, 'run-unset');
  assert.equal(replay.allowed, false);
  assert.equal(replay.results.length, 0);
  assert.equal(replay.state.lastReplayId, null);
});

test('confidence threshold and coverage gate are independent', () => {
  const enabled = setControl(createInitialState(), true);
  const atThreshold = recordPlanCheck(enabled, {
    caseId: 'T-08',
    planEvent: planEvent('T-08'),
    coverage_gate: false,
    confidence: 0.8
  });
  assert.equal(atThreshold.recorded, true);
  const below = recordPlanCheck(atThreshold.state, {
    caseId: 'T-079',
    planEvent: planEvent('T-079'),
    coverage_gate: false,
    confidence: 0.799
  });
  assert.equal(below.recorded, false);
  assert.equal(below.state.buffered.length, 1);
  const coveredAtHigh = recordPlanCheck(below.state, {
    caseId: 'T-cov',
    planEvent: planEvent('T-cov'),
    coverage_gate: true,
    confidence: 1
  });
  assert.equal(coveredAtHigh.recorded, false);
  assert.equal(coveredAtHigh.state.buffered.length, 1);
});

test('targeted replay context only includes the replayed snapshot', () => {
  const enabled = setControl(createInitialState(), true);
  const a = recordPlanCheck(enabled, {
    caseId: 'A',
    planEvent: { marker: 'old-plan-marker' },
    coverage_gate: false,
    confidence: 0.9
  });
  const run1 = triggerBufferReplay(a.state, 'run-1');
  const b = recordPlanCheck(run1.state, {
    caseId: 'B',
    planEvent: { marker: 'new-plan-marker' },
    coverage_gate: false,
    confidence: 0.9
  });
  const text1 = renderPromptContext(b.state);
  const tail1 = text1.slice(text1.indexOf('Targeted buffer_replay retry context'));
  assert.ok(tail1.includes('old-plan-marker'));
  assert.equal(tail1.includes('new-plan-marker'), false);

  const run2 = triggerBufferReplay(b.state, 'run-2');
  const text2 = renderPromptContext(run2.state);
  const tail2 = text2.slice(text2.indexOf('Targeted buffer_replay retry context'));
  assert.ok(tail2.includes('old-plan-marker'));
  assert.ok(tail2.includes('new-plan-marker'));
  assert.equal(run2.state.lastReplayId, 'run-2');
  assert.equal(run2.state.buffered[0].replayResults.length, 2);
  assert.equal(run2.state.buffered[0].replayResults[0].replayId, 'run-1');
  assert.equal(run2.state.buffered[0].replayResults[1].replayId, 'run-2');
});

test('duplicate case keeps existing buffer and replay results', () => {
  const enabled = setControl(createInitialState(), true);
  const first = recordPlanCheck(enabled, {
    caseId: 'D-1',
    planEvent: planEvent('D-1'),
    coverage_gate: false,
    confidence: 0.9
  });
  const run = triggerBufferReplay(first.state, 'run-dup');
  const before = JSON.stringify(run.state);
  const duplicate = recordPlanCheck(run.state, {
    caseId: 'D-1',
    planEvent: planEvent('D-1-second'),
    coverage_gate: false,
    confidence: 0.95
  });
  assert.equal(duplicate.recorded, false);
  assert.equal(duplicate.reason, 'caseId already buffered');
  assert.equal(JSON.stringify(duplicate.state), before);
});

test('empty buffer replay does not change state', () => {
  const enabled = setControl(createInitialState(), true);
  const before = JSON.stringify(enabled);
  const replay = triggerBufferReplay(enabled, 'run-empty');
  assert.equal(replay.allowed, true);
  assert.equal(replay.replayedCaseIds.length, 0);
  assert.equal(replay.results.length, 0);
  assert.equal(JSON.stringify(replay.state), before);
});

test('invalid plan checks are rejected', () => {
  assert.throws(() => validatePlanCheck({ caseId: '', planEvent: planEvent('x'), coverage_gate: false, confidence: 0.9 }));
  assert.throws(() => validatePlanCheck({ caseId: 'x', planEvent: [], coverage_gate: false, confidence: 0.9 }));
  assert.throws(() => validatePlanCheck({ caseId: 'x', planEvent: null, coverage_gate: false, confidence: 0.9 }));
  assert.throws(() => validatePlanCheck({ caseId: 'x', planEvent: planEvent('x'), coverage_gate: 'false', confidence: 0.9 }));
  assert.throws(() => validatePlanCheck({ caseId: 'x', planEvent: planEvent('x'), coverage_gate: false, confidence: NaN }));
  assert.throws(() => validatePlanCheck({ caseId: 'x', planEvent: planEvent('x'), coverage_gate: false, confidence: 1.01 }));
  assert.throws(() => validatePlanCheck({ caseId: 'x', planEvent: planEvent('x'), coverage_gate: false, confidence: -0.01 }));
  assert.throws(() => setControl(createInitialState(), 'true'));
});

export async function runtimeCheck(ctx, assert) {
  const callTool = async (name, input) => {
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, 'tool call result missing for ' + name);
    const item = hit.result;
    assert.ok(item, 'tool result missing for ' + name);
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const suffix = globalThis.crypto.randomUUID();
  const passingId = 'runtime-hard-' + suffix;
  const coveredId = 'runtime-covered-' + suffix;
  const lowId = 'runtime-low-' + suffix;
  const disabledId = 'runtime-disabled-' + suffix;
  const planMarker = 'plan-marker-' + suffix;
  const planEvent = { category: 'synthetic-followup', marker: planMarker };

  let touchedControl = false;
  try {
    const controlOn = await callTool('discrepancy_buffer_control', { enabled: true });
    touchedControl = true;
    assert.equal(controlOn.ok, true);
    assert.equal(controlOn.enabled, true);

    const beforeText = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(beforeText.includes(passingId), false, 'unique case must not exist before recording');

    const covered = await callTool('discrepancy_buffer_record', {
      caseId: coveredId,
      planEvent,
      coverage_gate: true,
      confidence: 0.95
    });
    assert.equal(covered.allowed, true);
    assert.equal(covered.recorded, false);

    const low = await callTool('discrepancy_buffer_record', {
      caseId: lowId,
      planEvent,
      coverage_gate: false,
      confidence: 0.79
    });
    assert.equal(low.allowed, true);
    assert.equal(low.recorded, false);

    const recorded = await callTool('discrepancy_buffer_record', {
      caseId: passingId,
      planEvent,
      coverage_gate: false,
      confidence: 0.8
    });
    assert.equal(recorded.allowed, true);
    assert.equal(recorded.recorded, true);

    const bufferedText = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(bufferedText.includes(passingId), 'system prompt must expose the buffered case');
    assert.equal(bufferedText.includes(coveredId), false, 'covered case must not be buffered');
    assert.equal(bufferedText.includes(lowId), false, 'low-confidence case must not be buffered');
    assert.equal(bufferedText.includes(planMarker), false, 'planEvent must not be injected before replay trigger');

    const replay = await callTool('discrepancy_buffer_replay', {});
    assert.equal(replay.allowed, true);
    assert.ok(replay.replayedCaseIds.includes(passingId), 'buffered case must be re-injected by buffer_replay');
    assert.equal(replay.replayedCaseIds.includes(coveredId), false);
    assert.equal(replay.replayedCaseIds.includes(lowId), false);
    const ownResult = replay.results.find((r) => r.caseId === passingId);
    assert.ok(ownResult, 'replay result record missing for buffered case');
    assert.equal(ownResult.replayId, replay.replayId);
    assert.equal(ownResult.status, 're-injected');

    const replayedText = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(replayedText.includes('run=' + replay.replayId), 'prompt must expose targeted buffer_replay run');
    assert.ok(replayedText.includes(planMarker), 'planEvent must be injected into prompt after replay trigger');
    assert.equal(bufferedText.includes('run=' + replay.replayId), false, 'targeted replay run must not appear before trigger');

    const controlOff = await callTool('discrepancy_buffer_control', { enabled: false });
    assert.equal(controlOff.enabled, false);
    const offRecord = await callTool('discrepancy_buffer_record', {
      caseId: disabledId,
      planEvent,
      coverage_gate: false,
      confidence: 0.95
    });
    assert.equal(offRecord.allowed, false);
    assert.equal(offRecord.recorded, false);
    const offReplay = await callTool('discrepancy_buffer_replay', {});
    assert.equal(offReplay.allowed, false);
    assert.equal(offReplay.replayedCaseIds.length, 0);
    const afterOffText = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(afterOffText.includes(disabledId), false, 'disabled record must not enter buffer');
    assert.ok(afterOffText.includes(passingId), 'existing buffered case must remain after disabled attempts');
    assert.ok(afterOffText.includes('run=' + replay.replayId), 'existing replay result must remain after disabled attempts');
  } finally {
    if (touchedControl) {
      try {
        await callTool('discrepancy_buffer_control', { enabled: true });
      } catch (error) {
        void error;
      }
    }
  }
}
