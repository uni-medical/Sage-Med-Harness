// LOCKED: false

/* =====================================================================
 * EGIP 运行时动作守卫与历史编排插件 — 独立 ESM 验收模块
 *
 * 原则：
 *  - 纯 JS，零 import，直接使用注入的 assert。
 *  - 不调用插件 apply(...)，不自建 mock ctx，只操作真实宿主 ctx。
 *  - 所有公开接口名严格取自 indexMjs：
 *      服务: egipRuntime
 *      工具: egip_handle_action
 *      监听: session/event（动作事件数据字段: proposedAction / action / doctorAction / doctor_action）
 *  - 业务预期独立按 EGIP 第3.2节规则手算：重复有效检查/显式提前诊断 -> 固定澄清；
 *      患者提问 -> 模拟器；有效检查 -> 以完整目录校验后查表；非法 -> 仅接口反馈；
 *      每轮 (a_t, r_t) 按序追加 h_{t+1}=h_t ∥ [(a_t,r_t)]，不删除。
 *  - 使用带唯一后缀的 ID/输入，finally 中释放创建的 agent 与重置会话状态。
 * ===================================================================== */

const TOOL_NAME = 'egip_handle_action';
const SERVICE_NAME = 'egipRuntime';
const FIX_CATALOG = [
  { id: 'CBC', name: 'CBC' },
  { id: 'BMP', name: 'BMP' },
  { id: 'CT', name: 'CT' },
  { id: 'CRP', name: 'CRP' }
];
const FIX_RECORDS = [
  { id: 'CBC', result: 'hemoglobin 13.2 g/dL', available: true, source: 'lab-la' },
  { id: 'BMP', value: null, available: false, source: 'lab-b' }
];

function uniqueId(tag) {
  return 'egip-chk-' + String(tag) + '-' + Date.now().toString(36) + '-' + globalThis.crypto.randomUUID().slice(0, 9);
}

function jsonSafe(v) {
  try { return JSON.stringify(v); } catch { return '{}'; }
}

/* 解码工具返回信封（只用于读回，任何情况都不改写只读对象） */
function decodeEnvelope(raw) {
  if (raw === null || raw === undefined) return null;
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

function extractText(res) {
  // 四种形态
  try {
    if (res === null || res === undefined) return null;
    if (Array.isArray(res)) return JSON.parse(res[0]?.text ?? '{}');
    if (res && Array.isArray(res.content)) return JSON.parse(res.content[0]?.text ?? '{}');
    if (res && typeof res.content === 'string') return JSON.parse(res.content);
    return res;
  } catch {
    return res;
  }
}

// 按 callId 精确匹配 batch 结果（不使用 unwrap(...) 解包 batch）
function pickHit(batch, callId, assert) {
  assert.ok(batch && Array.isArray(batch.results), 'tools.execute must return results array');
  const hit = batch.results.find((r) => r.callId === callId);
  return hit || null;
}

// 4.2 标准事件关联解码（严禁读 data.message.name / toolName）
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

async function runGuardTool(ctx, args, sessionAgent, assert) {
  const callId = uniqueId('call');
  const req = {
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: jsonSafe(args)
    }],
    signal: new AbortController().signal
  };
  // 仅在已创建会话且要读取该会话状态时必须传 agent
  if (sessionAgent) req.agent = sessionAgent;
  const batch = await ctx.tools.execute(req);
  const hit = pickHit(batch, callId, assert);
  assert.ok(hit, 'tool-call hit must exist for ' + TOOL_NAME);
  return hit.result;
}

/* =====================================================================
 * 第一阶段：runtimeCheck —— 真实宿主 ctx 行为契约
 * ===================================================================== */

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  // ---- 0. 工具已注册（真实 definitions() 方法带括号调用） ----
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return array');
  const def = defs.find((d) => d && d.name === TOOL_NAME);
  assert.ok(def, 'tool ' + TOOL_NAME + ' must be registered');
  assert.equal(def.isError, undefined, 'tool definition must be valid');
  assert.ok(def.parameters && typeof def.parameters === 'object', 'tool must expose parameters schema');
  assert.ok(Array.isArray(def.parameters.required) && def.parameters.required.indexOf('action') >= 0,
    'parameters.required must contain action');
  const props = def.parameters.properties || {};
  assert.ok(props.action && props.action.type === 'object', 'action property must be object type');

  // ---- 1. 服务前缀核查（仅核查显式 provide 的 egipRuntime） ----
  const svc = await ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, 'service ' + SERVICE_NAME + ' must be provided via ctx.provide');
  assert.equal(typeof svc.resolve, 'function', 'egipRuntime.resolve must be function');
  assert.equal(typeof svc.append, 'function', 'egipRuntime.append must be function');
  assert.equal(typeof svc.history, 'function', 'egipRuntime.history must be function');
  assert.equal(typeof svc.observations, 'function', 'egipRuntime.observations must be function');
  const svcCat = svc.setCatalog(FIX_CATALOG, uniqueId('svc-init'));
  assert.equal(svcCat, FIX_CATALOG.length, 'setCatalog returns catalog length');

  // ---- 2. 真实宿主 ctx 交互：用真实工具调用验证正常 + 边界路径 ----
  const sid = uniqueId('rt-session');
  let created = null;
  try {
    // 2.1 先通过真实宿主 agents.create 创建会话
    created = await ctx.agents.create({ sessionId: sid, meta: { owner: 'egip-runtime-guard' } });
    assert.ok(created && created.agent, 'agents.create must return agent');
    assert.ok(created.agent.session && created.agent.session.id, 'agent must expose session id');

    // 在会话级状态写入完整目录与记录（通过服务，真实工具调用会读该会话状态）
    assert.equal(typeof ctx.egipRuntime.setCatalog, 'function', 'runtime service setCatalog must exist');
    assert.equal(typeof ctx.egipRuntime.setRecords, 'function', 'runtime service setRecords must exist');
    ctx.egipRuntime.setCatalog(FIX_CATALOG, sid);
    ctx.egipRuntime.setRecords(FIX_RECORDS, sid);

    // 2.2 正常路径：有效检查请求 CBB（在完整目录中、未请求过、记录可用）
    //     期望（手算）：outcome='route'，kand='measurement'，availble=true，结果='hemoglobin 13.2 g/dL'
    const hit1 = await runGuardTool(ctx, {
      action: { type: 'test-request', testId: 'CBC' },
      catalog: FIX_CATALOG,
      records: FIX_RECORDS,
      sessionId: sid
    }, created.agent, assert);
    assert.equal(hit1.isError, false, hit1.error?.message);
    const v1 = hit1.value;
    assert.equal(v1.decision.outcome, 'route');
    assert.equal(v1.decision.action.type, 'test-request');
    assert.equal(v1.decision.response.kind, 'measurement');
    assert.equal(v1.decision.response.available, true);
    assert.equal(v1.decision.response.result, 'hemoglobin 13.2 g/dL');
    assert.equal(v1.historyLength, 1);
    assert.ok(Array.isArray(v1.observations) && v1.observations.length === 1, 'one observation after valid test');

    // 2.3 重复有效检查请求（同一会话历史已经含 CBB）
    //     期望（手算）：outcome='rewrite'，reason='duplicate-test'，response.rewrited=true
    const hit2 = await runGuardTool(ctx, {
      action: { type: 'test-request', testId: 'cbc' },
      catalog: FIX_CATALOG,
      records: FIX_RECORDS,
      sessionId: sid
    }, created.agent, assert);
    assert.equal(hit2.isError, false, hit2.error?.message);
    const v2 = hit2.value;
    assert.equal(v2.decision.outcome, 'rewrite');
    assert.equal(v2.decision.action.reason, 'duplicate-test');
    assert.equal(v2.decision.response.kind, 'clarification');
    assert.equal(v2.decision.response.rewrited, true);
    assert.equal(v2.historyLength, 2);

    // 2.4 显式提前诊断标记
    //     期望（手算）：outcome='rewrite'，reason='premature-diagnosis'
    const hit3 = await runGuardTool(ctx, {
      action: { type: 'premature-diagnosis', text: 'tupor respiratory infection' },
      catalog: FIX_CATALOG,
      records: FIX_RECORDS,
      sessionId: sid
    }, created.agent, assert);
    assert.equal(hit3.isError, false, hit3.error?.message);
    const v3 = hit3.value;
    assert.equal(v3.decision.outcome, 'rewrite');
    assert.equal(v3.decision.action.reason, 'premature-diagnosis');
    assert.equal(v3.decision.response.kind, 'clarification');
    assert.equal(v3.decision.response.rewrited, true);
    assert.equal(v3.historyLength, 3);

    // 2.5 边界/拒绝路径：非法检查请求（不在完整目录 A 中）
    //     期望（手算）：outcome='reject'，response.kind='interface'，不新增“不可用检查”观察
    const hit4 = await runGuardTool(ctx, {
      action: { type: 'test-request', testId: 'TT_UNKNOWN' },
      catalog: FIX_CATALOG,
      records: FIX_RECORDS,
      sessionId: sid
    }, created.agent, assert);
    assert.equal(hit4.isError, false, hit4.error?.message);
    const v4 = hit4.value;
    assert.equal(v4.decision.outcome, 'reject');
    assert.equal(v4.decision.response.kind, 'interface');
    assert.equal(v4.decision.response.rewrited, false);
    assert.equal(v4.historyLength, 4);
    const hasFakeMeasure = v4.observations.some((o) =>
      o && o.response && o.response.kind === 'measurement' && o.response.testId === 'TT_UNKNOWN');
    assert.equal(hasFakeMeasure, false, 'invalid request must not produce a measurement observation');

    // 2.6 边界：合法目录内但记录不可用（BMP, available=false）
    //     期望（手算）：outcome='route'，availble=false，resalt=null，notica='unavailble'，不生成结果
    const hit5 = await runGuardTool(ctx, {
      action: { type: 'test-request', testId: 'BMP' },
      catalog: FIX_CATALOG,
      records: FIX_RECORDS,
      sessionId: sid
    }, created.agent, assert);
    assert.equal(hit5.isError, false, hit5.error?.message);
    const v5 = hit5.value;
    assert.equal(v5.decision.outcome, 'route');
    assert.equal(v5.decision.response.kind, 'measurement');
    assert.equal(v5.decision.response.available, false);
    assert.equal(v5.decision.response.result, null);
    assert.equal(v5.decision.response.notice, 'unavailble');

    // 2.7 患者提问通过模拟器（不设 simulator 时 shaform 响应返回空字符串，仍不作为独立检查观测）
    //     设置模拟器后问题 -> patient 响应
    ctx.egipRuntime.setSimulator(() => 'yes', sid);
    const hit6 = await runGuardTool(ctx, {
      action: { type: 'patient-question', text: 'fever?' },
      catalog: FIX_CATALOG,
      records: FIX_RECORDS,
      sessionId: sid
    }, created.agent, assert);
    assert.equal(hit6.isError, false, hit6.error?.message);
    const v6 = hit6.value;
    assert.equal(v6.decision.outcome, 'route');
    assert.equal(v6.decision.response.kind, 'patient');
    assert.equal(v6.decision.response.answer, 'yes');

    // 2.8 协议级校验：参数缺 required 的 action -> isError=true（不是业务拒绝）
    const badCallId = uniqueId('bad-call');
    const badBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: badCallId,
        name: TOOL_NAME,
        arguments: jsonSafe({ sessionId: sid })
      }],
      signal: new AbortController().signal,
      agent: created.agent
    });
    const badHit = (badBatch.results || []).find((r) => r.callId === badCallId);
    assert.ok(badHit, 'invalid-schema call must still hit');
    assert.equal(badHit.result.isError, true, 'missing required action must be protocol error');
    assert.ok(badHit.result.error, 'protocol error must carry error payload');

    // 2.9 读取插件状态服务：历史仅追加、不删除、顺序正确
    const hist = ctx.egipRuntime.history(sid);
    assert.ok(Array.isArray(hist), 'history must be array');
    assert.ok(hist.length >= 6, 'history must grow monotonically');
    assert.equal(hist[0].action.testId, 'CBC');
    assert.equal(hist[0].response.kind, 'measurement');
    const obs = ctx.egipRuntime.observations(sid);
    assert.ok(Array.isArray(obs), 'observations must be array');
    // 证据接口只提取 Patient / Measurement
    for (const o of obs) {
      assert.ok(o && o.response && (o.response.kind === 'patient' || o.response.kind === 'measurement'),
        'observation entry must be patient or measure only');
    }
  } finally {
    if (created && typeof created.dispose === 'function') {
      try { created.dispose(); } catch { /* ignore */ }
    }
    if (ctx.egipRuntime && typeof ctx.egipRuntime.reset === 'function') {
      try { ctx.egipRuntime.reset(sid); } catch { /* ignore */ }
    }
  }

  // ---- 3. 系统提示组装可运行（不强制断言某段文本，只断言结构） ----
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && typeof assembled === 'object', 'systemPrompt.assemble must return object');
  assert.ok(Array.isArray(assembled.sections), 'assembled.sections must be array');
  assert.ok(Array.isArray(assembled.tools), 'assembled.tools must be array');
  assert.ok(typeof assembled.contexts !== 'undefined', 'assembled.contexts must exist');
}

/* =====================================================================
 * 第二阶段：integrationCheck —— 真实回合契约
 * ===================================================================== */

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const sid = uniqueId('int');

  // 真实回合驱动：正常路径调用 egip_handle_action，再简短确认
  const result = await runTask({
    prompt: '按当前病例请求检查 CBC 并根据返回结果简短确认。',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          action: { type: 'test-request', testId: 'CBC' },
          catalog: FIX_CATALOG,
          records: FIX_RECORDS,
          sessionId: sid
        }
      },
      'done'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(Array.isArray(result.events), 'runTask must return events array');
  assert.ok(result.requests.length >= 2, 'must have at least 2 model requests (tool call + finish)');

  // 按 callId -> toolCallId 精确关联
  const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === TOOL_NAME);
  assert.ok(call, 'tool/call event for ' + TOOL_NAME + ' must exist');
  assert.ok(call.data.callId, 'tool/call event must expose callId');

  const msgEvent = result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message &&
    e.data.message.toolCallId === call.data.callId);
  assert.ok(msgEvent, 'tool/result must match callId via toolCallId');
  const message = msgEvent.data.message;
  assert.ok(message, 'tool/result message must exist');
  assert.notEqual(message.isError, true, 'tool call must not be protocol error');

  const payload = unwrap(message.content); // payload 已是解码后的业务对象，不再读 .isError/.value
  assert.ok(payload && typeof payload === 'object', 'decoded payload must be object');
  assert.ok(payload.decision && typeof payload.decision === 'object', 'payload must contain decision');
  // 业务预期（手算）：记录 CBB 结果可用 -> 路由到测度响应
  assert.equal(payload.decision.outcome, 'route');
  assert.equal(payload.decision.response.kind, 'measurement');
  assert.equal(payload.decision.response.available, true);
  assert.equal(payload.decision.response.result, 'hemoglobin 13.2 g/dL');
  assert.ok(payload.historyLength >= 1, 'history must be appended after tool call');

  // 边界路径：同一回合再来一次重复检查请求，应改写为澄清而非再次返回结果
  const dupResult = await runTask({
    prompt: '再次请求 CBC 检查。',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          action: { type: 'test-request', testId: 'CBC' },
          catalog: FIX_CATALOG,
          records: FIX_RECORDS,
          sessionId: sid
        }
      },
      'done'
    ]
  });
  assert.ok(dupResult.requests.length >= 2, 'duplicate probe needs >= 2 requests');
  const dupCall = dupResult.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === TOOL_NAME);
  assert.ok(dupCall && dupCall.data.callId, 'duplicate probe must expose callId');
  const dupMsgEvent = dupResult.events.find((e) => e.type === 'tool/result' && e.data && e.data.message &&
    e.data.message.toolCallId === dupCall.data.callId);
  assert.ok(dupMsgEvent, 'duplicate probe tool/result must match callId');
  assert.notEqual(dupMsgEvent.data.message.isError, true, 'duplicate probe must not be protocol error');
  const dupPayload = unwrap(dupMsgEvent.data.message.content);
  assert.ok(dupPayload && typeof dupPayload === 'object', 'duplicate payload must be object');
  // 期望（手算）：重复有效请求 -> rewrite 为固定澄清
  assert.ok(dupPayload.decision, 'duplicate payload must contain decision');
  assert.equal(dupPayload.decision.outcome, 'rewrite');
  assert.equal(dupPayload.decision.action.reason, 'duplicate-test');
  assert.equal(dupPayload.decision.response.kind, 'clarification');

  // 检查插件自有状态服务在真实会话里仍可读
  const svc = await ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, 'egipRuntime service must remain available');
  const hist = svc.history(sid);
  assert.ok(Array.isArray(hist) && hist.length >= 1, 'history must be populated in session state');
}
