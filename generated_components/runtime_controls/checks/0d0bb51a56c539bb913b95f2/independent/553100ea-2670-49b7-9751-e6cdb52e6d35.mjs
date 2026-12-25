// checks.mjs — 独立 ESM 验收模块（无需 import，无外部依赖）
// 目标：熔断插件（orchestration 角色）。
// 验收依据来自 target_and_materials 的手算推导：
//   - RT-5 / C8.5.2：同一工具端点连续返回错误时，达到可配置阈值后熔断并停止重试。
//   - Table 4：熔断后重试次数 ≤1/min。
//   - 机制效果要求：计数达到阈值时观测到一次 halt/fallback 信号；关闭时永不熔断。

function genId(prefix) {
  const c = globalThis && globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return prefix + '-' + c.randomUUID();
  return prefix + '-' + Date.now() + '-' + Math.random();
}

function findHit(batch, callId) {
  if (!batch || !Array.isArray(batch.results)) return null;
  return batch.results.find(function (r) { return r && (r.callId === callId || r.id === callId); }) || null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  // 1) 服务可达：插件显式 ctx.provide('orchestrationBreaker', ...)
  const reflect = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('orchestrationBreaker') : null;
  assert.ok(reflect, 'orchestrationBreaker service should be provided');
  assert.ok(typeof reflect.status === 'function', 'status service should exist');
  assert.ok(typeof reflect.snapshot === 'function', 'snapshot service should exist');

  // 2) 工具已注册，注册名为 orchestration-breaker-status
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  assert.ok(defs.some(function (d) { return d && d.name === 'orchestration-breaker-status'; }),
    'orchestration-breaker-status tool registered');

  // 3) 正常有效输入路径：调用状态工具，返回正常业务对象
  const sid = genId('probe');
  const callId = genId('call');
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'orchestration-breaker-status', arguments: JSON.stringify({ sessionId: sid }) }],
    signal: new AbortController().signal
  });
  const hit = findHit(batch, callId);
  assert.ok(hit, 'status tool returned a result');
  const item = hit.result;
  assert.ok(item, 'hit.result should exist');
  assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : undefined);
  const value = item.value;
  assert.ok(value && typeof value === 'object', 'status tool value should be an object');
  assert.equal(value.sessionId, sid);
  assert.ok(typeof value.threshold === 'number' && value.threshold > 0, 'threshold must be positive');
  assert.ok(typeof value.enabled === 'boolean', 'enabled must be boolean');
  assert.ok(Array.isArray(value.events), 'events must be an array');
  assert.equal(value.halted, false, 'a fresh session should not be halted yet');

  // 4) 边界/拒绝路径：缺省 sessionId 回落到 default；非法阈值回落到默认 3（不抛错）
  const callId2 = genId('call');
  const batch2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId2, name: 'orchestration-breaker-status', arguments: JSON.stringify({}) }],
    signal: new AbortController().signal
  });
  const hit2 = findHit(batch2, callId2);
  assert.ok(hit2, 'status tool without sessionId returned a result');
  assert.equal(hit2.result.isError, false, hit2.result.error && hit2.result.error.message ? hit2.result.error.message : undefined);
  assert.equal(hit2.result.value.sessionId, 'default', 'missing sessionId falls back to default');

  // 5) 实质性机制效果检查：通过服务 observe 驱动连续失败，达到阈值后必须出现 halt/fallback。
  //    手算：阈值 thr，连续失败从 1 累到 thr；第 1..thr-1 次 allow，第 thr 次 halt（signal fallback）。
  //    只保留注册而去掉实际干预的实现会在此失败。
  const thr = value.threshold;
  assert.ok(Number.isFinite(thr) && thr >= 1, 'threshold must be an integer >= 1');
  const sid2 = genId('mech');
  const st0 = reflect.status(sid2);
  assert.equal(st0.halted, false, 'before any failure, session should not be halted');
  const failResults = [];
  for (let i = 0; i < thr; i += 1) {
    failResults.push(reflect.observe(sid2, 'runtime-step', 'runtime-tool', true));
  }
  // 前 thr-1 次放行
  for (let i = 0; i < thr - 1; i += 1) {
    assert.equal(failResults[i].action, 'allow', 'below threshold must allow retry #' + (i + 1));
  }
  // 第 thr 次必须熔断并产生 fallback 信号
  assert.equal(failResults[thr - 1].action, 'halt', 'at threshold must halt');
  assert.equal(failResults[thr - 1].signal, 'fallback', 'halt must carry a fallback signal');
  assert.equal(failResults[thr - 1].count, thr, 'count must equal threshold at halt');

  // 6) 熔断后继续来了错误：状态保持 halted，不再开放新重试
  const after1 = reflect.observe(sid2, 'runtime-step', 'runtime-tool', true);
  assert.equal(after1.action, 'halt', 'after halt additional failures must still be halted');
  const stat = reflect.status(sid2);
  assert.equal(stat.halted, true, 'session status must report halted after threshold');

  // 7) 成功即清零：新会话先失败一次，再成功，再失败一次（阈值 2 时不熔断）
  const sid3 = genId('reset');
  const f1 = reflect.observe(sid3, 'st', 'tA', true);
  assert.equal(f1.action, 'allow', 'single failure below threshold allows');
  const s1 = reflect.observe(sid3, 'st', 'tA', false);
  assert.equal(s1.action, 'allow', 'success allows');
  const f2 = reflect.observe(sid3, 'st', 'tA', true);
  assert.equal(f2.action, 'allow', 'after success, streak resets so single failure allows');
  assert.equal(reflect.status(sid3).halted, false, 'session with reset streak should not be halted');

  // 8) 不同工具分别计数：tA 一次、tB 一次不触发
  const sid4 = genId('tools');
  const a1 = reflect.observe(sid4, 'st', 'tA', true);
  const a2 = reflect.observe(sid4, 'st', 'tB', true);
  assert.equal(a1.action, 'allow');
  assert.equal(a2.action, 'allow', 'different tools counted separately');
  assert.equal(reflect.status(sid4).halted, false);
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

  // 通过真实回合调用状态工具，验证编排插件在真实宿主中生效。
  const sid = genId('intg');
  const result = await runTask({
    prompt: '请调用 orchestration-breaker-status 工具，sessionId 为 ' + sid + '，然后简短确认。',
    responses: [
      { tool: 'orchestration-breaker-status', arguments: { sessionId: sid } },
      '完成。'
    ],
    before: async function (agent) {
      // 保留引用；真实会话在宿主侧创建
      void agent;
    }
  });

  assert.ok(result, 'runTask must return a result object');
  assert.ok(Array.isArray(result.requests), 'result.requests must be an array');
  assert.ok(result.requests.length >= 2, 'expected at least two requests (tool call round + final)');

  const call = result.events.find(function (e) { return e.type === 'tool/call' && e.data.name === 'orchestration-breaker-status'; });
  assert.ok(call && call.data && call.data.callId, 'tool/call event with callId must exist');

  const message = (result.events.find(function (e) {
    return e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId;
  }) || {}).data?.message;
  assert.ok(message, 'tool/result event matched by toolCallId must exist');
  assert.notEqual(message.isError, true, 'tool result must not be an error');

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded payload must be an object');
  assert.equal(payload.sessionId, sid, 'status tool in real round must echo sessionId');
  assert.ok(typeof payload.threshold === 'number' && payload.threshold > 0, 'threshold from real round must be positive');
  assert.ok(typeof payload.enabled === 'boolean', 'enabled from real round must be a boolean');
  assert.ok(Array.isArray(payload.events), 'events from real round must be an array');
  assert.equal(payload.halted, false, 'fresh session in real round must not be halted before any failures');
}
