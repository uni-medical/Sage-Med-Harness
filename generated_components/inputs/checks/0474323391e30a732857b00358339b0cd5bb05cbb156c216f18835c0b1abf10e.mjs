function collectStrings(value, seen = new Set(), out = []) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return out;
  seen.add(value);
  for (const key of Object.keys(value)) {
    collectStrings(value[key], seen, out);
  }
  return out;
}

function getToolResult(batch, callId, assert) {
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results must be present');
  const hit = batch.results.find(result => result.callId === callId);
  assert.ok(hit, 'tool result with callId ' + callId + ' must be present');
  assert.ok(hit.result, 'tool result envelope must be present');
  return hit.result;
}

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

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'contextMemoryRecordCycle';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  const definition = definitions.find(item => item && item.name === toolName);
  assert.ok(definition, 'registered tools must include ' + toolName);

  const marker = 'ctxmem-runtime-' + globalThis.crypto.randomUUID();
  const objective = 'Verify accumulated world model for ' + marker;

  const before = await ctx.systemPrompt.assemble({});
  const beforeText = collectStrings(before?.sections ?? before).join('\n');
  assert.equal(beforeText.includes(marker), false, 'fresh marker must be absent before recording');

  const zeroCallId = 'call-zero-' + marker;
  const zeroBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: zeroCallId,
      name: toolName,
      arguments: JSON.stringify({ tasks: [] })
    }],
    signal: new AbortController().signal
  });
  const zeroItem = getToolResult(zeroBatch, zeroCallId, assert);
  assert.equal(zeroItem.isError, true, 'empty task list must be rejected');
  assert.ok(zeroItem.error, 'rejected empty cycle must carry an error');

  const elevenTasks = [];
  for (let index = 0; index < 11; index++) {
    elevenTasks.push({
      summary: 'overflow claim ' + marker + ' #' + index,
      sourceRef: 'code:overflow/' + marker + '/' + index
    });
  }
  const elevenCallId = 'call-eleven-' + marker;
  const elevenBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: elevenCallId,
      name: toolName,
      arguments: JSON.stringify({ tasks: elevenTasks })
    }],
    signal: new AbortController().signal
  });
  const elevenItem = getToolResult(elevenBatch, elevenCallId, assert);
  assert.equal(elevenItem.isError, true, 'more than ten tasks in one cycle must be rejected');
  assert.ok(elevenItem.error, 'rejected overflow cycle must carry an error');

  const rejectedAssembly = await ctx.systemPrompt.assemble({});
  const rejectedText = collectStrings(rejectedAssembly?.sections ?? rejectedAssembly).join('\n');
  assert.equal(rejectedText.includes(marker), false, 'rejected cycles must not change injected context');

  const tenTasks = [];
  for (let index = 0; index < 10; index++) {
    tenTasks.push({
      summary: 'ten-cycle claim ' + marker + ' #' + index,
      sourceRef: 'code:artifact/' + marker + '/' + index
    });
  }
  const validCallId = 'call-valid-' + marker;
  const validBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: validCallId,
      name: toolName,
      arguments: JSON.stringify({ objective, tasks: tenTasks })
    }],
    signal: new AbortController().signal
  });
  const validItem = getToolResult(validBatch, validCallId, assert);
  assert.equal(validItem.isError, false, validItem.error?.message);
  assert.ok(validItem.value, 'successful record must return a value');
  assert.equal(validItem.value.recorded, true, 'valid cycle must be recorded');
  assert.equal(validItem.value.taskCount, 10, 'all ten accepted tasks must be recorded');
  assert.ok(validItem.value.cycleCount >= 1, 'cycle count must be at least one');
  assert.equal(validItem.value.cycle, validItem.value.cycleCount, 'recorded cycle must equal the latest cycle count');

  const after = await ctx.systemPrompt.assemble({});
  const afterText = collectStrings(after?.sections ?? after).join('\n');
  assert.ok(afterText.includes(marker), 'assembled next context must include recorded summary');
  assert.ok(afterText.includes('code:artifact/' + marker + '/9'), 'assembled next context must include claim source link');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'contextMemoryRecordCycle';
  const marker = 'ctxmem-integration-' + globalThis.crypto.randomUUID();
  const objective = 'Integration world model objective ' + marker;
  const summary = 'Integration cycle summary ' + marker;
  const sourceRef = 'doc:primary/' + marker;

  const result = await runTask({
    prompt: 'Record the completed cycle summary in the world model, then finish.',
    responses: [
      {
        tool: toolName,
        arguments: {
          objective,
          tasks: [{ summary, sourceRef }]
        }
      },
      'Completed.'
    ]
  });

  assert.ok(result, 'runTask must return a result');
  assert.ok(Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(result.requests.length >= 2, 'tool call cycle must produce at least two LLM requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');

  const call = result.events.find(e => e.type === 'tool/call' && e.data?.name === toolName);
  assert.ok(call?.data?.callId, 'a tool call to ' + toolName + ' must be emitted');
  const message = result.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool result matching the callId must be emitted');
  assert.notEqual(message.isError, true, 'the record tool must execute without protocol error');

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool payload must decode to an object');
  assert.equal(payload.recorded, true, 'cycle must be recorded');
  assert.equal(payload.taskCount, 1, 'one task summary must be stored');
  assert.ok(payload.cycleCount >= 1, 'cycle count must be at least one');
  assert.equal(payload.cycle, payload.cycleCount, 'recorded cycle must equal the latest cycle count');

  const nextRequestText = collectStrings(result.requests[1]?.messages ?? result.requests[1]).join('\n');
  assert.ok(nextRequestText.includes(summary), 'next LLM request must carry the accumulated summary');
  assert.ok(nextRequestText.includes(sourceRef), 'next LLM request must carry the source link');
}
