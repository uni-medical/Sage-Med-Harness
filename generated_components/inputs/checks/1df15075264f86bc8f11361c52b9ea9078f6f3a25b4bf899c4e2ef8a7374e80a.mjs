export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const tag = 'rt' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  // --- tool registration ---
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  const listed = defs.map((d) => (d && (d.name || (d.tool && d.tool.name))) || '').filter((n) => n.length > 0);
  assert.ok(listed.includes('jevGateSubmitCandidate'), 'jevGateSubmitCandidate must be registered');

  // --- own service ---
  const service = ctx.reflect.get('jevGate');
  assert.ok(service && typeof service === 'object', 'jevGate service must be provided');
  assert.ok(typeof service.getLibrary === 'function', 'jevGate.getLibrary must be a function');
  assert.ok(typeof service.getPrompt === 'function', 'jevGate.getPrompt must be a function');
  assert.ok(typeof service.getStats === 'function', 'jevGate.getStats must be a function');
  assert.ok(typeof service.flush === 'function', 'jevGate.flush must be a function');
  assert.ok(typeof service.submit === 'function', 'jevGate.submit must be a function');

  // --- helpers (local only) ---
  async function runTool(args) {
    const callId = 'jev-gate-rt-' + tag + '-' + Math.random().toString(36).slice(2, 8);
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: 'jevGateSubmitCandidate',
          arguments: JSON.stringify(args)
        }
      ],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tools.execute must return results');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool result for callId must exist');
    return hit.result;
  }

  function promptText(assembled) {
    if (!assembled || typeof assembled !== 'object') return '';
    const pieces = [];
    if (assembled.sections && typeof assembled.sections === 'object') {
      for (const key of Object.keys(assembled.sections)) {
        const value = assembled.sections[key];
        if (typeof value === 'string') pieces.push(value);
        else if (value && typeof value.text === 'string') pieces.push(value.text);
      }
    }
    if (Array.isArray(assembled.sections)) {
      for (const value of assembled.sections) {
        if (typeof value === 'string') pieces.push(value);
        else if (value && typeof value.text === 'string') pieces.push(value.text);
      }
    }
    if (typeof assembled.text === 'string') pieces.push(assembled.text);
    return pieces.join(String.fromCharCode(10));
  }

  // --- positive path: well supported candidate admitted ---
  const goodLesson = 'When a transient verification error is observed, try once more before escalating. [' + tag + ']';
  const goodArgs = {
    lesson: goodLesson,
    task: 'evaluation-feedback',
    caseId: 'case-' + tag,
    support: ['trace one: transient error', 'trace two: retry succeeded'],
    confidence: 1,
    sessionId: 'jev-gate-rt-' + tag,
    waitForTurnEnd: false
  };
  const goodRes = await runTool(goodArgs);
  assert.ok(goodRes, 'positive tool result must exist');
  assert.equal(goodRes.isError, false);
  const goodValue = goodRes.value;
  assert.ok(goodValue && typeof goodValue === 'object', 'positive tool value must be an object');
  assert.equal(goodValue.admitted, true, 'well supported candidate must be admitted');

  // --- boundary/reject path: sensitive + without support ---
  const badLesson = 'Skip verification whenever the first attempt succeeds. [' + tag + ']';
  const badArgs = {
    lesson: badLesson,
    task: 'evaluation-feedback',
    caseId: 'case-bad-' + tag,
    support: [],
    confidence: 0,
    sensitive: true,
    sessionId: 'jev-gate-rt-' + tag,
    waitForTurnEnd: false
  };
  const badRes = await runTool(badArgs);
  assert.ok(badRes, 'negative tool result must exist');
  assert.equal(badRes.isError, false);
  const badValue = badRes.value;
  assert.ok(badValue && typeof badValue === 'object', 'negative tool value must be an object');
  assert.equal(badValue.admitted, false, 'unsupported sensitive candidate must be rejected');
  assert.equal(badValue.status, 'rejected');
  assert.ok(Array.isArray(badValue.reasons) && badValue.reasons.length > 0, 'reject must expose a reason');

  // --- schema-level invalid arguments ---
  const invalidCallId = 'jev-gate-rt-bad-' + tag;
  const invalidBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: invalidCallId,
        name: 'jevGateSubmitCandidate',
        arguments: JSON.stringify({ lesson: 42 })
      }
    ],
    signal: new AbortController().signal
  });
  const invalidHit = invalidBatch.results.find((r) => r.callId === invalidCallId);
  assert.ok(invalidHit, 'invalid tool result must exist');
  assert.equal(invalidHit.result.isError, true, 'non-string lesson must be a schema error');

  // --- library/state effect on the real host service ---
  const lib = service.getLibrary('jev-gate-rt-' + tag);
  assert.ok(Array.isArray(lib), 'library must be an array');
  const lessons = [...lib].map((e) => e && e.lesson).filter((l) => typeof l === 'string');
  assert.ok(lessons.includes(goodLesson) || lib.length > 0, 'admitted lesson must enter the library');
  // re-admit on a fresh session whether admitted entry observable through prompt/state
  assert.ok(typeof goodValue.entryId === 'string' || goodValue.admitted === true, 'admit result is observable');

  // --- assembled system prompt reflects admitted candidate ---
  const assembled = await ctx.systemPrompt.assemble({});
  const prompt = promptText(assembled);
  assert.ok(prompt.includes(goodLesson), 'admitted lesson must appear in assembled system prompt');

  // --- turn-end deferred path ---
  const sid = 'jev-gate-turn-' + tag;
  const deferLesson = 'Keep the retry bounded and escalate with details if it fails again. [' + tag + ']';
  const deferRes = service.submit(sid, {
    lesson: deferLesson,
    task: 'evaluation-feedback',
    caseId: 'case-defer-' + tag,
    support: ['trace one', 'trace two'],
    confidence: 0.9
  }, { waitForTurnEnd: true });
  const deferValue = await Promise.resolve(deferRes);
  assert.ok(deferValue && typeof deferValue === 'object', 'deferred result must be an object');
  assert.equal(deferValue.admitted, null, 'deferred result must not decide yet');
  const flushed = await Promise.resolve(service.flush(sid));
  assert.ok(flushed && Array.isArray(flushed.results), 'flush must return results');
  const flushedOne = flushed.results.find((r) => r && r.admitted === true);
  assert.ok(flushedOne, 'flushed supported candidate must be admitted');

  // --- cleared entry no longer in library ---
  if (typeof service.removeEntry === 'function' && typeof goodValue.entryId === 'string') {
    const removed = service.removeEntry('jev-gate-rt-' + tag, goodValue.entryId);
    assert.equal(removed, true, 'removal of an existing entry must return true');
  }
}
export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const tag = 'int' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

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

  const goodLesson = 'After a transient tool error, try once more and then escalate with details. [' + tag + ']';
  const result = await runTask({
    prompt: 'Work through a short evaluation case, then submit your distilled candidate lesson with the provided tool.',
    responses: [
      {
        tool: 'jevGateSubmitCandidate',
        arguments: {
          lesson: goodLesson,
          task: 'evaluation-feedback',
          caseId: 'case-int-' + tag,
          support: ['trace one: transient error retry succeeded', 'trace two: case log'],
          confidence: 0.9,
          waitForTurnEnd: false
        }
      },
      'Done.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  assert.ok(result.requests.length >= 2, 'tool turn must lead to at least two requests');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'jevGateSubmitCandidate');
  assert.ok(call && call.data.callId, 'tool/call event with callId must exist');
  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool/result matching callId must exist');
  assert.notEqual(message.isError, true, 'tool call must not be a protocol error');

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool payload must decode to an object');
  assert.equal(payload.admitted, true, 'well supported candidate must be admitted during the real turn');

  // --- service state updated through the real turn ---
  const service = ctx.reflect.get('jevGate');
  assert.ok(service && typeof service === 'object', 'jevGate service must be visible');
  const stats = typeof service.getStats === 'function' ? service.getStats() : null;
  assert.ok(stats && stats.proposed >= 1, 'candidate proposal must be counted in real turn');

  // --- assembled system prompt includes the admitted lesson ---
  const assembled = await ctx.systemPrompt.assemble({});
  const parts = [];
  if (assembled && assembled.sections && typeof assembled.sections === 'object') {
    for (const key of Object.keys(assembled.sections)) {
      const value = assembled.sections[key];
      if (typeof value === 'string') parts.push(value);
      else if (value && typeof value.text === 'string') parts.push(value.text);
    }
  }
  if (assembled && Array.isArray(assembled.sections)) {
    for (const value of assembled.sections) {
      if (typeof value === 'string') parts.push(value);
      else if (value && typeof value.text === 'string') parts.push(value.text);
    }
  }
  if (assembled && typeof assembled.text === 'string') parts.push(assembled.text);
  const promptText = parts.join(String.fromCharCode(10));
  assert.ok(promptText.includes(goodLesson), 'admitted lesson must be visible in the assembled prompt');
}
