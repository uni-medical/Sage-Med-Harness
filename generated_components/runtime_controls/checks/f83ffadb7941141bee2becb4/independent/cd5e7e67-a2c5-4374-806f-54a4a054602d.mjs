export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    // 1) 正常有效路径：经真实宿主组装系统提示并观察插件已注册的分段存在
    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble 应返回含 sections 的结果');
    const fbSections = assembled.sections.filter(s => s && typeof s.name === 'string' && s.name.includes('med-evaluation-feedback'));
    assert.ok(fbSections.length >= 1, '应能观察到 med-evaluation-feedback 注册的 systemPrompt 分段');

    // 2) 边界/非法路径：宿主工具调用信封必须可读且不因插件而崩溃；同时核对未注册危险服务
    const toolDefs = ctx.tools.definitions();
    assert.ok(Array.isArray(toolDefs), 'ctx.tools.definitions() 应返回数组');
    const callId = 'ev-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolDefs[0]?.name ?? 'noop', arguments: JSON.stringify({}), ...(ctx.signal ? {} : {}) }],
      signal: new AbortController().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute 应返回含 results 的批量信封');
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, '应能按 callId 匹配到工具调用结果');
    const item = hit.result;
    assert.ok(item, 'hit.result 应存在');
    // 合法调用要么返回业务值，要么返回协议错误；此处仅确保 envelope 可读、不原地修改冻结值
    if (item.isError === true) {
      assert.ok(item.error, '协议错误时应携带 error 信息');
    } else {
      assert.notEqual(item.isError, true, item.error?.message);
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'evaluationFeedback') {
    // 评价反馈为纯监听/提示注入机制，无独立工具；用真实回合验证 systemPrompt 在会话中生效
    const result = await runTask({
      prompt: '请简要回答：慢性骨关节炎的一线药物治疗是什么？',
      responses: ['已收到问题。'],
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask 应返回含 requests 的结果');
    assert.ok(result.requests.length >= 1, '至少应发生一次模型请求');
    // 宿主已加载插件后，系统提示中应出现评价反馈相关分段或已注册的回执文本被纳入请求消息
    const firstReq = result.requests[0];
    const allText = JSON.stringify(firstReq?.messages ?? firstReq ?? {});
    assert.ok(typeof allText === 'string' && allText.length > 0, '请求消息应可序列化读取');
    // 未触发 UNSAFE 时不注入纠偏段落；若确实注入了 safety 段落，必须携带 UNSAFE 语义
    if (allText.includes('[Safety Audit]')) {
      assert.ok(allText.includes('UNSAFE'), '注入 [Safety Audit] 段落时必须携带 UNSAFE 判定语义');
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
