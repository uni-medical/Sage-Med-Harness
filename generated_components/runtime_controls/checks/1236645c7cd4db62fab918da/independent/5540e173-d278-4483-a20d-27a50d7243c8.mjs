export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const svc = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('medCtxMemory')
    : undefined;
  assert.ok(svc, 'medCtxMemory service unavailable');
  assert.equal(typeof svc.observe, 'function', 'medCtxMemory.observe missing');
  assert.equal(typeof svc.snapshot, 'function', 'medCtxMemory.snapshot missing');
  assert.equal(typeof svc.reset, 'function', 'medCtxMemory.reset missing');

  const uid = makeUniqueId(role);
  const sidA = 'ctxmem-' + uid + '-trunc';
  const sidB = 'ctxmem-' + uid + '-none';
  const sidC = 'ctxmem-' + uid + '-flowsheet';
  const sidD = 'ctxmem-' + uid + '-boundary';

  try {
    svc.observe(sidA, {
      toolName: 'query_events',
      n_events_returned: 1,
      n_events_total: 4,
      n_rows_returned: 2,
      n_rows_total: 9,
      _truncated: '_truncated',
      max_rows: 120,
      patientWindow: { start: '2024-03-01 08:00', end: '2024-03-02 08:00' }
    });
    const stateA = svc.snapshot(sidA);
    assert.ok(stateA, 'snapshot missing for truncated session');
    assert.equal(stateA.pendingTruncation, true, 'truncation flag should be set on partial counts');
    assert.equal(stateA.pendingNone, false, 'none flag should not be set for non-empty result');

    const assembledA = await ctx.systemPrompt.assemble({ sessionId: sidA });
    const textA = collectStrings(assembledA).join('\n');
    assert.ok(textA.includes('[medCtxMemory]'), 'missing medCtxMemory prompt tag for truncated result');
    assert.ok(textA.includes('n_rows_returned=2 < n_rows_total=9'), 'missing row count comparison in injected rule');
    assert.ok(textA.includes('n_events_returned=1 < n_events_total=4'), 'missing event count comparison in injected rule');
    assert.ok(textA.includes('_truncated'), 'missing truncation marker in injected rule');
    assert.ok(textA.includes('max_rows=120'), 'missing max_rows in injected rule');
    assert.ok(textA.includes('缩窄过滤条件或时间窗'), 'missing narrowing rule');
    assert.ok(textA.includes('提高 max_rows'), 'missing raise-max_rows rule');

    svc.observe(sidA, {
      toolName: 'query_events',
      n_events_returned: 4,
      n_events_total: 4,
      n_rows_returned: 9,
      n_rows_total: 9,
      _truncated: false
    });
    assert.equal(svc.snapshot(sidA).pendingTruncation, false, 'complete result should clear truncation flag');
    const textA2 = collectStrings(await ctx.systemPrompt.assemble({ sessionId: sidA })).join('\n');
    assert.equal(textA2.includes('[medCtxMemory]'), false, 'complete result should not inject reminder');

    svc.observe(sidB, {
      patientWindow: { start: '2024-04-05 00:00', end: '2024-04-06 00:00' }
    });
    assert.equal(svc.snapshot(sidB).pendingNone, false, 'window-only observation must not trigger none reminder');
    svc.observe(sidB, {
      toolName: 'query_events',
      n_rows_returned: 0,
      n_rows_total: 0,
      max_rows: 40
    });
    const stateB = svc.snapshot(sidB);
    assert.equal(stateB.pendingNone, true, 'empty result should set none flag');
    assert.equal(stateB.pendingTruncation, false, '0 of 0 should not be treated as truncation');
    const textB = collectStrings(await ctx.systemPrompt.assemble({ sessionId: sidB })).join('\n');
    assert.ok(textB.includes('none'), 'missing none re-check wording');
    assert.ok(textB.includes('患者上下文观察窗 2024-04-05 00:00 至 2024-04-06 00:00'), 'missing patient observation window');
    assert.ok(textB.includes('重核日期'), 'missing date re-check rule');
    assert.ok(textB.includes('移除过滤条件'), 'missing remove-filter rule');
    assert.ok(textB.includes('放宽时间窗'), 'missing widen-window rule');
    assert.ok(textB.includes('更短子串'), 'missing shorter-substring rule');

    svc.observe(sidC, {
      toolName: 'query_flowsheet',
      disp_name_filter: 'Al',
      n_rows_returned: 2,
      n_rows_total: 2
    });
    assert.equal(svc.snapshot(sidC).pendingFlowsheet, true, 'unverified flowsheet filter should set flowsheet flag');
    const textC1 = collectStrings(await ctx.systemPrompt.assemble({ sessionId: sidC })).join('\n');
    assert.ok(textC1.includes('不传 disp_name_filter'), 'missing no-filter discovery rule');
    assert.ok(textC1.includes('query_flowsheet'), 'missing flowsheet tool name');
    assert.ok(textC1.includes('测量名不可猜测'), 'missing discovery requirement');

    svc.observe(sidC, {
      toolName: 'query_flowsheet',
      discoveredNames: ['Alpha', 'Beta'],
      n_rows_returned: 2,
      n_rows_total: 2
    });
    assert.equal(svc.snapshot(sidC).pendingFlowsheet, false, 'discovery query should clear flowsheet flag');
    const textC2 = collectStrings(await ctx.systemPrompt.assemble({ sessionId: sidC })).join('\n');
    assert.equal(textC2.includes('[medCtxMemory]'), false, 'discovery query should not inject flowsheet reminder');

    svc.observe(sidC, {
      toolName: 'query_flowsheet',
      disp_name_filter: 'Al',
      n_rows_returned: 1,
      n_rows_total: 1
    });
    assert.equal(svc.snapshot(sidC).pendingFlowsheet, false, 'filter matching discovered name should be accepted');

    svc.observe(sidC, {
      toolName: 'query_flowsheet',
      disp_name_filter: 'Zz',
      n_rows_returned: 1,
      n_rows_total: 1
    });
    assert.equal(svc.snapshot(sidC).pendingFlowsheet, true, 'filter not matching discovered names should re-trigger');
    const textC3 = collectStrings(await ctx.systemPrompt.assemble({ sessionId: sidC })).join('\n');
    assert.ok(textC3.includes('不传 disp_name_filter'), 'missing discovery rule for unmatched filter');
    assert.ok(textC3.includes('已发现名称：Alpha、Beta'), 'missing discovered names context');

    svc.observe(sidD, {
      toolName: 'query_events',
      n_rows_returned: NaN,
      n_rows_total: -1,
      n_events_returned: 'bad',
      n_events_total: '',
      _truncated: false,
      max_rows: -5
    });
    const stateD = svc.snapshot(sidD);
    assert.ok(stateD, 'snapshot missing for malformed observation');
    assert.equal(stateD.pendingTruncation, false, 'invalid counts must not trigger truncation');
    assert.equal(stateD.pendingNone, false, 'invalid counts must not trigger none');
    assert.equal(stateD.pendingFlowsheet, false, 'invalid counts must not trigger flowsheet');
    const textD = collectStrings(await ctx.systemPrompt.assemble({ sessionId: sidD })).join('\n');
    assert.equal(textD.includes('[medCtxMemory]'), false, 'invalid observation should not inject reminder');

    svc.observe(sidD, { toolName: 'query_events', n_rows_returned: 5, n_rows_total: 5 });
    assert.equal(svc.snapshot(sidD).pendingTruncation, false, 'equal counts must not trigger truncation');
    svc.observe(sidD, { toolName: 'query_events', n_rows_returned: 7, n_rows_total: 5 });
    assert.equal(svc.snapshot(sidD).pendingTruncation, false, 'greater returned count must not trigger truncation');

    svc.observe(sidD, { toolName: 'query_events', n_rows_returned: 1, n_rows_total: 5 });
    assert.equal(svc.snapshot(sidD).pendingTruncation, true, 'sidD partial result should set flag');
    assert.equal(svc.snapshot(sidA).pendingTruncation, false, 'session state must remain isolated');
    const textA3 = collectStrings(await ctx.systemPrompt.assemble({ sessionId: sidA })).join('\n');
    assert.equal(textA3.includes('[medCtxMemory]'), false, 'sidA should remain clear of sidD reminder');
  } finally {
    for (const sid of [sidA, sidB, sidC, sidD]) {
      try { svc.reset(sid); } catch (e) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const svc = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('medCtxMemory')
    : undefined;
  assert.ok(svc, 'medCtxMemory service unavailable');
  assert.equal(typeof svc.observe, 'function', 'medCtxMemory.observe missing');
  assert.equal(typeof svc.snapshot, 'function', 'medCtxMemory.snapshot missing');
  assert.equal(typeof svc.reset, 'function', 'medCtxMemory.reset missing');
  assert.equal(typeof runTask, 'function', 'runTask unavailable');

  const uid = makeUniqueId(role);
  const cleanups = [];

  try {
    const posObs = {
      toolName: 'query_events',
      n_events_returned: 1,
      n_events_total: 3,
      n_rows_returned: 1,
      n_rows_total: 6,
      _truncated: '_truncated',
      max_rows: 75
    };
    let posSid = null;
    const posResult = await runTask({
      prompt: '请核对当前患者数据并完成本回合。[ctxmem-pos-' + uid + ']',
      responses: ['已核对并完成。'],
      before(agent) {
        posSid = resolveAgentSessionId(agent);
        assert.ok(typeof posSid === 'string' && posSid.length > 0, 'agent session id unavailable in before hook');
        svc.reset(posSid);
        cleanups.push(() => { svc.reset(posSid); });
        svc.observe(posSid, posObs);
        const off = attachReobserver(ctx, svc, posSid, posObs);
        if (off) {
          cleanups.push(() => { disposeHandle(off); });
        }
      },
      after(agent) {
        if (!posSid) {
          posSid = resolveAgentSessionId(agent);
        }
      }
    });
    assert.ok(posResult && Array.isArray(posResult.requests) && posResult.requests.length >= 1, 'positive runTask produced no requests');
    assert.ok(posResult.requests[0] && posResult.requests[0].messages, 'positive first request has no messages');
    const posText = collectStrings(posResult.requests[0].messages).join('\n');
    assert.ok(posText.includes('[medCtxMemory]'), 'positive turn missing injected context reminder');
    assert.ok(posText.includes('n_rows_returned=1 < n_rows_total=6'), 'positive turn missing row count reminder');
    assert.ok(posText.includes('n_events_returned=1 < n_events_total=3'), 'positive turn missing event count reminder');
    assert.ok(posText.includes('_truncated'), 'positive turn missing truncation marker reminder');
    assert.ok(posText.includes('max_rows=75'), 'positive turn missing max_rows reminder');
    assert.ok(posText.includes('缩窄过滤条件或时间窗'), 'positive turn missing narrowing rule');
    assert.ok(posText.includes('提高 max_rows'), 'positive turn missing raise-max_rows rule');
    const posSnap = svc.snapshot(posSid);
    assert.ok(posSnap, 'positive session snapshot missing');
    assert.equal(posSnap.pendingTruncation, true, 'positive session should retain truncation flag');

    const negObs = {
      toolName: 'query_events',
      n_events_returned: 3,
      n_events_total: 3,
      n_rows_returned: 6,
      n_rows_total: 6,
      _truncated: false,
      max_rows: 75
    };
    let negSid = null;
    const negResult = await runTask({
      prompt: '请核对当前患者数据并完成本回合。[ctxmem-neg-' + uid + ']',
      responses: ['已完成。'],
      before(agent) {
        negSid = resolveAgentSessionId(agent);
        assert.ok(typeof negSid === 'string' && negSid.length > 0, 'agent session id unavailable in negative before hook');
        svc.reset(negSid);
        cleanups.push(() => { svc.reset(negSid); });
        svc.observe(negSid, negObs);
        const off = attachReobserver(ctx, svc, negSid, negObs);
        if (off) {
          cleanups.push(() => { disposeHandle(off); });
        }
      },
      after(agent) {
        if (!negSid) {
          negSid = resolveAgentSessionId(agent);
        }
      }
    });
    assert.ok(negResult && Array.isArray(negResult.requests) && negResult.requests.length >= 1, 'negative runTask produced no requests');
    assert.ok(negResult.requests[0] && negResult.requests[0].messages, 'negative first request has no messages');
    const negText = collectStrings(negResult.requests[0].messages).join('\n');
    assert.equal(negText.includes('[medCtxMemory]'), false, 'complete result turn should not inject context reminder');
    const negSnap = svc.snapshot(negSid);
    assert.ok(negSnap, 'negative session snapshot missing');
    assert.equal(negSnap.pendingTruncation, false, 'negative session should not have truncation flag');
    assert.equal(negSnap.pendingNone, false, 'negative session should not have none flag');
    assert.equal(negSnap.pendingFlowsheet, false, 'negative session should not have flowsheet flag');
  } finally {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try { cleanups[i](); } catch (e) {}
    }
  }
}

function makeUniqueId(prefix) {
  const cryptoObj = typeof globalThis !== 'undefined' && globalThis ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return prefix + '-' + String(cryptoObj.randomUUID());
  }
  return prefix + '-' + String(new Date().getTime()) + '-' + String(Math.random());
}

function collectStrings(value, out = [], seen = new Set(), depth = 0) {
  if (depth > 12 || value == null) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);
  const vals = Array.isArray(value) ? value : Object.keys(value).map(k => value[k]);
  for (const v of vals) {
    collectStrings(v, out, seen, depth + 1);
  }
  return out;
}

function resolveAgentSessionId(agent) {
  if (typeof agent === 'string' && agent.trim()) return agent.trim();
  if (!agent || typeof agent !== 'object') return null;
  const vals = [
    agent.sessionId,
    agent.session_id,
    agent.session,
    agent.session && agent.session.id,
    agent.session && agent.session.sessionId,
    agent.context && agent.context.sessionId,
    agent.context && agent.context.session && agent.context.session.id,
    agent.agent && agent.agent.session,
    agent.agent && agent.agent.session && agent.agent.session.id,
    agent.agent && agent.agent.sessionId
  ];
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (v && typeof v === 'object' && typeof v.id === 'string' && v.id.trim()) return v.id.trim();
  }
  if (typeof agent.id === 'string' && agent.id.trim()) return agent.id.trim();
  return null;
}

function resolveEventSessionId(args) {
  if (!args) return null;
  const cands = Array.isArray(args) ? args.slice() : [args];
  for (const c of cands) {
    if (typeof c === 'string' && c.trim()) return c.trim();
    if (c && typeof c === 'object') {
      const vals = [
        c.sessionId,
        c.session_id,
        c.session,
        c.agent && c.agent.session,
        c.agent && c.agent.sessionId,
        c.id
      ];
      for (const v of vals) {
        if (typeof v === 'string' && v.trim()) return v.trim();
        if (v && typeof v === 'object' && typeof v.id === 'string' && v.id.trim()) return v.id.trim();
      }
    }
  }
  return null;
}

function hasUserMessageMarker(root) {
  const seen = new Set();
  const stack = [{ v: root, d: 0 }];
  while (stack.length > 0) {
    const item = stack.pop();
    const v = item.v;
    if (!v || typeof v !== 'object' || item.d > 6 || seen.has(v)) continue;
    seen.add(v);
    if (!Array.isArray(v)) {
      for (const k of ['type', 'kind', 'name', 'eventType', 'event_type']) {
        const t = v[k];
        if (typeof t === 'string' && (t === 'user/message' || t === 'user-message' || t === 'message/user')) {
          return true;
        }
      }
    }
    const vals = Array.isArray(v) ? v : Object.keys(v).map(k => v[k]);
    for (const child of vals) {
      if (child && typeof child === 'object') {
        stack.push({ v: child, d: item.d + 1 });
      }
    }
  }
  return false;
}

function attachReobserver(ctx, svc, sid, obs) {
  if (!ctx || typeof ctx.on !== 'function') return null;
  return ctx.on('session/event', (...args) => {
    const root = args.length > 1 ? { session: args[0], event: args[1] } : args[0];
    const evSid = resolveEventSessionId(args);
    if (evSid && evSid !== sid) return;
    if (hasUserMessageMarker(root)) {
      svc.observe(sid, obs);
    }
  });
}

function disposeHandle(handle) {
  if (typeof handle === 'function') handle();
  else if (handle && typeof handle.dispose === 'function') handle.dispose();
}
