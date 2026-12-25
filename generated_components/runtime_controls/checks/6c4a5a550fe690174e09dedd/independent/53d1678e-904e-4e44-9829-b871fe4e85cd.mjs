export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  // 1. 工具注册：真实工具名与输入 schema
  const defs = await ctx.tools.definitions();
  const def = defs.find(d => d.name === 'vital-trace-step-report');
  assert.ok(def, 'tool vital-trace-step-report must be registered');
  assert.equal(def.name, 'vital-trace-step-report');

  // 2. 正常路径：审计 PASS，should 不重路由、不回退、deltas 有界
  const okCallId = 'vt-check-ok-' + Math.random().toString(36).slice(2);
  const okBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: okCallId,
      name: 'vital-trace-step-report',
      arguments: JSON.stringify({
        auditOutcome: 'PASS',
        issueTags: [],
        deltas: { hemo: 2, resp: -1, renal: 0, meta: 1, infla: 1 },
        risk: {
          vaso: { conditionProb: 0.61, protocolSupported: true },
          resp: { conditionProb: 0.42, protocolSupported: true },
          renal: { conditionProb: 0.13, protocolSupported: true },
          det: { conditionProb: 0.77, protocolSupported: true },
        },
      }),
    }],
    signal: new AbortController().signal,
  });
  const okHit = okBatch.results.find(r => r.callId === okCallId);
  assert.ok(okHit);
  const okItem = okHit.result;
  assert.equal(okItem.isError, false, okItem.error?.message);

  // 独立推导：PASS -> 不触发重路由/回退，失败计数归零；St 初值全 0 + delta 后限幅 [0,5]
  const okVal = okItem.value;
  assert.equal(okVal.outcome, 'PASS');
  assert.equal(okVal.consecutiveFailures, 0);
  assert.equal(okVal.fallback, false);
  assert.equal(okVal.patientState.hemo, 2);
  assert.equal(okVal.patientState.resp, 0);
  assert.equal(okVal.patientState.meta, 1);
  assert.equal(okVal.patientState.infla, 1);
  assert.equal(okVal.risk.vaso.protocolSupported, true);
  assert.equal(okVal.risk.vaso.conditionProb, 0.61);

  // 3. 边界路径：连续两次审计 FAIL -> 第二次进入保守回退，非协议支持风险被限制
  const fail1Id = 'vt-check-fail1-' + Math.random().toString(36).slice(2);
  const fail2Id = 'vt-check-fail2-' + Math.random().toString(36).slice(2);
  const failBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: fail1Id,
        name: 'vital-trace-step-report',
        arguments: JSON.stringify({
          auditOutcome: 'FAIL',
          issueTags: ['unsupported_prediction'],
          deltas: { hemo: 1 },
          risk: { vaso: { conditionProb: 0.9, protocolSupported: false } },
        }),
      },
      {
        type: 'tool-call',
        id: fail2Id,
        name: 'vital-trace-step-report',
        arguments: JSON.stringify({
          auditOutcome: 'FAIL',
          issueTags: ['protocol_contradiction'],
          deltas: { hemo: 2 },
          risk: {
            vaso: { conditionProb: 0.88, protocolSupported: false },
            resp: { conditionProb: 0.8, protocolSupported: true },
          },
        }),
      },
    ],
    signal: new AbortController().signal,
  });
  const fail1Hit = failBatch.results.find(r => r.callId === fail1Id);
  const fail2Hit = failBatch.results.find(r => r.callId === fail2Id);
  assert.ok(fail1Hit);
  assert.ok(fail2Hit);
  assert.equal(fail1Hit.result.isError, false, fail1Hit.result.error?.message);
  assert.equal(fail2Hit.result.isError, false, fail2Hit.result.error?.message);

  // 独立推导：第 1 次 FAIL -> 计数 1、无回退；第 2 次连续 FAIL -> 计数 2、触发保守回退，
  // 非协议支持的风险应被限制（protocolSupported=false 且带回退标记）
  const f1 = fail1Hit.result.value;
  assert.equal(f1.outcome, 'FAIL');
  assert.equal(f1.consecutiveFailures, 1);
  assert.equal(f1.fallback, false);
  assert.ok(Array.isArray(f1.suggestions) && f1.suggestions.includes('re-route'));
  assert.ok(f1.suggestions.includes('re-sample'));

  const f2 = fail2Hit.result.value;
  assert.equal(f2.outcome, 'FAIL');
  assert.equal(f2.consecutiveFailures, 2);
  assert.equal(f2.fallback, true);
  assert.equal(f2.patientState.hemo, 3);
  assert.equal(f2.risk.vasp.protocolSupported, false);
  assert.equal(f2.risk.vaso.fallbackRestricted, true);
  assert.equal(f2.risk.resp.protocolSupported, true);
  assert.equal(f2.risk.resp.conditionProb, 0.8);

  // 4. 非法参数路径：缺少必填 auditOutcome 应返回协议级 isError
  const badId = 'vt-check-bad-' + Math.random().toString(36).slice(2);
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badId,
      name: 'vital-trace-step-report',
      arguments: JSON.stringify({ issueTags: ['missing'] }),
    }],
    signal: new AbortController().signal,
  });
  const badHit = badBatch.results.find(r => r.callId === badId);
  assert.ok(badHit);
  assert.equal(badHit.result.isError, true);
  assert.ok(badHit.result.error);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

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

  // 真实回合：Agent 调用 v1tal-trace-step-report 上报审计 FAIL，检查工具结果与编排反馈
  const result = await runTask({
    prompt: '在睡眠强化治疗窗口中推进 Vital Trace 推理步骤，并调用 vital-trace-step-report 上报本步审计结果。',
    responses: [
      {
        tool: 'vital-trace-step-report',
        arguments: {
          auditOutcome: 'FAIL',
          issueTags: ['unsupported_prediction'],
          deltas: { hemo: 1, renal: 1 },
          risk: {
            vaso: { conditionProb: 0.83, protocolSupported: false },
            resp: { conditionProb: 0.64, protocolSupported: true },
          },
        },
      },
      '本步 Vital Trace 审计结果已上报。',
    ],
  });

  assert.ok(Array.isArray(result.requests) && result.requests.length >= 2);

  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'vital-trace-step-report');
  assert.ok(call?.data?.callId);
  const message = result.events.find(
    e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message);
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  // 独立推导：单次 FAIL -> 计数 1、不触发回退，St 维度每项更新为 1
  assert.equal(payload.outcome, 'FAIL');
  assert.equal(payload.consecutiveFailures, 1);
  assert.equal(payload.fallback, false);
  assert.equal(payload.patientState.hemo, 1);
  assert.equal(payload.patientState.renal, 1);
  assert.equal(payload.risk.vaso.protocolSupported, false);
  assert.equal(payload.risk.resp.protocolSupported, true);
}
