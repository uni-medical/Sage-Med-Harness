export async function runtimeCheck(ctx, assert, { role }) {
  // 单角色：orchestration
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // 1. 工具挂载验证：medOrchRun / medOrchStatus / medOrchSetMetric / medOrchCancel 应注册
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  const names = defs.map((d) => d && d.name);
  for (const n of ['medOrchRun', 'medOrchStatus', 'medOrchSetMetric', 'medOrchCancel']) {
    assert.ok(names.includes(n), 'tool not registered: ' + n);
  }

  const rid = 'rc-' + crypto.randomUUID();

  // 2. 正常路径：以合法参数启动编排运行
  const callId = 'call-' + rid;
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: 'medOrchRun',
        arguments: JSON.stringify({ steps: ['Data Exploration', 'Training'], maxIterations: 1 }),
      },
    ],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'medOrchRun result missing');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  const value = item.value;
  assert.ok(value && typeof value === 'object', 'medOrchRun must return an object');
  assert.ok(typeof value.runId === 'string' && value.runId.length > 0, 'runId must be non-empty');
  assert.equal(value.maxIterations, 1, 'maxIterations echoed from input');
  // 推导：输入 2 个步骤，返回 steps 长度应为 2
  assert.ok(Array.isArray(value.steps), 'steps must be an array');
  assert.equal(value.steps.length, 2, 'steps length matches input');
  assert.equal(value.steps[0], 'Data Exploration');
  assert.equal(value.steps[1], 'Training');

  // 3. 边界/非法路径：缺少必填且非空的 steps 结构不合法 —— 传非法类型（非对象）
  // 依据 indexMjs parameters: steps 为 array<string>
  const badCallId = 'bad-' + rid;
  const badBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: badCallId,
        name: 'medOrchRun',
        arguments: JSON.stringify({ steps: [123, null], maxIterations: 'not-a-number' }),
      },
    ],
    signal: new AbortController().signal,
  });
  const badHit = badBatch.results.find((r) => r.callId === badCallId);
  assert.ok(badHit, 'bad medOrchRun result missing');
  const badItem = badHit.result;
  // Schema 违规应报协议级错误（或业务级拒绝），至少不能返回成功运行
  if (badItem.isError === true) {
    assert.ok(badItem.error, 'schema violation must carry error');
  } else {
    // 若宿主宽松放行，则验证其返回值不产生可信运行
    const bv = badItem.value;
    assert.ok(!bv || bv.maxIterations !== 1 || typeof bv.maxIterations !== 'number',
      'invalid input must not produce a valid run with input maxIterations');
  }

  // 4. 状态查询路径（如已产生 runId）
  const stCall = 'st-' + rid;
  const stBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: stCall,
        name: 'medOrchStatus',
        arguments: JSON.stringify({ runId: value.runId }),
      },
    ],
    signal: new AbortController().signal,
  });
  const stHit = stBatch.results.find((r) => r.callId === stCall);
  assert.ok(stHit, 'medOrchStatus result missing');
  assert.equal(stHit.result.isError, false, stHit.result.error?.message);
}

// 用于舞台内部的标准解包函数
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const rid = 'ic-' + crypto.randomUUID();
  const result = await runTask({
    prompt: '请调用 medOrchRun 启动一个两步（Data Exploration、Training）的编排运行，最多 1 轮迭代。',
    responses: [
      { tool: 'medOrchRun', arguments: { steps: ['Data Exploration', 'Training'], maxIterations: 1 } },
      '已启动编排运行。',
    ],
  });

  assert.ok(result.requests.length >= 2, 'expected at least 2 requests');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'medOrchRun');
  assert.ok(call?.data?.callId, 'medOrchRun tool/call event missing');

  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
  )?.data?.message;
  assert.ok(message, 'medOrchRun tool/result missing');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'payload must be object');
  assert.ok(typeof payload.runId === 'string' && payload.runId.length > 0, 'runId present in payload');
  assert.equal(payload.maxIterations, 1, 'maxIterations from call arguments');
  assert.equal(payload.steps?.length, 2, 'steps length in payload');
}
