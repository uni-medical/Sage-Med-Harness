export async function runtimeCheck(ctx, assert, { role }) {
  // 单角色：仅 orchestration；多角色分派约束满足
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  // 1) 已注册工具存在性
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  const def = defs.find((d) => d && d.name === 'over-evidence-monitor');
  assert.ok(def, 'tool over-evidence-monitor must be registered');

  const uniqueSuffix = globalThis.crypto.randomUUID();
  const sessionId = 'oe-runtime-' + uniqueSuffix;

  const execTool = async (input) => {
    const callId = 'call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'over-evidence-monitor',
        arguments: JSON.stringify(input),
      }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool result must exist for callId');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  // 2) 正常路径：首次步进建立缓存
  const first = await execTool({ sessionId, responseText: 'The answer is 42' });
  assert.equal(first.cachedAnswer, 'The answer is 42');
  assert.equal(first.unupdatedTurns, 0);
  assert.equal(first.terminated, false);
  assert.equal(first.finalAnswer, null);

  // 3) 边界路径：连续未更新超过默认阈值 maxStalled=3 逐轮验证，并在第 4 次触发终止
  const second = await execTool({ sessionId, responseText: 'The answer is 420' });
  assert.equal(second.unupdatedTurns, 1);
  assert.equal(second.cachedAnswer, 'The answer is 42');
  assert.equal(second.terminated, false);

  const third = await execTool({ sessionId, responseText: 'The answer is 424' });
  assert.equal(third.unupdatedTurns, 2);
  assert.equal(third.cachedAnswer, 'The answer is 42');
  assert.equal(third.terminated, false);

  // 恰好等于阈值 3 时仍未终止
  const thirdAtBoundary = await execTool({ sessionId, responseText: 'The answer is 426' });
  assert.equal(thirdAtBoundary.unupdatedTurns, 3);
  assert.equal(thirdAtBoundary.terminated, false);
  assert.equal(thirdAtBoundary.cachedAnswer, 'The answer is 42');

  // 超过阈值（第 4 次连续未更新）必须终止并回注缓存答案
  const fourth = await execTool({ sessionId, responseText: 'The answer is 428' });
  assert.equal(fourth.unupdatedTurns, 4);
  assert.equal(fourth.terminated, true, 'termination must trigger after exceeding preset turns');
  assert.equal(fourth.finalAnswer, 'The answer is 42');
  assert.equal(fourth.cachedAnswer, 'The answer is 42');

  // 4) 会话隔离：新会话独立缓存，未受影响
  const otherSessionId = sessionId + '-other';
  const other = await execTool({ sessionId: otherSessionId, responseText: 'Different' });
  assert.equal(other.terminated, false);
  assert.equal(other.cachedAnswer, 'Different');
  assert.equal(other.unupdatedTurns, 0);

  // 5) 读自有服务 ctx.reflect.get('overEvidenceMonitor') 验证状态与工具一致
  const reflectGet = async (sid) => {
    const getter = ctx.reflect.get('overEvidenceMonitor');
    assert.equal(typeof getter, 'function', 'overEvidenceMonitor service must be provided');
    return getter(sid);
  };

  const serviceSnap = await reflectGet(sessionId);
  assert.equal(serviceSnap.terminated, true, 'service must reflect termination');
  assert.equal(serviceSnap.cachedAnswer, 'The answer is 42');
  assert.equal(serviceSnap.unupdatedTurns, 4);
  assert.equal(serviceSnap.finalAnswer, 'The answer is 42');

  const otherSnap = await reflectGet(otherSessionId);
  assert.equal(otherSnap.terminated, false);
  assert.equal(otherSnap.cachedAnswer, 'Different');
  assert.equal(otherSnap.unupdatedTurns, 0);

  // 6) 拒绝/边界路径：无 responseText、无 sessionId 的默认状态查询仍合法；非法 type（非字符串）被妥善处理
  const emptyQuery = await execTool({});
  assert.equal(emptyQuery.cachedAnswer, null);
  assert.equal(emptyQuery.unupdatedTurns, 0);
  assert.equal(emptyQuery.terminated, false);

  const nonString = await execTool({ sessionId: sessionId + '-nonstring', responseText: 123 });
  // responseText 非字符串不触发步进，缓存仍为 null
  assert.equal(nonString.cachedAnswer, null);
  assert.equal(nonString.unupdatedTurns, 0);
  assert.equal(nonString.terminated, false);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  // 真实回合：先调用自有工具，再给出简短完成确认
  const result = await runTask({
    prompt: '请使用 over-evidence-monitor 工具查询当前会话的监控状态并报告结果。',
    responses: [
      { tool: 'over-evidence-monitor', arguments: { responseText: 'The proposed final answer is 42' } },
      '已完成查询。',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(result.requests.length >= 2, 'expected at least two requests');

  // 精确按 callId -> toolCallId 关联
  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'over-evidence-monitor');
  assert.ok(call?.data?.callId, 'tool/call event must exist with callId');
  const message = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool/result message must correlate to toolCallId');
  assert.notEqual(message.isError, true);

  // 解码业务对象
  const parsePayload = (raw) => {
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
  };

  const payload = parsePayload(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool payload must be an object');
  // 首次步进：缓存新答案，未终止
  assert.equal(payload.cachedAnswer, 'The proposed final answer is 42');
  assert.equal(payload.unupdatedTurns, 0);
  assert.equal(payload.terminated, false);

  // 服务侧状态与工具一致
  const getter = ctx.reflect.get('overEvidenceMonitor');
  assert.equal(typeof getter, 'function', 'overEvidenceMonitor service must be provided');
  const sid = payload.sessionId;
  assert.ok(typeof sid === 'string' && sid.length, 'payload must carry sessionId');
  const snap = getter(sid);
  assert.equal(snap.cachedAnswer, 'The proposed final answer is 42');
  assert.equal(snap.unupdatedTurns, 0);
  assert.equal(snap.terminated, false);
}
