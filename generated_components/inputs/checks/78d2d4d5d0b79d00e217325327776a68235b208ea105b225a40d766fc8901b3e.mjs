export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    const uniq = 'chk-rt-' + (Date.now ? (typeof Date.now === 'function' ? Date.now() : Math.floor(Math.random() * 1e9)) : Math.floor(Math.random() * 1e9)) + '-' + Math.floor(Math.random() * 1e9);
    const toolName = 'medFbSubmitGate';
    const created = await ctx.agents.create({ sessionId: 'sess-' + uniq });
    const agent = created.agent;
    assert.ok(agent, 'ctx.agents.create 未返回 agent');

    try {
      // 1) 工具定义已注册到真实宿主
      const defs = await ctx.tools.definitions();
      const names = (Array.isArray(defs) ? defs : []).map(d => d && d.name);
      assert.ok(typeof names.indexOf === 'function' && names.indexOf(toolName) >= 0, '工具未注册: ' + toolName);

      // 2) 自有服务可查
      const svc = ctx.reflect.get('medFeedbackSvc');
      assert.ok(svc && typeof svc.getState === 'function', 'medFeedbackSvc 未提供');

      // 3) 正常有效输入路径：无候选、无单元格的初次答案应被放行
      const callId1 = 'tc1-' + uniq;
      const batch1 = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId1, name: toolName, arguments: JSON.stringify({ answer: '初次答案 baseline', reportNumerics: [] }) }],
        signal: new AbortController().signal,
        agent,
      });
      const hit1 = batch1.results.find(r => r.callId === callId1);
      assert.ok(hit1, 'batch1 未返回对应 callId');
      const item1 = hit1.result;
      assert.equal(item1.isError, false, item1.error && item1.error.message);
      assert.equal(item1.value.passed, true, '空覆盖空候选应直接通过');
      assert.equal(item1.value.accepted, true);
      assert.equal(item1.value.round, 0);

      // 4) 边界/拒绝路径：注册未决候选后提交，应被退回并注入含“未决/退回”的纠偏反馈
      const callId2 = 'tc2-' + uniq;
      const batch2 = await ctx.tools.execute({
        calls: [{
          type: 'tool-call', id: callId2, name: toolName,
          arguments: JSON.stringify({
            answer: '答案含可疑结构',
            candidates: [{ id: 'cand-' + uniq, label: '可疑肺结节', prior: 0.5 }],
            submitPayload: { reportNumerics: [] },
          }),
        }],
        signal: new AbortController().signal,
        agent,
      });
      const hit2 = batch2.results.find(r => r.callId === callId2);
      assert.ok(hit2, 'batch2 未返回对应 callId');
      const item2 = hit2.result;
      assert.equal(item2.isError, false, item2.error && item2.error.message);
      // 业务级拒绝：passed=false，而非协议级 isError
      assert.equal(item2.value.passed, false, '候选未决时答案不应通过');
      assert.equal(item2.value.accepted, false, '默认 onFail=reject 应退回');
      const fb2 = String(item2.value.feedback || '');
      assert.ok(fb2.length > 0, '未注入纠偏反馈');
      assert.ok(fb2.indexOf('未决') >= 0, '反馈未指出候选未决');
      assert.ok(fb2.indexOf('退回') >= 0 || fb2.indexOf('重新提交') >= 0, '反馈未包含退回/重新提交指令');
      assert.ok(item2.value.round === 1, '验证轮次应为1');

      // 5) 系统提示注入：反馈应通过带前缀 section 进入 assemble
      const assembled = await ctx.systemPrompt.assemble({});
      const parts = [];
      if (assembled && Array.isArray(assembled.sections)) {
        for (const s of assembled.sections) {
          if (typeof s === 'string') parts.push(s);
          else if (s && typeof s.text === 'string') parts.push(s.text);
        }
      }
      if (assembled && Array.isArray(assembled.contexts)) {
        for (const c of assembled.contexts) {
          if (c && typeof c.text === 'string') parts.push(c.text);
          else if (typeof c === 'string') parts.push(c);
        }
      }
      const joined = parts.join('\n');
      assert.ok(joined.indexOf('未决') >= 0 || joined.indexOf('退回') >= 0, 'systemPrompt 未注入纠偏反馈');

      // 6) 状态服务可读：当前会话状态已记录候选与轮次
      const stNow = svc.getState('sess-' + uniq);
      assert.ok(stNow, '服务未能读取当前会话状态');
      assert.ok(Object.keys(stNow.candidates || {}).length >= 1, '状态未记录候选');
      assert.ok(stNow.round >= 1, '状态未记录验证轮次');
    } finally {
      // 资源释放：清理自有服务状态（若支持）
      const svc2 = ctx.reflect.get('medFeedbackSvc');
      if (svc2 && typeof svc2.reset === 'function') svc2.reset('sess-' + uniq);
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    const t = raw.filter(p => p && p.type === 'text').map(p => p.text).join('');
    try { return JSON.parse(t); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    const t = raw.content.filter(p => p && p.type === 'text').map(p => p.text).join('');
    try { return JSON.parse(t); } catch { return raw; }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'evaluationFeedback') {
    const toolName = 'medFbSubmitGate';
    let phase = 0;
    let seenSessionId = null;

    const result = await runTask({
      prompt: '请在医学影像任务中提交一次答案，并内含一个待验证候选，然后等待校验反馈。',
      before: async (agent) => {
        seenSessionId = agent && agent.sessionId ? String(agent.sessionId) : null;
      },
      after: async (agent) => {
        if (!seenSessionId) seenSessionId = agent && agent.sessionId ? String(agent.sessionId) : null;
      },
      responses: [
        {
          tool: toolName,
          arguments: {
            answer: '提交答案：左上肺可疑结节',
            candidates: [{ id: 'cand-int-1', label: '可疑肺结节', prior: 0.5 }],
            submitPayload: { reportNumerics: [] },
          },
        },
        '简短完成确认',
      ],
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask 未返回 requests');
    assert.ok(result.requests.length >= 2, '工具调用后应再有完成请求');

    const call = result.events.find(e => e.type === 'tool/call' && e.data && e.data.name === toolName);
    assert.ok(call && call.data && call.data.callId, '未找到工具调用事件');

    const message = result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, '未按 callId 关联到工具结果');
    assert.notEqual(message.isError, true, '工具调用协议级报错');

    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', '工具结果无法解码');
    assert.equal(payload.passed, false, '未决候选提交应被拒绝');
    assert.equal(payload.accepted, false, '默认应退回修订');
    assert.ok(typeof payload.feedback === 'string' && payload.feedback.length > 0, '未返回纠偏反馈');
    assert.ok(payload.feedback.indexOf('未决') >= 0, '反馈未指出候选未决');

    // 验证机制在真实回合中确实生效：后续请求的 message 中应能看到纠偏反馈注入
    const laterReq = result.requests[1];
    const laterMsg = laterReq && Array.isArray(laterReq.messages) ? laterReq.messages : [];
    const joined = laterMsg.map(m => {
      if (!m) return '';
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) return m.content.map(p => (p && p.text ? p.text : '')).join('');
      return '';
    }).join('\n');
    assert.ok(joined.indexOf('未决') >= 0 || joined.indexOf('退回') >= 0, '后续请求未注入纠偏反馈指令');

    // 读取自有服务状态，确认事件监听与状态写入在真实回合生效
    const svc = ctx.reflect.get('medFeedbackSvc');
    if (svc && typeof svc.getState === 'function' && seenSessionId) {
      const st = svc.getState(seenSessionId);
      if (st) {
        assert.ok(Object.keys(st.candidates || {}).length >= 1, '真实回合状态未登记候选');
        assert.ok(st.round >= 1 || st.pendingFeedback, '真实回合状态未记录验证进度');
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
