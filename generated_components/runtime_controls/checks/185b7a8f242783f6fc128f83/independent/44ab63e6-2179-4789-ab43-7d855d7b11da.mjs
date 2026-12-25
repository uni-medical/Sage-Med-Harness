async function executeTool(ctx, assert, toolName, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool result was not returned for call ' + callId);
  assert.ok(hit.result, 'tool result envelope is missing');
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
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const uid = globalThis.crypto.randomUUID();
  const toolName = 'high-watermark-batch-skip';
  const cohartId = 'synthetic-cohort-' + uid;
  const otherCohartId = 'synthetic-cohort-other-' + uid;
  const previous = { syntheticRun: 'prev-' + uid, revision: 7 };

  const recordA = 'rec-' + uid + '-a';
  const recordB = 'rec-' + uid + '-b';
  const recordC = 'rec-' + uid + '-c';
  const recordD = 'rec-' + uid + '-d';

  const firstRecords = [
    { recordId: recordB, position: 420 },
    { recordId: recordA, position: 410 }
  ];

  const firstEnvelope = await executeTool(ctx, assert, toolName, {
    cohartId,
    records: firstRecords,
    previousResult: previous
  });
  assert.equal(firstEnvelope.isError, false, firstEnvelope.error?.message);
  const first = firstEnvelope.value;

  // Initial watermark is null, so both records are new; sorted by position:
  // a(410), b(420); includedCount = 2; watermark advances to max position 420.
  assert.equal(first.cohartId, cohartId);
  assert.equal(first.decision, 'scheduled');
  assert.equal(first.runBatch, true);
  assert.equal(first.skipped, false);
  assert.equal(first.reusedPreviousResult, false);
  assert.equal(first.includedCount, 2);
  assert.ok(Array.isArray(first.includedRecordIds));
  assert.equal(first.includedRecordIds.length, 2);
  assert.equal(first.includedRecordIds[0], recordA);
  assert.equal(first.includedRecordIds[1], recordB);
  assert.equal(first.watermark, 420);
  assert.equal(first.reusedResult, null);
  assert.equal(first.message, '2 new patients were included in this screening run.');

  // Re-submitting the same records: positions 420 and 410 are not greater
  // than watermark 420, so the run is skipped and the previous result is reused.
  const replayEnvelope = await executeTool(ctx, assert, toolName, {
    cohartId,
    records: firstRecords
  });
  assert.equal(replayEnvelope.isError, false, replayEnvelope.error?.message);
  const replay = replayEnvelope.value;

  assert.equal(replay.decision, 'skipped');
  assert.equal(replay.runBatch, false);
  assert.equal(replay.skipped, true);
  assert.equal(replay.reusedPreviousResult, true);
  assert.equal(replay.includedCount, 0);
  assert.ok(Array.isArray(replay.includedRecordIds));
  assert.equal(replay.includedRecordIds.length, 0);
  assert.equal(replay.watermark, 420);
  assert.ok(replay.reusedResult, 'reusedResult should contain the stored previous result');
  assert.equal(replay.reusedResult.syntheticRun, 'prev-' + uid);
  assert.equal(replay.reusedResult.revision, 7);
  assert.equal(replay.message, 'No new laboratory data were detected; previous screening results were reused.');

  // Boundary: position 420 equals the watermark and is not new; position 430 is new.
  const thirdRecords = firstRecords.concat([
    { recordId: recordD, position: 420 },
    { recordId: recordC, position: 430 }
  ]);
  const thirdEnvelope = await executeTool(ctx, assert, toolName, {
    cohartId,
    records: thirdRecords
  });
  assert.equal(thirdEnvelope.isError, false, thirdEnvelope.error?.message);
  const third = thirdEnvelope.value;

  assert.equal(third.decision, 'scheduled');
  assert.equal(third.runBatch, true);
  assert.equal(third.skipped, false);
  assert.equal(third.reusedPreviousResult, false);
  assert.equal(third.includedCount, 1);
  assert.ok(Array.isArray(third.includedRecordIds));
  assert.equal(third.includedRecordIds.length, 1);
  assert.equal(third.includedRecordIds[0], recordC);
  assert.equal(third.watermark, 430);
  assert.equal(third.reusedResult, null);
  assert.equal(third.message, '1 new patients were included in this screening run.');

  // State is isolated by cohartId: a different cohartId starts at a null watermark.
  const otherEnvelope = await executeTool(ctx, assert, toolName, {
    cohartId: otherCohartId,
    records: firstRecords
  });
  assert.equal(otherEnvelope.isError, false, otherEnvelope.error?.message);
  const other = otherEnvelope.value;

  assert.equal(other.cohartId, otherCohartId);
  assert.equal(other.decision, 'scheduled');
  assert.equal(other.runBatch, true);
  assert.equal(other.includedCount, 2);
  assert.equal(other.includedRecordIds[0], recordA);
  assert.equal(other.includedRecordIds[1], recordB);
  assert.equal(other.watermark, 420);

  // Invalid input: a negative position must be rejected by the host.
  const invalidEnvelope = await executeTool(ctx, assert, toolName, {
    cohartId,
    records: [{ recordId: 'rec-' + uid + '-bad', position: -1 }]
  });
  assert.equal(invalidEnvelope.isError, true, 'negative position must be rejected');
  assert.ok(invalidEnvelope.error, 'invalid tool call should provide an error');

  // The rejected call must not have advanced or corrupted the stored state.
  const afterInvalidEnvelope = await executeTool(ctx, assert, toolName, {
    cohartId,
    records: []
  });
  assert.equal(afterInvalidEnvelope.isError, false, afterInvalidEnvelope.error?.message);
  const afterInvalid = afterInvalidEnvelope.value;

  assert.equal(afterInvalid.decision, 'skipped');
  assert.equal(afterInvalid.runBatch, false);
  assert.equal(afterInvalid.skipped, true);
  assert.equal(afterInvalid.reusedPreviousResult, true);
  assert.equal(afterInvalid.includedCount, 0);
  assert.equal(afterInvalid.watermark, 430);
  assert.ok(afterInvalid.reusedResult, 'reusedResult should still contain the stored previous result');
  assert.equal(afterInvalid.reusedResult.syntheticRun, 'prev-' + uid);
  assert.equal(afterInvalid.message, 'No new laboratory data were detected; previous screening results were reused.');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const uid = globalThis.crypto.randomUUID();
  const toolName = 'high-watermark-batch-skip';
  const cohartId = 'integration-cohort-' + uid;
  const previous = { integrationTag: 'prev-' + uid, marker: 9 };

  const recordA = 'int-' + uid + '-a';
  const recordB = 'int-' + uid + '-b';
  const records = [
    { recordId: recordB, position: 520 },
    { recordId: recordA, position: 510 }
  ];

  const taskResult = await runTask({
    prompt: 'Run the registered high-watermark batch-skip tool on the synthetic laboratory records and report its decision.',
    responses: [
      { tool: toolName, arguments: { cohartId, records, previousResult: previous } },
      'Synthetic batch screening decision recorded.'
    ]
  });

  assert.ok(taskResult, 'runTask returned no result');
  assert.ok(Array.isArray(taskResult.requests), 'runTask requests must be an array');
  assert.ok(taskResult.requests.length >= 2, 'runTask must produce at least a tool turn and a completion turn');
  assert.ok(Array.isArray(taskResult.events), 'runTask events must be an array');

  const call = taskResult.events.find((event) => event.type === 'tool/call' && event.data?.name === toolName);
  assert.ok(call, 'tool/call event for the registered tool was not found');
  assert.ok(call.data?.callId, 'tool/call event is missing callId');

  const resultEvent = taskResult.events.find((event) => (
    event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId
  ));
  assert.ok(resultEvent, 'matching tool/result event was not found');
  const message = resultEvent.data?.message;
  assert.ok(message, 'tool/result message is missing');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload must be an object');

  // Initial watermark is null, so both positions 510 and 520 are new; sorted order is
  // a(510), b(520); includedCount = 2; watermark advances to 520.
  assert.equal(payload.cohartId, cohartId);
  assert.equal(payload.decision, 'scheduled');
  assert.equal(payload.runBatch, true);
  assert.equal(payload.skipped, false);
  assert.equal(payload.reusedPreviousResult, false);
  assert.equal(payload.includedCount, 2);
  assert.ok(Array.isArray(payload.includedRecordIds));
  assert.equal(payload.includedRecordIds.length, 2);
  assert.equal(payload.includedRecordIds[0], recordA);
  assert.equal(payload.includedRecordIds[1], recordB);
  assert.equal(payload.watermark, 520);
  assert.equal(payload.reusedResult, null);
  assert.equal(payload.message, '2 new patients were included in this screening run.');
}
