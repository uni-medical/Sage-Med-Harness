const ACC_EXCHANGE_END_TYPES = new Set([
  'turn/end',
  'turn/completed',
  'exchange/end',
  'exchange/completed',
  'child/turn-end',
  'child/turn/end'
]);
const ACC_CLEAR_SESSION_TYPES = new Set([
  'session/start',
  'session/end',
  'session/close',
  'session/closed',
  'session/archive',
  'session/delete',
  'session/reset'
]);

function accEventType(value) {
  if (typeof value === 'string') return value.trim().toLowerCase();
  if (!value || typeof value !== 'object') return '';
  const raw = value.type
    ?? value.kind
    ?? value.eventType
    ?? value.name
    ?? (value.payload && typeof value.payload === 'object' ? value.payload.type : '');
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function accSessionId(value) {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  if (typeof value.sessionId === 'string') return value.sessionId.trim();
  if (typeof value.id === 'string') return value.id.trim();
  return '';
}

function accEventParts(event) {
  const data = event.data ?? event.payload ?? event;
  let session = null;
  let inner = data;
  if (data && typeof data === 'object') {
    if (Array.isArray(data.args)) {
      session = data.args[0] ?? null;
      inner = data.args[1] ?? data.args[0] ?? data;
    } else {
      session = data.session ?? event.session ?? null;
      inner = data.event ?? data.payload ?? data;
    }
  }
  return { data, session, inner };
}

function accSessionIdFromEvent(event, parts) {
  const data = parts.data;
  const inner = parts.inner;
  return accSessionId(parts.session)
    || accSessionId(data?.sessionId)
    || accSessionId(data?.session)
    || accSessionId(event?.sessionId)
    || accSessionId(event?.session)
    || accSessionId(inner?.sessionId)
    || accSessionId(inner?.session)
    || '';
}

function accCollectSessionEvents(events) {
  const direct = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const type = accEventType(event);
    if (type === 'session/event') continue;
    if (!ACC_EXCHANGE_END_TYPES.has(type) && !ACC_CLEAR_SESSION_TYPES.has(type)) continue;
    const parts = accEventParts(event);
    const sessionId = accSessionIdFromEvent(event, parts);
    if (sessionId) direct.push({ sessionId, type });
  }
  if (direct.length > 0) return direct;

  const wrapped = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (accEventType(event) !== 'session/event') continue;
    const parts = accEventParts(event);
    const type = accEventType(parts.inner);
    if (!ACC_EXCHANGE_END_TYPES.has(type) && !ACC_CLEAR_SESSION_TYPES.has(type)) continue;
    const sessionId = accSessionIdFromEvent(event, parts);
    if (sessionId) wrapped.push({ sessionId, type });
  }
  return wrapped;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const gate = ctx.reflect.get('medWrapUpExchangeGate');
  assert.ok(gate, 'medWrapUpExchangeGate 服务未注册');
  if (!gate) return;
  assert.equal(typeof gate.filterCandidates, 'function', '服务缺少 filterCandidates');
  assert.equal(typeof gate.recordExchange, 'function', '服务缺少 recordExchange');
  assert.equal(typeof gate.clearSession, 'function', '服务缺少 clearSession');
  if (
    typeof gate.filterCandidates !== 'function'
    || typeof gate.recordExchange !== 'function'
    || typeof gate.clearSession !== 'function'
  ) return;

  const suffix = globalThis.crypto.randomUUID();
  const sid = 'acc-runtime-low-' + suffix;
  const sidIso = 'acc-runtime-iso-' + suffix;
  const sidErr = 'acc-runtime-err-' + suffix;
  const keep = { name: 'Show Empathy' };
  const rawCandidates = [
    'Ask for Elaboration',
    { id: 'wrap-up', label: 'Wrap Up' },
    'Extend Topic',
    'Wrap-Up!',
    { guideType: 'Wrap Up' },
    keep
  ];
  // 原文规则：累计交换次数达到 3 次及以上才允许 Wrap up 进入候选。
  const expectedBlocked = ['Ask for Elaboration', 'Extend Topic', keep];

  try {
    const zero = gate.filterCandidates('  ' + sid + '  ', rawCandidates);
    assert.equal(zero.allowed, true, '合法会话应允许形成引导候选');
    assert.equal(zero.sessionId, sid, '会话标识应规范化');
    assert.equal(zero.exchangeCount, 0, '新会话交换次数应为 0');
    assert.equal(zero.wrapUpBlocked, true, '0 次交换应拦截 Wrap up');
    assert.deepEqual(zero.candidates, expectedBlocked, '0 次交换应只移除 Wrap up 候选');

    const first = gate.recordExchange('  ' + sid + '  ');
    assert.equal(first.allowed, true);
    assert.equal(first.sessionId, sid);
    assert.equal(first.exchangeCount, 1);

    const second = gate.recordExchange(sid);
    assert.equal(second.allowed, true);
    assert.equal(second.exchangeCount, 2);

    const two = gate.filterCandidates(sid, rawCandidates);
    assert.equal(two.allowed, true);
    assert.equal(two.exchangeCount, 2);
    assert.equal(two.wrapUpBlocked, true, '2 次交换仍应拦截 Wrap up（阈值 3）');
    assert.deepEqual(two.candidates, expectedBlocked);

    const plainCandidates = ['Ask for Elaboration', 'Extend Topic'];
    const noWrap = gate.filterCandidates(sid, plainCandidates);
    assert.equal(noWrap.allowed, true);
    assert.equal(noWrap.exchangeCount, 2);
    assert.equal(noWrap.wrapUpBlocked, false, '候选中没有 Wrap up 时不应报告已拦截');
    assert.deepEqual(noWrap.candidates, plainCandidates);

    const third = gate.recordExchange(sid);
    assert.equal(third.allowed, true);
    assert.equal(third.exchangeCount, 3);

    const three = gate.filterCandidates(sid, rawCandidates);
    assert.equal(three.allowed, true);
    assert.equal(three.exchangeCount, 3);
    assert.equal(three.wrapUpBlocked, false, '达到 3 次交换时应允许 Wrap up 进入候选');
    assert.deepEqual(three.candidates, rawCandidates, '达到 3 次时应原样放行全部候选');

    const iso = gate.filterCandidates(sidIso, rawCandidates);
    assert.equal(iso.allowed, true);
    assert.equal(iso.exchangeCount, 0, '交换次数必须按会话隔离');
    assert.equal(iso.wrapUpBlocked, true);
    assert.deepEqual(iso.candidates, expectedBlocked);

    const rejectedEmpty = gate.filterCandidates('   ', rawCandidates);
    assert.equal(rejectedEmpty.allowed, false, '缺少会话标识应拒绝');
    assert.equal(rejectedEmpty.candidates.length, 0);
    assert.equal(typeof rejectedEmpty.reason, 'string');
    assert.ok(rejectedEmpty.reason.length > 0, '拒绝结果应带原因');

    const rejectedShape = gate.filterCandidates(sid, 'Wrap Up');
    assert.equal(rejectedShape.allowed, false, '候选非数组应拒绝');
    assert.equal(rejectedShape.candidates.length, 0);
    assert.equal(typeof rejectedShape.reason, 'string');
    assert.ok(rejectedShape.reason.length > 0, '拒绝结果应带原因');

    const boom = { get id() { throw new Error('acceptance-boom'); } };
    let failedGate;
    try {
      failedGate = gate.filterCandidates(sidErr, [boom]);
    } catch (error) {
      assert.fail('门控异常应由服务转为拒绝结果：' + String(error?.message ?? error));
      return;
    }
    assert.equal(failedGate.allowed, false, '门控异常时按拒绝处理');
    assert.equal(failedGate.candidates.length, 0);
    assert.equal(typeof failedGate.reason, 'string');
    assert.ok(failedGate.reason.length > 0, '异常拒绝结果应带原因');

    const cleared = gate.clearSession(sid);
    assert.equal(cleared.allowed, true);
    assert.equal(cleared.exchangeCount, 0);
    const afterClear = gate.filterCandidates(sid, rawCandidates);
    assert.equal(afterClear.exchangeCount, 0, '清理后交换次数应归零');
    assert.equal(afterClear.wrapUpBlocked, true);
    assert.deepEqual(afterClear.candidates, expectedBlocked);
  } finally {
    for (const id of [sid, sidIso, sidErr]) {
      try {
        gate.clearSession(id);
      } catch (error) {
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const gate = ctx.reflect.get('medWrapUpExchangeGate');
  assert.ok(gate, 'medWrapUpExchangeGate 服务未注册');
  if (!gate) return;
  assert.equal(typeof gate.filterCandidates, 'function', '服务缺少 filterCandidates');
  assert.equal(typeof gate.recordExchange, 'function', '服务缺少 recordExchange');
  assert.equal(typeof gate.clearSession, 'function', '服务缺少 clearSession');
  if (
    typeof gate.filterCandidates !== 'function'
    || typeof gate.recordExchange !== 'function'
    || typeof gate.clearSession !== 'function'
  ) return;

  const result = await runTask({
    prompt: '请直接确认本回合已完成。',
    responses: ['完成']
  });
  assert.ok(result, 'runTask 未返回结果');
  assert.ok(Array.isArray(result.requests), 'runTask 未返回 requests 数组');
  assert.ok(Array.isArray(result.events), 'runTask 未返回 events 数组');
  assert.ok(result.requests.length >= 1, '真实回合应产生至少一次请求');

  const raw = [
    'Ask for Elaboration',
    { id: 'wrap-up', label: 'Wrap Up' },
    'Extend Topic'
  ];
  const blockedExpected = ['Ask for Elaboration', 'Extend Topic'];

  const sessionEvents = accCollectSessionEvents(result.events);
  const expectedBySession = new Map();
  for (const pair of sessionEvents) {
    const prior = expectedBySession.get(pair.sessionId) ?? { count: 0, hasClear: false };
    if (ACC_CLEAR_SESSION_TYPES.has(pair.type)) {
      expectedBySession.set(pair.sessionId, { count: 0, hasClear: true });
    } else if (ACC_EXCHANGE_END_TYPES.has(pair.type)) {
      expectedBySession.set(pair.sessionId, { count: prior.count + 1, hasClear: prior.hasClear });
    }
  }

  let observed = false;
  for (const [sessionId, expectedState] of expectedBySession) {
    const entry = gate.filterCandidates(sessionId, raw);
    assert.equal(entry.allowed, true, '真实会话应允许形成引导候选');
    assert.equal(entry.sessionId, sessionId, '真实会话标识应保持一致');
    if (expectedState.hasClear) {
      assert.equal(entry.exchangeCount, expectedState.count, '会话清理后的事件累计交换次数应一致');
    } else {
      assert.ok(entry.exchangeCount >= expectedState.count, '真实回合事件应累计到会话交换次数');
    }
    assert.ok(
      typeof entry.exchangeCount === 'number' && entry.exchangeCount >= 0,
      '会话交换次数应为非负整数'
    );
    if (entry.exchangeCount >= 3) {
      assert.equal(entry.wrapUpBlocked, false, '达到 3 次交换应允许 Wrap up 进入候选');
      assert.deepEqual(entry.candidates, raw);
    } else {
      assert.equal(entry.wrapUpBlocked, true, '少于 3 次交换应拦截 Wrap up 候选');
      assert.deepEqual(entry.candidates, blockedExpected);
    }
    observed = true;
  }

  if (!observed) {
    const fallbackId = 'acc-integration-' + globalThis.crypto.randomUUID();
    try {
      const low = gate.filterCandidates(fallbackId, raw);
      assert.equal(low.allowed, true);
      assert.equal(low.exchangeCount, 0);
      assert.equal(low.wrapUpBlocked, true);
      assert.deepEqual(low.candidates, blockedExpected);
      assert.equal(gate.recordExchange(fallbackId).exchangeCount, 1);
      assert.equal(gate.recordExchange(fallbackId).exchangeCount, 2);
      const two = gate.filterCandidates(fallbackId, raw);
      assert.equal(two.wrapUpBlocked, true);
      assert.deepEqual(two.candidates, blockedExpected);
      assert.equal(gate.recordExchange(fallbackId).exchangeCount, 3);
      const three = gate.filterCandidates(fallbackId, raw);
      assert.equal(three.wrapUpBlocked, false);
      assert.deepEqual(three.candidates, raw);
    } finally {
      try {
        gate.clearSession(fallbackId);
      } catch (error) {
      }
    }
  }

  const rejected = gate.filterCandidates('', raw);
  assert.equal(rejected.allowed, false, '真实回合后门控仍应拒绝缺少会话标识的调用');
  assert.equal(rejected.candidates.length, 0);
}
