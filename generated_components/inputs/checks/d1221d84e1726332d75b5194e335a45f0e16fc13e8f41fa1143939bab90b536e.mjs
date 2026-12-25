export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const runTag = globalThis.crypto.randomUUID();
  let probeCalls = 0;
  const toolName = 'medPreprocessingSelect';
  const disposeProbe = ctx.tools.register({
    name: toolName,
    description: 'Runtime verification probe for medPreprocessingSelect ' + runTag,
    parameters: {
      type: 'object',
      properties: {
        datasetSizeMB: { type: 'number' },
        thresholdMB: { type: 'number' },
        mode: { type: 'string' },
        userSelection: { type: 'string' },
        modelRequirements: { type: 'string' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [
        { type: 'text', text: JSON.stringify(value) }
      ]
    },
    execute: async (args) => {
      probeCalls += 1;
      return {
        applied: true,
        selectionMode: args.mode,
        datasetSizeMB: args.datasetSizeMB
      };
    }
  });

  async function invokeSerialized(serializedArguments) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: serializedArguments
        }
      ],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for call ' + callId);
    return hit.result;
  }

  async function invoke(input) {
    return invokeSerialized(JSON.stringify(input));
  }

  function assertAllowed(result, expectedMode, expectedCalls) {
    assert.equal(result.isError, false, result.error?.message);
    assert.ok(result.value, 'allowed call must return the probe value');
    assert.equal(result.value.applied, true, 'allowed call must execute the probe tool');
    assert.equal(result.value.selectionMode, expectedMode, 'probe must run with the evaluated selection mode');
    assert.equal(probeCalls, expectedCalls, 'only allowed calls may execute the probe tool');
  }

  function assertBlocked(result, expectedReason, expectedCalls) {
    const serialized = JSON.stringify(result);
    assert.ok(
      serialized.includes(expectedReason),
      'expected guard denial ' + expectedReason + ', got ' + serialized
    );
    assert.ok(
      result.isError === true || result.value?.applied !== true,
      'denied call must not execute the probe tool'
    );
    assert.equal(
      probeCalls,
      expectedCalls,
      'denied call must not reach the probe tool execute'
    );
  }

  try {
    // 60 > 50: system-auto with model requirements must pass and execute.
    const autoOver = await invoke({
      datasetSizeMB: 60,
      thresholdMB: 50,
      mode: 'system-auto',
      modelRequirements: 'model-requirements-' + runTag
    });
    assertAllowed(autoOver, 'system-auto', 1);

    // 40.0001 > 40: strict exceed blocks user-guided selection A.
    const blockedA = await invoke({
      datasetSizeMB: 40.0001,
      thresholdMB: 40,
      mode: 'user-guided',
      userSelection: 'impute-median-' + runTag
    });
    assertBlocked(blockedA, 'user-guided-disabled-dataset-exceeds-threshold', 1);

    // A different user selection under the same oversized condition is also blocked.
    const blockedB = await invoke({
      datasetSizeMB: 40.0001,
      thresholdMB: 40,
      mode: 'user-guided',
      userSelection: 'drop-column-' + runTag
    });
    assertBlocked(blockedB, 'user-guided-disabled-dataset-exceeds-threshold', 1);

    // 60 < 80: below threshold keeps user-guided selection available.
    const under = await invoke({
      datasetSizeMB: 60,
      thresholdMB: 80,
      mode: 'user-guided',
      userSelection: 'normalize-' + runTag
    });
    assertAllowed(under, 'user-guided', 2);

    // 40 === 40: equality does not exceed the threshold, so user-guided stays available.
    const equal = await invoke({
      datasetSizeMB: 40,
      thresholdMB: 40,
      mode: 'user-guided',
      userSelection: 'impute-mode-' + runTag
    });
    assertAllowed(equal, 'user-guided', 3);

    // Fail-closed cases: no implicit 50 MB default and no execution without required state.
    const missingThreshold = await invoke({
      datasetSizeMB: 10,
      mode: 'user-guided',
      userSelection: 'impute-median-' + runTag
    });
    assertBlocked(missingThreshold, 'missing-config:thresholdMB', 3);

    const zeroThreshold = await invoke({
      datasetSizeMB: 10,
      thresholdMB: 0,
      mode: 'user-guided',
      userSelection: 'impute-median-' + runTag
    });
    assertBlocked(zeroThreshold, 'invalid-argument:thresholdMB', 3);

    const negativeSize = await invoke({
      datasetSizeMB: -1,
      thresholdMB: 50,
      mode: 'user-guided',
      userSelection: 'impute-median-' + runTag
    });
    assertBlocked(negativeSize, 'invalid-argument:datasetSizeMB', 3);

    const missingSize = await invoke({
      thresholdMB: 50,
      mode: 'system-auto',
      modelRequirements: 'model-requirements-' + runTag
    });
    assertBlocked(missingSize, 'invalid-argument:datasetSizeMB', 3);

    const invalidMode = await invoke({
      datasetSizeMB: 10,
      thresholdMB: 50,
      mode: 'other-' + runTag
    });
    assertBlocked(invalidMode, 'invalid-argument:mode', 3);

    const autoMissingModel = await invoke({
      datasetSizeMB: 60,
      thresholdMB: 50,
      mode: 'system-auto'
    });
    assertBlocked(autoMissingModel, 'invalid-argument:modelRequirements', 3);

    const underMissingSelection = await invoke({
      datasetSizeMB: 60,
      thresholdMB: 80,
      mode: 'user-guided'
    });
    assertBlocked(underMissingSelection, 'invalid-argument:userSelection', 3);

    const malformed = await invokeSerialized('{ invalid json ' + runTag);
    assertBlocked(malformed, 'invalid-argument:runState', 3);

    assert.equal(probeCalls, 3, 'only the three allowed calls may execute the probe');
  } finally {
    if (typeof disposeProbe === 'function') {
      await disposeProbe();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const runTag = globalThis.crypto.randomUUID();
  let probeCalls = 0;
  const toolName = 'medPreprocessingSelect';

  function decodeToolPayload(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try {
        return JSON.parse(raw[0].text);
      } catch {
        return raw;
      }
    }
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    if (raw && typeof raw.content === 'string') {
      try {
        return JSON.parse(raw.content);
      } catch {
        return raw;
      }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try {
        return JSON.parse(raw.content[0].text);
      } catch {
        return raw;
      }
    }
    return raw;
  }

  const disposeProbe = ctx.tools.register({
    name: toolName,
    description: 'Integration probe for medPreprocessingSelect guard ' + runTag,
    parameters: {
      type: 'object',
      properties: {
        datasetSizeMB: { type: 'number' },
        thresholdMB: { type: 'number' },
        mode: { type: 'string' },
        userSelection: { type: 'string' },
        modelRequirements: { type: 'string' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [
        { type: 'text', text: JSON.stringify(value) }
      ]
    },
    execute: async (args) => {
      probeCalls += 1;
      return {
        applied: true,
        selectionMode: args.mode,
        datasetSizeMB: args.datasetSizeMB
      };
    }
  });

  try {
    const overAutoArgs = {
      datasetSizeMB: 60,
      thresholdMB: 50,
      mode: 'system-auto',
      modelRequirements: 'model-requirements-' + runTag
    };
    const overUserAArgs = {
      datasetSizeMB: 40.0001,
      thresholdMB: 40,
      mode: 'user-guided',
      userSelection: 'impute-median-' + runTag
    };
    const overUserBArgs = {
      datasetSizeMB: 40.0001,
      thresholdMB: 40,
      mode: 'user-guided',
      userSelection: 'drop-column-' + runTag
    };
    const underUserArgs = {
      datasetSizeMB: 60,
      thresholdMB: 80,
      mode: 'user-guided',
      userSelection: 'normalize-' + runTag
    };
    const expectedArguments = [overAutoArgs, overUserAArgs, overUserBArgs, underUserArgs];

    const result = await runTask({
      prompt: 'Exercise the preprocessing selection guard during a real assistant turn.',
      responses: [
        { tool: toolName, arguments: overAutoArgs },
        { tool: toolName, arguments: overUserAArgs },
        { tool: toolName, arguments: overUserBArgs },
        { tool: toolName, arguments: underUserArgs },
        'Completed preprocessing selection guard verification.'
      ]
    });

    assert.ok(result.requests.length >= 2, 'real turn must include multiple requests');

    const toolCalls = result.events.filter(
      (e) => e.type === 'tool/call' && e.data?.name === toolName
    );
    assert.equal(toolCalls.length, 4, 'real turn must issue four controlled tool calls');

    for (let i = 0; i < toolCalls.length; i += 1) {
      assert.ok(toolCalls[i]?.data?.callId, 'missing controlled tool callId');
      assert.deepStrictEqual(
        JSON.parse(toolCalls[i].data.arguments),
        expectedArguments[i],
        'controlled tool call arguments must preserve the exercised state'
      );
    }

    function resultMessageFor(call) {
      assert.ok(call?.data?.callId, 'missing controlled tool callId');
      const resultEvent = result.events.find(
        (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId
      );
      assert.ok(resultEvent?.data?.message, 'missing tool result for call ' + call.data.callId);
      return resultEvent.data.message;
    }

    const autoMessage = resultMessageFor(toolCalls[0]);
    assert.notEqual(autoMessage.isError, true, autoMessage.error?.message);
    const autoPayload = decodeToolPayload(autoMessage.content);
    assert.equal(autoPayload.applied, true, 'system-auto over threshold must execute the probe');
    assert.equal(autoPayload.selectionMode, 'system-auto');
    assert.equal(probeCalls, 2, 'terminal probe count must reflect the system-auto call and the later under-threshold call');

    const blockedA = resultMessageFor(toolCalls[1]);
    assert.ok(
      JSON.stringify(blockedA).includes('user-guided-disabled-dataset-exceeds-threshold'),
      'real turn must observe the guard denial reason for the first oversized selection'
    );
    assert.ok(
      blockedA.isError === true || decodeToolPayload(blockedA.content)?.applied !== true,
      'blocked first user-guided call must not execute in the real turn'
    );
    assert.equal(probeCalls, 2, 'blocked first user-guided call must not add to the terminal probe count');

    const blockedB = resultMessageFor(toolCalls[2]);
    assert.ok(
      JSON.stringify(blockedB).includes('user-guided-disabled-dataset-exceeds-threshold'),
      'real turn must observe the guard denial reason for a different oversized selection'
    );
    assert.ok(
      blockedB.isError === true || decodeToolPayload(blockedB.content)?.applied !== true,
      'blocked second user-guided call must not execute in the real turn'
    );
    assert.equal(probeCalls, 2, 'blocked second user-guided call must not add to the terminal probe count');

    const underMessage = resultMessageFor(toolCalls[3]);
    assert.notEqual(underMessage.isError, true, underMessage.error?.message);
    const underPayload = decodeToolPayload(underMessage.content);
    assert.equal(underPayload.applied, true, 'under-threshold user-guided call must execute in the real turn');
    assert.equal(underPayload.selectionMode, 'user-guided');
    assert.equal(probeCalls, 2, 'only the system-auto and under-threshold allowed calls may execute the probe');
  } finally {
    if (typeof disposeProbe === 'function') {
      await disposeProbe();
    }
  }

  assert.equal(
    typeof runBaselineTask,
    'function',
    'runBaselineTask must be provided for the disabled-rule control'
  );

  const baselineState = {
    datasetSizeMB: 40.0001,
    thresholdMB: 40,
    mode: 'user-guided',
    userSelection: 'impute-median-baseline-' + runTag
  };
  const baselineObservation = JSON.stringify(baselineState);
  const baselineResult = await runBaselineTask({
    prompt: 'Exercise the original preprocessing selection path while the guard plugin is not loaded.',
    responses: [
      { tool: '__med_probe__', arguments: { value: baselineObservation } },
      'Completed baseline preprocessing selection path verification.'
    ]
  });

  assert.ok(baselineResult.requests.length >= 2, 'baseline real turn must include multiple requests');
  assert.equal(typeof baselineResult.probeTool, 'string', 'baseline probe tool name must be exposed');
  assert.ok(baselineResult.probeTool.length > 0, 'baseline probe tool name must be non-empty');

  const baselineToolCalls = baselineResult.events.filter((e) => e.type === 'tool/call');
  assert.equal(baselineToolCalls.length, 1, 'baseline turn must issue exactly one host probe call');
  const baselineCall = baselineToolCalls[0];
  assert.equal(
    baselineCall?.data?.name,
    baselineResult.probeTool,
    'baseline call must target the host-provided original-path probe'
  );
  assert.ok(baselineCall?.data?.callId, 'baseline probe call must include a callId');

  const baselineCallArgs = JSON.parse(baselineCall.data.arguments);
  assert.equal(
    baselineCallArgs.value,
    baselineObservation,
    'baseline host probe must receive the exact oversized user-guided selection payload'
  );

  const baselineMessage = baselineResult.events.find(
    (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === baselineCall.data.callId
  )?.data?.message;
  assert.ok(baselineMessage, 'baseline original-path probe must return a host result');
  assert.notEqual(baselineMessage.isError, true, baselineMessage.error?.message);

  const baselinePayload = decodeToolPayload(baselineMessage.content);
  assert.ok(baselinePayload && typeof baselinePayload === 'object', 'baseline host result must be an object');
  assert.equal(
    baselinePayload.observation,
    baselineObservation,
    'disabled-rule baseline path must carry the oversized user-guided selection through execution'
  );
  assert.ok(
    !JSON.stringify(baselineMessage).includes('user-guided-disabled-dataset-exceeds-threshold'),
    'disabled-rule baseline must not show the plugin denial reason'
  );
}
