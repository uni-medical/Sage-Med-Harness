const SIX_CATEGORIES = ['Consistency', 'Conflict', 'Independence', 'Integration', 'Tools Usage', 'Long-Term Memory'];
const INGEST_TOOL = 'residual-context-window-control-ingest';
const RESET_TOOL = 'residual-context-window-control-reset';
const WINDOW_PREFIX = 'Residual Context window for ';

function makeSummary(marker) {
  const summary = {};
  for (let index = 0; index < SIX_CATEGORIES.length; index += 1) {
    const category = SIX_CATEGORIES[index];
    summary[category] = marker + ' :: ' + category;
  }
  return summary;
}

function safeStringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (error) {
    return '';
  }
}

function windowRoundFromText(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf(WINDOW_PREFIX);
  if (start < 0) return null;
  const tail = text.slice(start);
  const found = /round (\d+)/.exec(tail);
  if (!found) return null;
  return Number(found[1]);
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

function collectWindowEntries(requests) {
  const entries = [];
  for (const request of requests) {
    const messages = Array.isArray(request?.messages) ? request.messages : [];
    for (const message of messages) {
      const value = message && typeof message === 'object' && message.content !== undefined ? message.content : message;
      const text = safeStringify(value);
      if (text.includes(WINDOW_PREFIX)) entries.push(text);
    }
    const extras = request && typeof request === 'object' ? [request.system, request.systemPrompt] : [];
    for (const extra of extras) {
      if (extra !== undefined) {
        const text = safeStringify(extra);
        if (text.includes(WINDOW_PREFIX)) entries.push(text);
      }
    }
  }
  return entries;
}

async function callTool(ctx, assert, toolName, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results present');
  const hit = batch.results.find((result) => result.callId === callId);
  assert.ok(hit && hit.result, 'tool result matched by callId');
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const unique = globalThis.crypto.randomUUID();
  const base = 'RCWC_' + unique;
  const round1Marker = base + '_ROUND1';
  const round2Marker = base + '_ROUND2';
  const round3Marker = base + '_ROUND3_OLD';
  const round3AltMarker = base + '_ROUND3_NEW';
  const badMarker = base + '_BAD';

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions are listed');
  const definitionsText = safeStringify(definitions);
  assert.ok(definitionsText.includes(INGEST_TOOL), 'ingest tool is registered');
  assert.ok(definitionsText.includes(RESET_TOOL), 'reset tool is registered');

  const initialReset = await callTool(ctx, assert, RESET_TOOL, {});
  assert.equal(initialReset.isError, false, initialReset.error?.message);
  assert.equal(initialReset.value?.ok, true, 'initial reset succeeds');

  try {
    const beforeText = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(windowRoundFromText(beforeText), null, 'no residual window before any summary');
    assert.ok(!beforeText.includes(round1Marker), 'no summary marker exposed before any summary');

    const firstItem = await callTool(ctx, assert, INGEST_TOOL, { round: 1, summary: makeSummary(round1Marker) });
    assert.equal(firstItem.isError, false, firstItem.error?.message);
    const first = firstItem.value;
    assert.equal(first?.ok, true, 'round 1 ingest ok');
    assert.equal(first?.round, 1, 'round 1 echoed');
    assert.ok(Array.isArray(first?.storedRounds), 'storedRounds array');
    assert.deepEqual([...first.storedRounds], [1], 'only round 1 stored');
    assert.equal(first?.nextRound, 2, 'next specialist round is 2');
    assert.ok(Array.isArray(first?.visibleRounds), 'visibleRounds array');
    assert.deepEqual([...first.visibleRounds], [1], 'round 2 window exposes only round 1');

    const round2Text = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(windowRoundFromText(round2Text), 2, 'window is for specialist round 2');
    assert.ok(round2Text.includes('visible summaries: 1'), 'round 2 exposes one summary');
    assert.ok(round2Text.includes(round1Marker), 'round 2 exposes round 1 summary');
    assert.ok(!round2Text.includes(round2Marker), 'round 2 does not expose future round 2 summary');

    const secondItem = await callTool(ctx, assert, INGEST_TOOL, { round: 2, summary: makeSummary(round2Marker) });
    assert.equal(secondItem.isError, false, secondItem.error?.message);
    const second = secondItem.value;
    assert.equal(second?.ok, true, 'round 2 ingest ok');
    assert.ok(Array.isArray(second?.storedRounds), 'storedRounds array');
    assert.deepEqual([...second.storedRounds], [1, 2], 'rounds 1 and 2 stored');
    assert.equal(second?.nextRound, 3, 'next specialist round is 3');
    assert.ok(Array.isArray(second?.visibleRounds), 'visibleRounds array');
    assert.deepEqual([...second.visibleRounds], [1, 2], 'round 3 window exposes rounds 1 and 2');

    const round3Text = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(windowRoundFromText(round3Text), 3, 'window is for specialist round 3');
    assert.ok(round3Text.includes('visible summaries: 2'), 'round 3 exposes two summaries');
    assert.ok(round3Text.includes(round1Marker), 'round 3 exposes round 1 summary');
    assert.ok(round3Text.includes(round2Marker), 'round 3 exposes round 2 summary');

    const thirdItem = await callTool(ctx, assert, INGEST_TOOL, { round: 3, summary: makeSummary(round3Marker) });
    assert.equal(thirdItem.isError, false, thirdItem.error?.message);
    const third = thirdItem.value;
    assert.equal(third?.ok, true, 'round 3 ingest ok');
    assert.ok(Array.isArray(third?.storedRounds), 'storedRounds array');
    assert.deepEqual([...third.storedRounds], [2, 3], 'only two most recent rounds stored');
    assert.equal(third?.nextRound, 4, 'next specialist round is 4');
    assert.ok(Array.isArray(third?.visibleRounds), 'visibleRounds array');
    assert.deepEqual([...third.visibleRounds], [2, 3], 'round 4 window exposes rounds 2 and 3');

    const round4Text = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(windowRoundFromText(round4Text), 4, 'window is for specialist round 4');
    assert.ok(round4Text.includes('visible summaries: 2'), 'round 4 exposes two summaries');
    assert.ok(round4Text.includes(round2Marker), 'round 4 exposes round 2 summary');
    assert.ok(round4Text.includes(round3Marker), 'round 4 exposes round 3 summary');
    assert.ok(!round4Text.includes(round1Marker), 'round 4 drops older round 1 summary');

    const altItem = await callTool(ctx, assert, INGEST_TOOL, { round: 3, summary: makeSummary(round3AltMarker) });
    assert.equal(altItem.isError, false, altItem.error?.message);
    const alt = altItem.value;
    assert.equal(alt?.ok, true, 'duplicate round 3 ingest ok');
    assert.ok(Array.isArray(alt?.storedRounds), 'duplicate payload storedRounds array');
    assert.ok(Array.isArray(alt?.visibleRounds), 'duplicate payload visibleRounds array');
    assert.deepEqual([...alt.storedRounds], [2, 3], 'duplicate round does not add an entry');
    assert.equal(alt?.nextRound, 4, 'duplicate round keeps next round 4');
    assert.deepEqual([...alt.visibleRounds], [2, 3], 'duplicate round keeps visible rounds 2 and 3');

    const dupText = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(windowRoundFromText(dupText), 4, 'window stays at round 4 after overwrite');
    assert.ok(dupText.includes('visible summaries: 2'), 'deduplicated queue still exposes two summaries');
    assert.ok(dupText.includes(round2Marker), 'round 2 summary remains visible');
    assert.ok(dupText.includes(round3AltMarker), 'overwritten round 3 summary is visible');
    assert.ok(!dupText.includes(round3Marker), 'superseded round 3 summary is gone');
    assert.ok(!dupText.includes(round1Marker), 'round 1 summary still excluded');

    const badItem = await callTool(ctx, assert, INGEST_TOOL, { round: 0, summary: makeSummary(badMarker) });
    assert.equal(badItem.isError, true, 'non-positive round is rejected');
    assert.ok(badItem.error, 'rejection carries an error');

    const afterBadText = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(windowRoundFromText(afterBadText), 4, 'rejected call leaves window at round 4');
    assert.ok(afterBadText.includes(round3AltMarker), 'rejected call preserves stored round 3 summary');
    assert.ok(!afterBadText.includes(badMarker), 'rejected call does not store summary');
    assert.ok(!afterBadText.includes(round1Marker), 'rejected call does not widen the window');

    const finalReset = await callTool(ctx, assert, RESET_TOOL, {});
    assert.equal(finalReset.isError, false, finalReset.error?.message);
    assert.equal(finalReset.value?.ok, true, 'reset succeeds');
    const afterResetText = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(windowRoundFromText(afterResetText), null, 'reset removes the specialist window');
    assert.ok(!afterResetText.includes(round3AltMarker), 'reset clears exposed summaries');
  } finally {
    try {
      await callTool(ctx, assert, RESET_TOOL, {});
    } catch (error) {
      // Best-effort cleanup only.
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const unique = globalThis.crypto.randomUUID();
  const base = 'RCWC_INT_' + unique;
  const round1Marker = base + '_R1';
  const round2Marker = base + '_R2';
  const round3Marker = base + '_R3';

  const result = await runTask({
    prompt: '按轮次写入 Lead Physician 的六类摘要，并核对下一轮专科所见的 Residual Context 窗口，最后给出简短确认。',
    responses: [
      { tool: RESET_TOOL, arguments: {} },
      { tool: INGEST_TOOL, arguments: { round: 1, summary: makeSummary(round1Marker) } },
      { tool: INGEST_TOOL, arguments: { round: 2, summary: makeSummary(round2Marker) } },
      { tool: INGEST_TOOL, arguments: { round: 3, summary: makeSummary(round3Marker) } },
      '简短完成确认'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask returns requests array');
  assert.ok(result.requests.length >= 5, 'runTask follows reset plus three ingests plus final response');
  assert.ok(Array.isArray(result.events), 'runTask returns events array');

  const resetCall = result.events.find((event) => event.type === 'tool/call' && event.data?.name === RESET_TOOL);
  assert.ok(resetCall?.data?.callId, 'reset tool call recorded');
  const resetMessage = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === resetCall.data.callId)?.data?.message;
  assert.ok(resetMessage, 'reset tool result recorded');
  assert.notEqual(resetMessage.isError, true, 'reset tool result not error');
  assert.equal(decodeToolPayload(resetMessage.content)?.ok, true, 'reset payload ok');

  const ingestCalls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === INGEST_TOOL);
  assert.equal(ingestCalls.length, 3, 'three ingest tool calls recorded');
  const expectations = [
    { round: 1, stored: [1], nextRound: 2, visible: [1] },
    { round: 2, stored: [1, 2], nextRound: 3, visible: [1, 2] },
    { round: 3, stored: [2, 3], nextRound: 4, visible: [2, 3] }
  ];
  for (let index = 0; index < ingestCalls.length; index += 1) {
    const call = ingestCalls[index];
    assert.ok(call?.data?.callId, 'ingest callId recorded');
    const message = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'ingest tool result matched by callId');
    assert.notEqual(message.isError, true, 'ingest tool result not error');
    const payload = decodeToolPayload(message.content);
    const expected = expectations[index];
    assert.equal(payload?.ok, true, 'ingest payload ok');
    assert.equal(payload?.round, expected.round, 'ingest payload echoes stored round');
    assert.ok(Array.isArray(payload?.storedRounds), 'payload storedRounds array');
    assert.deepEqual([...payload.storedRounds], expected.stored, 'residual queue keeps expected rounds');
    assert.equal(payload?.nextRound, expected.nextRound, 'next round matches queue');
    assert.ok(Array.isArray(payload?.visibleRounds), 'payload visibleRounds array');
    assert.deepEqual([...payload.visibleRounds], expected.visible, 'visible window matches two-round rule');
  }

  const windowEntries = collectWindowEntries(result.requests);
  const windowRounds = [];
  for (const entry of windowEntries) {
    const round = windowRoundFromText(entry);
    if (round !== null) windowRounds.push(round);
  }
  assert.ok(windowEntries.length >= 3, 'later specialist requests expose residual window');
  assert.ok(windowRounds.includes(2), 'round 2 window appears in real task requests');
  assert.ok(windowRounds.includes(3), 'round 3 window appears in real task requests');
  assert.ok(windowRounds.includes(4), 'round 4 window appears in real task requests');

  const round2Entries = windowEntries.filter((entry) => windowRoundFromText(entry) === 2);
  assert.ok(round2Entries.length >= 1, 'round 2 window entry found');
  for (const entry of round2Entries) {
    assert.ok(entry.includes('visible summaries: 1'), 'round 2 request shows one summary');
    assert.ok(entry.includes(round1Marker), 'round 2 request shows round 1 summary');
    assert.ok(!entry.includes(round2Marker), 'round 2 request excludes round 2 summary');
    assert.ok(!entry.includes(round3Marker), 'round 2 request excludes round 3 summary');
  }

  const round3Entries = windowEntries.filter((entry) => windowRoundFromText(entry) === 3);
  assert.ok(round3Entries.length >= 1, 'round 3 window entry found');
  for (const entry of round3Entries) {
    assert.ok(entry.includes('visible summaries: 2'), 'round 3 request shows two summaries');
    assert.ok(entry.includes(round1Marker), 'round 3 request shows round 1 summary');
    assert.ok(entry.includes(round2Marker), 'round 3 request shows round 2 summary');
    assert.ok(!entry.includes(round3Marker), 'round 3 request excludes round 3 summary');
  }

  const round4Entries = windowEntries.filter((entry) => windowRoundFromText(entry) === 4);
  assert.ok(round4Entries.length >= 1, 'round 4 window entry found');
  for (const entry of round4Entries) {
    assert.ok(entry.includes('visible summaries: 2'), 'round 4 request shows two summaries');
    assert.ok(entry.includes(round2Marker), 'round 4 request shows round 2 summary');
    assert.ok(entry.includes(round3Marker), 'round 4 request shows round 3 summary');
    assert.ok(!entry.includes(round1Marker), 'round 4 request excludes older round 1 summary');
  }
}
