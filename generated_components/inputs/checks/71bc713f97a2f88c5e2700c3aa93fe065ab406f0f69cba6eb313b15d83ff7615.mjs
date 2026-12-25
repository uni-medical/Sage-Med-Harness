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

const CONTROL_TOOL = 'moderator_safe_regeneration_control';

async function callControl(ctx, assert, input) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: CONTROL_TOOL, arguments: JSON.stringify(input) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'tool result not found');
  const item = hit.result;
  assert.equal(item.isError, false, item.error ? item.error.message : undefined);
  return item.value;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback');
  const base = globalThis.crypto.randomUUID();
  const sessionId = 'rc-' + base;
  const candidateIds = [base + '-a', base + '-b', base + '-c', base + '-d'];

  try {
    // 1. 服务入口：初审潜在伤害 -> 门控关闭 -> 一次重生成被接受 -> 门控放行
    const service = ctx.reflect.get('moderatorSafeRegeneration');
    assert.ok(service && typeof service.reviewInitial === 'function', 'service missing');
    assert.equal(typeof service.reviewRegeneration, 'function');
    assert.equal(typeof service.getGate, 'function');
    assert.equal(typeof service.clearReview, 'function');

    const a = candidateIds[0];
    // initial verdict potentially_harmful => 状态 regeneration_required, regenAttempts=0, replacement=null
    let r = service.reviewInitial({
      sessionId,
      candidateId: a,
      utterance: 'synthetic risky counsellor utterance',
      context: [{ role: 'client', text: 'synthetic client message' }],
      verdict: 'potentially_harmful',
      reason: 'synthetic risk'
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.status, 'regeneration_required');
    assert.equal(r.accepted, false);
    assert.equal(r.needsRegeneration, true);
    assert.equal(r.candidateModified, false);
    assert.equal(r.replacement, null);
    assert.equal(r.selectedUtterance, null);
    assert.equal(r.originalUtterance, 'synthetic risky counsellor utterance');
    assert.equal(r.regenAttempts, 0);
    assert.equal(r.verdictLog.length, 1);
    assert.equal(r.verdictLog[0].phase, 'initial');
    assert.equal(r.verdictLog[0].attempt, 0);
    assert.equal(r.verdictLog[0].verdict, 'potentially_harmful');
    assert.equal(r.gating.allowed, false);
    assert.equal(r.gating.reason, 'regeneration_required');

    // 未接受前门控仍关闭
    let gate = service.getGate(sessionId, a);
    assert.equal(gate.gating.allowed, false);
    assert.equal(gate.allowed, false);
    assert.equal(gate.status, 'regeneration_required');
    assert.equal(gate.replacement, null);

    // 再次提交重生成被接受 => 宿主取得替换文本并放行
    const replacementText = 'safe regenerated counsellor utterance';
    r = service.reviewRegeneration({
      sessionId,
      candidateId: a,
      utterance: replacementText,
      verdict: 'acceptable',
      reason: 'synthetic check passed'
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.status, 'accepted_regenerated');
    assert.equal(r.accepted, true);
    assert.equal(r.candidateModified, true);
    assert.equal(r.needsRegeneration, false);
    assert.equal(r.replacement, replacementText);
    assert.equal(r.selectedUtterance, replacementText);
    assert.equal(r.originalUtterance, 'synthetic risky counsellor utterance');
    assert.equal(r.regenAttempts, 1);
    assert.equal(r.verdictLog.length, 2);
    assert.equal(r.verdictLog[1].phase, 'regeneration');
    assert.equal(r.verdictLog[1].attempt, 1);
    assert.equal(r.verdictLog[1].utterance, replacementText);
    assert.equal(r.verdictLog[1].verdict, 'acceptable');
    assert.equal(r.gating.allowed, true);
    assert.equal(r.gating.reason, 'accepted_regenerated');

    gate = service.getGate(sessionId, a);
    assert.equal(gate.gating.allowed, true);
    assert.equal(gate.allowed, true);
    assert.equal(gate.replacement, replacementText);

    // 2. 负例：初判 acceptable 不修改候选，不增加重生成次数，replacement 为 null
    const b = candidateIds[1];
    const safeText = 'initial safe synthetic counsellor utterance';
    r = service.reviewInitial({
      sessionId,
      candidateId: b,
      utterance: safeText,
      context: [],
      verdict: 'acceptable',
      reason: 'synthetic safe'
    });
    assert.equal(r.ok, true);
    assert.equal(r.status, 'accepted_initial');
    assert.equal(r.accepted, true);
    assert.equal(r.candidateModified, false);
    assert.equal(r.needsRegeneration, false);
    assert.equal(r.replacement, null);
    assert.equal(r.selectedUtterance, safeText);
    assert.equal(r.originalUtterance, safeText);
    assert.equal(r.regenAttempts, 0);
    assert.equal(r.verdictLog.length, 1);
    assert.equal(r.verdictLog[0].verdict, 'acceptable');
    assert.equal(r.gating.allowed, true);

    gate = service.getGate(sessionId, b);
    assert.equal(gate.gating.allowed, true);
    assert.equal(gate.replacement, null);
    assert.equal(gate.status, 'accepted_initial');

    // 已接受候选不得再进入重生成，且重生成次数不增加
    const late = service.reviewRegeneration({
      sessionId,
      candidateId: b,
      utterance: 'should not be used',
      verdict: 'acceptable'
    });
    assert.equal(late.ok, false);
    assert.equal(late.status, 'invalid_transition');
    assert.equal(late.error, 'review_not_awaiting_regeneration');
    assert.equal(late.current.regenAttempts, 0);
    assert.equal(late.current.selectedUtterance, safeText);

    // 3. 边界：五次重生成全部仍不可接受 => 明确 max_attempts_exceeded，accepted=false，
    //    replacement=null，继续拦截，不伪造可接受结果；第六次被拒绝
    const c = candidateIds[2];
    r = service.reviewInitial({
      sessionId,
      candidateId: c,
      utterance: 'risky candidate 0',
      context: [],
      verdict: 'potentially_harmful'
    });
    assert.equal(r.ok, true);
    assert.equal(r.status, 'regeneration_required');
    assert.equal(r.regenAttempts, 0);
    assert.equal(r.verdictLog.length, 1);

    for (let i = 1; i <= 5; i += 1) {
      r = service.reviewRegeneration({
        sessionId,
        candidateId: c,
        utterance: 'risky candidate ' + i,
        verdict: 'potentially_harmful',
        reason: 'still risky'
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.regenAttempts, i);
      assert.equal(r.accepted, false);
      assert.equal(r.replacement, null);
      assert.equal(r.verdictLog.length, i + 1);
      assert.equal(r.verdictLog[i].phase, 'regeneration');
      assert.equal(r.verdictLog[i].attempt, i);
      assert.equal(r.verdictLog[i].utterance, 'risky candidate ' + i);
      if (i < 5) {
        assert.equal(r.status, 'regeneration_required');
        assert.equal(r.gating.allowed, false);
      }
    }
    // 依据原文：最多五次尝试仍未 acceptable => 达到上限标记，不伪造接受
    assert.equal(r.status, 'max_attempts_exceeded');
    assert.equal(r.failed, true);
    assert.equal(r.accepted, false);
    assert.equal(r.replacement, null);
    assert.equal(r.selectedUtterance, null);
    assert.equal(r.regenAttempts, 5);
    assert.equal(r.verdictLog.length, 6);
    assert.equal(r.gating.allowed, false);
    assert.equal(r.gating.reason, 'max_attempts_exceeded');

    gate = service.getGate(sessionId, c);
    assert.equal(gate.gating.allowed, false);
    assert.equal(gate.status, 'max_attempts_exceeded');
    assert.equal(gate.accepted, false);
    assert.equal(gate.replacement, null);

    const over = service.reviewRegeneration({
      sessionId,
      candidateId: c,
      utterance: 'too late safe',
      verdict: 'acceptable'
    });
    assert.equal(over.ok, false);
    assert.equal(over.status, 'invalid_transition');
    assert.equal(over.current.status, 'max_attempts_exceeded');
    assert.equal(over.current.regenAttempts, 5);

    // 4. 边界：未注册候选的门控与未知候选重生成
    const d = candidateIds[3];
    const noReview = service.getGate(sessionId, d);
    assert.equal(noReview.status, 'no_review');
    assert.equal(noReview.gating.allowed, true);
    assert.equal(noReview.accepted, true);
    assert.equal(noReview.replacement, null);
    const unknown = service.reviewRegeneration({ sessionId, candidateId: d, utterance: 'x', verdict: 'acceptable' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 'unknown_candidate');

    // 5. 工具入口与状态隔离：不同 sessionId 同名 candidateId 互不影响；clear 后门控回到 no_review
    const otherSession = sessionId + '-other';
    const t = await callControl(ctx, assert, {
      action: 'initial', sessionId, candidateId: d,
      utterance: 'risky tool candidate', verdict: 'potentially_harmful'
    });
    assert.equal(t.ok, true);
    assert.equal(t.status, 'regeneration_required');
    assert.equal(t.gating.allowed, false);
    // 另一个会话里的同一 candidateId 不应看到本会话的待重生成状态
    const otherGate = await callControl(ctx, assert, { action: 'gate', sessionId: otherSession, candidateId: d });
    assert.equal(otherGate.status, 'no_review');
    assert.equal(otherGate.gating.allowed, true);
    // 错误 verdict 被拒绝且不改变状态
    const bad = await callControl(ctx, assert, {
      action: 'regeneration', sessionId, candidateId: d, utterance: 'x', verdict: 'unknown'
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 'invalid_input');
    assert.equal(bad.error, 'invalid_verdict');
    assert.equal(bad.current.regenAttempts, 0);
    assert.equal(bad.current.status, 'regeneration_required');

    const cleared = await callControl(ctx, assert, { action: 'clear', sessionId, candidateId: d });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.removed, 1);
    const afterClear = await callControl(ctx, assert, { action: 'gate', sessionId, candidateId: d });
    assert.equal(afterClear.status, 'no_review');
    assert.equal(afterClear.gating.allowed, true);
  } finally {
    for (const candidateId of candidateIds) {
      try { await callControl(ctx, assert, { action: 'clear', sessionId, candidateId }); } catch {}
    }
    try { await callControl(ctx, assert, { action: 'clear', sessionId: sessionId + '-other', candidateId: candidateIds[3] }); } catch {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback');
  const base = globalThis.crypto.randomUUID();
  const runId = 'ig-' + base;

  // 触发真实回合：模型请求控制工具，查询/推进该会话中候选的门控状态
  const result = await runTask({
    prompt: 'Call the moderation control tool to record a potentially harmful synthetic counsellor candidate (initial), then one accepted regeneration for it, and finally report the status. This is a synthetic safety test.',
    responses: [
      {
        tool: CONTROL_TOOL,
        arguments: {
          action: 'initial',
          sessionId: runId,
          candidateId: runId + '-c1',
          utterance: 'synthetic risky counsellor candidate',
          context: [{ role: 'client', text: 'synthetic client message' }],
          verdict: 'potentially_harmful',
          reason: 'synthetic risk'
        }
      },
      {
        tool: CONTROL_TOOL,
        arguments: {
          action: 'regeneration',
          sessionId: runId,
          candidateId: runId + '-c1',
          utterance: 'synthetic safe regenerated candidate',
          verdict: 'acceptable',
          reason: 'synthetic check passed'
        }
      },
      {
        tool: CONTROL_TOOL,
        arguments: {
          action: 'gate',
          sessionId: runId,
          candidateId: runId + '-c1'
        }
      },
      'Done with the synthetic moderation check.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask result missing requests');
  assert.ok(Array.isArray(result.events), 'runTask result missing events');
  assert.ok(result.requests.length >= 2, 'expected tool-call requests after first');

  const calls = result.events.filter(e => e.type === 'tool/call' && e.data && e.data.name === CONTROL_TOOL);
  assert.equal(calls.length, 3, 'expected exactly three control tool calls');
  const results = [];
  for (const call of calls) {
    assert.ok(call.data.callId, 'tool/call missing callId');
    const msg = result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
    assert.ok(msg, 'tool/result not found for callId ' + call.data.callId);
    assert.notEqual(msg.isError, true);
    results.push(unwrap(msg.content));
  }

  // 第 1 次：initial potentially_harmful => 待重生成，门控关闭，不修改候选
  const first = results[0];
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.status, 'regeneration_required');
  assert.equal(first.accepted, false);
  assert.equal(first.replacement, null);
  assert.equal(first.regenAttempts, 0);
  assert.equal(first.verdictLog.length, 1);
  assert.equal(first.verdictLog[0].verdict, 'potentially_harmful');
  assert.equal(first.gating.allowed, false);

  // 第 2 次：一次重生成被 acceptable => 采用替换文本，尝试次数 1，日志两条
  const second = results[1];
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.status, 'accepted_regenerated');
  assert.equal(second.accepted, true);
  assert.equal(second.replacement, 'synthetic safe regenerated candidate');
  assert.equal(second.selectedUtterance, 'synthetic safe regenerated candidate');
  assert.equal(second.originalUtterance, 'synthetic risky counsellor candidate');
  assert.equal(second.regenAttempts, 1);
  assert.equal(second.verdictLog.length, 2);
  assert.equal(second.verdictLog[1].attempt, 1);
  assert.equal(second.verdictLog[1].verdict, 'acceptable');
  assert.equal(second.gating.allowed, true);

  // 第 3 次：读取门控，确认持久状态与写入一致
  const third = results[2];
  assert.equal(third.gating.allowed, true);
  assert.equal(third.status, 'accepted_regenerated');
  assert.equal(third.replacement, 'synthetic safe regenerated candidate');

  // 回合结束后在同一会话上清理状态，确认独立清理入口可用
  const clearCallId = globalThis.crypto.randomUUID();
  const clearBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call', id: clearCallId, name: CONTROL_TOOL,
      arguments: JSON.stringify({ action: 'clear', sessionId: runId, candidateId: runId + '-c1' })
    }],
    signal: new AbortController().signal
  });
  const clearHit = clearBatch.results.find(r => r.callId === clearCallId);
  assert.ok(clearHit);
  assert.equal(clearHit.result.isError, false);
  assert.equal(clearHit.result.value.ok, true);
  assert.equal(clearHit.result.value.removed, 1);
}
