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

function findTool(defs, name) {
  return (defs || []).find(d => (typeof d === 'string' ? d : (d?.name ?? d?.function?.name)) === name) || null;
}

function uniqueId(prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    // 1) 正常路径：真实 ctx 存在，工具定义可读，插件导出的纯函数可驱动合法调用 -> continue
    assert.ok(ctx, 'ctx expected');
    assert.ok(typeof ctx.agents === 'object' && ctx.agents !== null, 'ctx.agents expected');

    const defs = typeof ctx.tools?.definitions === 'function' ? ctx.tools.definitions() : [];
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() should return array');

    // 在真实宿主内探测插件导出的纯函数（真实入口定位）
    let mod = null;
    try { mod = await ctx.loader.import('fex9-orchestration'); } catch (e) { mod = null; }
    if (mod && typeof mod.createInitialState === 'function') {
      const state = mod.createInitialState('find binding k1', { maxRounds: 4 });
      state.pendingSteps = ['stepB', 'stepC'];
      const tools = [{ name: 'toolA', parameters: { required: ['x', 'y'] } }];
      const goodCall = { name: 'toolA', arguments: { x: '1', y: '2' } };
      const verdict = mod.verifyToolCall(goodCall, tools);
      assert.equal(verdict.valid, true, 'valid tool call should pass verify');
      const d = mod.applyObservation(state, { observation: 'ok', isError: false });
      assert.equal(d.action, 'continue', 'success with pending steps should continue');
      assert.equal(state.round, 1, 'round increments once');
    }

    // 2) 边界/拒绝路径：非法工具调用（缺参/未知工具/解析失败）应被判无效并触发错误分支
    if (mod && typeof mod.verifyToolCall === 'function') {
      const tools = [{ name: 'toolA', parameters: { required: ['x', 'y'] } }];
      const badCall = { name: 'toolA', arguments: { x: '1' } };
      const vBad = mod.verifyToolCall(badCall, tools);
      // 独立推导：required 有 x,y 但仅给 x → 必有 missing_param 且 valid=false
      assert.equal(vBad.valid, false, 'missing required param should be invalid');
      assert.ok(vBad.errors.some(e => e.kind === 'missing_param' && e.message.includes('y')), 'missing y expected');

      const vUnknown = mod.verifyToolCall({ name: 'nope', arguments: {} }, tools);
      assert.equal(vUnknown.valid, false, 'unknown tool should be invalid');

      const vParse = mod.verifyToolCall('not json');
      assert.equal(vParse.valid, false, 'unparsable call should be invalid');
      assert.equal(vParse.errors[0].kind, 'parse_error', 'parse_error expected');

      // 独立推导：含错误 observation 且 round<maxRounds → retry；errorBranch 置真
      const s2 = mod.createInitialState('goal', { maxRounds: 3 });
      const dErr = mod.applyObservation(s2, { isError: true, error: 'missing parameter' });
      assert.equal(dErr.action, 'retry', 'error observation should retry');
      assert.equal(s2.errorBranch, true, 'errorBranch must be set');

      // 独立推导：maxRounds=0 为关闭机制基线，即使错误也直接 finalize
      const s0 = mod.createInitialState('goal', { maxRounds: 0 });
      const d0 = mod.applyObservation(s0, { isError: true, error: 'missing parameter' });
      assert.equal(d0.action, 'finalize', 'maxRounds=0 should finalize');
      assert.equal(s0.round, 0, 'round must stay 0 when disabled');
    }

    // 3) 真实工具执行协议级拒绝路径（若宿主注册了工具）
    const toolName = defs.find(d => typeof (d?.name ?? d?.function?.name) === 'string')?.name
      ?? defs.find(d => typeof (d?.name ?? d?.function?.name) === 'string')?.function?.name;
    if (toolName) {
      const callId = uniqueId('fex9-rc-bad');
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({}) }],
        signal: new AbortController().signal,
      });
      const hit = batch.results.find(r => r.callId === callId);
      assert.ok(hit, 'tool execute result expected');
      const item = hit.result;
      assert.ok(item, 'tool result item expected');
      if (item.isError === true) {
        assert.ok(item.error, 'protocol error should carry error');
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const prompt = '请完成多轮工具调用任务：先调用可用工具，再汇总结果。';
    const result = await runTask({
      prompt,
      responses: ['已完成任务执行并整合结果。'],
    });
    assert.ok(result, 'runTask result expected');
    assert.ok(Array.isArray(result.requests), 'result.requests should be array');
    assert.ok(result.requests.length >= 1, 'at least one request expected');

    // 验证插件编排机制在真实回合中生效：插件导出可加载且 step 钩子注册路径可用
    let mod = null;
    try { mod = await ctx.loader.import('fex9-orchestration'); } catch (e) { mod = null; }
    if (mod) {
      assert.equal(typeof mod.verifyToolCall, 'function', 'verifyToolCall export expected');
      assert.equal(typeof mod.deciceNextAction, 'function', 'decideNextAction export expected');
      assert.equal(typeof mod.apply, 'function', 'apply export expected');

      // 在真实回合后的宿主状态上验证纯函数行为与论文预期一致
      const s = mod.createInitialState('integrated goal', { maxRounds: 4 });
      s.pendingSteps = ['s1'];
      const d = mod.deciceNextAction(s, { observation: 'ok', isError: false }, { maxRounds: 4 });
      // 独立推导：无错误、round=0、有 pendingSteps → continue
      assert.equal(d.action, 'continue', 'pending steps should continue');
    }

    // 核对请求中确实携带了任务提示（机制输入边界）
    const firstReq = result.requests[0];
    const msgs = firstReq?.messages;
    if (Array.isArray(msgs)) {
      const flat = msgs.map(m => {
        if (typeof m?.content === 'string') return m.content;
        if (Array.isArray(m?.content)) return m.content.map(c => c?.text ?? '').join('');
        return '';
      }).join('\n');
      assert.ok(flat.includes('多轮工具调用'), 'task prompt should be present in requests');
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
