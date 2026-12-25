const TOOL_NAME = 'contextMemoryCompactionRecord';
const CONTEXT_CHAR_LIMIT = 1024;
const EVENT_OUTPUT_LIMIT = 512;

function collectPromptText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(collectPromptText).join('\n');
  if (value && typeof value === 'object') {
    const pieces = [];
    for (const key of ['sections', 'contexts', 'variables', 'tools']) {
      if (key in value) pieces.push(collectPromptText(value[key]));
    }
    if (pieces.length) return pieces.join('\n');
    return Object.values(value).map(collectPromptText).join('\n');
  }
  return '';
}

async function callTool(ctx, assert, args, label, suffix) {
  const callId = 'cmc-' + label + '-' + suffix;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'missing batch.results for ' + label);
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'missing tool result for ' + label);
  assert.ok(hit.result, 'missing result item for ' + label);
  return { callId, item: hit.result };
}

async function callToolValue(ctx, assert, args, label, suffix) {
  const { item } = await callTool(ctx, assert, args, label, suffix);
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

function extractToolPayload(raw) {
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

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();
  const shortText = 'runtime small context ' + unique;
  // 默认上下文阈值 1024；短输入保持在其下，用于对照未触发路径。
  assert.ok(shortText.length < CONTEXT_CHAR_LIMIT, 'short context must stay below default context threshold');

  const marker = 'result: ' + unique + ' keep-runtime-key';
  const longContext = [
    ('runtime background detail line').repeat(120),
    marker,
    ('runtime tail line').repeat(40)
  ].join('\n');
  // 输入体积必须越过上下文触发阈值，才能触发摘要与重初始化。
  assert.ok(longContext.length > CONTEXT_CHAR_LIMIT, 'long context must exceed default context threshold');

  const eventMarker = 'result: ' + unique + ' keep-event-key';
  const eventRaw = [
    ('runtime event line').repeat(120),
    eventMarker,
    ('runtime event tail').repeat(20)
  ].join('\n');
  // 单事件输出越过事件阈值时，应先经摘要子代理压缩再注入。
  assert.ok(eventRaw.length > EVENT_OUTPUT_LIMIT, 'long event must exceed default event threshold');

  try {
    const neg = await callToolValue(ctx, assert, { reset: true, context: shortText }, 'neg', unique);
    assert.equal(neg.contextCompressed, false, 'short context should not compress');
    assert.equal(neg.promptFragment, '', 'short context should not inject prompt fragment');
    const negPrompt = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.equal(negPrompt.includes(unique), false, 'short context should not appear as summary injection');

    const pos = await callToolValue(ctx, assert, { reset: true, context: longContext }, 'pos', unique);
    assert.equal(pos.contextCompressed, true, 'long context must trigger summary compaction');
    assert.ok(pos.windowLengthAfter < pos.windowLengthBefore, 'compacted window must shrink');
    assert.ok(typeof pos.promptFragment === 'string' && pos.promptFragment.includes(marker), 'key result must survive summarization');
    const posPrompt = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(posPrompt.includes(marker), 'compressed summary must be injected through systemPrompt');

    const ev = await callToolValue(ctx, assert, { reset: true, context: shortText, eventOutput: eventRaw }, 'ev', unique);
    assert.equal(ev.eventOutputCompressed, true, 'lengthy event output must be summarized before injection');
    assert.equal(ev.contextCompressed, false, 'short context stays below context threshold');
    assert.ok(ev.windowLengthAfter < ev.windowLengthBefore, 'event compaction must reduce observed volume');
    assert.ok(typeof ev.promptFragment === 'string' && ev.promptFragment.includes(eventMarker), 'event key result must survive summarization');
    const evPrompt = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(evPrompt.includes(eventMarker), 'compressed event summary must be injected through systemPrompt');

    const invalidCallId = 'cmc-invalid-' + unique;
    const invalidBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: invalidCallId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ reset: true, context: 12 })
      }],
      signal: new AbortController().signal
    });
    assert.ok(invalidBatch && Array.isArray(invalidBatch.results), 'missing invalid batch.results');
    const invalidHit = invalidBatch.results.find((r) => r.callId === invalidCallId);
    assert.ok(invalidHit && invalidHit.result, 'missing invalid tool result');
    assert.equal(invalidHit.result.isError, true, 'non-string context must be rejected');
  } finally {
    try {
      await callTool(ctx, assert, { reset: true }, 'cleanup', unique);
    } catch {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();
  const marker = 'result: ' + unique + ' keep-integration-key';
  const longContext = [
    ('integration background detail line').repeat(120),
    marker,
    ('integration tail line').repeat(40)
  ].join('\n');
  assert.ok(longContext.length > CONTEXT_CHAR_LIMIT, 'integration context must exceed default context threshold');

  const result = await runTask({
    prompt: '请调用上下文记录工具对给定长上下文执行阈值摘要压缩，然后简短确认。',
    responses: [
      { tool: TOOL_NAME, arguments: { reset: true, context: longContext } },
      '已完成上下文记录与压缩。'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask result missing requests');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests');
  assert.ok(Array.isArray(result.events), 'runTask result missing events');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === TOOL_NAME);
  assert.ok(call?.data?.callId, 'missing tool/call event');
  const message = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'missing tool/result event for callId');
  assert.notEqual(message.isError, true, 'tool/result reported error');

  const payload = extractToolPayload(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool payload must decode to object');
  assert.equal(payload.contextCompressed, true, 'context should compress in real turn');
  assert.ok(
    typeof payload.windowLengthBefore === 'number' &&
    typeof payload.windowLengthAfter === 'number' &&
    payload.windowLengthAfter < payload.windowLengthBefore,
    'compressed window must be smaller'
  );
  assert.ok(
    typeof payload.promptFragment === 'string' && payload.promptFragment.includes(marker),
    'compressed summary must retain key result'
  );
}
