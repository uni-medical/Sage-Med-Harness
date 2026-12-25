function assembleText(assembled) {
  return JSON.stringify({
    sections: assembled?.sections ?? [],
    contexts: assembled?.contexts ?? [],
    variables: assembled?.variables ?? []
  });
}

function hasToolDefinition(defs, toolName) {
  if (!Array.isArray(defs)) return false;
  return defs.some(def => {
    if (typeof def === 'string') return def === toolName;
    if (!def || typeof def !== 'object') return false;
    return def.name === toolName || def.toolName === toolName;
  });
}

async function executeTool(ctx, assert, toolName, input, callId) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(input)
    }],
    signal: new AbortController().signal
  });
  const hit = batch?.results?.find(result => result.callId === callId);
  assert.ok(hit, 'missing tool result for ' + toolName);
  const item = hit.result;
  assert.ok(item, 'missing tool result item for ' + toolName);
  return item;
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

function messageContentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      if (part && typeof part.content === 'string') return part.content;
      try {
        return JSON.stringify(part) ?? '';
      } catch (error) {
        return String(part);
      }
    }).join('\n');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    try {
      return JSON.stringify(content) ?? '';
    } catch (error) {
      return String(content);
    }
  }
  return content == null ? '' : String(content);
}

function requestPromptText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  const systemParts = [];
  for (const message of request.messages) {
    if (!message || typeof message !== 'object') continue;
    const role = typeof message.role === 'string' ? message.role.toLowerCase() : '';
    if (role === 'system' || role === 'developer') {
      systemParts.push(messageContentText(message.content));
    }
  }
  if (systemParts.length > 0) return systemParts.join('\n');
  const first = request.messages[0];
  if (first && typeof first === 'object' && !first.toolCallId) {
    return messageContentText(first.content);
  }
  return '';
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();
  const markerA = 'ethos-ctx-finding-a-' + unique;
  const markerB = 'ethos-ctx-finding-b-' + unique;
  const reviewHeader = 'ETHOS review context';

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  for (const toolName of ['ethosCtxMemoryRecordFinding', 'ethosCtxMemoryPrepareReview', 'ethosCtxMemoryClear']) {
    assert.ok(hasToolDefinition(defs, toolName), 'missing registered tool definition: ' + toolName);
  }

  const callTool = async (toolName, input, suffix) => {
    return executeTool(ctx, assert, toolName, input, unique + '-' + suffix);
  };

  const cleanup = async () => {
    try {
      await callTool('ethosCtxMemoryClear', {}, 'cleanup');
    } catch (error) {
    }
  };

  try {
    const clearStartItem = await callTool('ethosCtxMemoryClear', {}, 'clear-start');
    assert.equal(clearStartItem.isError, false, clearStartItem.error?.message);
    assert.equal(clearStartItem.value?.ok, true, 'clear should report ok');

    const beforeText = assembleText(await ctx.systemPrompt.assemble({}));
    assert.equal(beforeText.includes(markerA), false, 'finding must not be injected before review trigger');
    assert.equal(beforeText.includes(reviewHeader), false, 'review context header must be absent before review trigger');

    const invalidFindingItem = await callTool(
      'ethosCtxMemoryRecordFinding',
      { finding: 'not-json-' + unique },
      'invalid-finding'
    );
    assert.equal(invalidFindingItem.isError, true, 'invalid JSON finding string must be rejected');
    assert.ok(invalidFindingItem.error != null, 'rejected finding must include an error');

    const recordAItem = await callTool(
      'ethosCtxMemoryRecordFinding',
      { finding: { code: 'MISSING_FIELD', detail: markerA } },
      'record-a'
    );
    assert.equal(recordAItem.isError, false, recordAItem.error?.message);
    assert.equal(recordAItem.value?.ok, true, 'record A should succeed');
    assert.equal(recordAItem.value?.findingCount, 1, 'first finding should produce count 1');

    const recordBItem = await callTool(
      'ethosCtxMemoryRecordFinding',
      { finding: { code: 'MISSING_FIELD', detail: markerB } },
      'record-b'
    );
    assert.equal(recordBItem.isError, false, recordBItem.error?.message);
    assert.equal(recordBItem.value?.ok, true, 'record B should succeed');
    assert.equal(recordBItem.value?.findingCount, 2, 'findings must accumulate across steps');

    const blankPrepareItem = await callTool(
      'ethosCtxMemoryPrepareReview',
      { caseText: '   ' },
      'blank-prepare'
    );
    assert.equal(blankPrepareItem.isError, true, 'blank caseText must be rejected');
    assert.ok(blankPrepareItem.error != null, 'rejected prepare must include an error');

    const afterFindingsText = assembleText(await ctx.systemPrompt.assemble({}));
    assert.equal(afterFindingsText.includes(markerA), false, 'findings alone must not activate review injection');
    assert.equal(afterFindingsText.includes(markerB), false, 'findings alone must not inject all findings');
    assert.equal(afterFindingsText.includes(reviewHeader), false, 'rejected/absent prepare must not activate review section');

    const caseText = 'case alpha missing beta measurement ' + unique;
    const prepareItem = await callTool(
      'ethosCtxMemoryPrepareReview',
      {
        caseText,
        draftResponse: 'draft gamma ' + unique
      },
      'prepare-review'
    );
    assert.equal(prepareItem.isError, false, prepareItem.error?.message);
    const prepareValue = prepareItem.value;
    assert.ok(prepareValue && typeof prepareValue === 'object', 'prepare must return a value object');
    assert.equal(prepareValue.ok, true, 'prepare should succeed');
    assert.equal(prepareValue.findingCount, 2, 'prepare must read both accumulated findings');
    assert.ok(
      Number.isInteger(prepareValue.guideCount) && prepareValue.guideCount >= 0,
      'guideCount must be a non-negative integer'
    );
    assert.ok(typeof prepareValue.context === 'string', 'prepare context must be a string');
    assert.ok(prepareValue.context.includes(reviewHeader), 'prepared context must include review header');
    assert.ok(prepareValue.context.includes(markerA), 'prepared context must include first finding');
    assert.ok(prepareValue.context.includes(markerB), 'prepared context must include second finding');

    const afterText = assembleText(await ctx.systemPrompt.assemble({}));
    assert.ok(afterText.includes(reviewHeader), 'system prompt must include ETHOS review context after prepare');
    assert.ok(afterText.includes(markerA), 'system prompt must include first accumulated finding');
    assert.ok(afterText.includes(markerB), 'system prompt must include second accumulated finding');
    assert.equal(afterText === beforeText, false, 'review activation must change assembled system prompt');

    const clearEndItem = await callTool('ethosCtxMemoryClear', {}, 'clear-end');
    assert.equal(clearEndItem.isError, false, clearEndItem.error?.message);
    assert.equal(clearEndItem.value?.ok, true, 'clear-end should report ok');

    const afterClearText = assembleText(await ctx.systemPrompt.assemble({}));
    assert.equal(afterClearText.includes(reviewHeader), false, 'cleared state must remove review context');
    assert.equal(afterClearText.includes(markerA), false, 'cleared state must remove first finding');
    assert.equal(afterClearText.includes(markerB), false, 'cleared state must remove second finding');
  } finally {
    await cleanup();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();
  const findingMarker = 'ethos-ctx-turn-finding-' + unique;
  const caseText = 'case alpha missing beta measurement ' + unique;
  const draftResponse = 'draft gamma ' + unique;

  const result = await runTask({
    prompt: 'Run ETHOS context-memory review for case ' + unique,
    responses: [
      {
        tool: 'ethosCtxMemoryRecordFinding',
        arguments: {
          finding: { code: 'MISSING_FIELD', detail: findingMarker }
        }
      },
      {
        tool: 'ethosCtxMemoryPrepareReview',
        arguments: {
          caseText,
          draftResponse
        }
      },
      'Completed ETHOS context-memory review ' + unique
    ]
  });

  assert.ok(result, 'runTask must return a result');
  assert.ok(Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(Array.isArray(result.events), 'runTask must return events array');
  assert.ok(result.requests.length >= 2, 'runTask should contain multiple model requests');

  const recordCall = result.events.find(
    event => event.type === 'tool/call' && event.data?.name === 'ethosCtxMemoryRecordFinding'
  );
  assert.ok(recordCall?.data?.callId, 'missing record tool call event');
  const recordMessage = result.events.find(
    event => event.type === 'tool/result' &&
      event.data?.message?.toolCallId === recordCall.data.callId
  )?.data?.message;
  assert.ok(recordMessage, 'missing record tool result event');
  assert.notEqual(recordMessage.isError, true, 'record tool must not be an error');
  const recordPayload = unwrap(recordMessage.content);
  assert.ok(recordPayload && typeof recordPayload === 'object', 'record payload must decode to an object');
  assert.equal(recordPayload.ok, true, 'record tool should succeed');
  assert.equal(recordPayload.findingCount, 1, 'fresh turn should accumulate one finding');

  const prepareCall = result.events.find(
    event => event.type === 'tool/call' && event.data?.name === 'ethosCtxMemoryPrepareReview'
  );
  assert.ok(prepareCall?.data?.callId, 'missing prepare tool call event');
  const prepareMessage = result.events.find(
    event => event.type === 'tool/result' &&
      event.data?.message?.toolCallId === prepareCall.data.callId
  )?.data?.message;
  assert.ok(prepareMessage, 'missing prepare tool result event');
  assert.notEqual(prepareMessage.isError, true, 'prepare tool must not be an error');
  const preparePayload = unwrap(prepareMessage.content);
  assert.ok(preparePayload && typeof preparePayload === 'object', 'prepare payload must decode to an object');
  assert.equal(preparePayload.ok, true, 'prepare tool should succeed');
  assert.equal(preparePayload.findingCount, 1, 'prepare must see the turn finding');
  assert.ok(
    Number.isInteger(preparePayload.guideCount) && preparePayload.guideCount >= 0,
    'prepare guideCount must be a non-negative integer'
  );
  assert.ok(
    typeof preparePayload.context === 'string' &&
      preparePayload.context.includes('ETHOS review context') &&
      preparePayload.context.includes(findingMarker),
    'prepare tool must return review context containing the accumulated finding'
  );

  const initialPromptText = result.requests.length > 0 ? requestPromptText(result.requests[0]) : '';
  assert.equal(
    initialPromptText.includes('ETHOS review context'),
    false,
    'review context must not be injected before prepare runs'
  );

  const injectedIntoRequest = result.requests.some(request => {
    const text = requestPromptText(request);
    return text.includes('ETHOS review context') && text.includes(findingMarker);
  });
  assert.ok(
    injectedIntoRequest,
    'ETHOS review context with accumulated finding must be injected into a subsequent request prompt'
  );
}
