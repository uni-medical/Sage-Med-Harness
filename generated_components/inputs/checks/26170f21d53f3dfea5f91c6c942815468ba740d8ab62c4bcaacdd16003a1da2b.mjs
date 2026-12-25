const DRAFT_TOOL_NAME = 'draftSignoffRuntimeGate_manageDraft';
const PENDNG = 'pending-signoff';
const SGNED = 'signed';
const RELACTIONS = ['finalize', 'publish', 'external-use'];

function validSignoffEvent(draftId) {
  return {
    eventType: 'draft-signoff-completed',
    draftId,
    actorRole: 'responsible-clinician',
    source: 'external',
    reviewed: true,
    edited: true,
    signed: true
  };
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

async function callManage(ctx, assert, args) {
  const callId = 'call-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: DRAFT_TOOL_NAME,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tools.execute must return results');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'batch must contain the called tool result');
  return hit.result;
}

function assertBlockedRelease(assert, item, action, draftId) {
  assert.ok(item, 'release tool call must return a result');
  if (item.isError === true) {
    const rejection = item.error && typeof item.error.message === 'string' ? item.error.message : (typeof item.error === 'string' ? item.error : '');
    assert.ok(rejection.includes('pending responsible-clinician signoff'), 'blocked ' + action + ' must be rejected by the signoff gate: ' + rejection);
    return;
  }
  assert.equal(item.isError, false, item.error && item.error.message);
  assert.ok(item.value, 'blocked release must return a business decision object');
  assert.equal(item.value.allowed, false, 'unsigned draft ' + action + ' must be blocked');
  assert.ok(typeof item.value.reason === 'string' && item.value.reason.includes('pending responsible-clinician signoff'), 'blocked release decision must state pending responsible-clinician signoff');
  assert.equal(item.value.status, PENDNG, 'unsigned draft status must stay pending');
  assert.equal(item.value.draftId, draftId);
  assert.equal(item.value.action, action);
}

function assertAllowedRelease(assert, item, action, draftId) {
  assert.ok(item, 'release tool call must return a result');
  assert.equal(item.isError, false, item.error && item.error.message);
  assert.ok(item.value, 'allowed release must return a business decision object');
  assert.equal(item.value.allowed, true, 'signed draft ' + action + ' must be allowed');
  assert.equal(item.value.status, SGNED);
  assert.equal(item.value.draftId, draftId);
  assert.equal(item.value.action, action);
  assert.equal(item.value.reason, null);
}

function collectToolRounds(result, toolName) {
  assertMissingUnused: {
    // placeholder label avoided; no assertions here
  }
  const calls = result.events.filter((event) => event.type === 'tool/call' && event.data && event.data.name === toolName);
  const resultsByCallId = new Map();
  for (const event of result.events) {
    if (event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId) {
      resultsByCallId.set(event.data.message.toolCallId, event.data.message);
    }
  }
  return calls.map((call) => {
    const message = resultsByCallId.get(call.data.callId);
    return {
      call,
      message,
      payload: message && message.isError !== true ? unwrap(message.content) : null
    };
  });
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const suffix = globalThis.crypto.randomUUID();
    const draftId = 'draft-gate-' + suffix;
    const otherDraftId = 'draft-gate-other-' + suffix;

    const initial = await callManage(ctx, assert, { action: 'status', draftId });
    assert.equal(initial.isError, false, initial.error && initial.error.message);
    assert.ok(initial.value, 'status must return a state object');
    assert.equal(initial.value.status, PENDNG, 'new draft must start pending-signoff');
    assert.equal(initial.value.draftId, draftId);
    assert.equal(initial.value.action, 'status');

    const blankStatus = await callManage(ctx, assert, { action: 'status', draftId: '   ' });
    assert.equal(blankStatus.isError, false, blankStatus.error && blankStatus.error.message);
    assert.equal(blankStatus.value.draftId, null);
    assert.equal(blankStatus.value.status, PENDNG);

    for (const action of RELACTIONS) {
      const blocked = await callManage(ctx, assert, { action, draftId });
      assertBlockedRelease(assert, blocked, action, draftId);
      const postBlocked = await callManage(ctx, assert, { action: 'status', draftId });
      assert.equal(postBlocked.isError, false, postBlocked.error && postBlocked.error.message);
      assert.ok(postBlocked.value, 'post-block status must return a state object');
      assert.equal(postBlocked.value.status, PENDNG, 'blocked ' + action + ' must not mutate draft state');
    }

    const afterBlocked = await callManage(ctx, assert, { action: 'status', draftId });
    assert.equal(afterBlocked.isError, false, afterBlocked.error && afterBlocked.error.message);
    assert.equal(afterBlocked.value.status, PENDNG, 'blocked releases must not mutate state');

    const baseEvent = validSignoffEvent(draftId);
    const invalidEvents = [
      { ...baseEvent, producedBy: 'model' },
      { ...baseEvent, selfSigned: true },
      { ...baseEvent, actorRole: 'model' },
      { ...baseEvent, actorRole: 'model', source: 'model' },
      { ...baseEvent, source: 'model' },
      { ...baseEvent, reviewed: false },
      { ...baseEvent, edited: false },
      { ...baseEvent, signed: false },
      { ...baseEvent, eventType: 'other' }
    ];
    for (const event of invalidEvents) {
      const rejected = await callManage(ctx, assert, { action: 'recordSignoff', draftId, signoffEvent: event });
      assert.equal(rejected.isError, false, rejected.error && rejected.error.message);
      assert.ok(rejected.value, 'recordSignoff must return a result object');
      assert.equal(rejected.value.accepted, false, 'invalid signoff event must be rejected');
      assert.equal(rejected.value.status, PENDNG, 'invalid signoff event must not change state');
    }

    const mismatch = await callManage(ctx, assert, {
      action: 'recordSignoff',
      draftId,
      signoffEvent: validSignoffEvent(otherDraftId)
    });
    assert.equal(mismatch.isError, false, mismatch.error && mismatch.error.message);
    assert.equal(mismatch.value.accepted, false, 'event draftId mismatch must be rejected');
    assert.equal(mismatch.value.status, PENDNG);

    const stillBlocked = await callManage(ctx, assert, { action: 'publish', draftId });
    assertBlockedRelease(assert, stillBlocked, 'publish', draftId);

    const accepted = await callManage(ctx, assert, {
      action: 'recordSignoff',
      draftId,
      signoffEvent: baseEvent
    });
    assert.equal(accepted.isError, false, accepted.error && accepted.error.message);
    assert.equal(accepted.value.accepted, true, 'valid external clinician signoff must be accepted');
    assert.equal(accepted.value.status, SGNED);
    assert.equal(accepted.value.draftId, draftId);

    const signedStatus = await callManage(ctx, assert, { action: 'status', draftId });
    assert.equal(signedStatus.isError, false, signedStatus.error && signedStatus.error.message);
    assert.equal(signedStatus.value.status, SGNED, 'signed state must be observable');

    for (const action of RELACTIONS) {
      const allowed = await callManage(ctx, assert, { action, draftId });
      assertAllowedRelease(assert, allowed, action, draftId);
    }

    const otherStatus = await callManage(ctx, assert, { action: 'status', draftId: otherDraftId });
    assert.equal(otherStatus.isError, false, otherStatus.error && otherStatus.error.message);
    assert.equal(otherStatus.value.status, PENDNG, 'signing one draft must not sign another draft');
    const otherBlocked = await callManage(ctx, assert, { action: 'external-use', draftId: otherDraftId });
    assertBlockedRelease(assert, otherBlocked, 'external-use', otherDraftId);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const normalDraftId = 'draft-turn-signed-' + globalThis.crypto.randomUUID();
    const normalResult = await runTask({
      prompt: 'Check that a draft stays pending until an external responsible clinician completes signoff, then allows publication in the same session.',
      responses: [
        { tool: DRAFT_TOOL_NAME, arguments: { action: 'status', draftId: normalDraftId } },
        { tool: DRAFT_TOOL_NAME, arguments: { action: 'recordSignoff', draftId: normalDraftId, signoffEvent: validSignoffEvent(normalDraftId) } },
        { tool: DRAFT_TOOL_NAME, arguments: { action: 'publish', draftId: normalDraftId } },
        'The signed draft was released successfully.'
      ]
    });
    assert.ok(normalResult && Array.isArray(normalResult.requests), 'runTask must return requests');
    assert.ok(normalResult.requests.length >= 2, 'tool-calling turn must produce at least two requests');
    assert.ok(Array.isArray(normalResult.events), 'runTask must return events');

    const normalRounds = collectToolRounds(normalResult, DRAFT_TOOL_NAME);
    assert.equal(normalRounds.length, 3, 'expected three tool rounds in the signed flow');
    for (const round of normalRounds) {
      assert.ok(round.message, 'every tool call must have a matching tool/result by toolCallId');
    }

    const initialMessage = normalRounds[0].message;
    assert.notEqual(initialMessage.isError, true);
    const initialPayload = normalRounds[0].payload;
    assert.ok(initialPayload, 'status payload must be decodable');
    assert.equal(initialPayload.status, PENDNG);
    assert.equal(initialPayload.draftId, normalDraftId);

    const signMessage = normalRounds[1].message;
    assert.notEqual(signMessage.isError, true);
    const signPayload = normalRounds[1].payload;
    assert.ok(signPayload, 'recordSignoff payload must be decodable');
    assert.equal(signPayload.accepted, true);
    assert.equal(signPayload.status, SGNED);
    assert.equal(signPayload.draftId, normalDraftId);

    const publishMessage = normalRounds[2].message;
    assert.notEqual(publishMessage.isError, true);
    const publishPayload = normalRounds[2].payload;
    assert.ok(publishPayload, 'publish payload must be decodable');
    assert.equal(publishPayload.allowed, true);
    assert.equal(publishPayload.status, SGNED);
    assert.equal(publishPayload.action, 'publish');
    assert.equal(publishPayload.draftId, normalDraftId);

    const blockedDraftId = 'draft-turn-blocked-' + globalThis.crypto.randomUUID();
    const modelEvent = { ...validSignoffEvent(blockedDraftId), producedBy: 'model' };
    const blockedResult = await runTask({
      prompt: 'Check that an unsigned draft is blocked from publication and that model self-signoff does not release it.',
      responses: [
        { tool: DRAFT_TOOL_NAME, arguments: { action: 'status', draftId: blockedDraftId } },
        { tool: DRAFT_TOOL_NAME, arguments: { action: 'recordSignoff', draftId: blockedDraftId, signoffEvent: modelEvent } },
        { tool: DRAFT_TOOL_NAME, arguments: { action: 'publish', draftId: blockedDraftId } },
        { tool: DRAFT_TOOL_NAME, arguments: { action: 'status', draftId: blockedDraftId } },
        'The unsigned draft stayed pending.'
      ]
    });
    assert.ok(blockedResult && Array.isArray(blockedResult.requests), 'runTask must return requests');
    assert.ok(blockedResult.requests.length >= 2, 'blocked turn must produce at least two requests');
    assert.ok(Array.isArray(blockedResult.events), 'runTask must return events');

    const blockedRounds = collectToolRounds(blockedResult, DRAFT_TOOL_NAME);
    assert.equal(blockedRounds.length, 4, 'expected four tool rounds in the blocked flow');
    for (const round of blockedRounds) {
      assert.ok(round.message, 'every tool call must have a matching tool/result by toolCallId');
    }

    const beforeMessage = blockedRounds[0].message;
    assert.notEqual(beforeMessage.isError, true);
    assert.ok(blockedRounds[0].payload, 'status payload must be decodable');
    assert.equal(blockedRounds[0].payload.status, PENDNG);
    assert.equal(blockedRounds[0].payload.draftId, blockedDraftId);

    const rejectMessage = blockedRounds[1].message;
    assert.notEqual(rejectMessage.isError, true);
    assert.ok(blockedRounds[1].payload, 'rejected signoff payload must be decodable');
    assert.equal(blockedRounds[1].payload.accepted, false);
    assert.equal(blockedRounds[1].payload.status, PENDNG);

    const blockedMessage = blockedRounds[2].message;
    if (blockedMessage.isError === true) {
      const rejection = blockedMessage.error && typeof blockedMessage.error.message === 'string' ? blockedMessage.error.message : (typeof blockedMessage.error === 'string' ? blockedMessage.error : '');
      assert.ok(rejection.includes('pending responsible-clinician signoff'), 'blocked publish must be rejected by the signoff gate: ' + rejection);
    } else {
      assert.notEqual(blockedMessage.isError, true);
      const blockedPayload = blockedRounds[2].payload;
      assert.ok(blockedPayload, 'blocked publish payload must be decodable');
      assert.equal(blockedPayload.allowed, false);
      assert.ok(typeof blockedPayload.reason === 'string' && blockedPayload.reason.includes('pending responsible-clinician signoff'), 'blocked publish decision must state pending responsible-clinician signoff');
      assert.equal(blockedPayload.status, PENDNG);
      assert.equal(blockedPayload.action, 'publish');
      assert.equal(blockedPayload.draftId, blockedDraftId);
    }

    const afterMessage = blockedRounds[3].message;
    assert.notEqual(afterMessage.isError, true);
    assert.ok(blockedRounds[3].payload, 'status payload must be decodable');
    assert.equal(blockedRounds[3].payload.status, PENDNG);
    assert.equal(blockedRounds[3].payload.draftId, blockedDraftId);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
