export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const tag = globalThis.crypto.randomUUID();
    const sid = 'ctx-mem-sess-' + tag;

    const defs = await ctx.tools.definitions();
    const names = (defs ?? []).map(d => d?.name ?? d?.tool?.name ?? '');
    assert.ok(names.includes('llmCtxMemory_prompt'), 'llmCtxMemory_prompt must be registered');
    assert.ok(names.includes('llmCtxMemory_memory'), 'llmCtxMemory_memory must be registered');

    const callTool = async (toolName, args) => {
      const callId = 'call-' + tag + '-' + toolName + '-' + globalThis.crypto.randomUUID();
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
      });
      const hit = batch.results.find(r => r.callId === callId);
      assert.ok(hit, 'missing tool result for ' + toolName);
      return hit.result;
    };

    // --- 正常有效路径：更新上下文并验证角色视图与系统提示真实注入 ---
    const stepId = 'step-' + tag;
    const step2 = 'step2-' + tag;
    const updatedItem = await callTool('llmCtxMemory_prompt', {
      sessionId: sid,
      stepId,
      planGeneration: 3,
      expectedAgent: 'researcher',
      instruction: 'analyze cohort ' + tag,
      clarirification: 'keep cohort A ' + tag,
      skillGuidance: 'qc first ' + tag,
      handoffs: [
        { id: 'h-ok-' + tag, agent: 'researcher', stepId, planGeneration: 3, summary: '42 samples filtered ' + tag },
        { id: 'h-other-step-' + tag, agent: 'researcher', stepId: step2, planGeneration: 3, summary: 'state from other step ' + tag },
        { id: 'h-stale-' + tag, agent: 'researcher', stepId, planGeneration: 2, summary: 'stale plan result ' + tag },
        { id: 'h-wrong-agent-' + tag, agent: 'coder', stepId, planGeneration: 3, summary: 'produced by coder ' + tag },
      ],
      artifacts: [
        { id: 'a-ok-' + tag, stepId, planGeneration: 3, preview: 'table preview ' + tag },
      ],
      budget: 6000,
    });
    assert.equal(updatedItem.isError, false, updatedItem.error?.message);
    const updated = updatedItem.value;
    assert.equal(updated.ok, true);
    assert.equal(updated.stepId, stepId);
    assert.equal(updated.planGeneration, 3);

    // 独立推导：当前步骤 + 当前计划版本 + 预期产出代理为 researcher 时，唯有 h-ok 合法；
    // 旧计划版本(h-stale)、其它步骤(h-other-step)、错误产出代理(h-wrong-agent) 均不得作为证据注入。
    const researcherText = updated.views?.researcher?.text ?? '';
    assert.ok(researcherText.includes('42 samples filtered ' + tag), 'valid current-step handoff must be visible');
    assert.ok(!researcherText.includes('stale plan result ' + tag), 'old plan generation evidence must be rejected');
    assert.ok(!researcherText.includes('state from other step ' + tag), 'other-step evidence must be rejected');
    assert.ok(!researcherText.includes('produced by coder ' + tag), 'wrong-producer evidence must be rejected');
    assert.ok(researcherText.includes('analyze cohort ' + tag), 'active instruction protected');
    assert.ok(researcherText.includes('keep cohort A ' + tag), 'user clarification protected');

    // 系统提示真实注入（非空宿主效果），且只注入当前步骤视角
    const assembled = await ctx.systemPrompt.assemble({ sessionId: sid });
    const rawText = (assembled.contexts ?? []).map(c => c?.text ?? '').join('\n');
    assert.ok(rawText.includes('analyze cohort ' + tag), 'instruction must be injected into system prompt');
    assert.ok(rawText.includes('42 samples filtered ' + tag), 'current-step evidence must be injected into system prompt');
    assert.ok(!rawText.includes('stale plan result ' + tag), 'stale plan evidence must not be injected');

    // --- 预算保护路径：受保护条目与受保护证据必须保留 ---
    const tight = await callTool('llmCtxMemory_prompt', {
      sessionId: sid,
      stepId,
      planGeneration: 3,
      expectedAgent: 'researcher',
      instruction: 'keep instruction ' + tag,
      clarirification: 'user wants X ' + tag,
      handoffs: [{ id: 'h-tight-' + tag, agent: 'researcher', stepId, planGeneration: 3, summary: 'ev 42 ' + tag }],
      artifacts: [{ id: 'a-tight-' + tag, stepId, planGeneration: 3, preview: 'art ' + 'q'.repeat(400) + tag }],
      budget: 120,
    });
    assert.equal(tight.isError, false, tight.error?.message);
    const tightVal = tight.value;
    assert.equal(tightVal.ok, true);
    const tText = tightVal.views?.researcher?.text ?? '';
    assert.ok(tText.includes('keep instruction ' + tag), 'active instruction protected under tight budget');
    assert.ok(tText.includes('ev 42 ' + tag), 'new evidence protected under tight budget');
    const omittedT = tightVal.views?.researcher?.omitted ?? tightVal.views?.researcher?.omitted ?? [];
    assert.ok(Array.isArray(omittedT) && omittedT.includes('a-tight-' + tag), 'recoverable artifact should be removed first');

    // --- 大工具输出存储与按标识取回 ---
    const outputId = 'out-' + tag;
    const fullContent = 'full table sample filter ' + tag + ' ' + 'q'.repeat(600);
    const storedItem = await callTool('llmCtxMemory_memory', { sessionId: sid, mode: 'store-output', outputId, content: fullContent });
    assert.equal(storedItem.isError, false, storedItem.error?.message);
    const stored = storedItem.value;
    assert.equal(stored.ok, true);
    assert.equal(stored.outputId, outputId);
    assert.ok(stored.preview?.preview?.length <= 81 || stored.preview?.preview?.length <= 100, 'preview must be short');
    assert.ok(stored.preview?.length === fullContent.length, 'preview must record full length');

    const gotItem = await callTool('llmCtxMemory_memory', { sessionId: sid, mode: 'retrieve', outputId });
    assert.equal(gotItem.isError, false, gotItem.error?.message);
    const got = gotItem.value;
    assert.equal(got.ok, true);
    assert.equal(got.content, fullContent, 'retrieved content must equal stored full content');

    // --- 记忆写入拒绝路径：未完成运行 / 无证据 / 计划版本不匹配 / 代理不匹配 ---
    const expect = { agent: 'researcher', stepId, planGeneration: 3 };
    const baseFact = { runCompleted: true, evidence: 'table T ' + tag, text: 'cohort A has 42 ' + tag, agent: 'researcher', stepId, planGeneration: 3 };
    const rejectedRun = (await callTool('llmCtxMemory_memory', { sessionId: sid, mode: 'write-fact', fact: { ...baseFact, runCompleted: false }, expect })).value;
    assert.equal(rejectedRun.ok, false);
    const rejectedNoEv = (await callTool('llmCtxMemory_memory', { sessionId: sid, mode: 'write-fact', fact: { ...baseFact, evidence: '   ' }, expect })).value;
    assert.equal(rejectedNoEv.ok, false);
    const rejectedStale = (await callTool('llmCtxMemory_memory', { sessionId: sid, mode: 'write-fact', fact: { ...baseFact, planGeneration: 1 }, expect })).value;
    assert.equal(rejectedStale.ok, false);
    const rejectedAgent = (await callTool('llmCtxMemory_memory', { sessionId: sid, mode: 'write-fact', fact: { ...baseFact, agent: 'planner' }, expect })).value;
    assert.equal(rejectedAgent.ok, false);

    // 正常记忆写入后，再组装上下文应包含该事实
    const accepted = (await callTool('llmCtxMemory_memory', { sessionId: sid, mode: 'write-fact', fact: baseFact, expect })).value;
    assert.equal(accepted.ok, true);
    const assembled2 = await ctx.systemPrompt.assemble({ sessionId: sid });
    const rawText2 = (assembled2.contexts ?? []).map(c => c?.text ?? '').join('\n');
    assert.ok(rawText2.includes('cohort A has 42 ' + tag), 'accepted memory fact should be injected into role view');

    // --- 通过率/出错路径：未知输出标识取回 ---
    const unknownItem = await callTool('llmCtxMemory_memory', { sessionId: sid, mode: 'retrieve', outputId: 'not-exist-' + tag });
    assert.equal(unknownItem.isError, false, unknownItem.error?.message);
    assert.equal(unknownItem.value.ok, false, 'unknown output id must be rejected');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const tag = globalThis.crypto.randomUUID();
    const sid = 'ctx-mem-int-' + tag;
    const stepId = 'int-step-' + tag;

    function unwrap(raw) {
      if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
        try { return JSON.parse(raw[0].text); } catch (_e) { return raw; }
      }
      if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch (_e) { return raw; }
      }
      if (raw && typeof raw.content === 'string') {
        try { return JSON.parse(raw.content); } catch (_e) { return raw; }
      }
      if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
        try { return JSON.parse(raw.content[0].text); } catch (_e) { return raw; }
      }
      return raw;
    }

    const result = await runTask({
      prompt: 'Write a short note about the 42 samples filtered in cohort A ' + tag,
      responses: [
        {
          tool: 'llmCtxMemory_prompt',
          arguments: {
            sessionId: sid,
            stepId,
            planGeneration: 3,
            expectedAgent: 'researcher',
            instruction: 'analyze cohort ' + tag,
            clarirification: 'keep cohort A ' + tag,
            handoffs: [
              { id: 'ih-ok-' + tag, agent: 'researcher', stepId, planGeneration: 3, summary: 'result 42 ' + tag },
              { id: 'ih-stale-' + tag, agent: 'researcher', stepId, planGeneration: 2, summary: 'stale result ' + tag },
            ],
            artifacts: [],
            budget: 6000,
          },
        },
        'done ' + tag,
      ],
    });

    assert.ok(result.requests.length >= 2, 'expect tool call round followed by completion round');
    const call = result.events.find(e => e.type === 'tool/call' && e.data?.name === 'llmCtxMemory_prompt');
    assert.ok(call?.data?.callId, 'tool/call event must carry callId');
    const message = result.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool/result must match callId');
    assert.notEqual(message.isError, true, 'llmCtxMemory_prompt must execute without protocol error');
    const payload = unwrap(message.content);
    assert.equal(payload?.ok, true, 'prompt tool should report ok');
    assert.equal(payload?.view?.researcher && payload.view.researcher.text ? true : payload?.views?.researcher?.text !== undefined, true);

    const researcherText = payload?.view?.researcher?.text ?? payload?.views?.researcher?.text ?? '';
    assert.ok(researcherText.includes('result 42 ' + tag), 'current-step handoff must appear in researcher view');
    assert.ok(!researcherText.includes('stale result ' + tag), 'stale plan handoff must not appear in researcher view');

    const assembled = await ctx.systemPrompt.assemble({ sessionId: sid });
    const rawText = (assembled.contexts ?? []).map(c => c?.text ?? '').join('\n');
    assert.ok(rawText.includes('analyze cohort ' + tag), 'instruction from tool update must reach system prompt context');
    assert.ok(rawText.includes('result 42 ' + tag), 'current-step evidence must reach system prompt context');
    assert.ok(!rawText.includes('stale result ' + tag), 'stale plan evidence must not reach system prompt context');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
