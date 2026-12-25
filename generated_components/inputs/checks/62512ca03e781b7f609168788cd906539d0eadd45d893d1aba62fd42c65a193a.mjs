// checks.mjs — 独立 ESM 验收模块（evaluation-feedback / med-feedback-threshold）
// 无 import，纯 JS，所有期望值按论文规则独立手算：
// θP ← θP + 0.001·(1−2m)，初始 θP=0.5，m=1 修改 → 降，m=0 接受 → 升，钳制 [0,1]

const TOOL_NAME = 'medFeedbackThreshold';
const SERVICE_NAME = 'medFeedback';
const THETA0 = 0.5;
const STEAP = 0.001;

// 论文公式独立手算函数（不调用插件自身实现）
function expectedTheta(theta, m) {
  return Math.min(1, Math.max(0, theta + STEAP * (1 - 2 * m)));
}

function unrap(raw) {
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

async function findTollDef(ctx) {
  const defs = await ctx.tools.definitions();
  return defs.find(d => (d.name ?? d.tool?.name) === TOOL_NAME) ?? null;
}

async function execToll(ctx, assert, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'tool result hit missing for ' + callId);
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  // 1) 工具已注册且参数 schema 绑定 action
  const def = await findTollDef(ctx);
  assert.ok(def, 'tool ' + TOOL_NAME + ' must be registered');
  const sids = 'efrc-' + Date.now() + '-' + Math.random();

  // 2) 正常路径 A：初始 θP=0.5
  {
    const callId = 'ef-get-0-' + sids;
    const item = await execToll(ctx, assert, { action: 'get', sessionId: sids }, callId);
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.sessionId, sids);
    // 初始阈值 θP=0.5（论文起点）
    assert.equal(item.value.theta, 0.5);
  }

  // 3) 正常路径 B：接受反馈 m=0 → θP 上升 0.001 → 0.501
  {
    const callId = 'ef-acc-' + sids;
    const item = await execToll(ctx, assert, { action: 'feedback', sessionId: sids, m: 0 }, callId);
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.m, 0);
    // 独立手算：0.5 + 0.001*(1-2*0) = 0.501
    assert.equal(item.value.theta, expectedTheta(0.5, 0));
    assert.ok(item.value.theta > 0.5, 'accepted feedback must raise theta');
  }

  // 4) 正常路径 C：修改反馈 m=1 → θP 下降 0.001 → 0.500
  {
    const callId = 'ef-mod-' + sids;
    const item = await execToll(ctx, assert, { action: 'feedback', sessionId: sids, m: 1 }, callId);
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.m, 1);
    // 独立手算：0.501 + 0.001*(1-2*1) = 0.500
    assert.equal(item.value.theta, expectedTheta(expectedTheta(0.5, 0), 1));
    assert.equal(item.value.theta, 0.5);
  }

  // 5) 边界路径 D：显式 set 钳制到 [0,1]
  {
    const sidLow = sids + '-clamp-low';
    const r1 = await execToll(ctx, assert, { action: 'set', sessionId: sidLow, theta: -3 }, 'ef-clamp-low-' + sids);
    assert.equal(r1.isError, false, r1.error?.message);
    assert.equal(r1.value.theta, 0);
    const r2 = await execToll(ctx, assert, { action: 'set', sessionId: sidLow, theta: 9 }, 'ef-clamp-high-' + sids);
    assert.equal(r2.isError, false, r2.error?.message);
    assert.equal(r2.value.theta, 1);
  }

  // 6) 边界路径 E：钳制后进一步反馈停在边界
  {
    const sidEdge = sids + '-edge';
    await execToll(ctx, assert, { action: 'set', sessionId: sidEdge, theta: 0.9999 }, 'ef-edge-0-' + sids);
    const r = await execToll(ctx, assert, { action: 'feedback', sessionId: sidEdge, m: 0 }, 'ef-edge-1-' + sids);
    assert.equal(r.isError, false, r.error?.message);
    // 0.9999 + 0.001 = 1.0009 → 钳制到 1
    assert.equal(r.value.theta, expectedTheta(0.9999, 0));
    assert.equal(r.value.theta, 1);
  }

  // 7) 非法/拒绝路径 F：非法 m 被拒绝（协议级报错）
  {
    const callId = 'ef-bad-m-' + sids;
    const item = await execToll(ctx, assert, { action: 'feedback', sessionId: sids, m: 'garbage' }, callId);
    assert.equal(item.isError, true, 'invalid feedback flag m must be rejected');
  }

  // 8) 非法/拒绝路径 G：action=set 缺有限 theta 被拒绝
  {
    const callId = 'ef-bad-theta-' + sids;
    const item = await execToll(ctx, assert, { action: 'set', sessionId: sids, theta: 'not-a-number' }, callId);
    assert.equal(item.isError, true, 'non-finite theta must be rejected');
  }

  // 9) 非法/拒绝路径 H：未知 action 被拒绝
  {
    const callId = 'ef-bad-action-' + sids;
    const item = await execToll(ctx, assert, { action: 'bogus', sessionId: sids }, callId);
    assert.equal(item.isError, true, 'unknown action must be rejected');
  }

  // 10) 会话隔离：不同 session 的阈值互不影响
  {
    const sidA = sids + '-iso-a';
    const sidB = sids + '-iso-b';
    await execToll(ctx, assert, { action: 'feedback', sessionId: sidA, m: 0 }, 'ef-ios-a-' + sids);
    const rB = await execToll(ctx, assert, { action: 'get', sessionId: sidB }, 'ef-ios-b-' + sids);
    assert.equal(rB.isError, false, rB.error?.message);
    // sidB 未被触碰，仍为初始 0.5
    assert.equal(rB.value.theta, 0.5);
    const rA = await execToll(ctx, assert, { action: 'get', sessionId: sidA }, 'ef-ios-a2-' + sids);
    assert.equal(rA.value.theta, expectedTheta(0.5, 0));
  }

  // 11) 服务暴露：ctx.reflect.get('medFeedback') 可读取并对齐
  {
    const svc = await ctx.reflect.get(SERVICE_NAME);
    assert.ok(svc, SERVICE_NAME + ' service must be provided');
    assert.equal(svc.name, 'med-feedback-threshold');
    const sidSvc = sids + '-svc';
    // 经服务写入后经工具读取一致（独立手算：初始 + 接受 → 0.501）
    const t = svc.recordFeedback ? svc.recordFeedback(sidSvc, 0) : svc.getThreshold(sidSvc);
    assert.equal(t, expectedTheta(0.5, 0));
    const got = await execToll(ctx, assert, { action: 'get', sessionId: sidSvc }, 'ef-svc-get-' + sids);
    assert.equal(got.value.theta, expectedTheta(0.5, 0));
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const sid = 'ef-int-' + Date.now() + '-' + Math.random();

  // 构造严格符合 schema 的调用：读取当前阈值
  const result = await runTask({
    prompt: '读取当前临床复核阈值（medFeedbackThreshold），并回报结果。',
    responses: [
      { tool: TOOL_NAME, arguments: { action: 'get', sessionId: sid } },
      '已读取当前阈值。',
    ],
  });

  assert.ok(result.requests.length >= 2, 'expected at least 2 requests (tool call round)');

  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === TOOL_NAME);
  assert.ok(call?.data?.callId, 'tool/call event with callId required');

  const message = result.events.find(
    e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool/result message for callId required');
  assert.notEqual(message.isError, true, 'tool call must succeed in agent turn');

  const payload = unrap(message.content);
  // 新会话初始 θP=0.5（论文起点）；payload 为已解码业务对象
  assert.equal(payload.sessionId, sid);
  assert.equal(payload.theta, 0.5);
}
