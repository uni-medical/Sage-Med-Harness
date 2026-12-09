// LOCKED: false
// LOCKED: false
// 机制自检：node:test 单元测试 + 真实 DSH Profile 上的 runtimeCheck。
// runtimeCheck 只使用宿主传入的真实 ctx（真实 reflect 注册表、sessions.create、
// 宿主固定 SDK 的 appendPluginRecord 与 sessionQuery.readSession），不创建 mock
// ctx，不调用真实模型服务，也不伪造 step/turn 生命周期事件。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  optionAgreement,
  frontierReward,
  diversityReward,
  groundingReward,
  examinerReward,
  majorityConsistencyRewards,
  reasonerJointReward,
  openEndedAccuracy,
  mapperRobustness,
  frontierBandFilter,
  apply,
  AUDIT_RECORD_TYPE,
} from './index.mjs';

test('optionAgreement: 基本一致度', () => {
  const r = optionAgreement(['A', 'A', 'B', null], ['A', 'B', 'C']);
  assert.equal(r.nValid, 3);
  assert.equal(r.sagr, 2 / 3);
  assert.equal(r.majority, 'A');
});

test('optionAgreement: 全部弃权返回 0', () => {
  const r = optionAgreement([null, null], ['A', 'B']);
  assert.equal(r.sagr, 0);
  assert.equal(r.nValid, 0);
  assert.equal(r.majority, null);
});

test('optionAgreement: 非法选项集抛错', () => {
  assert.throws(() => optionAgreement(['A'], []), TypeError);
  assert.throws(() => optionAgreement(['A'], ['A', 'A']), TypeError);
  assert.throws(() => optionAgreement(['Z'], ['A', 'B']), RangeError);
});

test('frontierReward: 接近 gamma 时奖励更高', () => {
  assert.equal(frontierReward(0.5, 0.5), 0);
  assert.ok(Object.is(frontierReward(0.5, 0.5), 0), '恰在 gamma 处必须返回规范 0 而不是 -0');
  assert.equal(frontierReward(0.3, 0.5), -0.2);
  assert.ok(frontierReward(0.45, 0.5) > frontierReward(0.1, 0.5));
});

test('frontierReward: 非法输入', () => {
  assert.throws(() => frontierReward(1.5, 0.5), RangeError);
  assert.throws(() => frontierReward(0.5, 0), RangeError);
  assert.throws(() => frontierReward(0.5, 1), RangeError);
  assert.throws(() => frontierReward('x', 0.5), TypeError);
});

test('diversityReward: 无历史为 1，完全重复为 0', () => {
  assert.equal(diversityReward(['a', 'b'], []), 1);
  assert.equal(diversityReward(['a', 'b'], [['a', 'b']]), 0);
  assert.equal(diversityReward(['a', 'b'], [['c', 'd']]), 1);
});

test('groundingReward: 比例与边界', () => {
  assert.equal(groundingReward(0, 0), 0);
  assert.equal(groundingReward(3, 4), 0.75);
  assert.throws(() => groundingReward(5, 4), RangeError);
  assert.throws(() => groundingReward(-1, 4), TypeError);
});

test('examinerReward: 组合公式', () => {
  const r = examinerReward({ sagr: 0.5, gamma: 0.5, diversity: 1, grounding: 1, lambdaFront: 1, lambdaDiv: 1, lambdaGround: 0.05 });
  assert.equal(r, 1.05);
});

test('majorityConsistencyRewards: 多数匹配', () => {
  const r = majorityConsistencyRewards(['A', 'A', 'B'], ['A', 'B']);
  assert.deepEqual(r, [1, 1, 0]);
});

test('majorityConsistencyRewards: 无有效映射全 0', () => {
  const r = majorityConsistencyRewards([null, null], ['A', 'B']);
  assert.deepEqual(r, [0, 0]);
});

test('reasonerJointReward: 联合奖励', () => {
  const r = reasonerJointReward({ mappings: ['A', 'B'], options: ['A', 'B'], grounding: 0.5, beta: 2 });
  assert.deepEqual(r, [2, 1]);
});

test('openEndedAccuracy: 准确率', () => {
  const r = openEndedAccuracy(['A', 'B', null], ['A', 'C', 'C']);
  assert.equal(r.correct, 1);
  assert.equal(r.total, 3);
  assert.equal(r.accuracy, 1 / 3);
});

test('openEndedAccuracy: 长度不一致抛错', () => {
  assert.throws(() => openEndedAccuracy(['A'], ['A', 'B']), RangeError);
});

test('mapperRobustness: 多映射器对照', () => {
  const r = mapperRobustness({ base: ['A', 'B'], instruct: ['A', 'A'] }, ['A', 'B']);
  assert.equal(r.base.accuracy, 1);
  assert.equal(r.instruct.accuracy, 0.5);
});

test('frontierBandFilter: 保留带内样本', () => {
  const samples = [
    { options: ['A', 'B'], mappings: ['A', 'A', 'B', null] },
    { options: ['A', 'B'], mappings: ['A', 'A', 'A', 'A'] },
    { options: ['A', 'B'], mappings: [null, null] },
  ];
  const kept = frontierBandFilter(samples, { sMin: 0.3, sMax: 0.8 });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].sagr, 2 / 3);
});

test('apply: 服务注册与记录', () => {
  const provided = {};
  const handlers = [];
  const fakeCtx = {
    provide(k, v) { provided[k] = v; },
    on(evt, fn) { handlers.push({ evt, fn }); },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided.medzeroEvalFeedback);
  assert.equal(handlers.length, 1);
  const entry = svc.recordSample('s1', {
    options: ['A', 'B'],
    mappings: ['A', 'A', 'B', null],
    grounding: 0.5,
  });
  assert.equal(entry.sagr, 2 / 3);
  assert.equal(entry.inFrontierBand, true);
  const summary = svc.summary('s1');
  assert.equal(summary.sampleCount, 1);
  assert.equal(summary.inBandCount, 1);
});

test('apply: 事件驱动记录（真实 PluginRecord 的 type/data 契约）', () => {
  const provided = {};
  let handler = null;
  const fakeCtx = {
    provide(k, v) { provided[k] = v; },
    on(evt, fn) { handler = fn; },
  };
  const svc = apply(fakeCtx, {});
  const session = { id: 'sess-1' };
  handler(session, {
    type: AUDIT_RECORD_TYPE,
    seq: 0,
    time: Date.now(),
    data: { type: 'sample', options: ['A', 'B'], mappings: ['A', 'B'], grounding: 1 },
    ignorable: true,
  });
  const ledger = svc.getLedger('sess-1');
  assert.equal(ledger.samples.length, 1);
  assert.equal(ledger.samples[0].sagr, 0.5);

  // 无关事件类型与非法载荷不得写入账本。
  handler(session, { type: 'step/start', seq: 1, time: Date.now(), data: { turn: 0, step: 0 } });
  handler(session, { type: 'medzero/eval-sample', seq: 2, time: Date.now(), data: { type: 'sample', options: ['A', 'B'], mappings: ['A', 'B'] } });
  handler(session, { type: AUDIT_RECORD_TYPE, seq: 3, time: Date.now(), data: { type: 'sample', options: [], mappings: [] } });
  assert.equal(svc.getLedger('sess-1').samples.length, 1);

  handler(session, {
    type: AUDIT_RECORD_TYPE,
    seq: 4,
    time: Date.now(),
    data: { type: 'evaluation', mappedOptions: ['A'], goldOptions: ['A'] },
    ignorable: true,
  });
  assert.equal(svc.getLedger('sess-1').evaluations.length, 1);
  assert.equal(svc.getLedger('sess-1').evaluations[0].accuracy, 1);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', '真实宿主 ctx 必须存在');
  // 通过真实注册表读取服务，而不是依赖 ctx 上的任意属性。
  const svc = ctx.reflect.get('medzeroEvalFeedback');
  assert.ok(svc, 'medzeroEvalFeedback service must be provided by the installed entry');

  assert.equal(typeof ctx.loader?.import, 'function', '真实宿主必须提供 loader 以导入宿主固定 SDK');
  assert.equal(typeof ctx.sessionQuery?.readSession, 'function', '真实宿主必须提供 sessionQuery.readSession');
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  const { appendPluginRecord, pluginRecordOf } = sdk;
  assert.equal(typeof appendPluginRecord, 'function', '宿主 SDK 必须提供 appendPluginRecord');
  assert.equal(typeof pluginRecordOf, 'function', '宿主 SDK 必须提供 pluginRecordOf');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const sessionId = session.id;

  const sample = svc.recordSample(sessionId, {
    options: ['A', 'B', 'C'],
    mappings: ['A', 'A', 'B', null],
    grounding: 0.5,
    candidateTokens: ['chest', 'pain'],
    retainedTokenSets: [['chest', 'pain']],
  });
  assert.equal(sample.sagr, 2 / 3);
  assert.equal(sample.nValid, 3);
  assert.equal(sample.majority, 'A');
  assert.equal(sample.inFrontierBand, true);
  assert.ok(sample.examinerReward < 1.05);

  const evalEntry = svc.recordEvaluation(sessionId, {
    mappedOptions: ['A', 'B', null],
    goldOptions: ['A', 'C', 'C'],
  });
  assert.equal(evalEntry.correct, 1);
  assert.equal(evalEntry.accuracy, 1 / 3);

  const cmp = svc.recordMapperComparison(sessionId, {
    mapperResults: { base: ['A', 'B'], instruct: ['A', 'A'] },
    goldOptions: ['A', 'B'],
  });
  assert.equal(cmp.result.base.accuracy, 1);
  assert.equal(cmp.result.instruct.accuracy, 0.5);

  const summary = svc.summary(sessionId);
  assert.equal(summary.sampleCount, 1);
  assert.equal(summary.inBandCount, 1);

  // 事件观察链路：真实脚手架追加的 plugin 记录（SDK 标注 ignorable）必须驱动账本。
  const before = svc.getLedger(sessionId).samples.length;
  const sampleSeq = appendPluginRecord(session, AUDIT_RECORD_TYPE, {
    type: 'sample',
    options: ['A', 'B'],
    mappings: ['A', 'A', 'B'],
    grounding: 1,
  });
  assert.equal(typeof sampleSeq, 'number', 'appendPluginRecord 必须返回真实 SessionSeq');
  const after = svc.getLedger(sessionId).samples.length;
  assert.equal(after, before + 1, 'session/event 观察者必须把 plugin:medzero-eval-feedback/audit 写入账本');
  const observed = svc.getLedger(sessionId).samples.at(-1);
  assert.equal(observed.sagr, 2 / 3);
  assert.equal(observed.majority, 'A');
  assert.equal(observed.inFrontierBand, true);
  assert.equal(observed.sessionId, sessionId);

  const evalsBefore = svc.getLedger(sessionId).evaluations.length;
  appendPluginRecord(session, AUDIT_RECORD_TYPE, {
    type: 'evaluation',
    mappedOptions: ['A'],
    goldOptions: ['A'],
  });
  assert.equal(svc.getLedger(sessionId).evaluations.length, evalsBefore + 1);

  // 非法载荷必须被观察者隔离：不抛进宿主、不污染账本。
  const samplesBeforeInvalid = svc.getLedger(sessionId).samples.length;
  assert.doesNotThrow(() => {
    appendPluginRecord(session, AUDIT_RECORD_TYPE, { type: 'sample', options: ['dup', 'dup'], mappings: [] });
    appendPluginRecord(session, AUDIT_RECORD_TYPE, { type: 'not-a-known-discriminator' });
  }, '非法 plugin 记录必须被观察者隔离');
  assert.equal(svc.getLedger(sessionId).samples.length, samplesBeforeInvalid);

  // 其他会话的账本彼此隔离。
  const other = svc.getLedger('medzero-untouched-session');
  assert.equal(other.samples.length, 0);
  assert.equal(other.evaluations.length, 0);

  // 重放安全：含插件记录的会话必须能被真实 SessionQuery 读回并解码。
  const snapshot = await ctx.sessionQuery.readSession(sessionId);
  assert.equal(snapshot.session.id, sessionId);
  const auditEvents = snapshot.events.filter((event) => event.type === AUDIT_RECORD_TYPE);
  assert.equal(auditEvents.length, 4, '重放日志必须保留追加的 4 条插件记录');
  const record = pluginRecordOf(auditEvents[0]);
  assert.ok(record && typeof record === 'object', 'pluginRecordOf 必须解码重放后的插件记录');
  assert.equal(record.type, AUDIT_RECORD_TYPE);
  assert.equal(record.seq, auditEvents[0].seq);
  assert.equal(typeof record.time, 'number');
  assert.equal(record.data.type, 'sample');

  assert.throws(() => svc.optionAgreement(['Z'], ['A', 'B']), RangeError);
  assert.throws(() => svc.frontierReward(0.5, 1), RangeError);
  assert.throws(() => svc.openEndedAccuracy(['A'], ['A', 'B']), RangeError);
}