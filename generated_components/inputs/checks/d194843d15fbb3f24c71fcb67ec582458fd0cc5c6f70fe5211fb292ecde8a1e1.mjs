const ROLLBACK_TOOL_NAME = 'med-orch-rollback-step';

async function runStepTool(ctx, agent, candidates, callId) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: ROLLBACK_TOOL_NAME,
      arguments: JSON.stringify({ candidates })
    }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {})
  });
  return batch.results.find(r => r.callId === callId);
}

function decodeToolContent(raw) {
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
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  } else {
    const suffix = globalThis.crypto.randomUUID();
    const sidA = 'med-orch-rollback-runtime-a-' + suffix;
    const sidB = 'med-orch-rollback-runtime-b-' + suffix;
    const sidC = 'med-orch-rollback-runtime-c-' + suffix;
    const createdList = [];
    let service = null;

    try {
      service = ctx.reflect.get('medOrchRollback');
      assert.ok(service, 'medOrchRollback service is registered');
      assert.equal(typeof service.getRun, 'function', 'getRun service method is available');
      assert.equal(typeof service.clearRun, 'function', 'clearRun service method is available');

      const createdA = await ctx.agents.create({ sessionId: sidA });
      createdList.push(createdA);
      assert.ok(createdA?.agent, 'agent A created');
      assert.equal(service.getRun(sidA), null, 'no run state before first self-reflection');

      const idA1 = globalThis.crypto.randomUUID();
      const hitA1 = await runStepTool(ctx, createdA.agent, [], idA1);
      assert.ok(hitA1, 'empty-candidates tool result exists');
      const itemA1 = hitA1.result;
      assert.equal(itemA1.isError, false, itemA1.error?.message);
      const valueA1 = itemA1.value;
      assert.equal(valueA1.decision, 'rollback');
      assert.equal(valueA1.allowNext, false);
      assert.equal(valueA1.reason, 'candidates-empty');
      assert.equal(valueA1.state.n, 5 + 1, 'N default 5 plus default delta 1');
      assert.equal(valueA1.state.rollbackCount, 1);
      assert.equal(valueA1.state.pendingRollback, true);
      assert.equal(valueA1.state.completed, false);

      const runA1 = service.getRun(sidA);
      assert.ok(runA1, 'run state persists after rollback decision');
      assert.equal(runA1.state.n, 6);
      assert.equal(runA1.state.rollbackCount, 1);
      assert.equal(runA1.state.pendingRollback, true);

      const idA2 = globalThis.crypto.randomUUID();
      const hitA2 = await runStepTool(ctx, createdA.agent, ['candidate-' + suffix], idA2);
      assert.ok(hitA2, 'nonempty-candidates tool result exists');
      const itemA2 = hitA2.result;
      assert.equal(itemA2.isError, false, itemA2.error?.message);
      const valueA2 = itemA2.value;
      assert.equal(valueA2.decision, 'proceed');
      assert.equal(valueA2.allowNext, true);
      assert.equal(valueA2.reason, 'candidates-nonempty');
      assert.equal(valueA2.state.n, 6);
      assert.equal(valueA2.state.rollbackCount, 1);
      assert.equal(valueA2.state.completed, true);
      assert.equal(valueA2.state.pendingRollback, false);
      assert.equal(service.getRun(sidA), null, 'run state cleared after nonempty candidates');

      const createdB = await ctx.agents.create({ sessionId: sidB });
      createdList.push(createdB);
      assert.ok(createdB?.agent, 'agent B created');

      for (let i = 0; i < 3; i++) {
        const idB = globalThis.crypto.randomUUID();
        const hitB = await runStepTool(ctx, createdB.agent, [], idB);
        assert.ok(hitB, 'capped rollback tool result exists');
        const itemB = hitB.result;
        assert.equal(itemB.isError, false, itemB.error?.message);
        const valueB = itemB.value;
        assert.equal(valueB.decision, 'rollback');
        assert.equal(valueB.allowNext, false);
        assert.equal(valueB.state.n, 6 + i);
        assert.equal(valueB.state.rollbackCount, i + 1);
        assert.equal(valueB.state.pendingRollback, true);
      }

      const idB4 = globalThis.crypto.randomUUID();
      const hitB4 = await runStepTool(ctx, createdB.agent, [], idB4);
      assert.ok(hitB4, 'rollback-limit tool result exists');
      const itemB4 = hitB4.result;
      assert.equal(itemB4.isError, false, itemB4.error?.message);
      const valueB4 = itemB4.value;
      assert.equal(valueB4.decision, 'halt');
      assert.equal(valueB4.allowNext, false);
      assert.equal(valueB4.reason, 'rollback-limit');
      assert.equal(valueB4.state.n, 8);
      assert.equal(valueB4.state.rollbackCount, 3);
      assert.equal(valueB4.state.pendingRollback, false);
      assert.equal(valueB4.state.exhausted, true);

      const createdC = await ctx.agents.create({ sessionId: sidC });
      createdList.push(createdC);
      assert.ok(createdC?.agent, 'agent C created');

      const idC = globalThis.crypto.randomUUID();
      const hitC = await runStepTool(ctx, createdC.agent, 'not-an-array-' + suffix, idC);
      assert.ok(hitC, 'invalid-candidates tool result exists');
      const itemC = hitC.result;
      assert.equal(itemC.isError, true, 'non-array candidates must be rejected');
      assert.ok(itemC.error, 'invalid candidates contains error details');
      assert.equal(service.getRun(sidC), null, 'invalid call creates no run state');
    } finally {
      if (service && typeof service.clearRun === 'function') {
        for (const sid of [sidA, sidB, sidC]) {
          try { service.clearRun(sid); } catch {}
        }
      }
      for (const created of createdList) {
        if (created && typeof created.dispose === 'function') {
          try { await created.dispose(); } catch {}
        }
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  } else {
    const tagA = globalThis.crypto.randomUUID();
    const emptyRun = await runTask({
      prompt: '请按回退编排流程执行病例验收 ' + tagA + '：先提交自反思后的空候选集。',
      responses: [
        { tool: ROLLBACK_TOOL_NAME, arguments: { candidates: [] } },
        '首轮已完成。',
        '已按回退指示重新收集并完成确认。'
      ]
    });
    assert.ok(emptyRun && Array.isArray(emptyRun.requests), 'empty run requests array');
    assert.ok(Array.isArray(emptyRun.events), 'empty run events array');
    assert.ok(emptyRun.requests.length >= 3, 'empty candidates triggers followup turn');

    const call = emptyRun.events.find(e => e.type === 'tool/call' && e.data.name === ROLLBACK_TOOL_NAME);
    assert.ok(call?.data?.callId, 'tool call captured with callId');
    const message = emptyRun.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool result linked by callId');
    assert.notEqual(message.isError, true);

    const emptyPayload = decodeToolContent(message.content);
    assert.equal(emptyPayload.decision, 'rollback');
    assert.equal(emptyPayload.allowNext, false);
    assert.equal(emptyPayload.reason, 'candidates-empty');
    assert.equal(emptyPayload.state.n, 5 + 1);
    assert.equal(emptyPayload.state.rollbackCount, 1);
    assert.equal(emptyPayload.state.pendingRollback, true);

    const emptySerialized = JSON.stringify(emptyRun.requests);
    assert.ok(emptySerialized.includes('[med-orch-rollback]'), 'rollback followup prompt injected');
    assert.ok(emptySerialized.includes('N=6'), 'followup prompt uses expanded N');

    const tagB = globalThis.crypto.randomUUID();
    const proceedRun = await runTask({
      prompt: '请按回退编排流程执行病例放行验收 ' + tagB + '：提交非空候选集后完成确认。',
      responses: [
        { tool: ROLLBACK_TOOL_NAME, arguments: { candidates: ['candidate-' + tagB] } },
        '已完成放行确认。'
      ]
    });
    assert.ok(proceedRun && Array.isArray(proceedRun.requests), 'proceed run requests array');
    assert.ok(Array.isArray(proceedRun.events), 'proceed run events array');
    assert.ok(proceedRun.requests.length >= 2, 'nonempty candidates proceeds without extra followup');

    const call2 = proceedRun.events.find(e => e.type === 'tool/call' && e.data.name === ROLLBACK_TOOL_NAME);
    assert.ok(call2?.data?.callId, 'second tool call captured with callId');
    const message2 = proceedRun.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call2.data.callId)?.data?.message;
    assert.ok(message2, 'second tool result linked by callId');
    assert.notEqual(message2.isError, true);

    const proceedPayload = decodeToolContent(message2.content);
    assert.equal(proceedPayload.decision, 'proceed');
    assert.equal(proceedPayload.allowNext, true);
    assert.equal(proceedPayload.reason, 'candidates-nonempty');
    assert.equal(proceedPayload.state.n, 5);
    assert.equal(proceedPayload.state.rollbackCount, 0);
    assert.equal(proceedPayload.state.completed, true);
    assert.equal(proceedPayload.state.pendingRollback, false);
    assert.ok(!JSON.stringify(proceedRun.requests).includes('[med-orch-rollback]'), 'nonempty candidates do not trigger followup');
  }
}
