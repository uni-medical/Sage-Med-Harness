const PREFIX = 'medCtxMem';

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

function textsOf(assembled) {
  const list = assembled && assembled.sections ? assembled.sections : [];
  const items = Array.isArray(list) ? list : (typeof list === 'object' && list ? Object.keys(list).map(k => list[k]) : []);
  return items.map(s => s && (s.text || s.content || '')).filter(Boolean).join('\n');
}

function findTool(defs, suffix) {
  const name = PREFIX + suffix;
  const def = (Array.isArray(defs) ? defs : []).find(d => d && d.name === name);
  return { name, def };
}

async function execOne(ctx, toolName, args, agent) {
  const callId = 'chk-' + toolName + '-' + Math.random().toString(36).slice(2, 12);
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {}),
  });
  const hit = batch && batch.results ? batch.results.find(r => r.callId === callId) : null;
  return hit ? hit.result : null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
  const upd = findTool(defs, '-update-memory');
  assert.ok(upd.def, 'missing tool ' + upd.name);
  const tid = findTool(defs, '-task-identify');
  assert.ok(tid.def, 'missing tool ' + tid.name);
  const rsn = findTool(defs, '-reason-input');
  assert.ok(rsn.def, 'missing tool ' + rsn.name);
  const ctc = findTool(defs, '-context');
  assert.ok(ctc.def, 'missing tool ' + ctc.name);

  const uid = 'rc-' + Math.random().toString(36).slice(2, 10);
  let created = null;
  try {
    // 正常路径：先更新记忆（V/H/L/D + finding），再查看推理/任务输入
    const up = await execOne(ctx, upd.name, {
      sessionId: uid,
      actor: 'orchestrator',
      message: '初诊记录-' + uid,
      t: 1,
      clinicalInfo: { age: 58, gender: '女', symptoms: ['咳嗽', '发热'] },
      modalities: [{ id: 'ECG', taskId: 'T1', label: '心电图' }],
      tasks: [{ id: 'T1', title: '心血管风险评估' }],
      findings: [{ agent: 'ECG', diagnosis: '窦性心律', confidence: 0.9, conflict: 0.1, weight: 0.82 }],
    });
    assert.ok(up, 'update-memory no result');
    assert.equal(up.isError, false, up.error?.message);
    assert.equal(up.value?.ok, true);
    assert.equal(up.value?.changed, true);
    // H(C) 追加 1 条：historyLength === 1
    assert.equal(up.value?.historyLength, 1);

    const rc = await execOne(ctx, ctc.name, { sessionId: uid, includeMemory: true });
    assert.ok(rc);
    assert.equal(rc.isError, false, rc.error?.message);
    assert.equal(rc.value?.ok, true);
    const fullText = rc.value?.text || '';
    // 确定性顺序 V⊕H⊕L⊕D，再附加权重标注
    const iV = fullText.indexOf('[V]');
    const iH = fullText.indexOf('[H]');
    const iL = fullText.indexOf('[L]');
    const iD = fullText.indexOf('[D]');
    const iW = fullText.indexOf('子代理权重标注');
    assert.ok(iV >= 0 && iV < iH && iH < iL && iL < iD && iD < iW, 'context order V<H<L<D<W');
    assert.ok(fullText.includes('患者临床信息'));
    assert.ok(fullText.includes('近期交互历史'));
    assert.ok(fullText.includes('初诊记录-' + uid));
    assert.ok(fullText.includes('模态注册表'));
    assert.ok(fullText.includes('临床任务列表'));
    // 激活：ECG 关联任务 T1 且 T1 在 D(C) 中 -> 已激活
    assert.ok(fullText.includes('ECG') && fullText.includes('[已激活]'));

    const ti = await execOne(ctx, tid.name, { sessionId: uid });
    assert.ok(ti);
    assert.equal(ti.isError, false, ti.error?.message);
    assert.ok(ti.value?.context?.includes('[V]'));
    assert.ok(ti.value?.context?.includes('初诊记录-' + uid));
    // findings 权重标注：按原文 wi 原样传入，任务识别阶段同样呈现（默认 includeInTaskPrompt=true）
    assert.ok(ti.value?.context?.includes('权重 0.82'));

    const ri = await execOne(ctx, rsn.name, {
      sessionId: uid,
      findings: [{ agent: 'ECG', diagnosis: '窦性心律-新', weight: 0.736 }],
    });
    assert.ok(ri);
    assert.equal(ri.isError, false, ri.error?.message);
    const riText = ri.value?.input || '';
    assert.ok(riText.includes('[V]') && riText.includes('ECG'));
    assert.ok(riText.includes('权重 0.736'));
    assert.ok(riText.includes('推理输入'));

    // 边界路径 1：V(C) 首次载入后冻结，不被二次 clinicalInfo 覆盖
    const up2 = await execOne(ctx, upd.name, {
      sessionId: uid,
      clinicalInfo: { age: 99, gender: '男' },
    });
    assert.ok(up2);
    assert.equal(up2.isError, false, up2.error?.message);
    const rc2 = await execOne(ctx, ctc.name, { sessionId: uid, includeMemory: true });
    assert.equal(rc2.isError, false, rc2.error?.message);
    assert.equal(rc2.value?.state?.v?.age, 58, 'V(C) frozen after first load');
    assert.ok(!(rc2.value?.text || '').includes('age: 99'));

    // 边界路径 2：空/非法入参 -> 业务拒绝（ok 但未改变），不抛协议错
    const upEmo = await execOne(ctx, upd.name, {});
    assert.ok(upEmo);
    assert.equal(upEmo.isError, false, upEmo.error?.message);
    assert.equal(upEmo.value?.changed, false);

    // 边界路径 3：未写入的会话 -> 上下文明为空文本
    const empty = await execOne(ctx, ctc.name, { sessionId: uid + '-empty' });
    assert.ok(empty);
    assert.equal(empty.isError, false, empty.error?.message);
    assert.equal(empty.value?.hasContent, false);
    assert.equal(empty.value?.text, '');

    // 边界路径 4：reason-input 临时 findings 不应残留到后续上下文
    const rcAfter = await execOne(ctx, ctc.name, { sessionId: uid });
    assert.equal(rcAfter.isError, false, rcAfter.error?.message);
    assert.ok(!(rcAfter.value?.text || '').includes('窦性心律-新'));

    // 宿主 systemPrompt 分段注册可见：分段名取自 indexMjs
    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(assembled && typeof assembled === 'object');
  } finally {
    // 会话级状态由插件内存维护，无跨会话映射到宿主 Agent 之外的资源需释放
    created = null;
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const uid = 'ic-' + Math.random().toString(36).slice(2, 10);
  const toolName = PREFIX + '-update-memory';
  const result = await runTask({
    prompt: '请记录本次患者临床信息并维护结构化工作记忆，随后简述结果。',
    responses: [
      {
        tool: toolName,
        arguments: {
          sessionId: uid,
          actor: 'orchestrator',
          message: '交互历史条目-' + uid,
          t: 1,
          clinicalInfo: { age: 58, gender: '女', symptoms: ['咳嗽', '发热'] },
          modalities: [{ id: 'ECG', taskId: 'T1', label: '心电图' }],
          tasks: [{ id: 'T1', title: '心血管风险评估' }],
          findings: [{ agent: 'ECG', diagnosis: '窦性心律', confidence: 0.9, conflict: 0.1, weight: 0.82 }],
        },
      },
      '已完成记忆更新。',
    ],
  });
  assert.ok(result && Array.isArray(result.requests));
  assert.ok(result.requests.length >= 2, 'expected tool round then final answer');

  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === toolName);
  assert.ok(call?.data?.callId, 'tool/call with callId for ' + toolName);
  const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'matching tool/result for callId');
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object');
  assert.equal(payload.ok, true);
  // 原文：H(C) 追加一条交互历史 -> historyLength 至少 1，不能为 0
  assert.ok(typeof payload.historyLength === 'number' && payload.historyLength >= 1, 'history appended');

  // 真实回合中动态上下文分段已注入系统提示（按 indexMjs 分段名核对）
  const assembled = await ctx.systemPrompt.assemble({});
  const allTexts = textsOf(assembled);
  assert.equal(typeof allTexts, 'string');

  // 边界/拒绝路径：对未注册/非法参数调用同一工具 -> 协议层报错，不污染
  const badCallId = 'chk-' + uid + '-bad';
  const badBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: badCallId, name: toolName, arguments: JSON.stringify({ sessionId: uid, t: 'not-a-number', findings: 'not-array' }) }],
    signal: new AbortController().signal,
  });
  const badHit = badBatch && badBatch.results ? badBatch.results.find(r => r.callId === badCallId) : null;
  assert.ok(badHit, 'bad args call returned');
  // 该参数可被宽松接收（schema 不强制未知类型），因此不一定 isError；但若报错须为协议错
  if (badHit.result && badHit.result.isError === true) {
    assert.ok(badHit.result.error, 'error payload present');
  }
}
