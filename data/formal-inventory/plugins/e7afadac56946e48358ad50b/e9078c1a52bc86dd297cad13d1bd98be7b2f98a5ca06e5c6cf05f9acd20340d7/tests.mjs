// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareToBenchmark,
  markerRecovery,
  silhouetteScore,
  auroc,
  auprc,
  buildFeedback,
  apply,
} from './index.mjs';

const SERVICE_NAME = 'evalFeedbackBenchmarkService';
const RECORD_TYPE = 'plugin:eval-feedback-benchmark/feedback';

// ---------- 单元测试（期望值独立构造） ----------

test('compareToBenchmark: 完全一致', () => {
  const r = compareToBenchmark({ a: 'human', b: 'mouse' }, { a: 'human', b: 'mouse' });
  assert.equal(r.accuracy, 1);
  assert.equal(r.disagreements.length, 0);
  assert.deepEqual(r.confusion, { 'human=>human': 1, 'mouse=>mouse': 1 });
});

test('compareToBenchmark: 部分分歧与缺失预测', () => {
  const r = compareToBenchmark({ a: 'human' }, { a: 'human', b: 'mouse' });
  assert.equal(r.total, 2);
  assert.equal(r.agree, 1);
  assert.equal(r.accuracy, 0.5);
  assert.equal(r.disagreements.length, 1);
  assert.equal(r.disagreements[0].key, 'b');
  assert.equal(r.disagreements[0].predicted, null);
});

test('compareToBenchmark: 非法输入', () => {
  assert.throws(() => compareToBenchmark(null, {}), TypeError);
  assert.throws(() => compareToBenchmark({}, {}), RangeError);
});

test('markerRecovery: 已知回收率', () => {
  const r = markerRecovery(['g1', 'g2', 'g3', 'g4'], ['g1', 'g3', 'g9'], 3);
  assert.equal(r.topN, 3);
  assert.equal(r.recovered, 2);
  assert.equal(r.coverage, 2 / 3);
  assert.equal(r.jaccard, 2 / 4);
});

test('markerRecovery: 边界与非法输入', () => {
  const r = markerRecovery([], ['g1'], 200);
  assert.equal(r.coverage, 0);
  assert.throws(() => markerRecovery([], [], 200), RangeError);
  assert.throws(() => markerRecovery([], ['g1'], 0), RangeError);
});

test('silhouetteScore: 两组明显分离', () => {
  const pts = [[0, 0], [0, 1], [10, 10], [10, 11]];
  const labels = ['a', 'a', 'b', 'b'];
  const r = silhouetteScore(pts, labels);
  assert.ok(r.mean > 0.9);
  assert.equal(r.perPoint.length, 4);
});

test('silhouetteScore: 重叠数据接近 0 或负', () => {
  const pts = [[0, 0], [1, 0], [0, 1], [1, 1]];
  const labels = ['a', 'b', 'b', 'a'];
  const r = silhouetteScore(pts, labels);
  assert.ok(r.mean < 0.1);
});

test('silhouetteScore: 非法输入', () => {
  assert.throws(() => silhouetteScore([[0]], ['a']), RangeError);
  assert.throws(() => silhouetteScore([[0], [1]], ['a', 'a']), RangeError);
  assert.throws(() => silhouetteScore([[0], [1]], ['a', 'b', 'c']), RangeError);
});

test('auroc: 完美分离为 1，完全反转为 0', () => {
  assert.equal(auroc([0.9, 0.8, 0.2, 0.1], [1, 1, 0, 0]), 1);
  assert.equal(auroc([0.1, 0.2, 0.8, 0.9], [1, 1, 0, 0]), 0);
});

test('auroc: 平局按 0.5 计', () => {
  assert.equal(auroc([0.5, 0.5], [1, 0]), 0.5);
});

test('auroc: 非法输入', () => {
  assert.throws(() => auroc([0.5], [1]), RangeError);
  assert.throws(() => auroc([0.5, 0.5], [1, 2]), RangeError);
});

test('auprc: 完美排序为 1', () => {
  assert.equal(auprc([0.9, 0.8, 0.2, 0.1], [1, 1, 0, 0]), 1);
});

test('auprc: 已知平均精度', () => {
  // 排序后 truth: 1,0,1 -> precision@1=1, recall 1/2; precision@3=2/3, recall 1
  const ap = auprc([0.9, 0.5, 0.4], [1, 0, 1]);
  assert.ok(Math.abs(ap - (0.5 * 1 + 0.5 * (2 / 3))) < 1e-9);
});

test('auprc: 非法输入', () => {
  assert.throws(() => auprc([0.5], [0]), RangeError);
});

test('buildFeedback: 全部通过', () => {
  const r = buildFeedback({ accuracy: 0.95, markerCoverage: 0.8, technicalSilhouette: 0.1, auroc: 0.9 });
  assert.equal(r.passed, true);
  assert.equal(r.rules.length, 0);
});

test('buildFeedback: 触发多条规则', () => {
  const r = buildFeedback({ accuracy: 0.5, markerCoverage: 0.1, technicalSilhouette: 0.5, auroc: 0.3 });
  assert.equal(r.passed, false);
  assert.equal(r.rules.length, 4);
  const ids = r.rules.map((x) => x.rule).join(',');
  assert.match(ids, /accuracy/);
  assert.match(ids, /marker-coverage/);
  assert.match(ids, /silhouette/);
  assert.match(ids, /auroc/);
});

test('buildFeedback: 阈值可覆盖，缺失指标不触发规则', () => {
  assert.equal(buildFeedback({ accuracy: 0.5 }, { minAccuracy: 0.4 }).passed, true);
  assert.equal(buildFeedback({ accuracy: 0.5 }, { minAccuracy: 0.99 }).passed, false);
  assert.equal(buildFeedback({}).passed, true);
});

test('buildFeedback: 非法输入', () => {
  assert.throws(() => buildFeedback(null), TypeError);
});

// ---------- 插件装配（假宿主） ----------

/** 构造最小 ctx：记录 provide/on，并用假 loader 提供可观测的 appendPluginRecord。 */
function fakeContext() {
  const provided = new Map();
  const listeners = [];
  const appended = [];
  const hostModule = {
    appendPluginRecord(session, type, data) {
      appended.push({ sessionId: session.id, type, data });
    },
  };
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    on(event, callback, options) {
      listeners.push({ event, callback, options });
    },
    reflect: {
      get(key) {
        return key === 'loader' ? { import: async () => hostModule } : undefined;
      },
    },
  };
  return { ctx, provided, listeners, appended };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('apply: 注册服务并暴露纯逻辑', () => {
  const { ctx, provided } = fakeContext();
  const svc = apply(ctx, {});
  assert.equal(typeof svc, 'object');
  assert.equal(provided.get(SERVICE_NAME), svc);
  for (const fn of ['compareToBenchmark', 'markerRecovery', 'silhouetteScore', 'auroc', 'auprc', 'buildFeedback', 'record', 'list', 'summary']) {
    assert.equal(typeof svc[fn], 'function', `${fn} must be a function`);
  }
});

test('record: 生成反馈并进入 list/summary', () => {
  const { ctx } = fakeContext();
  const svc = apply(ctx, {});
  const rec = svc.record({ task: 'bench-organism-labels', metrics: { accuracy: 0.5, auroc: 0.4 } });
  assert.equal(rec.feedback.passed, false);
  assert.equal(rec.feedback.rules.length, 2);
  assert.equal(svc.list().length, 1);
  assert.deepEqual(svc.summary(), { total: 1, failed: 1, passed: 0 });
  const ok = svc.record({ task: 'pass-case', metrics: { accuracy: 0.95, auroc: 0.9 } });
  assert.equal(ok.feedback.passed, true);
  assert.deepEqual(svc.summary(), { total: 2, failed: 1, passed: 1 });
});

test('record: 非法输入不改变状态', () => {
  const { ctx } = fakeContext();
  const svc = apply(ctx, {});
  svc.record({ task: 'keep', metrics: { accuracy: 0.95 } });
  assert.throws(() => svc.record(null), TypeError);
  assert.equal(svc.list().length, 1);
  assert.equal(svc.summary().total, 1);
});

test('apply: 反馈经回合事件写入 plugin 扩展记录', async () => {
  const { ctx, listeners, appended } = fakeContext();
  const svc = apply(ctx, {});
  assert.equal(await svc.ready, true, 'host session module must be located');
  const listener = listeners.find((l) => l.event === 'session/event');
  assert.ok(listener, 'session/event listener must be registered');
  assert.equal(listener.options && listener.options.global, true);

  const session = { id: 'session-1' };
  svc.record({ task: 'marker-recovery-blood', metrics: { markerCoverage: 0.2 } });
  assert.equal(appended.length, 0, 'record() must not append synchronously');

  listener.callback(session, { type: 'turn/start', data: { turn: { id: 't1' } } });
  await tick();

  assert.equal(appended.length, 1);
  assert.equal(appended[0].sessionId, 'session-1');
  assert.equal(appended[0].type, RECORD_TYPE);
  assert.match(appended[0].type, /^plugin:[a-z0-9-]+(\/[a-z0-9-]+)+$/);
  assert.equal(appended[0].data.task, 'marker-recovery-blood');
  assert.equal(appended[0].data.feedback.passed, false);
  assert.match(JSON.stringify(appended[0].data.feedback), /marker-coverage/);

  // 无关事件不写记录
  listener.callback(session, { type: 'step/start' });
  await tick();
  assert.equal(appended.length, 1);
  assert.equal(svc.list().length, 1);
});

// ---------- 真实 DSH Profile 运行时检查 ----------

const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]);

export async function runtimeCheck(ctx, assert, options = {}) {
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'real ctx.reflect.get must be available');

  // 1) 服务已在真实 Profile 中注册（纯扩展服务，不接管 AgentFactory/ReAct）
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, `${SERVICE_NAME} must be provided`);
  assert.equal(typeof svc.record, 'function');
  assert.equal(typeof svc.compareToBenchmark, 'function');
  assert.equal(String(options.role ?? 'evaluationFeedback'), 'evaluationFeedback');

  // 2) 纯逻辑在真实宿主中给出确定结果
  const cmp = svc.compareToBenchmark({ x: 'human' }, { x: 'human', y: 'mouse' });
  assert.equal(cmp.accuracy, 0.5);
  assert.equal(cmp.total, 2);
  assert.equal(cmp.agree, 1);
  assert.equal(cmp.disagreements.length, 1);
  assert.equal(cmp.disagreements[0].predicted, null);
  assert.equal(svc.buildFeedback({ accuracy: 0.5, auroc: 0.4 }).passed, false);
  assert.equal(svc.buildFeedback({ accuracy: 0.95, auroc: 0.9 }).passed, true);

  // 3) 写入链路：宿主 session 模块必须可定位，否则反馈摘要无法落到会话日志
  assert.equal(typeof svc.ready, 'object', 'service must expose readiness');
  assert.equal(
    await withTimeout(svc.ready, 5000, 'host session module discovery'),
    true,
    'appendPluginRecord must be reachable from the real runtime',
  );

  // 4) 反馈登记与汇总
  const before = svc.summary();
  const failed = svc.record({ task: 'runtime-check-failing', metrics: { accuracy: 0.5, auroc: 0.4 } });
  assert.equal(failed.feedback.passed, false);
  assert.ok(failed.feedback.rules.length >= 2);
  const passedRec = svc.record({ task: 'runtime-check-passing', metrics: { accuracy: 0.95, auroc: 0.9 } });
  assert.equal(passedRec.feedback.passed, true);
  const after = svc.summary();
  assert.equal(after.total, before.total + 2);
  assert.equal(after.passed + after.failed, after.total);
  assert.ok(after.failed >= before.failed + 1);

  const list = svc.list();
  const tasks = list.map((r) => r.task);
  assert.ok(tasks.includes('runtime-check-failing'));
  assert.ok(tasks.includes('runtime-check-passing'));
  const marker = list.find((r) => r.task === 'runtime-check-failing');
  assert.ok(marker.feedback.rules.some((x) => /accura/i.test(x.rule)));
  for (const rule of marker.feedback.rules) {
    assert.equal(typeof rule.value, 'number');
    assert.equal(typeof rule.threshold, 'number');
    assert.ok(String(rule.action ?? '').length > 0);
  }

  // 5) 拒绝非法输入
  assert.throws(() => svc.record(null), TypeError);
  assert.equal(svc.summary().total, after.total);
}