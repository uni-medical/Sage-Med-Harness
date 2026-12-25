function flattenText(value, depth = 0, seen = []) {
  if (value === null || typeof value === 'undefined') return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'object') return '';
  if (depth > 8) return '';
  if (seen.indexOf(value) !== -1) return '';
  seen.push(value);
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      parts.push(flattenText(item, depth + 1, seen));
    }
    return parts.join(' ');
  }
  const parts = [];
  for (const key of Object.keys(value)) {
    parts.push(flattenText(value[key], depth + 1, seen));
  }
  return parts.join(' ');
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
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
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function callRuntimeTool(ctx, assert, toolName, args) {
  const callId = 'rc-call-' + globalThis.crypto.randomUUID();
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
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool result missing for ' + toolName);
  return hit.result;
}

async function callRuntimeToolOk(ctx, assert, toolName, args) {
  const item = await callRuntimeTool(ctx, assert, toolName, args);
  assert.equal(
    item.isError,
    false,
    item.error && item.error.message ? item.error.message : ('unexpected error from ' + toolName)
  );
  return item.value;
}

async function assembleText(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  return flattenText(assembled);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const recordedId = 'rc-doc-' + suffix;
  const freshId = 'rc-fresh-' + suffix;
  const summary = 'rc-summary-' + suffix;
  const duplicateSummary = 'rc-duplicate-' + suffix;
  const expectedLine = '[' + recordedId + '] ' + summary;

  try {
    const initialReset = await callRuntimeToolOk(ctx, assert, 'medCtxMemReset', {});
    assert.equal(initialReset.reset, true, 'memory bank reset must report true');

    const before = await assembleText(ctx);
    assert.ok(!before.includes('Recorded memory bank entries'), 'empty bank must not emit the memory section header');
    assert.ok(!before.includes(summary), 'empty bank must not inject the summary');

    const recorded = await callRuntimeToolOk(ctx, assert, 'medCtxMemRecord', {
      entries: [{ id: recordedId, summary: summary }]
    });
    assert.ok(Array.isArray(recorded.added), 'recorded.added must be an array');
    assert.equal(recorded.added.length, 1, 'first record must add one entry');
    assert.equal(recorded.added[0].id, recordedId, 'recorded entry must keep its id');
    assert.equal(recorded.added[0].summary, summary, 'recorded entry must keep its summary');
    assert.equal(recorded.dupKeys.length, 0, 'first record must not report duplicates');
    assert.equal(recorded.total, 1, 'bank must contain exactly the first recorded entry');

    const after = await assembleText(ctx);
    assert.ok(after.includes('Recorded memory bank entries'), 'recorded bank must emit the memory section header');
    assert.ok(after.includes(expectedLine), 'recorded id and summary must be injected into the next prompt context');

    const duplicate = await callRuntimeToolOk(ctx, assert, 'medCtxMemRecord', {
      entries: [{ id: recordedId, summary: duplicateSummary }]
    });
    assert.equal(duplicate.added.length, 0, 'duplicate record must not be added');
    assert.equal(duplicate.dupKeys.length, 1, 'duplicate record must report one duplicate key');
    assert.equal(duplicate.dupKeys[0], recordedId, 'duplicate key must match the recorded id');
    assert.equal(duplicate.total, 1, 'duplicate record must not increase the bank size');

    const afterDuplicate = await assembleText(ctx);
    assert.ok(afterDuplicate.includes(expectedLine), 'original recorded entry must remain in context');
    assert.ok(!afterDuplicate.includes(duplicateSummary), 'duplicate summary must not replace the recorded summary');

    const checked = await callRuntimeToolOk(ctx, assert, 'medCtxMemCheck', {
      items: [{ id: recordedId }, { id: freshId }]
    });
    assert.ok(Array.isArray(checked.fresh), 'checked.fresh must be an array');
    assert.ok(Array.isArray(checked.recorded), 'checked.recorded must be an array');
    assert.equal(checked.fresh.length, 1, 'only the unrecorded candidate must remain fresh');
    assert.equal(checked.fresh[0].id, freshId, 'fresh candidate id must match');
    assert.equal(checked.recorded.length, 1, 'recorded candidate must be returned for reuse');
    assert.equal(checked.recorded[0].id, recordedId, 'reused entry id must match');
    assert.equal(checked.recorded[0].summary, summary, 'reused entry summary must match');

    const emptyRecord = await callRuntimeToolOk(ctx, assert, 'medCtxMemRecord', { entries: [] });
    assert.equal(emptyRecord.added.length, 0, 'empty record list must add nothing');
    assert.equal(emptyRecord.dupKeys.length, 0, 'empty record list must report no duplicates');
    assert.equal(emptyRecord.total, 1, 'empty record list must preserve the bank size');

    const invalid = await callRuntimeTool(ctx, assert, 'medCtxMemRecord', {
      entries: 'not-json-' + suffix
    });
    assert.equal(invalid.isError, true, 'malformed entries JSON string must be rejected');
    assert.ok(invalid.error, 'rejected call must include an error');

    const afterInvalid = await assembleText(ctx);
    assert.ok(afterInvalid.includes(expectedLine), 'rejected call must not remove the recorded entry');

    const finalReset = await callRuntimeToolOk(ctx, assert, 'medCtxMemReset', {});
    assert.equal(finalReset.reset, true, 'memory bank reset must report true');
    const afterReset = await assembleText(ctx);
    assert.ok(!afterReset.includes('Recorded memory bank entries'), 'reset must remove the memory section header');
    assert.ok(!afterReset.includes(summary), 'reset must remove the recorded summary from context');
  } finally {
    await callRuntimeTool(ctx, assert, 'medCtxMemReset', {});
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const recordedId = 'rc-int-doc-' + suffix;
  const freshId = 'rc-int-fresh-' + suffix;
  const summary = 'rc-int-summary-' + suffix;
  const promptLine = '[' + recordedId + '] ' + summary;

  const result = await runTask({
    prompt: 'Record the supplied memory entry with medCtxMemRecord, then check overlapping retrieval candidates with medCtxMemCheck, and finish.',
    responses: [
      {
        tool: 'medCtxMemRecord',
        arguments: {
          entries: [{ id: recordedId, summary: summary }]
        }
      },
      {
        tool: 'medCtxMemCheck',
        arguments: {
          items: [{ id: recordedId }, { id: freshId }]
        }
      },
      'Completed the memory bank check.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask requests missing');
  assert.ok(Array.isArray(result.events), 'runTask events missing');
  assert.ok(result.requests.length >= 2, 'runTask must issue at least two model requests');

  const initialText = flattenText(result.requests[0]);
  assert.ok(!initialText.includes('Recorded memory bank entries'), 'initial request must not contain the memory bank section');

  let laterText = '';
  for (let index = 1; index < result.requests.length; index += 1) {
    laterText += ' ' + flattenText(result.requests[index]);
  }
  assert.ok(laterText.includes('Recorded memory bank entries'), 'subsequent request must include the recorded memory bank section');
  assert.ok(laterText.includes(promptLine), 'subsequent request must inject the recorded id and summary line');

  const recordCall = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'medCtxMemRecord');
  assert.ok(recordCall && recordCall.data && recordCall.data.callId, 'medCtxMemRecord tool/call event missing');

  const recordResult = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === recordCall.data.callId);
  assert.ok(recordResult && recordResult.data && recordResult.data.message, 'medCtxMemRecord tool/result event missing');

  const recordMessage = recordResult.data.message;
  assert.notEqual(recordMessage.isError, true, 'medCtxMemRecord returned an error');
  const recordPayload = decodeToolPayload(recordMessage.content);
  assert.ok(recordPayload && Array.isArray(recordPayload.added), 'record payload must include the added array');
  assert.equal(recordPayload.added.length, 1, 'record tool must add exactly one entry in a fresh run');
  assert.equal(recordPayload.added[0].id, recordedId, 'recorded entry id must match');
  assert.equal(recordPayload.added[0].summary, summary, 'recorded entry summary must match');
  assert.ok(Array.isArray(recordPayload.dupKeys), 'record payload must include the dupKeys array');
  assert.equal(recordPayload.dupKeys.length, 0, 'record tool must report no duplicates');
  assert.equal(recordPayload.total, 1, 'fresh run bank must contain one entry after record');

  const checkCall = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'medCtxMemCheck');
  assert.ok(checkCall && checkCall.data && checkCall.data.callId, 'medCtxMemCheck tool/call event missing');

  const checkResult = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === checkCall.data.callId);
  assert.ok(checkResult && checkResult.data && checkResult.data.message, 'medCtxMemCheck tool/result event missing');

  const checkMessage = checkResult.data.message;
  assert.notEqual(checkMessage.isError, true, 'medCtxMemCheck returned an error');
  const checkPayload = decodeToolPayload(checkMessage.content);
  assert.ok(checkPayload && Array.isArray(checkPayload.fresh), 'check payload must include the fresh array');
  assert.ok(Array.isArray(checkPayload.recorded), 'check payload must include the recorded array');
  assert.equal(checkPayload.fresh.length, 1, 'check tool must leave only the unrecorded candidate fresh');
  assert.equal(checkPayload.fresh[0].id, freshId, 'fresh candidate id must match');
  assert.equal(checkPayload.recorded.length, 1, 'check tool must return the recorded candidate for reuse');
  assert.equal(checkPayload.recorded[0].id, recordedId, 'reused candidate id must match');
  assert.equal(checkPayload.recorded[0].summary, summary, 'reused candidate summary must match');
}
