// LOCKED: false
/**
 * 独立验收：evaluationFeedback 机制（MoMA 离线评价管线）。
 *
 * 数据流：宿主加载的插件在真实 DSH Context 上注册 evaluationFeedback 服务；
 * 检查只读取并调用这个真实服务，不导入插件源码、不调用 apply、不伪造 ctx。
 * 机制：真实 session/event 采样（只记 step/end、turn/end）→ 确定性指标/置信区间/
 * 分层/配对/消融/案例一致性计算 → 可读取的评估记录。集成检查在全新真实 Profile
 * 中跑完整 Agent 回合，核对机制确实采到了该回合的事件，并让评价结果成为可读反馈。
 *
 * 本 Entry 是离线评价服务扩展，不替换原生 AgentFactory；集成检查因此验证事件采样
 * 与反馈状态，而不是宣称服务会向模型 prompt 注入内容（manifest 未声明该能力）。
 */

const EPS = 1e-9;

function nearly(actual, expected, eps = EPS) {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps;
}

function show(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function rejects(fn, label, assert) {
  let returned;
  let threw = false;
  try {
    returned = fn();
  } catch {
    threw = true;
  }
  assert.ok(threw, label + ' must be rejected, but returned ' + show(returned));
}

/**
 * 读取宿主真实注册的服务。Cordis 的服务表以 Symbol 为键，不能用 Object.values；
 * 名称不写死（版本升级可能改名），按能力形状识别，仅在没有可枚举实现时回退到约定名。
 */
function findEvalService(ctx, assert) {
  const reflect = ctx && ctx.reflect;
  const store = reflect && reflect.store;
  const entries = [];
  const names = [];
  if (store && (typeof store === 'object' || typeof store === 'function')) {
    for (const key of Reflect.ownKeys(store)) {
      const impl = store[key];
      if (!impl || typeof impl !== 'object') continue;
      const label = typeof impl.name === 'string' && impl.name.length > 0 ? impl.name : String(key);
      names.push(label);
      entries.push({ name: label, value: impl.value });
    }
  }
  if (entries.length === 0 && reflect && typeof reflect.get === 'function') {
    for (const candidate of ['momaEvalService']) {
      try {
        const value = reflect.get(candidate);
        if (value) entries.push({ name: candidate, value });
      } catch {
        /* 服务尚未注册 */
      }
    }
  }
  const found = entries.filter((item) => {
    const value = item.value;
    return value && typeof value === 'object' && typeof value.evaluate === 'function' && typeof value.evaluations === 'function';
  });
  assert.ok(
    found.length >= 1,
    'installed plugin must register a readable evaluation service on the host context; provided services: ' + names.join(', '),
  );
  const picked = found.find((item) => /eval/i.test(item.name)) || found[0];
  return { name: picked.name, service: picked.value };
}

function metricValue(result) {
  if (typeof result === 'number') return result;
  if (result && typeof result.value === 'number') return result.value;
  return undefined;
}

function payloadOf(result) {
  return result && typeof result === 'object' ? result : {};
}

function comparisonOf(result) {
  return payloadOf(result).comparison || payloadOf(result);
}

function ciOf(result) {
  return payloadOf(result).ci || payloadOf(result);
}

function testOf(result) {
  return payloadOf(result).test || payloadOf(result);
}

function groupsOf(result) {
  return payloadOf(result).groups || payloadOf(result);
}

function agreementOf(result) {
  return payloadOf(result).agreement || payloadOf(result);
}

/** 兼容单参 spec 与 (kind, payload) 两种真实调用约定，避免绑定实现细节。 */
function resolveInvoker(service, assert) {
  const probeRows = [
    { label: 'x', prediction: 'x' },
    { label: 'y', prediction: 'y' },
  ];
  try {
    const result = service.evaluate({ kind: 'classification', metric: 'microF1', records: probeRows });
    if (nearly(metricValue(result), 1)) return (spec) => service.evaluate(spec);
  } catch {
    /* 尝试另一种约定 */
  }
  try {
    const result = service.evaluate('classification', { metric: 'microF1', records: probeRows });
    if (nearly(metricValue(result), 1)) {
      return (spec) => {
        const { kind, ...payload } = spec;
        return service.evaluate(kind, payload);
      };
    }
  } catch {
    /* 两种约定都不可用 */
  }
  assert.fail('the registered evaluation service does not expose a usable evaluate(kind|spec) API');
}

function tick(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function countByType(rows) {
  const counts = {};
  for (const row of rows) {
    const type = row && row.type;
    if (typeof type !== 'string') continue;
    counts[type] = (counts[type] || 0) + 1;
  }
  return counts;
}

const CLASSIFICATION_ROWS = [
  { label: 'negative', prediction: 'negative' },
  { label: 'minor', prediction: 'minor' },
  { label: 'serious', prediction: 'minor' },
  { label: 'negative', prediction: 'serious' },
  { label: 'serious', prediction: 'serious' },
  { label: 'minor', prediction: 'minor' },
];
// negative: tp1/fp0/fn1 -> 2/3 ; minor: tp2/fp1/fn0 -> 4/5 ; serious: tp1/fp1/fn1 -> 1/2
const MACRO_F1 = (2 / 3 + 0.8 + 0.5) / 3;
const MICRO_F1 = 2 * 4 / (2 * 4 + 2 + 2);

// female: 2 个样本，1 个正确 -> micro-F1 = 2*1/(2*1+1+1) = 0.5（不是 2/3）
const SUBGROUP_ROWS = [
  { sex: 'female', race: 'white', label: 'a', prediction: 'a' },
  { sex: 'female', race: 'black', label: 'a', prediction: 'b' },
  { sex: 'male', race: 'white', label: 'b', prediction: 'b' },
  { sex: 'male', race: 'white', label: 'a', prediction: 'a' },
];

// 纯文本条件 2/4 正确 -> micro-F1 0.5；多模态 3/4 正确 -> micro-F1 0.75。
const TEXT_ONLY_ROWS = [
  { label: 'negative', prediction: 'negative' },
  { label: 'minor', prediction: 'minor' },
  { label: 'serious', prediction: 'minor' },
  { label: 'negative', prediction: 'serious' },
];
const MULTIMODAL_ROWS = [
  { label: 'negative', prediction: 'negative' },
  { label: 'minor', prediction: 'minor' },
  { label: 'serious', prediction: 'serious' },
  { label: 'negative', prediction: 'serious' },
];

/** 真实宿主检查：服务由宿主加载的插件注册，检查只调用该服务。 */
export async function runtimeCheck(ctx, assert, options = {}) {
  assert.equal(options.role, 'evaluationFeedback', 'entry role must stay evaluationFeedback (native AgentFactory untouched)');

  const { name, service } = findEvalService(ctx, assert);
  assert.ok(/eval/i.test(name), 'service name must keep an evaluation-specific prefix, got ' + name);
  assert.equal(typeof service.records, 'function', name + '.records() must expose the collected samples');
  assert.equal(typeof service.evaluations, 'function', name + '.evaluations() must expose readable evaluation records');

  const evaluate = resolveInvoker(service, assert);
  let expectedEvaluations = service.evaluations().length;

  // (1) 真实 session/event 采样：宿主会话（不是手工构造的 ctx/event）。
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'host must provide the native sessions service');
  const recordBase = service.records().length;
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(typeof session.header.cwd === 'string' && session.header.cwd.startsWith('/'), 'session must carry an absolute cwd, got ' + show(session.header.cwd));
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  await tick();

  const collected = service.records().slice(recordBase).filter((row) => row && row.sessionId === session.id);
  assert.equal(collected.length, 1, 'exactly one terminal event from the real session must be sampled, got ' + show(collected));
  assert.equal(collected[0].type, 'step/end');
  const windowRecords = service.records().slice(recordBase);
  assert.ok(!windowRecords.some((row) => row && row.type === 'step/start'), 'non-terminal events must not be recorded as evaluation samples, got ' + show(windowRecords));

  // (2) 多分类指标：macro/micro-F1 独立手算，且指标选择会改变结果。
  const macro = evaluate({ kind: 'classification', metric: 'macroF1', records: CLASSIFICATION_ROWS });
  assert.ok(nearly(metricValue(macro), MACRO_F1), 'macro-F1 must equal the hand-computed ' + MACRO_F1 + ', got ' + show(macro));
  expectedEvaluations += 1;
  const micro = evaluate({ kind: 'classification', metric: 'microF1', records: CLASSIFICATION_ROWS });
  assert.ok(nearly(metricValue(micro), MICRO_F1), 'micro-F1 must equal 4/6, got ' + show(micro));
  expectedEvaluations += 1;
  assert.ok(metricValue(macro) < metricValue(micro), 'metric selection must change the reported value');
  const perfect = evaluate({ kind: 'classification', metric: 'macroF1', records: MULTIMODAL_ROWS.map((row) => ({ label: row.label, prediction: row.label })) });
  assert.ok(nearly(metricValue(perfect), 1), 'all-correct multiclass input must score 1, got ' + show(perfect));
  expectedEvaluations += 1;

  // (3) 二分类 AUROC 的并列分数（手算秩和）与反序输入。
  const aucTies = evaluate({
    kind: 'classification',
    metric: 'auroc',
    records: [
      { label: 'neg', score: 0.2 },
      { label: 'pos', score: 0.9 },
      { label: 'pos', score: 0.4 },
      { label: 'neg', score: 0.4 },
    ],
  });
  // 升序：0.2(neg,1) | 0.4(pos),0.4(neg) 并列 2.5 | 0.9(pos,4) -> pos 秩和 6.5
  // AUC = (6.5 - 2*3/2) / (2*2) = 3.5/4 = 0.875
  assert.ok(nearly(metricValue(aucTies), 0.875), 'tied-score AUROC must be 0.875, got ' + show(aucTies));
  expectedEvaluations += 1;
  const aucWorse = evaluate({
    kind: 'classification',
    metric: 'auroc',
    records: [
      { label: 'neg', score: 0.9 },
      { label: 'pos', score: 0.8 },
      { label: 'pos', score: 0.2 },
      { label: 'neg', score: 0.1 },
    ],
  });
  // pos 秩和 = 2 + 3 = 5 -> (5 - 3) / 4 = 0.5（反序数据并不产生 0.25）
  assert.ok(nearly(metricValue(aucWorse), 0.5), 'reversed-score AUROC must be 0.5 for this input, got ' + show(aucWorse));
  expectedEvaluations += 1;
  rejects(
    () => evaluate({ kind: 'classification', metric: 'auroc', records: [{ label: 'pos', prediction: 'pos' }] }),
    'AUROC without scores',
    assert,
  );
  rejects(
    () => evaluate({ kind: 'classification', metric: 'auroc', records: [{ label: 'pos', score: 0.1 }, { label: 'pos', score: 0.9 }] }),
    'single-class AUROC labels',
    assert,
  );

  // (4) AUPR：完美分离、并列档、反序排列。
  const auprPerfect = evaluate({
    kind: 'classification',
    metric: 'aupr',
    records: [
      { label: 'neg', score: 0.1 },
      { label: 'neg', score: 0.2 },
      { label: 'pos', score: 0.8 },
      { label: 'pos', score: 0.9 },
    ],
  });
  assert.ok(nearly(metricValue(auprPerfect), 1), 'perfectly separated AUPR must be 1, got ' + show(auprPerfect));
  expectedEvaluations += 1;
  const auprTied = evaluate({
    kind: 'classification',
    metric: 'aupr',
    records: [
      { label: 'pos', score: 0.5 },
      { label: 'neg', score: 0.5 },
      { label: 'neg', score: 0.2 },
    ],
  });
  assert.ok(nearly(metricValue(auprTied), 0.5), 'tied top group AUPR must be 0.5, got ' + show(auprTied));
  expectedEvaluations += 1;
  const auprReversed = evaluate({
    kind: 'classification',
    metric: 'aupr',
    records: [
      { label: 'pos', score: 0.1 },
      { label: 'pos', score: 0.2 },
      { label: 'neg', score: 0.8 },
      { label: 'neg', score: 0.9 },
    ],
  });
  const reversedValue = metricValue(auprReversed);
  // 两个负例先被检索，正例精确率为 1/3、2/4 -> (1/3 + 1/2) / 2
  assert.ok(nearly(reversedValue, (1 / 3 + 0.5) / 2), 'anti-correlated AUPR must average precision per positive, got ' + show(auprReversed));
  assert.ok(reversedValue < 0.5 && reversedValue >= 0, 'anti-correlated AUPR must fall below 0.5, got ' + show(auprReversed));
  expectedEvaluations += 1;

  // (5) bootstrap：固定种子可复现、区间包含点估计、种子真正生效。
  const bootstrapRows = [
    { label: 'a', prediction: 'a' },
    { label: 'a', prediction: 'b' },
    { label: 'b', prediction: 'b' },
    { label: 'b', prediction: 'b' },
  ];
  const bootPerfect = evaluate({
    kind: 'bootstrap',
    metric: 'microF1',
    records: bootstrapRows.map((row) => ({ label: row.label, prediction: row.label })),
    options: { iterations: 64, seed: 7 },
  });
  const bootCi = ciOf(bootPerfect);
  assert.ok(nearly(bootCi.lower, 1) && nearly(bootCi.upper, 1), 'a metric constant at 1 must give a collapsed CI, got ' + show(bootCi));
  assert.equal(bootCi.iterations, 64, 'bootstrap must report the iteration count it used');
  expectedEvaluations += 1;
  const mixedRows = [
    { label: 'a', prediction: 'a' },
    { label: 'a', prediction: 'b' },
    { label: 'b', prediction: 'b' },
    { label: 'b', prediction: 'b' },
    { label: 'a', prediction: 'a' },
    { label: 'b', prediction: 'a' },
  ];
  const seedRunA = evaluate({ kind: 'bootstrap', metric: 'microF1', records: mixedRows, options: { iterations: 40, seed: 7 } });
  const seedRunB = evaluate({ kind: 'bootstrap', metric: 'microF1', records: mixedRows, options: { iterations: 40, seed: 7 } });
  expectedEvaluations += 2;
  const ciA = ciOf(seedRunA);
  const ciB = ciOf(seedRunB);
  assert.ok(nearly(seedRunA.point, 4 / 6), 'bootstrap point estimate must be the full-sample micro-F1 4/6, got ' + show(seedRunA));
  assert.ok(ciA.lower <= ciA.upper && ciB.lower <= ciB.upper, 'bootstrap interval must be ordered');
  assert.ok(ciA.lower >= 0 && ciA.upper <= 1, 'bootstrap interval of a [0,1] metric must stay inside [0,1]');
  assert.equal(show(ciA), show(ciB), 'the same explicit seed must reproduce the identical interval');
  const seedBounds = [];
  for (const seed of [7, 8, 9, 10, 11, 12]) {
    const run = evaluate({ kind: 'bootstrap', metric: 'microF1', records: mixedRows, options: { iterations: 40, seed } });
    expectedEvaluations += 1;
    seedBounds.push(String(ciOf(run).lower) + '/' + String(ciOf(run).upper));
  }
  assert.ok(new Set(seedBounds).size >= 2, 'different explicit seeds must change the resampled interval, got ' + seedBounds.join(' '));

  // (6) 亚组分层：按 sex 与 race 分别计算，输入变化改变结果。
  const bySex = groupsOf(evaluate({ kind: 'subgroup', records: SUBGROUP_ROWS, groupKey: 'sex', metric: 'microF1' }));
  expectedEvaluations += 1;
  assert.equal(show(Object.keys(bySex).sort()), show(['female', 'male']), 'sex grouping must produce exactly the observed groups, got ' + show(bySex));
  assert.ok(nearly(bySex.female, 0.5), 'female micro-F1 must be 0.5 (2 samples, 1 correct), got ' + show(bySex));
  assert.ok(nearly(bySex.male, 1), 'male micro-F1 must be 1, got ' + show(bySex));
  const byRace = groupsOf(evaluate({ kind: 'subgroup', records: SUBGROUP_ROWS, groupKey: 'race', metric: 'microF1' }));
  expectedEvaluations += 1;
  assert.equal(show(Object.keys(byRace).sort()), show(['black', 'white']), 'race grouping must produce exactly the observed groups, got ' + show(byRace));
  assert.ok(nearly(byRace.white, 1) && nearly(byRace.black, 0), 'race grouping must differ from sex grouping, got ' + show(byRace));
  const macroSex = groupsOf(evaluate({ kind: 'subgroup', records: SUBGROUP_ROWS, groupKey: 'sex', metric: 'macroF1' }));
  expectedEvaluations += 1;
  assert.ok(nearly(macroSex.female, 1 / 3), 'female macro-F1 must be 1/3, got ' + show(macroSex));
  rejects(
    () => evaluate({ kind: 'subgroup', records: [{ label: 'a', prediction: 'a' }], groupKey: 'sex', metric: 'microF1' }),
    'subgroup record missing the group key',
    assert,
  );

  // (7) 配对 t 检验：t=1,df=1 的双侧 p 精确为 0.5；全零差值退化；输入不足。
  const paired = testOf(evaluate({ kind: 'pairedT', a: [1, 0], b: [0, 0] }));
  expectedEvaluations += 1;
  assert.ok(nearly(paired.t, 1), 'paired t must be 1 for diffs [1,0], got ' + show(paired));
  assert.equal(paired.df, 1, 'paired t df must be n-1');
  assert.ok(nearly(paired.p, 0.5, 1e-6), 'two-sided p for t=1, df=1 must be 0.5, got ' + show(paired));
  const noDiff = testOf(evaluate({ kind: 'pairedT', a: [0.5, 0.6, 0.7], b: [0.5, 0.6, 0.7] }));
  expectedEvaluations += 1;
  assert.ok(nearly(noDiff.t, 0) && nearly(noDiff.p, 1) && noDiff.df === 2, 'identical vectors must give t=0, p=1, df=2, got ' + show(noDiff));
  const shift = testOf(evaluate({ kind: 'pairedT', a: [0.9, 0.8, 0.85, 0.95], b: [0.5, 0.42, 0.44, 0.55] }));
  expectedEvaluations += 1;
  assert.ok(shift.t > 0 && shift.df === 3 && shift.p > 0 && shift.p < 0.01, 'consistent shift must give t>0, df=3, p<0.01, got ' + show(shift));
  rejects(() => evaluate({ kind: 'pairedT', a: [1], b: [2] }), 'paired t-test with one pair', assert);

  // (8) 消融比较：纯文本 0.5 vs 多模态 0.75，差值 +0.25，交换后方向翻转。
  const ablation = comparisonOf(evaluate({ kind: 'ablation', metric: 'microF1', baseline: TEXT_ONLY_ROWS, variant: MULTIMODAL_ROWS }));
  expectedEvaluations += 1;
  assert.equal(ablation.metric, 'microF1');
  assert.ok(nearly(ablation.baseline, 0.5), 'text-only baseline micro-F1 must be 0.5, got ' + show(ablation));
  assert.ok(nearly(ablation.variant, 0.75), 'multimodal variant micro-F1 must be 0.75, got ' + show(ablation));
  assert.ok(nearly(ablation.delta, 0.25), 'ablation delta must be +0.25, got ' + show(ablation));
  const reversedAblation = comparisonOf(evaluate({ kind: 'ablation', metric: 'microF1', baseline: MULTIMODAL_ROWS, variant: TEXT_ONLY_ROWS }));
  expectedEvaluations += 1;
  assert.ok(nearly(reversedAblation.delta, -0.25), 'swapping the two conditions must flip the delta sign, got ' + show(reversedAblation));

  // (9) 案例级一致性：词项级共有/仅有集合与采纳率。
  const agreement = agreementOf(
    evaluate({
      kind: 'caseAgreement',
      specialistText: 'no pneumothorax effusion right basal atelectasis',
      aggregatorText: 'no pneumothorax right pleural effusion cardiomegaly',
    }),
  );
  expectedEvaluations += 1;
  assert.equal(show(agreement.shared), show(['effusion', 'pneumothorax', 'right']), 'shared terms must be exactly the intersection, got ' + show(agreement));
  assert.equal(show(agreement.specialistOnly), show(['atelectasis', 'basal']), 'specialist-only terms must be exactly the remainder, got ' + show(agreement));
  assert.equal(show(agreement.aggregatorOnly), show(['cardiomegaly', 'pleural']), 'aggregator-only terms must be exactly the remainder, got ' + show(agreement));
  assert.ok(nearly(agreement.adoptionRate, 0.6), 'adoption rate must be shared/(shared+specialistOnly)=0.6, got ' + show(agreement));
  const fullAdoption = agreementOf(evaluate({ kind: 'caseAgreement', specialistText: 'pneumothorax effusion', aggregatorText: 'pneumothorax effusion cardiomegaly' }));
  expectedEvaluations += 1;
  assert.ok(nearly(fullAdoption.adoptionRate, 1), 'fully adopted specialist findings must yield adoptionRate 1, got ' + show(fullAdoption));
  assert.equal(show(fullAdoption.aggregatorOnly), show(['cardiomegaly']), 'aggregator-only terms must still be reported under full adoption, got ' + show(fullAdoption));
  rejects(() => evaluate({ kind: 'caseAgreement', specialistText: '', aggregatorText: 'text' }), 'empty specialist text', assert);
  rejects(() => evaluate({ kind: 'caseAgreement', specialistText: 'text', aggregatorText: '' }), 'empty aggregator text', assert);

  // (10) 评估记录可读取，且未知评价类型不会被静默接受。
  rejects(() => evaluate({ kind: 'not-a-real-evaluation' }), 'unknown evaluation kind', assert);
  assert.equal(service.evaluations().length, expectedEvaluations, 'every successful evaluation must be readable as one recorded result');

  // 角色边界：evaluationFeedback 是编排旁的服务扩展，不替换原生 AgentFactory。
  assert.equal(typeof ctx.agents.create, 'function', 'native agent creation must stay available');
  assert.equal(typeof ctx.agents.resume, 'function', 'native agent resume must stay available');
  assert.equal(typeof ctx.agents.setFactory, 'function', 'the native factory slot must stay on the agents service');
}

/** 只读取模型请求里 messages[].content 的文本块，不递归收集对象字符串。 */
function requestText(request) {
  const messages = (request && request.messages) || [];
  const parts = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const content = message.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

/** 集成检查：全新真实 Profile 中跑完整 Agent 回合，核对采样与可读反馈。 */
export async function integrationCheck(ctx, assert, options = {}) {
  const role = options.role;
  const runTask = options.runTask;
  assert.equal(role, 'evaluationFeedback', 'entry role must stay evaluationFeedback');
  assert.equal(typeof runTask, 'function', 'host must provide runTask');

  const { name, service } = findEvalService(ctx, assert);
  assert.ok(/eval/i.test(name), 'service name must keep an evaluation-specific prefix, got ' + name);
  const evaluate = resolveInvoker(service, assert);

  let baselineValue;
  let recordBase = -1;
  let evaluationBase = -1;
  let runSessionId;
  let expectedTypes = null;
  let expectedTotal = -1;

  const prompt = '请基于这批创伤严重度离线评价样本，说明纯文本与多模态 micro-F1 的差值和方向。';
  const response = '纯文本 micro-F1 为 0.5，多模态为 0.75，差值为 +0.25，方向为多模态更好。';

  const result = await runTask({
    prompt,
    responses: [response],
    before: (agent) => {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'before() must receive the real SDK Agent');
      runSessionId = agent.session.id;
      assert.equal(agent.id, runSessionId, 'the native Agent id must be its session id');
      assert.ok(typeof agent.session.header.cwd === 'string' && agent.session.header.cwd.startsWith('/'), 'the real session must carry an absolute cwd');
      for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
        assert.equal(typeof agent[method], 'function', 'native Agent driver method ' + method + ' must stay available');
      }
      recordBase = service.records().length;
      evaluationBase = service.evaluations().length;
      const baseline = evaluate({ kind: 'classification', metric: 'microF1', records: TEXT_ONLY_ROWS });
      baselineValue = metricValue(baseline);
      assert.ok(nearly(baselineValue, 0.5), 'text-only baseline micro-F1 must be 0.5, got ' + show(baseline));
      assert.equal(service.evaluations().length, evaluationBase + 1, 'the task-input baseline must be recorded as one readable evaluation');
    },
    after: (agent, report) => {
      assert.equal(agent.session.id, runSessionId, 'after() must observe the same real agent session');
      assert.equal(ctx.agents.get(runSessionId)?.id, runSessionId, 'the real host agent registry must publish the running agent');
      const requests = (report && report.requests) || [];
      assert.ok(requests.length >= 1, 'the real model request stream must not be empty');
      assert.ok(requestText(requests[0]).includes('离线评价'), 'the real model request must carry the task prompt');
      const events = (report && report.events) || [];
      const terminal = events.filter((event) => event && (event.type === 'step/end' || event.type === 'turn/end'));
      expectedTypes = countByType(terminal);
      expectedTotal = terminal.length;
      assert.ok((expectedTypes['step/end'] || 0) >= 1, 'the real turn must emit step/end, got ' + show(expectedTypes));
      assert.ok((expectedTypes['turn/end'] || 0) >= 1, 'the real turn must emit turn/end, got ' + show(expectedTypes));
      assert.ok(events.some((event) => event.type === 'turn/end' && event.data && event.data.reason && event.data.reason.kind === 'completed'), 'the real turn must finish successfully');

      const sampled = service.records().slice(recordBase).filter((row) => row && row.sessionId === runSessionId);
      assert.equal(sampled.length, expectedTotal, 'every terminal event of the real turn must be sampled exactly once, expected ' + expectedTotal + ' got ' + show(sampled));
      const actualTypes = countByType(sampled);
      assert.equal((actualTypes['step/end'] || 0), (expectedTypes['step/end'] || 0), 'sampled step/end count must match the real turn, got ' + show(actualTypes));
      assert.equal((actualTypes['turn/end'] || 0), (expectedTypes['turn/end'] || 0), 'sampled turn/end count must match the real turn, got ' + show(actualTypes));
      assert.equal(Object.keys(actualTypes).sort().join(','), Object.keys(expectedTypes).sort().join(','), 'sampled types must match the real terminal event types, got ' + show(actualTypes));
      assert.ok(!sampled.some((row) => row.type === 'step/start'), 'non-terminal events must not be recorded as evaluation samples');

      const ablation = comparisonOf(evaluate({ kind: 'ablation', metric: 'microF1', baseline: TEXT_ONLY_ROWS, variant: MULTIMODAL_ROWS }));
      assert.ok(nearly(ablation.baseline, baselineValue), 'the post-run comparison must reuse the task-input baseline, got ' + show(ablation));
      assert.ok(nearly(ablation.variant, 0.75) && nearly(ablation.delta, 0.25) && ablation.delta > 0, 'multimodal ablation must report +0.25, got ' + show(ablation));
      assert.equal(service.evaluations().length, evaluationBase + 2, 'baseline plus post-run comparison must both be readable evaluations');
      const last = service.evaluations().at(-1);
      assert.ok(last && last.kind === 'ablation' && nearly(last.comparison && last.comparison.delta, 0.25), 'the latest readable evaluation must be the +0.25 ablation, got ' + show(last));
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must return the real model requests');
  assert.ok(requestText(result.requests[0]).includes('离线评价'), 'the returned real request stream must carry the task prompt');
  assert.ok(service.records().length >= recordBase + expectedTotal, 'the sampled turn events must persist after the turn');
  assert.equal(service.evaluations().length, evaluationBase + 2, 'evaluation records must persist after the turn');
  assert.ok(nearly(baselineValue, 0.5), 'the baseline computed in before() must stay the text-only micro-F1 0.5');
}