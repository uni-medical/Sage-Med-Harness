// checks.mjs
function collectStrings(value) {
  const parts = [];
  const seen = new Set();
  const walk = (item) => {
    if (typeof item === 'string') {
      parts.push(item);
      return;
    }
    if (!item || typeof item !== 'object') return;
    if (seen.has(item)) return;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const child of item) walk(child);
      return;
    }
    if (item instanceof Map) {
      for (const [key, child] of item.entries()) {
        parts.push(String(key));
        walk(child);
      }
      return;
    }
    for (const key of Object.keys(item)) walk(item[key]);
  };
  walk(value);
  return parts.join(' | ');
}

function decodeToolPayload(raw) {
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

async function executeTool(ctx, assert, toolName, payload) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(payload)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch);
  assert.ok(Array.isArray(batch.results));
  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit, 'missing tool result for ' + toolName);
  assert.ok(hit.result, 'missing result envelope for ' + toolName);
  return hit.result;
}

function findToolPayload(result, assert, toolName) {
  const call = result.events.find((event) =>
    event.type === 'tool/call' && event.data.name === toolName
  );
  assert.ok(call?.data?.callId, 'missing tool call for ' + toolName);
  const message = result.events.find((event) =>
    event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'missing tool result for ' + toolName);
  assert.notEqual(message.isError, true, 'tool result error for ' + toolName);
  return decodeToolPayload(message.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const uid = globalThis.crypto.randomUUID();
    const originalA = 'PHI-ALPHA-' + uid;
    const originalB = 'PHI-BETA-' + uid;
    const surrogateA = 'SYN-ALPHA-' + uid;
    const surrogateB = 'SYN-BETA-' + uid;
    const keep = 'KEEP-' + uid;
    const raw = 'Context ' + originalA + ' and ' + originalB + '.';
    // independent expectation: each supplied PHI id maps to its supplied surrogate
    const expectedInput = 'Context ' + surrogateA + ' and ' + surrogateB + '.';

    const ingested = await executeTool(ctx, assert, 'medctx-memory-pseudonymize', {
      text: raw,
      entities: [
        { id: originalA, surrogate: surrogateA },
        { id: originalB, surrogate: surrogateB }
      ]
    });
    assert.equal(ingested.isError, false, ingested.error?.message);
    assert.ok(ingested.value);
    // two supplied identifiers -> two mapped entries
    assert.equal(ingested.value.text, expectedInput);
    assert.equal(ingested.value.mappedCount, 2);
    const ingestedSerialized = JSON.stringify(ingested.value);
    assert.ok(!ingestedSerialized.includes(originalA), 'tool result must not expose original token');
    assert.ok(!ingestedSerialized.includes(originalB), 'tool result must not expose original token');

    const assembledText = collectStrings(await ctx.systemPrompt.assemble({}));
    assert.ok(assembledText.includes(expectedInput), 'assembled prompt must include pseudonymized context');
    assert.ok(!assembledText.includes(originalA), 'assembled prompt must not expose original token');
    assert.ok(!assembledText.includes(originalB), 'assembled prompt must not expose original token');

    const restoredText = 'Reply ' + surrogateA + ' / ' + surrogateB + ' / ' + keep;
    // independent expectation: reverse mapping restores the two surrogates only
    const expectedRestored = 'Reply ' + originalA + ' / ' + originalB + ' / ' + keep;
    const restored = await executeTool(ctx, assert, 'medctx-memory-restore', {
      text: restoredText
    });
    assert.equal(restored.isError, false, restored.error?.message);
    assert.ok(restored.value);
    assert.equal(restored.value.text, expectedRestored);
    assert.equal(restored.value.replaced, 2);

    const plain = await executeTool(ctx, assert, 'medctx-memory-pseudonymize', {
      text: raw,
      entities: []
    });
    assert.equal(plain.isError, false, plain.error?.message);
    assert.ok(plain.value);
    // no entities supplied -> text unchanged and no mapping added
    assert.equal(plain.value.text, raw);
    assert.equal(plain.value.mappedCount, 0);
    const assembledPlain = collectStrings(await ctx.systemPrompt.assemble({}));
    assert.ok(assembledPlain.includes(raw), 'untriggered input must pass through unchanged');
    assert.ok(assembledPlain.includes(originalA), 'untriggered input must contain original token');
    assert.ok(!assembledPlain.includes(expectedInput), 'assembled prompt must show updated context');

    const restorePassthrough = await executeTool(ctx, assert, 'medctx-memory-restore', {
      text: 'Plain ' + keep
    });
    assert.equal(restorePassthrough.isError, false, restorePassthrough.error?.message);
    assert.ok(restorePassthrough.value);
    // no surrogates present -> text unchanged and zero replacements
    assert.equal(restorePassthrough.value.text, 'Plain ' + keep);
    assert.equal(restorePassthrough.value.replaced, 0);

    const invalid = await executeTool(ctx, assert, 'medctx-memory-pseudonymize', {
      text: raw,
      entities: 'not-an-array'
    });
    assert.equal(invalid.isError, true);
    assert.ok(invalid.error);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const uid = globalThis.crypto.randomUUID();
    const originalA = 'PHI-TURN-A-' + uid;
    const originalB = 'PHI-TURN-B-' + uid;
    const surrogateA = 'SYN-TURN-A-' + uid;
    const surrogateB = 'SYN-TURN-B-' + uid;
    const keep = 'KEEP-TURN-' + uid;
    const raw = 'Context ' + originalA + ' and ' + originalB + '.';
    // independent expectation: supplied identifiers are replaced by supplied surrogates
    const expectedInput = 'Context ' + surrogateA + ' and ' + surrogateB + '.';
    const restoreText = 'Reply ' + surrogateA + ' / ' + surrogateB + ' / ' + keep;
    // independent expectation: surrogates map back only for the two mapped tokens
    const expectedRestored = 'Reply ' + originalA + ' / ' + originalB + ' / ' + keep;

    const result = await runTask({
      prompt: 'Run context memory verification ' + uid + ' and report completion.',
      responses: [
        {
          tool: 'medctx-memory-pseudonymize',
          arguments: {
            text: raw,
            entities: [
              { id: originalA, surrogate: surrogateA },
              { id: originalB, surrogate: surrogateB }
            ]
          }
        },
        {
          tool: 'medctx-memory-restore',
          arguments: { text: restoreText }
        },
        'Context memory check complete ' + uid
      ]
    });
    assert.ok(result);
    assert.ok(Array.isArray(result.requests));
    assert.ok(result.requests.length >= 2, 'expected at least two model requests');
    assert.ok(Array.isArray(result.events));

    const pseudonymized = findToolPayload(result, assert, 'medctx-memory-pseudonymize');
    assert.ok(pseudonymized && typeof pseudonymized === 'object');
    assert.equal(pseudonymized.text, expectedInput);
    assert.equal(pseudonymized.mappedCount, 2);
    assert.ok(!JSON.stringify(pseudonymized).includes(originalA), 'turn tool result must not expose original token');

    const restored = findToolPayload(result, assert, 'medctx-memory-restore');
    assert.ok(restored && typeof restored === 'object');
    assert.equal(restored.text, expectedRestored);
    assert.equal(restored.replaced, 2);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
