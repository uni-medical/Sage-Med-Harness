const TOOL_NAME = 'confidenceGateFlagLock';
const LABEL_LOW = 'Low credibility';
const LABEL_MID = 'Medium credibility';
const LABEL_HIGH = 'High credibility';

function collectStrings(value, out = [], seen = new Set()) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (!value || typeof value !== 'object') {
    return out;
  }
  if (seen.has(value)) {
    return out;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out, seen);
    }
  } else {
    for (const key of Object.keys(value)) {
      collectStrings(value[key], out, seen);
    }
  }
  return out;
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some((definition) => definition && definition.name === TOOL_NAME),
    'tool ' + TOOL_NAME + ' must be registered'
  );

  const baseline = await ctx.systemPrompt.assemble({});
  const baselineText = collectStrings(baseline).join('\n');

  const runId = globalThis.crypto.randomUUID();
  const prefix = 'cg-rt-' + runId + '-';
  const low1Id = prefix + 'low1';
  const mid1Id = prefix + 'mid1';
  const high1Id = prefix + 'high1';
  const low2Id = prefix + 'low2';
  const mid2Id = prefix + 'mid2';
  const high2Id = prefix + 'high2';
  const invalidId = prefix + 'invalid';

  assert.equal(baselineText.includes(low1Id), false, 'baseline prompt must not yet contain the unique low node');

  const batch1 = [
    { id: low1Id, label: LABEL_LOW },
    { id: mid1Id, label: LABEL_MID },
    { id: high1Id, label: LABEL_HIGH }
  ];
  const call1Id = prefix + 'call1';
  const batchResult1 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: call1Id,
      name: TOOL_NAME,
      arguments: JSON.stringify({ nodes: batch1 })
    }],
    signal: new AbortController().signal
  });

  assert.ok(batchResult1 && Array.isArray(batchResult1.results), 'tools.execute must return a results array');
  const firstHit = batchResult1.results.find((entry) => entry.callId === call1Id);
  assert.ok(firstHit, 'first tool call result must be present');
  const firstItem = firstHit.result;
  assert.ok(firstItem, 'first tool call must contain a result');
  assert.equal(firstItem.isError, false, firstItem.error?.message);
  const firstValue = firstItem.value;
  assert.ok(
    firstValue && Array.isArray(firstValue.flagged) && Array.isArray(firstValue.locked),
    'tool must return flagged and locked arrays'
  );
  assert.equal(firstValue.applied, 3, 'all three input nodes must be applied');

  const firstOwnFlagged = firstValue.flagged.filter((node) => node.id.startsWith(prefix));
  const firstOwnLocked = firstValue.locked.filter((node) => node.id.startsWith(prefix));
  assert.equal(firstOwnFlagged.length, 1, 'only the Low credibility node may be flagged');
  assert.equal(firstOwnFlagged[0].id, low1Id);
  assert.equal(firstOwnFlagged[0].label, LABEL_LOW);
  assert.equal(firstOwnLocked.length, 2, 'Medium and High credibility nodes must be locked');
  const firstOwnLockedIds = firstOwnLocked.map((node) => node.id);
  assert.equal(firstOwnLockedIds.includes(mid1Id), true);
  assert.equal(firstOwnLockedIds.includes(high1Id), true);
  assert.equal(firstOwnLockedIds.includes(low1Id), false);
  assert.equal(firstValue.flagged.some((node) => node.id === mid1Id || node.id === high1Id), false);
  assert.equal(firstValue.locked.some((node) => node.id === low1Id), false);
  assert.equal(
    firstValue.flagged.every((node) => node.label === LABEL_LOW),
    true,
    'flagged set may contain only Low credibility nodes'
  );
  assert.equal(
    firstValue.locked.every((node) => node.label === LABEL_MID || node.label === LABEL_HIGH),
    true,
    'locked set may contain only Medium or High credibility nodes'
  );

  const assembledAfterFirst = await ctx.systemPrompt.assemble({});
  const promptAfterFirst = collectStrings(assembledAfterFirst).join('\n');
  assert.equal(promptAfterFirst.includes(low1Id), true, 'next-stage prompt must read the flagged low node');
  assert.equal(promptAfterFirst.includes(mid1Id), false, 'next-stage prompt must not expose locked Medium nodes');
  assert.equal(promptAfterFirst.includes(high1Id), false, 'next-stage prompt must not expose locked High nodes');

  const batch2 = [
    { id: low2Id, label: LABEL_LOW },
    { id: mid2Id, label: LABEL_MID },
    { id: high2Id, label: LABEL_HIGH }
  ];
  const call2Id = prefix + 'call2';
  const batchResult2 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: call2Id,
      name: TOOL_NAME,
      arguments: JSON.stringify({ nodes: batch2 })
    }],
    signal: new AbortController().signal
  });

  assert.ok(batchResult2 && Array.isArray(batchResult2.results), 'second tools.execute must return a results array');
  const secondHit = batchResult2.results.find((entry) => entry.callId === call2Id);
  assert.ok(secondHit, 'second tool call result must be present');
  const secondItem = secondHit.result;
  assert.ok(secondItem, 'second tool call must contain a result');
  assert.equal(secondItem.isError, false, secondItem.error?.message);
  const secondValue = secondItem.value;
  assert.ok(
    secondValue && Array.isArray(secondValue.flagged) && Array.isArray(secondValue.locked),
    'second tool result must contain flagged and locked arrays'
  );
  assert.equal(secondValue.applied, 3, 'all three second-batch nodes must be applied');

  const secondOwnFlagged = secondValue.flagged.filter((node) => node.id.startsWith(prefix));
  const secondOwnLocked = secondValue.locked.filter((node) => node.id.startsWith(prefix));
  const secondFlaggedIds = secondOwnFlagged.map((node) => node.id);
  const secondLockedIds = secondOwnLocked.map((node) => node.id);
  assert.equal(secondOwnFlagged.length, 2, 'both low nodes must be retained as discussion material');
  assert.equal(secondFlaggedIds.includes(low1Id), true);
  assert.equal(secondFlaggedIds.includes(low2Id), true);
  assert.equal(secondFlaggedIds.includes(mid1Id), false);
  assert.equal(secondFlaggedIds.includes(high1Id), false);
  assert.equal(secondFlaggedIds.includes(mid2Id), false);
  assert.equal(secondFlaggedIds.includes(high2Id), false);
  assert.equal(secondOwnLocked.length, 4, 'all Medium and High nodes must be locked');
  assert.equal(secondLockedIds.includes(mid1Id), true);
  assert.equal(secondLockedIds.includes(high1Id), true);
  assert.equal(secondLockedIds.includes(mid2Id), true);
  assert.equal(secondLockedIds.includes(high2Id), true);
  assert.equal(secondLockedIds.includes(low1Id), false);
  assert.equal(secondLockedIds.includes(low2Id), false);
  assert.equal(secondValue.flagged.every((node) => node.label === LABEL_LOW), true);
  assert.equal(
    secondValue.locked.every((node) => node.label === LABEL_MID || node.label === LABEL_HIGH),
    true
  );

  const assembledAfterSecond = await ctx.systemPrompt.assemble({});
  const promptAfterSecond = collectStrings(assembledAfterSecond).join('\n');
  assert.equal(promptAfterSecond.includes(low1Id), true);
  assert.equal(promptAfterSecond.includes(low2Id), true);
  assert.equal(promptAfterSecond.includes(mid1Id), false);
  assert.equal(promptAfterSecond.includes(high1Id), false);
  assert.equal(promptAfterSecond.includes(mid2Id), false);
  assert.equal(promptAfterSecond.includes(high2Id), false);

  const invalidCallId = prefix + 'call-invalid';
  const invalidBatchResult = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: invalidCallId,
      name: TOOL_NAME,
      arguments: JSON.stringify({
        nodes: [{ id: invalidId, label: 'Uncertain credibility' }]
      })
    }],
    signal: new AbortController().signal
  });
  assert.ok(invalidBatchResult && Array.isArray(invalidBatchResult.results), 'invalid tools.execute must return a results array');
  const invalidHit = invalidBatchResult.results.find((entry) => entry.callId === invalidCallId);
  assert.ok(invalidHit, 'invalid tool call result must be present');
  const invalidItem = invalidHit.result;
  assert.ok(invalidItem, 'invalid tool call must contain a result');
  assert.equal(invalidItem.isError, true, 'unknown credibility label must be rejected');

  const assembledAfterInvalid = await ctx.systemPrompt.assemble({});
  const promptAfterInvalid = collectStrings(assembledAfterInvalid).join('\n');
  assert.equal(promptAfterInvalid.includes(low1Id), true, 'rejected call must not erase retained low nodes');
  assert.equal(promptAfterInvalid.includes(low2Id), true, 'rejected call must not erase retained low nodes');
  assert.equal(promptAfterInvalid.includes(mid2Id), false);
  assert.equal(promptAfterInvalid.includes(high2Id), false);
  assert.equal(promptAfterInvalid.includes(invalidId), false, 'rejected input must not enter discussion focus');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runId = globalThis.crypto.randomUUID();
  const prefix = 'cg-int-' + runId + '-';
  const low1Id = prefix + 'low1';
  const mid1Id = prefix + 'mid1';
  const high1Id = prefix + 'high1';
  const high2Id = prefix + 'high2';

  const result1 = await runTask({
    prompt: '请按给定的置信度标签对合成逻辑节点批次执行分流，然后给出简短完成确认。',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          nodes: [
            { id: low1Id, label: LABEL_LOW },
            { id: mid1Id, label: LABEL_MID },
            { id: high1Id, label: LABEL_HIGH }
          ]
        }
      },
      '节点分流已完成。'
    ]
  });
  assert.ok(result1, 'first runTask must return a result');
  assert.ok(Array.isArray(result1.requests), 'first runTask must expose requests');
  assert.equal(result1.requests.length >= 2, true, 'tool round must produce at least two model requests');
  assert.ok(Array.isArray(result1.events), 'first runTask must expose events');

  const call1 = result1.events.find(
    (event) => event && event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME
  );
  assert.ok(call1 && call1.data && call1.data.callId, 'first runTask must contain a tool/call event with callId');

  const message1 = result1.events.find(
    (event) =>
      event &&
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === call1.data.callId
  )?.data?.message;
  assert.ok(message1, 'first tool/result message must match the tool/call callId');
  assert.notEqual(message1.isError, true, 'first tool call must not fail');

  const payload1 = unwrap(message1.content);
  assert.ok(payload1 && typeof payload1 === 'object', 'first tool payload must decode to an object');
  assert.ok(
    Array.isArray(payload1.flagged) && Array.isArray(payload1.locked),
    'first tool payload must contain flagged and locked arrays'
  );

  const firstFlagged = payload1.flagged.filter((node) => node.id.startsWith(prefix));
  const firstLocked = payload1.locked.filter((node) => node.id.startsWith(prefix));
  assert.equal(firstFlagged.length, 1, 'only the Low credibility node may be flagged');
  assert.equal(firstFlagged[0].id, low1Id);
  assert.equal(firstFlagged[0].label, LABEL_LOW);
  assert.equal(firstLocked.length, 2, 'Medium and High credibility nodes must be locked');
  const firstLockedIds = firstLocked.map((node) => node.id);
  assert.equal(firstLockedIds.includes(mid1Id), true);
  assert.equal(firstLockedIds.includes(high1Id), true);
  assert.equal(firstLockedIds.includes(low1Id), false);
  assert.equal(payload1.flagged.some((node) => node.id === mid1Id || node.id === high1Id), false);
  assert.equal(payload1.locked.some((node) => node.id === low1Id), false);

  const result2 = await runTask({
    prompt: '请在另一个独立会话中对新的合成逻辑节点批次执行标签分流，然后给出简短完成确认。',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          nodes: [{ id: high2Id, label: LABEL_HIGH }]
        }
      },
      '第二个独立会话的分流已完成。'
    ]
  });
  assert.ok(result2, 'second runTask must return a result');
  assert.ok(Array.isArray(result2.requests), 'second runTask must expose requests');
  assert.equal(result2.requests.length >= 2, true, 'tool round must produce at least two model requests');
  assert.ok(Array.isArray(result2.events), 'second runTask must expose events');

  const call2 = result2.events.find(
    (event) => event && event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME
  );
  assert.ok(call2 && call2.data && call2.data.callId, 'second runTask must contain a tool/call event with callId');

  const message2 = result2.events.find(
    (event) =>
      event &&
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === call2.data.callId
  )?.data?.message;
  assert.ok(message2, 'second tool/result message must match the tool/call callId');
  assert.notEqual(message2.isError, true, 'second tool call must not fail');

  const payload2 = unwrap(message2.content);
  assert.ok(payload2 && typeof payload2 === 'object', 'second tool payload must decode to an object');
  assert.ok(
    Array.isArray(payload2.flagged) && Array.isArray(payload2.locked),
    'second tool payload must contain flagged and locked arrays'
  );

  assert.equal(payload2.flagged.length, 0, 'independent session must not inherit flagged low nodes');
  assert.equal(payload2.flagged.some((node) => node.id === low1Id), false, 'session 1 low node must not leak');
  assert.equal(payload2.locked.some((node) => node.id === high2Id), true, 'High node must be locked in its own session');
  assert.equal(
    payload2.locked.some((node) => node.id === high2Id && node.label === LABEL_HIGH),
    true,
    'locked node must retain its supplied High credibility label'
  );
  assert.equal(
    payload2.locked.some((node) => node.id === low1Id || node.id === mid1Id || node.id === high1Id),
    false,
    'session 1 nodes must not leak into session 2'
  );
}
