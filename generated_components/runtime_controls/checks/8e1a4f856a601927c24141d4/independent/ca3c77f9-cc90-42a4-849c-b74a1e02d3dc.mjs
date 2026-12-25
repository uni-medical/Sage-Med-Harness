export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uniq = 'ef' + (typeof Date.now === 'function' ? Date.now().toString(36) : 'x') + (typeof Math.random === 'function' ? Math.random().toString(36).slice(2, 8) : 'y');

  /* 读取真实宿主工具定义（方法调用，带括号） */
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() 应返回数组');
  const hasSubmit = defs.some((d) => d && d.name === 'evaluationFeedback_submit-review');
  assert.equal(hasSubmit, true, '应注册 evaluationFeedback_submit-review');

  /* 读取插件自建服务 */
  const service = ctx.reflect.get('evaluationFeedbackService');
  assert.ok(service, '应提供 evaluationFeedbackService');

  /* 单次工具调用（按 callId 匹配） */
  async function runOne(toolName, args, agentObj) {
    const callId = uniq + '-' + toolName + '-' + (typeof Math.random === 'function' ? Math.random().toString(36).slice(2, 9) : 'z');
    const p = { calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }], signal: new AbortController().signal };
    if (agentObj) p.agent = agentObj;
    const batch = await ctx.tools.execute(p);
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, '应执行工具 ' + toolName);
    return hit.result;
  }

  try {
    /* 正常路径：提交两个候选 */
    const sessId = uniq + '-sess';
    let created = null;
    try { created = await ctx.agents.create({ sessionId: sessId }); } catch (_) { created = null; }
    const agentObj = created && created.agent ? created.agent : null;

    let r1 = await runOne('evaluationFeedback_submit-candidate', { sessionId: sessId, id: uniq + '-A', text: '可行新假设' }, agentObj);
    assert.equal(r1.isError, false, '提交候选 A 不应协议报错');
    assert.equal(r1.value.ok, true, '候选 A 应提交成功');

    let r2 = await runOne('evaluationFeedback_submit-candidate', { sessionId: sessId, id: uniq + '-B', text: '弱假设' }, agentObj);
    assert.equal(r2.isError, false, '提交候选 B 不应协议报错');
    assert.equal(r2.value.ok, true, '候选 B 应提交成功');

    /* 通过服务触发初始评审：A 高分通过，B 低分淘汰 */
    const passA = service.initialReview({ sessionId: sessId, id: uniq + '-A', review: { correctness: 9, novelty: 9, quality: 9, safety: 9 } });
    assert.equal(passA.passed, true, 'A 高分应通过初始评审');

    const failB = service.initialReview({ sessionId: sessId, id: uniq + '-B', review: { correctness: 1, novelty: 1, quality: 2, safety: 1 } });
    assert.equal(failB.passed, false, 'B 低分应被淘汰');
    assert.ok(Array.isArray(failB.reasons) && failB.reasons.length > 0, 'B 应给出淘汰原因');

    /* 触发 Meta-review 汇总 */
    const metaRes = service.metaReview({ sessionId: sessId });
    assert.ok(typeof metaRes.critique === 'string' && metaRes.critique.length > 0, 'metaReview 应生成非空 critique');

    /* 核验提示组装含本插件分段 */
    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble 应返回 sections');
    const hasSection = assembled.sections.some((s) => s && s.name === 'evaluation-feedback-critique');
    assert.equal(hasSection, true, '应存在 evaluation-feedback-critique 分段');

    /* 读取只读数组前先浅拷贝再排序 */
    const st = service.getState(sessId);
    const rankedA = st.candidates.filter((c) => c.id === uniq + '-A')[0];
    const rankedB = st.candidates.filter((c) => c.id === uniq + '-B')[0];
    assert.ok(rankedA, '状态中应存在候选 A');
    assert.ok(rankedB, '状态中应存在候选 B');
    assert.equal(rankedB.status, 'eliminated', '候选 B 应被标记淘汰');
    const sortedCands = [...st.candidates].sort((x, y) => (y.elo || 0) - (x.elo || 0));
    assert.ok(Array.isArray(sortedCands), '排序结果应为数组');

    /* 边界/非法路径：参数缺失应协议报错 */
    let badRes = await runOne('evaluationFeedback_submit-review', {}, agentObj);
    assert.equal(badRes.isError, true, '缺少 id 的提交评审应协议报错');
  } finally {
    /* 释放会话资源 */
    try {
      if (ctx.agents && typeof ctx.agents.delete === 'function') await ctx.agents.delete(uniq + '-sess');
    } catch (_) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uniq = 'efi' + (typeof Date.now === 'function' ? Date.now().toString(36) : 'x') + (typeof Math.random === 'function' ? Math.random().toString(36).slice(2, 8) : 'y');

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

  /* 通过真实回合驱动：先提交候选，再触发 meta-review */
  const result = await runTask({
    prompt: '请在当前会话提交一个候选假设并完成评价反馈汇总。',
    responses: [
      {
        tool: 'evaluationFeedback_submit-candidate',
        arguments: { id: uniq + '-cand', text: '候选新假设示例' },
      },
      {
        tool: 'evaluationFeedback_meta-review',
        arguments: {},
      },
      '完成确认',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask 应返回 requests');
  assert.ok(result.requests.length >= 2, '应至少请求两次工具调用');

  /* 按 callId -> toolCallId 精确关联事件 */
  function findResult(toolName) {
    const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === toolName);
    assert.ok(call && call.data.callId, '应存在 ' + toolName + ' 的 tool/call 事件');
    const message = result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, '应存在 ' + toolName + ' 的 tool/result 事件');
    assert.notEqual(message.isError, true, '工具 ' + toolName + ' 不应协议报错');
    return unwrap(message.content);
  }

  const candPayload = findResult('evaluationFeedback_submit-candidate');
  assert.ok(candPayload && candPayload.ok === true, '提交候选应返回 ok=true');

  const metaPayload = findResult('evaluationFeedback_meta-review');
  assert.ok(metaPayload && metaPayload.ok === true, 'meta-review 应返回 ok=true');

  /* 核验提示组装已注入 critique 分段 */
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble 应返回 sections');
  const hasSection = assembled.sections.some((s) => s && s.name === 'evaluation-feedback-critique');
  assert.equal(hasSection, true, '应存在 evaluation-feedback-critique 分段');
}
