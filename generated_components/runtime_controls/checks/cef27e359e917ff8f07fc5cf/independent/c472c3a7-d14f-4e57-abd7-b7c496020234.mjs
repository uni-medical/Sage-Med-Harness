const TOOL_NAME = 'end_intent_observation';
const VALID_TOOL = TOOL_NAME;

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

function checkSummaryAction(action, assert) {
  assert.ok(action, 'expected a control action');
  assert.equal(action.type, 'send-summary-prompt');
  assert.equal(typeof action.instruction, 'string');
  assert.ok(action.instruction.toLowerCase().includes('summary'), 'summary instruction required');
  assert.ok(
    action.instruction.toLowerCase().includes('continue'),
    'continue question required'
  );
}

async function callTool(ctx, args, agent) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {})
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  if (!hit) return { missing: true, callId };
  return { item: hit.result, callId };
}

function toolValue(item, assert) {
  assert.equal(item.isError, false, item.error?.message || 'tool execution failed');
  return item.value;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const defs = ctx.tools.definitions();
  const def = defs.find((d) => d.name === TOOL_NAME);
  assert.ok(def, 'end_intent_observation tool must be registered');
  assert.equal(typeof def.execute, 'function');

  const prefix = globalThis.crypto.randomUUID();

  // Positive path: trigger -> summary prompt -> client continues -> active.
  const s1 = `runtime-positive-${prefix}`;
  {
    const noIntent = await callTool(ctx, {
      sessionId: s1, kind: 'utterance', role: 'client', endIntent: false
    });
    assert.ok(!noIntent.missing);
    const noIntentVal = toolValue(noIntent.item, assert);
    // Not detected: state stays active, no action, no change.
    assert.equal(noIntentVal.accepted, true);
    assert.equal(noIntentVal.status, 'active');
    assert.equal(noIntentVal.action, null);
    assert.equal(noIntentVal.changed, false);

    const prompted = await callTool(ctx, {
      sessionId: s1, kind: 'utterance', role: 'client', endIntent: true
    });
    const promptedVal = toolValue(prompted.item, assert);
    // End intent detected: pending-client-reply with summary prompt.
    assert.equal(promptedVal.accepted, true);
    assert.equal(promptedVal.status, 'pending-client-reply');
    assert.equal(promptedVal.changed, true);
    checkSummaryAction(promptedVal.action, assert);
    if ('delivered' in promptedVal.action) {
      assert.equal(promptedVal.action.delivered, false);
    }

    const duplicate = await callTool(ctx, {
      sessionId: s1, kind: 'utterance', role: 'counsellor', endIntent: true
    });
    const duplicateVal = toolValue(duplicate.item, assert);
    // Repeated end intent while pending: no change and no extra prompt.
    assert.equal(duplicateVal.status, 'pending-client-reply');
    assert.equal(duplicateVal.action, null);
    assert.equal(duplicateVal.changed, false);

    const resumed = await callTool(ctx, {
      sessionId: s1, kind: 'reply', role: 'client', wishesContinue: true
    });
    const resumedVal = toolValue(resumed.item, assert);
    // Client wishes to continue: resumed to active with activate-session.
    assert.equal(resumedVal.accepted, true);
    assert.equal(resumedVal.status, 'active');
    assert.equal(resumedVal.changed, true);
    assert.ok(resumedVal.action, 'activate action required');
    assert.equal(resumedVal.action.type, 'activate-session');
  }

  // Decline path: counsellor end intent -> client declines -> ended, terminal.
  const s2 = `runtime-decline-${prefix}`;
  {
    const prompted = await callTool(ctx, {
      sessionId: s2, kind: 'utterance', role: 'counsellor', endIntent: true
    });
    const promptedVal = toolValue(prompted.item, assert);
    assert.equal(promptedVal.status, 'pending-client-reply');
    checkSummaryAction(promptedVal.action, assert);

    const ended = await callTool(ctx, {
      sessionId: s2, kind: 'reply', role: 'client', wishesContinue: false
    });
    const endedVal = toolValue(ended.item, assert);
    assert.equal(endedVal.accepted, true);
    assert.equal(endedVal.status, 'ended');
    assert.equal(endedVal.changed, true);
    assert.ok(endedVal.action, 'mark-ended action required');
    assert.equal(endedVal.action.type, 'mark-session-ended');

    const afterEnd = await callTool(ctx, {
      sessionId: s2, kind: 'utterance', role: 'client', endIntent: true
    });
    const afterEndVal = toolValue(afterEnd.item, assert);
    // ended is terminal: no further change.
    assert.equal(afterEndVal.status, 'ended');
    assert.equal(afterEndVal.action, null);
    assert.equal(afterEndVal.changed, false);
  }

  // Isolation: another session's state must not bleed into s3.
  const s3 = `runtime-isolation-${prefix}`;
  {
    const fresh = await callTool(ctx, {
      sessionId: s3, kind: 'utterance', role: 'counsellor', endIntent: false
    });
    const freshVal = toolValue(fresh.item, assert);
    assert.equal(freshVal.status, 'active');
    assert.equal(freshVal.action, null);
  }

  // Boundary/invalid path: schema-level and business-level rejections.
  {
    const missingSession = await callTool(ctx, {
      kind: 'utterance', role: 'client', endIntent: true
    });
    if (!missingSession.missing) {
      if (missingSession.item.isError === true) {
        assert.ok(missingSession.item.error, 'missing sessionId must be rejected');
      } else {
        assert.equal(missingSession.item.value.accepted, false);
        assert.equal(missingSession.item.value.changed, false);
      }
    }

    const badRole = await callTool(ctx, {
      sessionId: s3, kind: 'utterance', role: 'other', endIntent: true
    });
    if (!badRole.missing) {
      if (badRole.item.isError === true) {
        assert.ok(badRole.item.error);
      } else {
        assert.equal(badRole.item.value.accepted, false);
        assert.equal(badRole.item.value.changed, false);
      }
    }

    const badKind = await callTool(ctx, {
      sessionId: s3, kind: 'unknown', role: 'client', endIntent: true
    });
    if (!badKind.missing) {
      if (badKind.item.isError === true) {
        assert.ok(badKind.item.error);
      } else {
        assert.equal(badKind.item.value.accepted, false);
      }
    }

    // After invalid attempts, s3 must still be untouched.
    const still = await callTool(ctx, {
      sessionId: s3, kind: 'reply', role: 'client', wishesContinue: false
    });
    const stillVal = toolValue(still.item, assert);
    // No pending question in s3, so a client reply must not end it.
    assert.equal(stillVal.status, 'active');
    assert.equal(stillVal.action, null);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const defs = ctx.tools.definitions();
  const def = defs.find((d) => d.name === TOOL_NAME);
  assert.ok(def, 'end_intent_observation tool must be registered');

  const prefix = globalThis.crypto.randomUUID();

  // Session A: client end intent -> summary prompt -> client resumes.
  const sA = `integration-resume-${prefix}`;
  {
    const result = await runTask({
      prompt: 'Run the end-intent orchestration check for this synthetic session.',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: { sessionId: sA, kind: 'utterance', role: 'client', endIntent: true }
        },
        {
          tool: TOOL_NAME,
          arguments: { sessionId: sA, kind: 'reply', role: 'client', wishesContinue: true }
        },
        'Synthetic session resumed.'
      ]
    });
    assert.ok(result.requests.length >= 2);

    const calls = result.events.filter(
      (e) => e.type === 'tool/call' && e.data.name === TOOL_NAME
    );
    assert.equal(calls.length, 2, 'expected two end_intent_observation calls');
    const firstArgs = JSON.parse(calls[0].data.arguments);
    const secondArgs = JSON.parse(calls[1].data.arguments);
    assert.equal(firstArgs.sessionId, sA);
    assert.equal(secondArgs.sessionId, sA);

    const resultA = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === calls[0].data.callId
    );
    assert.ok(resultA, 'first tool result must exist');
    assert.notEqual(resultA.data.message.isError, true);
    const payloadA = unwrap(resultA.data.message.content);
    assert.equal(payloadA.status, 'pending-client-reply');
    assert.equal(payloadA.changed, true);
    checkSummaryAction(payloadA.action, assert);

    const resultB = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === calls[1].data.callId
    );
    assert.ok(resultB, 'second tool result must exist');
    assert.notEqual(resultB.data.message.isError, true);
    const payloadB = unwrap(resultB.data.message.content);
    assert.equal(payloadB.status, 'active');
    assert.equal(payloadB.changed, true);
    assert.ok(payloadB.action && payloadB.action.type === 'activate-session');
  }

  // Session B: counsellor end intent -> summary prompt -> client declines -> ended.
  const sB = `integration-ended-${prefix}`;
  {
    const result = await runTask({
      prompt: 'Run the end-intent decline check for this synthetic session.',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: { sessionId: sB, kind: 'utterance', role: 'counsellor', endIntent: true }
        },
        {
          tool: TOOL_NAME,
          arguments: { sessionId: sB, kind: 'reply', role: 'client', wishesContinue: false }
        },
        'Synthetic session ended.'
      ]
    });
    assert.ok(result.requests.length >= 2);

    const calls = result.events.filter(
      (e) => e.type === 'tool/call' && e.data.name === TOOL_NAME
    );
    assert.equal(calls.length, 2);

    const resultA = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === calls[0].data.callId
    );
    assert.ok(resultA);
    assert.notEqual(resultA.data.message.isError, true);
    const payloadA = unwrap(resultA.data.message.content);
    assert.equal(payloadA.status, 'pending-client-reply');
    checkSummaryAction(payloadA.action, assert);

    const resultB = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === calls[1].data.callId
    );
    assert.ok(resultB);
    assert.notEqual(resultB.data.message.isError, true);
    const payloadB = unwrap(resultB.data.message.content);
    assert.equal(payloadB.status, 'ended');
    assert.equal(payloadB.changed, true);
    assert.ok(payloadB.action && payloadB.action.type === 'mark-session-ended');
  }

  // Session C: no end intent -> stays active, no action, no change.
  const sC = `integration-no-trigger-${prefix}`;
  {
    const result = await runTask({
      prompt: 'Run the negative end-intent check for this synthetic session.',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: { sessionId: sC, kind: 'utterance', role: 'client', endIntent: false }
        },
        'Synthetic session remains active.'
      ]
    });
    assert.ok(result.requests.length >= 2);

    const calls = result.events.filter(
      (e) => e.type === 'tool/call' && e.data.name === TOOL_NAME
    );
    assert.equal(calls.length, 1);
    const resultA = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === calls[0].data.callId
    );
    assert.ok(resultA);
    assert.notEqual(resultA.data.message.isError, true);
    const payloadA = unwrap(resultA.data.message.content);
    assert.equal(payloadA.status, 'active');
    assert.equal(payloadA.action, null);
    assert.equal(payloadA.changed, false);
  }

  // Session D: invalid observation -> rejected and state unchanged.
  const sD = `integration-invalid-${prefix}`;
  {
    const result = await runTask({
      prompt: 'Run the invalid end-intent observation check for this synthetic session.',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: { sessionId: sD, kind: 'reply', role: 'counsellor', wishesContinue: true }
        },
        'Synthetic invalid observation handled.'
      ]
    });
    assert.ok(result.requests.length >= 2);
    const calls = result.events.filter(
      (e) => e.type === 'tool/call' && e.data.name === TOOL_NAME
    );
    assert.equal(calls.length, 1);
    const resultA = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === calls[0].data.callId
    );
    assert.ok(resultA);
    const msg = resultA.data.message;
    if (msg.isError === true) {
      assert.ok(msg.error || msg.error?.message, 'protocol rejection expected');
    } else {
      const payloadA = unwrap(msg.content);
      assert.equal(payloadA.accepted, false);
      assert.equal(payloadA.changed, false);
      assert.equal(payloadA.action, null);
    }
  }
}
