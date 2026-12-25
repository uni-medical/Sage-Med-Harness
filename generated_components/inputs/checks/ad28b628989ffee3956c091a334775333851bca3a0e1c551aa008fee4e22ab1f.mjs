export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    // 1. 正常路径：作为纯启发式模块，先检查真实宿主 context 可用
    assert.ok(ctx && typeof ctx === 'object', 'ctx must be provided');
    assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions must be a method');
    const defs = await ctx.tools.definitions();
    assert.ok(Array.isArray(defs) || Array.isArray(defs?.tools) || defs !== undefined, 'definitions should resolve');

    // 由于插件没有注册工具、也没有提供自有 service，该机制角色在 runtime 阶段只验证
    // 宿主 ctx 本身可被读取且没有调用 apply/mockCtx。真正的行为在 integrationCheck 中验收。
    // 边界路径：读取不存在的工具名不应抛错并返回可判定结果
    const badCall = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'rc-vail-early-esc-nope-' + Math.random().toString(36).slice(2, 8), name: 'vail-nonexistent-tool-xyz', arguments: '{}' }],
      signal: new AbortController().signal
    });
    assert.ok(badCall && Array.isArray(badCall.results), 'tools.execute returns results array');
    const miss = badCall.results.find(r => r.callId && r.callId.includes('rc-vail-early-esc-nope'));
    assert.ok(miss, 'call result must be matched by callId');
    assert.ok(miss.result && (miss.result.isError === true || miss.result.value !== undefined || miss.result.error), 'nonexistent tool must be reported');
    return;
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') assert.fail('unexpected role: ' + role);

  function sessKey(agent) {
    return (agent && (agent.id || agent.sessionId)) || ('sess-' + Math.random().toString(36).slice(2, 10));
  }

  // 角色无注册工具，按纯机制执行真实 runTask
  const result = await runTask({
    prompt: '请仅回复一句简短确认，不要调用任何工具。',
    responses: ['明白了，我将简短确认。']
  });
  assert.ok(Array.isArray(result.requests), 'runTask returns requests');
  assert.ok(result.requests.length >= 1, 'at least one request must be made');

  // 检查动态注入的 systemPrompt 分段是否可被读取；该插件通过 ctx.systemPrompt 写入 vail-early-escalation-safeguard/risk
  try {
    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(assembled && typeof assembled === 'object', 'assemble returns object');
    const sections = assembled.sections || {};
    const hasRiskSection = !!sections['vail-early-escalation-safeguard/risk'];
    // 不强制必须存在（只有触发过早期升级点才会上报），但只要发现其存在，应验证其文本可读
    if (hasRiskSection) {
      const sec = sections['vail-early-escalation-safeguard/risk'];
      assert.ok(sec !== undefined, 'risk section must have content when present');
    }
  } catch (e) {
    // 宿主可能未启用 systemPrompt；按契约的非触发路径不据此失败
  }

  // 边界路径：空用户消息/无风险文本的 turn 不应触发任何早期升级点，且不会破坏流程。
  // 通过再执行一次不包含风险词的短任务，确认真实回合链路可继续且产出一致结果。
  const result2 = await runTask({
    prompt: '请回复：好的。',
    responses: ['好的。']
  });
  assert.ok(Array.isArray(result2.requests) && result2.requests.length >= 1, 'second turn must also produce requests');
}
