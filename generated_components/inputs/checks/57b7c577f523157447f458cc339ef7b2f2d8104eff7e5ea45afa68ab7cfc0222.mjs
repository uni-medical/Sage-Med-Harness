const TOOL = 'eventMemoryDedupRead';

function collectText(value) {
  const parts = [];
  const seen = new Set();
  function visit(item) {
    if (typeof item === 'string') {
      parts.push(item);
      return;
    }
    if (!item || typeof item !== 'object') return;
    if (seen.has(item)) return;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    for (const key of Object.keys(item)) visit(item[key]);
  }
  visit(value);
  return parts.join('\n');
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (e) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (e) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (e) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (e) { return raw; }
  }
  return raw;
}

async function callTool(ctx, assert, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: TOOL, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool execute should return results');
  const hit = batch.results.find(function (r) { return r && r.callId === callId; });
  assert.ok(hit, 'tool result should exist for ' + callId);
  const item = hit.result;
  assert.ok(item && typeof item === 'object', 'tool result item should exist');
  assert.equal(item.isError, false, item.error ? item.error.message : 'tool execution error');
  assert.ok(item.value && typeof item.value === 'object', 'tool should return a business object');
  return item.value;
}

function collectToolPayloads(events, toolName, assert) {
  const calls = events.filter(function (e) {
    return e && e.type === 'tool/call' && e.data && e.data.name === toolName;
  });
  const payloads = [];
  for (const call of calls) {
    const callId = call.data.callId;
    assert.ok(callId, 'tool call should have callId');
    const resultEvent = events.find(function (e) {
      return e && e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callId;
    });
    assert.ok(resultEvent, 'tool result should be correlated for ' + callId);
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, 'tool result should not be a protocol error');
    payloads.push(decodeToolPayload(message.content));
  }
  return payloads;
}

function eventLine(event) {
  return '- content=' + JSON.stringify(event.content) + ' timestamp=' + JSON.stringify(event.timestamp);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() should return an array');
  assert.ok(definitions.some(function (d) {
    return d === TOOL || (d && (d.name === TOOL || d.toolName === TOOL || (d.function && d.function.name === TOOL)));
  }), 'eventMemoryDedupRead should be registered');

  const tag = globalThis.crypto.randomUUID();
  const a = { content: 'abstract-alpha-' + tag, timestamp: '2020-01-01T00:00:00Z' };
  const b = { content: 'abstract-beta-' + tag, timestamp: '2020-01-02T00:00:00Z' };
  const c = { content: 'abstract-gamma-' + tag, timestamp: '2020-01-03T00:00:00Z' };
  const d = { content: 'abstract-delta-' + tag, timestamp: '2020-01-04T00:00:00Z' };
  const summary = 'synthetic cumulative summary S_C ' + tag;

  try {
    const missingScope = await callTool(ctx, assert, { action: 'record', events: [a] });
    assert.equal(missingScope.ok, false);
    assert.equal(missingScope.reason, 'missing-config');
    assert.ok(Array.isArray(missingScope.missing) && missingScope.missing.includes('dedupScope'));
    assert.equal(missingScope.memory.length, 0);

    const scopeOnly = await callTool(ctx, assert, { action: 'configure', enabled: true, dedup: true, dedupScope: 'window' });
    assert.equal(scopeOnly.ok, true);
    const missingK = await callTool(ctx, assert, { action: 'record', events: [a] });
    assert.equal(missingK.ok, false);
    assert.equal(missingK.reason, 'missing-config');
    assert.ok(Array.isArray(missingK.missing) && missingK.missing.includes('k'));
    assert.equal(missingK.memory.length, 0);

    const missingText = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(missingText.includes('[eventMemoryDedupRead step context]'));
    assert.ok(missingText.includes('Configuration missing or invalid: k.'));
    assert.equal(missingText.includes(a.content), false);

    const configured = await callTool(ctx, assert, { action: 'configure', enabled: true, dedup: true, k: 2, dedupScope: 'full' });
    assert.equal(configured.ok, true);
    const reset1 = await callTool(ctx, assert, { action: 'reset' });
    assert.equal(reset1.ok, true);
    assert.equal(reset1.memory.length, 0);

    const recA = await callTool(ctx, assert, { action: 'record', events: [a, b] });
    assert.equal(recA.ok, true);
    assert.deepEqual(recA.recorded, [a, b]);
    assert.deepEqual(recA.skipped, []);
    assert.deepEqual(recA.memory, [a, b]);
    assert.equal(recA.recorded[0].timestamp, a.timestamp);

    const stepText1 = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(stepText1.includes('[eventMemoryDedupRead step context]'));
    assert.ok(stepText1.includes('Recent event memory M (last k=2, window=2, total=2)'));
    assert.ok(stepText1.includes(eventLine(a)));
    assert.ok(stepText1.includes(eventLine(b)));
    assert.ok(stepText1.includes('Deduplication instruction'));

    const recB = await callTool(ctx, assert, { action: 'record', events: [b, c] });
    assert.equal(recB.ok, true);
    assert.deepEqual(recB.recorded, [c]);
    assert.deepEqual(recB.skipped, [b]);
    assert.deepEqual(recB.memory, [a, b, c]);

    const stepText2 = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(stepText2.includes('Recent event memory M (last k=2, window=2, total=3)'));
    assert.ok(stepText2.includes(eventLine(b)));
    assert.ok(stepText2.includes(eventLine(c)));
    assert.equal(stepText2.includes(eventLine(a)), false);
    assert.ok(stepText2.includes('Deduplication instruction'));

    const fin = await callTool(ctx, assert, { action: 'finalize', summary: summary });
    assert.equal(fin.ok, true);
    assert.equal(fin.phase, 'final');
    assert.deepEqual(fin.memory, [a, b, c]);

    const finalText = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(finalText.includes('[eventMemoryDedupRead final context]'));
    assert.ok(finalText.includes('Complete event memory M (3 entries):'));
    assert.ok(finalText.includes(eventLine(a)));
    assert.ok(finalText.includes(eventLine(b)));
    assert.ok(finalText.includes(eventLine(c)));
    assert.ok(finalText.includes('--- Cumulativ summary S_C begin ---'));
    assert.ok(finalText.includes(summary));
    assert.ok(finalText.includes('--- Cumulativ summary S_C end ---'));
    assert.equal(finalText.includes('Deduplication instruction'), false);

    await callTool(ctx, assert, { action: 'configure', enabled: false });
    const disabledRec = await callTool(ctx, assert, { action: 'record', events: [d] });
    assert.equal(disabledRec.ok, false);
    assert.equal(disabledRec.reason, 'disabled');
    assert.deepEqual(disabledRec.recorded, []);
    assert.equal(disabledRec.memory.length, 3);
    const disabledFinal = await callTool(ctx, assert, { action: 'finalize', summary: summary + '-disabled' });
    assert.equal(disabledFinal.ok, false);
    assert.equal(disabledFinal.reason, 'disabled');

    const disabledText = collectText(await ctx.systemPrompt.assemble({}));
    assert.equal(disabledText.includes('[eventMemoryDedupRead'), false);
    assert.equal(disabledText.includes(a.content), false);
    assert.equal(disabledText.includes(summary), false);
    assert.equal(disabledText.includes('Deduplication instruction'), false);

    const enabledAgain = await callTool(ctx, assert, { action: 'configure', enabled: true });
    assert.equal(enabledAgain.ok, true);
    assert.equal(enabledAgain.memory.length, 3);
    assert.equal(enabledAgain.memory.some(function (e) { return e.content === d.content; }), false);

    const offCfg = await callTool(ctx, assert, { action: 'configure', enabled: true, dedup: false, k: 2, dedupScope: 'full' });
    assert.equal(offCfg.ok, true);
    await callTool(ctx, assert, { action: 'reset' });
    const offRec1 = await callTool(ctx, assert, { action: 'record', events: [a] });
    const offRec2 = await callTool(ctx, assert, { action: 'record', events: [a] });
    assert.equal(offRec1.ok, true);
    assert.equal(offRec2.ok, true);
    assert.deepEqual(offRec2.recorded, [a]);
    assert.deepEqual(offRec2.skipped, []);
    assert.deepEqual(offRec2.memory, [a, a]);
    const offText = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(offText.includes('Recent event memory M (last k=2, window=2, total=2)'));
    assert.ok(offText.includes('Deduplication rule is disabled; duplicate candidates are appended.'));

    const fullCfg = await callTool(ctx, assert, { action: 'configure', enabled: true, dedup: true, k: 2, dedupScope: 'full' });
    assert.equal(fullCfg.ok, true);
    await callTool(ctx, assert, { action: 'reset' });
    await callTool(ctx, assert, { action: 'record', events: [a, b, c] });
    const fullDup = await callTool(ctx, assert, { action: 'record', events: [a, d] });
    assert.equal(fullDup.ok, true);
    assert.deepEqual(fullDup.recorded, [d]);
    assert.deepEqual(fullDup.skipped, [a]);
    assert.deepEqual(fullDup.memory, [a, b, c, d]);

    const windowCfg = await callTool(ctx, assert, { action: 'configure', enabled: true, dedup: true, k: 2, dedupScope: 'window' });
    assert.equal(windowCfg.ok, true);
    await callTool(ctx, assert, { action: 'reset' });
    await callTool(ctx, assert, { action: 'record', events: [a, b, c] });
    const winDup = await callTool(ctx, assert, { action: 'record', events: [a, d] });
    assert.equal(winDup.ok, true);
    assert.deepEqual(winDup.recorded, [a, d]);
    assert.deepEqual(winDup.skipped, []);
    assert.deepEqual(winDup.memory, [a, b, c, a, d]);

    const winText = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(winText.includes('Recent event memory M (last k=2, window=2, total=5)'));
    assert.ok(winText.includes(eventLine(a)));
    assert.ok(winText.includes(eventLine(d)));
    assert.equal(winText.includes(eventLine(b)), false);
    assert.equal(winText.includes(eventLine(c)), false);

    const invalidEvent = await callTool(ctx, assert, { action: 'record', events: [{ content: '', timestamp: '2020-03-01T00:00:00Z' }] });
    assert.equal(invalidEvent.ok, false);
    assert.equal(invalidEvent.reason, 'invalid-event');
    assert.deepEqual(invalidEvent.recorded, []);
    assert.equal(invalidEvent.memory.length, 5);
  } finally {
    await callTool(ctx, assert, { action: 'configure', enabled: true, dedup: true, k: 2, dedupScope: 'full' });
    await callTool(ctx, assert, { action: 'reset' });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const tag = globalThis.crypto.randomUUID();
  const a = { content: 'abstract-alpha-' + tag, timestamp: '2020-02-01T00:00:00Z' };
  const b = { content: 'abstract-beta-' + tag, timestamp: '2020-02-02T00:00:00Z' };
  const c = { content: 'abstract-gamma-' + tag, timestamp: '2020-02-03T00:00:00Z' };
  const summary = 'synthetic cumulative summary S_C ' + tag;

  const result = await runTask({
    prompt: 'Run the synthetic abstract event memory acceptance sequence.',
    responses: [
      { tool: TOOL, arguments: { action: 'configure', enabled: true, dedup: true, k: 2, dedupScope: 'full' } },
      { tool: TOOL, arguments: { action: 'reset' } },
      { tool: TOOL, arguments: { action: 'record', events: [{ content: '', timestamp: '2020-02-00T00:00:00Z' }] } },
      { tool: TOOL, arguments: { action: 'record', events: [a, b] } },
      { tool: TOOL, arguments: { action: 'record', events: [b, c] } },
      { tool: TOOL, arguments: { action: 'finalize', summary: summary } },
      'Synthetic completion confirmation.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask should return requests');
  assert.ok(Array.isArray(result.events), 'runTask should return events');
  assert.ok(result.requests.length >= 2, 'runTask should produce at least two requests');

  const payloads = collectToolPayloads(result.events, TOOL, assert);
  assert.ok(payloads.length >= 6, 'runTask should execute all six tool calls');

  assert.equal(payloads[0].ok, true);
  assert.equal(payloads[1].ok, true);
  assert.equal(payloads[2].ok, false);
  assert.equal(payloads[2].reason, 'invalid-event');
  assert.equal(payloads[2].memory.length, 0);

  assert.equal(payloads[3].ok, true);
  assert.deepEqual(payloads[3].recorded, [a, b]);
  assert.deepEqual(payloads[3].skipped, []);
  assert.equal(payloads[3].memory.length, 2);

  assert.equal(payloads[4].ok, true);
  assert.deepEqual(payloads[4].recorded, [c]);
  assert.deepEqual(payloads[4].skipped, [b]);
  assert.deepEqual(payloads[4].memory, [a, b, c]);

  assert.equal(payloads[5].ok, true);
  assert.equal(payloads[5].phase, 'final');
  assert.deepEqual(payloads[5].memory, [a, b, c]);

  const lineA = eventLine(a);
  const lineB = eventLine(b);
  const lineC = eventLine(c);
  const requestTexts = result.requests.map(function (r) {
    return collectText(r ? r.messages : '');
  });

  const stepAfterFirst = requestTexts.some(function (text) {
    return text.includes('[eventMemoryDedupRead step context]') &&
      text.includes('Recent event memory M (last k=2, window=2, total=2)') &&
      text.includes(lineA) &&
      text.includes(lineB) &&
      text.includes('Deduplication instruction');
  });
  assert.ok(stepAfterFirst, 'the real request context should expose recent memory and dedup instruction');

  const stepAfterSecond = requestTexts.some(function (text) {
    return text.includes('[eventMemoryDedupRead step context]') &&
      text.includes('Recent event memory M (last k=2, window=2, total=3)') &&
      text.includes(lineB) &&
      text.includes(lineC) &&
      !text.includes(lineA) &&
      text.includes('Deduplication instruction');
  });
  assert.ok(stepAfterSecond, 'the k=2 window should contain only beta and gamma after the second record');

  const finalRequests = requestTexts.filter(function (text) {
    return text.includes('[eventMemoryDedupRead final context]');
  });
  assert.ok(finalRequests.length >= 1, 'the final context should be injected in a real request');
  assert.ok(finalRequests.some(function (text) {
    return text.includes('Complete event memory M (3 entries):') &&
      text.includes(lineA) &&
      text.includes(lineB) &&
      text.includes(lineC) &&
      text.includes('--- Cumulativ summary S_C begin ---') &&
      text.includes(summary) &&
      text.includes('--- Cumulativ summary S_C end ---');
  }), 'the final request should contain full M and cumulative summary S_C');
  assert.ok(finalRequests.every(function (text) {
    return !text.includes('Deduplication instruction');
  }), 'the final request should not carry the step dedup instruction');
}
