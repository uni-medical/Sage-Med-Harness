export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('parseFailureRequestRetry');
  assert.ok(service, 'parseFailureRequestRetry service must be registered');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some(item => item && item.name === 'parse_failure_request_retry'),
    'parse_failure_request_retry tool must be registered'
  );

  const token = globalThis.crypto.randomUUID();
  const cleanup = [];
  const remember = (sessionId, requestId) => {
    cleanup.push({ sessionId, requestId });
  };

  const outputSchema = {
    type: 'object',
    properties: {
      amount: { type: 'integer' },
      intervalHours: { type: 'integer', enum: [8, 12, 24] },
      note: { type: 'string' }
    },
    required: ['amount', 'intervalHours', 'note'],
    additionalProperties: false
  };

  async function callTool(args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'parse_failure_request_retry',
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results must be an array');
    const hit = batch.results.find(entry => entry && entry.callId === callId);
    assert.ok(hit, 'tool result for callId must exist');
    const item = hit.result;
    assert.ok(item, 'tool result item must exist');
    return item;
  }

  try {
    const okSession = 'sess-ok-' + token;
    const okRequest = 'req-ok-' + token;
    remember(okSession, okRequest);
    const okFollowups = [];
    const okAgent = {
      followup(payload) {
        okFollowups.push(payload);
      }
    };
    const okPrompt = 'Return valid JSON for ' + token;
    const beginOk = service.begin({
      requestId: okRequest,
      sessionId: okSession,
      prompt: okPrompt,
      outputSchema
    });
    assert.equal(beginOk.accepted, true);
    assert.equal(beginOk.status, 'awaiting_response');
    assert.equal(beginOk.attempts, 1);

    const validOk = { amount: 1000, intervalHours: 12, note: 'ok-' + token };
    const submitOk = service.submit({
      requestId: okRequest,
      sessionId: okSession,
      responseText: JSON.stringify(validOk),
      agent: okAgent
    });
    assert.equal(submitOk.accepted, true);
    assert.equal(submitOk.resent, false);
    assert.equal(submitOk.status, 'succeeded');
    assert.equal(submitOk.attempts, 1);
    assert.deepEqual(submitOk.result, validOk);
    assert.equal(okFollowups.length, 0, 'parse success must not trigger retry');

    const repeatOk = service.submit({
      requestId: okRequest,
      sessionId: okSession,
      responseText: JSON.stringify(validOk),
      agent: okAgent
    });
    assert.equal(repeatOk.accepted, false);
    assert.equal(repeatOk.reason, 'request_not_awaiting_response');
    assert.equal(repeatOk.status, 'succeeded');
    assert.equal(repeatOk.attempts, 1);
    assert.deepEqual(repeatOk.result, validOk);
    assert.equal(okFollowups.length, 0);

    const duplicateOk = service.begin({
      requestId: okRequest,
      sessionId: okSession,
      prompt: okPrompt,
      outputSchema
    });
    assert.equal(duplicateOk.accepted, false);
    assert.equal(duplicateOk.reason, 'request_exists');
    assert.equal(duplicateOk.status, 'succeeded');
    assert.equal(duplicateOk.attempts, 1);

    const retrySession = 'sess-retry-' + token;
    const retryRequest = 'req-retry-' + token;
    remember(retrySession, retryRequest);
    const retryFollowups = [];
    const retryAgent = {
      followup(payload) {
        retryFollowups.push(payload);
      }
    };
    const retryPrompt = 'Respond using the supplied schema [' + token + ']';
    const beginRetry = service.begin({
      requestId: retryRequest,
      sessionId: retrySession,
      prompt: retryPrompt,
      outputSchema
    });
    assert.equal(beginRetry.accepted, true);
    assert.equal(beginRetry.status, 'awaiting_response');
    assert.equal(beginRetry.attempts, 1);

    const firstBad = service.submit({
      requestId: retryRequest,
      sessionId: retrySession,
      responseText: 'not-json-' + token,
      agent: retryAgent
    });
    assert.equal(firstBad.accepted, true);
    assert.equal(firstBad.resent, true);
    assert.equal(firstBad.status, 'awaiting_response');
    assert.equal(firstBad.attempts, 2);
    assert.equal(retryFollowups.length, 1);
    const sent = retryFollowups[0];
    assert.equal(sent.role, 'user');
    assert.deepEqual(sent.source, { kind: 'user' });
    assert.ok(typeof sent.id === 'string' && sent.id.length > 0, 'followup id must be non-empty');
    assert.ok(Array.isArray(sent.content) && sent.content.length === 1, 'followup content must have one part');
    assert.equal(sent.content[0].type, 'text');
    assert.equal(sent.content[0].text, retryPrompt);

    const validSecond = { amount: 750, intervalHours: 8, note: 'second-' + token };
    const secondOk = service.submit({
      requestId: retryRequest,
      sessionId: retrySession,
      responseText: JSON.stringify(validSecond),
      agent: retryAgent
    });
    assert.equal(secondOk.accepted, true);
    assert.equal(secondOk.resent, false);
    assert.equal(secondOk.status, 'succeeded');
    assert.equal(secondOk.attempts, 2);
    assert.deepEqual(secondOk.result, validSecond);
    assert.equal(retryFollowups.length, 1, 'successful retry must not send another followup');

    const limitSession = 'sess-limit-' + token;
    const limitRequest = 'req-limit-' + token;
    remember(limitSession, limitRequest);
    const limitFollowups = [];
    const limitAgent = {
      followup(payload) {
        limitFollowups.push(payload);
      }
    };
    const beginLimit = service.begin({
      requestId: limitRequest,
      sessionId: limitSession,
      prompt: 'Schema failure limit [' + token + ']',
      outputSchema
    });
    assert.equal(beginLimit.accepted, true);
    assert.equal(beginLimit.attempts, 1);

    const schemaMissing = service.submit({
      requestId: limitRequest,
      sessionId: limitSession,
      responseText: JSON.stringify({ amount: 500, intervalHours: 12 }),
      agent: limitAgent
    });
    assert.equal(schemaMissing.accepted, true);
    assert.equal(schemaMissing.resent, true);
    assert.equal(schemaMissing.status, 'awaiting_response');
    assert.equal(schemaMissing.attempts, 2);
    assert.equal(limitFollowups.length, 1);
    assert.ok(typeof schemaMissing.error === 'string' && schemaMissing.error.length > 0, 'schema failure must report an error');

    const schemaWrongType = service.submit({
      requestId: limitRequest,
      sessionId: limitSession,
      responseText: JSON.stringify({ amount: 'not-an-integer', intervalHours: 12, note: 'wrong-' + token }),
      agent: limitAgent
    });
    assert.equal(schemaWrongType.accepted, true);
    assert.equal(schemaWrongType.resent, true);
    assert.equal(schemaWrongType.status, 'awaiting_response');
    assert.equal(schemaWrongType.attempts, 3);
    assert.equal(limitFollowups.length, 2);
    assert.ok(typeof schemaWrongType.error === 'string' && schemaWrongType.error.length > 0, 'type failure must report an error');

    const thirdBad = service.submit({
      requestId: limitRequest,
      sessionId: limitSession,
      responseText: JSON.stringify({ amount: 500, intervalHours: 12, note: 'extra-' + token, extra: true }),
      agent: limitAgent
    });
    assert.equal(thirdBad.accepted, true);
    assert.equal(thirdBad.resent, false);
    assert.equal(thirdBad.status, 'failed');
    assert.equal(thirdBad.failureKind, 'parse_exhausted');
    assert.equal(thirdBad.attempts, 3);
    assert.equal(limitFollowups.length, 2, 'third failure must not trigger a fourth attempt');

    const noAgentSession = 'sess-noagent-' + token;
    const noAgentRequest = 'req-noagent-' + token;
    remember(noAgentSession, noAgentRequest);
    const beginNoAgent = service.begin({
      requestId: noAgentRequest,
      sessionId: noAgentSession,
      prompt: 'No host agent available [' + token + ']',
      outputSchema
    });
    assert.equal(beginNoAgent.accepted, true);
    const noAgentFailure = service.submit({
      requestId: noAgentRequest,
      sessionId: noAgentSession,
      responseText: 'broken-json-' + token
    });
    assert.equal(noAgentFailure.accepted, true);
    assert.equal(noAgentFailure.resent, false);
    assert.equal(noAgentFailure.status, 'failed');
    assert.equal(noAgentFailure.failureKind, 'dispatch');
    assert.equal(noAgentFailure.attempts, 1, 'dispatch failure must not invent another attempt');
    assert.ok(typeof noAgentFailure.error === 'string' && noAgentFailure.error.length > 0, 'dispatch failure must be recorded');

    const sharedRequest = 'req-shared-' + token;
    const sessionA = 'sess-a-' + token;
    const sessionB = 'sess-b-' + token;
    remember(sessionA, sharedRequest);
    remember(sessionB, sharedRequest);
    const beginA = service.begin({
      requestId: sharedRequest,
      sessionId: sessionA,
      prompt: 'Session A [' + token + ']',
      outputSchema
    });
    const beginB = service.begin({
      requestId: sharedRequest,
      sessionId: sessionB,
      prompt: 'Session B [' + token + ']',
      outputSchema
    });
    assert.equal(beginA.accepted, true);
    assert.equal(beginB.accepted, true);
    const payloadA = { amount: 250, intervalHours: 24, note: 'A-' + token };
    const submitA = service.submit({
      requestId: sharedRequest,
      sessionId: sessionA,
      responseText: JSON.stringify(payloadA)
    });
    assert.equal(submitA.status, 'succeeded');
    assert.equal(submitA.attempts, 1);
    assert.deepEqual(submitA.result, payloadA);
    const stateB = service.status({ requestId: sharedRequest, sessionId: sessionB });
    assert.equal(stateB.status, 'awaiting_response');
    assert.equal(stateB.attempts, 1);
    const payloadB = { amount: 500, intervalHours: 12, note: 'B-' + token };
    const submitB = service.submit({
      requestId: sharedRequest,
      sessionId: sessionB,
      responseText: JSON.stringify(payloadB)
    });
    assert.equal(submitB.status, 'succeeded');
    assert.equal(submitB.attempts, 1);
    assert.deepEqual(submitB.result, payloadB);

    const toolSession = 'sess-tool-' + token;
    const toolRequest = 'req-tool-' + token;
    remember(toolSession, toolRequest);
    const itemBegin = await callTool({
      action: 'begin',
      requestId: toolRequest,
      sessionId: toolSession,
      prompt: 'Tool schema response [' + token + ']',
      outputSchema
    });
    assert.equal(itemBegin.isError, false, itemBegin.error && itemBegin.error.message ? itemBegin.error.message : 'tool begin failed');
    assert.ok(itemBegin.value && typeof itemBegin.value === 'object' && !Array.isArray(itemBegin.value), 'tool begin value must be an object');
    assert.equal(itemBegin.value.accepted, true);
    assert.equal(itemBegin.value.status, 'awaiting_response');
    assert.equal(itemBegin.value.attempts, 1);

    const toolPayload = { amount: 1250, intervalHours: 24, note: 'tool-ok-' + token };
    const itemSubmit = await callTool({
      action: 'submit',
      requestId: toolRequest,
      sessionId: toolSession,
      responseText: JSON.stringify(toolPayload)
    });
    assert.equal(itemSubmit.isError, false, itemSubmit.error && itemSubmit.error.message ? itemSubmit.error.message : 'tool submit failed');
    assert.ok(itemSubmit.value && typeof itemSubmit.value === 'object' && !Array.isArray(itemSubmit.value), 'tool submit value must be an object');
    assert.equal(itemSubmit.value.accepted, true);
    assert.equal(itemSubmit.value.resent, false);
    assert.equal(itemSubmit.value.status, 'succeeded');
    assert.equal(itemSubmit.value.attempts, 1);
    assert.deepEqual(itemSubmit.value.result, toolPayload);

    const itemRepeat = await callTool({
      action: 'submit',
      requestId: toolRequest,
      sessionId: toolSession,
      responseText: JSON.stringify(toolPayload)
    });
    assert.equal(itemRepeat.isError, false, itemRepeat.error && itemRepeat.error.message ? itemRepeat.error.message : 'tool repeat failed');
    assert.ok(itemRepeat.value && typeof itemRepeat.value === 'object' && !Array.isArray(itemRepeat.value), 'tool repeat value must be an object');
    assert.equal(itemRepeat.value.accepted, false);
    assert.equal(itemRepeat.value.reason, 'request_not_awaiting_response');
    assert.equal(itemRepeat.value.status, 'succeeded');
    assert.equal(itemRepeat.value.attempts, 1);
    assert.deepEqual(itemRepeat.value.result, toolPayload);
  } finally {
    if (service && typeof service.clear === 'function') {
      for (const entry of cleanup) {
        service.clear(entry);
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('parseFailureRequestRetry');
  assert.ok(service, 'parseFailureRequestRetry service must be registered');

  const token = globalThis.crypto.randomUUID();
  const requestId = 'integration-request-' + token;
  const retryPrompt = '请按给定 Schema 返回 JSON [' + token + ']';
  const outputSchema = {
    type: 'object',
    properties: {
      amount: { type: 'integer' },
      intervalHours: { type: 'integer', enum: [8, 12, 24] },
      note: { type: 'string' }
    },
    required: ['amount', 'intervalHours', 'note'],
    additionalProperties: false
  };
  const toolName = 'parse_failure_request_retry';
  let sessionId = null;
  let afterSnapshot = null;
  let result = null;

  function unwrap(raw) {
    if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
      try {
        return JSON.parse(raw[0].text);
      } catch (error) {
        return raw;
      }
    }
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch (error) {
        return raw;
      }
    }
    if (raw && typeof raw.content === 'string') {
      try {
        return JSON.parse(raw.content);
      } catch (error) {
        return raw;
      }
    }
    if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
      try {
        return JSON.parse(raw.content[0].text);
      } catch (error) {
        return raw;
      }
    }
    return raw;
  }

  function messageText(message) {
    if (!message) return '';
    if (typeof message.content === 'string') return message.content;
    if (typeof message.text === 'string') return message.text;
    if (Array.isArray(message.content)) {
      let text = '';
      for (const part of message.content) {
        if (typeof part === 'string') text += part;
        else if (part && typeof part.text === 'string') text += part.text;
      }
      return text;
    }
    return '';
  }

  function decodeCallArgs(callEvent) {
    const raw = callEvent && callEvent.data ? callEvent.data.arguments : null;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch (error) {
        return null;
      }
    }
    if (raw && typeof raw === 'object') return raw;
    return null;
  }

  try {
    result = await runTask({
      prompt: '开始解析重试集成验收回合 [' + token + ']',
      responses: [
        {
          tool: toolName,
          arguments: {
            action: 'begin',
            requestId,
            prompt: retryPrompt,
            outputSchema
          }
        },
        {
          tool: toolName,
          arguments: {
            action: 'submit',
            requestId,
            responseText: 'invalid-json-' + token
          }
        },
        '首轮结束确认 [' + token + ']',
        '重试回合结束确认 [' + token + ']'
      ],
      before(agent) {
        if (agent) {
          if (agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
            sessionId = agent.session.id;
          } else if (typeof agent.id === 'string' && agent.id.length > 0) {
            sessionId = agent.id;
          }
        }
      },
      after(agent, taskResult) {
        if (sessionId) {
          afterSnapshot = service.status({ requestId, sessionId });
        }
      }
    });

    assert.ok(result, 'runTask result must exist');
    assert.ok(Array.isArray(result.requests), 'runTask requests must be an array');
    assert.ok(Array.isArray(result.events), 'runTask events must be an array');
    assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'session id must be captured from the real agent');
    assert.ok(result.requests.length >= 2, 'expected at least two model requests');
    assert.ok(result.requests.length >= 4, 'expected queued retry followup to create an additional model request, got ' + result.requests.length);

    const toolCalls = result.events.filter(event => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
    assert.ok(toolCalls.length >= 2, 'expected at least two tool calls for the real tool');
    const beginCall = toolCalls.find(event => {
      const args = decodeCallArgs(event);
      return args && args.action === 'begin' && args.requestId === requestId;
    });
    const submitCall = toolCalls.find(event => {
      const args = decodeCallArgs(event);
      return args && args.action === 'submit' && args.requestId === requestId;
    });
    assert.ok(beginCall && beginCall.data && typeof beginCall.data.callId === 'string', 'begin tool call must be observed with callId');
    assert.ok(submitCall && submitCall.data && typeof submitCall.data.callId === 'string', 'submit tool call must be observed with callId');

    const beginResultEvent = result.events.find(event =>
      event &&
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === beginCall.data.callId
    );
    const submitResultEvent = result.events.find(event =>
      event &&
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === submitCall.data.callId
    );
    assert.ok(beginResultEvent, 'begin tool result event must be linked by callId');
    assert.ok(submitResultEvent, 'submit tool result event must be linked by callId');

    const beginMessage = beginResultEvent.data.message;
    const submitMessage = submitResultEvent.data.message;
    assert.notEqual(beginMessage.isError, true);
    assert.notEqual(submitMessage.isError, true);

    const beginPayload = unwrap(beginMessage.content);
    const submitPayload = unwrap(submitMessage.content);
    assert.ok(beginPayload && typeof beginPayload === 'object', 'begin tool payload must be an object');
    assert.ok(submitPayload && typeof submitPayload === 'object', 'submit tool payload must be an object');
    assert.equal(beginPayload.accepted, true);
    assert.equal(beginPayload.status, 'awaiting_response');
    assert.equal(beginPayload.attempts, 1);

    assert.equal(submitPayload.accepted, true);
    assert.equal(submitPayload.resent, false);
    assert.equal(submitPayload.queued, true);
    assert.equal(submitPayload.status, 'retry_queued');
    assert.equal(submitPayload.attempts, 1);
    assert.ok(typeof submitPayload.error === 'string' && submitPayload.error.length > 0, 'queued retry must retain parse failure error');

    assert.ok(afterSnapshot, 'plugin service status snapshot in after hook must exist');
    assert.equal(afterSnapshot.requestId, requestId);
    assert.equal(afterSnapshot.status, 'awaiting_response');
    assert.equal(afterSnapshot.attempts, 2);
    assert.ok(typeof afterSnapshot.error === 'string' && afterSnapshot.error.length > 0, 'retry state must retain parse failure error');

    const sawFollowupPrompt = result.requests.some(request => {
      if (!request || !Array.isArray(request.messages)) return false;
      return request.messages.some(message => {
        if (!message || message.role !== 'user') return false;
        return messageText(message).trim() === retryPrompt;
      });
    });
    assert.ok(sawFollowupPrompt, 'followup prompt must appear as a user message in a later model request');
  } finally {
    if (service && typeof service.clear === 'function' && typeof sessionId === 'string' && sessionId.length > 0) {
      service.clear({ requestId, sessionId });
    }
  }
}
