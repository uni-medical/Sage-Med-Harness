// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from './index.mjs';

const { auditToolResult, isFailure, toolNameOf, resolveConfig, isToolResultEvent } = plugin;

/** 从新初始态运行一组结果，返最后状态与动作序列。 */
function run(sesId, results, threshold, enabled = true) {
  const st = {};
  const out = [];
  for (const r of results) {
    const res = auditToolResult(st, sesId, r.step ?? 'step', r.tool, r.fail, threshold, enabled);
    out.push(res);
  }
  return { st, out };
}

test('positive', () => {
  // 阈值 2：同工具连续两次失败后熔断
  const { out, st } = run('s1', [
    { step: 'st1', tool: 'tA', fail: true },
    { step: 'st1', tool: 'tA', fail: true },
    { step: 'st1', tool: 'tA', fail: true }
  ], 2);
  assert.equal(out[0].action, 'allow');
  assert.equal(out[0].count, 1);
  assert.equal(out[1].action, 'halt');
  assert.equal(out[1].signal, 'fallback');
  assert.equal(out[2].action, 'halt');
  assert.equal(st.s1['st1:tA'].open, true);
});

test('negative', () => {
  // 未达阈值（阈值 3）不乱停；关闭机制则永不熔断
  const a = run('s2', [
    { step: 'st1', tool: 'tA', fail: true },
    { step: 'st1', tool: 'tA', fail: true }
  ], 3);
  assert.equal(a.out.every((r) => r.action === 'allow'), true);
  const b = run('s3', [
    { step: 'st1', tool: 'tA', fail: true },
    { step: 'st1', tool: 'tA', fail: true },
    { step: 'st1', tool: 'tA', fail: true }
  ], 2, false);
  assert.equal(b.out.every((r) => r.action === 'allow'), true);
  assert.equal(b.st.s3['st1:tA'].open, false);
});

test('success resets the streak', () => {
  const { out } = run('s4', [
    { step: 'st1', tool: 'tA', fail: true },
    { step: 'st1', tool: 'tA', fail: false },
    { step: 'st1', tool: 'tA', fail: true },
    { step: 'st1', tool: 'tA', fail: true }
  ], 2);
  assert.equal(out[2].action, 'allow');
  assert.equal(out[2].count, 1);
  assert.equal(out[3].action, 'halt');
});

test('different tools are counted separately', () => {
  const { out } = run('s5', [
    { step: 'st1', tool: 'tA', fail: true },
    { step: 'st1', tool: 'tB', fail: true },
    { step: 'st1', tool: 'tA', fail: true }
  ], 2);
  assert.equal(out[1].action, 'allow');
  assert.equal(out[1].count, 1);
  assert.equal(out[2].action, 'halt');
});

test('sessions are isolated', () => {
  const st = {};
  const a1 = auditToolResult(st, 'A', 'st1', 'tA', true, 1);
  const b1 = auditToolResult(st, 'B', 'st1', 'tA', true, 2);
  assert.equal(a1.action, 'halt');
  assert.equal(b1.action, 'allow');
  assert.deepEqual(st['B'] ?? null, { 'st1:tA': { count: 1, open: false } });
});

test('isFailure detects error and timeout', () => {
  assert.equal(isFailure({ isError: true }), true);
  assert.equal(isFailure({ error: { message: 'x' } }), true);
  assert.equal(isFailure({ status: 'timeout' }), true);
  assert.equal(isFailure({ isError: false, value: { ok: true } }), false);
  assert.equal(isFailure(null), false);
});

test('tool result event detection', () => {
  assert.equal(isToolResultEvent({ type: 'tool/end', payload: { toolName: 't' } }), true);
  assert.equal(isToolResultEvent({ type: 'message/appended', payload: { role: 'tool' } }), true);
  assert.equal(isToolResultEvent({ type: 'turn/end' }), false);
  assert.equal(isToolResultEvent({ type: 'message/appended', payload: { role: 'user' } }), false);
});

test('resolveConfig has safe defaults and honors overrides', () => {
  const a = resolveConfig({});
  assert.equal(a.threshold, 3);
  assert.equal(a.enabled, true);
  const b = resolveConfig({ config: { threshold: 5 } }, { threshold: 4 });
  assert.equal(b.threshold, 4);
  const c = resolveConfig({}, { threshold: 0 });
  assert.equal(c.threshold, 3);
});

/** 真实宿主探测：断言只读服务与工具可达，并在真实宿主中验证确定新行为。 */
export async function runtimeCheck(ctx, assert) {
  // 1) 服务必须可读（宿主反射不一定用 orchestrationBreaker 之外名）
  assert.ok(ctx, 'ctx required');
  const reflect = ctx.reflect?.get?.('orchestrationBreaker');
  assert.ok(reflect,
    'orchestrationBreaker service should be provided');
  const sid = 'probe-' + globalThis.crypto.randomUUID();
  const st = reflect.status(sid);
  assert.equal(st.sessionId, sid);
  assert.ok(st.threshold > 0, 'threshold must be positive');

  // 2) 通过工具注册校验可达：只读查询
  const defs = ctx.tools.definitions();
  assert.ok(defs.some((d) => d.name === 'orchestration-breaker-status'), 'status tool registered');
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'orchestration-breaker-status', arguments: JSON.stringify({ sessionId: sid }) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((r) => r.callId === callId || r.id === callId);
  assert.ok(hit, 'status tool returned a result');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.sessionId, sid);

  // 3) 驱动纯逻辑可观测差异：阈值以下放行，达到阈值熔断且产生信号
  const state = {};
  const thr = st.threshold;
  const first = auditToolResult(state, sid, 'runtime-step', 'runtime-tool', true, thr, true);
  assert.equal(first.pathReason ?? first.action, 'allow');
  for (let i = 1; i < thr; i += 1) auditToolResult(state, sid, 'runtime-step', 'runtime-tool', true, thr, true);
  assert.equal(state[sid]['runtime-step:runtime-tool'].open, true);
  assert.ok(reflect.status(sid).events.length >= 0, 'status readable');
}