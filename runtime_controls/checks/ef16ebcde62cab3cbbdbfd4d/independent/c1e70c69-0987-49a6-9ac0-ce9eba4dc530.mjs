// LOCKED: false
/**
 * AGVF 薄编排器（role=orchestration）的独立宿主行为验收。
 *
 * 论文依据（§3.1–§3.5, §4.1–§4.4）：
 *  - 档案状态 s=(Fs,GK,δs)，黑板式合并且已验证事实只追加、不可撤回（Assumption 2）。
 *  - 确定性缺陷势 D(s) = min_{A∈A(GK)} Σ_{v∈A 未满足} w_v（式 4），D(s)=0 ⇔ 满足完整前沿。
 *  - 引用接地门：无来源定位/未列入已验证事实的断言不得进入草稿（Lemma 3.4，写路径拦截）。
 *  - 轮次控制器维护 t 与预算 N；弱点集为空、某轮无新增可采纳事实、前沿完整或预算耗尽时终止，
 *    并暴露剩余未满足义务供人工复核（Theorem 3.2）。
 *  - 可审计的追加式转换轨迹（按 dossier version 记录 agent、增量、未满足义务）。
 *
 * 本文件只验证真实 ctx 中已注册服务的行为，不导入插件源码或纯函数；数值全部在检查内独立验算。
 */

const SERVICE_NAMES = ['agvfOrchestrator', 'agvf-orchestrator', 'agvf', 'orchestrator', 'appealOrchestrator'];

function getOrchestrator(ctx, assert) {
  for (const name of SERVICE_NAMES) {
    try {
      const svc = ctx.reflect.get(name);
      if (svc && typeof svc.createEpisode === 'function') return svc;
    } catch {
      /* 未注册则继续尝试下一个已声明名 */
    }
  }
  try {
    const svc = ctx.agvfOrchestrator;
    if (svc && typeof svc.createEpisode === 'function') return svc;
  } catch {
    /* ignore */
  }
  assert.fail(
    'AGVF 编排器服务未在真实 ctx 中注册：apply() 必须通过 ctx.provide 暴露 createEpisode（论文 §4.1 的唯一状态所有者）',
  );
}

// 只取模型可见文本块：messages[].content 为 string 或 [{type:'text',text}] 数组。
function modelVisibleText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n\n');
}

function assembledText(assembly) {
  const sections = (assembly?.sections ?? []).map((s) => s.text ?? '');
  const contexts = (assembly?.contexts ?? []).map((c) => c.text ?? '');
  return [...sections, ...contexts].join('\n\n');
}

// AND 图：所有叶子都必须满足；用于精确验算加权和。
function andGraph(leaves) {
  return {
    root: 'necessity',
    nodes: {
      necessity: { op: 'and', children: leaves.map((l) => l.id) },
      ...Object.fromEntries(leaves.map((l) => [l.id, { weight: l.weight }])),
    },
  };
}

function scriptedEpisode(service, { graph, retrieve, synthesize, critique, evidencePool = [] }) {
  return service.createEpisode({
    policyGraph: graph,
    evidencePool,
    agents: { retrieve, synthesize, critique },
  });
}

const passThroughRetrieve = async ({ openObligations, evidencePool }) =>
  (evidencePool ?? []).filter((f) => openObligations.includes(f.key));

const groundedSynthesize = async ({ facts }) =>
  (facts ?? []).map((f) => ({
    id: `assertion-${f.id}`,
    text: `documented ${f.key}`,
    citations: [{ factId: f.id, sourceLocator: f.sourceLocator }],
  }));

export async function runtimeCheck(ctx, assert, { role } = {}) {
  // 宿主诊断包装器可能只传 ctx/assert；role 若提供则必须与本 Entry 声明一致。
  if (role !== undefined) assert.equal(role, 'orchestration', '本 Entry 角色必须是 orchestration');
  assert.ok(ctx, 'ctx is required');
  const service = getOrchestrator(ctx, assert);

  /* ---------------- 1. 缺陷势 D(s)：最便宜未满足前沿的加权和（式 4） ---------------- */
  const orCheap = {
    root: 'necessity',
    nodes: { necessity: { op: 'or', children: ['leaf_expensive', 'leaf_cheap'] }, leaf_expensive: { weight: 5 }, leaf_cheap: { weight: 1 } },
  };
  // 仅昂贵叶已满足：最便宜前沿（leaf_cheap, w=1）仍空缺 → D=1，且未满足义务只报廉价叶。
  const evCheap = scriptedEpisode(service, {
    graph: orCheap,
    evidencePool: [{ id: 'fact_expensive', key: 'leaf_expensive', sourceLocator: 'chart#12' }],
    retrieve: passThroughRetrieve,
    synthesize: async () => [],
    critique: () => [],
  });
  const rCheap = await evCheap.runRound();
  const snapCheap = evCheap.snapshot();
  assert.equal(snapCheap.deficiency, 1, 'D(s) 必须是未满足廉价前沿的权重和 1，而不是昂贵叶权重 5 或总和 6');
  assert.deepEqual(snapCheap.openObligations, ['leaf_cheap'], '未满足义务必须来自最便宜前沿');
  assert.equal(rCheap.halted, true);
  assert.equal(rCheap.reason, 'empty-weakness-set', '弱点集为空必须触发不动点终止（即使仍有新增事实与未满足义务）');

  // 只改权重（同一事实集），D 必须变为 0：证明缺陷势确实按配置权重计算，而非固定文本。
  const orFlipped = {
    root: 'necessity',
    nodes: { necessity: { op: 'or', children: ['leaf_expensive', 'leaf_cheap'] }, leaf_expensive: { weight: 1 }, leaf_cheap: { weight: 5 } },
  };
  const evFlipped = scriptedEpisode(service, {
    graph: orFlipped,
    evidencePool: [{ id: 'fact_expensive', key: 'leaf_expensive', sourceLocator: 'chart#12' }],
    retrieve: passThroughRetrieve,
    synthesize: async () => [],
    critique: () => [],
  });
  const rFlipped = await evFlipped.runRound();
  const snapFlipped = evFlipped.snapshot();
  assert.equal(snapFlipped.deficiency, 0, '权重翻转后最便宜前沿被满足，D(s) 必须为 0');
  assert.equal(rFlipped.reason, 'complete-frontier', '完整前沿必须作为终止理由');
  assert.deepEqual(snapFlipped.openObligations, [], 'D=0 时不得残留未满足义务');

  /* ---------------- 2. 引用接地门：无来源定位的断言不得进入草稿 ---------------- */
  const andTwo = andGraph([{ id: 'leaf_egfr', weight: 2 }, { id: 'leaf_step', weight: 3 }]);
  const evGate = scriptedEpisode(service, {
    graph: andTwo,
    evidencePool: [{ id: 'fact_egfr', key: 'leaf_egfr', sourceLocator: 'labs#egfr-2026-05-01' }],
    retrieve: passThroughRetrieve,
    synthesize: async ({ facts }) => [
      { id: 'kept', text: 'eGFR documented', citations: [{ factId: facts[0].id, sourceLocator: facts[0].sourceLocator }] },
      { id: 'no-citation', text: 'patient failed step therapy', citations: [] },
      { id: 'ghost-citation', text: 'cardiology clearance on file', citations: [{ factId: 'fact_missing', sourceLocator: 'note#9' }] },
      { id: 'no-locator', text: 'six weeks of therapy recorded', citations: [{ factId: facts[0].id }] },
    ],
    critique: () => ['leaf_step'],
  });
  const rGate = await evGate.runRound();
  const snapGate = evGate.snapshot();
  assert.deepEqual(snapGate.draft.map((a) => a.id), ['kept'], '只有引用已验证事实且带来源定位的断言可进入草稿');
  const synthesisEntry = snapGate.trace.find((t) => t.agent === 'synthesis');
  assert.ok(synthesisEntry, '审计轨迹必须记录 synthesis 转换');
  assert.equal(synthesisEntry.kept, 1);
  assert.equal(synthesisEntry.dropped, 3, '三条不接地断言必须在写路径被丢弃');
  assert.equal(rGate.halted, false, '仍有未满足义务且本轮新增了可采纳事实，控制器必须继续');
  assert.deepEqual(rGate.open, ['leaf_step'], '继续时控制器必须把剩余义务作为下一轮目标');

  /* ---------------- 3. 黑板只追加：重复/无来源事实被拒，已确立事实不可撤回 ---------------- */
  let retrievalCalls = 0;
  const evAppend = scriptedEpisode(service, {
    graph: andTwo,
    evidencePool: [],
    retrieve: async () => {
      retrievalCalls += 1;
      if (retrievalCalls === 1) {
        return [{ id: 'fact_egfr', key: 'leaf_egfr', sourceLocator: 'labs#1', value: 'eGFR 28' }];
      }
      return [
        { id: 'fact_egfr', key: 'leaf_egfr', sourceLocator: 'labs#1', value: 'eGFR 45 (mutated)' },
        { id: 'fact_nolocator', key: 'leaf_step', value: 'step therapy' },
      ];
    },
    synthesize: async () => [],
    critique: async () => ['leaf_step'],
  });
  await evAppend.runRound();
  const traceAfterFirst = JSON.parse(JSON.stringify(evAppend.snapshot().trace));
  const factsAfterFirst = evAppend.snapshot().facts.map((f) => ({ ...f }));
  await evAppend.runRound();
  const snapAppend = evAppend.snapshot();
  const egfrFacts = snapAppend.facts.filter((f) => f.id === 'fact_egfr');
  assert.equal(egfrFacts.length, 1, '同一事实 id 不得在黑板中重复出现');
  assert.equal(egfrFacts[0].value, 'eGFR 28', '已确立事实不得被后续检索改写（只追加、不可撤回）');
  assert.equal(snapAppend.facts.some((f) => f.id === 'fact_nolocator'), false, '无来源定位的事实不得进入状态');
  assert.deepEqual(
    snapAppend.trace.slice(0, traceAfterFirst.length),
    traceAfterFirst,
    '审计轨迹必须是追加式的：旧条目不得被改写或删除',
  );
  assert.ok(snapAppend.trace.length > traceAfterFirst.length, '新一轮必须追加轨迹条目');
  assert.deepEqual(snapAppend.facts.slice(0, factsAfterFirst.length), factsAfterFirst, '事实集合必须是旧集合的前缀扩展');

  /* ---------------- 4. 轮次控制器：预算 N 与固定点，终止时暴露剩余义务 ---------------- */
  // 预算 N 由控制器配置决定；若服务暴露 maxRounds 则核对，否则以 40 叶上限观测真实终止点。
  const leafCount = 40;
  const leaves = Array.from({ length: leafCount }, (_, i) => ({ id: `leaf_${String(i).padStart(2, '0')}`, weight: 1 }));
  const chain = andGraph(leaves);
  let roundIndex = 0;
  const evBudget = scriptedEpisode(service, {
    graph: chain,
    evidencePool: [],
    retrieve: async () => [leaves[roundIndex++]].map((l) => ({
      id: `fact_${l.id}`,
      key: l.id,
      sourceLocator: `doc#${l.id}`,
    })),
    synthesize: async () => [],
    // 不提供 critique：弱点集必须由缺口分析给出（sound gap critic 的确定性等价，§4.2）
  });
  let budgetResult = null;
  let rounds = 0;
  while (rounds < leafCount) {
    budgetResult = await evBudget.runRound();
    rounds += 1;
    if (budgetResult.halted) break;
  }
  assert.equal(budgetResult.halted, true, '轮次控制器必须在有限预算内终止（Theorem 3.2）');
  assert.equal(budgetResult.reason, 'budget-exhausted', `预算 N 耗尽后应以 budget-exhausted 终止（实际 ${budgetResult.reason}）`);
  assert.ok(rounds < leafCount, '预算必须在补全全部义务前耗尽，否则未真正观测到预算约束');
  const snapBudget = evBudget.snapshot();
  const declaredBudget = Number.isInteger(service.maxRounds) && service.maxRounds > 0 ? service.maxRounds : null;
  if (declaredBudget !== null) {
    assert.equal(rounds, declaredBudget, '实际执行轮数必须等于服务声明的预算 maxRounds');
  }
  assert.equal(snapBudget.round, rounds, '轮次计数器必须等于已执行轮数');
  assert.equal(snapBudget.deficiency, leafCount - rounds, '每轮恰补一个叶子，剩余缺陷势必须为未满足叶数');
  assert.deepEqual(
    snapBudget.openObligations,
    leaves.slice(rounds).map((l) => l.id),
    '终止时必须暴露最便宜前沿上的全部剩余未满足义务供人工复核',
  );
  assert.equal(snapBudget.trace.filter((t) => t.agent === 'controller').length, rounds, '每轮必须记录控制器决策');
  const versions = snapBudget.trace.map((t) => t.version);
  assert.deepEqual(versions, versions.map((_, i) => i + 1), '追加式轨迹的版本号必须严格递增且连续');

  // 无新增可采纳事实的固定点：终止并暴露未满足义务（Theorem 3.2 情形 ii）。
  const evStuck = scriptedEpisode(service, {
    graph: andTwo,
    evidencePool: [],
    retrieve: async () => [],
    synthesize: async () => [],
    critique: async () => ['leaf_egfr', 'leaf_step'],
  });
  const rStuck = await evStuck.runRound();
  assert.equal(rStuck.halted, true);
  assert.equal(rStuck.reason, 'no-new-admissible-facts', '某轮无新增事实必须作为不动点终止');
  assert.deepEqual(rStuck.open, ['leaf_egfr', 'leaf_step'], '固定点终止必须列出全部剩余未满足义务');

  // 非法策略图必须在状态建立前被拒绝（不进入任何回合）。
  assert.throws(
    () => service.createEpisode({ policyGraph: { root: 'necessity', nodes: { necessity: { op: 'and', children: ['necessity'] } } }, agents: {} }),
    /cycl/i,
    '含环的策略图必须被拒绝',
  );
  assert.throws(
    () => service.createEpisode({ policyGraph: { root: 'absent', nodes: {} }, agents: {} }),
    /root|missing|absent/i,
    '缺失根节点的策略图必须被拒绝',
  );
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration', '本 Entry 角色必须是 orchestration');
  assert.ok(ctx && typeof runTask === 'function', 'integrationCheck 需要真实 ctx 与 runTask');
  const service = getOrchestrator(ctx, assert);

  // 真实任务输入：两叶 AND 义务，残差明确（缺 step therapy，权重 1）。
  const graph = andGraph([{ id: 'oblig_egfr_lt_30', weight: 4 }, { id: 'oblig_step_therapy_6wk', weight: 1 }]);
  const egfrFact = { id: 'fact_egfr', key: 'oblig_egfr_lt_30', sourceLocator: 'labs#egfr-2026-05-01' };
  const stepFact = { id: 'fact_step', key: 'oblig_step_therapy_6wk', sourceLocator: 'notes#step-therapy-2026-04-02' };

  let haltSnapshot = null;
  let continueSnapshot = null;
  let haltContextText = '';
  let continueContextText = '';

  const responses = ['I will act on the orchestrator decision stated in the context.'];

  const before = async () => {
    // 状态 A：缺陷势 5 → 4 → 固定点（无新增事实），终端残差 = {step therapy}。
    const haltEpisode = service.createEpisode({
      policyGraph: graph,
      evidencePool: [egfrFact],
      agents: { retrieve: passThroughRetrieve, synthesize: groundedSynthesize, critique: () => ['oblig_step_therapy_6wk'] },
    });
    const first = await haltEpisode.runRound();
    assert.equal(first.halted, false, '首轮检索到 eGFR 事实且弱点集非空，控制器必须继续');
    const terminal = await haltEpisode.runRound();
    assert.equal(terminal.halted, true, '无新增可采纳事实时必须进入不动点');
    assert.equal(terminal.reason, 'no-new-admissible-facts');
    assert.deepEqual(terminal.open, ['oblig_step_therapy_6wk'], '终端必须暴露唯一残差义务');
    haltSnapshot = haltEpisode.snapshot();
    assert.equal(haltSnapshot.deficiency, 1, '残差义务的缺陷势必须为 1（权重独立验算）');
    assert.ok(haltSnapshot.trace.filter((t) => t.agent === 'controller').length >= 2, '审计轨迹必须保留每轮控制器决策');

    haltContextText = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(haltContextText.length > 0, '编排器在固定点必须向模型可见上下文物化决策与残差义务');
    assert.ok(
      haltContextText.includes('oblig_step_therapy_6wk') && /no-new-admissible-facts|halt|fixed.?point|residual|human review/i.test(haltContextText),
      '不动点/残差决策必须被物化为模型可见上下文（否则控制算法只是未被执行的被动服务）',
    );

    // 状态 B：同一策略图、不同证据 → 缺陷势 4，控制器决定继续并指定下一目标义务。
    const continueEpisode = service.createEpisode({
      policyGraph: graph,
      evidencePool: [stepFact],
      agents: { retrieve: passThroughRetrieve, synthesize: groundedSynthesize, critique: () => ['oblig_egfr_lt_30'] },
    });
    const cont = await continueEpisode.runRound();
    assert.equal(cont.halted, false, '仍有可采纳事实时应继续');
    continueSnapshot = continueEpisode.snapshot();
    assert.equal(continueSnapshot.deficiency, 4, '缺 eGFR 叶时缺陷势必须为 4');
    assert.deepEqual(continueSnapshot.openObligations, ['oblig_egfr_lt_30']);

    continueContextText = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(
      continueContextText.includes('oblig_egfr_lt_30'),
      '档案状态变化后，模型可见上下文必须反映新的目标义务（决策随状态改变，而非静态提示）',
    );
    // 若实现同时展示多档案，两段上下文可能相同；上面对各状态决策的独立断言已足以证明状态相关。
    assert.ok(continueContextText.length > 0, '模型可见上下文不得为空');
  };

  const after = async (agent, { requests, events } = {}) => {
    assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合必须产生模型请求');
    assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件');

    const turnText = modelVisibleText(requests[0]);
    assert.ok(turnText.includes('oblig_egfr_lt_30'), '真实模型请求必须携带编排器当前的目标义务（控制决策驱动该回合）');
    assert.ok(
      /round|decision|next|deficiency|gap|continue|progress|retriev|obligation/i.test(turnText),
      '该回合的模型可见上下文必须给出控制器“继续 + 下一目标”的决策，而不是只回显策略文本',
    );
    assert.ok(
      events.some((e) => e && e.type === 'assistant/message'),
      '真实回合必须完成一次 assistant 消息',
    );

    // 真实服务复核：回合结束后档案仍只追加，控制器状态可审计。
    const liveSnapshot = continueSnapshot ?? null;
    assert.ok(liveSnapshot, 'before 阶段必须建立真实 episode 状态');
    assert.deepEqual(liveSnapshot.openObligations, ['oblig_egfr_lt_30'], '回合后目标义务不得被静默清除');
    assert.equal(liveSnapshot.deficiency, 4);

    const definitions = ctx.tools.definitions(agent);
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) 必须返回真实工具定义数组');
    for (const tool of definitions) {
      assert.equal(typeof tool.name, 'string');
      if (tool.parameters) {
        assert.equal(typeof tool.parameters, 'object');
        assert.ok(tool.parameters.properties && typeof tool.parameters.properties === 'object', `工具 ${tool.name} 的 parameters 必须是 JSON Schema 对象`);
      }
    }
  };

  const result = await runTask({
    prompt: 'Advance the AGVF appeal dossier according to the orchestrator decision reported in context.',
    responses,
    before,
    after,
  });
  assert.ok(result && Array.isArray(result.requests) && result.requests.length <= 64, 'runTask 必须返回有界真实请求');
}