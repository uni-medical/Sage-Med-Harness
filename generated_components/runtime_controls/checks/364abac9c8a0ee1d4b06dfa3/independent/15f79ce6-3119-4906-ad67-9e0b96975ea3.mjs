export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const tag = globalThis.crypto.randomUUID();
  const featuresTime = { timeSensitive: true, specificDetails: false, clinicalEvidence: false };
  const featuresSpecific = { timeSensitive: false, specificDetails: true, clinicalEvidence: false };
  const featuresClinical = { timeSensitive: false, specificDetails: false, clinicalEvidence: true };
  const featuresNone = { timeSensitive: false, specificDetails: false, clinicalEvidence: false };
  const featuresDual = { timeSensitive: true, specificDetails: false, clinicalEvidence: true };

  const execute = async (tool, queryId, features) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: tool,
        arguments: JSON.stringify({ queryId, features })
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool execution batch missing results');
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'missing tool result for callId ' + callId);
    return hit.result;
  };

  const allowed = (item, label) => {
    assert.ok(item, label + ': missing result item');
    assert.equal(item.isError, false, label + ': ' + (item.error && item.error.message ? item.error.message : ''));
    assert.equal(item.value && item.value.called, true, label + ': expected called:true');
  };

  const deniedText = (item) => {
    assert.ok(item, 'missing denied result item');
    const pieces = [];
    const push = (value) => {
      if (value === undefined || value === null) return;
      if (typeof value === 'string') {
        pieces.push(value);
        return;
      }
      if (Array.isArray(value)) {
        for (const entry of value) push(entry);
        return;
      }
      if (typeof value === 'object') {
        if (typeof value.message === 'string') pieces.push(value.message);
        if (typeof value.reason === 'string') pieces.push(value.reason);
        if (typeof value.error === 'string') pieces.push(value.error);
        else if (value.error && typeof value.error === 'object') push(value.error);
        if (typeof value.text === 'string') pieces.push(value.text);
        if (value.content !== undefined) push(value.content);
      }
    };
    if (item.isError === true) push(item.error);
    push(item.value);
    if (pieces.length === 0) {
      try {
        pieces.push(JSON.stringify(item));
      } catch (err) {
        pieces.push(String(item));
      }
    }
    return pieces.join(' ');
  };

  const blocked = (item, marker, label) => {
    assert.ok(item, label + ': missing result item');
    const executed = item.isError === false && item.value && item.value.called === true;
    assert.equal(executed, false, label + ': guarded retrieval tool must not execute');
    const text = deniedText(item);
    assert.ok(text.includes(marker), label + ': expected reason containing ' + marker + ', got ' + text);
  };

  const capQuery = 'cap-' + tag;
  for (let i = 0; i < 5; i += 1) {
    allowed(await execute('tavily', capQuery, featuresTime), 'iteration allow ' + i);
  }
  blocked(await execute('tavily', capQuery, featuresTime), 'iteration-limit', 'iteration sixth blocked');
  allowed(await execute('tavily', 'cap-next-' + tag, featuresTime), 'new query resets count');

  const routeQuery = 'route-count-' + tag;
  for (let i = 0; i < 3; i += 1) {
    blocked(await execute('medisearch', routeQuery, featuresTime), 'general-required', 'blocked route does not consume count ' + i);
  }
  for (let i = 0; i < 5; i += 1) {
    allowed(await execute('tavily', routeQuery, featuresTime), 'route-blocked call keeps count ' + i);
  }
  blocked(await execute('tavily', routeQuery, featuresTime), 'iteration-limit', 'route query cap reached');

  allowed(await execute('tavily', 'general-route-' + tag, featuresTime), 'time-sensitive routes to general web');
  allowed(await execute('tavily', 'specific-route-' + tag, featuresSpecific), 'specific-detail routes to general web');
  blocked(await execute('medisearch', 'general-block-' + tag, featuresTime), 'general-required', 'time demand rejects medical');
  allowed(await execute('medisearch', 'medical-route-' + tag, featuresClinical), 'clinical-evidence routes to medical');
  blocked(await execute('tavily', 'medical-block-' + tag, featuresClinical), 'medical-required', 'clinical demand rejects general web');
  blocked(await execute('tavily', 'none-web-' + tag, featuresNone), 'no-retrieval-needed', 'no demand rejects web');
  blocked(await execute('medisearch', 'none-kb-' + tag, featuresNone), 'no-retrieval-needed', 'no demand rejects medical');
  blocked(await execute('tavily', 'dual-' + tag, featuresDual), 'missing-config:dualNeedPolicy', 'dual need without policy blocks');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const tag = globalThis.crypto.randomUUID();
  const allowedQuery = 'integration-allow-' + tag;
  const blockedQuery = 'integration-block-' + tag;

  const result = await runTask({
    prompt: 'Execute a synthetic tavily retrieval request and a mismatched medisearch request to verify tool-call gating.',
    responses: [
      {
        tool: 'tavily',
        arguments: {
          queryId: allowedQuery,
          features: { timeSensitive: true, specificDetails: false, clinicalEvidence: false }
        }
      },
      {
        tool: 'medisearch',
        arguments: {
          queryId: blockedQuery,
          features: { timeSensitive: true, specificDetails: false, clinicalEvidence: false }
        }
      },
      '合成回合完成确认'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask result missing requests');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests, got ' + result.requests.length);
  assert.ok(result.events && Array.isArray(result.events), 'runTask result missing events');

  const unwrap = (raw) => {
    if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
      try {
        return JSON.parse(raw[0].text);
      } catch (err) {
        return raw;
      }
    }
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch (err) {
        return raw;
      }
    }
    if (raw && typeof raw.content === 'string') {
      try {
        return JSON.parse(raw.content);
      } catch (err) {
        return raw;
      }
    }
    if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
      try {
        return JSON.parse(raw.content[0].text);
      } catch (err) {
        return raw;
      }
    }
    return raw;
  };

  const allowedCall = result.events.find(e => e.type === 'tool/call' && e.data && e.data.name === 'tavily');
  assert.ok(allowedCall && allowedCall.data && allowedCall.data.callId, 'missing tavily tool/call event');
  const allowedResultEvent = result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === allowedCall.data.callId);
  assert.ok(allowedResultEvent && allowedResultEvent.data && allowedResultEvent.data.message, 'missing tavily tool/result event for call ' + allowedCall.data.callId);
  const allowedMessage = allowedResultEvent.data.message;
  assert.notEqual(allowedMessage.isError, true, 'tavily tool/result must not be an error: ' + JSON.stringify(allowedMessage.error ?? ''));
  const allowedPayload = unwrap(allowedMessage.content);
  assert.equal(allowedPayload && allowedPayload.called, true, 'tavily endpoint must execute and return called:true');
  assert.equal(allowedPayload && allowedPayload.tool, 'tavily', 'tavily endpoint must identify itself');

  const blockedCall = result.events.find(e => e.type === 'tool/call' && e.data && e.data.name === 'medisearch');
  assert.ok(blockedCall && blockedCall.data && blockedCall.data.callId, 'missing medisearch tool/call event');
  const blockedResultEvent = result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === blockedCall.data.callId);
  assert.ok(blockedResultEvent && blockedResultEvent.data && blockedResultEvent.data.message, 'missing medisearch tool/result event for call ' + blockedCall.data.callId);
  const blockedMessage = blockedResultEvent.data.message;
  const blockedPayload = unwrap(blockedMessage.content);
  const blockedExecuted = blockedMessage.isError !== true && blockedPayload && blockedPayload.called === true;
  assert.equal(blockedExecuted, false, 'mismatched medisearch call must not execute');

  const pieces = [];
  if (typeof blockedMessage.error === 'string') pieces.push(blockedMessage.error);
  else if (blockedMessage.error) {
    try {
      pieces.push(JSON.stringify(blockedMessage.error));
    } catch (err) {
      pieces.push(String(blockedMessage.error));
    }
  }
  if (blockedMessage.content !== undefined) {
    if (typeof blockedMessage.content === 'string') pieces.push(blockedMessage.content);
    else {
      try {
        pieces.push(JSON.stringify(blockedMessage.content));
      } catch (err) {
        pieces.push(String(blockedMessage.content));
      }
    }
  }
  const blockedText = pieces.join(' ');
  assert.ok(blockedText.includes('toolCallGate:') || blockedText.includes('general-required'), 'blocked medisearch must expose toolCallGate reason, got ' + blockedText);
}
