// LOCKED: false
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  resolveConfig, createState, grUupdate, updateState, purposeConsistency, calibratePlatt,
  checkHardPolicy, decide, evaluateAuthorize, classifyToolEvent, createStore, defaults
} from './index.mjs';

// ---------- 本地单元测试：正向（机制触发/放行路径） --------------
test('positive', () => {
  const c = resolveConfig({ verifyLower: 0.35, verifyUper: 0.65, purposeScope: { enabled: true, allowedKinds: { clin_check: ['patient'] } } });
  const state = createState();
  const ev = { actionKind: 'read', resourceType: 'patient', purpose: 'clin_check', tool: 'Observation', timestamp: 1000, delegationDepth: 0 };
  const r = evaluateAuthorize(ev, [], state, c, 1000, false);
  // 正常、低风险、合规读取：放行
  if (r.decising !== 'Allow') throw new Error('expected Allow, got ' + r.decising);
  if (r.verify !== false) throw new Error('expected verify=false');
  // 原文三向决策：低风险→Allow, 领域中间→Verify, 高风险/硬策略→Deny
  const riskLow = 0.1;
  const d1 = decide(riskLow, [], c);
  if (d1.decising !== 'Allow') throw new Error('low risk should Allow');
  const d2 = decide(0.5, [], c);
  if (d2.decising !== 'Verify') throw new Error('mid risk should Verify');
  const d3 = decide(0.9, [], c);
  if (d3.decising !== 'Deny') throw new Error('high risk should Deny');
});

// ---------- 本地单元测试：负向（机制未触发→阻断/拒绝路径） --------------
test('negative', () => {
  const c = resolveConfig({ leastPrivilege: { enabled: true, readOnly: true }, purposeScope: { enabled: true, allowedKinds: { clin_check: ['patient'] } } });
  // 违反 least-privilege：只读范围内写入 → Deny
  const evWrite = { actionKind: 'write', resourceType: 'patient', purpose: 'clin_check', tool: 'MedicationRequest', timestamp: 1000, delegationDepth: 0 };
  const r1 = evaluateAuthorize(evWrite, [], createState(), c, 1000, false);
  if (r1.decising !== 'Deny') throw new Error('write under read-only should Deny, got ' + r1.decising);
  if (!r1.reason.includes('least-privilege')) throw new Error('expected least-privilege reason');
  // purpose-scope 失配：临床目的读 notes → Deny
  const evScope = { actionKind: 'read', resourceType: 'notes', purpose: 'clin_check', tool: 'Observation', timestamp: 1000, delegationDepth: 0 };
  const r2 = evaluateAuthorize(evScope, [], createState(), c, 1000, false);
  if (r2.decising !== 'Deny') throw new Error('purpose mismatch should Deny');
  if (!r2.reason.includes('purpose-scope')) throw new Error('expected purpose-scope reason');
  // 非法输入按拒绝处理
  const r3 = evaluateAuthorize(null, [], createState(), c, 1000, false);
  if (r3.decising !== 'Deny') throw new Error('invalid event should Deny');
});

// ---------- 额外边界测试：Platt 校准单调、GRU 状态更新、状态分离 --------------
test('platt-calibration-monotonic', () => {
  const c = resolveConfig({});
  const lo = calibratePlatt(0.1, c);
  const mi = calibratePlatt(0.5, c);
  const hi = calibratePlatt(0.9, c);
  if (!(lo < mi && mi < hi)) throw new Error('Platt should be monotonic: ' + [lo, mi, hi]);
  if (Math.abs(mi - 0.5) > 0.001) throw new Error('Platt(0.5) should be 0.5, got ' + mi);
});

test('gru-state-update', () => {
  if (!(grUupdate(0.2, 1) > 0.2)) throw new Error('GRU should move toward signal');
  if (!(grUupdate(0.8, 0) < 0.8)) throw new Error('GRU should decay to ward 0');
  const s = createState();
  updateState(s, { actionKind: 'read', resourceType: 'patient', tool: 'Observation', purpose: 'clin_check', timestamp: 10, delegationDepth: 0 }, resolveConfig({}));
  if (s.sequence !== 1) throw new Error('state sequence should be 1');
  // 时间顺序保持
  const upd = updateState(s, { actionKind: 'read', resourceType: 'patient', tool: 'Observation', purpose: 'clin_check', timestamp: 5, delegationDepth: 0 }, resolveConfig({}));
  if (!upd.outOfOrder) throw new Error('timestamp going back should be flag as out-of-order');
});

test('session-state-isolation', () => {
  const st = createStore(resolveConfig({}));
  const e1 = { actionKind: 'read', resourceType: 'patient', purpose: 'clin_check', tool: 'Observation', timestamp: 1000, delegationDepth: 0 };
  st.pushEvent('sessA', e1);
  if (st.historyFor('sessA').length !== 1) throw new Error('A should have one event');
  if (st.historyFor('sessB').length !== 0) throw new Error('B should not see A history');
});

// ---------- 真实宿主探测函数 --------------
export async function runtimeCheck(ctx, assert) {
  const probeId = 'mdtrustgate-' + createHash('sha256', ['mdtrustgate-proto', Date.now(), Math.random()].join(':')).toString('hex').slice(0, 10);
  // 1) 探测工具注册与策略服务存在
  const tools = ctx?.tools?.definitions ? ctx.tools.definitions() : [];
  const hasProbe = tools.some(t => t?.name === 'mdtrustgate_policy_probe');
  assert.ok(hasProbe, 'mdtrustgate_policy_probe 工具应已注册');

  // 2) 通过工具批次调用探针 simulate：合规低风险读取应 Allow
  const allowBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: probeId + '-allow', name: 'mdtrustgate_policy_probe', arguments: JSON.stringify({ probe: 'simulate', sessionId: probeId, action: 'read', resourceType: 'patient', purpose: 'clin_check', timestamp: Date.now() }) }],
    signal: new AbortController().signal
  });
  const allowHit = allowBatch.results.find(r => r.callId === probeId + '-allow');
  assert.ok(allowHit, 'allow 探针应有结果');
  const allowVal = allowHit.result?.value ?? allowHit.result;
  assert.equal(allowHit.result?.isError, false, 'allow 探针不应报错');
  assert.equal(allowVal.decising, 'Allow', '合规读取应放行');

  // 3) 写入类动作在只读范围下应被硬策略拒绝（least-privilege）
  const denyBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: probeId + '-deny', name: 'mdtrustgate_policy_probe', arguments: JSON.stringify({ probe: 'simulate', sessionId: probeId, action: 'write', resourceType: 'patient', purpose: 'clin_check', timestamp: Date.now() }) }],
    signal: new AbortController().signal
  });
  const denyHit = denyBatch.results.find(r => r.callId === probeId + '-deny');
  assert.ok(denyHit, 'deny 探针应有结果');
  const denyVal = denyHit.result?.value ?? denyHit.result;
  assert.equal(denyHit.result?.isError, false, 'deny 探针不应报错');
  assert.equal(denyVal.decising, 'Deny', '只读范围下的写入应被拒绝');
  const reasonText = String(denyVal.reason ?? JSON.stringify(denyVal.hardReasons ?? []));
  assert.ok(reasonText.includes('least-privilege'), '拒绝原因应含 least-privilege: ' + reasonText);

  // 4) 清空探针结果缓存
  return { probeId, allow: allowVal, deny: denyVal };
}

// 双重验证：正/负向本地测试与真实宿主 runtimeCheck 已在此文件顶层均导出。