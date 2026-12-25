const toolName = 'retrieved-patch-dedup-filter';

function canonicalCoordinateKey(value, seen = new Set()) {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean' || kind === 'number') {
    return JSON.stringify(value);
  }
  if (kind !== 'object') throw new TypeError('coordinate must be JSON-serializable');
  if (seen.has(value)) throw new TypeError('coordinate must not be circular');
  seen.add(value);
  let encoded;
  if (Array.isArray(value)) {
    encoded = '[' + value.map((entry) => canonicalCoordinateKey(entry, seen)).join(',') + ']';
  } else {
    const keys = Object.keys(value).sort();
    encoded = '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalCoordinateKey(value[key], seen)).join(',') + '}';
  }
  seen.delete(value);
  return encoded;
}

function collectStrings(value, seen, out) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, seen, out);
  } else {
    for (const key of Object.keys(value)) collectStrings(value[key], seen, out);
  }
}

function assemblyText(assembly) {
  const chunks = [];
  collectStrings(assembly, new Set(), chunks);
  return chunks.join('\n');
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

async function executeRegisteredTool(ctx, args, agent) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {})
  });
  return batch.results.find((entry) => entry.callId === callId);
}

async function releaseAgentResource(created) {
  if (!created) return;
  if (typeof created.dispose === 'function') {
    await created.dispose();
    return;
  }
  if (created.agent && typeof created.agent.dispose === 'function') {
    await created.agent.dispose();
    return;
  }
  if (created.agent && typeof created.agent.close === 'function') {
    await created.agent.close();
    return;
  }
  if (created.agent && typeof created.agent.destroy === 'function') {
    await created.agent.destroy();
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(definitions.some((definition) => definition?.name === toolName), 'retrieved-patch-dedup-filter must be registered');

  const uid = globalThis.crypto.randomUUID();
  const a = { x: 10, y: 20, label: 'patch-a-' + uid };
  const b = { x: 11, y: 21, label: 'patch-b-' + uid };
  const c = { x: 12, y: 22, label: 'patch-c-' + uid };
  const keyA = canonicalCoordinateKey(a);
  const keyB = canonicalCoordinateKey(b);
  const keyC = canonicalCoordinateKey(c);

  const beforeText = assemblyText(await ctx.systemPrompt.assemble({}));
  assert.equal(beforeText.includes(uid), false, 'fresh probe must not be present in assembled prompt memory before retrieval');

  const firstHit = await executeRegisteredTool(ctx, { candidates: [a, b] });
  assert.ok(firstHit, 'first tool result is missing');
  const firstItem = firstHit.result;
  assert.equal(firstItem.isError, false, firstItem.error?.message);
  const firstValue = firstItem.value;
  assert.equal(firstValue.deduplicationEnabled, true, 'deduplication is enabled by default');
  assert.ok(Array.isArray(firstValue.filteredCandidates));
  assert.deepEqual(firstValue.filteredCandidates, [a, b]);
  assert.ok(Array.isArray(firstValue.retrievedPatchCoordinateKeys));
  assert.ok(firstValue.retrievedPatchCoordinateKeys.includes(keyA));
  assert.ok(firstValue.retrievedPatchCoordinateKeys.includes(keyB));

  const aReordered = { y: 20, x: 10, label: a.label };
  const secondHit = await executeRegisteredTool(ctx, { candidates: [aReordered, c, c] });
  assert.ok(secondHit, 'second tool result is missing');
  const secondItem = secondHit.result;
  assert.equal(secondItem.isError, false, secondItem.error?.message);
  const secondValue = secondItem.value;
  assert.ok(Array.isArray(secondValue.filteredCandidates));
  assert.equal(secondValue.filteredCandidates.length, 2);
  assert.deepEqual(secondValue.filteredCandidates, [c, c]);
  assert.ok(secondValue.retrievedPatchCoordinateKeys.includes(keyA));
  assert.ok(secondValue.retrievedPatchCoordinateKeys.includes(keyB));
  assert.ok(secondValue.retrievedPatchCoordinateKeys.includes(keyC));
  assert.equal(secondValue.retrievedPatchCoordinateKeys.filter((key) => key === keyC).length, 1);

  const afterText = assemblyText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterText.includes(a.label), 'assembled prompt memory should include a coordinate retrieved in an earlier round');
  assert.ok(afterText.includes(c.label), 'assembled prompt memory should include a newly retrieved coordinate');

  const sessionId1 = 'retrieved-dedup-session-1-' + uid;
  const sessionId2 = 'retrieved-dedup-session-2-' + uid;
  const created1 = await ctx.agents.create({ sessionId: sessionId1 });
  let created2;
  try {
    created2 = await ctx.agents.create({ sessionId: sessionId2 });
    const d = { x: 30, y: 40, label: 'patch-d-' + uid };
    const e = { x: 31, y: 41, label: 'patch-e-' + uid };
    const dReordered = { y: 40, x: 30, label: d.label };

    const s1Hit = await executeRegisteredTool(ctx, { candidates: [d] }, created1.agent);
    assert.ok(s1Hit, 'session 1 first tool result is missing');
    assert.equal(s1Hit.result.isError, false, s1Hit.result.error?.message);
    assert.deepEqual(s1Hit.result.value.filteredCandidates, [d]);

    const s2Hit = await executeRegisteredTool(ctx, { candidates: [d] }, created2.agent);
    assert.ok(s2Hit, 'session 2 first tool result is missing');
    assert.equal(s2Hit.result.isError, false, s2Hit.result.error?.message);
    assert.deepEqual(s2Hit.result.value.filteredCandidates, [d]);

    const s1SecondHit = await executeRegisteredTool(ctx, { candidates: [dReordered, e] }, created1.agent);
    assert.ok(s1SecondHit, 'session 1 second tool result is missing');
    assert.equal(s1SecondHit.result.isError, false, s1SecondHit.result.error?.message);
    assert.deepEqual(s1SecondHit.result.value.filteredCandidates, [e]);

    const bareHit = await executeRegisteredTool(ctx, { candidates: [d] });
    assert.ok(bareHit, 'default-scope tool result is missing');
    assert.equal(bareHit.result.isError, false, bareHit.result.error?.message);
    assert.deepEqual(bareHit.result.value.filteredCandidates, [d]);
  } finally {
    await releaseAgentResource(created2);
    await releaseAgentResource(created1);
  }

  const invalidHit = await executeRegisteredTool(ctx, { candidates: 'not-an-array-' + uid });
  assert.ok(invalidHit, 'invalid-call result is missing');
  const invalidItem = invalidHit.result;
  assert.equal(invalidItem.isError, true, 'non-array candidates must be rejected');
  assert.ok(invalidItem.error, 'rejected call must expose an error');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const uid = globalThis.crypto.randomUUID();
  const a = { x: 51, y: 61, label: 'integration-patch-a-' + uid };
  const b = { x: 52, y: 62, label: 'integration-patch-b-' + uid };

  const result = await runTask({
    prompt: 'Run one retrieval round through the retrieved-patch-dedup-filter tool and report completion.',
    responses: [
      { tool: toolName, arguments: { candidates: [a, b] } },
      'Retrieval de-duplication check completed.'
    ]
  });

  assert.ok(result, 'runTask must return a result');
  assert.ok(Array.isArray(result.requests), 'runTask requests must be an array');
  assert.ok(result.requests.length >= 2, 'a registered tool turn must produce at least two requests');
  assert.ok(Array.isArray(result.events), 'runTask events must be an array');

  const calls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === toolName);
  assert.ok(calls.length >= 1, 'tool/call event for registered tool is missing');
  const call = calls[0];
  const callId = call?.data?.callId;
  assert.ok(callId, 'tool/call event must include callId');

  const message = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === callId)?.data?.message;
  assert.ok(message, 'matching tool/result event is missing');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload must be an object');
  assert.equal(payload.deduplicationEnabled, true);
  assert.ok(Array.isArray(payload.filteredCandidates));
  assert.equal(payload.filteredCandidates.length, 2);
  assert.equal(payload.filteredCandidates[0]?.label, a.label);
  assert.equal(payload.filteredCandidates[1]?.label, b.label);
  assert.ok(Array.isArray(payload.retrievedPatchCoordinateKeys));
  assert.ok(payload.retrievedPatchCoordinateKeys.includes(canonicalCoordinateKey(a)));
  assert.ok(payload.retrievedPatchCoordinateKeys.includes(canonicalCoordinateKey(b)));
}
