export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const toolName = 'invalid-decision-fallback-gate';
    // 工具应已注册（只核名称存在，不依赖顺序）
    const defs = ctx.tools.definitions();
    const def = defs.find((d) => d && d.name === toolName);
    assert.ok(def, 'gate tool should be registered: ' + toolName);

    const suffix = globalThis.crypto.randomUUID();
    const stateWith = (overrides = {}) => ({
      yt: { sections: [], marker: suffix },
      Ft: null,
      At: null,
      rhoF: false,
      rhoA: false,
      Ct: [],
      nt: 1,
      rt: 0,
      bt: 10,
      ...overrides
    });
    const branchRules = [
      { when: { Ct: { op: 'nonEmpty' } }, fallback: 'select-best-candidate' },
      { when: { rhoF: { op: 'eq', value: false } }, fallback: 'continue-validation' },
      { when: { yt: { op: 'exists' } }, fallback: 'finalize-current-report' }
    ];
    const budgetPolicy = {
      maxToolCalls: 8,
      maxRevisionRounds: 2,
      minRemainingBudget: 1
    };

    const callGate = async (args) => {
      const callId = globalThis.crypto.randomUUID();
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify(args)
        }],
        signal: new AbortController().signal
      });
      const hit = batch.results.find((r) => r.callId === callId);
      assert.ok(hit, 'gate result should match callId');
      const item = hit.result;
      assert.ok(item, 'gate result item should be present');
      assert.equal(item.isError, false, item.error?.message);
      return item.value;
    };

    // 正常路径：合法动作满足预算 -> allowed，放行
    const allowed = await callGate({
      decision: { action: 'ua', reasoning: 'anatomy pass', certainty: 0.9 },
      state: stateWith(),
      fallbackRules: branchRules,
      budgetPolicy
    });
    assert.equal(allowed.gate, 'allowed');
    assert.equal(allowed.allowDecision, true);
    assert.equal(allowed.action, 'ua');
    assert.equal(allowed.fallback, null);
    assert.equal(allowed.reason, null);
    assert.deepEqual(allowed.configGaps, []);

    // 非法动作，Ct 非空 -> fallback select-best-candidate
    const invalidAction = await callGate({
      decision: { action: 'u_unknown', reasoning: 'bad action', certainty: 0.2 },
      state: stateWith({ Ct: [{ id: 'candidate-1' }] }),
      fallbackRules: branchRules,
      budgetPolicy
    });
    assert.equal(invalidAction.gate, 'fallback');
    assert.equal(invalidAction.allowDecision, false);
    assert.equal(invalidAction.reason, 'invalid-action');
    assert.equal(invalidAction.fallback, 'select-best-candidate');
    assert.deepEqual(invalidAction.configGaps, []);

    // 畸形 JSON，rhoF=false -> continue-validation
    const malformed = await callGate({
      decision: '{not-a-json-decision',
      state: stateWith(),
      fallbackRules: branchRules,
      budgetPolicy
    });
    assert.equal(malformed.gate, 'fallback');
    assert.equal(malformed.allowDecision, false);
    assert.equal(malformed.reason, 'malformed-json');
    assert.equal(malformed.fallback, 'continue-validation');

    // 预算违反（nt=8 >= maxToolCalls=8），rhoF=false -> continue-validation
    const budgetViolation = await callGate({
      decision: { action: 'uf', reasoning: 'findings pass', certainty: 0.7 },
      state: stateWith({ nt: 8 }),
      fallbackRules: branchRules,
      budgetPolicy
    });
    assert.equal(budgetViolation.gate, 'fallback');
    assert.equal(budgetViolation.allowDecision, false);
    assert.equal(budgetViolation.reason, 'budget-violation');
    assert.equal(budgetViolation.fallback, 'continue-validation');

    // 修订轮超限，仅 ur 受 maxRevisionRounds 约束
    const revisionAtLimit = await callGate({
      decision: { action: 'ur', reasoning: 'revise', certainty: 0.5 },
      state: stateWith({ rt: 2 }),
      fallbackRules: branchRules,
      budgetPolicy
    });
    assert.equal(revisionAtLimit.gate, 'fallback');
    assert.equal(revisionAtLimit.reason, 'budget-violation');

    // 剩余预算不足，bt=0 < minRemainingBudget=1
    const lowRemaining = await callGate({
      decision: { action: 'us', reasoning: 'select', certainty: 0.6 },
      state: stateWith({ bt: 0 }),
      fallbackRules: branchRules,
      budgetPolicy
    });
    assert.equal(lowRemaining.gate, 'fallback');
    assert.equal(lowRemaining.reason, 'budget-violation');

    // 动作成本超限，actionCosts 显式提供
    const costViolated = await callGate({
      decision: { action: 'uf', reasoning: 'findings pass', certainty: 0.7 },
      state: stateWith({ bt: 4 }),
      fallbackRules: branchRules,
      budgetPolicy: { actionCosts: { uf: 5 } }
    });
    assert.equal(costViolated.gate, 'fallback');
    assert.equal(costViolated.reason, 'budget-violation');

    // fail-closed：合法动作但缺预算策略 -> blocked + configGaps
    const missingBudget = await callGate({
      decision: { action: 'uf', reasoning: 'findings pass', certainty: 0.7 },
      state: stateWith(),
      fallback: 'finalize-current-report'
    });
    assert.equal(missingBudget.gate, 'blocked');
    assert.equal(missingBudget.allowDecision, false);
    assert.equal(missingBudget.fallback, null);
    assert.deepEqual(missingBudget.configGaps, ['budgetPolicy']);

    // fail-closed：非法决策但缺回退规则 -> blocked，不设默认分支
    const missingFallbackRule = await callGate({
      decision: '{malformed',
      state: stateWith(),
      budgetPolicy
    });
    assert.equal(missingFallbackRule.gate, 'blocked');
    assert.equal(missingFallbackRule.allowDecision, false);
    assert.equal(missingFallbackRule.fallback, null);
    assert.deepEqual(missingFallbackRule.configGaps, ['fallbackRules/fallback']);

    // 显式 fallback 字符串优先于状态规则
    const explicitFallback = await callGate({
      decision: '{malformed',
      state: stateWith({ Ct: [{ id: 'candidate-1' }] }),
      fallback: 'select-best-candidate',
      budgetPolicy
    });
    assert.equal(explicitFallback.gate, 'fallback');
    assert.equal(explicitFallback.allowDecision, false);
    assert.equal(explicitFallback.fallback, 'select-best-candidate');

    // 状态规则：rhoF=true 且 Ct 非空 -> select-best-candidate
    const selectedByState = await callGate({
      decision: '{broken',
      state: stateWith({ rhoF: true, Ct: [{ id: 'candidate-1' }] }),
      fallbackRules: branchRules,
      budgetPolicy
    });
    assert.equal(selectedByState.gate, 'fallback');
    assert.equal(selectedByState.allowDecision, false);
    assert.equal(selectedByState.fallback, 'select-best-candidate');

    // 状态规则：rhoF=true、yt 存在、Ct 空 -> finalize-current-report
    const finalizedByState = await callGate({
      decision: '{broken',
      state: stateWith({ rhoF: true, yt: { sections: [] }, Ct: [] }),
      fallbackRules: branchRules,
      budgetPolicy
    });
    assert.equal(finalizedByState.gate, 'fallback');
    assert.equal(finalizedByState.allowDecision, false);
    assert.equal(finalizedByState.fallback, 'finalize-current-report');
  } else {
    assert.fail('unexpected role: ' + role);
  }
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const toolName = 'invalid-decision-fallback-gate';
    const defs = ctx.tools.definitions();
    assert.ok(defs.find((d) => d && d.name === toolName), 'gate tool should be registered');

    const suffix = globalThis.crypto.randomUUID();
    const stateWith = (overrides = {}) => ({
      yt: { sections: [], marker: suffix },
      Ft: null,
      At: null,
      rhoF: false,
      rhoA: false,
      Ct: [],
      nt: 1,
      rt: 0,
      bt: 10,
      ...overrides
    });
    const branchRules = [
      { when: { Ct: { op: 'nonEmpty' } }, fallback: 'select-best-candidate' },
      { when: { rhoF: { op: 'eq', value: false } }, fallback: 'continue-validation' },
      { when: { yt: { op: 'exists' } }, fallback: 'finalize-current-report' }
    ];
    const budgetPolicy = {
      maxToolCalls: 8,
      maxRevisionRounds: 2,
      minRemainingBudget: 1
    };

    const result = await runTask({
      prompt: '请按 schema 调用游戏/门控工具 invalid-decision-fallback-gate，对决策做执行前校验：先调用一次合法决策得到放行结果，再调用一次畸形决策得到回退路径，最后给出简短完成确认。',
      responses: [
        {
          tool: toolName,
          arguments: {
            decision: { action: 'ua', reasoning: 'anatomy pass', certainty: 0.9 },
            state: stateWith(),
            fallbackRules: branchRules,
            budgetPolicy
          }
        },
        {
          tool: toolName,
          arguments: {
            decision: '{not-a-json-decision',
            state: stateWith(),
            fallbackRules: branchRules,
            budgetPolicy
          }
        },
        '简短完成确认'
      ]
    });
    assert.ok(result.requests.length >= 2, 'expect at least 2 model requests');

    const calls = result.events.filter((e) => e.type === 'tool/call' && e.data.name === toolName);
    assert.ok(calls.length >= 2, 'expect 2 gate tool calls');
    const findings = [];
    for (const call of calls) {
      assert.ok(call?.data?.callId);
      const message = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
      assert.ok(message, 'tool result should match callId');
      assert.notEqual(message.isError, true);
      const payload = unwrap(message.content);
      findings.push(payload);
    }
    // 第一次调用：合法决策放行
    const allowed = findings[0];
    assert.equal(allowed.gate, 'allowed');
    assert.equal(allowed.allowDecision, true);
    assert.equal(allowed.action, 'ua');
    assert.equal(allowed.fallback, null);
    // 第二次调用：畸形 JSON 转回退，rhoF=false -> continue-validation
    const fallback = findings[1];
    assert.equal(fallback.gate, 'fallback');
    assert.equal(fallback.allowDecision, false);
    assert.equal(fallback.reason, 'malformed-json');
    assert.equal(fallback.fallback, 'continue-validation');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
