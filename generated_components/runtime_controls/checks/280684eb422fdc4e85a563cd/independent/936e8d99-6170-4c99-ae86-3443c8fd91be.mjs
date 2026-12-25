const queueToolName = 'failureNonblockingQueue';
const workToolName = 'failureNonblockingWork';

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

async function callHostTool(ctx, assert, toolName, args) {
  const callId = globalThis.crypto.randomUUID();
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
  const hit = batch?.results?.find((entry) => entry.callId === callId);
  assert.ok(hit && hit.result, 'missing tool result for ' + toolName);
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const uid = globalThis.crypto.randomUUID();
    const queueId = 'fnb-runtime-' + uid;
    const itemA = 'exam-a-' + uid;
    const itemB = 'exam-b-' + uid;
    const itemC = 'exam-c-' + uid;
    const failureCode = 'MISSING_REPORT';
    const failureMessage = 'synthetic report missing ' + uid;

    const startRaw = await callHostTool(ctx, assert, queueToolName, {
      action: 'enqueue',
      queueId,
      items: [
        { id: itemA, tool: workToolName, arguments: { value: 'first-' + uid } },
        { id: itemB, tool: 'failureNonblockingMissingTool', arguments: { value: 'second-' + uid } },
        { id: itemC, tool: workToolName, arguments: { value: 'third-' + uid } }
      ]
    });
    assert.equal(startRaw.isError, false, startRaw.error?.message);
    const start = startRaw.value;
    assert.equal(start.accepted, true);
    assert.equal(start.queueId, queueId);
    assert.equal(start.state.status, 'running');
    assert.equal(start.state.currentId, itemA);
    assert.equal(start.state.processed.length, 0);
    assert.equal(start.state.failureRecords.length, 0);

    const reportRaw = await callHostTool(ctx, assert, queueToolName, {
      action: 'report',
      queueId,
      itemId: itemA,
      code: failureCode,
      message: failureMessage
    });
    assert.equal(reportRaw.isError, false, reportRaw.error?.message);
    const reported = reportRaw.value;
    assert.equal(reported.accepted, true);
    const state = reported.state;
    assert.equal(state.status, 'completed');
    assert.equal(state.currentId, null);
    assert.equal(state.failureRecords.length, 2);
    assert.equal(state.processed.length, 3);

    const recordA = state.failureRecords[0];
    assert.equal(recordA.queueId, queueId);
    assert.equal(recordA.itemId, itemA);
    assert.equal(recordA.tool, workToolName);
    assert.equal(recordA.position, 0);
    assert.equal(recordA.code, failureCode);
    assert.equal(recordA.message, failureMessage);
    assert.equal(recordA.remainingItemIds.length, 2);
    assert.equal(recordA.remainingItemIds[0], itemB);
    assert.equal(recordA.remainingItemIds[1], itemC);

    const recordB = state.failureRecords[1];
    assert.equal(recordB.queueId, queueId);
    assert.equal(recordB.itemId, itemB);
    assert.equal(recordB.tool, 'failureNonblockingMissingTool');
    assert.equal(recordB.position, 1);
    assert.ok(typeof recordB.code === 'string' && recordB.code.length > 0, 'subsequent failure code should be structured');
    assert.ok(typeof recordB.message === 'string' && recordB.message.length > 0, 'subsequent failure message should be structured');
    assert.equal(recordB.remainingItemIds.length, 1);
    assert.equal(recordB.remainingItemIds[0], itemC);

    assert.equal(state.processed[0].itemId, itemA);
    assert.equal(state.processed[0].ok, false);
    assert.equal(state.processed[0].code, failureCode);
    assert.equal(state.processed[1].itemId, itemB);
    assert.equal(state.processed[1].ok, false);
    assert.equal(state.processed[1].code, recordB.code);
    assert.equal(state.processed[2].itemId, itemC);
    assert.equal(state.processed[2].ok, true);
    assert.equal(state.processed[2].value.done, true);
    assert.equal(state.processed[2].value.value, 'third-' + uid);

    const inspectedRaw = await callHostTool(ctx, assert, queueToolName, {
      action: 'inspect',
      queueId
    });
    assert.equal(inspectedRaw.isError, false, inspectedRaw.error?.message);
    const inspected = inspectedRaw.value;
    assert.equal(inspected.found, true);
    assert.equal(inspected.state.status, 'completed');
    assert.equal(inspected.state.processed.length, 3);
    assert.equal(inspected.state.failureRecords.length, 2);

    const duplicateRaw = await callHostTool(ctx, assert, queueToolName, {
      action: 'report',
      queueId,
      itemId: itemA,
      code: 'DUP_EVENT',
      message: 'late duplicate event'
    });
    assert.equal(duplicateRaw.isError, false, duplicateRaw.error?.message);
    const duplicate = duplicateRaw.value;
    assert.equal(duplicate.accepted, false);
    assert.equal(duplicate.reason, 'queue-not-running');

    const afterDuplicateRaw = await callHostTool(ctx, assert, queueToolName, {
      action: 'inspect',
      queueId
    });
    assert.equal(afterDuplicateRaw.isError, false, afterDuplicateRaw.error?.message);
    assert.equal(afterDuplicateRaw.value.state.processed.length, 3);
    assert.equal(afterDuplicateRaw.value.state.failureRecords.length, 2);

    const duplicateQueueRaw = await callHostTool(ctx, assert, queueToolName, {
      action: 'enqueue',
      queueId,
      items: [
        { id: 'other-' + uid, tool: workToolName, arguments: { value: 'other-' + uid } }
      ]
    });
    assert.equal(duplicateQueueRaw.isError, false, duplicateQueueRaw.error?.message);
    assert.equal(duplicateQueueRaw.value.accepted, false);
    assert.equal(duplicateQueueRaw.value.reason, 'queue-id-taken');

    const missingQueueRaw = await callHostTool(ctx, assert, queueToolName, {
      action: 'inspect',
      queueId: 'fnb-runtime-unknown-' + uid
    });
    assert.equal(missingQueueRaw.isError, false, missingQueueRaw.error?.message);
    assert.equal(missingQueueRaw.value.found, false);

    const invalidRaw = await callHostTool(ctx, assert, queueToolName, {
      action: 'enqueue',
      queueId: 'fnb-runtime-invalid-' + uid,
      items: []
    });
    assert.equal(invalidRaw.isError, true);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const uid = globalThis.crypto.randomUUID();
    const queueId = 'fnb-turn-' + uid;
    const itemOne = 'turn-a-' + uid;
    const itemTwo = 'turn-b-' + uid;
    const failureMessage = 'turn synthetic failure ' + uid;

    const result = await runTask({
      prompt: '请调用 failureNonblockingQueue 创建合成队列并报告首项失败，然后简短确认。',
      responses: [
        {
          tool: queueToolName,
          arguments: {
            action: 'enqueue',
            queueId,
            items: [
              { id: itemOne, tool: workToolName, arguments: { value: 'turn-first-' + uid } },
              { id: itemTwo, tool: workToolName, arguments: { value: 'turn-after-' + uid } }
            ]
          }
        },
        {
          tool: queueToolName,
          arguments: {
            action: 'report',
            queueId,
            itemId: itemOne,
            code: 'MISSING_REPORT',
            message: failureMessage
          }
        },
        '已完成。'
      ]
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask should return requests');
    assert.ok(result.requests.length >= 2, 'expected at least two requests');
    assert.ok(Array.isArray(result.events), 'runTask should return events');

    const queueCalls = result.events.filter((event) => event.type === 'tool/call' && event.data.name === queueToolName);
    assert.ok(queueCalls.length >= 2, 'expected enqueue and report tool calls');
    const enqueueCall = queueCalls[0];
    const reportCall = queueCalls[1];
    assert.ok(enqueueCall.data?.callId);
    assert.ok(reportCall.data?.callId);

    const enqueueMessage = result.events.find(
      (event) => event.type === 'tool/result' && event.data.message?.toolCallId === enqueueCall.data.callId
    )?.data?.message;
    assert.ok(enqueueMessage);
    assert.notEqual(enqueueMessage.isError, true);
    const enqueuePayload = unwrap(enqueueMessage.content);
    assert.equal(enqueuePayload.accepted, true);
    assert.equal(enqueuePayload.queueId, queueId);
    assert.equal(enqueuePayload.state.currentId, itemOne);
    assert.equal(enqueuePayload.state.processed.length, 0);

    const reportMessage = result.events.find(
      (event) => event.type === 'tool/result' && event.data.message?.toolCallId === reportCall.data.callId
    )?.data?.message;
    assert.ok(reportMessage);
    assert.notEqual(reportMessage.isError, true);
    const reportPayload = unwrap(reportMessage.content);
    assert.equal(reportPayload.accepted, true);
    assert.equal(reportPayload.state.status, 'completed');
    assert.equal(reportPayload.state.currentId, null);
    assert.equal(reportPayload.state.failureRecords.length, 1);
    assert.equal(reportPayload.state.failureRecords[0].queueId, queueId);
    assert.equal(reportPayload.state.failureRecords[0].itemId, itemOne);
    assert.equal(reportPayload.state.failureRecords[0].position, 0);
    assert.equal(reportPayload.state.failureRecords[0].code, 'MISSING_REPORT');
    assert.equal(reportPayload.state.failureRecords[0].message, failureMessage);
    assert.equal(reportPayload.state.failureRecords[0].remainingItemIds.length, 1);
    assert.equal(reportPayload.state.failureRecords[0].remainingItemIds[0], itemTwo);
    assert.equal(reportPayload.state.processed.length, 2);
    assert.equal(reportPayload.state.processed[0].ok, false);
    assert.equal(reportPayload.state.processed[1].itemId, itemTwo);
    assert.equal(reportPayload.state.processed[1].ok, true);
    assert.equal(reportPayload.state.processed[1].value.done, true);
    assert.equal(reportPayload.state.processed[1].value.value, 'turn-after-' + uid);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
