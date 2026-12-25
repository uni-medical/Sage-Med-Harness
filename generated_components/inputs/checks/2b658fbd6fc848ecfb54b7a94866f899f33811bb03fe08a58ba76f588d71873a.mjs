function isArray(value) {
  if (typeof Array.isArray === 'function') return Array.isArray(value);
  return Object.prototype.toString.call(value) === '[object Array]';
}

function collectStrings(value, output) {
  if (typeof value === 'string') {
    output.push(value);
    return;
  }
  if (isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      collectStrings(value[index], output);
    }
    return;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    for (let index = 0; index < keys.length; index += 1) {
      collectStrings(value[keys[index]], output);
    }
  }
}

function assemblyText(assembly) {
  const parts = [];
  collectStrings(assembly, parts);
  return parts.join('\n');
}

function unwrapContent(raw) {
  if (isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch (error) { return raw; }
  }
  if (raw && typeof raw === 'object' && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && typeof raw === 'object' && isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const nonce = globalThis.crypto.randomUUID();
  const cacheKey = 'acceptance-cache-' + nonce;
  const errorKey = 'acceptance-error-' + nonce;
  const repeatedKey = 'acceptance-repeated-' + nonce;
  const signal = new AbortController().signal;

  async function callHostTool(toolName, args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal
    });
    const hit = isArray(batch && batch.results)
      ? batch.results.find((entry) => entry && entry.callId === callId)
      : null;
    assert.ok(hit, 'runtime check: host result is missing for ' + toolName);
    return hit.result;
  }

  const beforeItem = await callHostTool('tool-output-cache-inspect', {});
  assert.equal(beforeItem.isError, false, beforeItem.error && beforeItem.error.message);
  const beforeValue = beforeItem.value;
  const baselineCount = beforeValue.recordCount;
  assert.equal(isArray(beforeValue.cached), true, 'runtime check: inspect must return a cached array');
  assert.equal(
    beforeValue.cached.some((entry) => entry && entry.cacheKey === cacheKey),
    false,
    'runtime check: unique key must be absent before first dispatch'
  );

  const promptBefore = await ctx.systemPrompt.assemble({});
  assert.equal(
    assemblyText(promptBefore).includes(cacheKey),
    false,
    'runtime check: prompt must not contain an absent cache key'
  );

  const missItem = await callHostTool('tool-output-cache-dispatch', {
    thoughts: 'acceptance miss thoughts ' + nonce,
    calls: [{ cacheKey, toolName: 'tool-output-cache-inspect', arguments: {} }]
  });
  assert.equal(missItem.isError, false, missItem.error && missItem.error.message);
  const missValue = missItem.value;
  assert.equal(missValue.ok, true, 'runtime check: first dispatch must be accepted');
  assert.equal(missValue.recordCount, baselineCount + 1, 'runtime check: miss must append one memory record');
  assert.equal(isArray(missValue.results) && missValue.results.length === 1, true, 'runtime check: miss must return one call result');
  const missResult = missValue.results[0];
  assert.equal(missResult.hit, false, 'runtime check: first request must miss cache');
  assert.equal(missResult.isError, false);
  assert.equal(typeof missResult.output, 'string', 'runtime check: miss must produce a text output');
  const cachedSnapshot = missResult.output;

  const snapshotValue = JSON.parse(cachedSnapshot);
  assert.equal(
    snapshotValue.recordCount,
    baselineCount,
    'runtime check: cached inspect output must be the state observed before the miss record was appended'
  );

  const promptAfterMiss = await ctx.systemPrompt.assemble({});
  const promptAfterMissText = assemblyText(promptAfterMiss);
  assert.equal(promptAfterMissText.includes(cacheKey), true, 'runtime check: prompt must include the cached key after miss');
  assert.equal(promptAfterMissText.includes(cachedSnapshot), true, 'runtime check: prompt must include the cached output text');

  const hitItem = await callHostTool('tool-output-cache-dispatch', {
    thoughts: 'acceptance hit thoughts ' + nonce,
    calls: [{ cacheKey, toolName: 'tool-output-cache-inspect', arguments: {} }]
  });
  assert.equal(hitItem.isError, false, hitItem.error && hitItem.error.message);
  const hitValue = hitItem.value;
  assert.equal(hitValue.ok, true, 'runtime check: repeat dispatch must be accepted');
  assert.equal(isArray(hitValue.results) && hitValue.results.length === 1, true, 'runtime check: hit must return one call result');
  const hitResult = hitValue.results[0];
  assert.equal(hitResult.hit, true, 'runtime check: repeat request must hit cache');
  assert.equal(hitResult.isError, false);
  assert.equal(hitResult.output, cachedSnapshot, 'runtime check: hit must reuse the earlier cached snapshot instead of executing inspect again');
  assert.equal(hitValue.recordCount, baselineCount + 2, 'runtime check: hit request must append one memory record');

  const afterHitItem = await callHostTool('tool-output-cache-inspect', {});
  assert.equal(afterHitItem.isError, false, afterHitItem.error && afterHitItem.error.message);
  const afterHitValue = afterHitItem.value;
  assert.equal(afterHitValue.recordCount, baselineCount + 2, 'runtime check: inspect must observe both appended records');
  const storedEntry = afterHitValue.cached.find((entry) => entry && entry.cacheKey === cacheKey);
  assert.ok(storedEntry, 'runtime check: cached entry must be present after hit');
  assert.equal(storedEntry.output, cachedSnapshot, 'runtime check: cached output must remain unchanged');

  const promptAfterHit = await ctx.systemPrompt.assemble({});
  assert.equal(assemblyText(promptAfterHit).includes(cacheKey), true, 'runtime check: cached entry remains injected after hit');

  const conflictItem = await callHostTool('tool-output-cache-dispatch', {
    thoughts: 'acceptance conflict thoughts ' + nonce,
    calls: [{ cacheKey, toolName: 'synthetic.conflict.' + nonce, arguments: {} }]
  });
  assert.equal(conflictItem.isError, false, conflictItem.error && conflictItem.error.message);
  assert.equal(conflictItem.value.ok, false, 'runtime check: cache-key conflict must be rejected');
  assert.equal(conflictItem.value.reason, 'cache-key-conflict', 'runtime check: conflict rejection must expose its reason');
  assert.equal(conflictItem.value.recordCount, baselineCount + 2, 'runtime check: conflict must not append a memory record');

  const repeatedItem = await callHostTool('tool-output-cache-dispatch', {
    thoughts: 'acceptance repeated thoughts ' + nonce,
    calls: [
      { cacheKey: repeatedKey, toolName: 'tool-output-cache-inspect', arguments: {} },
      { cacheKey: repeatedKey, toolName: 'tool-output-cache-inspect', arguments: {} }
    ]
  });
  assert.equal(repeatedItem.isError, false, repeatedItem.error && repeatedItem.error.message);
  assert.equal(repeatedItem.value.ok, false, 'runtime check: repeated cache key in one dispatch must be rejected');
  assert.equal(repeatedItem.value.reason, 'repeated-cache-key', 'runtime check: repeated rejection must expose its reason');
  assert.equal(repeatedItem.value.recordCount, baselineCount + 2, 'runtime check: repeated-key rejection must not append a memory record');

  const errorDispatchItem = await callHostTool('tool-output-cache-dispatch', {
    thoughts: 'acceptance error thoughts ' + nonce,
    calls: [{ cacheKey: errorKey, toolName: 'tool-output-cache-dispatch', arguments: {} }]
  });
  assert.equal(errorDispatchItem.isError, false, errorDispatchItem.error && errorDispatchItem.error.message);
  assert.equal(errorDispatchItem.value.ok, true, 'runtime check: dispatch must record a failed tool execution');
  assert.equal(errorDispatchItem.value.recordCount, baselineCount + 3, 'runtime check: failed execution must still be recorded in memory');
  assert.equal(
    isArray(errorDispatchItem.value.results) && errorDispatchItem.value.results.length === 1,
    true,
    'runtime check: failed execution must return one result record'
  );
  const errorResult = errorDispatchItem.value.results[0];
  assert.equal(errorResult.hit, false, 'runtime check: failed tool call must not be a cache hit');
  assert.equal(errorResult.isError, true, 'runtime check: invalid nested tool call must be reported as an error');

  const afterErrorItem = await callHostTool('tool-output-cache-inspect', {});
  assert.equal(afterErrorItem.isError, false, afterErrorItem.error && afterErrorItem.error.message);
  assert.equal(afterErrorItem.value.recordCount, baselineCount + 3, 'runtime check: inspect must observe the error record');
  assert.equal(
    afterErrorItem.value.cached.some((entry) => entry && entry.cacheKey === errorKey),
    false,
    'runtime check: tool errors must not be stored as reusable cached output'
  );

  const retryItem = await callHostTool('tool-output-cache-dispatch', {
    thoughts: 'acceptance retry thoughts ' + nonce,
    calls: [{ cacheKey: errorKey, toolName: 'tool-output-cache-inspect', arguments: {} }]
  });
  assert.equal(retryItem.isError, false, retryItem.error && retryItem.error.message);
  assert.equal(retryItem.value.ok, true, 'runtime check: retry after failed execution must be accepted');
  const retryResult = retryItem.value.results[0];
  assert.equal(retryResult.hit, false, 'runtime check: the failed execution must not be reused as a cache hit');
  assert.equal(retryResult.isError, false, 'runtime check: retry must execute successfully');
  assert.equal(typeof retryResult.output, 'string', 'runtime check: retry must produce a text output');
  assert.equal(retryItem.value.recordCount, baselineCount + 4, 'runtime check: retry must append another memory record');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const nonce = globalThis.crypto.randomUUID();
  const cacheKey = 'acceptance-integration-' + nonce;
  const firstThoughts = 'acceptance integration miss thoughts ' + nonce;
  const secondThoughts = 'acceptance integration hit thoughts ' + nonce;

  const result = await runTask({
    prompt: 'Run two cache-aware dispatch steps in the same session and confirm completion.',
    responses: [
      {
        tool: 'tool-output-cache-dispatch',
        arguments: {
          thoughts: firstThoughts,
          calls: [{ cacheKey, toolName: 'tool-output-cache-inspect', arguments: {} }]
        }
      },
      {
        tool: 'tool-output-cache-dispatch',
        arguments: {
          thoughts: secondThoughts,
          calls: [{ cacheKey, toolName: 'tool-output-cache-inspect', arguments: {} }]
        }
      },
      'Integration check completed.'
    ]
  });

  assert.ok(isArray(result.requests), 'integration: requests must be an array');
  assert.equal(result.requests.length >= 3, true, 'integration: expected requests for two tool steps and completion');

  const calls = result.events.filter((event) => (
    event
    && event.type === 'tool/call'
    && event.data
    && event.data.name === 'tool-output-cache-dispatch'
  ));
  assert.equal(calls.length >= 2, true, 'integration: expected two dispatch tool calls');

  function resultPayloadFor(call) {
    const resultEvent = result.events.find((event) => (
      event
      && event.type === 'tool/result'
      && event.data
      && event.data.message
      && event.data.message.toolCallId === call.data.callId
    ));
    assert.ok(resultEvent, 'integration: missing tool result for call ' + call.data.callId);
    const message = resultEvent.data.message;
    assert.equal(message.isError === true, false, 'integration: tool protocol error: ' + (message.error && message.error.message));
    const payload = unwrapContent(message.content);
    assert.ok(payload && typeof payload === 'object', 'integration: decoded payload must be an object');
    return payload;
  }

  const firstPayload = resultPayloadFor(calls[0]);
  assert.equal(firstPayload.ok, true, 'integration: first dispatch must be accepted');
  assert.equal(
    isArray(firstPayload.results) && firstPayload.results.length === 1,
    true,
    'integration: first dispatch must return one call result'
  );
  const firstResult = firstPayload.results[0];
  assert.equal(firstResult.hit, false, 'integration: first dispatch must miss cache');
  assert.equal(firstResult.isError, false, 'integration: first dispatch must execute successfully');
  assert.equal(typeof firstResult.output, 'string', 'integration: first dispatch must return text output');
  assert.equal(firstPayload.recordCount >= 1, true, 'integration: first dispatch must append a memory record');
  const firstOutput = firstResult.output;

  const secondPayload = resultPayloadFor(calls[1]);
  assert.equal(secondPayload.ok, true, 'integration: second dispatch must be accepted');
  assert.equal(
    isArray(secondPayload.results) && secondPayload.results.length === 1,
    true,
    'integration: second dispatch must return one call result'
  );
  const secondResult = secondPayload.results[0];
  assert.equal(secondResult.hit, true, 'integration: second dispatch must hit cache in the same session');
  assert.equal(secondResult.isError, false, 'integration: second dispatch must be a successful cached result');
  assert.equal(secondResult.output, firstOutput, 'integration: second dispatch must reuse the earlier cached output');
  assert.equal(
    secondPayload.recordCount,
    firstPayload.recordCount + 1,
    'integration: hit dispatch must append one memory record'
  );
}
