function unwrap(raw) {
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

function findTextContaining(value, marker, depth = 0) {
  if (depth > 12) return null;
  if (typeof value === 'string') {
    return value.includes(marker) ? value : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTextContaining(item, marker, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      const found = findTextContaining(value[key], marker, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function isolateAssessmentSection(text) {
  const marker = '[assessment-window-append]';
  const start = text.indexOf(marker);
  if (start < 0) return '';
  const tail = text.slice(start);
  const eventIndex = tail.indexOf('M_event:');
  if (eventIndex < 0) return tail;
  const lineEnd = tail.indexOf(String.fromCharCode(10), eventIndex);
  return lineEnd >= 0 ? tail.slice(0, lineEnd) : tail;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const toolName = 'assessment-window-append';
  const probeId = 'rc-' + globalThis.crypto.randomUUID();
  let sequence = 0;

  const callRaw = async (args) => {
    sequence += 1;
    const callId = probeId + '-call-' + sequence;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result missing for ' + callId);
    return hit.result;
  };
  const callOk = async (args) => {
    const item = await callRaw(args);
    assert.equal(item.isError, false, item.error?.message ?? 'tool call failed');
    assert.ok(item.value && typeof item.value === 'object', 'tool value must be an object');
    return item.value;
  };
  const readPrompt = async () => JSON.stringify(await ctx.systemPrompt.assemble({}));

  const setup = await callOk({ operation: 'configure', kA: 3, enabled: true });
  assert.equal(setup.accepted, true);
  assert.equal(setup.kA, 3);
  assert.equal(setup.enabled, true);
  const baseTraj = setup.trajCount;
  const baseEvent = setup.eventCount;

  const p1 = { id: probeId + '-p1', work: { marker: probeId, value: 10 }, trend: { signal: 1 } };
  const p2 = { id: probeId + '-p2', work: { marker: probeId, value: 11 }, trend: { signal: 3 } };
  const p3 = { id: probeId + '-p3', work: { marker: probeId, value: 12 }, trend: { signal: 2 } };

  const r1 = await callOk({ operation: 'offer-window', window: p1 });
  assert.equal(r1.accepted, true);
  assert.equal(r1.checkpoint, false);
  assert.equal(r1.generated, false);
  const r2 = await callOk({ operation: 'offer-window', window: p2 });
  assert.equal(r2.checkpoint, false);
  assert.equal(r2.generated, false);
  const beforeCheckpoint = await readPrompt();
  assert.equal(beforeCheckpoint.includes(p1.id), false);
  assert.equal(beforeCheckpoint.includes(p2.id), false);

  const r3 = await callOk({ operation: 'offer-window', window: p3 });
  assert.equal(r3.accepted, true);
  assert.equal(r3.checkpoint, true);
  assert.equal(r3.generated, true);
  assert.equal(r3.summary.windowCount, 3);
  assert.deepEqual(r3.summary.windowIds, [p1.id, p2.id, p3.id]);
  assert.equal(r3.summary.fromWindowId, p1.id);
  assert.equal(r3.summary.toWindowId, p3.id);
  // Derived from work 10,11,12 and trend 1,3,2: final summary stats and reversal at p3.
  assert.deepEqual(r3.summary.work.numeric.value, { first: 10, last: 12, min: 10, max: 12, delta: 2, count: 3 });
  assert.deepEqual(r3.summary.trend.numeric.signal, { first: 1, last: 2, min: 1, max: 3, delta: 1, count: 3 });
  assert.equal(Array.isArray(r3.events), true);
  assert.equal(r3.events.length, 1);
  assert.equal(r3.events[0].kind, 'trend-reversal');
  assert.equal(r3.events[0].signal, 'signal');
  assert.equal(r3.events[0].windowId, p3.id);
  assert.equal(r3.events[0].previousValue, 3);
  assert.equal(r3.events[0].value, 2);
  assert.equal(r3.trajCount, baseTraj + 1);
  assert.equal(r3.eventCount, baseEvent + 1);

  const positivePrompt = await readPrompt();
  assert.ok(positivePrompt.includes('M_traj'));
  assert.ok(positivePrompt.includes('M_event'));
  assert.ok(positivePrompt.includes(p1.id));
  assert.ok(positivePrompt.includes(p3.id));
  assert.ok(positivePrompt.includes('trend-reversal'));

  const disabledSetup = await callOk({ operation: 'configure', kA: 3, enabled: false });
  assert.equal(disabledSetup.enabled, false);
  assert.equal(disabledSetup.trajCount, baseTraj + 1);
  assert.equal(disabledSetup.eventCount, baseEvent + 1);

  const d1 = { id: probeId + '-d1', work: { marker: probeId + '-disabled', value: 20 }, trend: { signal: 5 } };
  const d2 = { id: probeId + '-d2', work: { marker: probeId + '-disabled', value: 21 }, trend: { signal: 1 } };
  const d3 = { id: probeId + '-d3', work: { marker: probeId + '-disabled', value: 22 }, trend: { signal: 5 } };
  const dr1 = await callOk({ operation: 'offer-window', window: d1 });
  assert.equal(dr1.checkpoint, false);
  assert.equal(dr1.generated, false);
  const dr2 = await callOk({ operation: 'offer-window', window: d2 });
  assert.equal(dr2.checkpoint, false);
  assert.equal(dr2.generated, false);
  const dr3 = await callOk({ operation: 'offer-window', window: d3 });
  assert.equal(dr3.checkpoint, true);
  assert.equal(dr3.generated, false);
  assert.equal(dr3.reason, 'disabled');

  const disabledPrompt = await readPrompt();
  assert.equal(disabledPrompt.includes(d1.id), false);
  assert.equal(disabledPrompt.includes(d2.id), false);
  assert.equal(disabledPrompt.includes(d3.id), false);
  assert.ok(disabledPrompt.includes(p1.id));
  assert.ok(disabledPrompt.includes(p3.id));

  const enabledAgain = await callOk({ operation: 'set-enabled', enabled: true });
  assert.equal(enabledAgain.enabled, true);

  const n1 = { id: probeId + '-n1', work: { marker: probeId + '-next', value: 30 }, trend: { signal: 1 } };
  const n2 = { id: probeId + '-n2', work: { marker: probeId + '-next', value: 31 }, trend: { signal: 2 } };
  const n3 = { id: probeId + '-n3', work: { marker: probeId + '-next', value: 32 }, trend: { signal: 3 } };
  const nr1 = await callOk({ operation: 'offer-window', window: n1 });
  assert.equal(nr1.checkpoint, false);
  assert.equal(nr1.generated, false);
  const afterN1 = await readPrompt();
  assert.equal(afterN1.includes(n1.id), false);
  const nr2 = await callOk({ operation: 'offer-window', window: n2 });
  assert.equal(nr2.checkpoint, false);
  const nr3 = await callOk({ operation: 'offer-window', window: n3 });
  assert.equal(nr3.checkpoint, true);
  assert.equal(nr3.generated, true);
  assert.deepEqual(nr3.summary.windowIds, [n1.id, n2.id, n3.id]);
  assert.equal(nr3.summary.windowCount, 3);
  assert.equal(nr3.events.length, 0);
  assert.equal(nr3.trajCount, baseTraj + 2);

  const finalPrompt = await readPrompt();
  assert.ok(finalPrompt.includes(n1.id));
  assert.ok(finalPrompt.includes(n3.id));
  assert.ok(finalPrompt.includes(p1.id));
  assert.equal(finalPrompt.includes(d1.id), false);

  const badK = await callRaw({ operation: 'configure', kA: 0, enabled: true });
  assert.equal(badK.isError, true);
  const badWindow = await callRaw({ operation: 'offer-window' });
  assert.equal(badWindow.isError, true);

  const afterInvalid = await readPrompt();
  assert.ok(afterInvalid.includes(n1.id));
  assert.ok(afterInvalid.includes(p1.id));
  assert.equal(afterInvalid.includes(d1.id), false);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const toolName = 'assessment-window-append';
  const probeId = 'it-' + globalThis.crypto.randomUUID();
  const disabledMarker = probeId + '-disabled';
  const p1 = { id: probeId + '-p1', work: { marker: probeId, value: 10 }, trend: { signal: 1 } };
  const p2 = { id: probeId + '-p2', work: { marker: probeId, value: 11 }, trend: { signal: 3 } };
  const p3 = { id: probeId + '-p3', work: { marker: probeId, value: 12 }, trend: { signal: 2 } };
  const d1 = { work: { marker: disabledMarker, value: 20 }, trend: { signal: 5 } };
  const d2 = { work: { marker: disabledMarker, value: 21 }, trend: { signal: 1 } };
  const d3 = { work: { marker: disabledMarker, value: 22 }, trend: { signal: 5 } };

  const result = await runTask({
    prompt: 'Synthetic assessment-window-append verification ' + probeId + '. Follow the scripted tool sequence, then finish.',
    responses: [
      { tool: toolName, arguments: { operation: 'configure', kA: 3, enabled: true } },
      { tool: toolName, arguments: { operation: 'offer-window', window: p1 } },
      { tool: toolName, arguments: { operation: 'offer-window', window: p2 } },
      { tool: toolName, arguments: { operation: 'offer-window', window: p3 } },
      { tool: toolName, arguments: { operation: 'configure', kA: 3, enabled: false } },
      { tool: toolName, arguments: { operation: 'offer-window', window: d1 } },
      { tool: toolName, arguments: { operation: 'offer-window', window: d2 } },
      { tool: toolName, arguments: { operation: 'offer-window', window: d3 } },
      'Synthetic verification completed.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask requests missing');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests');
  assert.ok(Array.isArray(result.events), 'runTask events missing');

  const toolCalls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === toolName);
  assert.equal(toolCalls.length, 8);
  const toolResultEvents = result.events.filter((event) => event.type === 'tool/result');
  const payloads = toolCalls.map((call) => {
    assert.ok(call.data?.callId, 'tool call missing callId');
    const message = toolResultEvents.find((event) => event.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'missing tool result for ' + call.data.callId);
    assert.notEqual(message.isError, true, 'tool execution returned an error');
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'decoded tool result must be an object');
    return payload;
  });

  const firstOfferArgs = JSON.parse(toolCalls[1].data.arguments);
  assert.equal(firstOfferArgs.operation, 'offer-window');
  assert.equal(firstOfferArgs.window.id, p1.id);

  assert.equal(payloads[0].accepted, true);
  assert.equal(payloads[0].kA, 3);
  assert.equal(payloads[0].enabled, true);
  assert.equal(payloads[1].checkpoint, false);
  assert.equal(payloads[1].generated, false);
  assert.equal(payloads[2].checkpoint, false);
  assert.equal(payloads[2].generated, false);

  const positive = payloads[3];
  assert.equal(positive.checkpoint, true);
  assert.equal(positive.generated, true);
  assert.equal(positive.summary.windowCount, 3);
  assert.deepEqual(positive.summary.windowIds, [p1.id, p2.id, p3.id]);
  assert.equal(positive.summary.fromWindowId, p1.id);
  assert.equal(positive.summary.toWindowId, p3.id);
  // Same synthetic 10,11,12 work and 1,3,2 trend series as the direct check.
  assert.deepEqual(positive.summary.work.numeric.value, { first: 10, last: 12, min: 10, max: 12, delta: 2, count: 3 });
  assert.deepEqual(positive.summary.trend.numeric.signal, { first: 1, last: 2, min: 1, max: 3, delta: 1, count: 3 });
  assert.equal(positive.events.length, 1);
  assert.equal(positive.events[0].kind, 'trend-reversal');
  assert.equal(positive.events[0].signal, 'signal');
  assert.equal(positive.events[0].windowId, p3.id);
  assert.equal(positive.events[0].previousValue, 3);
  assert.equal(positive.events[0].value, 2);
  assert.equal(positive.trajCount, payloads[0].trajCount + 1);
  assert.equal(positive.eventCount, payloads[0].eventCount + 1);

  assert.equal(payloads[4].enabled, false);
  assert.equal(payloads[4].trajCount, positive.trajCount);
  assert.equal(payloads[4].eventCount, positive.eventCount);
  assert.equal(payloads[5].checkpoint, false);
  assert.equal(payloads[5].generated, false);
  assert.equal(payloads[6].checkpoint, false);
  assert.equal(payloads[7].checkpoint, true);
  assert.equal(payloads[7].generated, false);
  assert.equal(payloads[7].reason, 'disabled');
  assert.equal(payloads[7].totalWindows, 3);

  const marker = '[assessment-window-append]';
  const firstRequestText = findTextContaining(result.requests[0], marker);
  assert.ok(firstRequestText, 'initial request must include assessment memory section');
  const firstSection = isolateAssessmentSection(firstRequestText);
  assert.equal(firstSection.includes(p1.id), false, 'initial request must not predate the summary');
  const lastRequestText = findTextContaining(result.requests[result.requests.length - 1], marker);
  assert.ok(lastRequestText, 'final request must include assessment memory section');
  const lastSection = isolateAssessmentSection(lastRequestText);
  assert.ok(lastSection.includes('M_traj'));
  assert.ok(lastSection.includes('M_event'));
  assert.ok(lastSection.includes(p1.id), 'final request must expose appended trajectory summary');
  assert.ok(lastSection.includes(p3.id), 'final request must expose summary end boundary');
  assert.ok(lastSection.includes('trend-reversal'), 'final request must expose appended critical event');
  assert.equal(lastSection.includes(disabledMarker), false, 'disabled windows must not enter appended memory');
  assert.equal(lastSection.includes('window-1'), false, 'auto ids from disabled windows must not enter appended memory');
}
