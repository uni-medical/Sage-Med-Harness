// Independent ESM acceptance check for med-annotation-prompt-gate.

function unwrappedToolContent(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (_error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (_error) {
      return raw;
    }
  }
  return raw;
}

function failureText(item) {
  if (!item) return '';
  if (item.isError) {
    const error = item.error;
    if (typeof error === 'string') return error;
    if (error && typeof error.message === 'string') return error.message;
    if (error && typeof error.reason === 'string') return error.reason;
    try {
      return JSON.stringify(error);
    } catch (_error) {
      return String(error);
    }
  }
  if (item.value && typeof item.value.reason === 'string') return item.value.reason;
  return '';
}

function assertRejected(item, assert, pattern, message) {
  assert.ok(item, message + ': tool result is missing');
  if (item.isError) {
    const text = failureText(item);
    assert.ok(text.length > 0, message + ': expected a denial reason');
    if (pattern) assert.ok(pattern.test(text), message + ': ' + text);
    return;
  }
  assert.equal(item.isError, false, message + ': unexpected protocol error');
  assert.ok(
    item.value && item.value.status === 'rejected',
    message + ': expected rejected status, got ' + JSON.stringify(item.value)
  );
  assert.equal(item.value.forwarded, false, message + ': rejected prompt must not be forwarded');
  const text = failureText(item);
  assert.ok(text.length > 0, message + ': expected a denial reason');
  if (pattern) assert.ok(pattern.test(text), message + ': ' + text);
}

async function executeTool(ctx, assert, toolName, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results must be an array');
  const hit = batch.results.find(entry => entry.callId === callId);
  assert.ok(hit, 'missing tool result for ' + callId);
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL = 'medPromptPolicySubmit';
  const token = globalThis.crypto.randomUUID();

  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some(definition => definition?.name === TOOL),
    'medPromptPolicySubmit must be registered in tools definitions'
  );

  const objectA = 'accept-scribble-' + token;
  const objectB = 'accept-box-' + token;
  const objectC = 'accept-point-scribble-' + token;
  const objectD = 'accept-invalid-' + token;

  // First scribble of an object: preview only, never forwarded.
  const firstScribble = await executeTool(
    ctx, assert, TOOL,
    { type: 'scribble', objectId: objectA, points: [[12, 34, 56]] },
    token + '-scribble-1'
  );
  assert.equal(firstScribble.isError, false, failureText(firstScribble));
  assert.equal(firstScribble.value.status, 'preview');
  assert.equal(firstScribble.value.forwarded, false);
  assert.equal(firstScribble.value.previewed, true);
  assert.equal(firstScribble.value.objectId, objectA);
  assert.ok(firstScribble.value.zoomeView && firstScribble.value.zoomeView.zoomed === true);

  // Later scribble on the same object: forwarded normally.
  const secondScribble = await executeTool(
    ctx, assert, TOOL,
    { type: 'scribble', objectId: objectA, points: [[13, 35, 57]] },
    token + '-scribble-2'
  );
  assert.equal(secondScribble.isError, false, failureText(secondScribble));
  assert.equal(secondScribble.value.status, 'forwarded');
  assert.equal(secondScribble.value.forwarded, true);
  assert.equal(secondScribble.value.previewed, false);
  assert.equal(secondScribble.value.forwardedPrompt.promptType, 'scribble');

  // Box after prompts exist on the object: rejected.
  const boxAfterPrompts = await executeTool(
    ctx, assert, TOOL,
    { type: 'box', objectId: objectA, points: [[1, 2, 3]] },
    token + '-box-rejected'
  );
  assertRejected(
    boxAfterPrompts,
    assert,
    /first promp?t/i,
    'box after prior prompts must be rejected as not first prompt'
  );

  // Rejection must not turn a point into something restricted.
  const pointAfterReject = await executeTool(
    ctx, assert, TOOL,
    { type: 'point', objectId: objectA, points: [[2, 3, 4]] },
    token + '-point-after-reject'
  );
  assert.equal(pointAfterReject.isError, false, failureText(pointAfterReject));
  assert.equal(pointAfterReject.value.status, 'forwarded');
  assert.equal(pointAfterReject.value.forwarded, true);

  // First box on a fresh object: preview, not forwarded.
  const firstBox = await executeTool(
    ctx, assert, TOOL,
    { type: 'box', objectId: objectB, points: [[4, 5, 6]] },
    token + '-box-first'
  );
  assert.equal(firstBox.isError, false, failureText(firstBox));
  assert.equal(firstBox.value.status, 'preview');
  assert.equal(firstBox.value.forwarded, false);
  assert.equal(firstBox.value.previewed, true);
  assert.ok(firstBox.value.zoomeView && firstBox.value.zoomeView.zoomed === true);

  // Box after the first box on the same object: rejected.
  const secondBox = await executeTool(
    ctx, assert, TOOL,
    { type: 'box', objectId: objectB, points: [[7, 8, 9]] },
    token + '-box-second'
  );
  assertRejected(
    secondBox,
    assert,
    /first promp?t/i,
    'box after first box must be rejected'
  );

  // A point before any scribble does not consume the "first scribble" preview.
  const pointFirst = await executeTool(
    ctx, assert, TOOL,
    { type: 'point', objectId: objectC, points: [[5, 5, 5]] },
    token + '-point-first'
  );
  assert.equal(pointFirst.isError, false, failureText(pointFirst));
  assert.equal(pointFirst.value.status, 'forwarded');
  assert.equal(pointFirst.value.forwarded, true);

  const scribbleAfterPoint = await executeTool(
    ctx, assert, TOOL,
    { type: 'scribble', objectId: objectC, points: [[6, 6, 6]] },
    token + '-scribble-after-point'
  );
  assert.equal(scribbleAfterPoint.isError, false, failureText(scribbleAfterPoint));
  assert.equal(scribbleAfterPoint.value.status, 'preview');
  assert.equal(scribbleAfterPoint.value.forwarded, false);
  assert.equal(scribbleAfterPoint.value.previewed, true);

  const nextScribble = await executeTool(
    ctx, assert, TOOL,
    { type: 'scribble', objectId: objectC, points: [[7, 7, 7]] },
    token + '-scribble-next'
  );
  assert.equal(nextScribble.isError, false, failureText(nextScribble));
  assert.equal(nextScribble.value.status, 'forwarded');
  assert.equal(nextScribble.value.forwarded, true);

  const boxAfterPointScribble = await executeTool(
    ctx, assert, TOOL,
    { type: 'box', objectId: objectC, points: [[8, 8, 8]] },
    token + '-box-after-prompt-history'
  );
  assertRejected(
    boxAfterPointScribble,
    assert,
    /first promp?t/i,
    'box must also be rejected after point/scribble prompt history'
  );

  // Boundary/invalid inputs are rejected and do not create prompt history.
  const invalidType = await executeTool(
    ctx, assert, TOOL,
    { type: 'circle', objectId: objectD, points: [] },
    token + '-bad-type'
  );
  assertRejected(invalidType, assert, null, 'invalid prompt type must be rejected');

  const missingObjectId = await executeTool(
    ctx, assert, TOOL,
    { type: 'point' },
    token + '-missing-object'
  );
  assertRejected(missingObjectId, assert, null, 'missing objectId must be rejected');

  const badPoints = await executeTool(
    ctx, assert, TOOL,
    { type: 'point', objectId: objectD, points: 'not-an-array' },
    token + '-bad-points'
  );
  assertRejected(badPoints, assert, null, 'non-array points must be rejected');

  // Since invalid calls were rejected before mutating objectD history,
  // objectD is still fresh and its first box must preview.
  const boxAfterInvalid = await executeTool(
    ctx, assert, TOOL,
    { type: 'box', objectId: objectD, points: [[9, 8, 7]] },
    token + '-box-after-invalid'
  );
  assert.equal(boxAfterInvalid.isError, false, failureText(boxAfterInvalid));
  assert.equal(boxAfterInvalid.value.status, 'preview');
  assert.equal(boxAfterInvalid.value.forwarded, false);
  assert.equal(boxAfterInvalid.value.previewed, true);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL = 'medPromptPolicySubmit';
  const token = globalThis.crypto.randomUUID();
  const objectId = 'integration-scribble-' + token;

  const result = await runTask({
    prompt: 'Acceptance validation: submit a first scribble then a second scribble for object ' + objectId,
    responses: [
      {
        tool: TOOL,
        arguments: { type: 'scribble', objectId: objectId, points: [[10, 20, 30]] }
      },
      {
        tool: TOOL,
        arguments: { type: 'scribble', objectId: objectId, points: [[40, 50, 60]] }
      },
      'Acceptance validation finished.'
    ]
  });

  assert.ok(Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(result.requests.length >= 2, 'runTask must record at least two requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events array');

  const calls = result.events.filter(event =>
    event.type === 'tool/call' && event.data?.name === TOOL
  );
  assert.equal(calls.length, 2, 'expected two medPromptPolicySubmit tool calls');
  assert.ok(calls[0]?.data?.callId, 'first tool call must have callId');
  assert.ok(calls[1]?.data?.callId, 'second tool call must have callId');

  const firstMessage = result.events.find(event =>
    event.type === 'tool/result' &&
    event.data?.message?.toolCallId === calls[0].data.callId
  )?.data?.message;
  assert.ok(firstMessage, 'first tool result event must exist');
  assert.notEqual(firstMessage.isError, true, failureText({ isError: true, error: firstMessage.error }));

  const firstPayload = unwrappedToolContent(firstMessage.content);
  assert.equal(firstPayload.status, 'preview');
  assert.equal(firstPayload.forwarded, false);
  assert.equal(firstPayload.previewed, true);
  assert.ok(firstPayload.zoomeView && firstPayload.zoomeView.zoomed === true);
  assert.equal(firstPayload.objectId, objectId);

  const secondMessage = result.events.find(event =>
    event.type === 'tool/result' &&
    event.data?.message?.toolCallId === calls[1].data.callId
  )?.data?.message;
  assert.ok(secondMessage, 'second tool result event must exist');
  assert.notEqual(secondMessage.isError, true, failureText({ isError: true, error: secondMessage.error }));

  const secondPayload = unwrappedToolContent(secondMessage.content);
  assert.equal(secondPayload.status, 'forwarded');
  assert.equal(secondPayload.forwarded, true);
  assert.equal(secondPayload.previewed, false);
  assert.equal(secondPayload.forwardedPrompt.promptType, 'scribble');
  assert.equal(secondPayload.forwardedPrompt.objectId, objectId);
}
