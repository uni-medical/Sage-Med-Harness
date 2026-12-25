export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'recycle-rejected-candidates';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some(def => def && def.name === toolName),
    'tool must be registered: ' + toolName
  );

  const executeTool = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(result => result.callId === callId);
    assert.ok(hit, 'tool result must exist for callId ' + callId);
    const entry = hit.result;
    assert.equal(entry.isError, false, entry.error?.message);
    return entry.value;
  };

  const suffix = globalThis.crypto.randomUUID();
  const enabledRunId = 'rc-enabled-' + suffix;
  const stoppedRunId = 'rc-stopped-' + suffix;
  const defaultRunId = 'rc-default-' + suffix;
  const unknownRunId = 'rc-unknown-' + suffix;

  const codeA = 'RC-A-' + suffix;
  const codeB = 'RC-B-' + suffix;
  const xiA = 'xi-A-' + suffix;
  const yiA = 'yi-A-' + suffix;
  const xiB1 = 'xi-B1-' + suffix;
  const yiB1 = 'yi-B1-' + suffix;
  const xiB2 = 'xi-B2-' + suffix;
  const yiB2 = 'yi-B2-' + suffix;

  try {
    // 原文实验 K=2 为默认值；缺省 rounds 时应得到 2 轮
    let value = await executeTool({ action: 'init', runId: defaultRunId });
    assert.equal(value.ok, true);
    assert.equal(value.maxRounds, 2);
    assert.equal(value.round, 1);
    assert.deepEqual(value.finalCodeSet, []);

    // 显式 runConfig.rounds=2（原文实验设置）
    value = await executeTool({
      action: 'init',
      runId: enabledRunId,
      runConfig: { rounds: 2 }
    });
    assert.equal(value.ok, true);
    assert.equal(value.maxRounds, 2);
    assert.deepEqual(value.finalCodeSet, []);

    // 第1轮：A 判为正确 -> 进入最终集且 si=yiA（非 xiA）；B 判为错误 -> 排除并记录错误说明 yiB1
    value = await executeTool({
      action: 'verdict',
      runId: enabledRunId,
      verdicts: [
        { code: codeA, rationale: xiA, conclusion: yiA, accepted: true },
        { code: codeB, rationale: xiB1, conclusion: yiB1, accepted: false }
      ]
    });
    assert.equal(value.ok, true);
    assert.deepEqual(value.finalCodeSet, [codeA]);
    assert.equal(value.finalSi[codeA], yiA);
    assert.notEqual(value.finalSi[codeA], xiA);
    assert.equal(value.finalExplanation, codeA + ': ' + yiA);
    assert.equal(value.excluded.length, 1);
    assert.equal(value.excluded[0].code, codeB);
    assert.equal(value.excluded[0].xi, xiB1);
    assert.equal(value.excluded[0].error, yiB1);
    assert.equal(value.recycleRecord.length, 0);
    assert.equal(value.pendingRecycle.length, 0);

    // 结束第1轮：被排除的 B 连同错误描述 yiB1 形成回流请求，进入第2轮
    value = await executeTool({ action: 'closeRound', runId: enabledRunId });
    assert.equal(value.ok, true);
    assert.equal(value.round, 2);
    assert.equal(value.closed, false);
    assert.deepEqual(value.finalCodeSet, [codeA]);
    assert.equal(value.finalSi[codeA], yiA);
    assert.equal(value.recycleRecord.length, 1);
    assert.equal(value.recycleRecord[0].sourceRound, 1);
    assert.equal(value.recycleRecord[0].targetRound, 2);
    assert.equal(value.recycleRecord[0].requests.length, 1);
    assert.equal(value.recycleRecord[0].requests[0].code, codeB);
    assert.equal(value.recycleRecord[0].requests[0].description, yiB1);
    assert.equal(value.recycleRecord[0].results.length, 0);
    assert.equal(value.pendingRecycle.length, 1);
    assert.equal(value.pendingRecycle[0].code, codeB);
    assert.equal(value.pendingRecycle[0].description, yiB1);
    assert.equal(value.pendingRecycle[0].status, 'requested');
    assert.equal(value.closeResult.recycled, true);
    assert.equal(value.closeResult.reason, 'recycle-requested');

    // 回流复验：外部送回新说明 xiB2 与新的接受结论 yiB2，B 补入最终集且 si=yiB2
    value = await executeTool({
      action: 'verdict',
      runId: enabledRunId,
      verdicts: [
        { code: codeB, rationale: xiB2, conclusion: yiB2, accepted: true }
      ]
    });
    assert.equal(value.ok, true);
    assert.deepEqual(value.finalCodeSet, [codeA, codeB]);
    assert.equal(value.finalSi[codeA], yiA);
    assert.equal(value.finalSi[codeB], yiB2);
    assert.notEqual(value.finalSi[codeB], xiB2);
    assert.notEqual(value.finalSi[codeB], yiB1);
    assert.equal(value.finalExplanation, codeA + ': ' + yiA + '\n' + codeB + ': ' + yiB2);
    assert.equal(value.excluded.length, 0);
    assert.equal(value.pendingRecycle.length, 1);
    assert.equal(value.pendingRecycle[0].status, 'returned');
    assert.equal(value.recycleRecord.length, 1);
    assert.equal(value.recycleRecord[0].results.length, 1);
    assert.equal(value.recycleRecord[0].results[0].code, codeB);
    assert.equal(value.recycleRecord[0].results[0].accepted, true);
    assert.equal(value.recycleRecord[0].results[0].conclusion, yiB2);
    assert.equal(value.round, 2);

    // 达到 K=2 后停止回流
    value = await executeTool({ action: 'closeRound', runId: enabledRunId });
    assert.equal(value.closed, true);
    assert.equal(value.round, 2);
    assert.equal(value.recycleRecord.length, 1);
    assert.deepEqual(value.finalCodeSet, [codeA, codeB]);
    assert.equal(value.closeResult.recycled, false);
    assert.equal(value.closeResult.reason, 'max-rounds-reached');

    // 停用对照：K=1（args.rounds 显式传入）对同一形态输入不触发重新提交
    value = await executeTool({ action: 'init', runId: stoppedRunId, rounds: 1 });
    assert.equal(value.ok, true);
    assert.equal(value.maxRounds, 1);
    assert.deepEqual(value.finalCodeSet, []);

    value = await executeTool({
      action: 'verdict',
      runId: stoppedRunId,
      verdicts: [
        { code: codeA, rationale: xiA, conclusion: yiA, accepted: true },
        { code: codeB, rationale: xiB1, conclusion: yiB1, accepted: false }
      ]
    });
    assert.deepEqual(value.finalCodeSet, [codeA]);
    assert.equal(value.finalSi[codeA], yiA);
    assert.equal(value.excluded.length, 1);
    assert.equal(value.excluded[0].code, codeB);
    assert.equal(value.excluded[0].error, yiB1);

    value = await executeTool({ action: 'closeRound', runId: stoppedRunId });
    assert.equal(value.closed, true);
    assert.equal(value.round, 1);
    assert.equal(value.recycleRecord.length, 0);
    assert.equal(value.pendingRecycle.length, 0);
    assert.deepEqual(value.finalCodeSet, [codeA]);
    assert.equal(value.finalSi[codeA], yiA);
    assert.notEqual(value.finalSi[codeA], xiA);
    assert.equal(value.finalExplanation, codeA + ': ' + yiA);
    assert.equal(value.excluded.length, 1);
    assert.equal(value.excluded[0].code, codeB);
    assert.equal(value.excluded[0].error, yiB1);
    assert.equal(value.closeResult.recycled, false);
    assert.equal(value.closeResult.reason, 'max-rounds-reached');

    // 边界/拒绝路径：未知 runId 的状态查询必须被业务级拒绝
    value = await executeTool({ action: 'status', runId: unknownRunId });
    assert.equal(value.ok, false);
    assert.equal(value.reason, 'unknown-run');
  } finally {
    const runIdsToClear = [enabledRunId, stoppedRunId, defaultRunId];
    for (const runId of runIdsToClear) {
      try {
        const callId = globalThis.crypto.randomUUID();
        await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: toolName,
            arguments: JSON.stringify({ action: 'clear', runId })
          }],
          signal: new AbortController().signal
        });
      } catch (error) {
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'recycle-rejected-candidates';
  const suffix = globalThis.crypto.randomUUID();
  const runId = 'rc-int-' + suffix;
  const codeA = 'INT-A-' + suffix;
  const codeB = 'INT-B-' + suffix;
  const xiA = 'xi-A-' + suffix;
  const yiA = 'yi-A-' + suffix;
  const xiB1 = 'xi-B1-' + suffix;
  const yiB1 = 'yi-B1-' + suffix;
  const xiB2 = 'xi-B2-' + suffix;
  const yiB2 = 'yi-B2-' + suffix;

  const decodeToolPayload = (raw) => {
    if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
      try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch (error) { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch (error) { return raw; }
    }
    if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
    }
    return raw;
  };

  const result = await runTask({
    prompt: '请调用 recycle-rejected-candidates 工具：初始化 2 轮校验，提交一条接受与一条拒绝结论并结束首轮，再将拒绝候选的新说明提交复验并结束本轮，最后简短确认。',
    responses: [
      {
        tool: toolName,
        arguments: { action: 'init', runId, runConfig: { rounds: 2 } }
      },
      {
        tool: toolName,
        arguments: {
          action: 'verdict',
          runId,
          closeRound: true,
          verdicts: [
            { code: codeA, rationale: xiA, conclusion: yiA, accepted: true },
            { code: codeB, rationale: xiB1, conclusion: yiB1, accepted: false }
          ]
        }
      },
      {
        tool: toolName,
        arguments: {
          action: 'verdict',
          runId,
          closeRound: true,
          verdicts: [
            { code: codeB, rationale: xiB2, conclusion: yiB2, accepted: true }
          ]
        }
      },
      '回流复验已完成。'
    ]
  });

  assert.ok(Array.isArray(result.requests), 'result.requests must be an array');
  assert.ok(result.requests.length >= 2, 'runTask must perform at least two requests');
  assert.ok(Array.isArray(result.events), 'result.events must be an array');

  const calls = result.events.filter(
    event => event.type === 'tool/call' && event.data && event.data.name === toolName
  );
  assert.equal(calls.length, 3, 'expected three scripted tool calls');

  const payloads = calls.map(call => {
    assert.ok(call.data && call.data.callId, 'tool/call must carry callId');
    const message = result.events.find(
      event => event.type === 'tool/result' &&
        event.data &&
        event.data.message &&
        event.data.message.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'tool/result must match callId ' + call.data.callId);
    assert.notEqual(message.isError, true);
    return decodeToolPayload(message.content);
  });

  assert.equal(payloads[0].ok, true);
  assert.equal(payloads[0].maxRounds, 2);
  assert.deepEqual(payloads[0].finalCodeSet, []);

  assert.equal(payloads[1].ok, true);
  assert.deepEqual(payloads[1].finalCodeSet, [codeA]);
  assert.equal(payloads[1].finalSi[codeA], yiA);
  assert.notEqual(payloads[1].finalSi[codeA], xiA);
  assert.equal(payloads[1].excluded.length, 1);
  assert.equal(payloads[1].excluded[0].code, codeB);
  assert.equal(payloads[1].excluded[0].error, yiB1);
  assert.equal(payloads[1].round, 2);
  assert.equal(payloads[1].recycleRecord.length, 1);
  assert.equal(payloads[1].recycleRecord[0].requests[0].code, codeB);
  assert.equal(payloads[1].recycleRecord[0].requests[0].description, yiB1);
  assert.equal(payloads[1].pendingRecycle.length, 1);
  assert.equal(payloads[1].pendingRecycle[0].code, codeB);
  assert.equal(payloads[1].pendingRecycle[0].description, yiB1);
  assert.equal(payloads[1].pendingRecycle[0].status, 'requested');

  assert.equal(payloads[2].ok, true);
  assert.deepEqual(payloads[2].finalCodeSet, [codeA, codeB]);
  assert.equal(payloads[2].finalSi[codeA], yiA);
  assert.equal(payloads[2].finalSi[codeB], yiB2);
  assert.notEqual(payloads[2].finalSi[codeB], xiB2);
  assert.notEqual(payloads[2].finalSi[codeB], yiB1);
  assert.equal(payloads[2].finalExplanation, codeA + ': ' + yiA + '\n' + codeB + ': ' + yiB2);
  assert.equal(payloads[2].excluded.length, 0);
  assert.equal(payloads[2].pendingRecycle.length, 1);
  assert.equal(payloads[2].pendingRecycle[0].status, 'returned');
  assert.equal(payloads[2].recycleRecord[0].results[0].code, codeB);
  assert.equal(payloads[2].recycleRecord[0].results[0].accepted, true);
  assert.equal(payloads[2].recycleRecord[0].results[0].conclusion, yiB2);
  assert.equal(payloads[2].closed, true);
  assert.equal(payloads[2].round, 2);
}
