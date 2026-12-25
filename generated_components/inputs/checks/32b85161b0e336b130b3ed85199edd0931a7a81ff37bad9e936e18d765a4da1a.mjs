// 独立验收模块 checks.mjs
const CAP_TOOL_NAME = 'runtimeGetItemCapQuery';
const RUNTIME_CAP = 200;
const EVALUATION_FULL_COUNT = 250;

function makeItems(count, prefix) {
  const items = [];
  for (let index = 0; index < count; index += 1) {
    items.push({ id: prefix + '-' + index, resourceType: 'Observation', seq: index });
  }
  return items;
}

function decodeToolContent(raw) {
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
  if (role === 'orchestration') {
    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tools.definitions 应返回数组');
    assert.ok(definitions.some((definition) => definition.name === CAP_TOOL_NAME), 'runtimeGetItemCapQuery 未注册');

    const uid = globalThis.crypto.randomUUID();
    const prefix = 'runtime-cap-' + uid;
    const raw = makeItems(EVALUATION_FULL_COUNT, prefix);

    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: CAP_TOOL_NAME,
        arguments: JSON.stringify({ items: raw })
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), '工具批次缺少 results');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, '未找到本次工具调用结果');
    const item = hit.result;
    assert.ok(item, '工具结果缺少 result 信封');
    assert.equal(item.isError, false, item.error?.message ?? '运行期查询不应报错');
    const value = item.value;
    assert.ok(Array.isArray(value), '执行侧结果应为条目数组');
    // 原文规则：运行期 GET 最多返回 200 条；250 > 200，执行侧仅可见前 200 条。
    assert.equal(value.length, RUNTIME_CAP);
    assert.equal(value[0].id, prefix + '-0');
    assert.equal(value[100].id, prefix + '-100');
    assert.equal(value[199].id, prefix + '-199');
    // 评测侧绕过包装读取同一份完整合成数据：250 条应保持完整且未被改写。
    assert.equal(raw.length, EVALUATION_FULL_COUNT);
    assert.equal(raw[249].id, prefix + '-249');

    const boundaryPrefix = 'runtime-cap-boundary-' + uid;
    const boundaryRaw = makeItems(200, boundaryPrefix);
    const boundaryCallId = globalThis.crypto.randomUUID();
    const boundaryBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: boundaryCallId,
        name: CAP_TOOL_NAME,
        arguments: JSON.stringify({ items: boundaryRaw })
      }],
      signal: new AbortController().signal
    });
    assert.ok(boundaryBatch && Array.isArray(boundaryBatch.results), '边界调用批次缺少 results');
    const boundaryHit = boundaryBatch.results.find((entry) => entry.callId === boundaryCallId);
    assert.ok(boundaryHit, '未找到边界调用结果');
    const boundaryItem = boundaryHit.result;
    assert.equal(boundaryItem.isError, false, boundaryItem.error?.message ?? '恰好 200 条不应报错');
    assert.equal(boundaryItem.value.length, RUNTIME_CAP);
    assert.equal(boundaryItem.value[0].id, boundaryPrefix + '-0');
    assert.equal(boundaryItem.value[199].id, boundaryPrefix + '-199');

    const badCallId = globalThis.crypto.randomUUID();
    const badBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: badCallId,
        name: CAP_TOOL_NAME,
        arguments: JSON.stringify({})
      }],
      signal: new AbortController().signal
    });
    assert.ok(badBatch && Array.isArray(badBatch.results), '拒绝路径批次缺少 results');
    const badHit = badBatch.results.find((entry) => entry.callId === badCallId);
    assert.ok(badHit, '未找到拒绝路径结果');
    const badItem = badHit.result;
    assert.equal(badItem.isError, true, '缺少查询输入应返回参数错误');
    assert.ok(String(badItem.error?.message ?? '').includes('sourceTool'), '错误信息应指出缺少 sourceTool 或 items');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const uid = globalThis.crypto.randomUUID();
    const prefix = 'integration-cap-' + uid;
    const raw = makeItems(EVALUATION_FULL_COUNT, prefix);

    const result = await runTask({
      prompt: '请调用运行期资源查询包装工具读取合成资源条目，然后确认完成。',
      responses: [
        { tool: CAP_TOOL_NAME, arguments: { items: raw } },
        '已完成。'
      ]
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask 未返回 requests 数组');
    assert.ok(Array.isArray(result.events), 'runTask 未返回 events 数组');
    assert.ok(result.requests.length >= 2, '真实回合应包含工具调用与后续回复两个请求');

    const call = result.events.find((event) => event.type === 'tool/call' && event.data?.name === CAP_TOOL_NAME);
    assert.ok(call?.data?.callId, '未找到 runtimeGetItemCapQuery 的 tool/call 事件');
    const message = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, '未找到对应 callId 的 tool/result 消息');
    assert.notEqual(message.isError, true);
    const payload = decodeToolContent(message.content);
    assert.ok(Array.isArray(payload), '运行期工具返回应为条目数组');
    // 原文规则：执行侧将 GET 条目截断到 200；输入 250 条，执行侧仅返回前 200 条。
    assert.equal(payload.length, RUNTIME_CAP);
    assert.equal(payload[0].id, prefix + '-0');
    assert.equal(payload[199].id, prefix + '-199');
    // 评测侧持有同一份完整 250 条数据，绕过执行包装仍应看到全部条目。
    assert.equal(raw.length, EVALUATION_FULL_COUNT);
    assert.equal(raw[249].id, prefix + '-249');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
