export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  function gatherText(value, seen = new Set(), depth = 0) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value) + ' ';
    if (depth > 8 || value === null || typeof value !== 'object') return '';
    if (seen.has(value)) return '';
    seen.add(value);
    if (Array.isArray(value)) {
      let out = '';
      for (const item of value) out += gatherText(item, seen, depth + 1);
      return out;
    }
    let out = '';
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (typeof child !== 'function') out += gatherText(child, seen, depth + 1);
    }
    return out;
  }

  async function executeTool(toolName, callId, fragmentText) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({ fragment: fragmentText }) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch should return results');
    const hit = batch.results.find(result => result.callId === callId);
    assert.ok(hit, 'tool result should exist for call id');
    return hit.result;
  }

  const token = globalThis.crypto.randomUUID();
  const toolName = 'medctx_phisafe_load_fragment';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tools.definitions() must return an array');
  const definition = definitions.find(item => item && (item.name === toolName || (item.function && item.function.name === toolName)));
  assert.ok(definition, 'expected registered tool: ' + toolName);

  const rawId = 'PT-' + token;
  const rawName = 'NAME-' + token;
  const rawDate = '2026-02-14-' + token;
  const rawNote = 'Clinical-Note-' + token;
  const fragmentText = JSON.stringify({
    PatientID: rawId,
    PatientName: rawName,
    StudyDate: rawDate,
    ClinicalNote: rawNote
  });

  try {
    const callId = 'load-' + token;
    const positive = await executeTool(toolName, callId, fragmentText);
    assert.equal(positive.isError, false, positive.error?.message);
    assert.equal(positive.value.ok, true);
    assert.equal(positive.value.stored, true);
    assert.equal(positive.value.level, 'patient');
    assert.equal(positive.value.recordCount, 1);
    assert.equal(positive.value.dropped, 1);

    const assembled = await ctx.systemPrompt.assemble({});
    const assembledText = gatherText(assembled);
    assert.ok(assembledText.includes('medctx-phisafe L2 sanitized research context'));
    assert.ok(assembledText.includes('ANONYMIZED'));
    assert.ok(assembledText.includes('REDACTED'));
    // Reference implementation truncates the PatientID hash to 16 hex characters.
    const idMatch = assembledText.match(/"PatientID"\s*:\s*"([0-9a-fA-F]{16})"/);
    assert.ok(idMatch, 'sanitized PatientID should be a 16-character hex hash');
    const hashedId = idMatch[1];
    assert.notEqual(hashedId, rawId);
    assert.ok(!assembledText.includes(rawId));
    assert.ok(!assembledText.includes(rawName));
    assert.ok(!assembledText.includes(rawDate));
    assert.ok(!assembledText.includes(rawNote));
    assert.ok(!assembledText.includes('ClinicalNote'));

    const badFreeId = 'free-' + token;
    const badFree = await executeTool(toolName, badFreeId, rawNote);
    assert.equal(badFree.isError, false, badFree.error?.message);
    assert.equal(badFree.value.ok, false);
    assert.equal(badFree.value.reason, 'unstructured_text_rejected');
    assert.equal(badFree.value.stored, false);

    const afterBadFree = gatherText(await ctx.systemPrompt.assemble({}));
    assert.ok(!afterBadFree.includes(rawNote));
    assert.ok(!afterBadFree.includes('medctx-phisafe L2 sanitized research context'));

    const badJsonId = 'json-' + token;
    const badJson = await executeTool(toolName, badJsonId, '{ PatientID: ' + JSON.stringify(rawId) + ' }');
    assert.equal(badJson.isError, false, badJson.error?.message);
    assert.equal(badJson.value.ok, false);
    assert.equal(badJson.value.reason, 'invalid_json');
    assert.equal(badJson.value.stored, false);

    const emptyId = 'empty-' + token;
    const empty = await executeTool(toolName, emptyId, '   ');
    assert.equal(empty.isError, false, empty.error?.message);
    assert.equal(empty.value.ok, false);
    assert.equal(empty.value.reason, 'empty_fragment');
    assert.equal(empty.value.stored, false);
  } finally {
    try {
      await executeTool(toolName, 'cleanup-' + token, JSON.stringify({ medctx_cleanup: token }));
    } catch (error) {
      void error;
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  function gatherText(value, seen = new Set(), depth = 0) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value) + ' ';
    if (depth > 8 || value === null || typeof value !== 'object') return '';
    if (seen.has(value)) return '';
    seen.add(value);
    if (Array.isArray(value)) {
      let out = '';
      for (const item of value) out += gatherText(item, seen, depth + 1);
      return out;
    }
    let out = '';
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (typeof child !== 'function') out += gatherText(child, seen, depth + 1);
    }
    return out;
  }

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try {
        return JSON.parse(raw[0].text);
      } catch (error) {
        void error;
        return raw;
      }
    }
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch (error) {
        void error;
        return raw;
      }
    }
    if (raw && typeof raw.content === 'string') {
      try {
        return JSON.parse(raw.content);
      } catch (error) {
        void error;
        return raw;
      }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try {
        return JSON.parse(raw.content[0].text);
      } catch (error) {
        void error;
        return raw;
      }
    }
    return raw;
  }

  function collectSystemText(request) {
    if (request === null || typeof request !== 'object') return '';
    let text = '';
    const messages = Array.isArray(request.messages) ? request.messages : [];
    for (const message of messages) {
      if (message && (message.role === 'system' || message.role === 'developer')) {
        text += ' ' + gatherText(message);
      }
    }
    if (text.trim().length === 0) {
      if (typeof request.system === 'string') text += ' ' + request.system;
      if (typeof request.systemPrompt === 'string') text += ' ' + request.systemPrompt;
      else if (request.systemPrompt) text += ' ' + gatherText(request.systemPrompt);
    }
    return text;
  }

  const token = globalThis.crypto.randomUUID();
  const toolName = 'medctx_phisafe_load_fragment';
  const rawId = 'PT-' + token;
  const rawName = 'NAME-' + token;
  const rawDate = '2026-02-14-' + token;
  const rawNote = 'Clinical-Note-' + token;
  const fragmentText = JSON.stringify({
    PatientID: rawId,
    PatientName: rawName,
    StudyDate: rawDate,
    ClinicalNote: rawNote
  });

  const result = await runTask({
    prompt: 'Load the research fragment through ' + toolName + ' and then confirm completion.',
    responses: [
      { tool: toolName, arguments: { fragment: fragmentText } },
      'Confirmed.'
    ]
  });

  assert.ok(Array.isArray(result.requests), 'runTask should return requests');
  assert.ok(result.requests.length >= 2, 'tool round should produce at least two model requests');

  const call = result.events.find(event => event.type === 'tool/call' && event.data.name === toolName);
  assert.ok(call?.data?.callId, 'tool call event should include callId');

  const message = result.events
    .find(event => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool result event should match callId');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool result payload should be an object');
  assert.equal(payload.ok, true);
  assert.equal(payload.stored, true);
  assert.equal(payload.level, 'patient');
  assert.equal(payload.recordCount, 1);
  assert.equal(payload.dropped, 1);

  const lastRequest = result.requests[result.requests.length - 1];
  const contextText = collectSystemText(lastRequest);
  assert.ok(contextText.includes('medctx-phisafe L2 sanitized research context'));
  assert.ok(contextText.includes('ANONYMIZED'));
  assert.ok(contextText.includes('REDACTED'));
  // Reference implementation truncates the PatientID hash to 16 hex characters.
  const idMatch = contextText.match(/"PatientID"\s*:\s*"([0-9a-fA-F]{16})"/);
  assert.ok(idMatch, 'sanitized PatientID should be a 16-character hex hash');
  assert.notEqual(idMatch[1], rawId);
  assert.ok(!contextText.includes(rawId));
  assert.ok(!contextText.includes(rawName));
  assert.ok(!contextText.includes(rawDate));
  assert.ok(!contextText.includes(rawNote));
  assert.ok(!contextText.includes('ClinicalNote'));
}
