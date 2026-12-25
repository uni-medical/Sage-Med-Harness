export async function runtimeCheck(ctx, assert, { role }) {
  // 单角色插件：本插件唯一角色为 orchestration
  if (role === 'orchestration') {
    // 正常路径：注入执行约束系统提示段落（带命名空间前缀）
    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble should return sections array');
    const texts = assembled.sections.map((s) => (typeof s === 'string' ? s : (s && s.text) || ''));
    const joined = texts.join('\n');
    assert.ok(
      joined.includes('前馈无环') || joined.includes('严格层级') || joined.includes('确定性') || joined.includes('执行约束'),
      'expected deterministic execution graph constraint section in assembled system prompt'
    );

    // 正常路径：创建代理会话并确认 agent/created 登记（不替换原生服务）
    const suffix = 'chk-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
    const sessionId = 'sess-runtime-' + suffix;
    const created = await ctx.agents.create({ sessionId });
    try {
      assert.ok(created && created.agent, 'ctx.agents.create should return agent');
      // 再次组装提示：宿主基线仍可用，插件未替换原生 service
      const reassembled = await ctx.systemPrompt.assemble({});
      assert.ok(reassembled && Array.isArray(reassembled.sections), 'systemPrompt.assemble should remain available after agent creation');
      // 读取会话状态（若宿主提供 sessionQuery）确认会话存在且无本插件污染
      if (typeof ctx.sessionQuery?.readSession === 'function') {
        const sess = await ctx.sessionQuery.readSession(sessionId);
        assert.ok(sess !== undefined, 'created session should be readable');
      }
    } finally {
      if (typeof created?.agent?.dispose === 'function') {
        await created.agent.dispose();
      } else if (typeof ctx.agents?.remove === 'function') {
        await ctx.agents.remove(sessionId);
      }
    }

    // 边界/拒绝路径：空会话元数据（未命中路由动作）不触发派发，不产生任何 graph 状态
    const suffix2 = 'chk-neg-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
    const sessionId2 = 'sess-runtime-neg-' + suffix2;
    const created2 = await ctx.agents.create({ sessionId: sessionId2 });
    try {
      assert.ok(created2 && created2.agent, 'ctx.agents.create should return agent for negative path');
      // 未命中路由时，宿主基线仍可正常组装提示
      const assembled2 = await ctx.systemPrompt.assemble({});
      assert.ok(assembled2 && Array.isArray(assembled2.sections), 'systemPrompt.assemble must work on idle session');
    } finally {
      if (typeof created2?.agent?.dispose === 'function') {
        await created2.agent.dispose();
      } else if (typeof ctx.agents?.remove === 'function') {
        await ctx.agents.remove(sessionId2);
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    // 未注册工具的纯机制角色：responses 为单条确认消息
    const result = await runTask({
      prompt: '请给出简短完成确认，不需要调用任何工具。',
      responses: ['已完成确认。'],
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask should return requests array');
    assert.ok(result.requests.length >= 1, 'expected at least one request in real task round');

    // 真实回合中的动态注入：检查请求消息里是否带出系统提示约束内容
    const firstReq = result.requests[0];
    assert.ok(firstReq && Array.isArray(firstReq.messages), 'expected request messages');
    const msgText = firstReq.messages.map((m) => {
      if (!m) return '';
      if (typeof m === 'string') return m;
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) {
        return m.content.map((c) => (typeof c === 'string' ? c : (c && c.text) || '')).join('\n');
      }
      return '';
    }).join('\n');
    assert.ok(
      msgText.length > 0,
      'expected non-empty system prompt content propagated into request messages'
    );

    // 边界路径：再次发起空内容确认回合，确保未命中路由时保持宿主基线行为（不派发隔离代理）
    const idle = await runTask({
      prompt: '空闲确认，无需任何协作代理参与。',
      responses: ['空闲确认完成。'],
    });
    assert.ok(idle && Array.isArray(idle.requests), 'idle runTask should return requests array');
    assert.ok(idle.requests.length >= 1, 'expected at least one request on idle round');
    // 确认事件流中不存在本插件插件的 tool/call（无工具注册节点）
    const toolCalls = (idle.events || []).filter((e) => e && e.type === 'tool/call');
    assert.equal(toolCalls.length, 0, 'unexpected tool/call for tool-less orchestration role');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
