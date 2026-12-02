// LOCKED: false
/**
 * 独立验收：LARC 风格 judge-in-the-loop 搜索编排扩展（orchestration）。
 *
 * 论文依据：LARC Algorithm 1（评估规划一次 P → MCTS 产出至多 K 条候选 → 候选中未评估反应打分，
 * |S| < Neval 时调用 E VALUATOR-evaluate，否则用乐观默认分 Sdef → 约束感知 A* 选出单条路线 →
 * EXPAND 并检测完整路线 → nexp 达到 Nexp 终止）；Algorithm 2/3 与 Eq.1：
 * V'(m,R) = V(m,R) + λ Σ_{r∈R} S(r)，S(r) 归一化到 [0,1]。
 *
 * 只读取当前 ctx 中已安装的真实服务（ctx.reflect.get），不导入旧源码纯函数、不复制自测、不构造假 ctx。
 * 集成检查在真实 Agent 回合内驱动该编排服务的决策（evaluator 反馈 → MCTS/A* 选择 → 真实 bash 执行），
 * 并把决策作为 runtime-context 反馈进模型上下文，断言真实 requests/events 反映该作用。
 */

const SERVICE_NAMES = [
  'larcJudgeLoopOrchestrator',
  'larcJudgeLoop',
  'larcJudgeOrchestrator',
  'larcOrchestrator',
  'larcJudgeLoopService',
];

const PAPER_CFG = {
  lambda: 2,
  k: 5,
  maxExpansions: 500,
  maxEvaluations: 300,
  defaultScore: 5,
  scoreMin: 1,
  scoreMax: 5,
};

function resolveService(ctx, assert) {
  const hits = [];
  for (const name of SERVICE_NAMES) {
    let value;
    try {
      value = ctx.reflect.get(name);
    } catch {
      value = undefined;
    }
    if (value && typeof value === 'object') hits.push({ name, value });
  }
  assert.ok(hits.length > 0, '当前 Profile 未注册 LARC 编排扩展服务（期望 ' + SERVICE_NAMES.join(' / ') + ' 之一，真实宿主服务缺失）');
  const { name, value } = hits[0];
  const method = (...candidates) => {
    for (const candidate of candidates) {
      if (typeof value[candidate] === 'function') return value[candidate].bind(value);
    }
    return undefined;
  };
  const service = {
    name,
    raw: value,
    loop: method('runJudgeLoop', 'run', 'execute', 'plan', 'runLoop'),
    value: method('constrainedValue', 'value', 'constrainedScore'),
    mcts: method('mctsCandidates', 'mcts', 'simulate'),
    astar: method('selectByAStar', 'select', 'aStarSelect', 'selectCandidate'),
    cache: method('createEvaluationCache', 'evaluationCache', 'createCache'),
  };
  assert.equal(typeof service.loop, 'function', name + ' 必须暴露受约束搜索主循环（runJudgeLoop 等真实可调用方法）');
  assert.equal(typeof service.value, 'function', name + ' 必须暴露约束价值函数 V\'=V+λΣS(r)');
  assert.equal(typeof service.mcts, 'function', name + ' 必须暴露 MCTS 候选生成');
  assert.equal(typeof service.astar, 'function', name + ' 必须暴露约束感知 A* 单路线选择');
  return service;
}

function effectiveConfig(service, assert) {
  const raw = service.raw && typeof service.raw.config === 'object' && service.raw.config ? service.raw.config : {};
  const cfg = { ...PAPER_CFG, ...raw };
  // 论文 Appendix C 固定超参数；Entry 声明了评估上限与乐观默认分，故按论文默认值核对。
  assert.equal(cfg.lambda, 2, 'λ 应为论文取值 2（Eq.1 约束权重）');
  assert.equal(cfg.k, 5, 'K 应为论文取值 5（每轮 MCTS 候选上限）');
  assert.equal(cfg.maxExpansions, 500, '扩展上限 Nexp 应为论文取值 500');
  assert.equal(cfg.maxEvaluations, 300, '评估上限 Neval 应为论文取值 300');
  assert.equal(cfg.defaultScore, 5, '超限后乐观默认分 Sdef 应为 5');
  assert.equal(cfg.scoreMin, 1, '评估分下界应为 1');
  assert.equal(cfg.scoreMax, 5, '评估分上界应为 5');
  return cfg;
}

function messageText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

function pickShellTool(definitions, assert) {
  const list = Array.isArray(definitions) ? definitions : [];
  assert.ok(list.length > 0, '真实 Profile 必须暴露原生工具定义');
  const nameOf = (definition) => String(definition?.name ?? definition?.function?.name ?? '');
  const score = (definition) => {
    const name = nameOf(definition);
    if (name === 'bash') return 3;
    if (/bash/i.test(name)) return 2;
    if (/(shell|terminal|exec)/i.test(name)) return 1;
    return 0;
  };
  const ranked = list.filter((definition) => score(definition) > 0).sort((a, b) => score(b) - score(a));
  assert.ok(ranked.length > 0, '真实 Profile 未暴露可用于扩展执行的 shell 工具：' + list.map(nameOf).join(','));
  const tool = ranked[0];
  const parameters = tool.parameters ?? tool.function?.parameters ?? tool.inputSchema ?? tool.schema ?? {};
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  assert.ok(required.includes('command'), nameOf(tool) + ' 工具必须要求 command 参数（真实原生 bash 契约）');
  return nameOf(tool);
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', 'orchestration 角色的编排扩展');
  const service = resolveService(ctx, assert);
  const cfg = effectiveConfig(service, assert);

  // 1) Eq.1 约束价值：S(r) 按 [1,5]→[0,1] 归一化后乘 λ 求和；未评估反应使用乐观默认分。
  const base = 0.5;
  assert.equal(service.value(base, ['r_clean'], new Map([['r_clean', 5]])), base + cfg.lambda, '满分反应应贡献 λ');
  assert.equal(service.value(base, ['r_clean', 'r_dirty'], new Map([['r_clean', 5], ['r_dirty', 1]])), base + cfg.lambda, '1 分反应归一化后贡献 0');
  assert.equal(service.value(base, ['mid'], new Map([['mid', 3]])), base + cfg.lambda * 0.5, '3 分反应归一化后贡献 λ/2');
  assert.equal(service.value(base, ['unknown'], new Map()), base + cfg.lambda, '未评估反应应使用乐观默认分（归一化 1）');
  assert.equal(
    service.value(0, ['p'], new Map([['p', 4]])) - service.value(0, ['p'], new Map([['p', 3]])),
    cfg.lambda / (cfg.scoreMax - cfg.scoreMin),
    'λ 与 1-5 归一化应共同决定每档分值差',
  );

  // 2) Algorithm 2：MCTS 候选生成受 K 限制；evaluator 反馈改变被选中的反应。
  const branchTree = {
    root: 'P',
    producers: { P: [{ reaction: 'r_clean', precursor: 'C' }, { reaction: 'r_dirty', precursor: 'D' }] },
    baseValues: { r_clean: 0.1, r_dirty: 0.1 },
    visits: { P: 1, r_clean: 1, r_dirty: 1 },
  };
  const cleanFirst = service.mcts(branchTree, new Map([['r_clean', 5], ['r_dirty', 1]]));
  assert.equal(cleanFirst.length, cfg.k, '每轮 MCTS 应产出至多 K 条候选（k=' + cfg.k + '）');
  assert.deepEqual(cleanFirst[0].route, ['r_clean'], '高约束分反应应被 MCTS 优先选择');
  assert.equal(cleanFirst[0].molecule, 'C', '候选应携带该路线末端中间体');
  const dirtyFirst = service.mcts(branchTree, new Map([['r_clean', 1], ['r_dirty', 5]]));
  assert.deepEqual(dirtyFirst[0].route, ['r_dirty'], 'evaluator 反馈翻转后 MCTS 必须改选另一反应（判定确实依赖评估）');
  assert.deepEqual(
    service.mcts(branchTree, new Map([['r_clean', 5], ['r_dirty', 1]])).map((c) => c.route.join('>')),
    cleanFirst.map((c) => c.route.join('>')),
    '相同树与评估下 MCTS 必须确定性复现',
  );

  // 3) Algorithm 3：约束感知 A* 从候选中选出唯一路线，且考虑整条路线的评估累计。
  const cands = [
    { molecule: 'C', route: ['r_clean'], baseValue: 0.2 },
    { molecule: 'D', route: ['r_dirty'], baseValue: 0.2 },
  ];
  const bestA = service.astar(cands, new Map([['r_clean', 5], ['r_dirty', 1]]));
  assert.equal(bestA.molecule, 'C', 'A* 应选出约束价值最高的候选');
  const bestB = service.astar(cands, new Map([['r_clean', 1], ['r_dirty', 5]]));
  assert.equal(bestB.molecule, 'D', '评估翻转后 A* 必须选出另一条候选');
  const longer = service.astar(
    [
      { molecule: 'E', route: ['a', 'b'], baseValue: 0.2 },
      { molecule: 'F', route: ['c'], baseValue: 0.2 },
    ],
    new Map([['a', 5], ['b', 5], ['c', 5]]),
  );
  assert.equal(longer.molecule, 'E', 'A* 的 V\' 必须累计路线内全部反应分数（Σ_{r∈R} S(r)）');

  // 4) Neval 上限：超过上限后不再调用 evaluator，直接降级为乐观默认分。
  if (service.cache) {
    const cache = service.cache();
    assert.equal(typeof cache.evaluate, 'function', '评估缓存必须提供 evaluate');
    let evaluated = 0;
    const evaluator = async () => {
      evaluated += 1;
      return 1;
    };
    for (let index = 0; index < cfg.maxEvaluations; index += 1) {
      assert.equal(await cache.evaluate('rx_' + index, evaluator), 1, '未达上限时使用 evaluator 实际分数');
    }
    assert.equal(evaluated, cfg.maxEvaluations, 'evaluator 实际调用次数必须等于评估上限');
    const overflow = await cache.evaluate('rx_overflow', evaluator);
    assert.equal(overflow, cfg.defaultScore, '超过评估上限的反应必须降级为乐观默认分 5');
    assert.equal(evaluated, cfg.maxEvaluations, '超过评估上限后不得再调用 evaluator');
    assert.equal(await cache.evaluate('rx_0', evaluator), 1, '已评估反应必须命中缓存');
    assert.equal(evaluated, cfg.maxEvaluations, '缓存命中不得重复调用 evaluator');
  }

  // 5) Algorithm 1 主循环：评估规划只做一次；扩展上限终止；完整解提前终止；决策依赖 evaluator 反馈。
  const planCalls = [];
  const evalCalls = [];
  let expansionsSeen = 0;
  const limited = await service.loop({
    target: 'P',
    constraint: 'avoid hazard',
    planEvaluator: async (constraint) => {
      planCalls.push(constraint);
      return 'EVALUATION-PLAN:' + constraint;
    },
    evaluator: async (reaction, plan) => {
      evalCalls.push([reaction, plan]);
      return 1;
    },
    expand: async () => {
      expansionsSeen += 1;
      return { reactions: [{ reaction: 'r_new_' + expansionsSeen, precursor: 'M' + expansionsSeen }], complete: false };
    },
    isComplete: () => false,
  });
  assert.equal(planCalls.length, 1, '评估规划 Evaluation Planning 在整个规划中只执行一次');
  assert.equal(limited.expansions, cfg.maxExpansions, '未找到完整解时应在 Nexp 处终止');
  assert.equal(limited.solution, null, '达到扩展上限且无完整解时不得返回解');
  assert.ok(limited.evaluations <= cfg.maxEvaluations, '评估次数不得超过 Neval');
  assert.equal(evalCalls.length, limited.evaluations, '报告的评估次数必须等于真实 evaluator 调用次数');
  assert.ok(limited.evaluations < limited.expansions, '达到 Neval 后必须降级而非继续评估（' + limited.evaluations + ' < ' + limited.expansions + '）');

  const early = await service.loop({
    target: 'P',
    constraint: 'avoid hazard',
    planEvaluator: async () => 'PLAN',
    evaluator: async () => 5,
    expand: async () => ({ reactions: [{ reaction: 'r_done', precursor: 'M' }], complete: true }),
    isComplete: () => false,
  });
  assert.equal(early.expansions, 1, '形成完整解后必须立即终止（Algorithm 1 第 23-25 行）');
  assert.ok(early.solution && early.solution.route.includes('r_done'), '完整解必须包含扩展出的反应');

  // 搜索由评估反馈驱动的反事实：r_clean 被打低分（1）后，主循环不得继续沿该分支扩展，
  // 而必须转向尚未评估（默认乐观分 5）的 r_dirty 分支，且低分路线不得进入最终解。
  const buildBranchLoop = async (scores, trace) => {
    const seen = [];
    const result = await service.loop({
      target: 'P',
      constraint: 'avoid hazard',
      planEvaluator: async () => 'PLAN',
      evaluator: async (reaction) => {
        seen.push(reaction);
        return reaction in scores ? scores[reaction] : cfg.defaultScore;
      },
      expand: async (molecule, route) => {
        trace.push(molecule);
        if (route.length === 0) {
          return { reactions: [{ reaction: 'r_clean', precursor: 'C1' }, { reaction: 'r_dirty', precursor: 'D1' }], complete: false };
        }
        if (molecule.startsWith('C')) {
          return { reactions: [{ reaction: 'r_finish_C1', precursor: 'T' }], complete: false };
        }
        return { reactions: [{ reaction: 'r_finish_' + molecule, precursor: 'T' }], complete: true };
      },
      isComplete: () => false,
    });
    return { result, evalCalls: seen };
  };

  const lowTrace = [];
  const low = await buildBranchLoop({ r_clean: 1, r_dirty: 5 }, lowTrace);
  assert.equal(lowTrace[0], 'P', '首次扩展必须从目标分子起始（Algorithm 1 第 5-9 行）');
  assert.ok(low.evalCalls.includes('r_clean'), '已扩展路线上的反应必须交给 evaluator 打分（评估环节真实执行）');
  assert.ok(
    lowTrace.includes('D1'),
    'r_clean 被评估为低约束分后必须放弃该分支并转向 r_dirty 分支（搜索确实由 evaluator 反馈驱动）：' + lowTrace.join('>'),
  );
  assert.ok(
    low.result.solution && !low.result.solution.route.includes('r_clean'),
    '低分分支不得出现在最终完整解中：' + JSON.stringify(low.result.solution),
  );
  assert.ok(lowTrace.length <= cfg.maxExpansions, '扩展次数不得超过 Nexp');

  const repeat = await buildBranchLoop({ r_clean: 1, r_dirty: 5 }, []);
  assert.ok(repeat.result.solution, '相同评估反馈下必须同样形成完整解');
  assert.equal(
    repeat.result.solution.route.join('>'),
    low.result.solution.route.join('>'),
    '相同评估反馈下主循环必须给出相同完整解（确定性，不得随机化编排决策）',
  );
  assert.equal(repeat.result.expansions, low.result.expansions, '相同评估反馈下扩展次数必须一致');

  const highTrace = [];
  const high = await buildBranchLoop({ r_clean: 5, r_dirty: 5 }, highTrace);
  assert.ok(high.result.solution, '高分反馈下主循环同样必须形成完整解');
  assert.ok(high.result.expansions >= 2 && high.result.evaluations >= 1, '高分反馈下同样必须发生真实扩展与评估');

  // 6) 反例：缺少评估规划/评估/扩展/终止回调必须被拒绝，不得静默降级为无效规划。
  await assert.rejects(() => service.loop({ target: 'P', constraint: 'avoid hazard' }), '缺少编排回调时必须抛出错误');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration', 'orchestration 角色的编排扩展');
  const service = resolveService(ctx, assert);
  const cfg = effectiveConfig(service, assert);
  const marker = 'LARC-EXPAND';
  const decisionMarker = 'LARC-DECISION';
  const prompt = '继续推进受约束合成规划，并说明采用哪条已选路线。';
  const assistantText = '已按编排决策继续执行所选路线。';
  const state = {
    executed: [],
    toolName: null,
    decision: null,
    solutions: [],
    branchMolecules: [],
    planCalls: 0,
    expectedExecutions: 0,
    decisionExpansions: 0,
  };

  const result = await runTask({
    prompt,
    responses: [assistantText, assistantText],
    async before(agent) {
      for (const method of ['cancel', 'whenIdle', 'send', 'followup', 'steer', 'inject']) {
        assert.equal(typeof agent?.[method], 'function', '必须保留原生 Agent 句柄接口：' + method);
      }
      assert.ok(typeof agent?.session?.header?.cwd === 'string' && agent.session.header.cwd.length > 0, 'Agent 必须持有真实会话与工作目录');

      // 真实工具契约：原生 bash 需要 description 与 command。
      state.toolName = pickShellTool(await ctx.tools.definitions(agent), assert);

      const driveExpand = async (molecule, route) => {
        const command = "printf '" + marker + " molecule=%s route=%s\\n' '" + molecule + "' '" + route.join('>') + "'";
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: globalThis.crypto.randomUUID(), name: state.toolName, arguments: JSON.stringify({ description: 'LARC expansion probe', command }) }],
          signal: new AbortController().signal,
        });
        const rendered = JSON.stringify(batch ?? {});
        assert.ok(
          rendered.includes(marker + ' molecule=' + molecule),
          '编排选择的扩展必须在真实 DSH 工具执行中落地（预期 ' + marker + ' molecule=' + molecule + '）：' + rendered.slice(0, 400),
        );
        assert.ok(!/isError":true/.test(rendered), '真实工具执行不得报错：' + rendered.slice(0, 400));
        state.executed.push({ molecule, route: route.join('>'), command, rendered });
        return rendered;
      };

      const runLoop = async (label, scores) => {
        const trace = [];
        const outcome = await service.loop({
          target: 'P',
          constraint: 'avoid hazard (' + label + ')',
          planEvaluator: async (constraint) => {
            state.planCalls += 1;
            return 'EVALUATION-PLAN:' + constraint;
          },
          evaluator: async (reaction) => (reaction in scores ? scores[reaction] : cfg.defaultScore),
          expand: async (molecule, route) => {
            trace.push(molecule);
            await driveExpand(molecule, route);
            if (route.length === 0) {
              return { reactions: [{ reaction: 'r_clean', precursor: 'C1' }, { reaction: 'r_dirty', precursor: 'D1' }], complete: false };
            }
            if (molecule.startsWith('C')) {
              return { reactions: [{ reaction: 'r_finish_C1', precursor: 'T' }], complete: false };
            }
            return { reactions: [{ reaction: 'r_finish_' + molecule, precursor: 'T' }], complete: true };
          },
          isComplete: () => false,
        });
        return { trace, outcome };
      };

      const lowRun = await runLoop('low-score', { r_clean: 1, r_dirty: 5 });
      const highRun = await runLoop('high-score', { r_clean: 5, r_dirty: 5 });

      assert.equal(state.planCalls, 2, '两次真实驱动各应只做一次评估规划（Evaluation Planning 不重复）');
      assert.equal(
        state.executed.length,
        lowRun.trace.length + highRun.trace.length,
        '每一次扩展决策都必须产生一次真实 DSH 工具执行（无未执行的服务调用）',
      );
      assert.ok(
        lowRun.trace.includes('D1'),
        '真实执行必须落地由评估反馈转向的 D1 分支（r_clean 被评估为低分）：' + lowRun.trace.join('>'),
      );
      assert.ok(
        lowRun.outcome.solution && !lowRun.outcome.solution.route.includes('r_clean'),
        '真实驱动得到的完整解不得包含低分分支：' + JSON.stringify(lowRun.outcome.solution),
      );
      const dirtyCall = state.executed.find((entry) => entry.molecule === 'D1');
      assert.ok(
        dirtyCall && dirtyCall.route.includes('r_dirty'),
        'A* 决策选出的 D1 路线必须携带真实路线前缀执行：' + JSON.stringify(dirtyCall),
      );
      assert.ok(
        dirtyCall.rendered.includes(marker + ' molecule=D1 route=r_dirty'),
        '转向执行的命令必须携带被放弃分支的评分所决定的分子与路线（真实输出）：' + dirtyCall.rendered.slice(0, 300),
      );
      assert.ok(
        dirtyCall.command.includes("'D1'") && dirtyCall.command.includes("'r_dirty'"),
        '转向执行的工具参数必须真实传入 D1 与 r_dirty，而不是静态模板：' + dirtyCall.command,
      );
      assert.ok(highRun.outcome.solution, '高分反馈的真实驱动同样必须形成完整解并执行到底');

      state.expectedExecutions = lowRun.trace.length + highRun.trace.length;
      state.decisionExpansions = lowRun.outcome.expansions;
      state.solutions = [lowRun.outcome, highRun.outcome];
      state.branchMolecules = lowRun.trace;

      // 宿主把机制返回的决策回灌给同一真实 Agent（DSH 的 runtime-context 快照由宿主循环独占，
      // 外部注入会被吞掉，因此宿主以真实 user 消息转述机制决策），下一步模型请求必须读到它。
      state.decision = [
        decisionMarker,
        'selected=' + lowRun.outcome.solution.route.join('>'),
        'expansions=' + lowRun.outcome.expansions,
      ].join(' ');
      agent.inject({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: state.decision }],
        source: { kind: 'user' },
      });
    },
    async after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实 Agent 回合必须产生模型请求');
      const texts = requests.map((request) => messageText(request));
      assert.ok(texts.some((text) => text.includes(prompt)), '真实用户输入必须进入模型请求');

      const carrying = texts.filter((text) => text.includes(decisionMarker));
      assert.ok(carrying.length > 0, '编排决策（' + decisionMarker + '）必须作为反馈进入模型可见上下文');
      for (const text of carrying) {
        assert.equal(countOccurrences(text, decisionMarker), 1, '同一请求正文中编排反馈只能出现一次（不得重复注入）');
      }
      assert.ok(
        carrying[0].includes('expansions=' + state.decisionExpansions),
        '模型上下文必须携带真实扩展计数，而不是静态文案：' + carrying[0].slice(0, 400),
      );

      const toolNames = (requests[0].tools ?? []).map((tool) => tool?.function?.name ?? tool?.name);
      assert.ok(toolNames.includes(state.toolName), '模型请求必须暴露被真实执行的原生工具：' + state.toolName);

      const userEvents = events.filter((event) => event.type === 'user/message');
      assert.ok(
        userEvents.some((event) => JSON.stringify(event.data?.content ?? '').includes(prompt)),
        '真实用户消息必须以 user/message 事件落盘',
      );
      assert.ok(
        userEvents.some((event) => JSON.stringify(event.data?.content ?? '').includes(decisionMarker)),
        '机制决策必须以真实宿主输入消息落盘（不是仅存在于检查进程内）',
      );
      const assistantEvents = events.filter((event) => event.type === 'assistant/message');
      assert.ok(
        assistantEvents.some((event) => JSON.stringify(event.data?.message?.content ?? '').includes(assistantText)),
        '模型回复必须以 assistant/message 事件落盘',
      );
      assert.ok(events.some((event) => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'), '真实回合必须正常完成');

      assert.equal(state.executed.length, state.expectedExecutions, '集成回合内每一次扩展决策都必须真实执行');
      assert.ok(state.branchMolecules.includes('D1'), '真实执行轨迹必须包含由评估反馈转向的分支');
      for (const solution of state.solutions) {
        assert.ok(solution.solution !== null, '真实驱动下必须形成完整解');
        assert.ok(solution.evaluations <= cfg.maxEvaluations, '真实驱动下评估次数不得超过 Neval');
        assert.ok(solution.evaluations > 0, '真实驱动下必须发生真实 evaluator 调用');
      }
      assert.equal(typeof agent?.cancel, 'function', '编排扩展不得替换原生 AgentFactory');
      assert.ok(typeof agent?.session?.header?.cwd === 'string' && agent.session.header.cwd.length > 0, '真实会话必须保持原生 header');
    },
  });

  assert.ok(Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 必须返回真实 requests/events');
  assert.ok(state.decision && state.decision.includes(decisionMarker), '集成回合必须由真实编排决策驱动');
}