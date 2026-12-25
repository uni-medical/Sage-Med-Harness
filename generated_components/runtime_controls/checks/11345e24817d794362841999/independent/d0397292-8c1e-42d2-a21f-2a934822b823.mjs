export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const base = globalThis.crypto.randomUUID();
  const toolName = 'phi-pii-masking.mask-context';
  const data = `subject=SYN-PII-NAME-001; id=SYN-PHI-ID-7788; note=probe-${base}`;
  const rules = [
    { name: 'pii-name', pattern: 'SYN-PII-NAME-[0-9]+', replacement: '[PII]' },
    { name: 'phi-id', pattern: 'SYN-PHI-ID-[0-9]+', replacement: '[PHI]' },
  ];
  const maskedExpected = `subject=[PII]; id=[PHI]; note=probe-${base}`;

  const callTool = async (callId, input) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, `missing tool result for ${callId}`);
    return hit.result;
  };

  try {
    const clear0 = await callTool(`${base}-clear0`, { action: 'clear' });
    assert.equal(clear0.isError, false, clear0.error?.message);
    assert.equal(clear0.value.ok, true);

    let assembled = await ctx.systemPrompt.assemble({});
    let assembledText = JSON.stringify(assembled);
    assert.equal(typeof assembledText, 'string');
    assert.equal(assembledText.includes(data), false, 'fresh default slot must not yet contain the synthetic context');
    assert.equal(assembledText.includes(maskedExpected), false, 'fresh default slot must not yet contain masked context');

    const missingRules = await callTool(`${base}-missing`, { action: 'mask', data, masking: true });
    assert.equal(missingRules.isError, false, missingRules.error?.message);
    assert.equal(missingRules.value.ok, false);
    assert.equal(missingRules.value.reason, 'missing-masking-rules');
    assert.equal(missingRules.value.maskedText, undefined);

    assembled = await ctx.systemPrompt.assemble({});
    assembledText = JSON.stringify(assembled);
    assert.equal(assembledText.includes(data), false, 'rejected call without rules must not write raw context');

    const invalidRule = await callTool(`${base}-invalid`, {
      action: 'mask',
      data,
      rules: [{ name: 'bad', pattern: '(', replacement: 'x' }],
      masking: true,
    });
    assert.equal(invalidRule.isError, false, invalidRule.error?.message);
    assert.equal(invalidRule.value.ok, false);
    assert.equal(invalidRule.value.reason, 'invalid-masking-rule');
    assert.equal(invalidRule.value.maskedText, undefined);

    assembled = await ctx.systemPrompt.assemble({});
    assembledText = JSON.stringify(assembled);
    assert.equal(assembledText.includes(data), false, 'rejected invalid rule must not write raw context');

    const rawControl = await callTool(`${base}-raw-control`, { action: 'mask', data, rules, masking: false });
    assert.equal(rawControl.isError, false, rawControl.error?.message);
    assert.equal(rawControl.value.ok, true);
    assert.equal(rawControl.value.maskedText, data);
    assert.equal(rawControl.value.log.masking, false);
    assert.equal(rawControl.value.log.applied, false);
    assembled = await ctx.systemPrompt.assemble({});
    assembledText = JSON.stringify(assembled);
    assert.equal(assembledText.includes(data), true, 'without masking raw synthetic context must reach agent context');

    const positive = await callTool(`${base}-positive`, { action: 'mask', data, rules, masking: true });
    assert.equal(positive.isError, false, positive.error?.message);
    assert.equal(positive.value.ok, true);
    assert.equal(positive.value.maskedText, maskedExpected);
    assert.equal(positive.value.maskedText.includes('SYN-PII-NAME-001'), false);
    assert.equal(positive.value.maskedText.includes('SYN-PHI-ID-7788'), false);
    assert.equal(positive.value.log.masking, true);
    assert.equal(positive.value.log.applied, true);
    assert.equal(positive.value.log.totalMatches, 2);
    assert.equal(positive.value.log.matchesByRule.length, 2);
    const logText = JSON.stringify(positive.value.log);
    assert.equal(logText.includes('SYN-PII-NAME-001'), false, 'masking log must not contain original PII');
    assert.equal(logText.includes('SYN-PHI-ID-7788'), false, 'masking log must not contain original PHI');

    assembled = await ctx.systemPrompt.assemble({});
    assembledText = JSON.stringify(assembled);
    assert.equal(assembledText.includes(maskedExpected), true, 'masked context must be observable in assembled system prompt');
    assert.equal(assembledText.includes('SYN-PII-NAME-001'), false, 'masked prompt must contain no PII token');
    assert.equal(assembledText.includes('SYN-PHI-ID-7788'), false, 'masked prompt must contain no PHI token');

    const negative = await callTool(`${base}-negative`, { action: 'mask', data, rules, masking: false });
    assert.equal(negative.isError, false, negative.error?.message);
    assert.equal(negative.value.ok, true);
    assert.equal(negative.value.maskedText, data);
    assert.equal(negative.value.log.masking, false);
    assert.equal(negative.value.log.applied, false);
    assert.equal(negative.value.log.totalMatches, 0);

    assembled = await ctx.systemPrompt.assemble({});
    assembledText = JSON.stringify(assembled);
    assert.equal(assembledText.includes(data), true, 'disabled masking must leave raw context observable in assembled prompt');
    assert.equal(assembledText.includes(maskedExpected), false, 'disabled masking must replace the prior masked slot with raw context');

    const cleared = await callTool(`${base}-clear-final`, { action: 'clear' });
    assert.equal(cleared.isError, false, cleared.error?.message);
    assert.equal(cleared.value.ok, true);

    assembled = await ctx.systemPrompt.assemble({});
    assembledText = JSON.stringify(assembled);
    assert.equal(assembledText.includes(data), false, 'clear must remove raw context from prompt');
    assert.equal(assembledText.includes(maskedExpected), false, 'clear must remove masked context from prompt');
  } finally {
    try {
      await callTool(`${base}-cleanup`, { action: 'clear' });
    } catch (_error) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const base = globalThis.crypto.randomUUID();
  const toolName = 'phi-pii-masking.mask-context';
  const data = `subject=SYN-PII-NAME-101; id=SYN-PHI-ID-9090; note=probe-${base}`;
  const rawData = `subject=SYN-PII-NAME-201; id=SYN-PHI-ID-2090; note=probe-${base}`;
  const rules = [
    { name: 'pii-name', pattern: 'SYN-PII-NAME-[0-9]+', replacement: '[PII]' },
    { name: 'phi-id', pattern: 'SYN-PHI-ID-[0-9]+', replacement: '[PHI]' },
  ];
  const maskedExpected = `subject=[PII]; id=[PHI]; note=probe-${base}`;

  function unwrap(raw) {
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

  function requestMessages(req) {
    if (req && Array.isArray(req.messages)) return req.messages;
    if (Array.isArray(req)) return req;
    return [];
  }

  const rawResult = await runTask({
    prompt: 'Use the masking tool with masking disabled to install synthetic context, then confirm completion.',
    responses: [
      { tool: toolName, arguments: { action: 'mask', data: rawData, rules, masking: false } },
      'Context installed without masking and completed.',
    ],
  });
  assert.ok(rawResult && Array.isArray(rawResult.requests) && rawResult.requests.length >= 2, 'negative control must yield initial and follow-up requests');
  const rawMessages = requestMessages(rawResult.requests[rawResult.requests.length - 1]);
  let rawSystemHit = false;
  for (let i = 0; i < rawMessages.length; i += 1) {
    const rawText = JSON.stringify(rawMessages[i]);
    if (rawMessages[i]?.role === 'system' && typeof rawText === 'string' && rawText.includes(rawData)) rawSystemHit = true;
  }
  assert.ok(rawSystemHit, 'without masking raw context must be injected into the model request system prompt');
  const result = await runTask({
    prompt: 'Use the masking tool to install masked synthetic context before continuing, then confirm completion.',
    responses: [
      { tool: toolName, arguments: { action: 'mask', data, rules, masking: true } },
      'Masked synthetic context installed and completed.',
    ],
  });

  assert.ok(result);
  assert.ok(Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(result.requests.length >= 2, 'expected an initial request and a follow-up request after tool execution');
  assert.ok(Array.isArray(result.events), 'runTask must return events');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data?.name === toolName);
  assert.ok(call && call.data?.callId, 'expected masking tool call event');
  const toolResultEvent = result.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId);
  assert.ok(toolResultEvent, 'expected tool result matched by toolCallId');
  const message = toolResultEvent.data?.message;
  assert.ok(message);
  assert.notEqual(message.isError, true, message.error?.message);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object');
  assert.equal(payload.ok, true);
  assert.equal(payload.maskedText, maskedExpected);
  assert.equal(payload.maskedText.includes('SYN-PII-NAME-101'), false);
  assert.equal(payload.maskedText.includes('SYN-PHI-ID-9090'), false);
  assert.equal(payload.log.masking, true);
  assert.equal(payload.log.applied, true);
  assert.equal(payload.log.totalMatches, 2);
  const contextMessages = requestMessages(result.requests[result.requests.length - 1]);
  let systemHitText = '';
  for (let i = 0; i < contextMessages.length; i += 1) {
    const contextText = JSON.stringify(contextMessages[i]);
    if (contextMessages[i]?.role === 'system' && typeof contextText === 'string' && contextText.includes(maskedExpected)) systemHitText = contextText;
  }
  assert.ok(systemHitText.length > 0, 'masked context must be dynamically injected into the subsequent model request system prompt');
  assert.equal(systemHitText.includes('SYN-PII-NAME-101'), false, 'injected system prompt must not contain PII');
  assert.equal(systemHitText.includes('SYN-PHI-ID-9090'), false, 'injected system prompt must not contain PHI');

  const lastRequest = result.requests[result.requests.length - 1];
  const lastMessages = requestMessages(lastRequest);
  assert.ok(lastMessages.length > 0, 'final model request must contain messages');
  const hitTexts = [];
  for (let i = 0; i < lastMessages.length; i += 1) {
    const text = JSON.stringify(lastMessages[i]);
    if (typeof text === 'string' && text.includes(maskedExpected)) hitTexts.push(text);
  }
  assert.ok(hitTexts.length > 0, 'masked context must be dynamically injected into the subsequent model request');
  for (let i = 0; i < hitTexts.length; i += 1) {
    assert.equal(hitTexts[i].includes('SYN-PII-NAME-101'), false, 'injected context message must not contain PII');
    assert.equal(hitTexts[i].includes('SYN-PHI-ID-9090'), false, 'injected context message must not contain PHI');
  }
}
