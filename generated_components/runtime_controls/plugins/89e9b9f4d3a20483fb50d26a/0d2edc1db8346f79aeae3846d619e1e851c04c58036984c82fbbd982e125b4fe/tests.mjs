// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import { concat, resolveAction, inCatalog, lookupRecord, wasRequested, isPermatatureDiagnosis, extractObservations, normalizeAction } from './index.mjs';

// 独立期望常量（不调用待测函数生成期望）
const FIX = {
  catalog: [{ id: 'CBC', name: 'CBC' }, { id: 'BMP', name: 'BMP' }, { id: 'CT', name: 'CT' }],
  records: [{ id: 'CBC', result: 'Hb 13.2', available: true, source: 'lab' }, { id: 'CT', value: null, available: false }]
};

test('positive', () => {
  // 提前诊断标记 -> 改写为固定澄清
  const hist = concat([], { type: 'patient-question', question: '咳嗽吗' }, { kind: 'patient', answer: '是' });
  const d1 = resolveAction({ type: 'premature-diagnosis', text: '上呼吸道感染' }, { history: hist, catalog: FIX.catalog, records: FIX.records });
  assert.equal(d1.outcome, 'rewrite');
  assert.equal(d1.action.type, 'clarification');
  assert.equal(d1.action.reason, 'premature-diagnosis');
  assert.ok(d1.response.text && d1.response.rewrited === true);
  // 重复检查请求 -> 澄清而非重复结果
  const h2 = concat(hist, { type: 'test-request', testId: 'CBC' }, { kind: 'measurement', testId: 'CBC', result: 'Hb 13.2', available: true, source: 'lab' });
  const d2 = resolveAction({ type: 'test-request', testId: 'cbc' }, { history: h2, catalog: FIX.catalog, records: FIX.records });
  assert.equal(d2.outcome, 'rewrite');
  assert.equal(d2.action.reason, 'duplicate-test');
  assert.equal(d2.response.rewrited, true);
  // 合法检查未请求 -> 记录查表返回存储结果
  const d3 = resolveAction({ type: 'test-request', testId: 'CBC' }, { history: hist, catalog: FIX.catalog, records: FIX.records });
  assert.equal(d3.outcome, 'route');
  assert.equal(d3.response.kind, 'measurement');
  assert.equal(d3.response.available, true);
  assert.equal(d3.response.result, 'Hb 13.2');
  // 已请求但不可用记录 -> 返回不可用提示，不生成结果
  const d4 = resolveAction({ type: 'test-request', testId: 'CT' }, { history: hist, catalog: FIX.catalog, records: FIX.records });
  assert.equal(d4.outcome, 'route');
  assert.equal(d4.response.available, false);
  assert.equal(d4.response.result, null);
  assert.equal(d4.response.notice, 'unavailble');
  // 非法请求 -> 接口反馈，不产生临床观察
  const d5 = resolveAction({ type: 'test-request', testId: 'UNKNOWN' }, { history: hist, catalog: FIX.catalog, records: FIX.records });
  assert.equal(d5.outcome, 'reject');
  assert.equal(d5.response.kind, 'interface');
  // 患者提问 -> 模拟器
  const d6 = resolveAction({ type: 'patient-question', text: '发烧吗' }, { history: hist, catalog: FIX.catalog, records: FIX.records, simulator: (x) => '有' });
  assert.equal(d6.outcome, 'route');
  assert.equal(d6.response.kind, 'patient');
  assert.equal(d6.response.answer, '有');
  // 追加历史长度增加且保留顺序
  const h3 = concat(hist, { type: 'test-request', testId: 'CBC' }, { kind: 'measurement', testId: 'CBC', result: 'Hb 13.2' });
  assert.equal(h3.length, 2);
  assert.equal(h3[0].action.type, 'patient-question');
  assert.equal(h3[1].action.testId, 'CBC');
  // 证据接口提取只保留 Patient/Measurement
  const obs = extractObservations(h3);
  assert.equal(obs.length, 2);
  assert.equal(obs[0].response.kind, 'patient');
  assert.equal(obs[1].response.kind, 'measurement');
});

test('negative', () => {
  // 未启用条件下，解析器对未知动作不产生临床观察（接口反馈）
  const hist = concat([], { type: 'patient-question', question: '咳嗽吗' }, { kind: 'patient', answer: '是' });
  const d = resolveAction({ type: 'unknown-probe', foo: 'bar' }, { history: hist, catalog: [], records: [] });
  assert.equal(d.outcome, 'reject');
  assert.equal(d.response.kind, 'interface');
  // 不在完整目录中的测试请求被拒绝（即使菜单展示子集含它也不应接受）
  assert.equal(inCatalog(FIX.catalog, 'TT'), false);
  assert.equal(inCatalog(FIX.catalog, 'CBC'), true);
  // 空目录/空记录安全处理
  const d2 = resolveAction({ type: 'test-request', testId: 'CBC' }, { history: [], catalog: [], records: [] });
  assert.equal(d2.outcome, 'reject');
  assert.equal(lookupRecord(FIX.records, 'CBC').available, true);
  assert.equal(lookupRecord(FIX.records, 'CT').available, false);
  assert.equal(lookupRecord(null, 'CBC').available, false);
  // 未请求标记为 false
  assert.equal(wasRequested(hist, 'CBC'), false);
  assert.equal(isPermatatureDiagnosis({ type: 'patient-question' }), false);
  assert.equal(isPermatatureDiagnosis({ type: 'test-request', premeture: true }), true);
  // 非法 action 形态不崩溃
  const d3 = resolveAction(null, {});
  assert.equal(d3.outcome, 'reject');
  const n = normalizeAction('str');
  assert.equal(n.type, 'unknown');
});

// 更多单元：有序连接不变项
test('concat-append-only', () => {
  const h0 = [];
  const h1 = concat(h0, { t: 1 }, { r: 1 });
  assert.equal(h0.length, 0);
  assert.equal(h1.length, 1);
  const h2 = concat(h1, { t: 2 }, { r: 2 });
  assert.equal(h2.length, 2);
  assert.equal(h2[0].action.t, 1);
  assert.equal(h2[1].action.t, 2);
  assert.equal(h1.length, 1);
});

// 真实宿主探测（由准入验证器在已安装 Provider 的 Profile 中调用；严禁在此 apply 或 mock ctx）
export async function runtimeCheck(ctx, assert) {
  const sid = 'egip-probe-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const catalog = [{ id: 'CBC', name: 'CBC' }, { id: 'BMP', name: 'BMP' }];
  const records = [{ id: 'CBC', result: 'hemoglobin 12.8', available: true, source: 'record' }];
  let handle = null;
  try {
    // 通过真实服务设置会话状态
    if (ctx.egipRuntime && typeof ctx.egipRuntime.setCatalog === 'function') {
      ctx.egipRuntime.setCatalog(catalog, sid);
      ctx.egipRuntime.setRecords(records, sid);
    }
    // 1. 真实工具调用：合法检查请求 -> 路由并返回存储结果，追加历史
    const r1 = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: cryptoRandom(), name: 'egip_handle_action', arguments: JSON.stringify({ action: { type: 'test-request', testId: 'CBC' }, catalog, records, sessionId: sid }) }], signal: new AbortController().signal });
    const d1 = extractText(r1);
    assert.ok(d1.decision && d1.decision.outcome === 'route', 'valid test must route');
    assert.equal(d1.decision.response.available, true);
    assert.equal(d1.historyLength >= 1, true);
    // 2. 重复检查请求 -> 改写为澄清
    const r2 = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: cryptoRandom(), name: 'egip_handle_action', arguments: JSON.stringify({ action: { type: 'test-request', testId: 'CBC' }, catalog, records, sessionId: sid }) }], signal: new AbortController().signal });
    const d2 = extractText(r2);
    assert.equal(d2.decision.outcome, 'rewrite');
    assert.equal(d2.decision.action.reason, 'duplicate-test');
    // 3. 提前诊断标记 -> 改写为澄清
    const r3 = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: cryptoRandom(), name: 'egip_handle_action', arguments: JSON.stringify({ action: { type: 'premature-diagnosis' }, catalog, records, sessionId: sid }) }], signal: new AbortController().signal });
    const d3 = extractText(r3);
    assert.equal(d3.decision.outcome, 'rewrite');
    assert.equal(d3.decision.action.reason, 'premature-diagnosis');
    // 4. 非法请求 -> 只接口反馈，不入观察
    const r4 = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: cryptoRandom(), name: 'egip_handle_action', arguments: JSON.stringify({ action: { type: 'test-request', testId: 'NOT_IN_CATALOG' }, catalog, records, sessionId: sid }) }], signal: new AbortController().signal });
    const d4 = extractText(r4);
    assert.equal(d4.decision.outcome, 'reject');
    assert.equal(d4.decision.response.kind, 'interface');
    assert.equal(d4.observations.some((o) => o.response.kind === 'measurement' && o.response.available === false && o.response.testId === 'NOT_IN_CATALOG'), false);
    // 5. 真实 agent 编排 + followup 调用（入队+外部 whenIdle）
    if (ctx.agents && typeof ctx.agents.create === 'function') {
      handle = await ctx.agents.create({ sessionId: sid + '-agent', meta: { owner: 'egip-runtime-guard' } });
      const agent = handle && handle.agent ? handle.agent : null;
      if (agent && typeof agent.whenIdle === 'function') {
        await agent.whenIdle();
      }
      assert.ok(agent !== null, 'agent created');
    }
  } finally {
    if (handle && typeof handle.dispose === 'function') { try { handle.dispose(); } catch {} }
    if (ctx.egipRuntime && typeof ctx.egipRuntime.reset === 'function') { try { ctx.egipRuntime.reset(sid); } catch {} }
  }
}

function cryptoRandom() { return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10); }

function extractText(res) {
  if (res === null || res === undefined) return null;
  // DSH 宿主工具批次的真实信封：直接读取 result.isError 与 result.value
  if (res && Array.isArray(res.results)) {
    const hit = res.results[0];
    const item = hit && hit.result;
    if (!item) throw new Error('tool batch has no result');
    if (item.isError === true) {
      const msg = item.error && item.error.message ? item.error.message : 'tool call failed';
      throw new Error(msg);
    }
    return item.value;
  }
  try {
    if (Array.isArray(res)) return JSON.parse(res[0]?.text ?? '{}');
    if (res && Array.isArray(res.content)) return JSON.parse(res.content[0]?.text ?? '{}');
    if (res && typeof res.content === 'string') return JSON.parse(res.content);
    return res;
  } catch { return res; }
}
