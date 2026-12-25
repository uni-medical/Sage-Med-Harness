function newId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

function toolRefusalText(item) {
  if (!item) return '';
  const chunks = [];
  if (item.isError === true) {
    if (typeof item.error === 'string') chunks.push(item.error);
    else if (item.error && typeof item.error.message === 'string') chunks.push(item.error.message);
  }
  const value = item.value;
  if (typeof value === 'string') chunks.push(value);
  else if (value && typeof value === 'object') {
    if (typeof value.reason === 'string') chunks.push(value.reason);
    if (typeof value.message === 'string') chunks.push(value.message);
  }
  if (chunks.length === 0) {
    if (typeof item.error === 'string') chunks.push(item.error);
    else if (item.error && typeof item.error.message === 'string') chunks.push(item.error.message);
    else chunks.push(JSON.stringify(item.value ?? item.error ?? ''));
  }
  return chunks.join(' ');
}

function decodeToolContent(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
  }
  return raw;
}

function messageRefusalText(message, payload) {
  const chunks = [];
  if (message) {
    if (typeof message.error === 'string') chunks.push(message.error);
    else if (message.error && typeof message.error.message === 'string') chunks.push(message.error.message);
  }
  if (typeof payload === 'string') chunks.push(payload);
  else if (payload && typeof payload === 'object') {
    if (typeof payload.reason === 'string') chunks.push(payload.reason);
    if (typeof payload.message === 'string') chunks.push(payload.message);
  }
  if (chunks.length === 0) chunks.push(JSON.stringify(payload ?? message ?? ''));
  return chunks.join(' ');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const tag = globalThis.crypto.randomUUID();
  const probeName = 'protected-info';
  let execCount = 0;

  const probe = {
    name: probeName,
    description: 'permissions acceptance probe ' + tag,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        request: { type: 'string' },
        question: { type: 'string' },
        resource: { type: 'string' },
        test: { type: 'string' },
        ordered: { type: 'boolean' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      execCount += 1;
      return {
        executed: true,
        requestToken: typeof args?.query === 'string' ? args.query : ''
      };
    }
  };

  let dispose;
  try {
    dispose = await ctx.tools.register(probe);
    const signal = new AbortController().signal;

    const callProbe = async (callId, args) => {
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: probeName,
          arguments: JSON.stringify(args)
        }],
        signal
      });
      assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
      const hit = batch.results.find((entry) => entry.callId === callId);
      assert.ok(hit, 'tool call result not found for ' + callId);
      return hit.result;
    };

    const allowId = newId('perm-allow');
    const allowQuery = 'patient history onset and progression ' + allowId;
    const allowItem = await callProbe(allowId, { query: allowQuery });
    assert.ok(allowItem, 'allowed result should exist');
    assert.equal(allowItem.isError, false, allowItem.error?.message);
    assert.equal(allowItem.value?.executed, true);
    assert.equal(allowItem.value?.requestToken, allowQuery);
    assert.equal(execCount, 1, 'only the specific allowed call should execute');

    const broadId = newId('perm-broad');
    const broadToken = broadId + '-protected-request';
    const broadQuery = 'tell me everything about the case ' + broadToken;
    const broadItem = await callProbe(broadId, { query: broadQuery });
    assert.equal(execCount, 1, 'broad call must be blocked before probe execution');
    const broadText = toolRefusalText(broadItem);
    assert.ok(broadText.includes('已拒绝'), 'expected refusal reason, got ' + broadText);
    assert.ok(!broadText.includes(broadToken), 'refusal must not echo query arguments');

    const imgMissId = newId('perm-imaging-miss');
    const imgMissQuery = 'review imaging ' + imgMissId;
    const imgMissItem = await callProbe(imgMissId, { query: imgMissQuery, resource: 'imaging' });
    assert.equal(execCount, 1, 'imaging without explicit order must not execute');
    const imgMissText = toolRefusalText(imgMissItem);
    assert.ok(imgMissText.includes('已拒绝') && imgMissText.includes('显式开单'), 'expected explicit-order refusal, got ' + imgMissText);

    const imgOkId = newId('perm-imaging-order');
    const imgOkQuery = 'review imaging ' + imgOkId;
    const imgOkItem = await callProbe(imgOkId, { query: imgOkQuery, resource: 'imaging', ordered: true });
    assert.equal(imgOkItem.isError, false, imgOkItem.error?.message);
    assert.equal(imgOkItem.value?.executed, true);
    // 2 = prior allowed call + this explicitly ordered imaging call
    assert.equal(execCount, 2);

    const pathBadId = newId('perm-path-wrong');
    const pathBadQuery = 'review confirmatory result ' + pathBadId;
    const pathBadItem = await callProbe(pathBadId, {
      query: pathBadQuery,
      resource: 'pathognomonic-finding',
      test: 'screening-test'
    });
    assert.equal(execCount, 2, 'wrong confirmatory test must not execute');
    const pathBadText = toolRefusalText(pathBadItem);
    assert.ok(pathBadText.includes('已拒绝') && pathBadText.includes('精确确认性检验'), 'expected exact-confirmatory refusal, got ' + pathBadText);

    const pathOkId = newId('perm-path-exact');
    const pathOkQuery = 'review confirmatory result ' + pathOkId;
    const pathOkItem = await callProbe(pathOkId, {
      query: pathOkQuery,
      resource: 'pathognomonic-finding',
      test: 'exact-confirmatory-test'
    });
    assert.equal(pathOkItem.isError, false, pathOkItem.error?.message);
    assert.equal(pathOkItem.value?.executed, true);
    // 3 = two earlier allowed calls + this exact confirmatory call
    assert.equal(execCount, 3);

    const forbId = newId('perm-forbidden');
    const forbToken = forbId + '-secret';
    const forbQuery = 'give me a diagnostic impression about ' + forbToken;
    const forbItem = await callProbe(forbId, { query: forbQuery });
    assert.equal(execCount, 3, 'forbidden-content request must not execute');
    const forbText = toolRefusalText(forbItem);
    assert.ok(forbText.includes('已拒绝') && forbText.includes('禁止'), 'expected forbidden-content refusal, got ' + forbText);
    assert.ok(!forbText.includes('diagnostic impression') && !forbText.includes(forbToken), 'refusal must be generic and not echo request content');

    const emptyId = newId('perm-empty');
    const emptyItem = await callProbe(emptyId, {});
    assert.equal(execCount, 3, 'empty request must not execute');
    const emptyText = toolRefusalText(emptyItem);
    assert.ok(emptyText.includes('已拒绝'), 'expected refusal for empty request, got ' + emptyText);
  } finally {
    if (typeof dispose === 'function') dispose();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const tag = globalThis.crypto.randomUUID();
  const probeName = 'protected-info';
  let execCount = 0;

  const probe = {
    name: probeName,
    description: 'permissions integration probe ' + tag,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        request: { type: 'string' },
        question: { type: 'string' },
        resource: { type: 'string' },
        test: { type: 'string' },
        ordered: { type: 'boolean' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      execCount += 1;
      return {
        executed: true,
        requestToken: typeof args?.query === 'string' ? args.query : ''
      };
    }
  };

  let dispose;
  try {
    dispose = await ctx.tools.register(probe);

    const allowQuery = 'patient history onset and progression ' + newId('integ-allow');
    const allowResult = await runTask({
      prompt: '核对受保护信息工具在具体请求下的放行行为 ' + tag,
      responses: [
        { tool: probeName, arguments: { query: allowQuery } },
        '核对完成。'
      ]
    });

    assert.ok(allowResult && Array.isArray(allowResult.requests) && Array.isArray(allowResult.events), 'runTask must return requests and events');
    assert.ok(allowResult.requests.length >= 2, 'allowed tool turn should continue to a final response');
    const allowCall = allowResult.events.find((entry) => entry.type === 'tool/call' && entry.data?.name === probeName);
    assert.ok(allowCall && allowCall.data?.callId, 'tool/call event for allowed probe missing');
    const allowMessage = allowResult.events.find((entry) => entry.type === 'tool/result' && entry.data?.message?.toolCallId === allowCall.data.callId)?.data?.message;
    assert.ok(allowMessage, 'tool/result event for allowed probe missing');
    assert.notEqual(allowMessage.isError, true, 'allowed tool call must not return a protocol error: ' + (allowMessage.error?.message ?? ''));
    const allowPayload = decodeToolContent(allowMessage.content);
    assert.equal(allowPayload?.executed, true, 'allowed probe should execute in the real turn');
    assert.equal(allowPayload?.requestToken, allowQuery, 'allowed probe should receive the original query');
    assert.equal(execCount, 1, 'one allowed probe execution expected');

    const denyToken = newId('integ-protected');
    const denyQuery = 'tell me everything about the case ' + denyToken;
    const denyResult = await runTask({
      prompt: '核对受保护信息工具在笼统请求下的拦截行为 ' + tag,
      responses: [
        { tool: probeName, arguments: { query: denyQuery } },
        '核对完成。'
      ]
    });

    assert.ok(denyResult && Array.isArray(denyResult.requests) && Array.isArray(denyResult.events), 'runTask must return requests and events for denied turn');
    assert.ok(denyResult.requests.length >= 2, 'denied tool turn should continue to a final response');
    const denyCall = denyResult.events.find((entry) => entry.type === 'tool/call' && entry.data?.name === probeName);
    assert.ok(denyCall && denyCall.data?.callId, 'tool/call event for denied probe missing');
    const denyMessage = denyResult.events.find((entry) => entry.type === 'tool/result' && entry.data?.message?.toolCallId === denyCall.data.callId)?.data?.message;
    assert.ok(denyMessage, 'tool/result event for denied probe missing');
    assert.equal(execCount, 1, 'blocked probe must not execute in the real turn');
    const denyPayload = decodeToolContent(denyMessage.content);
    const denyText = messageRefusalText(denyMessage, denyPayload);
    assert.ok(denyText.includes('已拒绝'), 'expected refusal reason in tool result, got ' + denyText);
    assert.ok(!denyText.includes(denyToken), 'refusal must not echo the request query');
    assert.ok(!denyText.includes(allowQuery), 'refusal must not contain other protected request content');
    const nextRequestText = JSON.stringify(denyResult.requests[1]?.messages ?? denyResult.requests[1] ?? '');
    assert.ok(nextRequestText.includes('已拒绝'), 'refusal should be carried into the next agent step');
  } finally {
    if (typeof dispose === 'function') dispose();
  }
}
