// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROLES,
  recordEvidence,
  assembleEvidenceContext,
  resolvePolicy
} from './index.mjs';

function emptyState() {
  return { history: [], taskOutputs: [] };
}

function evidence(overrides = {}) {
  return {
    role: ROLES.derivedEvidence,
    content: 'accepted derived evidence content',
    source: 'source-record-1',
    observedAt: '2026-01-01T00:00:00Z',
    recordedAt: '2026-01-01T00:01:00Z',
    derivation: 'derivation-record-1',
    availability: 'available',
    accepted: true,
    ...overrides
  };
}

test('positive', () => {
  const input = evidence({
    content: 'positive-evidence-content',
    source: 'positive-source',
    derivation: 'positive-derivation',
    availability: 'available-positive'
  });
  const result = recordEvidence(emptyState(), input);
  assert.equal(result.outcome.status, 'stored_in_history');
  assert.equal(result.outcome.insertedAsEvent, true);
  assert.equal(result.outcome.role, 'derived_evidence');
  assert.equal(result.state.history.length, 1);
  assert.equal(result.state.taskOutputs.length, 0);

  const text = assembleEvidenceContext(result.state, resolvePolicy({}), true);
  assert.ok(text.includes('positive-evidence-content'));
  assert.ok(text.includes('role=derived_evidence'));
  assert.ok(text.includes('positive-source'));
  assert.ok(text.includes('observedAt=2026-01-01T00:00:00Z'));
  assert.ok(text.includes('recordedAt=2026-01-01T00:01:00Z'));
  assert.ok(text.includes('derivation=positive-derivation'));
  assert.ok(text.includes('availability=available-positive'));

  const prediction = recordEvidence(result.state, {
    role: ROLES.taskOutput,
    content: 'positive-prediction-content',
    source: 'task-runner',
    recordedAt: '2026-01-01T00:02:00Z',
    isPrediction: true
  });
  assert.equal(prediction.outcome.status, 'stored_task_output');
  assert.equal(prediction.outcome.insertedAsEvent, false);
  assert.equal(prediction.outcome.isPrediction, true);
  assert.equal(prediction.state.history.length, 1);
  assert.equal(prediction.state.taskOutputs.length, 1);
  assert.equal(prediction.state.taskOutputs[0].isPrediction, true);

  const textAfterPrediction = assembleEvidenceContext(
    prediction.state,
    resolvePolicy({}),
    true
  );
  assert.ok(textAfterPrediction.includes('positive-evidence-content'));
  assert.ok(!textAfterPrediction.includes('positive-prediction-content'));
});

test('negative', () => {
  const input = evidence({
    content: 'negative-evidence-content',
    source: 'negative-source',
    derivation: 'negative-derivation',
    availability: 'available-negative'
  });
  const disabled = recordEvidence(emptyState(), input, { enabled: false });
  assert.equal(disabled.outcome.status, 'disabled');
  assert.equal(disabled.state.history.length, 0);
  assert.equal(disabled.state.taskOutputs.length, 0);
  assert.equal(
    assembleEvidenceContext(disabled.state, resolvePolicy({}), false),
    ''
  );

  const enabled = recordEvidence(emptyState(), input);
  assert.equal(enabled.state.history.length, 1);
  assert.ok(
    assembleEvidenceContext(enabled.state, resolvePolicy({}), true).includes(
      'negative-evidence-content'
    )
  );
  assert.equal(
    assembleEvidenceContext(enabled.state, resolvePolicy({}), false),
    ''
  );

  const unaccepted = recordEvidence(
    emptyState(),
    evidence({ accepted: false, content: 'negative-unaccepted-content' })
  );
  assert.equal(unaccepted.outcome.status, 'not_accepted');
  assert.equal(unaccepted.state.history.length, 0);
  assert.equal(
    assembleEvidenceContext(unaccepted.state, resolvePolicy({}), true),
    ''
  );

  const prediction = recordEvidence(emptyState(), {
    role: ROLES.taskOutput,
    content: 'negative-prediction-content',
    source: 'task-runner',
    recordedAt: '2026-01-01T00:02:00Z',
    isPrediction: true
  });
  assert.equal(prediction.outcome.status, 'stored_task_output');
  assert.equal(prediction.state.history.length, 0);
  assert.equal(prediction.state.taskOutputs.length, 1);
  assert.equal(
    assembleEvidenceContext(prediction.state, resolvePolicy({}), true),
    ''
  );
});

test('roles remain separate and policy controls reuse', () => {
  const defaults = resolvePolicy({});
  assert.equal(defaults.includeSourceObservations, true);
  assert.equal(defaults.includeAcceptedDerivedEvidence, true);
  assert.equal(defaults.includeModelInterpretations, false);

  let state = emptyState();
  const source = recordEvidence(state, {
    role: ROLES.sourceObservation,
    content: 'source-observation-content',
    source: 'device-1',
    observedAt: '2026-01-02T00:00:00Z',
    recordedAt: '2026-01-02T00:01:00Z'
  });
  assert.equal(source.outcome.status, 'stored_in_history');
  state = source.state;

  const model = recordEvidence(state, {
    role: ROLES.modelInterpretation,
    content: 'model-interpretation-content',
    source: 'model-1',
    observedAt: '2026-01-02T00:02:00Z',
    recordedAt: '2026-01-02T00:03:00Z'
  });
  assert.equal(model.outcome.status, 'stored_in_history');
  state = model.state;

  const defaultText = assembleEvidenceContext(state, resolvePolicy({}), true);
  assert.ok(defaultText.includes('source-observation-content'));
  assert.ok(defaultText.includes('role=source_observation'));
  assert.ok(!defaultText.includes('model-interpretation-content'));

  const withModel = assembleEvidenceContext(
    state,
    resolvePolicy({ includeModelInterpretations: true }),
    true
  );
  assert.ok(withModel.includes('model-interpretation-content'));
  assert.ok(withModel.includes('role=model_interpretation'));
  assert.ok(withModel.includes('source-observation-content'));

  const withoutSource = assembleEvidenceContext(
    state,
    resolvePolicy({ includeSourceObservations: false }),
    true
  );
  assert.equal(withoutSource, '');
});

test('accepted derived evidence is gated only by applicable policy', () => {
  const result = recordEvidence(
    emptyState(),
    evidence({ content: 'policy-gated-content' })
  );
  assert.equal(result.state.history.length, 1);
  assert.equal(
    assembleEvidenceContext(
      result.state,
      resolvePolicy({ includeAcceptedDerivedEvidence: false }),
      true
    ),
    ''
  );
  assert.ok(
    assembleEvidenceContext(result.state, resolvePolicy({}), true).includes(
      'policy-gated-content'
    )
  );
});

test('invalid inputs are rejected without state change', () => {
  const base = recordEvidence(
    emptyState(),
    evidence({ content: 'baseline-content' })
  ).state;

  const cases = [
    [
      evidence({ content: 'missing-der' , derivation: '' }),
      'missing_derivation'
    ],
    [
      evidence({ content: 'missing-avail', availability: '' }),
      'missing_availability'
    ],
    [
      evidence({
        role: ROLES.modelInterpretation,
        content: 'prediction-model-role',
        isPrediction: true
      }),
      'prediction_must_be_task_output'
    ],
    [
      evidence({ role: 'unknown_role', content: 'unknown-role' }),
      'invalid_role'
    ],
    [
      evidence({ content: '' }),
      'missing_content'
    ],
    [
      evidence({ content: 'missing-observed', observedAt: '' }),
      'missing_observedAt'
    ]
  ];

  for (const [input, reason] of cases) {
    const result = recordEvidence(base, input);
    assert.equal(result.outcome.status, 'rejected');
    assert.equal(result.outcome.reason, reason);
    assert.equal(result.state.history.length, base.history.length);
    assert.equal(result.state.taskOutputs.length, base.taskOutputs.length);
  }
});

function collectStrings(value, out, depth) {
  if (depth > 6 || value == null) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) {
      collectStrings(value[key], out, depth + 1);
    }
  }
}

function assembledText(assembled) {
  const out = [];
  collectStrings(
    { sections: assembled?.sections, contexts: assembled?.contexts },
    out,
    0
  );
  return out.join(String.fromCharCode(10));
}

export async function runtimeCheck(ctx, assert) {
  const uniqueId = `ctxmemory-${globalThis.crypto.randomUUID()}`;
  const evidenceContent = `ctxmemory-evidence-${uniqueId}`;
  const der = `ctxmemory-derivation-${uniqueId}`;
  const avail = `available-${uniqueId}`;

  const base = await ctx.systemPrompt.assemble({});
  const baseText = assembledText(base);
  assert.ok(
    !baseText.includes(evidenceContent),
    'baseline context must not already contain the new evidence'
  );

  const recordId = uniqueId;
  const recordBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: recordId,
        name: 'ctxmemory-record',
        arguments: JSON.stringify({
          role: 'derived_evidence',
          content: evidenceContent,
          source: `ctxmemory-source-${uniqueId}`,
          observedAt: '2026-01-01T00:00:00Z',
          recordedAt: '2026-01-01T00:01:00Z',
          derivation: der,
          availability: avail,
          accepted: true
        })
      }
    ],
    signal: new AbortController().signal
  });
  const recordHit = recordBatch.results.find((r) => r.callId === recordId);
  assert.ok(recordHit, 'ctxmemory-record result not found');
  const recordItem = recordHit.result;
  assert.equal(recordItem.isError, false, recordItem.error?.message);
  assert.equal(recordItem.value.status, 'stored_in_history');
  assert.equal(recordItem.value.insertedAsEvent, true);
  assert.equal(recordItem.value.role, 'derived_evidence');

  const afterRecord = await ctx.systemPrompt.assemble({});
  const afterRecordText = assembledText(afterRecord);
  assert.ok(
    afterRecordText.includes(evidenceContent),
    'accepted derived evidence must appear in assembled context'
  );
  assert.ok(afterRecordText.includes(der), 'derivation metadata missing');
  assert.ok(
    afterRecordText.includes(`availability=${avail}`),
    'availability metadata missing'
  );

  const predContent = `ctxmemory-prediction-${uniqueId}`;
  const predId = `${uniqueId}-pred`;
  const predBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: predId,
        name: 'ctxmemory-record',
        arguments: JSON.stringify({
          role: 'task_output',
          content: predContent,
          source: `ctxmemory-task-${uniqueId}`,
          recordedAt: '2026-01-01T00:02:00Z',
          isPrediction: true
        })
      }
    ],
    signal: new AbortController().signal
  });
  const predHit = predBatch.results.find((r) => r.callId === predId);
  assert.ok(predHit, 'prediction record result not found');
  const predItem = predHit.result;
  assert.equal(predItem.isError, false, predItem.error?.message);
  assert.equal(predItem.value.status, 'stored_task_output');
  assert.equal(predItem.value.insertedAsEvent, false);
  assert.equal(predItem.value.isPrediction, true);

  const afterPred = await ctx.systemPrompt.assemble({});
  const afterPredText = assembledText(afterPred);
  assert.ok(
    !afterPredText.includes(predContent),
    'prediction must not enter assembled context'
  );
  assert.ok(
    afterPredText.includes(evidenceContent),
    'previously accepted evidence must remain in assembled context'
  );
}