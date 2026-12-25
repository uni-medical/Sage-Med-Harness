export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const probe = globalThis.crypto.randomUUID();
  const scopedId = 'scope-' + probe;
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  const toolDef = defs.find((entry) => entry && entry.name === TOOL_NAME);
  assert.ok(toolDef, 'tool not registered: ' + TOOL_NAME);

  try {
    const initialItem = await executeToolThroughHost(ctx, assert, probe, { active: false }, 'initial-clear');
    assert.equal(initialItem.isError, false, initialItem.error?.message);
    const initialText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!initialText.includes(DIFFERENTIAL_MARKER), '信号为空时不应出现鉴别评估指令');

    const scopedOnItem = await executeToolThroughHost(ctx, assert, probe, { active: true, sessionId: scopedId }, 'scoped-on');
    assert.equal(scopedOnItem.isError, false, scopedOnItem.error?.message);
    assert.equal(scopedOnItem.value.accepted, true);
    assert.equal(scopedOnItem.value.active, true);
    const afterScopedOnText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!afterScopedOnText.includes(DIFFERENTIAL_MARKER), '其他作用域的激活不应影响当前作用域');

    const onItem = await executeToolThroughHost(ctx, assert, probe, { active: true }, 'unscoped-on');
    assert.equal(onItem.isError, false, onItem.error?.message);
    assert.equal(onItem.value.accepted, true);
    assert.equal(onItem.value.active, true);
    const onText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(onText.includes(DIFFERENTIAL_MARKER), '启用且出现重叠信号后，后续系统提示未追加鉴别评估指令');
    assert.ok(onText.includes(MULTI_CANDIDATE_PHRASE), '追加指令未要求系统评估其他候选类别');
    assert.ok(onText.includes(SINGLE_PATH_PHRASE), '追加指令未提示不要仅沿单一匹配结果推进');

    const scopedOffItem = await executeToolThroughHost(ctx, assert, probe, { active: false, sessionId: scopedId }, 'scoped-off-while-unscoped-on');
    assert.equal(scopedOffItem.isError, false, scopedOffItem.error?.message);
    assert.equal(scopedOffItem.value.accepted, true);
    assert.equal(scopedOffItem.value.active, false);
    const stillOnText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(stillOnText.includes(DIFFERENTIAL_MARKER), '清除其他作用域不应移除当前作用域的鉴别评估指令');

    const offItem = await executeToolThroughHost(ctx, assert, probe, { active: false }, 'unscoped-off');
    assert.equal(offItem.isError, false, offItem.error?.message);
    assert.equal(offItem.value.accepted, true);
    assert.equal(offItem.value.active, false);
    const offText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!offText.includes(DIFFERENTIAL_MARKER), '清除信号后鉴别评估指令仍残留');

    const invalidActiveItem = await executeToolThroughHost(ctx, assert, probe, { active: 'true' }, 'invalid-active');
    assert.equal(invalidActiveItem.isError, true, 'active 非 boolean 必须被拒绝');

    const invalidScopeItem = await executeToolThroughHost(ctx, assert, probe, { active: true, sessionId: '   ' }, 'invalid-scope');
    assert.equal(invalidScopeItem.isError, true, '空白 sessionId 必须被拒绝');
  } finally {
    try {
      await executeToolThroughHost(ctx, assert, probe, { active: false }, 'finally-unscoped');
    } catch (_cleanupError) {}
    try {
      await executeToolThroughHost(ctx, assert, probe, { active: false, sessionId: scopedId }, 'finally-scoped');
    } catch (_cleanupError) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const probe = globalThis.crypto.randomUUID();
  const responses = [
    { tool: TOOL_NAME, arguments: { active: true } },
    { tool: TOOL_NAME, arguments: { active: false } },
    '已完成合成信号核对。'
  ];
  const result = await runTask({
    prompt: '请在当前回合按工具协议先提交再清除一次合成重叠信号，随后给出简短完成确认。任务标识：' + probe,
    responses
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask requests missing');
  assert.ok(Array.isArray(result.events), 'runTask events missing');
  assert.ok(result.requests.length >= 3, 'expected at least three model requests in this real turn');

  const calls = result.events.filter((event) => event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME);
  assert.ok(calls.length >= 2, 'real turn did not issue both required tool calls');
  assert.ok(calls[0]?.data?.callId, 'first tool call missing callId');
  assert.ok(calls[1]?.data?.callId, 'second tool call missing callId');

  const messageOn = messageForCall(result.events, calls[0]);
  assert.ok(messageOn, 'first tool result not found');
  assert.notEqual(messageOn.isError, true);
  const payloadOn = unwrap(messageOn.content);
  assert.ok(payloadOn && typeof payloadOn === 'object', 'first tool result payload is not an object');
  assert.equal(payloadOn.accepted, true, 'first tool call was not accepted');
  assert.equal(payloadOn.active, true, 'first tool call did not activate the signal');

  const messageOff = messageForCall(result.events, calls[1]);
  assert.ok(messageOff, 'second tool result not found');
  assert.notEqual(messageOff.isError, true);
  const payloadOff = unwrap(messageOff.content);
  assert.ok(payloadOff && typeof payloadOff === 'object', 'second tool result payload is not an object');
  assert.equal(payloadOff.accepted, true, 'second tool call was not accepted');
  assert.equal(payloadOff.active, false, 'second tool call did not clear the signal');

  const beforeText = textOf(result.requests[0]?.messages);
  const activeText = textOf(result.requests[1]?.messages);
  const clearedText = textOf(result.requests[2]?.messages);
  assert.ok(!beforeText.includes(DIFFERENTIAL_MARKER), '触发前不应出现鉴别评估指令');
  assert.ok(activeText.includes(DIFFERENTIAL_MARKER), '启用后下一请求未出现鉴别评估指令');
  assert.ok(activeText.includes(MULTI_CANDIDATE_PHRASE), '启用后下一请求未要求评估其他候选类别');
  assert.ok(!clearedText.includes(DIFFERENTIAL_MARKER), '清除后下一请求仍残留鉴别评估指令');
}

const TOOL_NAME = 'med-overlap-symptom-signal';
const DIFFERENTIAL_MARKER = 'medOverlapSymptom 鉴别评估';
const MULTI_CANDIDATE_PHRASE = '系统评估其他可能的候选类别';
const SINGLE_PATH_PHRASE = '不要仅沿单一匹配结果推进';

function textOf(value) {
  try {
    const out = JSON.stringify(value);
    return typeof out === 'string' ? out : '';
  } catch (_err) {
    return '';
  }
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_err) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_err) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_err) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_err) { return raw; }
  }
  return raw;
}

function messageForCall(events, call) {
  return events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
}

async function executeToolThroughHost(ctx, assert, probe, args, suffix) {
  const callId = probe + '-' + suffix;
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool result not found for ' + callId);
  const item = hit.result;
  assert.ok(item, 'tool result envelope missing for ' + callId);
  return item;
}
