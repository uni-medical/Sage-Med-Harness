const TOOL_NAME = 'medgate-drop-irrelevant-pipeline';

function unWrap(raw) {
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
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some((definition) => definition === TOOL_NAME || definition?.name === TOOL_NAME),
    'medgate-drop-irrelevant-pipeline must be registered'
  );

  const token = globalThis.crypto.randomUUID();
  const keepId = `medgate-keep-${token}`;
  const dropId = `medgate-drop-${token}`;
  const keep2Id = `medgate-keep2-${token}`;

  const callTool = async (args, callId) => {
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool execution must return a results array');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool call result must exist');
    return hit.result;
  };

  const firstRaw = await callTool({
    evidence: [
      { id: keepId, text: 'synthetic relevant evidence' },
      { id: dropId, text: 'synthetic irrelevant evidence marked upstream', relevant: false }
    ]
  }, `medgate-call-${token}-1`);

  assert.equal(firstRaw.isError, false, firstRaw.error?.message);
  const first = firstRaw.value;
  assert.ok(first && typeof first === 'object', 'tool must return an object payload');
  assert.equal(first.enabeld, true, 'pipeline control must be enabled');
  const firstIds = first.downstreamEvidence.map((item) => item.id);
  assert.deepEqual(firstIds, [keepId], 'only relevant evidence may reach downstream');
  assert.ok(first.excludedIds.includes(dropId), 'marked irrelevant evidence must be excluded');
  assert.ok(!first.excludedIds.includes(keepId), 'relevant evidence must not be excluded');
  assert.ok(first.removedIds.includes(dropId), 'marked irrelevant evidence must be recorded as removed');
  assert.ok(!first.removedIds.includes(keepId), 'relevant evidence must not be recorded as removed');

  const secondRaw = await callTool({
    evidence: [
      { id: dropId, text: 'previously removed evidence re-offered' },
      { id: keep2Id, text: 'synthetic second relevant evidence' }
    ]
  }, `medgate-call-${token}-2`);

  assert.equal(secondRaw.isError, false, secondRaw.error?.message);
  const second = secondRaw.value;
  const secondIds = second.downstreamEvidence.map((item) => item.id);
  assert.deepEqual(secondIds, [keepId, keep2Id], 'retained evidence preserves order and removed evidence stays out');
  assert.ok(second.excludedIds.includes(dropId), 'previously removed evidence must remain excluded on re-offer');
  assert.ok(second.removedIds.includes(dropId), 'removal state must persist for the session pipeline');

  const invalidRaw = await callTool({
    evidence: [{ text: 'synthetic evidence without id' }]
  }, `medgate-call-${token}-3`);

  assert.equal(invalidRaw.isError, true, 'evidence lacking a non-empty string id must be rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const token = globalThis.crypto.randomUUID();
  const keepId = `medgate-round-keep-${token}`;
  const dropId = `medgate-round-drop-${token}`;

  const result = await runTask({
    prompt: 'Run the evidence pipeline with the supplied evidence and report the downstream result.',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          evidence: [
            { id: keepId, text: 'synthetic relevant round evidence' },
            { id: dropId, text: 'synthetic irrelevant round evidence marked upstream', relevant: false }
          ]
        }
      },
      'Completed the evidence pipeline check.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
  assert.ok(result.requests.length >= 2, 'the tool round and final confirmation must both run');
  assert.ok(Array.isArray(result.events), 'runTask must return an events array');

  const call = result.events.find((event) => event.type === 'tool/call' && event.data?.name === TOOL_NAME);
  assert.ok(call?.data?.callId, 'tool/call event with a callId must exist');

  const message = result.events.find(
    (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'matching tool/result message must exist');
  assert.notEqual(message.isError, true, 'tool execution must not return a protocol error');

  const payload = unWrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool result payload must be an object');
  assert.equal(payload.enabeld, true, 'pipeline control must be enabled in the real round');

  const downstreamIds = payload.downstreamEvidence.map((item) => item.id);
  assert.ok(downstreamIds.includes(keepId), 'relevant evidence must reach downstream in the real round');
  assert.ok(!downstreamIds.includes(dropId), 'irrelevant evidence must not reach downstream in the real round');
  assert.ok(payload.excludedIds.includes(dropId), 'irrelevant evidence must be listed as excluded');
  assert.ok(payload.removedIds.includes(dropId), 'irrelevant evidence must be recorded as removed');
}
