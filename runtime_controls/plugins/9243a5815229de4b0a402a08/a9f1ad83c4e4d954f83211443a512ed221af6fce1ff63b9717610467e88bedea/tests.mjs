// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  accuracy,
  macroPrecisionRecallF1,
  binaryAuc,
  topKAccuracy,
  topKPrecisionRecallF1,
  bootstrapMeanCI,
  pairedBootstrapTest,
  benjaminiHochberg,
  cohensD,
  validateSample,
  evaluateSample,
  createRng,
  apply,
  name,
  inject,
  __internals,
} from './index.mjs';

const { SERVICE_NAME, EVENT_NS, RECORD_NS, SAMPLE_EVENT_TYPES, isSampleEvent } = __internals;

/** 测试用最小宿主：只提供 apply 需要的 provide / on。 */
function fakeCtx(options = {}) {
  const handlers = [];
  const services = new Map();
  return {
    handlers,
    services,
    provide(serviceName, impl) {
      if (services.has(serviceName)) throw new Error(`service "${serviceName}" has been registered`);
      services.set(serviceName, impl);
    },
    on(eventName, handler) { handlers.push({ eventName, handler }); },
    ...options,
  };
}

function mustReject(fn, ctor, label) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  assert.ok(err, `${label} must throw`);
  assert.ok(err instanceof ctor, `${label} must throw ${ctor.name}, got ${err && err.name}: ${err && err.message}`);
  return err;
}

// ---------- 单元测试 ----------

test('accuracy: 基本与边界', () => {
  assert.equal(accuracy([1, 0, 1, 1], [1, 0, 0, 1]), 0.75);
  assert.equal(accuracy(['a'], ['a']), 1);
  assert.throws(() => accuracy([], []), RangeError);
  assert.throws(() => accuracy([1], [1, 2]), RangeError);
  assert.throws(() => accuracy('x', []), TypeError);
});

test('macroPrecisionRecallF1: 手算期望', () => {
  // 类别 A: tp=1 fp=0 fn=1 -> p=1 r=0.5 f1=2/3
  // 类别 B: tp=1 fp=1 fn=0 -> p=0.5 r=1 f1=2/3
  const r = macroPrecisionRecallF1(['A', 'A', 'B'], ['A', 'B', 'B']);
  assert.equal(r.classes, 2);
  assert.ok(Math.abs(r.precision - 0.75) < 1e-12);
  assert.ok(Math.abs(r.recall - 0.75) < 1e-12);
  assert.ok(Math.abs(r.f1 - 2 / 3) < 1e-12);
});

test('binaryAuc: 完美分离与并列', () => {
  assert.equal(binaryAuc([0, 0, 1, 1], [0.1, 0.2, 0.8, 0.9]), 1);
  assert.equal(binaryAuc([0, 1], [0.5, 0.5]), 0.5);
  assert.throws(() => binaryAuc([1, 1], [0.1, 0.2]), RangeError);
  assert.throws(() => binaryAuc([0, 1], [0.1, NaN]), TypeError);
});

test('topKAccuracy / topKPrecisionRecallF1', () => {
  const yTrue = ['a', 'b', 'c'];
  const ranked = [['x', 'a', 'y'], ['b', 'z', 'w'], ['q', 'r', 's']];
  assert.ok(Math.abs(topKAccuracy(yTrue, ranked, 3) - 2 / 3) < 1e-12);
  const prf = topKPrecisionRecallF1(yTrue, ranked, 3);
  assert.ok(Math.abs(prf.precision - (1 / 3 + 1 / 3 + 0) / 3) < 1e-12);
  assert.ok(Math.abs(prf.recall - 2 / 3) < 1e-12);
  assert.throws(() => topKAccuracy(yTrue, ranked, 0), RangeError);
});

test('bootstrapMeanCI: 确定性种子与区间包含均值', () => {
  const values = [1, 2, 3, 4, 5];
  const a = bootstrapMeanCI(values, { resamples: 200, seed: 42 });
  const b = bootstrapMeanCI(values, { resamples: 200, seed: 42 });
  assert.deepEqual(a, b);
  assert.equal(a.mean, 3);
  assert.ok(a.lower <= a.mean && a.mean <= a.upper);
  assert.throws(() => bootstrapMeanCI([], {}), RangeError);
});

test('pairedBootstrapTest: 明显差异 p 小', () => {
  const a = [0.9, 0.91, 0.89, 0.92, 0.9, 0.88, 0.91, 0.9];
  const b = [0.5, 0.51, 0.49, 0.52, 0.5, 0.48, 0.51, 0.5];
  const r = pairedBootstrapTest(a, b, { resamples: 500, seed: 7 });
  assert.ok(r.observedDiff > 0.3);
  assert.ok(r.pValue < 0.05);
  assert.throws(() => pairedBootstrapTest([1], [1, 2]), RangeError);
});

test('pairedBootstrapTest: 零差异不可能显著', () => {
  const a = [0.9, 0.8, 0.7, 1, 0.4];
  const r = pairedBootstrapTest(a, a.slice(), { resamples: 200, seed: 3 });
  assert.equal(r.observedDiff, 0);
  assert.equal(r.pValue, 1);
  assert.equal(r.ciLower, 0);
  assert.equal(r.ciUpper, 0);
});

test('benjaminiHochberg: 单调与边界', () => {
  const adj = benjaminiHochberg([0.01, 0.04, 0.03, 0.2]);
  assert.equal(adj.length, 4);
  for (const v of adj) assert.ok(v >= 0 && v <= 1);
  assert.deepEqual(benjaminiHochberg([]), []);
  assert.throws(() => benjaminiHochberg([1.5]), RangeError);
  // 与手算一致：m=4 -> [0.04, 0.04*? ...]，最小 p 放大 4 倍，且整体单调不减
  const adj2 = benjaminiHochberg([0.01, 0.04, 0.03]);
  assert.ok(Math.abs(adj2[0] - 0.03) < 1e-12);
  assert.ok(Math.abs(adj2[2] - 0.04) < 1e-12);
  assert.ok(Math.abs(adj2[1] - 0.04) < 1e-12);
});

test('cohensD: 已知方向与零方差', () => {
  const d = cohensD([2, 3, 4], [1, 2, 3]);
  assert.ok(d > 0);
  assert.equal(cohensD([1, 1, 1], [1, 1, 1]), 0);
  assert.throws(() => cohensD([1], [1, 2]), RangeError);
});

test('validateSample: 非法输入拒绝', () => {
  assert.throws(() => validateSample(null), TypeError);
  assert.throws(() => validateSample({ task: 'classification', yTrue: [], yPred: [] }), RangeError);
  assert.throws(() => validateSample({ task: 'classification', yTrue: [1], yPred: [1, 2] }), RangeError);
  assert.throws(() => validateSample({ task: 'unknown', yTrue: [1] }), RangeError);
  assert.equal(validateSample({ task: 'recommendation', yTrue: ['a'], rankedLists: [['a']] }), true);
});

test('evaluateSample: 分类与推荐', () => {
  const cls = evaluateSample({ task: 'classification', yTrue: [1, 0, 1], yPred: [1, 0, 0], yScore: [0.9, 0.1, 0.4] });
  assert.ok(Math.abs(cls.accuracy - 2 / 3) < 1e-12);
  assert.ok(typeof cls.auc === 'number');
  const rec = evaluateSample({ task: 'recommendation', yTrue: ['a'], rankedLists: [['a', 'b', 'c']] });
  assert.equal(rec.topKAccuracy, 1);
});

test('createRng: 确定性', () => {
  const a = createRng(123);
  const b = createRng(123);
  for (let i = 0; i < 5; i += 1) assert.equal(a(), b());
});

test('插件元数据', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.equal(__internals.SERVICE_NAME, 'edkdc-eval:evaluation');
  assert.equal(EVENT_NS, 'edkdc-eval/sample');
});

// ---------- 服务层：配对统计语义 ----------

test('service.compare: 同一评价自我比较不显著且区间退化到 0', () => {
  const ctx = fakeCtx();
  const service = apply(ctx, { seed: 5 });
  assert.equal(ctx.services.get(SERVICE_NAME), service, 'apply 必须通过 ctx.provide 注册服务');
  const sample = { task: 'classification', yTrue: [1, 1, 0, 0, 1, 0], yPred: [1, 0, 0, 1, 1, 0] };
  const id = service.record(sample);
  const cmp = service.compare(id, id, 'accuracy', { resamples: 300 });
  assert.equal(cmp.observedDiff, 0);
  assert.equal(cmp.pValue, 1);
  assert.equal(cmp.ciLower, 0);
  assert.equal(cmp.ciUpper, 0);
});

test('service.compare: 小差异不显著、大差异显著（配对 bootstrap 有真实分布）', () => {
  const ctx = fakeCtx();
  const service = apply(ctx, { seed: 5 });
  const n = 200;
  const yTrue = Array.from({ length: n }, (_, i) => (i < 100 ? 1 : 0));
  const predBest = yTrue.slice();
  const predNear = yTrue.slice();
  predNear[3] = predNear[3] === 1 ? 0 : 1; // 仅 1/200 对样本不同
  const predWorst = Array.from({ length: n }, (_, i) => (i < 50 ? 1 : i < 150 ? 0 : 1));
  const idBest = service.record({ task: 'classification', yTrue, yPred: predBest });
  const idNear = service.record({ task: 'classification', yTrue, yPred: predNear });
  const idWorst = service.record({ task: 'classification', yTrue, yPred: predWorst });

  const near = service.compare(idBest, idNear, 'accuracy', { resamples: 400 });
  assert.ok(Math.abs(near.observedDiff - 1 / 200) < 1e-12, `near diff got ${near.observedDiff}`);
  assert.ok(near.pValue > 0.05, `1/200 的配对差异不应显著，got p=${near.pValue}`);
  assert.ok(near.ciLower <= 0 && near.ciUpper >= 0, `near CI 必须跨 0，got [${near.ciLower}, ${near.ciUpper}]`);
  assert.ok(near.ciUpper > 0, 'near CI 上界应反映正差异而非退化单点');
  assert.equal(near.validResamples, 400);

  const far = service.compare(idBest, idWorst, 'accuracy', { resamples: 400 });
  assert.ok(Math.abs(far.observedDiff - 0.5) < 1e-12);
  assert.ok(far.pValue < 0.05);
  assert.ok(far.ciLower > 0, `far CI 下界必须为正，got [${far.ciLower}, ${far.ciUpper}]`);

  // 方向约定：compare(a, b) 的 observedDiff = metric(a) - metric(b)
  const reversed = service.compare(idNear, idBest, 'accuracy', { resamples: 400 });
  assert.ok(Math.abs(reversed.observedDiff + near.observedDiff) < 1e-12, 'compare(a,b) 与 compare(b,a) 必须反号');
  assert.equal(reversed.pValue, near.pValue, '双侧检验对交换顺序不敏感');
});

test('service.compare: 配对对齐与指标可用性校验', () => {
  const ctx = fakeCtx();
  const service = apply(ctx, { seed: 5 });
  const a = service.record({ task: 'classification', yTrue: [1, 0, 1, 0], yPred: [1, 0, 1, 1] });
  const b = service.record({ task: 'classification', yTrue: [1, 0, 1, 0], yPred: [0, 0, 1, 0] });
  const c = service.record({ task: 'classification', yTrue: [0, 1, 0, 1], yPred: [0, 1, 0, 1] });
  const d = service.record({ task: 'classification', yTrue: [1, 0], yPred: [1, 0] });
  const rec = service.record({ task: 'recommendation', yTrue: ['a'], rankedLists: [['a', 'b', 'c']] });

  mustReject(() => service.compare(a, c, 'accuracy'), RangeError, '不同标签对齐');
  mustReject(() => service.compare(a, d, 'accuracy'), RangeError, '不同配对长度');
  mustReject(() => service.compare(a, rec, 'accuracy'), RangeError, '不同 task');
  mustReject(() => service.compare(a, b, 'auc'), Error, '缺少 yScore 的 auc');
  mustReject(() => service.compare(a, b, 'nope'), Error, '未知指标');
  mustReject(() => service.compare(a, b, 'accuracy', { resamples: 0 }), RangeError, 'resamples 非正');
  assert.ok(service.compare(a, b, 'precision', { resamples: 100 }).pValue >= 0);
});

test('service.compareAll: 多指标 + BH 校正可达', () => {
  const ctx = fakeCtx();
  const service = apply(ctx, { seed: 9 });
  const yTrue = [1, 1, 0, 0, 1, 0, 1, 0];
  const idA = service.record({ task: 'classification', yTrue, yPred: [1, 1, 0, 0, 1, 1, 0, 0] });
  const idB = service.record({ task: 'classification', yTrue, yPred: [0, 0, 1, 1, 1, 0, 1, 1] });
  const rows = service.compareAll(idA, idB, ['accuracy', 'precision', 'recall', 'f1'], { resamples: 200 });
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.ok(row.pValue >= 0 && row.pValue <= 1);
    assert.ok(row.adjustedPValue >= row.pValue - 1e-12, 'BH 校正值不得小于原始 p 值');
    assert.ok(row.adjustedPValue <= 1);
  }
  const defaults = service.compareAll(idA, idB, undefined, { resamples: 100 });
  assert.ok(defaults.length >= 4, '默认指标集必须覆盖分类四指标');
  // 服务层的 BH/Cohen's d 与纯函数一致且确定性
  assert.deepEqual(service.adjustPValues([0.01, 0.2, 0.03]), benjaminiHochberg([0.01, 0.2, 0.03]));
  assert.equal(service.effectSize([2, 3, 4], [1, 2, 3]), cohensD([2, 3, 4], [1, 2, 3]));
});

// ---------- 事件采集：命名空间过滤与错误观测 ----------

test('session/event: 仅采集本插件命名空间，非法样本只记错误观测', () => {
  const ctx = fakeCtx();
  const service = apply(ctx, { seed: 1 });
  const listeners = ctx.handlers.filter((h) => h.eventName === 'session/event');
  assert.equal(listeners.length, 1, '必须注册且只注册一个 session/event 监听器');
  const emit = (session, event) => listeners[0].handler(session, event);
  const session = { id: 'session-1' };

  emit(session, { type: 'edkdc-eval/unrelated', data: { task: 'classification', yTrue: [1], yPred: [1] } });
  assert.equal(service.list().length, 0, '其他命名空间的事件不得被采集');
  assert.equal(service.observations().length, 0, '其他命名空间的事件不得产生观测');

  emit(session, { type: EVENT_NS, data: { task: 'classification', yTrue: [1, 0], yPred: [1, 0] } });
  assert.equal(service.list().length, 1);
  assert.equal(service.observations().length, 1);
  assert.equal(service.observations()[0].sessionId, 'session-1');
  assert.equal(service.observations()[0].sampleId, service.list()[0].id);

  emit(session, { type: EVENT_NS, data: { task: 'classification', yTrue: [], yPred: [] } });
  assert.equal(service.list().length, 1, '非法样本不得入库');
  const last = service.observations()[1];
  assert.equal(last.sessionId, 'session-1');
  assert.ok(typeof last.error === 'string' && last.error.length > 0, '非法样本必须留下错误观测');
  assert.equal(service.observations().length, 2);
});

test('apply: 同一 ctx 重复注册同名服务必须报错（前缀唯一性）', () => {
  const ctx = fakeCtx();
  apply(ctx, {});
  mustReject(() => apply(ctx, {}), Error, '重复注册');
  assert.ok(SERVICE_NAME.startsWith('edkdc-eval:'), '服务名必须带唯一前缀');
});

// ---------- 审计通道：plugin: 扩展记录（会话日志中唯一可重放的样本载体） ----------

test('isSampleEvent: 只认裸事件与 plugin: 扩展记录两个通道', () => {
  assert.equal(SAMPLE_EVENT_TYPES.length, 2);
  assert.deepEqual([...SAMPLE_EVENT_TYPES], [EVENT_NS, RECORD_NS]);
  assert.equal(EVENT_NS, 'edkdc-eval/sample');
  assert.equal(RECORD_NS, 'plugin:edkdc-eval/sample');
  assert.ok(RECORD_NS.startsWith('plugin:'), '审计通道必须落在宿主 plugin: 命名空间内');
  assert.equal(isSampleEvent({ type: EVENT_NS, data: {} }), true);
  assert.equal(isSampleEvent({ type: RECORD_NS, ignorable: true, data: {} }), true);
  for (const value of [null, undefined, 3, 'edkdc-eval/sample', {}, { type: 'test/unrelated' }, { type: 'plugin:other/x' }]) {
    assert.equal(isSampleEvent(value), false, `${JSON.stringify(value)} 不得被认作样本事件`);
  }
});

test('session/event: plugin: 扩展记录与裸事件走同一采集与观测路径', () => {
  const ctx = fakeCtx();
  const service = apply(ctx, { seed: 1 });
  const listeners = ctx.handlers.filter((h) => h.eventName === 'session/event');
  assert.equal(listeners.length, 1, '必须注册且只注册一个 session/event 监听器');
  const emit = (session, event) => listeners[0].handler(session, event);
  const session = { id: 'session-7' };
  const sample = { task: 'recommendation', yTrue: [1, 2, 3], rankedLists: [[1, 9, 8], [9, 2, 8], [9, 8, 7]] };

  emit(session, { type: 'plugin:other/x', ignorable: true, seq: 1, time: 1, data: sample });
  assert.equal(service.observations().length, 0, '其他 plugin: 记录不得被采集');

  // 宿主写入扩展记录时会 deep-freeze 事件体，采集不得尝试改写它
  const record = Object.freeze({ type: RECORD_NS, seq: 3, time: 1, ignorable: true, data: Object.freeze(sample) });
  emit(session, record);
  const obs = service.observations();
  assert.equal(obs.length, 1);
  assert.equal(obs[0].error, undefined);
  assert.equal(obs[0].sessionId, 'session-7');
  assert.equal(typeof obs[0].sampleId, 'string');
  assert.equal(service.list().length, 1);
  assert.equal(service.list()[0].task, 'recommendation');
  assert.equal(service.evaluate(obs[0].sampleId).topKAccuracy, 2 / 3);

  emit(session, { type: RECORD_NS, ignorable: true, seq: 4, time: 2, data: Object.freeze({ task: 'classification', yTrue: [], yPred: [] }) });
  const last = service.observations()[1];
  assert.equal(service.list().length, 1, '非法扩展记录不得入库');
  assert.match(String(last.error), /must not be empty/);
  assert.equal(last.sessionId, 'session-7');
});

// ---------- 真实 DSH Profile 运行时检查 ----------

/**
 * 运行在真实宿主 Profile 中：插件已由宿主加载并注册服务，这里只通过
 * ctx.reflect.get 读取已安装实例，绝不再次 apply（重复 provide 会直接失败）。
 */
export async function runtimeCheck(ctx, assertFn) {
  const check = assertFn ?? assert;
  check.ok(ctx, 'ctx is required');
  check.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get must exist（用于读取已安装服务）');
  check.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create must exist');

  const service = ctx.reflect.get(SERVICE_NAME);
  check.ok(service, `宿主必须已注册服务 ${SERVICE_NAME}`);
  for (const m of ['record', 'list', 'evaluate', 'compare', 'compareAll', 'observations', 'clear', 'adjustPValues', 'effectSize']) {
    check.equal(typeof service[m], 'function', `service.${m} must be a function`);
  }

  // 1) 分类指标：手算期望（yTrue=[1,1,0,0]，yPred=[1,0,0,0]，yScore=[0.9,0.4,0.1,0.05]）
  // ACC=3/4；类 1: tp=1,fp=0,fn=1 -> p=1,r=1/2,f1=2/3；
  // 类 0: tp=2,fp=1,fn=0 -> p=2/3,r=1,f1=4/5（第 2 个样本真值为 1 却预测为 0，
  // 在 one-vs-rest 下正是类 0 的假阳性）；宏 P=5/6、R=3/4、F1=11/15；AUC=1。
  const id = service.record({ task: 'classification', yTrue: [1, 1, 0, 0], yPred: [1, 0, 0, 0], yScore: [0.9, 0.4, 0.1, 0.05] });
  check.equal(typeof id, 'string');
  const metrics = service.evaluate(id);
  check.equal(metrics.accuracy, 0.75);
  check.ok(Math.abs(metrics.precision - 5 / 6) < 1e-12, `macro precision got ${metrics.precision}`);
  check.equal(metrics.recall, 0.75);
  check.ok(Math.abs(metrics.f1 - 11 / 15) < 1e-12, `macro F1 got ${metrics.f1}`);
  check.equal(metrics.auc, 1);
  // 输入改变必须改变输出：全部预测为正类时宏 P/R 明显变化
  const flippedId = service.record({ task: 'classification', yTrue: [1, 1, 0, 0], yPred: [1, 1, 1, 1] });
  const flipped = service.evaluate(flippedId);
  check.equal(flipped.accuracy, 0.5);
  check.ok(Math.abs(flipped.precision - 0.25) < 1e-12, `flipped macro precision got ${flipped.precision}`);
  check.ok(Math.abs(flipped.recall - 0.5) < 1e-12, `flipped macro recall got ${flipped.recall}`);

  // 2) 非法样本被拒绝
  mustReject(() => service.record({ task: 'classification', yTrue: [], yPred: [] }), RangeError, '空样本');
  mustReject(() => service.record({ task: 'nope', yTrue: [1] }), RangeError, '未知 task');
  mustReject(() => service.record({ task: 'classification', yTrue: [1], yPred: [1, 2] }), RangeError, '长度不一致');

  // 3) 真实 session 事件驱动采集（相对当前状态，兼容既有记录）
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  check.ok(session, 'session must be created');
  const listBefore = service.list().length;
  const obsBefore = service.observations().length;
  session.append(EVENT_NS, { task: 'recommendation', yTrue: ['a', 'b'], rankedLists: [['a', 'x', 'y'], ['z', 'b', 'w']] });
  check.equal(service.list().length, listBefore + 1, 'session event 必须被同步采集');
  const recId = service.list()[service.list().length - 1].id;
  check.equal(service.evaluate(recId).topKAccuracy, 1);
  session.append(`${EVENT_NS.replace('/sample', '')}/unrelated`, { task: 'classification', yTrue: [1], yPred: [1] });
  check.equal(service.list().length, listBefore + 1, '非本命名空间事件不得被采集');
  session.append(EVENT_NS, { task: 'classification', yTrue: [], yPred: [] });
  check.equal(service.list().length, listBefore + 1, '非法样本不得入库');
  const obs = service.observations();
  check.equal(obs.length, obsBefore + 2, '有效与非法事件各留下一条观测');
  check.equal(String(obs[obs.length - 1].sessionId), String(session.id));
  check.ok(typeof obs[obs.length - 1].error === 'string', '非法样本必须记录错误观测');

  // 4) 配对 bootstrap：自我比较不显著、小差异不显著、大差异显著
  const n = 200;
  const yTrue = Array.from({ length: n }, (_, i) => (i < 100 ? 1 : 0));
  const predBest = yTrue.slice();
  const predNear = yTrue.slice();
  predNear[7] = predNear[7] === 1 ? 0 : 1;
  const predWorst = Array.from({ length: n }, (_, i) => (i < 50 ? 1 : i < 150 ? 0 : 1));
  const idBest = service.record({ task: 'classification', yTrue, yPred: predBest });
  const idNear = service.record({ task: 'classification', yTrue, yPred: predNear });
  const idWorst = service.record({ task: 'classification', yTrue, yPred: predWorst });

  const selfCmp = service.compare(idBest, idBest, 'accuracy', { resamples: 400 });
  check.equal(selfCmp.observedDiff, 0);
  check.ok(selfCmp.pValue > 0.5, `同一评价不可能显著，got p=${selfCmp.pValue}`);

  const nearCmp = service.compare(idBest, idNear, 'accuracy', { resamples: 400 });
  check.ok(Math.abs(nearCmp.observedDiff - 1 / n) < 1e-12, `near diff got ${nearCmp.observedDiff}`);
  check.ok(nearCmp.pValue > 0.05, `1/200 配对差异不应显著，got p=${nearCmp.pValue}`);
  check.ok(nearCmp.ciLower <= 0 && nearCmp.ciUpper >= 0, `near CI 必须跨 0，got [${nearCmp.ciLower}, ${nearCmp.ciUpper}]`);

  const farCmp = service.compare(idBest, idWorst, 'accuracy', { resamples: 400 });
  check.ok(Math.abs(farCmp.observedDiff - 0.5) < 1e-12);
  check.ok(farCmp.pValue < 0.05, `50% 配对差异必须显著，got p=${farCmp.pValue}`);
  check.ok(farCmp.ciLower > 0, `far CI 下界必须为正，got [${farCmp.ciLower}, ${farCmp.ciUpper}]`);

  const reversed = service.compare(idNear, idBest, 'accuracy', { resamples: 400 });
  check.ok(Math.abs(reversed.observedDiff + nearCmp.observedDiff) < 1e-12, '方向约定必须是 a - b');

  // 5) 多指标比较与 BH 校正经服务可达
  const rows = service.compareAll(idBest, idWorst, ['accuracy', 'precision', 'recall', 'f1'], { resamples: 200 });
  check.equal(rows.length, 4);
  for (const row of rows) {
    check.ok(row.pValue >= 0 && row.pValue <= 1);
    check.ok(row.adjustedPValue >= row.pValue - 1e-12);
  }

  return { ok: true, sampleCount: service.list().length, observationCount: service.observations().length };
}