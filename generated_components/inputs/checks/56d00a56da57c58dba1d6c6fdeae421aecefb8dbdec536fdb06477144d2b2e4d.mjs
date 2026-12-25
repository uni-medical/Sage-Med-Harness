function collectStrings(value, out, depth) {
  if (depth > 8 || value == null) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) {
      collectStrings(value[key], out, depth + 1);
    }
  }
}

function assembledText(assembled) {
  const out = [];
  collectStrings(assembled?.sections, out, 0);
  collectStrings(assembled?.contexts, out, 0);
  return out.join('\n');
}

async function executeTool(ctx, assert, callId, toolName, args) {
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }
    ],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, `tool result not found for ${callId}`);
  const item = hit.result;
  assert.ok(item, `tool result item missing for ${callId}`);
  return item;
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (_error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (_error) {
      return raw;
    }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const uniqueId = `ctxmemory-runtime-${globalThis.crypto.randomUUID()}`;
    const toolName = 'ctxmemory-record';
    const evidenceContent = `accepted-derived-content-${uniqueId}`;
    const evidenceSource = `evidence-source-${uniqueId}`;
    const evidenceDerivation = `evidence-derivation-${uniqueId}`;
    const evidenceAvailability = `available-${uniqueId}`;
    const predictionContent = `prediction-content-${uniqueId}`;

    const baselineAssembled = await ctx.systemPrompt.assemble({});
    const baselineText = assembledText(baselineAssembled);
    assert.ok(
      !baselineText.includes(evidenceContent),
      'baseline context must not contain the new evidence before recording'
    );

    // Section 2.3.1: accepted derived evidence enters the history and can enrich later Context with metadata.
    const derivedCallId = `${uniqueId}-derived`;
    const derivedItem = await executeTool(ctx, assert, derivedCallId, toolName, {
      role: 'derived_evidence',
      content: evidenceContent,
      source: evidenceSource,
      observedAt: '2026-01-01T00:00:00Z',
      recordedAt: '2026-01-01T00:01:00Z',
      derivation: evidenceDerivation,
      availability: evidenceAvailability,
      accepted: true
    });
    assert.equal(derivedItem.isError, false, derivedItem.error?.message);
    const derivedPayload = derivedItem.value;
    assert.equal(derivedPayload.status, 'stored_in_history');
    assert.equal(derivedPayload.insertedAsEvent, true);
    assert.equal(derivedPayload.role, 'derived_evidence');

    const afterEvidenceAssembled = await ctx.systemPrompt.assemble({});
    const afterEvidenceText = assembledText(afterEvidenceAssembled);
    assert.ok(afterEvidenceText.includes(evidenceContent), 'accepted derived evidence must appear in assembled Context');
    assert.ok(afterEvidenceText.includes('role=derived_evidence'), 'derived role must be rendered');
    assert.ok(afterEvidenceText.includes(evidenceSource), 'evidence source must be preserved');
    assert.ok(afterEvidenceText.includes('observedAt=2026-01-01T00:00:00Z'), 'observedAt must be preserved');
    assert.ok(afterEvidenceText.includes('recordedAt=2026-01-01T00:01:00Z'), 'recordedAt must be preserved');
    assert.ok(afterEvidenceText.includes(evidenceDerivation), 'derivation must be preserved');
    assert.ok(afterEvidenceText.includes(`availability=${evidenceAvailability}`), 'availability must be preserved');
    assert.ok(afterEvidenceText.includes('accepted=true'), 'accepted flag must be preserved');

    // Section 2.3.1: a prediction is a task output, not an event that has occurred.
    const predictionCallId = `${uniqueId}-prediction`;
    const predictionItem = await executeTool(ctx, assert, predictionCallId, toolName, {
      role: 'task_output',
      content: predictionContent,
      source: `task-source-${uniqueId}`,
      recordedAt: '2026-01-01T00:02:00Z',
      isPrediction: true
    });
    assert.equal(predictionItem.isError, false, predictionItem.error?.message);
    const predictionPayload = predictionItem.value;
    assert.equal(predictionPayload.status, 'stored_task_output');
    assert.equal(predictionPayload.insertedAsEvent, false);
    assert.equal(predictionPayload.isPrediction, true);
    assert.equal(predictionPayload.role, 'task_output');

    const afterPredictionAssembled = await ctx.systemPrompt.assemble({});
    const afterPredictionText = assembledText(afterPredictionAssembled);
    assert.ok(
      !afterPredictionText.includes(predictionContent),
      'prediction must not be injected into assembled Context'
    );
    assert.ok(
      afterPredictionText.includes(evidenceContent),
      'previously accepted evidence must remain in assembled Context'
    );

    // Section 2.3.1: reuse is subject to the applicable evidence policy; unaccepted derived evidence must not enter history.
    const unacceptedContent = `unaccepted-derived-content-${uniqueId}`;
    const unacceptedCallId = `${uniqueId}-unaccepted`;
    const unacceptedItem = await executeTool(ctx, assert, unacceptedCallId, toolName, {
      role: 'derived_evidence',
      content: unacceptedContent,
      source: `unaccepted-source-${uniqueId}`,
      observedAt: '2026-01-01T00:03:00Z',
      recordedAt: '2026-01-01T00:04:00Z',
      derivation: `unaccepted-derivation-${uniqueId}`,
      availability: `unavailable-${uniqueId}`,
      accepted: false
    });
    assert.equal(unacceptedItem.isError, false, unacceptedItem.error?.message);
    assert.equal(unacceptedItem.value.status, 'not_accepted');
    assert.equal(unacceptedItem.value.insertedAsEvent, false);
    const afterUnacceptedText = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(
      !afterUnacceptedText.includes(unacceptedContent),
      'unaccepted derived evidence must not appear in Context'
    );

    // Boundary/rejection path: malformed derived evidence is rejected without changing Context.
    const invalidContent = `invalid-derived-content-${uniqueId}`;
    const invalidCallId = `${uniqueId}-invalid`;
    const invalidItem = await executeTool(ctx, assert, invalidCallId, toolName, {
      role: 'derived_evidence',
      content: invalidContent,
      source: `invalid-source-${uniqueId}`,
      observedAt: '2026-01-01T00:05:00Z',
      recordedAt: '2026-01-01T00:06:00Z',
      derivation: '',
      availability: `available-${uniqueId}`,
      accepted: true
    });
    assert.equal(invalidItem.isError, false, invalidItem.error?.message);
    assert.equal(invalidItem.value.status, 'rejected');
    assert.equal(invalidItem.value.reason, 'missing_derivation');
    const afterInvalidText = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(
      !afterInvalidText.includes(invalidContent),
      'rejected evidence must not change Context'
    );
    assert.ok(
      afterInvalidText.includes(evidenceContent),
      'accepted evidence must remain after rejected input'
    );
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const uniqueId = `ctxmemory-integration-${globalThis.crypto.randomUUID()}`;
    const toolName = 'ctxmemory-record';
    const evidenceContent = `integration-derived-content-${uniqueId}`;
    const evidenceSource = `integration-source-${uniqueId}`;
    const evidenceDerivation = `integration-derivation-${uniqueId}`;
    const evidenceAvailability = `integration-available-${uniqueId}`;

    const result = await runTask({
      prompt: `请调用工具记录一条已接受的派生证据，并在完成后简短确认。标识：${uniqueId}`,
      responses: [
        {
          tool: toolName,
          arguments: {
            role: 'derived_evidence',
            content: evidenceContent,
            source: evidenceSource,
            observedAt: '2026-01-01T00:00:00Z',
            recordedAt: '2026-01-01T00:01:00Z',
            derivation: evidenceDerivation,
            availability: evidenceAvailability,
            accepted: true
          }
        },
        '记录完成。'
      ]
    });

    assert.ok(result, 'runTask result is missing');
    assert.ok(Array.isArray(result.requests), 'runTask requests must be an array');
    assert.ok(Array.isArray(result.events), 'runTask events must be an array');
    assert.ok(result.requests.length >= 2, 'expected a tool-call request and a follow-up request');

    const toolCalls = result.events.filter(
      (event) => event.type === 'tool/call' && event.data?.name === toolName
    );
    assert.ok(toolCalls.length >= 1, 'registered tool call event not found');
    const call = toolCalls[0];
    assert.ok(call?.data?.callId, 'tool call event has no callId');
    const message = result.events.find(
      (event) =>
        event.type === 'tool/result' &&
        event.data?.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'tool result event not found for callId');
    assert.notEqual(message.isError, true);
    const payload = decodeToolPayload(message.content);
    assert.equal(payload.status, 'stored_in_history');
    assert.equal(payload.insertedAsEvent, true);
    assert.equal(payload.role, 'derived_evidence');

    const requestTexts = result.requests.map((request) => {
      const out = [];
      collectStrings(request?.messages, out, 0);
      return out.join('\n');
    });
    const sectionHeader = '[ctxmemory-evidence-history]';
    assert.ok(
      requestTexts.some((text) => text.includes(sectionHeader)),
      'dynamic context-memory section was not assembled into the real agent turn'
    );
    assert.ok(
      requestTexts.some(
        (text) =>
          text.includes(sectionHeader) &&
          text.includes(evidenceContent) &&
          text.includes(evidenceDerivation) &&
          text.includes(`availability=${evidenceAvailability}`)
      ),
      'accepted derived evidence metadata was not visible in assembled agent Context'
    );
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
