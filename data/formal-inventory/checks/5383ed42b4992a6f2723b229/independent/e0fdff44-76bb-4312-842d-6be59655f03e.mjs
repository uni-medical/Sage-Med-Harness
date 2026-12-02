// LOCKED: false
/**
 * MedRSI evaluation-feedback 独立行为验收。
 *
 * 论文依据（MedRSI, §2.2/§2.3）：
 *  - 临床代价加权失败优先级 qi = ei(1 + λci)，ci = si/4，si ∈ {0..4}；
 *  - 队列临床代价 C = (1/n) Σ ei·ci，并按严重/危重（si ≥ 3）比例报告；
 *  - 失败按能力缺口聚类，簇内按 qi 降序，选取有界反思缓冲时先取每个簇的最高代表；
 *  - 候选工具在发现队列之后的 K 个队列上配对评估：mean ΔP > δ 且 mean ΔC ≤ 0 才可注册；
 *  - 试验期间稳定注册表哈希变化时，候选必须重评（reevaluate）而不是直接注册。
 *
 * 集成契约（由 review.json 记录，修复者据此接线）：
 *  1. 评价服务必须以源码声明的服务名 `medrsiEvalFeedback` 注册在真实宿主中；
 *  2. 优先级/反思缓冲与注册判定必须是模型可见的真实入口（工具），模型调用后其决定
 *     必须回到后续模型请求并改变下一动作；
 *  3. 插件对真实会话事件的观察必须来自真实 Agent 回合，而不是构造的 ctx/event。
 *
 * 检查只使用当前 ctx 中已安装的真实服务，不导入旧源码纯函数，不硬编码 Entry 版本。
 */

const SERVICE_NAME = 'medrsiEvalFeedback';

function close(actual, expected, eps = 1e-9) {
  return typeof actual === 'number' && Math.abs(actual - expected) <= eps;
}

function uniq(arr) {
  return [...new Set(arr)];
}

/** 只读取所选请求 messages[].content 中的文本块，不递归收集元数据字符串。 */
function requestText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        }
      }
    }
  }
  return parts.join('\n');
}

function findTool(schemas, re) {
  return schemas.find((s) => re.test(s?.name ?? '') || re.test(s?.description ?? ''));
}

function failingCandidate() {
  return {
    id: 'texture-rim-candidate',
    versionHash: 'v-texture-1',
    referenceRegistryHash: 'registry-A',
    cohorts: [
      {
        cohortId: 'trial-1',
        cases: [
          { referenceScore: 0.5, candidateScore: 0.53, referenceCorrect: true, candidateCorrect: true },
          { referenceScore: 0.5, candidateScore: 0.53, referenceCorrect: true, candidateCorrect: true },
        ],
      },
      {
        cohortId: 'trial-2',
        cases: [
          { referenceScore: 0.5, candidateScore: 0.49, referenceCorrect: true, candidateCorrect: true },
          { referenceScore: 0.5, candidateScore: 0.49, referenceCorrect: true, candidateCorrect: true },
        ],
      },
      {
        cohortId: 'trial-3',
        cases: [
          { referenceScore: 0.5, candidateScore: 0.48, referenceCorrect: true, candidateCorrect: true },
          { referenceScore: 0.5, candidateScore: 0.48, referenceCorrect: true, candidateCorrect: true },
        ],
      },
    ],
  };
}

function qualifyingCandidate() {
  return {
    id: 'cup-disc-segmenter',
    versionHash: 'v-cdr-2',
    referenceRegistryHash: 'registry-A',
    cohorts: [
      {
        cohortId: 'trial-1',
        cases: [
          { referenceScore: 0.5, candidateScore: 0.55, referenceCorrect: true, candidateCorrect: true },
          { referenceScore: 0.5, candidateScore: 0.55, referenceCorrect: true, candidateCorrect: true },
        ],
      },
      {
        cohortId: 'trial-2',
        cases: [
          { referenceScore: 0.5, candidateScore: 0.52, referenceCorrect: true, candidateCorrect: true },
          { referenceScore: 0.5, candidateScore: 0.52, referenceCorrect: true, candidateCorrect: true },
        ],
      },
      {
        cohortId: 'trial-3',
        cases: [
          { referenceScore: 0.5, candidateScore: 0.53, referenceCorrect: true, candidateCorrect: true },
          { referenceScore: 0.5, candidateScore: 0.53, referenceCorrect: true, candidateCorrect: true },
        ],
      },
    ],
  };
}

function priorityFailures() {
  return {
    failures: [
      { id: 'a1', cluster: 'cup-boundary', correct: false, grade: 4, evidence: 'advanced glaucoma discharged' },
      { id: 'a2', cluster: 'cup-boundary', correct: false, grade: 3, evidence: 'rim width uncertain' },
      { id: 'b1', cluster: 'synthesis', correct: false, grade: 1, evidence: 'discordant measurements' },
      { id: 'b2', cluster: 'synthesis', correct: false, grade: 0, evidence: 'borderline label' },
      { id: 'ok', cluster: 'cup-boundary', correct: true },
    ],
    budget: 2,
    lambda: 2,
  };
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(entryId, 'entryId is required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `真实宿主必须以 ${SERVICE_NAME} 提供评价服务`);

  // ---- 冻结配置：论文默认 λ=2, K=3, δ=0.005 ----
  assert.equal(service.lambda, 2, 'λ 默认必须为论文配置 2');
  assert.equal(service.k, 3, 'K 默认必须为论文配置 3');
  assert.ok(close(service.delta, 0.005), 'δ 默认必须为论文配置 0.005');

  // ---- 1. 临床后果归一化与失败优先级 qi = ei(1+λci) ----
  assert.equal(service.normalizeConsequence(0), 0);
  assert.ok(close(service.normalizeConsequence(2), 0.5));
  assert.ok(close(service.normalizeConsequence(3), 0.75), 's=3 必须归一化为 3/4');
  assert.equal(service.normalizeConsequence(4), 1);
  assert.throws(() => service.normalizeConsequence(5), '越界后果分必须拒绝');
  assert.throws(() => service.normalizeConsequence(1.5), '非整数后果分必须拒绝');

  assert.equal(service.failurePriority({ correct: true, grade: 4 }), 0, '正确预测优先级必须为 0');
  assert.ok(close(service.failurePriority({ correct: false, grade: 0 }), 1), 'grade 0 错误仍保留基础优先级 1');
  assert.ok(close(service.failurePriority({ correct: false, grade: 2 }), 2), 'λ=2,ci=0.5 → q=2');
  assert.ok(close(service.failurePriority({ correct: false, grade: 3 }), 2.5), 'λ=2,ci=0.75 → q=2.5');
  assert.ok(close(service.failurePriority({ correct: false, grade: 4 }), 3), 'λ=2,ci=1 → q=3');
  assert.throws(() => service.failurePriority({ correct: 'no', grade: 2 }), 'correct 非布尔必须拒绝');
  assert.throws(() => service.failurePriority({ correct: false, grade: 0, lambda: -1 }), '负 λ 必须拒绝');

  // ---- 2. 队列临床代价（独立验算，含严重错误比例） ----
  const cost = service.clinicalCost([
    { correct: true },
    { correct: false, grade: 4 },
    { correct: false, grade: 0 },
    { correct: false, grade: 2 },
  ]);
  assert.equal(cost.n, 4);
  assert.equal(cost.errors, 3);
  assert.equal(cost.severe, 1, 'si>=3 才计为严重/危重');
  assert.ok(close(cost.cost, 1.5 / 4), 'C = (1+0+0.5)/4 = 0.375');
  assert.ok(close(cost.per100, 37.5), '每百例临床代价 = 37.5');
  assert.ok(close(cost.severeRate, 0.25));

  const cost2 = service.clinicalCost([{ correct: false, grade: 2 }, { correct: true }]);
  assert.ok(close(cost2.cost, 0.25), '输入变化必须改变临床代价');
  assert.equal(cost2.severe, 0);
  assert.throws(() => service.clinicalCost([]), '空队列必须拒绝');
  assert.throws(() => service.clinicalCost([{ correct: false }]), '缺失后果分必须拒绝');
  assert.throws(() => service.clinicalCost([{ correct: false, grade: 9 }]), '越界后果分必须拒绝');

  // ---- 3. 能力缺口聚类 + 有界反思缓冲（先每簇取最高代表） ----
  const failures = [
    { id: 'a1', cluster: 'A', correct: false, grade: 4 },
    { id: 'a2', cluster: 'A', correct: false, grade: 3 },
    { id: 'b1', cluster: 'B', correct: false, grade: 1 },
    { id: 'b2', cluster: 'B', correct: false, grade: 0 },
    { id: 'ok', cluster: 'A', correct: true },
  ];
  const buffer = service.selectReflectionBuffer(failures, { budget: 3, lambda: 2 });
  assert.deepEqual(
    buffer.selected.map((s) => s.id),
    ['a1', 'b1', 'a2'],
    '预算 3 时必须先取每簇最高代表 a1/b1，再回到次高 a2',
  );
  assert.equal(buffer.considered, 4, '正确样本不计入反思候选');
  assert.deepEqual(buffer.clusters, [
    { clusterId: 'A', size: 2 },
    { clusterId: 'B', size: 2 },
  ]);
  assert.ok(close(buffer.selected[0].priority, 3));
  assert.ok(close(buffer.selected[0].consequence, 1));

  const budgetBoundary = service.selectReflectionBuffer(failures, { budget: 1 });
  assert.equal(budgetBoundary.selected.length, 1);
  assert.equal(budgetBoundary.selected[0].id, 'a1', '预算 1 时只取全局最高优先级');

  const overBudget = service.selectReflectionBuffer(failures, { budget: 99 });
  assert.equal(overBudget.selected.length, 4, '预算大于错误数时不得死循环或补位');

  // λ 改变决策：同一批失败在 λ=2 时按临床后果排序，λ=0 时退化为按 id 排序。
  const lambdaFailures = [
    { id: 'a-low', cluster: 'A', correct: false, grade: 0 },
    { id: 'z-high', cluster: 'A', correct: false, grade: 4 },
  ];
  const uniform = service.selectReflectionBuffer(lambdaFailures, { budget: 1, lambda: 0 });
  assert.deepEqual(uniform.selected.map((s) => s.id), ['a-low'], 'λ=0 时 q 全为 1，按 id 升序');
  const weighted = service.selectReflectionBuffer(lambdaFailures, { budget: 1, lambda: 2 });
  assert.deepEqual(
    weighted.selected.map((s) => s.id),
    ['z-high'],
    'λ=2 时高后果失败必须压过 id 顺序：z-high 的 q=3 大于 a-low 的 q=1',
  );
  assert.throws(() => service.selectReflectionBuffer(failures, { budget: 0 }), '预算必须为正整数');
  assert.throws(
    () => service.selectReflectionBuffer([{ id: 'x', cluster: 'A', correct: false, grade: 7 }], { budget: 1 }),
    '越界后果分必须拒绝',
  );

  // ---- 4. 配对队列试验：mean ΔP > δ 且 mean ΔC ≤ 0 ----
  const good = service.evaluateCandidateTrials(qualifyingCandidate());
  assert.equal(good.perCohort.length, 3);
  // 独立验算：ΔP = (0.05 + 0.02 + 0.03)/3 = 0.0333…
  assert.ok(close(good.meanDeltaPerformance, 0.1 / 3, 1e-6), '均值增益必须为三队列配对差均值');
  assert.ok(close(good.meanDeltaCost, 0), '配对病例一致时临床代价变化必须为 0');
  assert.equal(good.performanceOk, true, '均值增益必须超过 δ');
  assert.equal(good.costOk, true);
  assert.equal(good.eligible, true);
  assert.equal(good.versionHash, 'v-cdr-2', '候选版本哈希必须随试验记录保留');

  const fading = service.evaluateCandidateTrials(failingCandidate());
  assert.ok(close(fading.meanDeltaPerformance, 0, 1e-9), '早期增益消退时均值必须为 0');
  assert.equal(fading.performanceOk, false);
  assert.equal(fading.eligible, false, '发现期增益不能替代后续队列均值');

  const costIncrease = service.evaluateCandidateTrials({
    id: 'costly',
    versionHash: 'v-costly',
    referenceRegistryHash: 'registry-A',
    cohorts: [0, 1, 2].map((i) => ({
      cohortId: `t${i}`,
      cases: [
        { referenceScore: 0.5, candidateScore: 0.6, referenceCorrect: true, candidateCorrect: false, candidateGrade: 4 },
        { referenceScore: 0.5, candidateScore: 0.6, referenceCorrect: true, candidateCorrect: false, candidateGrade: 4 },
      ],
    })),
  });
  assert.equal(costIncrease.performanceOk, true);
  assert.ok(close(costIncrease.meanDeltaCost, 1), '每例新增 ci=1 错误 → ΔC=1');
  assert.equal(costIncrease.costOk, false, '以更高临床代价换来的增益不能注册');
  assert.equal(costIncrease.eligible, false);

  assert.throws(
    () => service.evaluateCandidateTrials({ ...qualifyingCandidate(), cohorts: qualifyingCandidate().cohorts.slice(0, 2) }),
    '队列数不足 K 时必须拒绝而不是提前注册',
  );
  assert.throws(
    () => service.evaluateCandidateTrials({ ...qualifyingCandidate(), cohorts: [{ cohortId: 't', cases: [] }] }),
    '空队列必须拒绝',
  );

  // ---- 5. 注册判定与注册表哈希变化重评 ----
  const decision = service.registrationDecision(good, { currentRegistryHash: 'registry-A' });
  assert.equal(decision.status, 'register');
  const reevaluate = service.registrationDecision(good, { currentRegistryHash: 'registry-B' });
  assert.equal(reevaluate.status, 'reevaluate', '试验期间注册表变化必须要求重评');
  assert.equal(reevaluate.eligible, false, '重评状态下不得直接准入');
  assert.equal(service.registrationDecision(fading, { currentRegistryHash: 'registry-A' }).status, 'discard');
  assert.equal(service.registrationDecision(fading, { currentRegistryHash: 'registry-A' }).reason, 'insufficient-gain');
  const costDecision = service.registrationDecision(costIncrease, { currentRegistryHash: 'registry-A' });
  assert.equal(costDecision.status, 'discard');
  assert.equal(costDecision.reason, 'cost-increase');

  // ---- 6. 真实宿主会话事件观察（非构造事件） ----
  const before = service.records().length;
  const session = ctx.sessions.create(undefined, { meta: { cwd: '/tmp' } });
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  const seen = [];
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const records = service.records();
    const mine = records.filter((r) => r.sessionId === session.id);
    if (mine.some((r) => r.eventType === 'step/end' && r.step === 0)) {
      seen.push(...mine);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(
    seen.some((r) => r.eventType === 'step/end' && r.turn === 0 && r.step === 0),
    '评价服务必须在真实会话 step/end 上产生反馈记录',
  );
  assert.ok(service.records().length > before, '记录必须随真实事件增长');
  assert.ok(
    !seen.some((r) => r.eventType === 'step/start'),
    'step/start 不应被当作失败反馈记录',
  );
  if (typeof session.dispose === 'function') {
    try {
      session.dispose();
    } catch {
      /* 清理失败不影响行为结论 */
    }
  }

  // 服务不得把内部记录可变地暴露给调用方。
  const snapshot = service.records();
  snapshot.push({ injected: true });
  assert.ok(!service.records().some((r) => r.injected), 'records() 必须返回副本');
}

/**
 * 在全新真实 Profile 中执行：用真实 Agent 回合证明评价反馈参与编排。
 * 阶段 1：真实回合必须被服务观察（插件声明的会话反馈入口）。
 * 阶段 2：模型可见入口调用后，机制决定必须进入后续请求并改变下一动作；
 *         输入（消退增益 vs 持续增益）不同必须得到不同注册决定。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(entryId, 'entryId is required');
  assert.equal(typeof runTask, 'function', 'integrationCheck 必须由宿主注入 runTask');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `新 Profile 必须以 ${SERVICE_NAME} 提供评价服务`);

  // ---- 阶段 1：真实回合被服务观察 ----
  const before = service.records().length;
  const baseline = await runTask({
    prompt: '记录本轮诊断评估。',
    responses: ['已记录本轮评估。'],
  });
  assert.ok(Array.isArray(baseline.requests) && baseline.requests.length >= 1, '真实回合必须产生模型请求');
  assert.ok(Array.isArray(baseline.events) && baseline.events.length >= 1, '真实回合必须产生会话事件');
  let sawStepEnd = false;
  const recordDeadline = Date.now() + 1500;
  while (!sawStepEnd && Date.now() < recordDeadline) {
    sawStepEnd = service.records().slice(before).some((r) => r.eventType === 'step/end');
    if (!sawStepEnd) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(sawStepEnd, '真实 Agent 回合的 step/end 必须进入评价反馈记录');

  // ---- 机制入口必须在真实注册表里可见 ----
  const schemas = ctx.tools.schemas();
  assert.ok(Array.isArray(schemas) && schemas.length > 0, '真实宿主必须暴露模型可见工具定义');
  const priorityTool = findTool(schemas, /priorit|reflection\s*buffer|clinical.{0,20}cost/i);
  assert.ok(
    priorityTool,
    '缺少临床代价优先级的模型可见入口：修复后必须注册可被模型调用的评价工具（名称/描述含 priorit/reflection buffer/clinical cost）',
  );
  assert.equal(
    typeof ctx.tools.get(priorityTool.name),
    'object',
    `工具 ${priorityTool.name} 必须能在真实注册表中解析`,
  );

  // ---- 阶段 2a：优先级/反思缓冲决定进入下一请求 ----
  const failuresInput = priorityFailures();
  const priorityTurn = await runTask({
    prompt: '根据临床后果优先级选择本轮反思的失败代表。',
    responses: [
      { tool: priorityTool.name, arguments: failuresInput },
      '已按评价结果选择反思对象。',
    ],
  });
  assert.ok(priorityTurn.requests.length >= 2, '工具调用后必须发生下一次模型请求');
  const firstText = requestText(priorityTurn.requests[0]);
  assert.ok(
    !/a1|b1/.test(firstText),
    '机制决定不得由测试提示预置：首个请求不应包含被选中的失败 id',
  );
  const laterText = priorityTurn.requests.map(requestText).join('\n');
  assert.match(laterText, /a1/, '机制选择的高后果代表 a1 必须进入后续模型请求');
  assert.match(laterText, /b1/, '预算内第二簇代表 b1 必须进入后续模型请求');
  assert.ok(
    !/\bb2\b/.test(laterText),
    '预算 2 时低优先级的 b2 不应进入反思缓冲',
  );
  assert.match(
    laterText,
    /1\.5/,
    '后续请求必须携带临床代价加权后的优先级数值（b1 的 λ=2,ci=0.25 → 1.5），而不是仅列 id',
  );

  // ---- 阶段 2b：同一入口在注册判定上必须改变下一动作（消退 → 拒绝） ----
  const registrationTool = findTool(schemas, /regist|cohort\s*trial|trial.{0,20}cohort/i);
  assert.ok(
    registrationTool,
    '缺少候选注册判定的模型可见入口：修复后必须注册可被模型调用的注册/试验工具（名称/描述含 regist/cohort trial）',
  );
  const fadingTurn = await runTask({
    prompt: '对候选工具执行配对队列试验并决定是否注册。',
    responses: [
      {
        tool: registrationTool.name,
        arguments: { candidate: failingCandidate(), currentRegistryHash: 'registry-A' },
      },
      '候选的后续队列增益已消退。',
    ],
  });
  const fadingText = fadingTurn.requests.map(requestText).join('\n');
  assert.match(fadingText, /discard|insufficient|reject|拒绝/i, '消退增益必须被判为不注册并回到模型请求');

  const goodTurn = await runTask({
    prompt: '对另一个候选工具执行配对队列试验并决定是否注册。',
    responses: [
      {
        tool: registrationTool.name,
        arguments: { candidate: qualifyingCandidate(), currentRegistryHash: 'registry-A' },
      },
      '候选满足持续增益与临床代价条件。',
    ],
  });
  const goodText = goodTurn.requests.map(requestText).join('\n');
  assert.ok(!/discard|insufficient/i.test(goodText), '持续增益候选不得被判为丢弃');
  assert.match(goodText, /register|eligible|准入|注册/i, '持续增益且代价不升必须判为可注册');
  assert.ok(
    /discard|insufficient|reject|拒绝/i.test(fadingText) && !/discard|insufficient|reject|拒绝/i.test(goodText),
    '同一入口在不同试验输入下必须给出不同注册决定',
  );

  const changedRegistryTurn = await runTask({
    prompt: '注册表在试验期间发生变化，请给出准入判定。',
    responses: [
      {
        tool: registrationTool.name,
        arguments: { candidate: qualifyingCandidate(), currentRegistryHash: 'registry-B' },
      },
      '注册表已变化，需要重评。',
    ],
  });
  const changedText = changedRegistryTurn.requests.map(requestText).join('\n');
  assert.match(
    changedText,
    /reevaluat|re-evaluat|重评/i,
    '注册表哈希变化必须要求重评而不是直接注册',
  );

  // 真实服务调用：注册决定必须与服务在真实输入上的判定一致。
  const liveDecision = service.registrationDecision(
    service.evaluateCandidateTrials(qualifyingCandidate()),
    { currentRegistryHash: 'registry-B' },
  );
  assert.equal(liveDecision.status, 'reevaluate', '真实服务与集成回合的判定必须一致');
}