function decodeToolContent(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function findToolResultMessage(result, callEvent) {
  return result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === callEvent.data.callId)?.data?.message;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const TOOL_NAME = 'evidenceExpansion';
  const PREFIX = 'evidenceExpansion';
  const tag = String(globalThis.crypto.randomUUID());
  const call = async (input) => {
    const callId = String(globalThis.crypto.randomUUID());
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + callId);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const promptText = async () => JSON.stringify(await ctx.systemPrompt.assemble({}));
  const logit = (v) => Math.log(v / (1 - v));
  // With G1=[0.2,0.8], G2=[0.6,0.4], beta=0.5: weighted logit sums independently derived below.
  const expectedAvg = 0.5 * logit(0.4) + logit(0.6);
  const expectedMin = 0.5 * logit(0.2) + logit(0.4);
  const singleLogit = logit(0.2);
  const expectedSingle = 0.5 * singleLogit + (-singleLogit);
  const initial = {
    pT: 0.62,
    uT: 0.8,
    epsilonU: 0.5,
    contextText: 'runtime-context-' + tag,
    finalAnswer: 'runtime-answer-' + tag,
    guidelines: [{ id: 'rt-g1-' + tag, ratings: [0.2, 0.8] }],
    beta: 0.5,
    aggregators: ['average', 'minimum']
  };
  try {
    const reset = await call({ operation: 'reset' });
    assert.equal(reset.accepted, true);
    const before = await promptText();
    assert.ok(!before.includes('[' + PREFIX + ':'), 'baseline prompt must not include dynamic evidence context');

    const observed = await call({ operation: 'observe', ...initial });
    assert.equal(observed.accepted, true);
    assert.equal(observed.triggered, true);
    assert.equal(observed.status, 'expansionRequested');
    assert.equal(observed.state.guidelines.length, 1);
    const singleEvidence = observed.state['evidence'];
    assert.equal(singleEvidence.error, null);
    assert.ok(Array.isArray(singleEvidence.S_T), 'initial S_T must be an array');
    assert.ok(Math.abs(singleEvidence.S_T[0] - expectedSingle) < 1e-9);
    assert.ok(Math.abs(singleEvidence.S_T[1] - expectedSingle) < 1e-9);

    const active = await promptText();
    assert.ok(active.includes('[' + PREFIX + ':expansionRequested]'));
    assert.ok(active.includes('runtime-context-' + tag));
    assert.ok(active.includes('runtime-answer-' + tag));
    assert.ok(active.includes('rt-g1-' + tag));
    assert.ok(active.includes('collectAdditionalGuidelines'));
    assert.ok(active.includes('addRatings'));
    assert.ok(!active.includes('[' + PREFIX + ':expanded]'));

    const added = await call({
      operation: 'addRatings',
      newGuidelines: [{ id: 'rt-g2-' + tag, ratings: [0.6, 0.4] }]
    });
    assert.equal(added.accepted, true);
    assert.equal(added.state.status, 'expanded');
    assert.equal(added.state.guidelines.length, 2);
    assert.equal(added.state.recalibrationPending, true);
    const ev = added.state['evidence'];
    assert.equal(ev.error, null);
    assert.ok(Array.isArray(ev.stepStatistics), 'stepStatistics must be an array');
    assert.ok(Math.abs(ev.stepStatistics[0][0] - 0.4) < 1e-12);
    assert.ok(Math.abs(ev.stepStatistics[0][1] - 0.2) < 1e-12);
    assert.ok(Math.abs(ev.stepStatistics[1][0] - 0.6) < 1e-12);
    assert.ok(Math.abs(ev.stepStatistics[1][1] - 0.4) < 1e-12);
    assert.ok(Math.abs(ev.S_T[0] - expectedAvg) < 1e-9);
    assert.ok(Math.abs(ev.S_T[1] - expectedMin) < 1e-9);

    const expanded = await promptText();
    assert.ok(expanded.includes('[' + PREFIX + ':expanded]'));
    assert.ok(expanded.includes('rt-g1-' + tag));
    assert.ok(expanded.includes('rt-g2-' + tag));
    assert.ok(expanded.includes('addedGuidelines=rt-g2-' + tag));
    assert.ok(expanded.includes('recalculatedStepStatistics='));
    assert.ok(expanded.includes('accumulatedEvidenceS_T='));
    assert.ok(!expanded.includes('[' + PREFIX + ':expansionRequested]'));

    const duplicate = await call({ operation: 'addRatings', newGuidelines: [{ id: 'rt-g1-' + tag, ratings: [0.5, 0.5] }] });
    assert.equal(duplicate.accepted, false);
    assert.equal(duplicate.reason, 'duplicateGuidelineId');

    const mismatched = await call({ operation: 'addRatings', newGuidelines: [{ id: 'rt-g3-' + tag, ratings: [0.5] }] });
    assert.equal(mismatched.accepted, false);
    assert.equal(mismatched.reason, 'invalidGuidelines');

    const boundary = await call({
      operation: 'observe',
      ...initial,
      uT: 0.5,
      epsilonU: 0.5,
      contextText: 'runtime-boundary-context-' + tag,
      finalAnswer: 'runtime-boundary-answer-' + tag
    });
    assert.equal(boundary.accepted, true);
    assert.equal(boundary.triggered, false);
    assert.equal(boundary.status, 'baseline');
    const afterBoundary = await promptText();
    assert.ok(!afterBoundary.includes('[' + PREFIX + ':'), 'uT === epsilonU must not inject expansion context');
    const rejected = await call({ operation: 'addRatings', newGuidelines: [{ id: 'rt-g4-' + tag, ratings: [0.7, 0.3] }] });
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.reason, 'notTriggered');

    const missingEpsilon = await call({ operation: 'observe', ...initial, epsilonU: undefined });
    assert.equal(missingEpsilon.accepted, false);
    assert.equal(missingEpsilon.reason, 'missingConfig');
    assert.ok(missingEpsilon.missingConfig.includes('epsilonU'));

    const invalid = await call({ operation: 'observe', ...initial, pT: 1.5 });
    assert.equal(invalid.accepted, false);
    assert.equal(invalid.reason, 'invalidInput');

    const noCalibration = await call({
      operation: 'observe',
      ...initial,
      beta: undefined,
      aggregators: undefined,
      contextText: 'runtime-nocal-context-' + tag,
      finalAnswer: 'runtime-nocal-answer-' + tag
    });
    assert.equal(noCalibration.accepted, true);
    assert.equal(noCalibration.triggered, true);
    assert.equal(noCalibration.status, 'expansionRequested');
    assert.ok(noCalibration.state.missingConfig.includes('beta'));
    assert.ok(noCalibration.state.missingConfig.includes('aggregators'));
    assert.equal(noCalibration.state['evidence'].error, 'invalidOrMissingBeta');
    const noCalText = await promptText();
    assert.ok(noCalText.includes('[' + PREFIX + ':expansionRequested]'));
    assert.ok(noCalText.includes('missingConfig='));
    assert.ok(noCalText.includes('beta'));
    assert.ok(noCalText.includes('aggregators'));
  } finally {
    await call({ operation: 'reset' });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const TOOL_NAME = 'evidenceExpansion';
  const PREFIX = 'evidenceExpansion';
  const tag = String(globalThis.crypto.randomUUID());
  const logit = (v) => Math.log(v / (1 - v));
  // Independent weighted-logit expectation for G1=[0.2,0.8], G2=[0.6,0.4], beta=0.5.
  const expectedAvg = 0.5 * logit(0.4) + logit(0.6);
  const expectedMin = 0.5 * logit(0.2) + logit(0.4);
  const initialArgs = {
    operation: 'observe',
    pT: 0.62,
    uT: 0.8,
    epsilonU: 0.5,
    contextText: 'turn-context-' + tag,
    finalAnswer: 'turn-answer-' + tag,
    guidelines: [{ id: 'turn-g1-' + tag, ratings: [0.2, 0.8] }],
    beta: 0.5,
    aggregators: ['average', 'minimum']
  };
  const result = await runTask({
    prompt: 'Run the evidence expansion verification flow for case ' + tag,
    responses: [
      { tool: TOOL_NAME, arguments: initialArgs },
      { tool: TOOL_NAME, arguments: { operation: 'addRatings', newGuidelines: [{ id: 'turn-g2-' + tag, ratings: [0.6, 0.4] }] } },
      { tool: TOOL_NAME, arguments: { operation: 'reset' } },
      'Completed evidence expansion verification flow.'
    ]
  });
  assert.ok(result.requests.length >= 2, 'expected at least two LLM requests in a tool-calling turn');
  const callEvents = result.events.filter((e) => e.type === 'tool/call' && e.data.name === TOOL_NAME);
  assert.ok(callEvents.length >= 3, 'expected three evidenceExpansion tool calls');

  const obsMessage = findToolResultMessage(result, callEvents[0]);
  assert.ok(obsMessage, 'missing first tool result');
  assert.notEqual(obsMessage.isError, true);
  const obsPayload = decodeToolContent(obsMessage.content);
  assert.equal(obsPayload.accepted, true);
  assert.equal(obsPayload.triggered, true);
  assert.equal(obsPayload.status, 'expansionRequested');

  const addMessage = findToolResultMessage(result, callEvents[1]);
  assert.ok(addMessage, 'missing second tool result');
  assert.notEqual(addMessage.isError, true);
  const addPayload = decodeToolContent(addMessage.content);
  assert.equal(addPayload.accepted, true);
  assert.equal(addPayload.state.status, 'expanded');
  assert.equal(addPayload.state.guidelines.length, 2);
  assert.equal(addPayload.state.recalibrationPending, true);
  const ev = addPayload.state['evidence'];
  assert.equal(ev.error, null);
  assert.ok(Math.abs(ev.S_T[0] - expectedAvg) < 1e-9);
  assert.ok(Math.abs(ev.S_T[1] - expectedMin) < 1e-9);

  const resetMessage = findToolResultMessage(result, callEvents[2]);
  assert.ok(resetMessage, 'missing third tool result');
  assert.notEqual(resetMessage.isError, true);
  const resetPayload = decodeToolContent(resetMessage.content);
  assert.equal(resetPayload.accepted, true);

  const requestTexts = result.requests.map((r) => JSON.stringify(r.messages || r));
  assert.ok(requestTexts.length >= 2, 'expected multiple agent requests');
  assert.ok(!requestTexts[0].includes('[' + PREFIX + ':'), 'initial request must not include dynamic evidence context');
  assert.ok(requestTexts.length >= 4, 'expected a request after reset to observe cleared state');
  assert.ok(!requestTexts[requestTexts.length - 1].includes('[' + PREFIX + ':'), 'reset must clear dynamic evidence context before the next read');
  let requestedIndex = -1;
  let expandedIndex = -1;
  for (let i = 0; i < requestTexts.length; i++) {
    if (requestedIndex === -1 && requestTexts[i].includes('[' + PREFIX + ':expansionRequested]')) requestedIndex = i;
    if (requestTexts[i].includes('[' + PREFIX + ':expanded]')) expandedIndex = i;
  }
  assert.ok(requestedIndex >= 1, 'agent request must expose expansionRequested context');
  assert.ok(expandedIndex > requestedIndex, 'agent request must expose expanded context after new ratings');
  assert.ok(requestTexts[requestedIndex].includes('turn-context-' + tag));
  assert.ok(requestTexts[requestedIndex].includes('turn-answer-' + tag));
  assert.ok(requestTexts[requestedIndex].includes('turn-g1-' + tag));
  assert.ok(requestTexts[expandedIndex].includes('turn-g2-' + tag));
  assert.ok(requestTexts[expandedIndex].includes('accumulatedEvidenceS_T='));
}
