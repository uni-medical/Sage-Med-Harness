// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTROLLED_TOOL, evaluatePreprocessingSelection } from './index.mjs';

const USER_GUIDED = 'user-guided';
const SYSTEM_AUTO = 'system-auto';

test('positive', () => {
  const blockedA = evaluatePreprocessingSelection({
    datasetSizeMB: 50.0001,
    thresholdMB: 50,
    mode: USER_GUIDED,
    userSelection: 'impute-median'
  });
  assert.equal(blockedA.allowed, false, 'oversized user-guided selection must be disabled');
  assert.equal(blockedA.reason, 'user-guided-disabled-dataset-exceeds-threshold');
  assert.equal(blockedA.requiredMode, SYSTEM_AUTO);

  const auto = evaluatePreprocessingSelection({
    datasetSizeMB: 50.0001,
    thresholdMB: 50,
    mode: SYSTEM_AUTO,
    modelRequirements: 'model-requirements-v1'
  });
  assert.equal(auto.allowed, true, 'system-auto path must be allowed over threshold');
  assert.equal(auto.mode, SYSTEM_AUTO);

  const blockedB = evaluatePreprocessingSelection({
    datasetSizeMB: 50.0001,
    thresholdMB: 50,
    mode: USER_GUIDED,
    userSelection: 'drop-column-x'
  });
  assert.equal(blockedB.allowed, false, 'a different user selection is also disabled');
  assert.equal(blockedB.requiredMode, SYSTEM_AUTO);
});

test('negative', () => {
  const under = evaluatePreprocessingSelection({
    datasetSizeMB: 49.9999,
    thresholdMB: 50,
    mode: USER_GUIDED,
    userSelection: 'impute-median'
  });
  assert.equal(under.allowed, true, 'under-threshold user selection must stay available');
  assert.equal(under.mode, USER_GUIDED);
  assert.equal(under.requiredMode, undefined, 'no automatic takeover under threshold');

  const equal = evaluatePreprocessingSelection({
    datasetSizeMB: 50,
    thresholdMB: 50,
    mode: USER_GUIDED,
    userSelection: 'normalize'
  });
  assert.equal(equal.allowed, true, 'equality does not exceed the threshold');
  assert.equal(equal.mode, USER_GUIDED);
});

test('missing threshold fails closed with config name', () => {
  const result = evaluatePreprocessingSelection({
    datasetSizeMB: 10,
    mode: USER_GUIDED,
    userSelection: 'impute-median'
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'missing-config:thresholdMB');
});

test('invalid threshold, size and mode are rejected', () => {
  assert.equal(
    evaluatePreprocessingSelection({
      datasetSizeMB: 10,
      thresholdMB: 0,
      mode: USER_GUIDED,
      userSelection: 'x'
    }).reason,
    'invalid-argument:thresholdMB'
  );
  assert.equal(
    evaluatePreprocessingSelection({
      datasetSizeMB: -1,
      thresholdMB: 50,
      mode: USER_GUIDED,
      userSelection: 'x'
    }).reason,
    'invalid-argument:datasetSizeMB'
  );
  assert.equal(
    evaluatePreprocessingSelection({
      datasetSizeMB: 10,
      thresholdMB: 50,
      mode: 'other'
    }).reason,
    'invalid-argument:mode'
  );
});

test('system-auto requires model requirements', () => {
  const result = evaluatePreprocessingSelection({
    datasetSizeMB: 60,
    thresholdMB: 50,
    mode: SYSTEM_AUTO
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'invalid-argument:modelRequirements');
});

export async function runtimeCheck(ctx, assert) {
  const invoke = async (input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: CONTROLLED_TOOL,
          arguments: JSON.stringify(input)
        }
      ],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for call');
    return hit.result;
  };

  let disposeProbe;
  try {
    disposeProbe = ctx.tools.register({
      name: CONTROLLED_TOOL,
      description: 'Runtime verification probe for medPreprocessingSelect.',
      parameters: {
        type: 'object',
        properties: {
          datasetSizeMB: { type: 'number', minimum: 0 },
          thresholdMB: { type: 'number', exclusiveMinimum: 0 },
          mode: { type: 'string', enum: [USER_GUIDED, SYSTEM_AUTO] },
          userSelection: { type: 'string' },
          modelRequirements: { type: 'string' }
        },
        required: ['datasetSizeMB', 'thresholdMB', 'mode']
      },
      output: {
        schema: {},
        render: (_args, value) => [
          { type: 'text', text: JSON.stringify(value) }
        ]
      },
      execute: async (args, _exec) => ({
        applied: true,
        selectionMode: args.mode,
        datasetSizeMB: args.datasetSizeMB
      })
    });

    const blockedA = await invoke({
      datasetSizeMB: 80,
      thresholdMB: 50,
      mode: USER_GUIDED,
      userSelection: 'impute-median'
    });
    assert.ok(
      blockedA.isError === true || blockedA.value?.applied !== true,
      'oversized user-guided call must not execute'
    );
    assert.ok(
      JSON.stringify(blockedA).includes('user-guided-disabled-dataset-exceeds-threshold'),
      'guard denial reason must explain the mode switch'
    );

    const blockedB = await invoke({
      datasetSizeMB: 80,
      thresholdMB: 50,
      mode: USER_GUIDED,
      userSelection: 'normalize'
    });
    assert.ok(
      blockedB.isError === true || blockedB.value?.applied !== true,
      'another oversized user selection must also be blocked'
    );

    const auto = await invoke({
      datasetSizeMB: 80,
      thresholdMB: 50,
      mode: SYSTEM_AUTO,
      modelRequirements: 'model-requirements-v1'
    });
    assert.equal(auto.isError, false, auto.error?.message);
    assert.equal(auto.value?.applied, true, 'system-auto path must execute');
    assert.equal(auto.value?.selectionMode, SYSTEM_AUTO);

    const autoMissingModel = await invoke({
      datasetSizeMB: 80,
      thresholdMB: 50,
      mode: SYSTEM_AUTO
    });
    assert.ok(
      autoMissingModel.isError === true || autoMissingModel.value?.applied !== true,
      'system-auto without model requirements must be blocked'
    );
    assert.ok(
      JSON.stringify(autoMissingModel).includes('invalid-argument:modelRequirements'),
      'missing model requirements must be reported'
    );

    const under = await invoke({
      datasetSizeMB: 49.9999,
      thresholdMB: 50,
      mode: USER_GUIDED,
      userSelection: 'impute-median'
    });
    assert.equal(under.isError, false, under.error?.message);
    assert.equal(under.value?.applied, true, 'under-threshold user selection must execute');
    assert.equal(under.value?.selectionMode, USER_GUIDED);

    const equal = await invoke({
      datasetSizeMB: 50,
      thresholdMB: 50,
      mode: USER_GUIDED,
      userSelection: 'normalize'
    });
    assert.equal(equal.isError, false, equal.error?.message);
    assert.equal(equal.value?.applied, true, 'equal threshold must not disable user selection');
    assert.equal(equal.value?.selectionMode, USER_GUIDED);
  } finally {
    if (typeof disposeProbe === 'function') disposeProbe();
  }
}
