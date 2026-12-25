export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const uniq = 'orch-rt-' + globalThis.crypto.randomUUID();

    // --- 正常路径 1：update_plan 工具已注册，且可经真实执行路径写入计划 ---
    const defs = typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions() : [];
    assert.ok(Array.isArray(defs), 'tools.definitions() should return array');
    const planDef = defs.find(d => d.name === 'update_plan');
    assert.ok(planDef, 'update_plan tool must be registered by orchestration role');
    // schema 字段名对照 indexMjs parameters：顶层 steps，元素 text/done
    assert.ok(planDef.parameters && planDef.parameters.properties && planDef.parameters.properties.steps);

    const created = await ctx.agents.create({ sessionId: uniq });
    assert.ok(created && created.agent, 'agent should be created');

    try {
      // 声明 2 步计划：1 完成 1 未完成 (done = 1/2, pending = 1，按原文"每轮展示未完成步骤")
      const callId = uniq + '-plan-ok';
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: 'update_plan',
          arguments: JSON.stringify({
            steps: [
              { text: 'Inspect the denial letter', done: true },
              { text: 'Submit the appeal', done: false },
            ],
          }),
        }],
        signal: new AbortController().signal,
        agent: created.agent,
      });
      const hit = batch.results.find(r => r.callId === callId);
      assert.ok(hit, 'plan tool result missing');
      const item = hit.result;
      assert.equal(item.isError, false, item.error?.message);
      assert.equal(item.value.allowed, true);
      // 独立推导：2 步中 1 步 done -> done=1 pending=1
      assert.equal(item.value.total, 2);
      assert.equal(item.value.done, 1);
      assert.equal(item.value.pending, 1);

      // --- 系统提示组装应把当前计划（含未完成步骤）暴露给模型 ---
      const assembled = await ctx.systemPrompt.assemble({});
      const texts = [];
      for (const key of ['sections', 'contexts']) {
        const v = assembled?.[key];
        if (Array.isArray(v)) {
          for (const it of v) {
            if (typeof it === 'string') texts.push(it);
            else if (it && typeof it.text === 'string') texts.push(it.text);
          }
        }
      }
      const joined = texts.join('\n');
      assert.ok(
        joined.includes('Submit the appeal') || joined.includes('Current plan'),
        'assembled system prompt must expose current plan and unfinished steps',
      );
      // 未完成步骤应显式可见（原文: unfinished steps explicit）
      assert.ok(joined.includes('Submit the appeal'), 'unfinished step must be visible in prompt');

      // --- 边界/拒绝路径：空 steps 数组属业务级拒绝，不得为协议级 isError ---
      const badId = uniq + '-plan-bad';
      const bad = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: badId,
          name: 'update_plan',
          arguments: JSON.stringify({ steps: [] }),
        }],
        signal: new AbortController().signal,
        agent: created.agent,
      });
      const badHit = bad.results.find(r => r.callId === badId);
      assert.ok(badHit, 'bad plan tool result missing');
      const badItem = badHit.result;
      if (badItem.isError) {
        // schema 级拒绝也合法：需带 error 信息
        assert.ok(badItem.error, 'schema rejection must carry error');
      } else {
        // 业务级拒绝：allowed === false 且 reason 说明原因（原文拒绝无效 plan）
        assert.equal(badItem.value.allowed, false);
        assert.ok(typeof badItem.value.reason === 'string' && badItem.value.reason.length > 0);
      }

      // --- 正常路径 2：未传入 agent 的通用 plan 工具仍可用（无 session 归属） ---
      const anonId = uniq + '-anon';
      const anon = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: anonId,
          name: 'update_plan',
          arguments: JSON.stringify({ steps: [{ text: 'step-x' }] }),
        }],
        signal: new AbortController().signal,
      });
      const anonHit = anon.results.find(r => r.callId === anonId);
      assert.ok(anonHit, 'anonymous plan result missing');
      assert.equal(anonHit.result.isError, false, anonHit.result.error?.message);
      assert.equal(anonHit.result.value.allowed, true);
      // 独立推导：1 步未声明 done -> done=0 pending=1
      assert.equal(anonHit.result.value.total, 1);
      assert.equal(anonHit.result.value.done, 0);
      assert.equal(anonHit.result.value.pending, 1);
    } finally {
      if (created?.agent?.id && typeof created.agent.dispose === 'function') {
        try { await created.agent.dispose(); } catch {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const uniq = 'orch-int-' + globalThis.crypto.randomUUID();
    const expectedTool = 'update_plan';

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

    const result = await runTask({
      prompt: 'Use the update_plan tool to record the task plan, then finish.',
      responses: [
        {
          tool: expectedTool,
          arguments: {
            steps: [
              { text: 'Read the request', done: true },
              { text: 'Produce final answer', done: false },
            ],
          },
        },
        'Task finished.',
      ],
    });

    // 工具回合 + 最终确认回合：至少 2 次模型请求（原文每轮注入当前 plan）
    assert.ok(Array.isArray(result?.requests) && result.requests.length >= 2,
      'expected at least 2 model requests for tool round + confirmation');

    // 按 callId -> toolCallId 精确关联工具结果
    const call = result.events.find(e => e.type === 'tool/call' && e.data.name === expectedTool);
    assert.ok(call?.data?.callId, 'update_plan tool/call event missing');
    const message = result.events.find(
      e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
    )?.data?.message;
    assert.ok(message, 'update_plan tool/result message missing');
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    // 独立推导：2 步中 1 步 done -> allowed=true, done=1, pending=1
    assert.equal(payload.allowed, true);
    assert.equal(payload.total, 2);
    assert.equal(payload.done, 1);
    assert.equal(payload.pending, 1);

    // 机制生效：后续模型请求须携带当前计划（含未完成步骤 "Produce final answer"）
    const secondReq = result.requests[1];
    const msgs = secondReq?.messages;
    const flat = Array.isArray(msgs)
      ? msgs.map(m => (typeof m?.content === 'string' ? m.content : (Array.isArray(m?.content) ? m.content.map(c => c?.text || '').join('') : ''))).join('\n')
      : '';
    assert.ok(
      flat.includes('Produce final answer') || flat.includes('Current plan') || flat.includes('Unfinished steps'),
      'plan (unfinished steps) must be injected into subsequent model request by the orchestration plugin',
    );
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
