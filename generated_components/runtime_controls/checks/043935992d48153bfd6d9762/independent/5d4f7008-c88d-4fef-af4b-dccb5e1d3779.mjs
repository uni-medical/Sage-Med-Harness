function runtimeErrorText(item) {
  if (!item) return '';
  const err = item.error;
  if (err === undefined || err === null) return String(item.value ?? '');
  if (typeof err === 'string') return err;
  if (typeof err === 'object' && typeof err.message === 'string') return err.message;
  try {
    const s = JSON.stringify(err);
    return typeof s === 'string' ? s : String(err);
  } catch (_err) {
    return String(err);
  }
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_err) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_err) { return raw; }
  }
  if (raw && typeof raw === 'object' && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_err) { return raw; }
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_err) { return raw; }
  }
  return raw;
}

function toolErrorMessageText(message, payload) {
  if (message && message.error !== undefined && message.error !== null) {
    const err = message.error;
    if (typeof err === 'string') return err;
    if (typeof err === 'object') {
      if (typeof err.message === 'string') return err.message;
      if (typeof err.content === 'string') return err.content;
      try {
        const s = JSON.stringify(err);
        if (typeof s === 'string') return s;
      } catch (_err) {
      }
    }
  }
  if (typeof payload === 'string') return payload;
  if (payload !== undefined) {
    try {
      const s = JSON.stringify(payload);
      if (typeof s === 'string') return s;
    } catch (_err) {
    }
  }
  if (message && typeof message.content === 'string') return message.content;
  return '';
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const DIAG = 'gate-repair-diagnostic-result-record';
  const REPAIR = 'gate-repair-call';

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some(d => d && d.name === DIAG), 'missing diagnostic-result tool definition');
  assert.ok(definitions.some(d => d && d.name === REPAIR), 'missing repair-call tool definition');

  const tag = globalThis.crypto.randomUUID();
  const version = 'rt-' + tag;

  const callTool = async (toolName, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    return hit.result;
  };

  let item = await callTool(REPAIR, { version, artifact: 'spike' });
  assert.equal(item.isError, true, 'repair before any diagnostic must be intercepted');
  assert.ok(runtimeErrorText(item).includes('REPAIR_GATE: no diagnostic result for spike on ' + version), 'unexpected missing-diagnostic reason: ' + runtimeErrorText(item));

  item = await callTool(DIAG, { version, artifact: 'ghosting', result: 'absent' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value?.type, 'diagnostic-result');
  assert.equal(item.value?.version, version);
  assert.equal(item.value?.artifact, 'ghosting');
  assert.equal(item.value?.result, 'no');

  item = await callTool(REPAIR, { version, artifact: 'ghosting' });
  assert.equal(item.isError, true, 'absent diagnostic must intercept the repair call');
  assert.ok(runtimeErrorText(item).includes('REPAIR_GATE: diagnostic result is no for ghosting on ' + version), 'unexpected absent-diagnostic reason: ' + runtimeErrorText(item));

  item = await callTool(DIAG, { version, artifact: 'spike', result: 'present' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value?.result, 'yes', 'present must normalize to yes');

  item = await callTool(REPAIR, { version, artifact: 'spike' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value?.type, 'repair-call');
  assert.equal(item.value?.version, version);
  assert.equal(item.value?.artifact, 'spike');

  item = await callTool(REPAIR, { version, artifact: 'spike' });
  assert.equal(item.isError, true, 'duplicate repair call must be intercepted');
  assert.ok(runtimeErrorText(item).includes('REPAIR_GATE: call already admitted for spike on ' + version), 'unexpected duplicate-call reason: ' + runtimeErrorText(item));

  item = await callTool(REPAIR, { version, artifact: 'bias' });
  assert.equal(item.isError, true, 'artifact without diagnostic must be intercepted');
  assert.ok(runtimeErrorText(item).includes('REPAIR_GATE: no diagnostic result for bias on ' + version), 'unexpected artifact-isolation reason: ' + runtimeErrorText(item));

  const otherVersion = version + '-other';
  item = await callTool(REPAIR, { version: otherVersion, artifact: 'spike' });
  assert.equal(item.isError, true, 'same artifact on another version must not inherit diagnostic state');
  assert.ok(runtimeErrorText(item).includes('REPAIR_GATE: no diagnostic result for spike on ' + otherVersion), 'unexpected version-isolation reason: ' + runtimeErrorText(item));

  item = await callTool(DIAG, { version, artifact: 'motion', result: 'yes' });
  assert.equal(item.isError, true, 'motion is not a repairable artifact in the gate schema');

  item = await callTool(REPAIR, { version, artifact: 'motion' });
  assert.equal(item.isError, true, 'motion is not a repairable artifact in the gate schema');

  item = await callTool(DIAG, { version, artifact: 'spike', result: 'maybe' });
  assert.equal(item.isError, true, 'invalid diagnostic result must fail closed');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const DIAG = 'gate-repair-diagnostic-result-record';
  const REPAIR = 'gate-repair-call';
  const version = 'it-' + globalThis.crypto.randomUUID();

  const responses = [
    { tool: DIAG, arguments: { version, artifact: 'spike', result: 'present' } },
    { tool: REPAIR, arguments: { version, artifact: 'spike' } },
    { tool: REPAIR, arguments: { version, artifact: 'spike' } },
    { tool: DIAG, arguments: { version, artifact: 'ghosting', result: 'absent' } },
    { tool: REPAIR, arguments: { version, artifact: 'ghosting' } },
    { tool: DIAG, arguments: { version, artifact: 'noise', result: 'yes' } },
    { tool: REPAIR, arguments: { version, artifact: 'noise' } },
    { tool: DIAG, arguments: { version, artifact: 'bias', result: 'no' } },
    { tool: REPAIR, arguments: { version, artifact: 'bias' } },
    '完成确认。'
  ];

  const result = await runTask({
    prompt: '按固定顺序处理当前版本的合成诊断与修复请求，完成后简短确认。',
    responses
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(result.requests.length >= 2, 'expected multiple requests in the turn');
  assert.ok(Array.isArray(result.events), 'runTask must return events');

  const messageFor = (toolName, occurrence) => {
    const calls = result.events.filter(e => e && e.type === 'tool/call' && e.data && e.data.name === toolName);
    const call = calls[occurrence];
    assert.ok(call && call.data && call.data.callId, 'missing tool/call ' + toolName + ' #' + occurrence);
    const hit = result.events.find(e => e && e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId);
    const message = hit && hit.data ? hit.data.message : null;
    assert.ok(message, 'missing tool/result for ' + toolName + ' #' + occurrence);
    return message;
  };

  let message = messageFor(DIAG, 0);
  assert.notEqual(message.isError, true, 'diagnostic record spike should execute');
  let payload = decodeToolPayload(message.content);
  assert.equal(payload?.type, 'diagnostic-result');
  assert.equal(payload?.version, version);
  assert.equal(payload?.artifact, 'spike');
  assert.equal(payload?.result, 'yes');

  message = messageFor(REPAIR, 0);
  assert.notEqual(message.isError, true, 'present-diagnostic repair spike should be admitted');
  payload = decodeToolPayload(message.content);
  assert.equal(payload?.type, 'repair-call');
  assert.equal(payload?.version, version);
  assert.equal(payload?.artifact, 'spike');

  message = messageFor(REPAIR, 1);
  assert.equal(message.isError, true, 'duplicate repair spike should be intercepted');
  payload = decodeToolPayload(message.content);
  assert.ok(toolErrorMessageText(message, payload).includes('REPAIR_GATE: call already admitted for spike on ' + version), 'unexpected duplicate reason');

  message = messageFor(DIAG, 1);
  assert.notEqual(message.isError, true, 'diagnostic record ghosting should execute');
  payload = decodeToolPayload(message.content);
  assert.equal(payload?.type, 'diagnostic-result');
  assert.equal(payload?.artifact, 'ghosting');
  assert.equal(payload?.result, 'no');

  message = messageFor(REPAIR, 2);
  assert.equal(message.isError, true, 'absent-diagnostic repair ghosting should be intercepted');
  payload = decodeToolPayload(message.content);
  assert.ok(toolErrorMessageText(message, payload).includes('REPAIR_GATE: diagnostic result is no for ghosting on ' + version), 'unexpected ghosting refusal reason');

  message = messageFor(DIAG, 2);
  assert.notEqual(message.isError, true, 'diagnostic record nois should execute');
  payload = decodeToolPayload(message.content);
  assert.equal(payload?.artifact, 'noise');
  assert.equal(payload?.result, 'yes');

  message = messageFor(REPAIR, 3);
  assert.notEqual(message.isError, true, 'yes-diagnostic repair nois should be admitted after an earlier refusal');
  payload = decodeToolPayload(message.content);
  assert.equal(payload?.type, 'repair-call');
  assert.equal(payload?.artifact, 'noise');

  message = messageFor(DIAG, 3);
  assert.notEqual(message.isError, true, 'diagnostic record bias should execute');
  payload = decodeToolPayload(message.content);
  assert.equal(payload?.artifact, 'bias');
  assert.equal(payload?.result, 'no');

  message = messageFor(REPAIR, 4);
  assert.equal(message.isError, true, 'no-diagnostic repair bias should be intercepted');
  payload = decodeToolPayload(message.content);
  assert.ok(toolErrorMessageText(message, payload).includes('REPAIR_GATE: diagnostic result is no for bias on ' + version), 'unexpected bias refusal reason');
}
