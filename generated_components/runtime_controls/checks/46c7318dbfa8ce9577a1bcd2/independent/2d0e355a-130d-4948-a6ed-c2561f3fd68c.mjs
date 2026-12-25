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

function systemInputText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const systemMessages = messages.filter((message) =>
    message && (message.role === 'system' || message.role === 'developer'),
  );
  return JSON.stringify(systemMessages);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const token = globalThis.crypto.randomUUID();
  const toolName = 'scratchMemoryWrite';
  const infoFirst = `synthetic-scratch-first-${token}`;
  const infoSecond = `synthetic-scratch-second-${token}`;
  const neverWritten = `synthetic-scratch-never-${token}`;

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some((definition) => definition && definition.name === toolName),
    'scratch memory write tool must be registered',
  );

  const before = await ctx.systemPrompt.assemble({});
  const beforeText = JSON.stringify(before);
  assert.ok(!beforeText.includes(infoFirst), 'unwritten information must not be present before the write');
  assert.ok(!beforeText.includes(neverWritten), 'never-written information must not be present');

  const callIdFirst = `scratch-call-first-${token}`;
  const batchFirst = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callIdFirst,
        name: toolName,
        arguments: JSON.stringify({ information: infoFirst }),
      },
    ],
    signal: new AbortController().signal,
  });
  const hitFirst = batchFirst.results.find((entry) => entry.callId === callIdFirst);
  assert.ok(hitFirst, 'scratch write tool result must exist');
  const itemFirst = hitFirst.result;
  assert.equal(itemFirst.isError, false, itemFirst.error?.message);
  assert.equal(itemFirst.value?.written, true, 'valid write must report written=true');
  assert.ok(JSON.stringify(itemFirst.value).length > 0, 'tool value must be serializable');

  const afterFirst = await ctx.systemPrompt.assemble({});
  const afterFirstText = JSON.stringify(afterFirst);
  assert.ok(afterFirstText.includes(infoFirst), 'first written information must be reinjected into the assembled prompt');
  assert.ok(!afterFirstText.includes(infoSecond), 'second unwritten information must not be present');

  const callIdSecond = `scratch-call-second-${token}`;
  const batchSecond = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callIdSecond,
        name: toolName,
        arguments: JSON.stringify({ information: infoSecond }),
      },
    ],
    signal: new AbortController().signal,
  });
  const hitSecond = batchSecond.results.find((entry) => entry.callId === callIdSecond);
  assert.ok(hitSecond, 'second scratch write tool result must exist');
  const itemSecond = hitSecond.result;
  assert.equal(itemSecond.isError, false, itemSecond.error?.message);
  assert.equal(itemSecond.value?.written, true, 'second valid write must report written=true');

  const afterSecond = await ctx.systemPrompt.assemble({});
  const afterSecondText = JSON.stringify(afterSecond);
  assert.ok(afterSecondText.includes(infoFirst), 'first entry must remain after the second write');
  assert.ok(afterSecondText.includes(infoSecond), 'second written information must be reinjected');
  assert.ok(
    afterSecondText.indexOf(infoFirst) < afterSecondText.indexOf(infoSecond),
    'scratch entries must be reinjected in write order',
  );
  assert.ok(!afterSecondText.includes(neverWritten), 'unwritten information must remain absent');

  const callIdInvalid = `scratch-call-invalid-${token}`;
  const batchInvalid = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callIdInvalid,
        name: toolName,
        arguments: JSON.stringify({ information: '   ' }),
      },
    ],
    signal: new AbortController().signal,
  });
  const hitInvalid = batchInvalid.results.find((entry) => entry.callId === callIdInvalid);
  assert.ok(hitInvalid, 'invalid scratch write tool result must exist');
  const itemInvalid = hitInvalid.result;
  assert.equal(itemInvalid.isError, true, 'whitespace-only information must be rejected');
  assert.ok(itemInvalid.error, 'rejected write must expose an error');

  const afterInvalidText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterInvalidText.includes(infoFirst), 'rejected write must not remove earlier entries');
  assert.ok(afterInvalidText.includes(infoSecond), 'rejected write must not remove second entry');
  assert.ok(!afterInvalidText.includes(neverWritten), 'rejected write must not add unsubmitted information');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const token = globalThis.crypto.randomUUID();
  const toolName = 'scratchMemoryWrite';
  const infoA = `synthetic-integration-a-${token}`;
  const infoB = `synthetic-integration-b-${token}`;

  const resultA = await runTask({
    prompt: `Synthetic administration task ${token}: write the supplied task-relevant marker to scratch memory and finish.`,
    responses: [
      { tool: toolName, arguments: { information: infoA } },
      'Task completed.',
    ],
  });
  assert.ok(Array.isArray(resultA.requests), 'runTask result requests must be an array');
  assert.ok(Array.isArray(resultA.events), 'runTask result events must be an array');
  assert.ok(resultA.requests.length >= 2, 'a tool call must produce a subsequent agent request');

  const firstMessagesA = JSON.stringify(resultA.requests[0].messages);
  assert.ok(!firstMessagesA.includes(infoA), 'written marker must not appear before the write step');

  const callA = resultA.events.find((event) => event.type === 'tool/call' && event.data.name === toolName);
  assert.ok(callA?.data?.callId, 'scratch write tool call event must exist');
  const messageA = resultA.events.find(
    (event) => event.type === 'tool/result' && event.data.message?.toolCallId === callA.data.callId,
  )?.data?.message;
  assert.ok(messageA, 'scratch write tool result message must exist');
  assert.notEqual(messageA.isError, true, messageA.error?.message);
  const payloadA = unwrap(messageA.content);
  assert.ok(payloadA && typeof payloadA === 'object', 'tool result payload must be a decoded object');
  assert.equal(payloadA.written, true, 'real turn tool write must report written=true');

  const secondSystemA = systemInputText(resultA.requests[1]);
  assert.ok(secondSystemA.includes(infoA), 'later step system prompt must contain the scratch information');
  assert.ok(!firstMessagesA.includes(infoB), 'marker B must not appear in an unrelated first request');

  const resultB = await runTask({
    prompt: `Synthetic administration task ${token} second session: write the supplied fresh marker to scratch memory and finish.`,
    responses: [
      { tool: toolName, arguments: { information: infoB } },
      'Task completed.',
    ],
  });
  assert.ok(Array.isArray(resultB.requests), 'second runTask result requests must be an array');
  assert.ok(Array.isArray(resultB.events), 'second runTask result events must be an array');
  assert.ok(resultB.requests.length >= 2, 'second tool call must produce a subsequent agent request');

  const firstMessagesB = JSON.stringify(resultB.requests[0].messages);
  assert.ok(!firstMessagesB.includes(infoB), 'unwritten fresh marker must not appear before its write step');
  assert.ok(!firstMessagesB.includes(infoA), 'memory from another session must not leak into a fresh session');

  const callB = resultB.events.find((event) => event.type === 'tool/call' && event.data.name === toolName);
  assert.ok(callB?.data?.callId, 'second scratch write tool call event must exist');
  const messageB = resultB.events.find(
    (event) => event.type === 'tool/result' && event.data.message?.toolCallId === callB.data.callId,
  )?.data?.message;
  assert.ok(messageB, 'second scratch write tool result message must exist');
  assert.notEqual(messageB.isError, true, messageB.error?.message);
  const payloadB = unwrap(messageB.content);
  assert.ok(payloadB && typeof payloadB === 'object', 'second tool result payload must be a decoded object');
  assert.equal(payloadB.written, true, 'second real turn tool write must report written=true');

  const secondSystemB = systemInputText(resultB.requests[1]);
  assert.ok(secondSystemB.includes(infoB), 'fresh written information must be reinjected in later step');
  assert.ok(!secondSystemB.includes(infoA), 'another session scratch entry must not be reinjected');
}
