export async function runtimeCheck(ctx, assert, { role }) {
  const service = ctx.reflect.get('discussionRoundLimitStop');
  assert.ok(service, 'discussionRoundLimitStop 服务未注册');
  for (const m of ['configureSession', 'attachAgent', 'reportDeclines', 'handleRoundEnd', 'getState', 'releaseSession']) {
    assert.equal(typeof service[m], 'function', '缺少方法: ' + m);
  }

  const uid = globalThis.crypto.randomUUID();
  const sidStop = 'drls-stop-' + uid;
  const sidDecline = 'drls-decline-' + uid;
  const sidOff = 'drls-off-' + uid;
  const sidMissing = 'drls-missing-' + uid;
  const sidNoResp = 'drls-noresp-' + uid;
  const created = [];
  try {
    // 1. m 由会话配置显式给出；未达 m 且非全体不再贡献 -> 继续；达到 m -> 终止
    service.configureSession(sidStop, { maxRounds: 2, enabled: true });
    service.reportDeclines(sidStop, [false, false]);
    const first = service.handleRoundEnd(sidStop, { roundCount: 1 });
    assert.equal(first.stop, false, '第1轮未达上限且无人退出，应继续');
    assert.equal(first.continue, true);
    assert.equal(first.reason, 'continue');
    assert.equal(first.allDeclined, false);
    assert.equal(service.getState(sidStop).stopped, false);

    service.reportDeclines(sidStop, [false, true]);
    const second = service.handleRoundEnd(sidStop, { roundCount: 2 });
    assert.equal(second.stop, true, '达到最大轮数 m 应终止');
    assert.equal(second.reason, 'max-rounds');
    assert.equal(service.getState(sidStop).stopped, true);

    // 终止后再次结束事件不应回到继续，且追加的后续调用不得触发 cancel
    const again = service.handleRoundEnd(sidStop, { roundCount: 2 });
    assert.equal(again.stop, true);
    assert.equal(again.reason, 'already-stopped');

    // 2. 全体不再贡献（roundCount < m）-> 终止
    service.configureSession(sidDecline, { maxRounds: 5, enabled: true });
    service.reportDeclines(sidDecline, [true, true, true]);
    const declined = service.handleRoundEnd(sidDecline, { roundCount: 1 });
    assert.equal(declined.stop, true, '全体专家均不再贡献应终止');
    assert.equal(declined.reason, 'all-declined');
    assert.equal(declined.allDeclined, true);
    assert.equal(service.getState(sidDecline).stopped, true);

    // 3. 停用：即便达到 m 或全体不再贡献也继续（负对照）
    service.configureSession(sidOff, { maxRounds: 2, enabled: false });
    service.reportDeclines(sidOff, [true, true]);
    const off = service.handleRoundEnd(sidOff, { roundCount: 2 });
    assert.equal(off.stop, false, '停用后即使满足条件也应继续');
    assert.equal(off.continue, true);
    assert.equal(off.reason, 'disabled');
    assert.equal(service.getState(sidOff).stopped, false);

    // 4. 显式 maxRounds 缺失（服务/函数不再补默认值）：只有函数层可用，服务层应按缺失处理
    // 服务层未配置 maxRounds 时，disabled 仍继续；启用时无 m 不可臆造默认值而终止
    service.configureSession(sidMissing, { enabled: false });
    service.reportDeclines(sidMissing, [true]);
    const missingOff = service.handleRoundEnd(sidMissing, { roundCount: 1 });
    assert.equal(missingOff.stop, false, '未配置 m 且停用不应终止');

    service.configureSession(sidMissing, { enabled: true });
    const missingOn = service.handleRoundEnd(sidMissing, { roundCount: 1 });
    assert.equal(missingOn.stop, null, '缺少 m 时应报告缺失且不执行终止');
    assert.equal(missingOn.reason, 'config-missing');
    assert.equal(missingOn.error, '缺少配置: maxRounds');
    assert.equal(service.getState(sidMissing).stopped, false);

    // 5. attached 的 Agent 在终止时确实收到 cancel（观察接收端动作）
    service.configureSession(sidNoResp, { maxRounds: 1, enabled: true });
    let cancelCalls = 0;
    const fakeAgent = { id: sidNoResp, cancel() { cancelCalls += 1; } };
    service.attachAgent(fakeAgent);
    const stopAt = service.handleRoundEnd(sidNoResp, { roundCount: 1 });
    assert.equal(stopAt.stop, true);
    assert.equal(cancelCalls, 1, '终止时应对已关联 Agent 调用一次 cancel');

    // 6. 边界/非法输入：负数轮次、非布尔 declines 应抛出
    assert.throws(() => service.handleRoundEnd(sidStop, { roundCount: -1 }), /roundCount/);
    assert.throws(() => service.reportDeclines(sidDecline, ['yes']), /declines/);
    assert.throws(() => service.handleRoundEnd('drls-unknown-' + uid, { roundCount: 1 }), /会话/);
  } finally {
    service.releaseSession(sidStop);
    service.releaseSession(sidDecline);
    service.releaseSession(sidOff);
    service.releaseSession(sidMissing);
    service.releaseSession(sidNoResp);
    for (const c of created) {
      if (c && typeof c.dispose === 'function') await c.dispose();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  const service = ctx.reflect.get('discussionRoundLimitStop');
  assert.ok(service, 'discussionRoundLimitStop 服务未注册');
  assert.equal(typeof runTask, 'function', 'runTask 不可用');
  const ids = [];
  async function runScenario(options, declines, prompt, responses) {
    let id = null;
    let cancelCalls = 0;
    let observedCancelCalls = 0;
    const followupMessages = [];
    let observedFollowupTexts = [];
    let snapshot = null;
    const result = await runTask({
      prompt,
      responses,
      before(agent) {
        id = agent.id;
        ids.push(id);
        service.configureSession(id, options);
        service.reportDeclines(id, declines);
        service.attachAgent(agent, options);
        const originalCancel = agent.cancel.bind(agent);
        agent.cancel = (...args) => {
          cancelCalls += 1;
          return originalCancel(...args);
        };
        const originalFollowup = agent.followup.bind(agent);
        agent.followup = (message, ...args) => {
          followupMessages.push({ id: message?.id, text: message?.content?.[0]?.text ?? null });
          return originalFollowup(message, ...args);
        };
      },
      after(agent, completed) {
        observedCancelCalls = cancelCalls;
        observedFollowupTexts = followupMessages
          .filter((message) => message.id !== completed.initialMessageId)
          .map((message) => message.text);
        snapshot = service.getState(id);
      }
    });
    return { id, cancelCount: observedCancelCalls, followupTexts: observedFollowupTexts, snapshot, result };
  }

  const one = ['讨论完成。'];
  const two = ['第一轮完成。', '第二轮完成。'];
  const scenarios = [
    { name: 'continue', options: { maxRounds: 3, enabled: true, autoContinue: true, maxAutoRounds: 1, continuePrompt: '继续讨论第{round}轮' }, declines: [true, false], responses: two, requests: 2, cancel: 0, stop: false, stopped: false, roundCount: 2, reason: 'continue', followupText: '继续讨论第2轮' },
    { name: 'max-rounds', options: { maxRounds: 1, enabled: true, autoContinue: true, maxAutoRounds: 1, continuePrompt: '继续讨论第{round}轮' }, declines: [false, false], responses: one, requests: 1, cancel: 1, stop: true, stopped: true, roundCount: 1, reason: 'max-rounds', followupText: null },
    { name: 'all-declined', options: { maxRounds: 5, enabled: true, autoContinue: true, maxAutoRounds: 1, continuePrompt: '继续讨论第{round}轮' }, declines: [true, true], responses: one, requests: 1, cancel: 1, stop: true, stopped: true, roundCount: 1, reason: 'all-declined', followupText: null },
    { name: 'disabled', options: { maxRounds: 1, enabled: false, autoContinue: true, maxAutoRounds: 1, continuePrompt: '继续讨论第{round}轮' }, declines: [true, true], responses: two, requests: 2, cancel: 0, stop: false, stopped: false, roundCount: 2, reason: 'disabled', followupText: '继续讨论第2轮' }
  ];
  try {
    for (const scenario of scenarios) {
      const outcome = await runScenario(scenario.options, scenario.declines, '请按轮次简短确认。', scenario.responses);
      assert.ok(outcome.id, '真实 Agent 应已关联会话');
      assert.equal(outcome.result.requests.length, scenario.requests, scenario.name + ': 模型请求数');
      assert.equal(outcome.cancelCount, scenario.cancel, scenario.name + ': Agent cancel 调用次数');
      if (scenario.followupText === null) {
        assert.equal(outcome.followupTexts.length, 0, scenario.name + ': 终止后不得入队下一轮讨论，控制权交回宿主进入核验');
      } else {
        assert.equal(outcome.followupTexts.length, 1, scenario.name + ': 应入队一轮后续讨论');
        assert.equal(outcome.followupTexts[0], scenario.followupText, scenario.name + ': 下一轮讨论提示词');
      }
      assert.ok(outcome.snapshot, '会话状态应已注册');
      assert.equal(outcome.snapshot.stopped, scenario.stopped, scenario.name + ': stopped');
      assert.equal(outcome.snapshot.roundCount, scenario.roundCount, scenario.name + ': roundCount');
      assert.equal(outcome.snapshot.lastDecision.stop, scenario.stop, scenario.name + ': 决策 stop');
      assert.equal(outcome.snapshot.lastDecision.continue, !scenario.stop, scenario.name + ': 决策 continue');
      assert.equal(outcome.snapshot.lastDecision.reason, scenario.reason, scenario.name + ': 决策原因');
      assert.ok(Array.isArray(outcome.result.events) && outcome.result.events.some((e) => e.type === 'turn/end'), scenario.name + ': turn/end');
    }
  } finally {
    for (const id of ids) {
      service.releaseSession(id);
    }
  }
}
