export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    // 读取插件注册的真实服务（indexMjs 显式 ctx.provide('dsh-retro-sum', ...)）
    const store = ctx.reflect.get('dsh-retro-sum');
    assert.ok(store, 'dsh-retro-sum service should be registered');
    assert.ok(typeof store.observeStep === 'function', 'observeStep should be exposed');
    assert.ok(typeof store.getPromptView === 'function', 'getPromptView should be exposed');
    assert.ok(store.states instanceof Map, 'states map should be exposed');
    assert.ok(store.names && store.names.name === 'dsh-retro-sum-section', 'section name should be registered');

    const sid = 'rc-' + Date.now();
    const w = store.windowSize;
    assert.ok(Number.isNumber(w) && w >= 1, 'windowSize should be positive');

    try {
      // 1) 正常路径：未达窗口步不触发，达到 w*j 步( j≡0 mod w )触发回溯摘要
      const before = JSON.stringify((await ctx.systemPrompt.assemble({})).sections);

      let last = null;
      for (let i = 1; i <= w * 2; i++) {
        last = store.observeStep(sid, ['a' + i, 'o' + i], { prompt: 'Q-' + sid });
        if (i % w !== 0) {
          assert.equal(last.triggered, false, 'should not trigger at step ' + i);
          assert.equal(last.state.history.length, i, 'history should increment by 1');
        } else {
          assert.equal(last.triggered, true, 'should trigger at step ' + i);
          assert.equal(last.step, i, 'step should equal j');
          assert.equal(last.state.history.length, i, 'full history preserved');
          assert.ok(last.within === true, 'within threshold should be true for small history');
          // 回溯划分：Hrec 为最近 w 对，Hdist 为其余
          assert.equal(last.Hrec.length, w, 'Hrec should have w pairs');
          assert.equal(last.Hdist.length, i - w, 'Hdist should have i - w pairs');
          assert.ok(String(last.summary).length > 0, 'summary should be non-empty');
        }
      }

      // 2) 摘要替换与上下文重建
      const s1 = store.states.get(sid);
      assert.ok(s1 && s1.history.length === w * 2, 'state should hold complete history');
      assert.ok(s1.summary && s1.summary.includes('Rec:'), 'latest summary should include Hrec');
      assert.ok(s1.view.includes('[SUMMARY]') && s1.view.includes('[PAIR]'), 'view should contain summary and raw pairs');

      const after = JSON.stringify((await ctx.systemPrompt.assemble({})).sections);
      assert.ok(after !== before, 'assemble should reflect updated state');

      // 3) 边界/拒绝路径：窗口内新会话时摘要为空，且上下文不超过阈值
      const emptySid = 'rc-empty-' + Date.now();
      const s0 = store.getPromptView(emptySid);
      assert.equal(typeof s0, 'string', 'prompt view should be string');
      assert.equal(s0, '', 'empty session view should be empty string');
      assert.ok(store.states.get(emptySid) === undefined || store.states.get(emptySid).history.length === 0, 'empty session should have no history');

      // 4) 大阈值边界：超阈值时 within 为 false
      const lngSid = 'rc-long-' + Date.now();
      const big = 'x'.repeat(store.threshold + 64);
      const rlong = store.observeStep(lngSid, ['a', big], { prompt: 'Q' });
      assert.equal(rlong.within, false, 'oversized view should be marked not within window');
      assert.ok(rlong.view.length > store.threshold, 'view length should exceed threshold');
    } finally {
      store.states.delete(sid);
      store.states.delete('rc-empty-' + Date.now());
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const store = ctx.reflect.get('dsh-retro-sum');
    assert.ok(store, 'dsh-retro-sum service should be registered');

    // 未注册工具的纯机制角色：使用单条响应，检查上下文注入与回合进行
    const result = await runTask({
      prompt: 'Run a short multi-step session.',
      responses: ['Done.']
    });
    assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'should have at least one request');

    // 上下文视角：section 注入文本在现存请求或 assemble 中可见
    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(Array.isArray(assembled.sections), 'assemble should return sections');
    const hasSection = assembled.sections.some(s => JSON.stringify(s).includes('dsh-retro-sum-section'));
    assert.ok(hasSection, 'retro-sum section should be part of assembled sections');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
