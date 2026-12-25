export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const recordTool = 'pfcr_record_photo_context';
  const clearTool = 'pfcr_clear_photo_context';

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(definitions.some((d) => d && d.name === recordTool), 'record tool must be registered');
  assert.ok(definitions.some((d) => d && d.name === clearTool), 'clear tool must be registered');

  const runTag = globalThis.crypto.randomUUID();
  const sessionA = 'runtime-session-a-' + runTag;
  const sessionB = 'runtime-session-b-' + runTag;
  const tokenA = 'abstract synthetic visual token A: ' + runTag;
  const tokenA2 = 'abstract synthetic visual token A2: ' + runTag;
  const tokenB = 'abstract synthetic visual token B: ' + runTag;
  const photoA = 'runtime-photo-a-' + runTag;
  const photoA2 = 'runtime-photo-a2-' + runTag;
  const photoB = 'runtime-photo-b-' + runTag;
  const invalidPhoto = 'runtime-photo-invalid-' + runTag;

  const callTool = async (name, args, tag) => {
    const callId = 'call-' + runTag + '-' + tag;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool batch must contain the requested call result');
    assert.ok(hit.result, 'tool call result must exist');
    return hit.result;
  };

  const assembleText = async (sessionId) => {
    const assembleCtx = sessionId ? { sessionId: sessionId, session: { id: sessionId } } : {};
    const assembled = await ctx.systemPrompt.assemble(assembleCtx);
    return flattenStrings(assembled);
  };

  try {
    const before = await assembleText(sessionA);
    assert.equal(before.includes(tokenA), false, 'no visual context is injected before a photo capture');

    const recordAResult = await callTool(recordTool, {
      sessionId: sessionA,
      photoEventId: photoA,
      visualContext: tokenA
    }, 'record-a');
    assert.equal(recordAResult.isError, false, recordAResult.error?.message);
    assert.equal(recordAResult.value && recordAResult.value.ok, true, 'record tool must accept synthetic photo context');
    assert.equal(recordAResult.value.sessionId, sessionA);
    assert.equal(recordAResult.value.photoEventId, photoA);

    const afterA = await assembleText(sessionA);
    assert.equal(afterA.includes(photoA), true, 'photo event must be injected after capture');
    assert.equal(afterA.includes(tokenA), true, 'retained visual context must be injected after capture');

    const followupA = await assembleText(sessionA);
    assert.equal(followupA.includes(photoA), true, 'photo event must remain available for the next follow-up');
    assert.equal(followupA.includes(tokenA), true, 'retained visual context must remain available for the next follow-up');

    const withoutSession = await assembleText(null);
    assert.equal(withoutSession.includes(tokenA), false, 'no visual context may be injected without a recognizable session id');

    const otherBefore = await assembleText(sessionB);
    assert.equal(otherBefore.includes(tokenA), false, 'stored context must not cross session boundaries');

    const recordBResult = await callTool(recordTool, {
      sessionId: sessionB,
      photoEventId: photoB,
      visualContext: tokenB
    }, 'record-b');
    assert.equal(recordBResult.isError, false, recordBResult.error?.message);
    assert.equal(recordBResult.value && recordBResult.value.ok, true);

    const afterB = await assembleText(sessionB);
    assert.equal(afterB.includes(tokenB), true, 'session B must inject its own visual context');
    assert.equal(afterB.includes(tokenA), false, 'session B must not contain session A visual context');
    const afterAStill = await assembleText(sessionA);
    assert.equal(afterAStill.includes(tokenA), true, 'session A must retain its own visual context');
    assert.equal(afterAStill.includes(tokenB), false, 'session A must not contain session B visual context');

    const replaceResult = await callTool(recordTool, {
      sessionId: sessionA,
      photoEventId: photoA2,
      visualContext: tokenA2
    }, 'record-a2');
    assert.equal(replaceResult.isError, false, replaceResult.error?.message);
    assert.equal(replaceResult.value && replaceResult.value.ok, true);

    const afterReplace = await assembleText(sessionA);
    assert.equal(afterReplace.includes(photoA2), true, 'new capture event must replace the old event');
    assert.equal(afterReplace.includes(tokenA2), true, 'new visual context must replace the old context');
    assert.equal(afterReplace.includes(photoA), false, 'old capture event must not remain after replacement');
    assert.equal(afterReplace.includes(tokenA), false, 'old visual context must not remain after replacement');

    const invalidResult = await callTool(recordTool, {
      sessionId: sessionB,
      photoEventId: invalidPhoto,
      visualContext: '   '
    }, 'record-invalid');
    if (invalidResult.isError === true) {
      assert.ok(invalidResult.error, 'protocol rejection must carry an error');
    } else {
      assert.equal(invalidResult.value && invalidResult.value.ok, false, 'blank visual context must be rejected');
    }
    const afterInvalid = await assembleText(sessionB);
    assert.equal(afterInvalid.includes(tokenB), true, 'rejected record must not alter the retained session context');
    assert.equal(afterInvalid.includes(invalidPhoto), false, 'rejected record must not create a photo context');

    const clearAResult = await callTool(clearTool, { sessionId: sessionA }, 'clear-a');
    assert.equal(clearAResult.isError, false, clearAResult.error?.message);
    assert.equal(clearAResult.value && clearAResult.value.ok, true, 'clear tool must accept the session');
    assert.equal(clearAResult.value.deleted, true, 'clear tool must report the deleted session context');

    const afterClearA = await assembleText(sessionA);
    assert.equal(afterClearA.includes(tokenA2), false, 'cleared visual context must not be injected');
    assert.equal(afterClearA.includes(photoA2), false, 'cleared photo event must not be injected');

    const afterClearB = await assembleText(sessionB);
    assert.equal(afterClearB.includes(tokenB), true, 'clearing one session must not affect another session');

    const noSessionClear = await callTool(clearTool, {}, 'clear-no-session');
    assert.equal(noSessionClear.isError, false, noSessionClear.error?.message);
    assert.equal(noSessionClear.value && noSessionClear.value.ok, false, 'clear without a session must be rejected');
  } finally {
    try {
      await callTool(clearTool, { sessionId: sessionA }, 'cleanup-a');
    } catch (error) {
      void error;
    }
    try {
      await callTool(clearTool, { sessionId: sessionB }, 'cleanup-b');
    } catch (error) {
      void error;
    }
  }
}

function collectStrings(value, out, seen) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectStrings(value[i], out, seen);
    }
    return;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    collectStrings(value[keys[i]], out, seen);
  }
}

function flattenStrings(value) {
  const out = [];
  collectStrings(value, out, new Set());
  return out.join('\n');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const recordTool = 'pfcr_record_photo_context';
  const clearTool = 'pfcr_clear_photo_context';
  const runTag = globalThis.crypto.randomUUID();
  const photoEventId = 'integration-photo-' + runTag;
  const visualContext = 'abstract synthetic integration visual token: ' + runTag;
  let recordedSessionId = null;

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

  const callTool = async (name, args, tag) => {
    const callId = 'call-' + runTag + '-' + tag;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool batch must contain the requested call result');
    assert.ok(hit.result, 'tool call result must exist');
    return hit.result;
  };

  try {
    const result = await runTask({
      prompt: 'Record an abstract synthetic photo capture context for this session, then confirm.',
      responses: [
        {
          tool: recordTool,
          arguments: {
            photoEventId: photoEventId,
            visualContext: visualContext
          }
        },
        'Recorded the synthetic photo context and confirmed.'
      ]
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(Array.isArray(result.events), 'runTask must return events');
    assert.ok(result.requests.length >= 2, 'real turn must make at least two model requests');

    const call = result.events.find((e) => e.type === 'tool/call' && e.data?.name === recordTool);
    assert.ok(call?.data?.callId, 'exact tool/call event with callId must exist');
    const message = result.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool/result event matched by toolCallId must exist');
    assert.notEqual(message.isError, true, 'record tool must not fail at protocol level');

    const payload = unwrap(message.content);
    assert.equal(payload && payload.ok, true, 'record tool must succeed during a real turn');
    assert.equal(payload.photoEventId, photoEventId, 'record tool result must correspond to the submitted photo event');
    assert.ok(typeof payload.sessionId === 'string' && payload.sessionId.trim() !== '', 'record tool result must identify the agent session');
    recordedSessionId = payload.sessionId;

    const assembled = await ctx.systemPrompt.assemble({
      sessionId: recordedSessionId,
      session: { id: recordedSessionId }
    });
    const assembledText = flattenStrings(assembled);
    assert.equal(assembledText.includes(photoEventId), true, 'photo capture context must be injected in the real agent session');
    assert.equal(assembledText.includes(visualContext), true, 'retained visual context must be reusable for natural-language follow-up');
  } finally {
    if (recordedSessionId) {
      try {
        await callTool(clearTool, { sessionId: recordedSessionId }, 'integration-cleanup');
      } catch (error) {
        void error;
      }
    }
  }
}
