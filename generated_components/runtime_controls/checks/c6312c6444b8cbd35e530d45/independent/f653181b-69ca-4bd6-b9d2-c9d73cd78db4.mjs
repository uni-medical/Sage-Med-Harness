const SECTION_MARKER = 'recordReviewRelevanceFilter:diagnosisInput';

function promptIncludes(text, needle) {
  return text.includes(needle);
}

function clearedPromptSafe(promptText, reportText) {
  return !promptIncludes(promptText, reportText);
}

function decodeToolContent(raw) {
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

function collectSectionObservations(request, marker) {
  const observations = [];
  if (!request || typeof request !== 'object') {
    return observations;
  }
  const messages = request.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      if (text.includes(marker)) {
        observations.push(text);
      }
    }
  }
  for (const key of ['system', 'systemPrompt', 'prompt', 'instructions']) {
    const value = request[key];
    if (typeof value === 'string' && value.includes(marker)) {
      observations.push(value);
    }
  }
  if (!Array.isArray(messages)) {
    const text = JSON.stringify(request);
    if (text.includes(marker)) {
      observations.push(text);
    }
  }
  return observations;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const runId = globalThis.crypto.randomUUID();
  const reportText = `CRF_REPORT_${runId}`;
  const featureLungId = `CRF_F_LUNG_${runId}`;
  const featureLungText = `CRF_FEATURE_LUNG_${runId}`;
  const featureHeartId = `CRF_F_HEART_${runId}`;
  const featureHeartText = `CRF_FEATURE_HEART_${runId}`;
  const lowId = `CRF_H_LOW_${runId}`;
  const lowText = `CRF_HISTORY_LOW_${runId}`;
  const equalId = `CRF_H_EQUAL_${runId}`;
  const equalText = `CRF_HISTORY_EQUAL_${runId}`;
  const highId = `CRF_H_HIGH_${runId}`;
  const highText = `CRF_HISTORY_HIGH_${runId}`;

  // Independent derivation under the paper rule (threshold 0.1, strict < removes):
  // row [0.04, 0.09] -> max 0.09 < 0.1 -> remove
  // row [0.1, 0.02]  -> max 0.1 == 0.1 -> keep
  // row [0.02, 0.65] -> max 0.65 >= 0.1 -> keep
  const caseState = {
    caseId: `CRF_CASE_${runId}`,
    radiologyReport: {
      text: reportText,
      features: [
        { id: featureLungId, text: featureLungText },
        { id: featureHeartId, text: featureHeartText }
      ]
    },
    medicalHistory: [
      { id: lowId, text: lowText },
      { id: equalId, text: equalText },
      { id: highId, text: highText }
    ],
    corrMatrix: [
      [0.04, 0.09],
      [0.1, 0.02],
      [0.02, 0.65]
    ]
    // threshold intentionally omitted -> original empirical default 0.1
  };

  const invoke = async (args) => {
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
    assert.ok(hit, 'missing tool result envelope');
    return hit.result;
  };

  try {
    // Positive path for this new input: only the row with max 0.09 is below the 0.1 threshold and is removed.
    const enabledItem = await invoke({ action: 'set', caseState, filterEnabled: true });
    assert.equal(enabledItem.isError, false, enabledItem.error?.message);
    const enabledAck = enabledItem.value;
    assert.equal(enabledAck.accepted, true);
    assert.equal(enabledAck.filterEnabled, true);
    assert.equal(enabledAck.threshold, 0.1);
    assert.equal(enabledAck.historyCount, 3);
    assert.equal(enabledAck.reportFeatureCount, 2);

    const enabledPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(enabledPrompt.includes(reportText));
    assert.ok(enabledPrompt.includes(featureLungText));
    assert.ok(enabledPrompt.includes(featureHeartText));
    assert.ok(enabledPrompt.includes(equalText));
    assert.ok(enabledPrompt.includes(highText));
    assert.ok(!enabledPrompt.includes(lowText), 'low-correlation history must be removed from diagnosis input');
    assert.ok(!enabledPrompt.includes(lowId), 'removed history id must not appear in diagnosis input');

    // Negative control: disabled keeps every history item and the full report.
    const disabledItem = await invoke({ action: 'set', caseState, filterEnabled: false });
    assert.equal(disabledItem.isError, false, disabledItem.error?.message);
    const disabledAck = disabledItem.value;
    assert.equal(disabledAck.accepted, true);
    assert.equal(disabledAck.filterEnabled, false);

    const disabledPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(disabledPrompt.includes(reportText));
    assert.ok(disabledPrompt.includes(lowText));
    assert.ok(disabledPrompt.includes(equalText));
    assert.ok(disabledPrompt.includes(highText));
    assert.ok(disabledPrompt.includes(featureLungText));
    assert.ok(disabledPrompt.includes(featureHeartText));
    assert.ok(enabledPrompt !== disabledPrompt, 'enabled and disabled filtered inputs must differ');

    // New input with no history below threshold: all history remains even with filtering enabled.
    const noLowState = {
      caseId: `CRF_NOLOW_CASE_${runId}`,
      radiologyReport: caseState.radiologyReport,
      medicalHistory: [caseState.medicalHistory[1], caseState.medicalHistory[2]],
      corrMatrix: [
        [0.1, 0.02],
        [0.02, 0.65]
      ]
    };
    const noLowItem = await invoke({ action: 'set', caseState: noLowState, filterEnabled: true });
    assert.equal(noLowItem.isError, false, noLowItem.error?.message);
    assert.equal(noLowItem.value.accepted, true);
    assert.equal(noLowItem.value.historyCount, 2);
    const noLowPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(noLowPrompt.includes(reportText));
    assert.ok(noLowPrompt.includes(equalText));
    assert.ok(noLowPrompt.includes(highText));
    assert.ok(noLowPrompt.includes(featureLungText));
    assert.ok(noLowPrompt.includes(featureHeartText));
    assert.ok(!noLowPrompt.includes(lowText));

    // New input with custom threshold 0.5: max 0.09 and 0.1 are < 0.5 (removed); max 0.65 >= 0.5 (kept).
    const customThresholdState = {
      caseId: caseState.caseId,
      radiologyReport: caseState.radiologyReport,
      medicalHistory: caseState.medicalHistory,
      corrMatrix: caseState.corrMatrix,
      threshold: 0.5
    };
    const customItem = await invoke({ action: 'set', caseState: customThresholdState, filterEnabled: true });
    assert.equal(customItem.isError, false, customItem.error?.message);
    assert.equal(customItem.value.accepted, true);
    assert.equal(customItem.value.threshold, 0.5);
    const customPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(customPrompt.includes(reportText));
    assert.ok(customPrompt.includes(highText));
    assert.ok(!customPrompt.includes(lowText));
    assert.ok(!customPrompt.includes(equalText));

    // New input with threshold 0.99: all row maxima (0.09, 0.1, 0.65) are below 0.99; report stays intact.
    const allLowState = {
      caseId: caseState.caseId,
      radiologyReport: caseState.radiologyReport,
      medicalHistory: caseState.medicalHistory,
      corrMatrix: caseState.corrMatrix,
      threshold: 0.99
    };
    const allLowItem = await invoke({ action: 'set', caseState: allLowState, filterEnabled: true });
    assert.equal(allLowItem.isError, false, allLowItem.error?.message);
    assert.equal(allLowItem.value.accepted, true);
    assert.equal(allLowItem.value.threshold, 0.99);
    const allLowPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(allLowPrompt.includes(reportText));
    assert.ok(allLowPrompt.includes(featureLungText));
    assert.ok(allLowPrompt.includes(featureHeartText));
    assert.ok(!allLowPrompt.includes(lowText));
    assert.ok(!allLowPrompt.includes(equalText));
    assert.ok(!allLowPrompt.includes(highText));

    // Invalid input: matrix row count does not match medicalHistory length -> rejected.
    const invalidState = {
      caseId: caseState.caseId,
      radiologyReport: caseState.radiologyReport,
      medicalHistory: caseState.medicalHistory,
      corrMatrix: [
        [0.04, 0.09],
        [0.1, 0.02]
      ]
    };
    const invalidItem = await invoke({ action: 'set', caseState: invalidState });
    assert.ok(invalidItem);
    assert.equal(invalidItem.isError, true, 'invalid correlation matrix must be rejected');

    const clearItem = await invoke({ action: 'clear' });
    assert.equal(clearItem.isError, false, clearItem.error?.message);
    assert.ok(clearItem.value);
    const clearedPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(clearedPromptSafe(clearedPrompt, reportText), 'cleared session must not inject the case');
  } finally {
    await invoke({ action: 'clear' });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const runId = globalThis.crypto.randomUUID();
  const reportText = `ICR_REPORT_${runId}`;
  const featureLungId = `ICR_F_LUNG_${runId}`;
  const featureLungText = `ICR_FEATURE_LUNG_${runId}`;
  const featureHeartId = `ICR_F_HEART_${runId}`;
  const featureHeartText = `ICR_FEATURE_HEART_${runId}`;
  const lowId = `ICR_H_LOW_${runId}`;
  const lowText = `ICR_HISTORY_LOW_${runId}`;
  const equalId = `ICR_H_EQUAL_${runId}`;
  const equalText = `ICR_HISTORY_EQUAL_${runId}`;
  const highId = `ICR_H_HIGH_${runId}`;
  const highText = `ICR_HISTORY_HIGH_${runId}`;

  // Same independently derived rule: max(0.04,0.09)=0.09<0.1 remove;
  // max(0.1,0.02)=0.1 keep; max(0.02,0.65)=0.65 keep.
  const caseState = {
    caseId: `ICR_CASE_${runId}`,
    radiologyReport: {
      text: reportText,
      features: [
        { id: featureLungId, text: featureLungText },
        { id: featureHeartId, text: featureHeartText }
      ]
    },
    medicalHistory: [
      { id: lowId, text: lowText },
      { id: equalId, text: equalText },
      { id: highId, text: highText }
    ],
    corrMatrix: [
      [0.04, 0.09],
      [0.1, 0.02],
      [0.02, 0.65]
    ]
    // threshold intentionally omitted -> original empirical default 0.1
  };

  const result = await runTask({
    prompt: 'Verify record review relevance filtering for a synthetic case and complete the turn. ' + runId,
    responses: [
      {
        tool: 'recordReviewRelevanceFilter',
        arguments: { action: 'set', caseState, filterEnabled: true }
      },
      {
        tool: 'recordReviewRelevanceFilter',
        arguments: { action: 'set', caseState, filterEnabled: false }
      },
      'Done'
    ]
  });

  assert.ok(Array.isArray(result.requests), 'runTask requests must be an array');
  assert.ok(result.requests.length >= 3, 'two tool turns plus completion require at least three requests');
  assert.ok(Array.isArray(result.events), 'runTask events must be an array');

  const toolCalls = result.events.filter(
    (event) => event.type === 'tool/call' && event.data.name === 'recordReviewRelevanceFilter'
  );
  assert.equal(toolCalls.length, 2, 'both recordReviewRelevanceFilter tool calls must be issued');

  const acknowledgements = toolCalls.map((call) => {
    assert.ok(call.data && call.data.callId, 'tool call must have callId');
    const message = result.events.find(
      (event) =>
        event.type === 'tool/result' &&
        event.data &&
        event.data.message &&
        event.data.message.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'tool result must be linked by toolCallId');
    assert.notEqual(message.isError, true);
    return decodeToolContent(message.content);
  });

  assert.equal(acknowledgements.length, 2);
  assert.equal(acknowledgements[0].accepted, true);
  assert.equal(acknowledgements[0].filterEnabled, true);
  assert.equal(acknowledgements[0].threshold, 0.1);
  assert.equal(acknowledgements[1].accepted, true);
  assert.equal(acknowledgements[1].filterEnabled, false);
  assert.equal(acknowledgements[1].threshold, 0.1);

  const dynamicObservations = [];
  for (const request of result.requests) {
    for (const observation of collectSectionObservations(request, SECTION_MARKER)) {
      dynamicObservations.push(observation);
    }
  }

  assert.ok(dynamicObservations.length >= 2, 'enabled and disabled dynamic diagnosis sections must both be observed');
  assert.ok(
    dynamicObservations.some(
      (text) =>
        text.includes(reportText) &&
        text.includes(featureLungText) &&
        text.includes(featureHeartText) &&
        text.includes(equalText) &&
        text.includes(highText) &&
        !text.includes(lowText)
    ),
    'enabled run must inject report plus relevant history and omit low-correlation history'
  );
  assert.ok(
    dynamicObservations.some(
      (text) =>
        text.includes(reportText) &&
        text.includes(featureLungText) &&
        text.includes(featureHeartText) &&
        text.includes(lowText) &&
        text.includes(equalText) &&
        text.includes(highText)
    ),
    'disabled run must keep all medical history in the injected diagnosis input'
  );
}
