// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize,
  lingCert,
  conceptDensity,
  probScore,
  cosineSimilarity,
  consistency,
  hashEmbedding,
  accuracyCoverage,
  triage,
  evaluateCase,
  assistantTextOf,
  parseDiagnosisRun
} from './index.mjs';

// ---------------------------------------------------------------------------
// 单元测试：期望值手工推导，不由待测函数生成
// ---------------------------------------------------------------------------

test('tokenize 小写化并按非字母数字切分', () => {
  assert.deepEqual(tokenize('Acute Appendicitis, CT-scan!'), [
    'acute', 'appendicitis', 'ct', 'scan'
  ]);
  assert.deepEqual(tokenize('   '), []);
  assert.throws(() => tokenize(42), TypeError);
});

test('lingCert 对冲词密度', () => {
  // 4 词，1 个对冲词 'may' -> 1 - 1/(4+1) = 0.8
  assert.equal(lingCert('patient may have fever'), 0.8);
  // 无对冲词 -> 1
  assert.equal(lingCert('acute appendicitis confirmed'), 1);
  // 空文本 -> 1 - 0/(0+1) = 1
  assert.equal(lingCert(''), 1);
  // 2 词全对冲 -> 1 - 2/3
  assert.ok(Math.abs(lingCert('possibly maybe') - (1 - 2 / 3)) < 1e-12);
});

test('conceptDensity 临床词覆盖比例', () => {
  // 4 token，2 命中（appendicitis, pain）-> 0.5
  assert.equal(conceptDensity('acute appendicitis with pain'), 0.5);
  assert.equal(conceptDensity(''), 0);
  // 全部命中
  assert.equal(conceptDensity('fever cough'), 1);
});

test('probScore 几何均值', () => {
  // exp((ln0.5 + ln0.5)/2) = 0.5
  assert.ok(Math.abs(probScore([Math.log(0.5), Math.log(0.5)]) - 0.5) < 1e-12);
  // exp((ln1 + ln0.25)/2) = 0.5
  assert.ok(Math.abs(probScore([0, Math.log(0.25)]) - 0.5) < 1e-12);
  assert.equal(probScore([]), null);
  assert.throws(() => probScore([0.1]), RangeError);
  assert.throws(() => probScore([NaN]), TypeError);
  assert.throws(() => probScore('x'), TypeError);
});

test('cosineSimilarity 基本性质', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0);
  assert.throws(() => cosineSimilarity([1], [1, 2]), RangeError);
  assert.throws(() => cosineSimilarity([], []), RangeError);
});

test('consistency 平均成对余弦并截断', () => {
  // 三个相同向量 -> 1
  assert.equal(consistency([[1, 0], [1, 0], [1, 0]]), 1);
  // 两个正交 -> 0
  assert.equal(consistency([[1, 0], [0, 1]]), 0);
  // 两个反向 -> 截断到 0
  assert.equal(consistency([[1, 0], [-1, 0]]), 0);
  // 少于 2 个 -> null
  assert.equal(consistency([[1, 0]]), null);
  assert.equal(consistency([]), null);
  // 手工：v1=[1,0], v2=[1,1]/sqrt2, v3=[0,1]
  // cos12=1/sqrt2, cos13=0, cos23=1/sqrt2 -> mean = (2/sqrt2)/3
  const s = Math.SQRT1_2;
  const expected = (2 * s) / 3;
  assert.ok(Math.abs(consistency([[1, 0], [1, 1], [0, 1]]) - expected) < 1e-12);
});

test('hashEmbedding 确定性与维度', () => {
  const a = hashEmbedding('acute appendicitis', 16);
  const b = hashEmbedding('acute appendicitis', 16);
  assert.deepEqual(a, b);
  assert.equal(a.length, 16);
  assert.deepEqual(hashEmbedding('', 8), new Array(8).fill(0));
  assert.throws(() => hashEmbedding('x', 0), RangeError);
  assert.throws(() => hashEmbedding(1), TypeError);
});

test('accuracyCoverage 阈值网格', () => {
  const cases = [
    { score: 0.95, correct: true },
    { score: 0.92, correct: true },
    { score: 0.85, correct: false },
    { score: 0.5, correct: true }
  ];
  const out = accuracyCoverage(cases, [0.9, 0.8]);
  assert.equal(out[0].threshold, 0.9);
  assert.equal(out[0].retainedCount, 2);
  assert.equal(out[0].coverage, 0.5);
  assert.equal(out[0].retainedAccuracy, 1);
  assert.equal(out[0].retainedErrors, 0);
  assert.equal(out[1].retainedCount, 3);
  assert.equal(out[1].coverage, 0.75);
  assert.ok(Math.abs(out[1].retainedAccuracy - 2 / 3) < 1e-12);
  assert.equal(out[1].retainedErrors, 1);
  // 空集
  const empty = accuracyCoverage([], [0.9]);
  assert.equal(empty[0].coverage, 0);
  assert.equal(empty[0].retainedAccuracy, null);
  assert.throws(() => accuracyCoverage([{ score: 'x', correct: true }], [0.9]), TypeError);
});

test('triage 分流计数', () => {
  const cases = [
    { score: 0.95, correct: true },
    { score: 0.91, correct: false },
    { score: 0.4, correct: true },
    { score: 0.2, correct: false }
  ];
  const r = triage(cases, 0.9);
  assert.equal(r.autonomous, 2);
  assert.equal(r.autonomousCorrect, 1);
  assert.equal(r.autonomousErrors, 1);
  assert.equal(r.deferred, 2);
  assert.equal(r.deferredCorrect, 1);
  assert.equal(r.deferredErrors, 1);
  assert.throws(() => triage(cases, 'x'), TypeError);
});

test('evaluateCase 汇总多运行指标', () => {
  const runs = [
    { dxText: 'acute appendicitis', rText: 'pain and fever suggest appendicitis', dxLogProbs: [Math.log(0.8)] },
    { dxText: 'acute appendicitis', rText: 'pain and fever suggest appendicitis', dxLogProbs: [Math.log(0.8)] }
  ];
  const ev = evaluateCase(runs);
  assert.equal(ev.runCount, 2);
  assert.equal(ev.consistencyDx, 1);
  assert.equal(ev.consistencyR, 1);
  assert.ok(Math.abs(ev.probScoreDx - 0.8) < 1e-12);
  assert.equal(ev.probScoreR, null);
  assert.ok(ev.lingCertDx > 0 && ev.lingCertDx <= 1);
  assert.throws(() => evaluateCase([]), RangeError);
});

test('evaluateCase 的 ProbScore 跨运行汇总全部 token 概率', () => {
  // 两次运行各一个 token：几何均值 sqrt(0.8*0.5)，而非算术均值 0.65。
  const ev = evaluateCase([
    { dxText: 'acute appendicitis', dxLogProbs: [Math.log(0.8)] },
    { dxText: 'acute appendicitis', dxLogProbs: [Math.log(0.5)] }
  ]);
  assert.ok(Math.abs(ev.probScoreDx - Math.sqrt(0.4)) < 1e-12);
  assert.notEqual(ev.probScoreDx, 0.65);
  // 不同 token 数量同样按 token 池化：两个 token 的对数概率均值。
  const mixed = evaluateCase([{ dxText: 'x', dxLogProbs: [Math.log(0.5), Math.log(0.25)] }]);
  assert.ok(Math.abs(mixed.probScoreDx - Math.sqrt(0.125)) < 1e-12);
  assert.throws(() => evaluateCase([{ dxText: 'x', dxLogProbs: [0.1] }]), RangeError);
});

test('hashEmbedding 相同文本的余弦恰为 1', () => {
  const a = hashEmbedding('acute appendicitis');
  const b = hashEmbedding('acute appendicitis');
  assert.equal(cosineSimilarity(a, b), 1);
  assert.equal(consistency([a, b]), 1);
});

test('assistantTextOf 只合并文本块并忽略工具块', () => {
  const event = {
    data: {
      message: {
        content: [
          { type: 'text', text: 'Diagnosis: acute appendicitis.' },
          { type: 'tool-call', name: 'ct', arguments: '{}' },
          { type: 'text', text: 'Reasoning: fever and right lower quadrant pain.' }
        ]
      }
    }
  };
  assert.equal(
    assistantTextOf(event),
    'Diagnosis: acute appendicitis.\nReasoning: fever and right lower quadrant pain.'
  );
  assert.equal(assistantTextOf({}), '');
  assert.equal(assistantTextOf({ data: { message: { content: [] } } }), '');
});

test('parseDiagnosisRun 解析诊断输出契约', () => {
  const parsed = parseDiagnosisRun('Diagnosis: acute appendicitis. Reasoning: pain and fever.');
  assert.deepEqual(parsed, {
    dxText: 'acute appendicitis.',
    rText: 'pain and fever.'
  });
  // 缺少 Reasoning 时保留 Dx，R 为空串
  assert.deepEqual(parseDiagnosisRun('Diagnosis: acute appendicitis.'), {
    dxText: 'acute appendicitis.',
    rText: ''
  });
  // 非病例输出不登记运行
  assert.equal(parseDiagnosisRun('I will order a CT scan.'), null);
  assert.equal(parseDiagnosisRun('Diagnosis:   '), null);
  assert.equal(parseDiagnosisRun(null), null);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must exist');

  // 使用宿中已装配的真实服务实例，而不是再次 apply（重复 provide 会抛错）。
  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('medEvalConsistencyTriageService')
    : undefined;
  assert.ok(service && typeof service.recordRun === 'function',
    'medEvalConsistencyTriageService must be installed on the real profile');
  assert.equal(typeof service.threshold, 'number', 'service must expose its threshold');

  // 创建真实原生会话，由原生会话发布 session/event
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session must be created');
  const sessionId = session.id ?? session.sessionId;
  assert.equal(typeof sessionId, 'string', 'session id must be a string');

  // 登记两次运行（相同诊断文本 -> 一致性应为 1）
  service.recordRun(sessionId, {
    dxText: 'acute appendicitis',
    rText: 'right lower quadrant pain with fever suggests appendicitis',
    dxLogProbs: [Math.log(0.9), Math.log(0.9)]
  });
  service.recordRun(sessionId, {
    dxText: 'acute appendicitis',
    rText: 'right lower quadrant pain with fever suggests appendicitis',
    dxLogProbs: [Math.log(0.9), Math.log(0.9)]
  });

  // 驱动原生空回合协议，触发 session/event
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  const ev = service.getEvaluation(sessionId);
  assert.ok(ev, 'evaluation must be produced after native events');
  assert.equal(ev.runCount, 2);
  assert.equal(ev.consistencyDx, 1);
  assert.ok(Math.abs(ev.probScoreDx - 0.9) < 1e-9);

  const decision = service.decide(sessionId);
  assert.equal(decision.decision, 'autonomous');
  assert.equal(decision.reason, 'consistency-above-threshold');

  // 拒绝路径：非法 sessionId
  assert.throws(() => service.recordRun('', {}), TypeError);
  // 缺失输入路径：未登记运行的会话
  assert.equal(service.evaluate('nonexistent-session'), null);
  assert.equal(service.getEvaluation('nonexistent-session'), null);
  const missing = service.decide('nonexistent-session');
  assert.equal(missing.decision, 'deferred');
  assert.equal(missing.reason, 'insufficient-runs');

  // 与默认行为不同的实际结果：低一致性病例应被分流到人工复核
  const lowSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const lowId = lowSession.id ?? lowSession.sessionId;
  service.recordRun(lowId, { dxText: 'acute appendicitis', rText: 'pain' });
  service.recordRun(lowId, { dxText: 'urinary tract infection', rText: 'dysuria' });
  lowSession.append('step/start', { turn: 0, step: 0 });
  lowSession.append('step/end', { turn: 0, step: 0 });
  const lowEv = service.getEvaluation(lowId);
  assert.ok(lowEv, 'low-consistency evaluation must exist');
  assert.ok(lowEv.consistencyDx < 0.9, 'divergent diagnoses must yield consistency below threshold');
  const lowDecision = service.decide(lowId);
  assert.equal(lowDecision.decision, 'deferred');
  assert.equal(lowDecision.reason, 'consistency-below-threshold');

  // 准确率-覆盖率与分流在真实服务上可调用
  const ac = service.accuracyCoverage(
    [{ score: 0.95, correct: true }, { score: 0.5, correct: false }],
    [0.9]
  );
  assert.equal(ac[0].coverage, 0.5);
  assert.equal(ac[0].retainedAccuracy, 1);
  const tr = service.triage(
    [{ score: 0.95, correct: true }, { score: 0.5, correct: false }],
    0.9
  );
  assert.equal(tr.autonomous, 1);
  assert.equal(tr.autonomousErrors, 0);
  assert.equal(tr.deferredErrors, 1);

  service.reset(sessionId);
  assert.equal(service.getEvaluation(sessionId), null);
}
