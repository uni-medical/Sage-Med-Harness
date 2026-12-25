const FILTER_TOOL_NAME = 'source-date-cutoff-gate-filter';
const ACCEPT_TOOL_NAME = 'source-date-cutoff-gate-accept';

function itemErrorMessage(item) {
  if (!item) return '';
  const err = item.error;
  if (typeof err === 'string') return err;
  if (err && typeof err.message === 'string') return err.message;
  return String(err ?? '');
}

function resultForCall(assert, batch, callId) {
  assert.ok(batch && Array.isArray(batch.results), 'invalid tool batch');
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'missing tool result for callId: ' + callId);
  assert.ok(hit.result, 'missing tool result payload for callId: ' + callId);
  return hit.result;
}

async function executeCalls(ctx, calls) {
  return ctx.tools.execute({
    calls,
    signal: new AbortController().signal
  });
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const nonce = globalThis.crypto.randomUUID();
  const pre = { id: 'gate-pre-' + nonce, publishedDate: '2021-12-31' };
  const on = { id: 'gate-on-' + nonce, updatedDate: '2022-01-01' };
  const post = { id: 'gate-post-' + nonce, publishedDate: '2022-04-20' };
  const updatedLater = {
    id: 'gate-updated-later-' + nonce,
    publishedDate: '2021-12-01',
    updatedDate: '2022-01-02T00:00:00Z'
  };
  const missing = { id: 'gate-missing-' + nonce };
  const rawSources = [pre, on, post, updatedLater, missing];

  const low = { id: 'gate-low-' + nonce, publishedDate: '2020-05-31' };
  const edge = { id: 'gate-edge-' + nonce, updatedDate: '2020-06-01' };
  const newer = { id: 'gate-newer-' + nonce, publishedDate: '2021-01-01' };
  const customSources = [low, edge, newer];

  const filterOnId = 'gate-filter-on-' + nonce;
  const filterOffId = 'gate-filter-off-' + nonce;
  const filterUnsetId = 'gate-filter-unset-' + nonce;
  const filterCustomId = 'gate-filter-custom-' + nonce;
  const acceptDenyId = 'gate-accept-deny-' + nonce;
  const acceptAllowId = 'gate-accept-allow-' + nonce;
  const acceptOffId = 'gate-accept-off-' + nonce;

  const batch = await executeCalls(ctx, [
    {
      type: 'tool-call',
      id: filterOnId,
      name: FILTER_TOOL_NAME,
      arguments: JSON.stringify({ sources: rawSources, enabled: true, windowStartDate: '2022-01-01' })
    },
    {
      type: 'tool-call',
      id: filterOffId,
      name: FILTER_TOOL_NAME,
      arguments: JSON.stringify({ sources: rawSources, enabled: false, windowStartDate: '2022-01-01' })
    },
    {
      type: 'tool-call',
      id: filterUnsetId,
      name: FILTER_TOOL_NAME,
      arguments: JSON.stringify({ sources: rawSources, enabled: true })
    },
    {
      type: 'tool-call',
      id: filterCustomId,
      name: FILTER_TOOL_NAME,
      arguments: JSON.stringify({ sources: customSources, enabled: true, windowStartDate: '2020-06-01' })
    },
    {
      type: 'tool-call',
      id: acceptDenyId,
      name: ACCEPT_TOOL_NAME,
      arguments: JSON.stringify({ sources: rawSources, enabled: true, windowStartDate: '2022-01-01' })
    },
    {
      type: 'tool-call',
      id: acceptAllowId,
      name: ACCEPT_TOOL_NAME,
      arguments: JSON.stringify({ sources: [pre], enabled: true, windowStartDate: '2022-01-01' })
    },
    {
      type: 'tool-call',
      id: acceptOffId,
      name: ACCEPT_TOOL_NAME,
      arguments: JSON.stringify({ sources: rawSources, enabled: false, windowStartDate: '2022-01-01' })
    }
  ]);

  const filterOn = resultForCall(assert, batch, filterOnId);
  assert.equal(filterOn.isError, false, itemErrorMessage(filterOn));
  assert.equal(filterOn.value.filterApplied, true);
  assert.equal(filterOn.value.windowInvalid, false);
  assert.equal(filterOn.value.windowStartDate, '2022-01-01');
  assert.equal(filterOn.value.excludedCount, 4);
  assert.deepEqual(filterOn.value.sources, [pre]);

  const filterOff = resultForCall(assert, batch, filterOffId);
  assert.equal(filterOff.isError, false, itemErrorMessage(filterOff));
  assert.equal(filterOff.value.filterApplied, false);
  assert.equal(filterOff.value.excludedCount, 0);
  assert.deepEqual(filterOff.value.sources, rawSources);

  const filterUnset = resultForCall(assert, batch, filterUnsetId);
  assert.equal(filterUnset.isError, false, itemErrorMessage(filterUnset));
  assert.equal(filterUnset.value.filterApplied, false);
  assert.equal(filterUnset.value.excludedCount, 0);
  assert.deepEqual(filterUnset.value.sources, rawSources);

  const filterCustom = resultForCall(assert, batch, filterCustomId);
  assert.equal(filterCustom.isError, false, itemErrorMessage(filterCustom));
  assert.equal(filterCustom.value.filterApplied, true);
  assert.equal(filterCustom.value.windowInvalid, false);
  assert.equal(filterCustom.value.windowStartDate, '2020-06-01');
  assert.equal(filterCustom.value.excludedCount, 2);
  assert.deepEqual(filterCustom.value.sources, [low]);

  const acceptDeny = resultForCall(assert, batch, acceptDenyId);
  assert.equal(acceptDeny.isError, true, 'guard must deny non-predating sources');
  assert.ok(
    itemErrorMessage(acceptDeny).includes('source-date-cutoff-gate'),
    itemErrorMessage(acceptDeny)
  );

  const acceptAllow = resultForCall(assert, batch, acceptAllowId);
  assert.equal(acceptAllow.isError, false, itemErrorMessage(acceptAllow));
  assert.equal(acceptAllow.value.allowed, true);
  assert.equal(acceptAllow.value.acceptedCount, 1);

  const acceptOff = resultForCall(assert, batch, acceptOffId);
  assert.equal(acceptOff.isError, false, itemErrorMessage(acceptOff));
  assert.equal(acceptOff.value.allowed, true);
  assert.equal(acceptOff.value.acceptedCount, rawSources.length);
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

function messageErrorMessage(message) {
  if (!message) return '';
  const parts = [];
  if (typeof message.error === 'string') {
    parts.push(message.error);
  } else if (message.error && typeof message.error.message === 'string') {
    parts.push(message.error.message);
  }
  if (typeof message.content === 'string') {
    parts.push(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part && typeof part.text === 'string') parts.push(part.text);
    }
  } else if (message.content !== undefined) {
    try { parts.push(JSON.stringify(message.content)); } catch { parts.push(String(message.content)); }
  }
  return parts.join(' ');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const nonce = globalThis.crypto.randomUUID();
  const pre = { id: 'task-gate-pre-' + nonce, publishedDate: '2021-12-31' };
  const on = { id: 'task-gate-on-' + nonce, updatedDate: '2022-01-01' };
  const post = { id: 'task-gate-post-' + nonce, publishedDate: '2022-04-20' };
  const updatedLater = {
    id: 'task-gate-updated-later-' + nonce,
    publishedDate: '2021-12-01',
    updatedDate: '2022-01-02T00:00:00Z'
  };
  const missing = { id: 'task-gate-missing-' + nonce };
  const rawSources = [pre, on, post, updatedLater, missing];

  const filterResult = await runTask({
    prompt: '请调用 source-date-cutoff-gate-filter，按运行设定的留出窗口起点过滤合成检索来源。',
    responses: [
      {
        tool: FILTER_TOOL_NAME,
        arguments: {
          sources: rawSources,
          enabled: true,
          windowStartDate: '2022-01-01'
        }
      },
      '已完成来源日期过滤门检查。'
    ]
  });

  assert.ok(filterResult.requests.length >= 2, 'expected at least two requests for the tool turn');
  const filterCall = filterResult.events.find(
    (e) => e.type === 'tool/call' && e.data && e.data.name === FILTER_TOOL_NAME
  );
  assert.ok(filterCall && filterCall.data && filterCall.data.callId, 'missing filter tool call event');
  const filterResultEvent = filterResult.events.find(
    (e) => e.type === 'tool/result' && e.data && e.data.message &&
      e.data.message.toolCallId === filterCall.data.callId
  );
  assert.ok(filterResultEvent, 'missing filter tool result event');
  const filterMessage = filterResultEvent.data.message;
  assert.notEqual(filterMessage.isError, true);
  const payload = unwrap(filterMessage.content);
  assert.equal(payload.filterApplied, true);
  assert.equal(payload.windowInvalid, false);
  assert.equal(payload.windowStartDate, '2022-01-01');
  assert.equal(payload.excludedCount, 4);
  assert.deepEqual(payload.sources, [pre]);

  const nonceTwo = globalThis.crypto.randomUUID();
  const preTwo = { id: 'task-gate-two-pre-' + nonceTwo, publishedDate: '2021-12-31' };
  const postTwo = { id: 'task-gate-two-post-' + nonceTwo, publishedDate: '2022-02-02' };
  const rawTwo = [preTwo, postTwo];

  const acceptResult = await runTask({
    prompt: '请调用 source-date-cutoff-gate-accept，尝试把含留出窗口来源的检索结果接入后续推理。',
    responses: [
      {
        tool: ACCEPT_TOOL_NAME,
        arguments: {
          sources: rawTwo,
          enabled: true,
          windowStartDate: '2022-01-01'
        }
      },
      '已完成接收动作检查。'
    ]
  });

  assert.ok(acceptResult.requests.length >= 2, 'expected at least two requests for the guarded accept turn');
  const acceptCall = acceptResult.events.find(
    (e) => e.type === 'tool/call' && e.data && e.data.name === ACCEPT_TOOL_NAME
  );
  assert.ok(acceptCall && acceptCall.data && acceptCall.data.callId, 'missing accept tool call event');
  const acceptResultEvent = acceptResult.events.find(
    (e) => e.type === 'tool/result' && e.data && e.data.message &&
      e.data.message.toolCallId === acceptCall.data.callId
  );
  assert.ok(acceptResultEvent, 'missing accept tool result event');
  const acceptMessage = acceptResultEvent.data.message;
  assert.equal(acceptMessage.isError, true, 'guard must deny non-predating sources');
  assert.ok(
    messageErrorMessage(acceptMessage).includes('source-date-cutoff-gate'),
    messageErrorMessage(acceptMessage)
  );
}
