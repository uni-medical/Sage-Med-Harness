// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  DEFAULT_CONSTRAINTS,
  DEFAULT_RECORD_TYPE,
  PLUGIN_RECORD_PATTERN,
  assertPluginRecordType,
  directionSign,
  normalizedViolation,
  isFeasible,
  continuousAdmetScore,
  normalizeEvaluation,
  countUniqueEvaluations,
  uniqueEvaluations,
  targetAucTop10,
  aaAuc,
  paretoHypervolume,
  phv,
  runMetrics,
  aggregateRuns,
  aggregateTaskRuns,
  ablationComparison,
} from './index.mjs';

const feasibleProps = {
  MW: 300, logP: 2.0, QED: 0.7, SA: 3.0, CYP2D6: 0.1, hERG: 0.1, Caco2: -4.5,
};
const infeasibleProps = {
  MW: 600, logP: 2.0, QED: 0.7, SA: 3.0, CYP2D6: 0.1, hERG: 0.1, Caco2: -4.5,
};

function ev(molecule, targetScore, properties) {
  return { molecule, targetScore, properties };
}

test('exports name, inject and apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.equal(typeof apply, 'function');
});

test('default evaluation record type uses plugin: syntax', () => {
  assert.equal(DEFAULT_RECORD_TYPE, 'plugin:dsh-med-eval/evaluation');
  assert.ok(PLUGIN_RECORD_PATTERN.test(DEFAULT_RECORD_TYPE));
  assert.ok(PLUGIN_RECORD_PATTERN.test('plugin:dsh-med-eval/audit'));
  assert.equal(PLUGIN_RECORD_PATTERN.test('dsh-med/evaluation'), false);
  assert.equal(PLUGIN_RECORD_PATTERN.test('plugin:Bad_Name'), false);
  assert.throws(() => assertPluginRecordType('dsh-med/evaluation'), TypeError);
  assert.throws(() => assertPluginRecordType(''), TypeError);
  assert.equal(assertPluginRecordType(DEFAULT_RECORD_TYPE), DEFAULT_RECORD_TYPE);
});

test('directionSign maps max/min and rejects unknown', () => {
  assert.equal(directionSign('max'), 1);
  assert.equal(directionSign('min'), -1);
  assert.throws(() => directionSign('up'), TypeError);
});

test('normalizedViolation is zero at threshold and positive beyond', () => {
  const c = { id: 'MW', direction: 'max', threshold: 500, scale: 150 };
  assert.equal(normalizedViolation(500, c), 0);
  assert.equal(normalizedViolation(400, c), 0);
  assert.ok(Math.abs(normalizedViolation(650, c) - 1) < 1e-12);
  const lower = { id: 'QED', direction: 'min', threshold: 0.3, scale: 0.2 };
  assert.equal(normalizedViolation(0.3, lower), 0);
  assert.ok(Math.abs(normalizedViolation(0.1, lower) - 1) < 1e-12);
  // 恰在阈值算可行，越界 1e-9 即不可行（式 (1) 含等号）。
  const boundary = { ...feasibleProps, MW: 500 };
  assert.equal(isFeasible(boundary), true);
  assert.equal(isFeasible({ ...feasibleProps, MW: 500 + 1e-9 }), false);
  assert.throws(() => normalizedViolation(NaN, c), TypeError);
  assert.throws(() => normalizedViolation(1, { ...c, scale: 0 }), RangeError);
});

test('isFeasible requires all constraints', () => {
  assert.equal(isFeasible(feasibleProps), true);
  assert.equal(isFeasible(infeasibleProps), false);
  assert.throws(() => isFeasible(null), TypeError);
  assert.throws(() => isFeasible({}), TypeError);
});

test('continuousAdmetScore is 0.5 at every threshold', () => {
  const atThreshold = {};
  for (const c of DEFAULT_CONSTRAINTS) atThreshold[c.id] = c.threshold;
  const s = continuousAdmetScore(atThreshold);
  assert.ok(Math.abs(s - 0.5) < 1e-9);
  const good = continuousAdmetScore(feasibleProps);
  const bad = continuousAdmetScore(infeasibleProps);
  assert.ok(good > 0.5);
  assert.ok(bad < good);
});

test('normalizeEvaluation rejects malformed records', () => {
  assert.throws(() => normalizeEvaluation(null), TypeError);
  assert.throws(() => normalizeEvaluation({ molecule: '', targetScore: 1, properties: {} }), TypeError);
  assert.throws(() => normalizeEvaluation({ molecule: 'C', targetScore: NaN, properties: {} }), TypeError);
  assert.throws(() => normalizeEvaluation({ molecule: 'C', targetScore: 1, properties: null }), TypeError);
});

test('normalizeEvaluation keeps only molecule, targetScore and properties', () => {
  const n = normalizeEvaluation({
    molecule: 'CCO', targetScore: 0.4, properties: feasibleProps,
    metrics: { aaAuc: 0.99, targetAucTop10: 1, phv: 9 }, aaAuc: 0.99,
  });
  assert.deepEqual(Object.keys(n).sort(), ['molecule', 'properties', 'targetScore']);
});

test('countUniqueEvaluations deduplicates by molecule', () => {
  const list = [ev('C', 1, feasibleProps), ev('C', 2, feasibleProps), ev('CC', 3, feasibleProps)];
  assert.equal(countUniqueEvaluations(list), 2);
  assert.equal(uniqueEvaluations(list).length, 2);
  assert.equal(uniqueEvaluations(list)[0].targetScore, 1);
});

test('targetAucTop10 integrates running top-10 over horizon', () => {
  const list = [ev('C', 1, feasibleProps)];
  assert.ok(Math.abs(targetAucTop10(list, 10) - 1) < 1e-12);
  const two = [ev('C', 1, feasibleProps), ev('CC', 3, feasibleProps)];
  // n=1: 1; n=2..10: 2 -> (1 + 9*2)/10 = 1.9
  assert.ok(Math.abs(targetAucTop10(two, 10) - 1.9) < 1e-12);
  assert.equal(targetAucTop10([], 10), 0);
  assert.throws(() => targetAucTop10([], -1), TypeError);
});

test('targetAucTop10 keeps only top 10 scores', () => {
  const list = [];
  for (let i = 0; i < 12; i += 1) list.push(ev(`M${i}`, i + 1, feasibleProps));
  const auc = targetAucTop10(list, 12);
  // n=1..10 running mean of 1..n; n=11 keeps 2..11 (mean 6.5); n=12 keeps 3..12 (mean 7.5)
  let expected = 0;
  for (let n = 1; n <= 10; n += 1) expected += (n + 1) / 2;
  expected += 6.5 + 7.5;
  expected /= 12;
  assert.ok(Math.abs(auc - expected) < 1e-12);
});

test('aaAuc ignores infeasible molecules', () => {
  const list = [ev('C', 0.9, infeasibleProps), ev('CC', 0.4, feasibleProps)];
  // n=1: no feasible -> 0; n=2..10: 0.4 -> 9*0.4/10 = 0.36
  assert.ok(Math.abs(aaAuc(list, 10) - 0.36) < 1e-12);
  assert.equal(aaAuc([ev('C', 0.9, infeasibleProps)], 10), 0);
});

test('paretoHypervolume computes dominated area with reference point', () => {
  assert.equal(paretoHypervolume([]), 0);
  assert.ok(Math.abs(paretoHypervolume([[1, 1]]) - 1) < 1e-12);
  // front (2,1),(1,2): area = (1-0)*2 + (2-1)*1 = 3
  assert.ok(Math.abs(paretoHypervolume([[2, 1], [1, 2]]) - 3) < 1e-12);
  // three-step front (1,3),(2,2),(3,1): union area = 3 + 2 + 1 = 6
  assert.ok(Math.abs(paretoHypervolume([[3, 1], [2, 2], [1, 3]]) - 6) < 1e-12);
  // dominated point does not add area
  assert.ok(Math.abs(paretoHypervolume([[2, 1], [1, 2], [0.5, 0.5]]) - 3) < 1e-12);
  assert.ok(Math.abs(paretoHypervolume([[2, 1], [1, 2], [1.5, 0.5]]) - 3) < 1e-12);
  // 参考点非零时按相对参考点的面积计算
  assert.ok(Math.abs(paretoHypervolume([[2, 2]], [1, 1]) - 1) < 1e-12);
  assert.throws(() => paretoHypervolume([[1]]), TypeError);
});

test('phv uses target and continuous ADMET score', () => {
  const list = [ev('C', 1, feasibleProps)];
  const admet = continuousAdmetScore(feasibleProps);
  assert.ok(Math.abs(phv(list) - 1 * admet) < 1e-12);
});

test('runMetrics returns all three metrics and unique count', () => {
  const list = [ev('C', 1, feasibleProps), ev('C', 1, feasibleProps), ev('CC', 0.5, infeasibleProps)];
  const m = runMetrics(list, { horizon: 10 });
  assert.equal(m.uniqueEvaluations, 2);
  assert.ok(m.targetAucTop10 > 0);
  assert.ok(m.aaAuc > 0);
  assert.ok(m.phv > 0);
});

test('aggregateRuns uses t critical value for n=5', () => {
  const r = aggregateRuns([1, 2, 3, 4, 5]);
  assert.equal(r.n, 5);
  assert.ok(Math.abs(r.mean - 3) < 1e-12);
  assert.ok(Math.abs(r.sd - Math.sqrt(2.5)) < 1e-12);
  assert.ok(Math.abs(r.halfWidth - 2.776445 * Math.sqrt(2.5) / Math.sqrt(5)) < 1e-12);
  assert.throws(() => aggregateRuns([]), TypeError);
});

test('aggregateTaskRuns averages within task then across runs', () => {
  const r = aggregateTaskRuns([[1, 2], [3, 4]]);
  assert.deepEqual(r.perRun, [2, 3]);
  assert.ok(Math.abs(r.mean - 2.5) < 1e-12);
  assert.throws(() => aggregateTaskRuns([[1, 2], [3]]), TypeError);
});

test('ablationComparison reports signed deltas', () => {
  const full = { targetAucTop10: 1, aaAuc: 0.5, phv: 0.8 };
  const variant = { targetAucTop10: 0.9, aaAuc: 0.25, phv: 0.6 };
  const out = ablationComparison(full, variant);
  assert.ok(Math.abs(out.aaAuc.delta + 0.25) < 1e-12);
  assert.ok(Math.abs(out.aaAuc.relative + 0.5) < 1e-12);
  assert.throws(() => ablationComparison(full, null), TypeError);
});

test('apply provides service and enforces budget', () => {
  const provided = {};
  const ctx = { provide(k, v) { provided[k] = v; }, on() {} };
  const svc = apply(ctx, { horizon: 10, maxEvaluations: 2 });
  assert.equal(provided.dshMedEvalBudgetedSearch, svc);
  assert.equal(svc.recordType, DEFAULT_RECORD_TYPE);
  assert.equal(svc.record('s1', ev('C', 1, feasibleProps)).accepted, true);
  assert.equal(svc.record('s1', ev('C', 1, feasibleProps)).reason, 'duplicate-molecule');
  assert.equal(svc.record('s1', ev('CC', 1, feasibleProps)).accepted, true);
  assert.equal(svc.record('s1', ev('CCC', 1, feasibleProps)).reason, 'budget-exceeded');
  assert.equal(svc.budget('s1').used, 2);
  assert.equal(svc.budget('s1').overBudget, true);
  assert.equal(svc.record('s1', { molecule: 'C', targetScore: NaN, properties: {} }).reason, 'invalid-evaluation');
  assert.ok(svc.diagnostics().length >= 2);
  assert.ok(svc.metrics('s1').uniqueEvaluations === 2);
  assert.equal(svc.metrics('unknown'), null);
});

test('apply records only the declared plugin: session events', () => {
  const provided = {};
  const handlers = [];
  const ctx = { provide(k, v) { provided[k] = v; }, on(type, fn) { handlers.push({ type, fn }); } };
  const svc = apply(ctx, { horizon: 10 });
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].type, 'session/event');

  const dispatch = (session, event) => {
    for (const h of handlers) h.fn(session, event);
  };
  const session = { id: 'session-1' };

  // 旧的非 ignorable 事件名不再被折叠。
  dispatch(session, { type: 'dsh-med/evaluation', data: ev('OLD', 0.4, feasibleProps) });
  assert.equal(svc.budget('session-1').used, 0);
  // 普通会话事件不消耗评估预算。
  dispatch(session, {
    type: 'user/message',
    data: { id: 'm1', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } },
  });
  assert.equal(svc.budget('session-1').used, 0);

  dispatch(session, { type: DEFAULT_RECORD_TYPE, data: ev('CCO', 0.4, feasibleProps), ignorable: true });
  dispatch(session, { type: DEFAULT_RECORD_TYPE, data: ev('CCO', 0.99, feasibleProps), ignorable: true });
  dispatch(session, { type: DEFAULT_RECORD_TYPE, data: ev('', 0.5, feasibleProps), ignorable: true });
  assert.equal(svc.budget('session-1').used, 1, '插件记录折叠为唯一评估序列，重复/非法记录不计数');
  assert.ok(Math.abs(svc.metrics('session-1').aaAuc - 0.4) < 1e-12);
  assert.ok(svc.diagnostics().some((d) => d.kind === 'invalid-evaluation' && d.sessionId === 'session-1'));
  assert.equal(svc.budget('session-2').used, 0, '会话之间相互隔离');
});

test('apply honours a custom plugin: record type', () => {
  const provided = {};
  const handlers = [];
  const ctx = { provide(k, v) { provided[k] = v; }, on(type, fn) { handlers.push({ type, fn }); } };
  const svc = apply(ctx, { horizon: 10, recordType: 'plugin:dsh-med-eval/audit' });
  assert.equal(svc.recordType, 'plugin:dsh-med-eval/audit');
  const session = { id: 's-audit' };
  handlers[0].fn(session, { type: 'plugin:dsh-med-eval/evaluation', data: ev('C', 0.4, feasibleProps) });
  assert.equal(svc.budget('s-audit').used, 0);
  handlers[0].fn(session, { type: 'plugin:dsh-med-eval/audit', data: ev('C', 0.4, feasibleProps) });
  assert.equal(svc.budget('s-audit').used, 1);
});

test('apply rejects invalid config', () => {
  const ctx = { provide() {}, on() {} };
  assert.throws(() => apply(ctx, { horizon: -1 }), TypeError);
  assert.throws(() => apply(ctx, { constraints: [] }), TypeError);
  assert.throws(() => apply(ctx, { recordType: 'dsh-med/evaluation' }), TypeError);
  assert.throws(() => apply(ctx, { recordType: 'plugin:UPPER/x' }), TypeError);
  assert.throws(() => apply(null), TypeError);
});

// ---- 真实 DSH Profile 运行时检查 ----
// 宿主以 runtimeCheck(ctx, assert, { entryId, role }) 调用；评估事实必须经真实会话中的
// ignorable plugin: 记录（SDK appendPluginRecord）进入 session/event 钩子。
// 不伪造 ctx、不手拼原生 turn/step/生命周期事件。
function serviceOf(ctx) {
  const viaReflect = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('dshMedEvalBudgetedSearch') : undefined;
  return viaReflect || ctx.dshMedEvalBudgetedSearch;
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) assert.equal(role, 'evaluationFeedback');
  if (entryId !== undefined) assert.ok(entryId, 'entryId is required');
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create is required');
  assert.ok(ctx.loader && typeof ctx.loader.import === 'function', 'ctx.loader.import is required to load the host SDK');

  const service = serviceOf(ctx);
  assert.ok(service, 'evaluation service must be provided by the plugin');
  const recordType = service.recordType;
  assert.ok(PLUGIN_RECORD_PATTERN.test(recordType), `recordType must be a plugin: record, got ${recordType}`);

  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk.appendPluginRecord, 'function', 'host SDK must export appendPluginRecord');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'session must support append');
  const sessionId = session.id || session.sessionId;
  assert.ok(sessionId, 'session must expose an id');

  const before = service.budget(sessionId);
  assert.equal(before.used, 0);
  assert.equal(before.maxEvaluations, 1000, '默认评估预算为论文的 1000 次唯一调用视界');
  assert.equal(service.metrics(sessionId), null, '未记录评估时不得伪造指标');
  assert.equal(service.metrics('not-a-real-session'), null, '未知会话不得返回指标');

  const append = async (payload) => {
    await sdk.appendPluginRecord(session, recordType, payload);
    await settle();
  };

  await append(ev('CCO', 0.4, feasibleProps));
  assert.equal(service.budget(sessionId).used, 1, '真实 plugin: 记录必须消耗一个唯一评估名额');
  assert.ok(Math.abs(service.metrics(sessionId).aaAuc - 0.4) < 1e-12);

  await append({
    ...ev('CCN', 0.9, infeasibleProps),
    metrics: { aaAuc: 0.99, targetAucTop10: 1, phv: 9 },
    aaAuc: 0.99,
  });
  const after = service.budget(sessionId);
  assert.equal(after.used, 2, '第二条不同分子的评估应消耗第二个名额');
  assert.equal(after.remaining, after.maxEvaluations - 2);

  const metrics = service.metrics(sessionId);
  assert.ok(metrics, 'metrics must be available after events');
  assert.equal(metrics.uniqueEvaluations, 2);
  assert.ok(metrics.targetAucTop10 > 0, 'target AUC must be positive');
  assert.ok(Math.abs(metrics.aaAuc - 0.4) < 1e-9, 'AA-AUC 只取可行分子的运行最优，不可行的 0.9 不得进入');
  assert.ok(metrics.aaAuc < metrics.targetAucTop10, 'AA-AUC must be below target AUC when the best molecule is infeasible');
  assert.ok(metrics.phv > 0, 'PHV must be positive');

  // 重复分子不计数、不覆盖首次记录。
  await append(ev('CCO', 0.99, feasibleProps));
  assert.equal(service.budget(sessionId).used, 2, 'duplicate molecule must not consume budget');
  assert.equal(service.evaluations(sessionId).map((e) => e.molecule).join(','), 'CCO,CCN');

  // 非法记录被拒并产生诊断，不改变指标。
  await append(ev('', 0.5, feasibleProps));
  assert.equal(service.budget(sessionId).used, 2);
  assert.ok(Math.abs(service.metrics(sessionId).aaAuc - 0.4) < 1e-9);
  assert.ok(service.diagnostics().some((d) => d.kind === 'invalid-evaluation' && d.sessionId === sessionId));

  // 非评估事件不消耗评估预算。
  session.append('user/message', {
    id: `runtime-check-${Date.now()}`,
    role: 'user',
    content: [{ type: 'text', text: '请继续优化目标分子。' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  await settle();
  assert.equal(service.budget(sessionId).used, 2, '非评估事件不得消耗评估预算');

  // 会话重放：评估记录必须由 SDK 标注 ignorable 且可用 session-query 读回。
  const snapshot = await ctx.sessionQuery.readSession(sessionId);
  assert.equal(snapshot.session.id, sessionId);
  const recorded = snapshot.events.filter((e) => e.type === recordType);
  assert.equal(recorded.length, 4, '四条评估记录都应保留在宿主事件流中');
  assert.ok(recorded.every((e) => e.ignorable === true), '评估记录必须标记 ignorable');
  assert.ok(!snapshot.events.some((e) => e.type === 'dsh-med/evaluation'), '不得写入旧的自定义事件名');

  const agg = service.aggregate([metrics.targetAucTop10, metrics.targetAucTop10]);
  assert.equal(agg.n, 2);
  assert.ok(Math.abs(agg.mean - metrics.targetAucTop10) < 1e-12);

  const ablation = service.ablation(metrics, { ...metrics, aaAuc: metrics.aaAuc / 2 });
  assert.ok(ablation.aaAuc.delta < 0, 'ablation must report a negative AA-AUC delta');

  return { sessionId, metrics, budget: after };
}