function collectText(value) {
  if (typeof value === 'string') return value;
  if (!value) return '';
  if (Array.isArray(value)) return value.map((entry) => collectText(entry)).join('\n');
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    return Object.values(value).map((entry) => collectText(entry)).join('\n');
  }
  return '';
}

function assembledText(assembled) {
  const sections = assembled && assembled.sections ? assembled.sections : [];
  const contexts = assembled && assembled.contexts ? assembled.contexts : [];
  return collectText(sections) + '\n' + collectText(contexts);
}

function decodeToolPayload(raw) {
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
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const unique = globalThis.crypto.randomUUID();
  const oldToken = 'OLD-' + unique;
  const currentToken = 'CURRENT-' + unique;
  const systemRule = 'rules-' + unique;

  const beforeText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.equal(beforeText.includes(currentToken), false, 'fallback section must be absent before overflow');

  const history = [
    { role: 'system', content: systemRule },
    { role: 'user', content: oldToken },
    { role: 'model', content: 'answer-' + unique },
    { role: 'user', content: currentToken }
  ];
  const callId = 'ctxoverflow-call-' + unique;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'ctxoverflow-report',
      arguments: JSON.stringify({
        event: { kind: 'provider-overflow', message: 'window exceeded' },
        history
      })
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'overflow tool result must be linked by callId');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.decision, 'continue');
  assert.equal(item.value.fallback, true);
  assert.equal(item.value.removed, 1);
  assert.equal(item.value.retainedCount, 3);
  assert.equal(item.value.history.length, 3);
  assert.equal(item.value.history[0].content, systemRule);
  assert.equal(item.value.history[1].content, 'answer-' + unique);
  assert.equal(item.value.history[2].content, currentToken);
  assert.equal(history.length, 4, 'tool must not mutate the input history');

  const afterText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterText.includes('[ctxoverflow fallback context]'), 'fallback section must be assembled after overflow');
  assert.ok(afterText.includes(currentToken), 'latest user turn must be retained');
  assert.equal(afterText.includes(oldToken), false, 'oldest droppable turn must be removed');

  const nonCallId = 'ctxoverflow-non-' + unique;
  const nonBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: nonCallId,
      name: 'ctxoverflow-report',
      arguments: JSON.stringify({
        event: { kind: 'provider-timeout', message: 'not overflow' },
        history: [
          { role: 'system', content: 'rules-non-' + unique },
          { role: 'user', content: 'current-non-' + unique }
        ]
      })
    }],
    signal: new AbortController().signal
  });
  const nonHit = nonBatch.results.find((entry) => entry.callId === nonCallId);
  assert.ok(nonHit, 'non-overflow tool result must be present');
  const nonItem = nonHit.result;
  assert.equal(nonItem.isError, false, nonItem.error?.message);
  assert.equal(nonItem.value.decision, 'pass');
  assert.equal(nonItem.value.fallback, false);
  assert.equal(nonItem.value.reason, 'not-provider-overflow');
  const afterNonText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterNonText.includes(currentToken), 'non-overflow event must not clear the active fallback state');

  const endCallId = 'ctxoverflow-end-' + unique;
  const endBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: endCallId,
      name: 'ctxoverflow-report',
      arguments: JSON.stringify({
        event: { kind: 'provider-overflow', message: 'window still exceeded' },
        history: [
          { role: 'system', content: 'system-end-' + unique },
          { role: 'user', content: 'only-current-' + unique }
        ]
      })
    }],
    signal: new AbortController().signal
  });
  const endHit = endBatch.results.find((entry) => entry.callId === endCallId);
  assert.ok(endHit, 'termination tool result must be present');
  const endItem = endHit.result;
  assert.equal(endItem.isError, false, endItem.error?.message);
  assert.equal(endItem.value.decision, 'terminate');
  assert.equal(endItem.value.fallback, false);
  assert.equal(endItem.value.reason, 'no-retreatable-history');
  const afterEndText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.equal(afterEndText.includes(currentToken), false, 'fallback context must be removed when no retreatment is possible');
  assert.equal(afterEndText.includes('[ctxoverflow fallback context]'), false, 'terminated fallback state must clear dynamic section');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const unique = globalThis.crypto.randomUUID();
  const oldToken = 'OLD-' + unique;
  const currentToken = 'CURRENT-' + unique;
  const systemRule = 'rules-' + unique;
  const toolName = 'ctxoverflow-report';

  const result = await runTask({
    prompt: '请调用 ctxoverflow-report 上报一次 provider-overflow 事件，然后简短确认完成。',
    responses: [
      {
        tool: toolName,
        arguments: {
          event: { kind: 'provider-overflow', message: 'window exceeded' },
          history: [
            { role: 'system', content: systemRule },
            { role: 'user', content: oldToken },
            { role: 'model', content: 'answer-' + unique },
            { role: 'user', content: currentToken }
          ]
        }
      },
      '已完成。'
    ]
  });

  assert.ok(result && Array.isArray(result.events), 'runTask must return events');
  assert.ok(Array.isArray(result.requests) && result.requests.length >= 2, 'tool call must be followed by a later model request');

  const firstRequestText = collectText(result.requests[0] && result.requests[0].messages);
  assert.equal(firstRequestText.includes('[ctxoverflow fallback context]'), false, 'initial request must precede the overflow fallback state');

  const call = result.events.find((event) => event.type === 'tool/call' && event.data.name === toolName);
  assert.ok(call?.data?.callId, 'matching tool/call event must exist');
  const message = result.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool/result must be linked to tool/call by callId');
  assert.notEqual(message.isError, true);

  const payload = decodeToolPayload(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload must be an object');
  assert.equal(payload.decision, 'continue');
  assert.equal(payload.fallback, true);
  assert.equal(payload.removed, 1);
  assert.equal(payload.retainedCount, 3);
  assert.equal(payload.history.length, 3);
  assert.equal(payload.history[0].content, systemRule);
  assert.equal(payload.history[1].content, 'answer-' + unique);
  assert.equal(payload.history[2].content, currentToken);

  let fallbackMessageText = null;
  for (const request of result.requests.slice(1)) {
    const messages = request && Array.isArray(request.messages) ? request.messages : [];
    for (const messageEntry of messages) {
      const text = collectText(messageEntry);
      if (text.includes('[ctxoverflow fallback context]')) {
        fallbackMessageText = text;
        break;
      }
    }
    if (fallbackMessageText !== null) break;
  }
  assert.ok(fallbackMessageText !== null, 'later model request must include assembled fallback context');
  assert.ok(fallbackMessageText.includes(currentToken), 'assembled fallback context must retain the latest user turn');
  assert.equal(fallbackMessageText.includes(oldToken), false, 'assembled fallback context must drop the oldest droppable turn');
}
