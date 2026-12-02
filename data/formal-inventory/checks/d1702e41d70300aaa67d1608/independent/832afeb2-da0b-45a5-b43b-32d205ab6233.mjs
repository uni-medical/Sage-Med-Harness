// LOCKED: false
/**
 * 独立验收：金标准驱动的 ACMG 变异分类评测与改进反馈服务（evaluationFeedback）。
 *
 * 论文依据：Ma et al., medRxiv 2025.06.03.25328923。
 * 论文对 LLM 输出的评测分两层：(i) 每条文献依赖型 ACMG 规则是否以相同强度/原始评分被应用，
 * 统计完全一致率与“错用 0/1/2/3 条规则”的分布；(ii) 最终分类是否与专家策展金标准一致，
 * 且 P 与 LP 在诊断上等价（Table 1/Table 2 脚注）。重分析（93 例冲突 + 57 例 VUS）另计
 * 升级/解决率与人工一致率（Table 3），同一变异重复运行要求一致性（≥2 replicates）。
 * 错分原因必须归类（先证者计数错误、图表/家系图信息丢失、功能证据误读），并形成可读反馈。
 *
 * 本文件只使用当前 ctx 中已注册的真实服务与真实 DSH 会话/Agent，不导入插件源码，不复制自测。
 */

function textBlocks(message) {
  if (!message || !Array.isArray(message.content)) return [];
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text);
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  const lines = [];
  for (const message of request.messages) {
    for (const text of textBlocks(message)) lines.push(...text.split('\n'));
  }
  return lines.join('\n');
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

const V_FOXN1 = 'NM_001369369.1(FOXN1):c.880G>A';
const V_SLC6A8 = 'NM_005629.4(SLC6A8):c.338G>A';

/**
 * 运行时检查：真实 Profile 中的已注册服务 + 真实 Session 事件投影 + 指标/反例。
 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback', '角色必须是 evaluationFeedback');

  const svc = ctx.reflect.get('acmgEvalService');
  assert.ok(svc && typeof svc.record === 'function' && typeof svc.summarize === 'function',
    'acmgEvalService 必须由插件以真实服务注册（ctx.reflect.get 可取得）');

  svc.reset();

  // ---- 真实会话事件投影：机制的核心输入通路 ----
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '必须能创建真实 DSH session 并 append 事件');
  const eventsBefore = svc.snapshot().events;

  session.append('acmgEval/record', {
    variant: V_FOXN1,
    predictedRules: [
      { rule: 'PS3', strength: 'Supporting', score: 0.18 },
      { rule: 'PM3', strength: 'Supporting', score: 1 }
    ],
    goldRules: [
      { rule: 'PS3', strength: 'Supporting', score: 0.18 },
      { rule: 'PM3', strength: 'Supporting', score: 1 }
    ],
    predictedClass: 'LP',
    goldClass: 'P',
    beforeClass: 'VUS'
  });
  session.append('acmgEval/record', {
    variant: V_SLC6A8,
    predictedRules: [{ rule: 'PS3', strength: 'Moderate', score: 0.6 }],
    goldRules: [
      { rule: 'PS3', strength: 'Supporting', score: 0.18 },
      { rule: 'PM3', strength: 'Supporting', score: 1 }
    ],
    predictedClass: 'VUS',
    goldClass: 'LP',
    beforeClass: 'VUS',
    reason: 'functional-evidence-misread'
  });
  session.append('acmgEval/replicate', { variant: V_FOXN1, classification: 'LP' });
  session.append('acmgEval/replicate', { variant: V_FOXN1, classification: 'LP' });
  session.append('acmgEval/replicate', { variant: V_SLC6A8, classification: 'VUS' });
  session.append('acmgEval/replicate', { variant: V_SLC6A8, classification: 'LP' });

  const projected = await waitFor(() => svc.snapshot().records.length === 2);
  assert.ok(projected, `真实 session 事件必须被投影为评测记录，当前=${JSON.stringify(svc.snapshot().records.length)}`);
  const snap = svc.snapshot();
  assert.ok(snap.events > eventsBefore, '插件必须订阅 session/event 并观察到真实事件');
  assert.equal(snap.records[0].variant, V_FOXN1, '按事件顺序投影变异标识');
  assert.equal(snap.records[1].predictedClass, 'VUS', '记录保留规范化后的最终分类');

  // 标准事件（非评测事件）只增加事件计数，不产生评测记录：订阅必须区分事件类型
  const beforeStandard = svc.snapshot();
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  const standardObserved = await waitFor(() => svc.snapshot().events >= beforeStandard.events + 2);
  assert.ok(standardObserved, '真实 step 事件也必须进入事件计数');
  assert.equal(svc.snapshot().records.length, beforeStandard.records.length,
    '非评测事件不得被误投影为评测记录');
  const observedEvents = svc.snapshot().events;
  assert.ok(observedEvents >= 8, `真实会话事件计数已累积（6 个评测事件 + 2 个 step 事件），实际=${observedEvents}`);

  // ---- 规则级：完全一致率 + 错用规则数分布（规则名/强度/原始评分必须同时相同）----
  const summary = svc.summarize();
  assert.equal(summary.variants, 2, '汇总覆盖两个变异');
  assert.equal(summary.ruleLevel.identical, 1, '仅第一个变异的规则集完全一致（强度与原始评分相同）');
  assert.equal(summary.ruleLevel.identicalRate, 0.5, '规则应用完全一致率=1/2');
  assert.deepEqual(summary.ruleLevel.wrongDistribution,
    { 0: 1, 1: 0, 2: 0, 3: 1, more: 0 },
    '错用规则数分布：0 条=1，第二个变异错用 3 条（缺 2 条金标准规则 + 多 1 条）');

  // ---- 最终分类：exact 与诊断等价（P 与 LP 合并）----
  assert.equal(summary.finalLevel.total, 2, '两个变异都参与了最终分类比较');
  assert.equal(summary.finalLevel.exact, 0, '两个变异都不是字面 exact 一致（LP≠P，VUS≠LP）');
  assert.equal(summary.finalLevel.diagnostic, 1, 'P↔LP 合并为诊断等价后仅第一个一致');

  // 反例：无效规则强度不得被当作强匹配
  const looseRecord = svc.record({
    variant: 'NEGATIVE:strength',
    predictedRules: [{ rule: 'PS3', strength: 'bogus', score: 0.18 }],
    goldRules: [{ rule: 'PS3', strength: 'Supporting', score: 0.18 }],
    predictedClass: 'P',
    goldClass: 'P'
  });
  assert.equal(looseRecord.predictedRules[0].strength, 'bogus',
    '服务原样保留规则判定输入，严格匹配发生在规则比较阶段');
  const withNegative = svc.summarize();
  assert.equal(withNegative.variants, 3);
  assert.equal(withNegative.ruleLevel.identical, 1, '非法强度规则不得与金标准规则判为一致');
  svc.reset();

  // ---- 错分原因归类：功能证据误读 / 先证者计数错误 / 缺失规则 ----
  svc.record({
    variant: 'NEG:proband',
    predictedRules: [{ rule: 'PM3', strength: 'Moderate', score: 2 }],
    goldRules: [{ rule: 'PM3', strength: 'Supporting', score: 1 }],
    predictedClass: 'VUS',
    goldClass: 'LP',
    reason: 'proband-count-error'
  });
  svc.record({
    variant: 'NEG:missing',
    predictedRules: [],
    goldRules: [{ rule: 'PP1', strength: 'Moderate', score: 0.25 }],
    predictedClass: 'VUS',
    goldClass: 'LP'
  });
  const failureSummary = svc.summarize();
  const reasons = failureSummary.failures.map((f) => f.reason);
  assert.ok(reasons.includes('proband-count-error'), '显式先证者计数错误必须保留原因标签');
  assert.ok(reasons.includes('rule-not-applied'), '未应用金标准规则必须归类为 rule-not-applied');
  const report = svc.report();
  assert.ok(report.includes('variants=2'), '反馈报告必须给出评测样本数');
  assert.ok(report.includes('rule-identical=0/2'), '反馈报告必须给出规则完全一致率');
  assert.ok(report.includes('failure proband-count-error: 1'), '反馈报告必须列出先证者计数错误计数');
  assert.ok(report.includes('failure rule-not-applied: 1'), '反馈报告必须列出缺失规则计数');
  assert.ok(report.includes('final-diagnostic=0/2'), '反馈报告必须给出诊断一致数');

  // ---- 重复运行一致性：不同运行结果的集合必须改变判定（reset 已清空，先按真实调用重建）----
  svc.recordReplicate(V_FOXN1, 'LP');
  svc.recordReplicate(V_FOXN1, 'LP');
  svc.recordReplicate(V_SLC6A8, 'VUS');
  svc.recordReplicate(V_SLC6A8, 'LP');
  const unanimous = svc.replicateAgreement(V_FOXN1);
  assert.deepEqual(unanimous, { runs: 2, unanimous: true, distinct: 1 }, '两次相同运行必须一致');
  svc.recordReplicate(V_SLC6A8, 'P');
  const split = svc.replicateAgreement(V_SLC6A8);
  assert.deepEqual(split, { runs: 3, unanimous: false, distinct: 3 }, '三次不同运行必须判为不一致');
  assert.equal(svc.replicateAgreement('never-recorded').runs, 0, '未记录变异的重复一致性为空');
  svc.reset();
  assert.equal(svc.summarize().variants, 0, 'reset 必须清空真实服务状态');

  // ---- 重分析：从 VUS/冲突分类出发的解决率、升级率与金标准一致率 ----
  svc.record({
    variant: 'REANALYSIS:resolved',
    predictedRules: [{ rule: 'PS3', strength: 'Strong', score: 0.9 }],
    goldRules: [{ rule: 'PS3', strength: 'Strong', score: 0.9 }],
    predictedClass: 'LP',
    goldClass: 'P',
    beforeClass: 'VUS'
  });
  svc.record({
    variant: 'REANALYSIS:unresolved',
    predictedRules: [{ rule: 'PM3', strength: 'Supporting', score: 1 }],
    goldRules: [{ rule: 'PM3', strength: 'Supporting', score: 1 }],
    predictedClass: 'VUS',
    goldClass: 'VUS',
    beforeClass: 'VUS'
  });
  svc.record({
    variant: 'REANALYSIS:false-upgrade',
    predictedRules: [{ rule: 'PP4', strength: 'Supporting', score: 0.9 }],
    goldRules: [{ rule: 'PP4', strength: 'Supporting', score: 0.9 }],
    predictedClass: 'LP',
    goldClass: 'LB',
    beforeClass: 'VUS'
  });
  const reanalysis = svc.summarizeReanalysis();
  assert.equal(reanalysis.total, 3, '重分析统计覆盖三个 VUS 变异');
  assert.equal(reanalysis.resolved, 2, '两个变异离开 VUS（resolution）');
  assert.equal(reanalysis.resolvedRate, 2 / 3, '解决率=2/3');
  assert.equal(reanalysis.upgraded, 2, '两个方向为致病的升级');
  assert.equal(reanalysis.upgradedRate, 2 / 3, '升级率=2/3');
  assert.equal(reanalysis.concordant, 2, '与金标准诊断一致 2/3（P/LP 等价，LB 与 LP 不等价）');
  assert.equal(reanalysis.concordantRate, 2 / 3, '重分析一致率=2/3');
  svc.reset();

  // ---- 隔离性：服务实例可跨调用保留，但非法输入必须拒绝 ----
  assert.throws(() => svc.record(null), TypeError, '非对象评测记录必须抛 TypeError');
  assert.throws(() => svc.recordReplicate('v', 'not-a-class'), TypeError, '非法分类必须抛 TypeError');
  assert.throws(() => svc.recordReplicate(null, 'LP'), TypeError, '缺少变异标识必须抛 TypeError');
}

/**
 * 集成检查：全新真实 DSH Profile 中，由真实 Agent 回合驱动。
 * 组件是被动评测/反馈服务（不控制模型调用），因此集成断言集中在：
 * 1) 真实回合的会话事件确实进入服务的订阅计数；
 * 2) 服务状态在同一真实回合前后保持（真实服务而非一次性闭包）；
 * 3) 不同评测状态在真实回合结束后产生不同的可读反馈；
 * 4) 含真实工具调用的回合比纯文本回合产生更多被观察事件（事件驱动而非常量）。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须在具体 Entry 下运行');
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof runTask, 'function', '集成检查必须依赖真实 runTask');

  const svc = ctx.reflect.get('acmgEvalService');
  assert.ok(svc && typeof svc.record === 'function' && typeof svc.report === 'function',
    '全新 Profile 中必须注册真实 acmgEvalService');

  // ---- 阶段 A：纯文本真实回合，评测状态为“规则完全一致 + 诊断一致” ----
  svc.reset();
  let eventsBeforeA = 0;
  let reportA = '';
  let deltaA = 0;
  await runTask({
    prompt: '请用一句话汇报本轮 ACMG 规则级评测结论。评测数据已由评测服务预置。',
    responses: ['本轮规则应用与最终分类均与金标准一致。'],
    before(agent) {
      svc.reset();
      svc.record({
        variant: V_FOXN1,
        predictedRules: [
          { rule: 'PS3', strength: 'Supporting', score: 0.18 },
          { rule: 'PM3', strength: 'Supporting', score: 1 }
        ],
        goldRules: [
          { rule: 'PS3', strength: 'Supporting', score: 0.18 },
          { rule: 'PM3', strength: 'Supporting', score: 1 }
        ],
        predictedClass: 'P',
        goldClass: 'P',
        beforeClass: 'VUS'
      });
      svc.recordReplicate(V_FOXN1, 'P');
      svc.recordReplicate(V_FOXN1, 'P');
      eventsBeforeA = svc.snapshot().events;
    },
    after(agent, { requests, events }) {
      const snap = svc.snapshot();
      assert.equal(snap.records.length, 1, '真实回合期间预置评测记录必须保留在服务中');
      assert.ok(snap.events > eventsBeforeA, '真实回合的 session 事件必须被插件订阅观察');
      deltaA = snap.events - eventsBeforeA;
      assert.equal(svc.replicateAgreement(V_FOXN1).unanimous, true, '回合内重复运行一致性仍可查询');
      reportA = svc.report();
      assert.ok(reportA.includes('variants=1'), '反馈报告必须基于真实回合中保留的评测记录');
      assert.ok(reportA.includes('rule-identical=1/1'), '规则完全一致数必须来自真实服务状态');
      assert.ok(reportA.includes('final-exact=1/1'), '最终分类一致数必须来自真实服务状态');
      assert.ok(reportA.includes('final-diagnostic=1/1'), '诊断一致数必须来自真实服务状态');
      assert.ok(!reportA.includes('failure '), '完全一致且诊断一致时不得报告错分原因');
      const promptText = requestText(requests[0]);
      assert.ok(promptText.includes('ACMG 规则级评测'), '真实回合必须承载本次任务提示');
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件');
    }
  });

  // ---- 阶段 B：含真实工具调用的回合，评测状态为“错用规则 + 先证者计数错误” ----
  const toolProbe = 'acmg-eval-ok';
  let eventsBeforeB = 0;
  let deltaB = 0;
  let reportB = '';
  await runTask({
    prompt: '先确认工作目录可用，再汇报本轮 ACMG 评测的错分原因。',
    responses: [
      { tool: 'bash', arguments: { description: '确认评测环境可用', command: `echo ${toolProbe}` } },
      '本轮存在先证者计数错误，需按错分原因反馈给策展者。'
    ],
    async before(agent) {
      svc.reset();
      svc.record({
        variant: V_SLC6A8,
        predictedRules: [{ rule: 'PS3', strength: 'Moderate', score: 0.6 }],
        goldRules: [
          { rule: 'PS3', strength: 'Supporting', score: 0.18 },
          { rule: 'PM3', strength: 'Supporting', score: 1 }
        ],
        predictedClass: 'VUS',
        goldClass: 'LP',
        beforeClass: 'VUS',
        reason: 'proband-count-error'
      });
      svc.recordReplicate(V_SLC6A8, 'VUS');
      svc.recordReplicate(V_SLC6A8, 'LP');
      const definitions = await ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) 必须返回真实工具定义数组');
      const bash = definitions.find((definition) => definition && definition.name === 'bash');
      assert.ok(bash, '真实 Profile 中必须提供原生 bash 工具');
      const parameters = bash.parameters;
      assert.ok(parameters && typeof parameters === 'object' && parameters.type === 'object',
        'bash 工具 parameters 必须是 JSON Schema 对象');
      assert.ok(parameters.properties && parameters.properties.command, 'bash schema 必须声明 command 属性');
      assert.ok(parameters.properties && parameters.properties.description, 'bash schema 必须声明 description 属性');
      assert.ok(Array.isArray(parameters.required), 'bash schema 必须在顶层 required 数组声明必填字段');
      assert.ok(parameters.required.includes('command'), 'bash 必填字段必须包含 command');
      assert.ok(parameters.required.includes('description'), 'bash 必填字段必须包含 description');
      eventsBeforeB = svc.snapshot().events;
    },
    after(agent, { requests, events }) {
      const snap = svc.snapshot();
      assert.equal(snap.records.length, 1, '评测记录必须跨真实回合保留');
      assert.ok(snap.events > eventsBeforeB, '含工具调用的真实回合事件必须被订阅观察');
      deltaB = snap.events - eventsBeforeB;
      assert.equal(svc.replicateAgreement(V_SLC6A8).unanimous, false, '不一致的重复运行必须可被识别');
      reportB = svc.report();
      assert.ok(reportB.includes('variants=1'));
      assert.ok(reportB.includes('rule-identical=0/1'), '错用规则的变体不得计入完全一致');
      assert.ok(reportB.includes('failure proband-count-error: 1'), '错分原因必须按论文类别输出');
      assert.ok(reportB.includes('final-diagnostic=0/1'), 'VUS 与 LP 在诊断上不等价');
      assert.ok(reportB !== reportA, '不同评测状态必须在真实回合结束后产生不同反馈报告');
      const toolEvents = events.filter((event) => event && event.type === 'tool/result');
      assert.ok(toolEvents.length >= 1, '真实回合必须产生 tool/result 事件');
      const toolText = JSON.stringify(toolEvents);
      assert.ok(toolText.includes(toolProbe), '原生 bash 必须实际执行并回写 echo 输出（参数需符合真实 schema）');
    }
  });

  assert.ok(deltaA >= 1, '纯文本真实回合必须产生至少一个被观察事件');
  assert.ok(deltaB > deltaA,
    `含工具调用的回合应产生更多被观察事件（文本回合=${deltaA}，工具回合=${deltaB}）`);

  svc.reset();
  assert.equal(svc.summarize().variants, 0, '集成检查结束后必须能清空真实服务状态');
}