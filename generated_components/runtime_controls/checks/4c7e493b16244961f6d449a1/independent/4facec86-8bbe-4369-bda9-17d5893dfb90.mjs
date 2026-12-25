const TOOL_NAME = 'history_window_two_pairs_record';

function decodeToolMessage(raw) {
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

function messageContentText(message) {
  if (typeof message === 'string') {
    return message;
  }
  if (message && typeof message.content === 'string') {
    return message.content;
  }
  if (message && Array.isArray(message.content)) {
    return message.content.map((item) => {
      if (typeof item === 'string') {
        return item;
      }
      if (item && typeof item.text === 'string') {
        return item.text;
      }
      return JSON.stringify(item ?? null);
    }).join('\n');
  }
  if (message && typeof message.text === 'string') {
    return message.text;
  }
  if (message && typeof message.content !== 'undefined') {
    return JSON.stringify(message.content);
  }
  return '';
}

function requestSystemText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const pieces = [];
  for (const message of messages) {
    const role = message?.role ?? message?.type;
    if (role === 'system') {
      pieces.push(messageContentText(message));
    }
  }
  if (pieces.length === 0 && typeof request?.systemPrompt === 'string') {
    pieces.push(request.systemPrompt);
  }
  return pieces.join('\n');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = globalThis.crypto.randomUUID();
  const mark = (label) => `${label}-${uid}`;

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some((item) => item?.name === TOOL_NAME),
    'required interaction-pair tool is not registered'
  );

  const oldUser = mark('old-user');
  const oldAssistent = mark('old-assistant');
  const middleUser = mark('middle-user');
  const middleAssistent = mark('middle-assistant');
  const newUser = mark('new-user');
  const newAssistent = mark('new-assistant');
  const isolatedUser = mark('isolated-user');
  const isolatedAssistent = mark('isolated-assistant');

  const initialText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  for (const value of [
    oldUser, oldAssistent,
    middleUser, middleAssistent,
    newUser, newAssistent,
    isolatedUser, isolatedAssistent
  ]) {
    assert.ok(!initialText.includes(value), 'initial system prompt unexpectedly contains ' + value);
  }

  const recordPair = async (pair, sessionId) => {
    const callId = globalThis.crypto.randomUUID();
    const args = sessionId === undefined ? { pair } : { pair, sessionId };
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });

    assert.ok(Array.isArray(batch?.results), 'tool batch results missing');
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'missing tool result for call ' + callId);

    const result = hit.result;
    assert.ok(result, 'tool result payload missing');
    assert.equal(result.isError, false, result.error?.message);
    const value = result.value;
    assert.equal(value?.recorded, true, 'tool must confirm the pair was recorded');
    return value;
  };

  // Explicit sessionId must not leak into the isolated default slot.
  await recordPair(
    { user: isolatedUser, assistant: isolatedAssistent },
    'isolated-session-' + uid
  );
  const explicitSessionId = 'isolated-session-' + uid;
  const explicitSessionText = JSON.stringify(await ctx.systemPrompt.assemble({ sessionId: explicitSessionId }));
  assert.ok(explicitSessionText.includes(mark('isolated-user')), 'explicit session record user was not observed in its own session context');
  assert.ok(explicitSessionText.includes(mark('isolated-assistant')), 'explicit session record assistant was not observed in its own session context');
  const afterIsolatedRecord = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(!afterIsolatedRecord.includes(isolatedUser), 'other session user leaked into default context');
  assert.ok(!afterIsolatedRecord.includes(isolatedAssistent), 'other session assistant leaked into default context');

  // Paper window size = 2 recent pairs: after one arrival there is only one pair.
  const first = await recordPair({ user: oldUser, assistant: oldAssistent });
  assert.equal(first.windowSize, 1);
  const afterFirst = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterFirst.includes(oldUser), 'first pair user was not injected');
  assert.ok(afterFirst.includes(oldAssistent), 'first pair assistant was not injected');
  assert.ok(!afterFirst.includes(middleUser), 'future pair must not be injected');
  assert.ok(!afterFirst.includes(middleAssistent), 'future pair must not be injected');

  // After two arrivals the window holds both pairs (2 = paper window size).
  const second = await recordPair({ user: middleUser, assistant: middleAssistent });
  assert.equal(second.windowSize, 2);
  const afterSecond = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterSecond.includes(oldUser), 'first pair user should remain while fewer than 3 pairs exist');
  assert.ok(afterSecond.includes(oldAssistent), 'first pair assistant should remain while fewer than 3 pairs exist');
  assert.ok(afterSecond.includes(middleUser), 'second pair user was not injected');
  assert.ok(afterSecond.includes(middleAssistent), 'second pair assistant was not injected');
  assert.ok(!afterSecond.includes(newUser), 'future pair must not be injected');
  assert.ok(!afterSecond.includes(newAssistent), 'future pair must not be injected');

  // Third arrival must evict the oldest pair, keeping only the latest two.
  const third = await recordPair({ user: newUser, assistant: newAssistent });
  assert.equal(third.windowSize, 2);
  const afterThird = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterThird.includes(middleUser), 'window must include the second-most-recent user');
  assert.ok(afterThird.includes(middleAssistent), 'window must include the second-most-recent assistant');
  assert.ok(afterThird.includes(newUser), 'window must include the newest user');
  assert.ok(afterThird.includes(newAssistent), 'window must include the newest assistant');
  assert.ok(!afterThird.includes(oldUser), 'window must exclude the evicted oldest user');
  assert.ok(!afterThird.includes(oldAssistent), 'window must exclude the evicted oldest assistant');

  const badCallId = globalThis.crypto.randomUUID();
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badCallId,
      name: TOOL_NAME,
      arguments: JSON.stringify({
        pair: { user: 7, assistant: 'not-a-string-user' }
      })
    }],
    signal: new AbortController().signal
  });
  assert.ok(Array.isArray(badBatch?.results), 'invalid tool batch results missing');
  const badHit = badBatch.results.find((item) => item.callId === badCallId);
  assert.ok(badHit, 'missing invalid-input tool result');
  assert.ok(badHit.result, 'invalid tool result missing');
  assert.equal(badHit.result.isError, true, 'invalid pair must be rejected');
  assert.ok(badHit.result.error, 'invalid pair must report an error');

  const afterInvalid = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterInvalid.includes(middleUser), 'invalid call must not disturb the middle pair');
  assert.ok(afterInvalid.includes(middleAssistent), 'invalid call must not disturb the middle pair');
  assert.ok(afterInvalid.includes(newUser), 'invalid call must not disturb the newest pair');
  assert.ok(afterInvalid.includes(newAssistent), 'invalid call must not disturb the newest pair');
  assert.ok(!afterInvalid.includes(oldUser), 'invalid call must not restore the evicted pair');
  assert.ok(!afterInvalid.includes(oldAssistent), 'invalid call must not restore the evicted pair');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = globalThis.crypto.randomUUID();
  const mark = (label) => `${label}-${uid}`;

  const user1 = mark('turn1-user');
  const ass1 = mark('turn1-assistant');
  const user2 = mark('turn2-user');
  const ass2 = mark('turn2-assistant');
  const user3 = mark('turn3-user');
  const ass3 = mark('turn3-assistant');

  const result = await runTask({
    prompt: 'Record three synthetic interaction pairs with the memory tool, then confirm completion.',
    responses: [
      { tool: TOOL_NAME, arguments: { pair: { user: user1, assistant: ass1 } } },
      { tool: TOOL_NAME, arguments: { pair: { user: user2, assistant: ass2 } } },
      { tool: TOOL_NAME, arguments: { pair: { user: user3, assistant: ass3 } } },
      'Synthetic interaction recording complete.'
    ]
  });

  assert.ok(result, 'runTask returned no result');
  assert.ok(Array.isArray(result.requests), 'runTask requests missing');
  assert.ok(Array.isArray(result.events), 'runTask events missing');
  assert.ok(result.requests.length >= 4, 'expected at least four model requests');

  const toolCalls = result.events.filter((event) =>
    event.type === 'tool/call' && event.data?.name === TOOL_NAME
  );
  assert.equal(toolCalls.length, 3, 'expected exactly three recorded tool calls');

  // Arrival counts 1, 2, 3 with window size 2 yield window sizes 1, 2, 2.
  const expectedWindowSizes = [1, 2, 2];
  for (let index = 0; index < toolCalls.length; index += 1) {
    const call = toolCalls[index];
    assert.ok(call?.data?.callId, 'tool call missing callId');

    const matchedResults = result.events.filter((event) =>
      event.type === 'tool/result' &&
      event.data?.message?.toolCallId === call.data.callId
    );
    assert.equal(matchedResults.length, 1, 'each tool call must have one correlated result');

    const message = matchedResults[0].data.message;
    assert.ok(message, 'tool result message missing');
    assert.notEqual(message.isError, true);

    const payload = decodeToolMessage(message.content);
    assert.ok(payload && typeof payload === 'object', 'decoded tool result must be an object');
    assert.equal(payload.recorded, true, 'tool must report recorded=true');
    assert.equal(payload.windowSize, expectedWindowSizes[index]);
  }

  const system0 = requestSystemText(result.requests[0]);
  for (const value of [user1, ass1, user2, ass2, user3, ass3]) {
    assert.ok(!system0.includes(value), 'initial model system context unexpectedly contains ' + value);
  }

  const system1 = requestSystemText(result.requests[1]);
  assert.ok(system1.includes(user1), 'first pair user missing after one recorded pair');
  assert.ok(system1.includes(ass1), 'first pair assistant missing after one recorded pair');
  assert.ok(!system1.includes(user2), 'second pair must not appear after one recorded pair');

  const system2 = requestSystemText(result.requests[2]);
  assert.ok(system2.includes(user1), 'first pair user missing after two recorded pairs');
  assert.ok(system2.includes(ass1), 'first pair assistant missing after two recorded pairs');
  assert.ok(system2.includes(user2), 'second pair user missing after two recorded pairs');
  assert.ok(system2.includes(ass2), 'second pair assistant missing after two recorded pairs');
  assert.ok(!system2.includes(user3), 'third pair must not appear after two recorded pairs');

  const system3 = requestSystemText(result.requests[3]);
  assert.ok(system3.includes(user2), 'second pair user missing in final two-pair window');
  assert.ok(system3.includes(ass2), 'second pair assistant missing in final two-pair window');
  assert.ok(system3.includes(user3), 'third pair user missing in final two-pair window');
  assert.ok(system3.includes(ass3), 'third pair assistant missing in final two-pair window');
  assert.ok(!system3.includes(user1), 'evicted first pair user must not enter final model system context');
  assert.ok(!system3.includes(ass1), 'evicted first pair assistant must not enter final model system context');
}
