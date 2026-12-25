// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveHistoryCorrelation,
  filterRecordReviewCase,
  formatDiagnosisInput,
  normalizeRecordReviewCase
} from './index.mjs';

function syntheticCase() {
  return {
    caseId: 'synth-case-01',
    radiologyReport: {
      text: 'SYNTH_REPORT_CHEST_001',
      features: [
        { id: 'f-lung', text: 'SYNTH_FEATURE_LUNG_ABNORMALITY' },
        { id: 'f-heart', text: 'SYNTH_FEATURE_HEART_SIZE' }
      ]
    },
    medicalHistory: [
      { id: 'h-low', text: 'SYNTH_HISTORY_LOW_NOISE' },
      { id: 'h-equal', text: 'SYNTH_HISTORY_EQUAL_AT_THRESHOLD' },
      { id: 'h-high', text: 'SYNTH_HISTORY_HIGH_RELEVANT' }
    ],
    corrMatrix: [
      [0.04, 0.09],
      [0.1, 0.02],
      [0.02, 0.65]
    ],
    threshold: 0.1
  };
}

test('positive', () => {
  const input = syntheticCase();
  const result = filterRecordReviewCase(input, { filterEnabled: true });
  assert.deepEqual(result.historyCorrelations, [
    { id: 'h-low', coefficient: 0.09 },
    { id: 'h-equal', coefficient: 0.1 },
    { id: 'h-high', coefficient: 0.65 }
  ]);
  assert.deepEqual(result.removedHistoryIds, ['h-low']);
  assert.deepEqual(result.filteredCaseState.medicalHistory, [
    { id: 'h-equal', text: 'SYNTH_HISTORY_EQUAL_AT_THRESHOLD' },
    { id: 'h-high', text: 'SYNTH_HISTORY_HIGH_RELEVANT' }
  ]);
  assert.deepEqual(result.filteredCaseState.radiologyReport, input.radiologyReport);
  assert.equal(result.filteredCaseState.caseId, 'synth-case-01');
  assert.equal(result.threshold, 0.1);
  const text = formatDiagnosisInput(result.filteredCaseState);
  assert.ok(text.includes('SYNTH_REPORT_CHEST_001'));
  assert.ok(text.includes('SYNTH_FEATURE_LUNG_ABNORMALITY'));
  assert.ok(text.includes('SYNTH_HISTORY_EQUAL_AT_THRESHOLD'));
  assert.ok(text.includes('SYNTH_HISTORY_HIGH_RELEVANT'));
  assert.ok(!text.includes('SYNTH_HISTORY_LOW_NOISE'));
});

test('negative', () => {
  const disabled = filterRecordReviewCase(syntheticCase(), { filterEnabled: false });
  assert.deepEqual(disabled.removedHistoryIds, []);
  assert.deepEqual(disabled.filteredCaseState.medicalHistory.map((item) => item.id), ['h-low', 'h-equal', 'h-high']);
  const disabledText = formatDiagnosisInput(disabled.filteredCaseState);
  assert.ok(disabledText.includes('SYNTH_HISTORY_LOW_NOISE'));
  assert.ok(disabledText.includes('SYNTH_HISTORY_EQUAL_AT_THRESHOLD'));
  assert.ok(disabledText.includes('SYNTH_HISTORY_HIGH_RELEVANT'));
  const noLowInput = syntheticCase();
  noLowInput.medicalHistory = [
    { id: 'h-equal', text: 'SYNTH_HISTORY_EQUAL_AT_THRESHOLD' },
    { id: 'h-high', text: 'SYNTH_HISTORY_HIGH_RELEVANT' }
  ];
  noLowInput.corrMatrix = [
    [0.1, 0.02],
    [0.02, 0.65]
  ];
  const noLow = filterRecordReviewCase(noLowInput, { filterEnabled: true });
  assert.deepEqual(noLow.removedHistoryIds, []);
  assert.deepEqual(noLow.filteredCaseState.medicalHistory.map((item) => item.id), ['h-equal', 'h-high']);
  const noLowText = formatDiagnosisInput(noLow.filteredCaseState);
  assert.ok(noLowText.includes('SYNTH_HISTORY_EQUAL_AT_THRESHOLD'));
  assert.ok(noLowText.includes('SYNTH_HISTORY_HIGH_RELEVANT'));
});

test('threshold default and strict comparison', () => {
  assert.equal(deriveHistoryCorrelation([0.03, 0.0999, 0.08]), 0.0999);
  const input = syntheticCase();
  delete input.threshold;
  input.corrMatrix = [
    [0.0999, 0.01],
    [0.1, 0.01],
    [0.01, 0.099999]
  ];
  const result = filterRecordReviewCase(input, { filterEnabled: true });
  assert.equal(result.threshold, 0.1);
  assert.deepEqual(result.removedHistoryIds, ['h-low', 'h-high']);
  assert.deepEqual(result.filteredCaseState.medicalHistory.map((item) => item.id), ['h-equal']);
});

test('all history below threshold keeps report only', () => {
  const input = syntheticCase();
  input.medicalHistory = [
    { id: 'h-a', text: 'SYNTH_HISTORY_LOW_A' },
    { id: 'h-b', text: 'SYNTH_HISTORY_LOW_B' }
  ];
  input.corrMatrix = [
    [0.01, 0.02],
    [0.03, 0.04]
  ];
  const result = filterRecordReviewCase(input, { filterEnabled: true });
  assert.deepEqual(result.removedHistoryIds, ['h-a', 'h-b']);
  assert.deepEqual(result.filteredCaseState.medicalHistory, []);
  assert.deepEqual(result.filteredCaseState.radiologyReport, input.radiologyReport);
  const text = formatDiagnosisInput(result.filteredCaseState);
  assert.ok(text.includes('SYNTH_REPORT_CHEST_001'));
  assert.ok(!text.includes('SYNTH_HISTORY_LOW_A'));
  assert.ok(!text.includes('SYNTH_HISTORY_LOW_B'));
});

test('invalid input is rejected', () => {
  const badRowCount = syntheticCase();
  badRowCount.corrMatrix = [
    [0.04, 0.09],
    [0.1, 0.02]
  ];
  assert.throws(() => normalizeRecordReviewCase(badRowCount), Error);
  const badCell = syntheticCase();
  badCell.corrMatrix = [
    [0.04, 0.09],
    [0.1, 'x'],
    [0.02, 0.65]
  ];
  assert.throws(() => filterRecordReviewCase(badCell, { filterEnabled: true }), Error);
  assert.throws(() => filterRecordReviewCase(syntheticCase(), { filterEnabled: 'yes' }), Error);
});

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const caseState = {
    caseId: `RC_CASE_${runId}`,
    radiologyReport: {
      text: `RC_REPORT_${runId}`,
      features: [
        { id: `RC_F_LUNG_${runId}`, text: `RC_FEATURE_LUNG_${runId}` },
        { id: `RC_F_HEART_${runId}`, text: `RC_FEATURE_HEART_${runId}` }
      ]
    },
    medicalHistory: [
      { id: `RC_H_LOW_${runId}`, text: `RC_HISTORY_LOW_${runId}` },
      { id: `RC_H_EQUAL_${runId}`, text: `RC_HISTORY_EQUAL_${runId}` },
      { id: `RC_H_HIGH_${runId}`, text: `RC_HISTORY_HIGH_${runId}` }
    ],
    corrMatrix: [
      [0.04, 0.09],
      [0.1, 0.02],
      [0.02, 0.65]
    ],
    threshold: 0.1
  };

  async function invoke(args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: 'recordReviewRelevanceFilter',
          arguments: JSON.stringify(args)
        }
      ],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((result) => result.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  try {
    const enabledAck = await invoke({ action: 'set', caseState, filterEnabled: true });
    assert.equal(enabledAck.accepted, true);
    assert.equal(enabledAck.filterEnabled, true);
    const enabledPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(enabledPrompt.includes(`RC_REPORT_${runId}`));
    assert.ok(enabledPrompt.includes(`RC_FEATURE_LUNG_${runId}`));
    assert.ok(enabledPrompt.includes(`RC_HISTORY_EQUAL_${runId}`));
    assert.ok(enabledPrompt.includes(`RC_HISTORY_HIGH_${runId}`));
    assert.ok(!enabledPrompt.includes(`RC_HISTORY_LOW_${runId}`));

    const disabledAck = await invoke({ action: 'set', caseState, filterEnabled: false });
    assert.equal(disabledAck.accepted, true);
    assert.equal(disabledAck.filterEnabled, false);
    const disabledPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(disabledPrompt.includes(`RC_REPORT_${runId}`));
    assert.ok(disabledPrompt.includes(`RC_HISTORY_LOW_${runId}`));
    assert.ok(disabledPrompt.includes(`RC_HISTORY_EQUAL_${runId}`));
    assert.ok(disabledPrompt.includes(`RC_HISTORY_HIGH_${runId}`));
    assert.ok(enabledPrompt !== disabledPrompt);
  } finally {
    await invoke({ action: 'clear' });
  }
}