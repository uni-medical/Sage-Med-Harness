export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // Single-role judge: only the evaluationFeedback role exists in this request.
  // 1) Service path: dsh.evaluationFeedback must be provided by the plugin.
  const fb = ctx.reflect.get('dsh.evaluationFeedback');
  assert.ok(fb, 'evaluationFeedback service missing');
  assert.equal(typeof fb.getState, 'function');
  assert.equal(typeof fb.getExerience, 'function');
  assert.equal(typeof fb.composeSuggestion, 'function');
  // Default bound n = 2 per paper boundary, not leaked from another test.
  assert.equal(fb.maxStep, 2);

  // 2) Normal tool path: candidate selection picks argmax preference among n candidates.
  const id1 = globalThis.crypto.randomUUID();
  const batch1 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: id1,
      name: 'reflectionVerifier',
      arguments: JSON.stringify({
        style: 'candidate-selection',
        task: id1,
        memory: '',
        candidates: ['alpha', 'beta'],
        preferences: [0.3, 0.8],
        maxStep: 2,
      }),
    }],
    signal: new AbortController().signal,
  });
  const hit1 = batch1.results.find(r => r.callId === id1);
  assert.ok(hit1, 'verifier tool result missing');
  const item1 = hit1.result;
  assert.equal(item1.isError, false, item1.error?.message);
  // Independent expectation: argmax over [0.3, 0.8] is index 1 => 'beta'.
  assert.equal(item1.value.finalAction, 'beta');
  assert.equal(item1.value.chosenIndex, 1);
  assert.equal(item1.value.earlyStoppedAt, -1);
  assert.equal(item1.value.maxStep, 2);

  // 3) Boundary path: iterstive refinement early-stops on repeated action.
  const id2 = globalThis.crypto.randomUUID();
  const batch2 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: id2,
      name: 'reflectionVerifier',
      arguments: JSON.stringify({
        style: 'iterative-refinement',
        task: id2,
        candidates: ['dup', 'dup'],
        maxStep: 2,
      }),
    }],
    signal: new AbortController().signal,
  });
  const hit2 = batch2.results.find(r => r.callId === id2);
  assert.ok(hit2, 'verifier early-stop result missing');
  const item2 = hit2.result;
  assert.equal(item2.isError, false, item2.error?.message);
  // Independent expectation: repeated at j=1 => early stop, result 'dup'.
  assert.equal(item2.value.finalAction, 'dup');
  assert.equal(item2.value.earlyStoppedAt, 1);

  // 4) Bound enforcement: n=2 ignores a higher-preference third candidate.
  const id3 = globalThis.crypto.randomUUID();
  const batch3 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: id3,
      name: 'reflectionVerifier',
      arguments: JSON.stringify({
        style: 'candidate-selection',
        task: id3,
        candidates: ['a', 'b', 'c'],
        preferences: [0.1, 0.2, 0.99],
        maxStep: 2,
      }),
    }],
    signal: new AbortController().signal,
  });
  const hit3 = batch3.results.find(r => r.callId === id3);
  assert.ok(hit3);
  const item3 = hit3.result;
  assert.equal(item3.isError, false, item3.error?.message);
  assert.equal(item3.value.finalAction, 'b');
  assert.equal(item3.value.chosenIndex, 1);

  // 5) Rejection / invalid path: missing required 'candidates' should surface as error.
  const id4 = globalThis.crypto.randomUUID();
  const batch4 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: id4,
      name: 'reflectionVerifier',
      arguments: JSON.stringify({ style: 'candidate-selection', task: id4 }),
    }],
    signal: new AbortController().signal,
  });
  const hit4 = batch4.results.find(r => r.callId === id4);
  assert.ok(hit4);
  const item4 = hit4.result;
  assert.equal(item4.isError, true);

  // 6) Empty candidate list boundary: no crash, action empty.
  const id5 = globalThis.crypto.randomUUID();
  const batch5 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: id5,
      name: 'reflectionVerifier',
      arguments: JSON.stringify({
        style: 'candidate-selection',
        task: id5,
        candidates: [],
        preferences: [],
      }),
    }],
    signal: new AbortController().signal,
  });
  const hit5 = batch5.results.find(r => r.callId === id5);
  assert.ok(hit5);
  assert.equal(hit5.result.isError, false, hit5.result.error?.message);
  assert.equal(hit5.result.value.finalAction, '');
  assert.equal(hit5.result.value.chosenIndex, -1);

  // 7) Tool registry sanity: refectionVerifier is registered.
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions not an array');
  const hasVerifier = defs.some(d => d && (d.name === 'reflectionVerifier' || d.function?.name === 'reflectionVerifier'));
  assert.ok(hasVerifier, 'reflectionVerifier not registered');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // The verifier tool is registered by thie plugin, so this role exercises it.
  const result = await runTask({
    prompt: 'Verify the candidate actions and report the chosen one.',
    responses: [
      {
        tool: 'reflectionVerifier',
        arguments: {
          style: 'candidate-selection',
          task: 'integration-eval',
          candidates: ['open_file', 'read_file'],
          preferences: [0.2, 0.9],
          maxStep: 2,
        },
      },
      'Done: the verifier-selected action has been recorded.',
    ],
  });

  assert.ok(Array.isArray(result.requests), 'runTask requests missing');
  assert.ok(result.requests.length >= 2, 'expected at least 2 requests');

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

  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'reflectionVerifier');
  assert.ok(call?.data?.callId, 'verifier tool/call event missing');
  const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'verifier tool/result message missing');
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  // Independent expectation: argmax over [0.2, 0.9] is index 1 => 'read_file'.
  assert.equal(payload.finalAction, 'read_file');
  assert.equal(payload.chosenIndex, 1);
  assert.equal(payload.maxStep, 2);

  // Tool result observed through the host should reflect the selection.
  const fb = ctx.reflect.get('dsh.evaluationFeedback');
  assert.ok(fb, 'evaluationFeedback service missing in integration');
  assert.equal(typeof fb.composeSuggestion, 'function');
}
