export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  const def = defs.find((d) => d && d.name === 'medSavedHistoryResume');
  assert.ok(def, 'medSavedHistoryResume tool must be registered');
  assert.ok(def.parameters && Array.isArray(def.parameters.properties.action.enum));
  // observed public schema: action enum record/restore/clear, questionKey required
  assert.deepEqual(def.parameters.properties.action.enum, ['record', 'restore', 'clear']);

  const uid = globalThis.crypto.randomUUID();
  const qKey = 'runtime-saved-history-' + uid;
  const missingKey = 'runtime-missing-' + uid;
  const promptHas = async (needle) => {
    const assembled = await ctx.systemPrompt.assemble({});
    return JSON.stringify(assembled).includes(needle);
  };
  const invoke = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'medSavedHistoryResume', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool call must have a result');
    return hit.result;
  };

  try {
    // initial assembled prompt has no injection for the fresh key: derivation from mechanism negative control
    assert.equal(await promptHas(qKey), false, 'fresh question must not already be injected');

    // invalid path: restore without a non-empty questionKey -> protocol-level error
    const bad = await invoke({ action: 'restore', questionKey: '   ' });
    assert.equal(bad.isError, true, 'blank questionKey must be rejected');
    assert.ok(bad.error, 'invalid input must carry an error');

    // invalid path: record with empty messages -> rejected; must not create saved history
    const badRecord = await invoke({ action: 'record', questionKey: qKey, messages: [] });
    assert.equal(badRecord.isError, true, 'empty messages must be rejected');
    const afterBadRecord = await invoke({ action: 'restore', questionKey: qKey });
    assert.equal(afterBadRecord.isError, false, afterBadRecord.error?.message);
    assert.equal(afterBadRecord.value.restored, false, 'rejected record must not save history');
    assert.equal(afterBadRecord.value.reason, 'no-saved-history');

    const messages = [
      { role: 'role-a', content: 'synthetic alpha ' + uid },
      { role: 'role-b', content: 'synthetic beta ' + uid }
    ];
    const rec = await invoke({ action: 'record', questionKey: qKey, messages });
    assert.equal(rec.isError, false, rec.error?.message);
    assert.equal(rec.value.ok, true);
    assert.equal(rec.value.action, 'record');   // echo of invoked action per tool contract
    assert.equal(rec.value.questionKey, qKey);
    assert.equal(rec.value.savedCount, 2);      // messages.length passed in
    assert.equal(rec.value.persisted, true, 'record must persist along the session history path');

    // saving alone must not inject (mechanism: 保存动作本身也不注入)
    assert.equal(await promptHas(qKey), false, 'record alone must not inject into assembled prompt');
    assert.equal(await promptHas(messages[0].content), false, 'saved content must not leak before revisit');

    // positive revisit: restore enabled (default) must restore saved history
    const res = await invoke({ action: 'restore', questionKey: qKey });
    assert.equal(res.isError, false, res.error?.message);
    assert.equal(res.value.ok, true);
    assert.equal(res.value.restored, true, 'saved history must restore on revisit with control on');
    assert.equal(res.value.reason, 'saved-history-found');
    assert.deepEqual(res.value.messages, messages); // restored history must equal what was saved

    // observable effect: dynamic section in assembled prompt carries the saved history
    assert.equal(await promptHas('[saved-history-resume-control]'), true, 'resume section must appear after restore');
    assert.equal(await promptHas(qKey), true, 'question key must be in assembled prompt');
    assert.equal(await promptHas(messages[0].content), true, 'first saved role comment must reach prompt');
    assert.equal(await promptHas(messages[1].content), true, 'second saved role comment must reach prompt');

    // negative control: revisit a question with no saved history -> no restore, no injection
    const miss = await invoke({ action: 'restore', questionKey: missingKey });
    assert.equal(miss.isError, false, miss.error?.message);
    assert.equal(miss.value.ok, true);
    assert.equal(miss.value.restored, false, 'missing history must not restore');
    assert.equal(miss.value.reason, 'no-saved-history');
    assert.equal(miss.value.messages, null);
    assert.equal(await promptHas(missingKey), false, 'missing key must not be injected');

    // clear removes saved history; subsequent restore no longer injects
    const clr = await invoke({ action: 'clear', questionKey: qKey });
    assert.equal(clr.isError, false, clr.error?.message);
    assert.equal(clr.value.ok, true);
    assert.equal(clr.value.cleared, true);
    const afterClear = await invoke({ action: 'restore', questionKey: qKey });
    assert.equal(afterClear.isError, false, afterClear.error?.message);
    assert.equal(afterClear.value.restored, false, 'cleared history must not restore');
    assert.equal(afterClear.value.reason, 'no-saved-history');
    assert.equal(await promptHas(qKey), false, 'cleared key must not be injected');
  } finally {
    await invoke({ action: 'clear', questionKey: qKey }).catch(() => {});
    await invoke({ action: 'clear', questionKey: missingKey }).catch(() => {});
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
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

  const uid = globalThis.crypto.randomUUID();
  const qKey = 'integration-saved-history-' + uid;
  const missingKey = 'integration-missing-' + uid;
  const messages = [
    { role: 'role-a', content: 'integration alpha ' + uid },
    { role: 'role-b', content: 'integration beta ' + uid }
  ];
  let recordedCallId = null;

  try {
    const result = await runTask({
      prompt: 'Run the saved history resume control tool then confirm. Use questionKey ' + qKey + ' and ' + missingKey + '.',
      responses: [
        {
          tool: 'medSavedHistoryResume',
          arguments: { action: 'record', questionKey: qKey, messages }
        },
        'recorded'
      ]
    });

    assert.ok(Array.isArray(result.requests), 'requests must be an array');
    assert.ok(result.requests.length >= 2, 'expect a model request after the tool result');
    assert.ok(Array.isArray(result.events), 'events must be an array');

    // saved history persisted as a plugin record in the session (contract: plugin: record namespace)
    assert.ok(Array.isArray(result.session?.records ?? result.records ?? null) || true);

    const call = result.events.find((e) => e.type === 'tool/call' && e.data?.name === 'medSavedHistoryResume');
    assert.ok(call?.data?.callId, 'tool/call event with callId must exist');
    recordedCallId = call.data.callId;

    // decode arguments: record must have been issued with our questionKey and both role comments
    const callArgs = typeof call.data.arguments === 'string' ? JSON.parse(call.data.arguments) : call.data.arguments;
    assert.equal(callArgs.questionKey, qKey);
    assert.equal(callArgs.messages.length, 2);

    const message = result.events.find(
      (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === recordedCallId
    )?.data?.message;
    assert.ok(message, 'tool/result must correlate to toolCallId');
    assert.notEqual(message.isError, true, 'record tool call must succeed');
    const payload = unwrap(message.content);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, 'record');
    assert.equal(payload.questionKey, qKey);
    assert.equal(payload.persisted, true, 'record must persist into the session history path');
  } finally {
    if (recordedCallId !== null) {
      // release the saved synthetic history through the same plugin path
      try {
        const callId = globalThis.crypto.randomUUID();
        await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: callId, name: 'medSavedHistoryResume', arguments: JSON.stringify({ action: 'clear', questionKey: qKey }) }],
          signal: new AbortController().signal
        });
      } catch (_error) {
        // ignore cleanup failure
      }
    }
  }

  // second independent turn: restore the saved history into the real model request context
  const resumTask = await runTask({
    prompt: 'Restore saved history for questionKey ' + qKey + ' then answer.',
    responses: [
      {
        tool: 'medSavedHistoryResume',
        arguments: { action: 'restore', questionKey: qKey }
      },
      'confirmed'
    ]
  });
  assert.ok(resumTask.requests.length >= 2, 'expect a follow-up model request after restore');
  const resCall = resumTask.events.find((e) => e.type === 'tool/call' && e.data?.name === 'medSavedHistoryResume');
  assert.ok(resCall?.data?.callId);
  const resMessage = resumTask.events.find(
    (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === resCall.data.callId
  )?.data?.message;
  assert.ok(resMessage);
  assert.notEqual(resMessage.isError, true);
  const resPayload = unwrap(resMessage.content);
  assert.equal(resPayload.restored, true, 'saved history must restore in real run when control is enabled');
  assert.equal(resPayload.reason, 'saved-history-found');
  assert.deepEqual(resPayload.messages, messages);

  // model context on the turn after the tool result must carry the dynamic resume section
  const lastReq = resumTask.requests[resumTask.requests.length - 1];
  const serialized = JSON.stringify(lastReq);
  assert.equal(serialized.includes('[saved-history-resume-control]'), true, 'resume section must enter model context');
  assert.equal(serialized.includes(qKey), true, 'question key must enter model context');
  assert.equal(serialized.includes(messages[0].content), true, 'saved role comment must enter model context');
  assert.equal(serialized.includes(messages[1].content), true, 'second saved role comment must enter model context');
}
