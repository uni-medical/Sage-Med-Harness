const TOOL_NAME = 'autoregressiveHistoryState';
const CONTEXT_TAG = '<autoregressive-history-substitution>';
const CONTEXT_CLOSE = '</autoregressive-history-substitution>';
const AUTO_MODE = 'autoregressive';
const STATIC_MODE = 'static';
const AUTO_SOURCE = 'autoregressive-predicted';
const STATIC_SOURCE = 'static-truth';

function makePrediction(windowId, history, tag) {
  const suffix = history.length === 0 ? 'empty' : history.join(' > ');
  return 'mock-prediction [' + windowId + ' | ' + suffix + ' | ' + tag + ']';
}

function firstContextBlock(text) {
  const start = text.indexOf(CONTEXT_TAG);
  if (start < 0) return null;
  const end = text.indexOf(CONTEXT_CLOSE, start);
  if (end < 0) return null;
  return text.slice(start, end + CONTEXT_CLOSE.length);
}

function assertTokensAbsent(assert, text, tokens, label) {
  for (const token of tokens) {
    assert.equal(text.includes(token), false, label + ' unexpectedly contained ' + token);
  }
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_) { return raw; }
  }
  return raw;
}

async function executeTool(ctx, assert, toolName, args) {
  const callId = 'ah-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results));
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit);
  assert.ok(hit.result);
  return hit.result;
}

async function callOk(ctx, assert, toolName, args) {
  const item = await executeTool(ctx, assert, toolName, args);
  assert.equal(item.isError, false, item.error && item.error.message);
  assert.ok(item.value && typeof item.value === 'object');
  return item.value;
}

async function callError(ctx, assert, toolName, args) {
  const item = await executeTool(ctx, assert, toolName, args);
  assert.equal(item.isError, true, 'expected tool error for ' + JSON.stringify(args));
  assert.ok(item.error);
  return item;
}

async function assembledJson(ctx, assert) {
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled);
  return JSON.stringify(assembled);
}

async function runPredictionPipeline(ctx, assert, toolName, windows, orderedIds, mode, expectedHistories, expectedSource, tag) {
  await callOk(ctx, assert, toolName, { action: 'clear' });
  const loaded = await callOk(ctx, assert, toolName, { action: 'set-sequence', windows });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.activeWindowId, orderedIds[0]);
  const produced = [];
  for (const windowId of orderedIds) {
    const focused = await callOk(ctx, assert, toolName, { action: 'focus-window', windowId });
    assert.equal(focused.activeWindowId, windowId);
    const readArgs = { action: 'read' };
    if (mode === STATIC_MODE) readArgs.mode = STATIC_MODE;
    const read = await callOk(ctx, assert, toolName, readArgs);
    assert.equal(read.mode, mode);
    assert.equal(read.activeWindowId, windowId);
    assert.equal(read.activeState.windowId, windowId);
    assert.deepEqual(read.activeState.launchHistory, expectedHistories[windowId], 'unexpected history for ' + windowId + ' in ' + mode);
    assert.equal(read.activeState.historySource, expectedSource);
    const prediction = makePrediction(windowId, read.activeState.launchHistory, tag);
    const recorded = await callOk(ctx, assert, toolName, { action: 'record-launches', windowId, predictedLaunches: [prediction] });
    assert.equal(recorded.ok, true);
    produced.push(prediction);
  }
  const finalRead = await callOk(ctx, assert, toolName, mode === STATIC_MODE ? { action: 'read', mode: STATIC_MODE } : { action: 'read' });
  return { produced, finalRead };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const tag = globalThis.crypto.randomUUID();
  const toolName = TOOL_NAME;
  const ids = {
    w1: 'win-one-' + tag,
    w2: 'win-two-' + tag,
    w3: 'win-three-' + tag
  };
  const truth = {
    w1: 'oracle-one-' + tag,
    w2: 'oracle-two-' + tag,
    w3: 'oracle-three-' + tag
  };
  const pred = {
    w1a: 'own-one-a-' + tag,
    w1b: 'own-one-b-' + tag,
    w2: 'own-two-' + tag
  };
  const orderedIds = [ids.w1, ids.w2, ids.w3];
  const windows = [
    { windowId: ids.w3, order: 30, launchHistory: [truth.w3] },
    { windowId: ids.w1, order: 10, launchHistory: [truth.w1] },
    { windowId: ids.w2, order: 20, launchHistory: [truth.w2] }
  ];
  const truthTokens = [truth.w1, truth.w2, truth.w3];
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
  assert.ok(defs.some((entry) => entry && entry.name === toolName));

  try {
    const cleared = await callOk(ctx, assert, toolName, { action: 'clear' });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.cleared, true);

    const initialPrompt = await assembledJson(ctx, assert);
    assert.equal(initialPrompt.includes(CONTEXT_TAG), false);

    await callError(ctx, assert, toolName, { action: 'record-launches', windowId: ids.w1, predictedLaunches: [pred.w1a] });
    await callError(ctx, assert, toolName, { action: 'focus-window', windowId: ids.w1 });
    await callError(ctx, assert, toolName, { action: 'read' });
    await callError(ctx, assert, toolName, { action: 'set-sequence' });
    await callError(ctx, assert, toolName, {
      action: 'set-sequence',
      windows: [
        { windowId: ids.w1, order: 1, launchHistory: [] },
        { windowId: ids.w1, order: 2, launchHistory: [] }
      ]
    });

    const loaded = await callOk(ctx, assert, toolName, { action: 'set-sequence', windows: JSON.stringify(windows) });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.activeWindowId, ids.w1);
    assert.deepEqual(loaded.states.map((state) => state.windowId), orderedIds);
    assert.deepEqual(loaded.states.map((state) => state.launchHistory), [[], [], []]);
    assert.deepEqual(loaded.states.map((state) => state.historySource), [AUTO_SOURCE, AUTO_SOURCE, AUTO_SOURCE]);
    assertTokensAbsent(assert, JSON.stringify(loaded), truthTokens, 'set-sequence response');

    const promptLoaded = await assembledJson(ctx, assert);
    const blockLoaded = firstContextBlock(promptLoaded);
    assert.ok(blockLoaded, 'system prompt should include the dynamic window section after set-sequence');
    assert.equal(blockLoaded.includes('windowId: ' + ids.w1), true);
    assert.equal(blockLoaded.includes('launchHistory: []'), true);
    assert.equal(blockLoaded.includes(AUTO_SOURCE), true);
    assert.equal(blockLoaded.includes(STATIC_SOURCE), false);
    assertTokensAbsent(assert, blockLoaded, truthTokens, 'prompt after set-sequence');

    await callError(ctx, assert, toolName, { action: 'read', mode: 'sideways' });
    await callError(ctx, assert, toolName, { action: 'record-launches', windowId: 'missing-' + tag, predictedLaunches: [pred.w1a] });
    await callError(ctx, assert, toolName, { action: 'focus-window', windowId: 'missing-' + tag });
    await callError(ctx, assert, toolName, { action: 'record-launches', windowId: ids.w1 });

    const stillEmpty = await callOk(ctx, assert, toolName, { action: 'read' });
    assert.deepEqual(stillEmpty.states.map((state) => state.launchHistory), [[], [], []]);
    assertTokensAbsent(assert, JSON.stringify(stillEmpty), truthTokens, 'read after rejected calls');

    const recordedOne = await callOk(ctx, assert, toolName, {
      action: 'record-launches',
      windowId: ids.w1,
      predictedLaunches: [pred.w1a, pred.w1b]
    });
    assert.equal(recordedOne.ok, true);
    assert.equal(recordedOne.windowId, ids.w1);
    assert.deepEqual(recordedOne.states.map((state) => state.launchHistory), [[], [pred.w1a, pred.w1b], [pred.w1a, pred.w1b]]);
    assertTokensAbsent(assert, JSON.stringify(recordedOne), truthTokens, 'record w1 response');

    const promptAtW1 = await assembledJson(ctx, assert);
    const blockAtW1 = firstContextBlock(promptAtW1);
    assert.ok(blockAtW1);
    assert.equal(blockAtW1.includes('windowId: ' + ids.w1), true);
    assert.equal(blockAtW1.includes('launchHistory: []'), true);
    assert.equal(blockAtW1.includes(pred.w1a), false);
    assert.equal(blockAtW1.includes(pred.w1b), false);
    assertTokensAbsent(assert, blockAtW1, truthTokens, 'prompt at w1');

    const focusedTwo = await callOk(ctx, assert, toolName, { action: 'focus-window', windowId: ids.w2 });
    assert.equal(focusedTwo.ok, true);
    assert.equal(focusedTwo.activeWindowId, ids.w2);
    assert.deepEqual(focusedTwo.activeState.launchHistory, [pred.w1a, pred.w1b]);
    assert.equal(focusedTwo.activeState.historySource, AUTO_SOURCE);

    const promptAtW2 = await assembledJson(ctx, assert);
    const blockAtW2 = firstContextBlock(promptAtW2);
    assert.ok(blockAtW2);
    assert.equal(blockAtW2.includes('windowId: ' + ids.w2), true);
    assert.equal(blockAtW2.includes(pred.w1a), true);
    assert.equal(blockAtW2.includes(pred.w1b), true);
    assert.equal(blockAtW2.includes(pred.w2), false);
    assert.ok(blockAtW2.indexOf(pred.w1a) < blockAtW2.indexOf(pred.w1b));
    assertTokensAbsent(assert, blockAtW2, truthTokens, 'prompt at w2');

    const recordedTwo = await callOk(ctx, assert, toolName, {
      action: 'record-launches',
      windowId: ids.w2,
      predictedLaunches: JSON.stringify([pred.w2])
    });
    assert.equal(recordedTwo.ok, true);
    assert.deepEqual(recordedTwo.states.map((state) => state.launchHistory), [[], [pred.w1a, pred.w1b], [pred.w1a, pred.w1b, pred.w2]]);
    assert.deepEqual(recordedTwo.states[1].launchHistory, [pred.w1a, pred.w1b]);
    assert.equal(JSON.stringify(recordedTwo).includes(pred.w2), true);
    assertTokensAbsent(assert, JSON.stringify(recordedTwo), truthTokens, 'record w2 response');

    const focusedThree = await callOk(ctx, assert, toolName, { action: 'focus-window', windowId: ids.w3 });
    assert.equal(focusedThree.activeWindowId, ids.w3);
    assert.deepEqual(focusedThree.activeState.launchHistory, [pred.w1a, pred.w1b, pred.w2]);
    assert.equal(focusedThree.activeState.historySource, AUTO_SOURCE);

    const promptAtW3 = await assembledJson(ctx, assert);
    const blockAtW3 = firstContextBlock(promptAtW3);
    assert.ok(blockAtW3);
    assert.equal(blockAtW3.includes('windowId: ' + ids.w3), true);
    assert.equal(blockAtW3.includes(pred.w1a), true);
    assert.equal(blockAtW3.includes(pred.w1b), true);
    assert.equal(blockAtW3.includes(pred.w2), true);
    assert.ok(blockAtW3.indexOf(pred.w1a) < blockAtW3.indexOf(pred.w1b));
    assert.ok(blockAtW3.indexOf(pred.w1b) < blockAtW3.indexOf(pred.w2));
    assert.equal(blockAtW3.includes(AUTO_SOURCE), true);
    assert.equal(blockAtW3.includes(STATIC_SOURCE), false);
    assertTokensAbsent(assert, blockAtW3, truthTokens, 'prompt at w3');

    const autoRead = await callOk(ctx, assert, toolName, { action: 'read' });
    assert.equal(autoRead.mode, AUTO_MODE);
    assert.equal(autoRead.activeWindowId, ids.w3);
    assert.deepEqual(autoRead.states.map((state) => state.launchHistory), [[], [pred.w1a, pred.w1b], [pred.w1a, pred.w1b, pred.w2]]);
    assert.deepEqual(autoRead.activeState.launchHistory, [pred.w1a, pred.w1b, pred.w2]);
    assert.equal(autoRead.activeState.historySource, AUTO_SOURCE);
    assertTokensAbsent(assert, JSON.stringify(autoRead), truthTokens, 'autoregressive read');

    const staticRead = await callOk(ctx, assert, toolName, { action: 'read', mode: STATIC_MODE });
    assert.equal(staticRead.mode, STATIC_MODE);
    assert.equal(staticRead.activeWindowId, ids.w3);
    assert.deepEqual(staticRead.states.map((state) => state.launchHistory), [[truth.w1], [truth.w2], [truth.w3]]);
    assert.deepEqual(staticRead.activeState.launchHistory, [truth.w3]);
    assert.equal(staticRead.activeState.historySource, STATIC_SOURCE);
    assert.deepEqual(staticRead.states.map((state) => state.historySource), [STATIC_SOURCE, STATIC_SOURCE, STATIC_SOURCE]);
    assert.equal(JSON.stringify(staticRead).includes(pred.w1a), false);
    assert.equal(JSON.stringify(staticRead).includes(pred.w1b), false);
    assert.equal(JSON.stringify(staticRead).includes(pred.w2), false);
    assert.notEqual(JSON.stringify(autoRead.activeState.launchHistory), JSON.stringify(staticRead.activeState.launchHistory));

    const promptAfterStatic = await assembledJson(ctx, assert);
    const blockAfterStatic = firstContextBlock(promptAfterStatic);
    assert.ok(blockAfterStatic);
    assert.equal(blockAfterStatic.includes('windowId: ' + ids.w3), true);
    assert.equal(blockAfterStatic.includes(pred.w1a), true);
    assert.equal(blockAfterStatic.includes(pred.w1b), true);
    assert.equal(blockAfterStatic.includes(pred.w2), true);
    assert.equal(blockAfterStatic.includes(AUTO_SOURCE), true);
    assert.equal(blockAfterStatic.includes(STATIC_SOURCE), false);
    assertTokensAbsent(assert, blockAfterStatic, truthTokens, 'prompt after static read');

    const staticPredOne = makePrediction(ids.w1, [truth.w1], tag);
    const staticPredTwo = makePrediction(ids.w2, [truth.w2], tag);
    const staticPredThree = makePrediction(ids.w3, [truth.w3], tag);
    const staticExpectedHistories = {
      [ids.w1]: [truth.w1],
      [ids.w2]: [truth.w2],
      [ids.w3]: [truth.w3]
    };
    const staticPipeline = await runPredictionPipeline(ctx, assert, toolName, windows, orderedIds, STATIC_MODE, staticExpectedHistories, STATIC_SOURCE, tag);
    assert.deepEqual(staticPipeline.produced, [staticPredOne, staticPredTwo, staticPredThree]);
    assert.deepEqual(staticPipeline.finalRead.activeState.launchHistory, [truth.w3]);
    assert.equal(staticPipeline.finalRead.activeState.historySource, STATIC_SOURCE);

    const autoPredOne = makePrediction(ids.w1, [], tag);
    const autoPredTwo = makePrediction(ids.w2, [autoPredOne], tag);
    const autoPredThree = makePrediction(ids.w3, [autoPredOne, autoPredTwo], tag);
    const autoExpectedHistories = {
      [ids.w1]: [],
      [ids.w2]: [autoPredOne],
      [ids.w3]: [autoPredOne, autoPredTwo]
    };
    const autoPipeline = await runPredictionPipeline(ctx, assert, toolName, windows, orderedIds, AUTO_MODE, autoExpectedHistories, AUTO_SOURCE, tag);
    assert.deepEqual(autoPipeline.produced, [autoPredOne, autoPredTwo, autoPredThree]);
    assert.deepEqual(autoPipeline.finalRead.activeState.launchHistory, [autoPredOne, autoPredTwo]);
    assert.equal(autoPipeline.finalRead.activeState.historySource, AUTO_SOURCE);
    assert.notEqual(JSON.stringify(autoPipeline.produced), JSON.stringify(staticPipeline.produced));
    assert.notEqual(autoPipeline.produced[2], staticPipeline.produced[2]);
    assert.equal(autoPipeline.produced[2].includes(autoPredOne), true);
    assert.equal(autoPipeline.produced[2].includes(autoPredTwo), true);
    assert.notEqual(autoPipeline.produced[2], makePrediction(ids.w3, [], tag));
    assertTokensAbsent(assert, JSON.stringify(autoPipeline.produced), truthTokens, 'autoregressive predicted sequence');

    const promptAfterAutoPipeline = await assembledJson(ctx, assert);
    const blockAfterAutoPipeline = firstContextBlock(promptAfterAutoPipeline);
    assert.ok(blockAfterAutoPipeline);
    assert.equal(blockAfterAutoPipeline.includes('windowId: ' + ids.w3), true);
    assert.equal(blockAfterAutoPipeline.includes(autoPredOne), true);
    assert.equal(blockAfterAutoPipeline.includes(autoPredTwo), true);
    assert.equal(blockAfterAutoPipeline.includes(AUTO_SOURCE), true);
    assertTokensAbsent(assert, blockAfterAutoPipeline, truthTokens, 'prompt after autoregressive pipeline');

    const finalClear = await callOk(ctx, assert, toolName, { action: 'clear' });
    assert.equal(finalClear.ok, true);
    const promptAfterClear = await assembledJson(ctx, assert);
    assert.equal(promptAfterClear.includes(CONTEXT_TAG), false);
    await callError(ctx, assert, toolName, { action: 'read' });
  } finally {
    try {
      await executeTool(ctx, assert, toolName, { action: 'clear' });
    } catch (_) {
      // cleanup is best effort
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const tag = globalThis.crypto.randomUUID();
  const toolName = TOOL_NAME;
  const ids = {
    w1: 'turn-one-' + tag,
    w2: 'turn-two-' + tag,
    w3: 'turn-three-' + tag
  };
  const truth = {
    w1: 'turn-oracle-one-' + tag,
    w2: 'turn-oracle-two-' + tag,
    w3: 'turn-oracle-three-' + tag
  };
  const pred = {
    w1: 'turn-own-one-' + tag,
    w2: 'turn-own-two-' + tag
  };
  const windows = [
    { windowId: ids.w3, order: 30, launchHistory: [truth.w3] },
    { windowId: ids.w1, order: 10, launchHistory: [truth.w1] },
    { windowId: ids.w2, order: 20, launchHistory: [truth.w2] }
  ];
  const truthTokens = [truth.w1, truth.w2, truth.w3];

  const result = await runTask({
    prompt: 'Use autoregressiveHistoryState to clear state, load the synthetic ordered windows, record the model own earlier predicted launches for the first two windows, focus the third window, read the static truth comparison for the same window sequence, then confirm completion.',
    responses: [
      { tool: toolName, arguments: { action: 'clear' } },
      { tool: toolName, arguments: { action: 'set-sequence', windows: windows, activeWindowId: ids.w3 } },
      { tool: toolName, arguments: { action: 'record-launches', windowId: ids.w1, predictedLaunches: [pred.w1] } },
      { tool: toolName, arguments: { action: 'record-launches', windowId: ids.w2, predictedLaunches: [pred.w2] } },
      { tool: toolName, arguments: { action: 'focus-window', windowId: ids.w3 } },
      { tool: toolName, arguments: { action: 'read', mode: STATIC_MODE } },
      'Done.'
    ]
  });
  assert.ok(result);
  assert.ok(Array.isArray(result.requests));
  assert.ok(Array.isArray(result.events));
  assert.ok(result.requests.length >= 2);

  const requestJsons = result.requests.map((request) => JSON.stringify(request));
  const firstRequestJson = requestJsons[0];
  const finalRequestJson = requestJsons[requestJsons.length - 1];
  assert.equal(firstRequestJson.includes(CONTEXT_TAG), false);

  const requestBlocks = requestJsons.map((json) => firstContextBlock(json));
  assert.equal(requestBlocks[0], null);
  const stateBlocks = requestBlocks.filter((block) => block !== null);
  assert.ok(stateBlocks.length >= 3, 'expected model requests carrying the injected window section');
  for (const block of stateBlocks) {
    assert.equal(block.includes('windowId: ' + ids.w3), true);
    assert.equal(block.includes(AUTO_SOURCE), true);
    assert.equal(block.includes(STATIC_SOURCE), false);
    assertTokensAbsent(assert, block, truthTokens, 'injected window state in model request');
  }
  const emptyHistoryBlock = stateBlocks.find((block) =>
    block.includes('launchHistory: []') &&
    block.includes(pred.w1) === false &&
    block.includes(pred.w2) === false
  );
  assert.ok(emptyHistoryBlock, 'expected a request with empty own history before any launch was recorded');
  const firstPredictionBlock = stateBlocks.find((block) =>
    block.includes(pred.w1) === true &&
    block.includes(pred.w2) === false
  );
  assert.ok(firstPredictionBlock, 'expected a request showing only the first recorded own launch');
  const finalBlock = firstContextBlock(finalRequestJson);
  assert.ok(finalBlock);
  assert.equal(finalBlock.includes('windowId: ' + ids.w3), true);
  assert.equal(finalBlock.includes(pred.w1), true);
  assert.equal(finalBlock.includes(pred.w2), true);
  assert.ok(finalBlock.indexOf(pred.w1) < finalBlock.indexOf(pred.w2));
  assert.equal(finalBlock.includes(AUTO_SOURCE), true);
  assert.equal(finalBlock.includes(STATIC_SOURCE), false);
  assertTokensAbsent(assert, finalBlock, truthTokens, 'final injected window state');

  const callEvents = result.events.filter((event) =>
    event && event.type === 'tool/call' && event.data && event.data.name === toolName
  );
  assert.equal(callEvents.length, 6);
  const payloads = [];
  for (const callEvent of callEvents) {
    assert.ok(callEvent.data.callId);
    const resultEvent = result.events.find((event) =>
      event &&
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === callEvent.data.callId
    );
    assert.ok(resultEvent && resultEvent.data && resultEvent.data.message);
    const item = resultEvent.data.message;
    assert.notEqual(item.isError, true, 'tool call returned an error: ' + JSON.stringify(item.error || item.content));
    const payload = unwrap(item.content);
    assert.ok(payload && typeof payload === 'object');
    assert.equal(payload.ok, true);
    payloads.push(payload);
  }

  assert.equal(payloads[0].action, 'clear');
  assert.equal(payloads[0].ok, true);
  assert.equal(payloads[1].action, 'set-sequence');
  assert.equal(payloads[1].activeWindowId, ids.w3);
  assert.deepEqual(payloads[1].states.map((state) => state.windowId), [ids.w1, ids.w2, ids.w3]);
  assert.deepEqual(payloads[1].states.map((state) => state.launchHistory), [[], [], []]);
  assert.deepEqual(payloads[1].states.map((state) => state.historySource), [AUTO_SOURCE, AUTO_SOURCE, AUTO_SOURCE]);
  assertTokensAbsent(assert, JSON.stringify(payloads[1]), truthTokens, 'integration set-sequence payload');
  assert.equal(payloads[2].action, 'record-launches');
  assert.deepEqual(payloads[2].states.map((state) => state.launchHistory), [[], [pred.w1], [pred.w1]]);
  assert.equal(payloads[3].action, 'record-launches');
  assert.deepEqual(payloads[3].states.map((state) => state.launchHistory), [[], [pred.w1], [pred.w1, pred.w2]]);
  assert.deepEqual(payloads[3].states[1].launchHistory, [pred.w1]);
  assert.equal(payloads[4].action, 'focus-window');
  assert.equal(payloads[4].activeWindowId, ids.w3);
  assert.deepEqual(payloads[4].activeState.launchHistory, [pred.w1, pred.w2]);
  assert.equal(payloads[4].activeState.historySource, AUTO_SOURCE);
  assert.equal(payloads[5].action, 'read');
  assert.equal(payloads[5].mode, STATIC_MODE);
  assert.equal(payloads[5].activeWindowId, ids.w3);
  assert.deepEqual(payloads[5].activeState.launchHistory, [truth.w3]);
  assert.equal(payloads[5].activeState.historySource, STATIC_SOURCE);
  assert.deepEqual(payloads[5].states.map((state) => state.launchHistory), [[truth.w1], [truth.w2], [truth.w3]]);
  assert.deepEqual(payloads[5].states.map((state) => state.historySource), [STATIC_SOURCE, STATIC_SOURCE, STATIC_SOURCE]);
  assert.equal(JSON.stringify(payloads[5]).includes(pred.w1), false);
  assert.equal(JSON.stringify(payloads[5]).includes(pred.w2), false);
  assertTokensAbsent(assert, JSON.stringify(payloads.slice(0, 5)), truthTokens, 'integration autoregressive payloads');
}
