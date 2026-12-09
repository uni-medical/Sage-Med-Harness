// LOCKED: false
/**
 * 独立验收：PathWISE 固定阶段有向流水线编排（orchestration）。
 *
 * 机制边界（依据论文 Methods 3.1-3.5 与 Entry 能力声明）：
 *  Phase 1 视觉解析 -> 严格模式校验（失败抛 ValidationError 终止）；
 *  Phase 2 确定性 DFS 图审计 与 Phase 3 节点可计算性审计在 Phase 1 成功后启动且互不消费对方输出；
 *  Phase 4a 定义库（消费图 + Phase 3 审计，确定性 verifier 失败按 maxRepairIterations 有限修复，超限失败）；
 *  Phase 4b 路由库（消费 Phase 4a 的符号绑定，逐旅程生成谓词）；
 *  全部阶段 temperature 0.0；非确定性产物只在中间阶段，终产物须过 verifier；
 *  服务以插件前缀 pathwisePipeline 暴露，prompt 上下文反映真实运行状态；不替换 AgentFactory。
 *
 * 本文件只使用当前 Profile 中已安装插件的真实 ctx 服务、systemPrompt 与真实 Agent 回合，
 * 不导入插件源码/自测，不自建 ctx，不发起外部模型请求。
 */

const SERVICE_NAME = 'pathwisePipelineOrchestrator';
const CONTEXT_PREFIX = 'pathwisePipeline';
const PHASE_ORDER = [
  'phase1_visual_parse',
  'phase2_graph_audit',
  'phase3_cql_audit',
  'phase4a_definitions',
  'phase4b_routing',
];

// ---------------------------------------------------------------------------
// 固定测试图（期望值手算，不由插件函数生成）
// ---------------------------------------------------------------------------

function makeNode(id, type, text = '', bbox = { x: 0.5, y: 0.5, w: 0.25, h: 0.25 }) {
  return { id, type, text, bbox };
}

// 线性图：s -> c -> e；bbox 落在 [0,1] 闭区间边界（0 与 1）应通过校验。
function linearGraph() {
  return {
    nodes: [
      makeNode('s', 'start_block', 'start', { x: 0, y: 0, w: 0, h: 0 }),
      makeNode('c', 'criteria_block', 'refer if FIT positive'),
      makeNode('e', 'end_block', 'end', { x: 1, y: 1, w: 1, h: 1 }),
    ],
    edges: [
      { source: 's', target: 'c' },
      { source: 'c', target: 'e' },
    ],
  };
}

// 分支图：s -> a；a -> b | e1；b -> e2。手算旅程 2 条，平均步数 (4+3)/2 = 3.5。
function branchingGraph() {
  return {
    nodes: [
      makeNode('s', 'start_block', 'start'),
      makeNode('a', 'decision_diamond', 'high risk?'),
      makeNode('b', 'criteria_block', 'urgent referral'),
      makeNode('e1', 'end_block', 'routine'),
      makeNode('e2', 'end_block', '2WW'),
    ],
    edges: [
      { source: 's', target: 'a' },
      { source: 'a', target: 'b' },
      { source: 'a', target: 'e1' },
      { source: 'b', target: 'e2' },
    ],
  };
}

// 环图：s -> a -> b；b -> a（回边，LOOP）；b -> e。
function cyclicGraph() {
  return {
    nodes: [
      makeNode('s', 'start_block', 'start'),
      makeNode('a', 'process_block', 'assess'),
      makeNode('b', 'process_block', 'review'),
      makeNode('e', 'end_block', 'end'),
    ],
    edges: [
      { source: 's', target: 'a' },
      { source: 'a', target: 'b' },
      { source: 'b', target: 'a' },
      { source: 'b', target: 'e' },
    ],
  };
}

const BRANCH_BINDINGS = {
  s: 'IsStart',
  a: 'IsDecision',
  b: 'IsCriterion',
};
const LINEAR_BINDINGS = { s: 'IsStart', c: 'IsCriterion' };

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function makeStages(impls = {}) {
  const calls = [];
  const seen = {};
  const base = {
    visualParse: async () => branchingGraph(),
    cqlAudit: async () => ({ nodes: [{ id: 'a', computable: true }] }),
    definitions: async () => ({
      symbolBindings: { ...BRANCH_BINDINGS },
      definitions: ['D_s', 'D_a', 'D_b'],
    }),
    routing: async () => ({ routing: ['R1'] }),
    ...impls,
  };
  const stages = {};
  for (const key of Object.keys(base)) {
    stages[key] = async (args) => {
      calls.push({
        stage: key,
        temperature: args ? args.temperature : undefined,
        repair: args && args.repair !== undefined ? args.repair : null,
      });
      seen[key] = args;
      return base[key](args);
    };
  }
  return { stages, calls, seen };
}

async function captureError(fn) {
  try {
    await fn();
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  return null;
}

function phaseNames(trace) {
  return Array.isArray(trace) ? trace.map((t) => t.phase) : [];
}

function contextEntry(assembled, prefix) {
  const contexts = assembled && Array.isArray(assembled.contexts) ? assembled.contexts : [];
  return contexts.find((c) => c && typeof c.name === 'string' && c.name.startsWith(prefix));
}

function contentTextBlocks(content) {
  if (typeof content === 'string') return [content];
  if (Array.isArray(content)) {
    const out = [];
    for (const part of content) {
      if (typeof part === 'string') out.push(part);
      else if (part && typeof part.text === 'string') out.push(part.text);
    }
    return out;
  }
  if (content && typeof content.text === 'string') return [content.text];
  return [];
}

function messageText(message) {
  return contentTextBlocks(message && message.content).join('\n');
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map(messageText).join('\n');
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

// ---------------------------------------------------------------------------
// runtimeCheck：真实插件服务 / 真实 prompt 注册表
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration', '本 Entry 的 harness 角色应为 orchestration');

  // 1) 带插件前缀的编排服务真实注册，且声明五阶段与封闭节点类型词表。
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `真实 ctx 中应注册服务 ${SERVICE_NAME}`);
  assert.equal(typeof service.run, 'function', '编排服务必须暴露 run(input, stages, options)');
  assert.equal(typeof service.status, 'function', '编排服务必须暴露 status() 运行状态');
  assert.deepEqual(
    Object.values(service.phases || {}).sort(),
    [...PHASE_ORDER].sort(),
    '服务声明阶段必须与论文五阶段一致',
  );
  assert.ok(
    Array.isArray(service.nodeTypes) && service.nodeTypes.includes('decision_diamond'),
    'Phase 1 必须声明封闭类型化节点词表',
  );

  // 2) prompt 上下文真实注册，且初始状态可观察（机制扩展 prompt，不替换 AgentFactory）。
  const initialAssembly = await ctx.systemPrompt.assemble({});
  const initialEntry = contextEntry(initialAssembly, CONTEXT_PREFIX);
  assert.ok(initialEntry, `systemPrompt 中应存在 ${CONTEXT_PREFIX}* 前缀的编排上下文`);
  assert.ok(
    initialEntry.text.includes('PathWISE-style fixed pipeline is active.'),
    'prompt 上下文应声明固定流水线机制',
  );
  assert.ok(initialEntry.text.includes('temperature 0.0'), 'prompt 上下文应声明 temperature 0.0 约束');
  assert.ok(
    initialEntry.text.includes('deterministic verifier') ||
      initialEntry.text.includes('deterministic'),
    'prompt 上下文应声明确定性验证约束',
  );
  assert.ok(initialEntry.text.includes('Last run: idle'), '初始运行状态应为 idle');

  // 3) Phase 1 硬门：模式校验失败抛 ValidationError，且 Phase 2/3/4 一律不启动。
  const invalidVariants = [
    {
      label: '未知节点类型',
      graph: {
        nodes: [makeNode('x', 'mystery_block', 'bad')],
        edges: [],
      },
    },
    {
      label: 'bbox 越界',
      graph: {
        nodes: [makeNode('s', 'start_block', 'start'), makeNode('e', 'end_block', 'end', { x: 1.5, y: 0.5, w: 0.2, h: 0.2 })],
        edges: [{ source: 's', target: 'e' }],
      },
    },
    {
      label: '悬空边端点',
      graph: {
        nodes: [makeNode('s', 'start_block', 'start'), makeNode('e', 'end_block', 'end')],
        edges: [
          { source: 's', target: 'e' },
          { source: 's', target: 'ghost' },
        ],
      },
    },
  ];

  for (const variant of invalidVariants) {
    const { stages, calls } = makeStages({ visualParse: async () => variant.graph });
    const err = await captureError(() => service.run('invalid-doc', stages));
    assert.ok(err, `${variant.label}：Phase 1 校验失败必须终止流水线`);
    assert.equal(err.name, 'ValidationError', `${variant.label}：终止错误类型应为 ValidationError`);
    assert.ok(
      Array.isArray(err.validationErrors) && err.validationErrors.length > 0,
      `${variant.label}：ValidationError 必须携带结构化校验错误`,
    );
    assert.deepEqual(
      calls.map((c) => c.stage),
      ['visualParse'],
      `${variant.label}：校验失败后不得调用 Phase 2/3/4 阶段`,
    );
    const status = service.status();
    assert.equal(status.lastStatus, 'failed', `${variant.label}：运行状态应记录为 failed`);
    assert.ok(
      typeof status.lastError === 'string' && status.lastError.includes('Flowchart schema validation failed'),
      `${variant.label}：状态应保留校验失败原因`,
    );
  }

  // 失败状态必须真实进入下一轮 prompt 上下文。
  const failedAssembly = await ctx.systemPrompt.assemble({});
  const failedEntry = contextEntry(failedAssembly, CONTEXT_PREFIX);
  assert.ok(failedEntry, '失败后仍应存在编排上下文');
  assert.ok(failedEntry.text.includes('Last run: failed'), '失败后 prompt 上下文应反映 failed 状态');
  assert.ok(
    failedEntry.text.includes('Flowchart schema validation failed'),
    '失败后 prompt 上下文应反映真实终止原因',
  );

  // 4) Phase 2 确定性 DFS：旅程枚举随图输入变化，环以 (LOOP) 标记。
  const branch = makeStages();
  const branchResult = await service.run('branch-doc', branch.stages);
  assert.equal(branchResult.graphAudit.journeyCount, 2, '分支图应枚举 2 条旅程');
  assert.deepEqual(
    branchResult.graphAudit.journeys.map((j) => j.join('>')).sort(),
    ['s>a>b>e2', 's>a>e1'],
    'DFS 应按显式有向边枚举旅程',
  );
  assert.equal(branchResult.graphAudit.avgSteps, 3.5, '平均步数应为 (4+3)/2 = 3.5');
  assert.equal(branchResult.graphAudit.cycleDetected, false, '分支图不应检测到环');
  assert.deepEqual(branchResult.graphAudit.orphanNodes, [], '分支图不应有孤儿节点');
  assert.deepEqual(branchResult.graphAudit.deadEndNodes, [], '分支图不应有死端节点');

  const linear = makeStages({
    visualParse: async () => linearGraph(),
    definitions: async () => ({ symbolBindings: { ...LINEAR_BINDINGS }, definitions: ['D_s'] }),
  });
  const linearResult = await service.run('linear-doc', linear.stages);
  assert.equal(linearResult.graphAudit.journeyCount, 1, '线性图应枚举 1 条旅程');
  assert.deepEqual(linearResult.graphAudit.journeys[0], ['s', 'c', 'e'], '线性旅程节点序列应正确');
  assert.equal(linearResult.routingPlan.predicates.length, 1, '路由谓词数应等于旅程数');
  assert.equal(
    linearResult.routingPlan.predicates[0].expression,
    'IsStart and IsCriterion',
    '路由谓词应消费 Phase 4a 符号绑定',
  );

  const cyclic = makeStages({ visualParse: async () => cyclicGraph() });
  const cyclicResult = await service.run('cyclic-doc', cyclic.stages);
  assert.equal(cyclicResult.graphAudit.cycleDetected, true, '环图应检测到环');
  assert.equal(cyclicResult.graphAudit.journeyCount, 2, '环图应枚举回边与出边两条旅程');
  assert.ok(
    cyclicResult.graphAudit.journeys.some((j) => j.includes('a(LOOP)')),
    '环回位置应以 a(LOOP) 标记',
  );

  const truncated = makeStages();
  const truncatedResult = await service.run('truncated-doc', truncated.stages, { maxJourneys: 1 });
  assert.equal(truncatedResult.graphAudit.journeyCount, 1, 'maxJourneys 边界应限制枚举数量');
  assert.equal(truncatedResult.graphAudit.truncated, true, 'maxJourneys 截断必须显式标记');

  // 同一图重复运行必须产出确定性相同结果。
  const branchAgain = makeStages();
  const branchAgainResult = await service.run('branch-doc-again', branchAgain.stages);
  assert.deepEqual(
    branchAgainResult.graphAudit.journeys,
    branchResult.graphAudit.journeys,
    '确定性 DFS 对同一图必须给出相同旅程',
  );

  // 5) Phase 1 成功后 Phase 2/3 启动顺序与独立性：Phase 3 不消费 Phase 2 输出。
  const firstAppearance = phaseNames(branchResult.trace).filter(
    (name, index, all) => all.indexOf(name) === index,
  );
  assert.deepEqual(firstAppearance, PHASE_ORDER, '轨迹阶段首次出现顺序应为论文五阶段');
  const phase1Ok = branchResult.trace.findIndex(
    (t) => t.phase === 'phase1_visual_parse' && t.status === 'ok',
  );
  const phase2Start = branchResult.trace.findIndex(
    (t) => t.phase === 'phase2_graph_audit' && t.status === 'start',
  );
  const phase3Start = branchResult.trace.findIndex(
    (t) => t.phase === 'phase3_cql_audit' && t.status === 'start',
  );
  assert.ok(
    phase1Ok >= 0 && phase1Ok < phase2Start && phase1Ok < phase3Start,
    'Phase 2 与 Phase 3 必须在 Phase 1 校验通过后启动',
  );
  assert.deepEqual(
    branch.seen.cqlAudit.graph.nodes.map((n) => n.id),
    ['s', 'a', 'b', 'e1', 'e2'],
    'Phase 3 应消费 Phase 1 校验后的图',
  );
  assert.ok(
    !('graphAudit' in branch.seen.cqlAudit),
    'Phase 3 不得消费 Phase 2 的 DFS 输出（两阶段独立）',
  );
  assert.deepEqual(
    branch.seen.definitions.audit,
    { nodes: [{ id: 'a', computable: true }] },
    'Phase 4a 应消费 Phase 3 审计报告',
  );
  assert.equal(branch.seen.definitions.graph.nodes.length, 5, 'Phase 4a 应消费 Phase 1 图');
  assert.deepEqual(
    branch.seen.routing.symbolBindings,
    BRANCH_BINDINGS,
    'Phase 4b 应消费 Phase 4a 符号绑定',
  );
  assert.deepEqual(
    branchResult.routingPlan.predicates.map((p) => p.expression).sort(),
    ['IsStart and IsDecision', 'IsStart and IsDecision and IsCriterion'],
    '路由谓词应逐旅程对中间节点定义做合取',
  );
  assert.deepEqual(branchResult.routingPlan.missingBindings, [], '完整绑定下不应有缺失符号');
  assert.ok(
    branchResult.routingPlan.predicates.every((p) => p.complete === true),
    '所有旅程谓词应标记为完整',
  );

  // 6) 全阶段 temperature 0.0（默认服务配置）必须透传到每个 LLM 阶段。
  assert.equal(branchResult.temperature, 0, '流水线结果应报告 temperature 0.0');
  for (const call of branch.calls) {
    assert.equal(call.temperature, 0, `${call.stage} 阶段必须收到 temperature 0.0`);
  }

  // 7) 确定性 verifier 门控：失败按 maxRepairIterations 有限修复，超限即失败且不进入 Phase 4b。
  const failing = makeStages({
    definitions: async () => ({ symbolBindings: { ...BRANCH_BINDINGS } }),
  });
  const failErr = await captureError(() =>
    service.run('verify-fail-doc', failing.stages, {
      maxRepairIterations: 2,
      verifiers: { definitions: () => ({ ok: false, errors: ['E_CQL_SYNTAX'] }) },
    }),
  );
  assert.ok(failErr, '定义库持续未通过确定性验证时必须失败');
  assert.equal(failErr.name, 'VerificationError', '验证耗尽应抛 VerificationError');
  assert.deepEqual(failErr.verificationErrors, ['E_CQL_SYNTAX'], '应保留验证器错误');
  const defCalls = failing.calls.filter((c) => c.stage === 'definitions');
  assert.equal(defCalls.length, 3, 'maxRepairIterations=2 应最多生成 1+2 次定义库');
  assert.deepEqual(
    defCalls.map((c) => (c.repair === null ? null : c.repair.iteration)),
    [null, 1, 2],
    '修复轮次应按 1..maxRepairIterations 递增',
  );
  assert.deepEqual(
    defCalls[1].repair.errors,
    ['E_CQL_SYNTAX'],
    '修复阶段应收到验证器错误反馈',
  );
  assert.ok(
    !failing.calls.some((c) => c.stage === 'routing'),
    '定义库验证失败后不得进入 Phase 4b',
  );
  assert.equal(service.status().lastStatus, 'failed', '验证耗尽后状态应为 failed');

  const zeroRepair = makeStages({ definitions: async () => ({ symbolBindings: {} }) });
  const zeroErr = await captureError(() =>
    service.run('verify-zero-doc', zeroRepair.stages, {
      maxRepairIterations: 0,
      verifiers: { definitions: () => ({ ok: false, errors: ['E_ZERO'] }) },
    }),
  );
  assert.ok(zeroErr, 'maxRepairIterations=0 时首次验证失败必须终止');
  assert.equal(zeroErr.name, 'VerificationError', '零轮修复耗尽应为 VerificationError');
  assert.equal(
    zeroRepair.calls.filter((c) => c.stage === 'definitions').length,
    1,
    'maxRepairIterations=0 只允许一次生成',
  );

  // 一次修复后通过：修复反馈驱动第二次生成成功，并继续到 Phase 4b。
  const recovery = makeStages({
    definitions: async (args) => ({
      symbolBindings: { ...BRANCH_BINDINGS },
      repaired: Boolean(args.repair),
    }),
  });
  const recoveryResult = await service.run('verify-recover-doc', recovery.stages, {
    maxRepairIterations: 3,
    verifiers: {
      definitions: (artifact) =>
        artifact.repaired
          ? { ok: true }
          : { ok: false, errors: ['needs deterministic repair'] },
    },
  });
  assert.equal(recoveryResult.definitions.repaired, true, '修复后的定义库应被接受');
  assert.equal(
    recovery.calls.filter((c) => c.stage === 'definitions').length,
    2,
    '一次修复后应停止重试',
  );
  assert.deepEqual(
    recovery.seen.definitions.repair.errors,
    ['needs deterministic repair'],
    '修复调用应携带上一轮验证错误',
  );
  const defTrace = recoveryResult.trace.find(
    (t) => t.phase === 'phase4a_definitions' && t.status === 'ok',
  );
  assert.equal(defTrace.detail.repairIterations, 1, '轨迹应记录实际修复轮数');
  assert.ok(recovery.calls.some((c) => c.stage === 'routing'), '验证通过后应进入 Phase 4b');

  // Phase 4b 同样受确定性 verifier 与有限修复约束。
  const routingFail = makeStages({
    routing: async () => ({ routing: ['R_bad'] }),
  });
  const routingErr = await captureError(() =>
    service.run('routing-fail-doc', routingFail.stages, {
      maxRepairIterations: 1,
      verifiers: { routing: () => ({ ok: false, errors: ['E_ROUTING_COVERAGE'] }) },
    }),
  );
  assert.ok(routingErr, '路由库持续未通过验证时必须失败');
  assert.equal(routingErr.name, 'VerificationError', '路由验证耗尽应为 VerificationError');
  assert.deepEqual(routingErr.verificationErrors, ['E_ROUTING_COVERAGE'], '应保留路由验证错误');
  assert.equal(
    routingFail.calls.filter((c) => c.stage === 'routing').length,
    2,
    '路由 maxRepairIterations=1 应最多生成 1+1 次',
  );

  // 8) 成功运行后的真实 prompt 上下文必须反映机制状态（旅程数、环标记）。
  const okAssembly = await ctx.systemPrompt.assemble({});
  const okEntry = contextEntry(okAssembly, CONTEXT_PREFIX);
  assert.ok(okEntry, '成功运行后应存在编排上下文');
  assert.ok(okEntry.text.includes('Last run: ok'), '成功运行后 prompt 上下文应反映 ok 状态');
  assert.ok(
    okEntry.text.includes('Enumerated journeys: 2'),
    'prompt 上下文应反映真实枚举旅程数（2）',
  );
  assert.ok(
    okEntry.text.includes('cycles detected: false'),
    'prompt 上下文应反映真实环检测结果',
  );

  // 9) 状态服务与真实执行一致（最近一次失败为路由验证失败，旅程数仍来自成功运行）。
  const finalStatus = service.status();
  assert.equal(finalStatus.lastStatus, 'failed', '最近一次路由验证失败应记录为 failed');
  assert.ok(
    typeof finalStatus.lastError === 'string' && finalStatus.lastError.includes('Routing failed deterministic verification'),
    '状态应保留路由验证失败原因',
  );
  assert.ok(finalStatus.lastJourneyCount >= 1, '状态应保留真实旅程统计');

  return {
    ok: true,
    entryId: entryId ?? null,
    service: SERVICE_NAME,
    journeys: branchResult.graphAudit.journeyCount,
  };
}

// ---------------------------------------------------------------------------
// integrationCheck：全新真实 DSH Profile 中的真实 Agent 回合
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'orchestration', '本 Entry 的 harness 角色应为 orchestration');
  assert.equal(typeof runTask, 'function', '集成检查必须使用真实 runTask');

  const state = { serviceStatus: null, journeys: 0, toolCount: 0 };

  const before = async (agent) => {
    // 真实原生 Agent 仍在：机制是编排扩展，不是 AgentFactory 替换。
    assert.ok(agent && agent.session, 'before(agent) 应收到真实完整 Agent（含 session）');
    assert.equal(
      typeof agent.session.header.cwd,
      'string',
      '真实 Agent session 应带真实工作目录',
    );
    const tools = await ctx.tools.definitions(agent);
    assert.ok(Array.isArray(tools) && tools.length > 0, '原生 Agent 应保留真实工具定义');
    state.toolCount = tools.length;
    for (const tool of tools) {
      if (tool && tool.name) {
        assert.ok(
          tool.parameters && typeof tool.parameters === 'object',
          `工具 ${tool.name} 的 parameters 应为 JSON Schema 对象`,
        );
      }
    }

    // 通过真实插件服务驱动一轮固定阶段流水线，产生可观察的机制状态。
    const service = ctx.reflect.get(SERVICE_NAME);
    assert.ok(service, `真实 ctx 中应注册服务 ${SERVICE_NAME}`);
    const result = await service.run('integration-branch-doc', {
      visualParse: async () => branchingGraph(),
      cqlAudit: async () => ({ nodes: [{ id: 'a', computable: true }] }),
      definitions: async () => ({ symbolBindings: { ...BRANCH_BINDINGS } }),
      routing: async () => ({ routing: ['R1', 'R2'] }),
    });
    state.journeys = result.graphAudit.journeyCount;
    state.serviceStatus = service.status();
    assert.equal(state.journeys, 2, '真实流水线应为分支图枚举 2 条旅程');
    assert.equal(state.serviceStatus.lastStatus, 'ok', '真实流水线状态应为 ok');

    const assembled = await ctx.systemPrompt.assemble({});
    const entry = contextEntry(assembled, CONTEXT_PREFIX);
    assert.ok(entry, '真实 Profile 中应注册编排 prompt 上下文');
    assert.ok(
      entry.text.includes('Enumerated journeys: 2'),
      '真实 prompt 注册表应反映刚完成的流水线状态',
    );
  };

  const prompt =
    '请根据当前 PathWISE 固定流水线状态，说明本轮已完成阶段与已枚举的旅程数量。';
  const responses = [
    '当前 PathWISE 流水线状态为 ok：Phase 1 至 Phase 4b 已完成，已枚举旅程 2 条。',
  ];

  const after = async (agent, result) => {
    const requests = Array.isArray(result.requests) ? result.requests : [];
    const events = Array.isArray(result.events) ? result.events : [];
    assert.ok(requests.length >= 1, '真实回合应产生模型请求');
    assert.ok(events.length >= 1, '真实回合应产生会话事件');

    // 只读取单个请求 messages[].content 中的文本块，避免把 source 元数据或跨请求历史算作注入。
    const lastRequest = requests[requests.length - 1];
    const messages = Array.isArray(lastRequest.messages) ? lastRequest.messages : [];
    assert.ok(messages.length >= 1, '最后一个请求应包含真实消息');

    const contextMessages = messages.filter((m) =>
      messageText(m).includes('PathWISE-style fixed pipeline is active.'),
    );
    assert.equal(contextMessages.length, 1, '单个请求正文中编排上下文应恰好出现一次（无重复注入）');
    const contextMessage = contextMessages[0];
    assert.equal(contextMessage.role, 'user', '动态编排上下文应以 user 角色进入模型请求');

    const contextText = messageText(contextMessage);
    assert.ok(
      contextText.includes('visual parse (schema-gated)'),
      '模型可见上下文应包含固定阶段控制流程',
    );
    assert.ok(
      contextText.includes('temperature 0.0'),
      '模型可见上下文应包含 temperature 0.0 约束',
    );
    assert.ok(
      contextText.includes('deterministic verifier'),
      '模型可见上下文应包含确定性验证约束',
    );
    // 状态由 before 中真实服务运行决定：默认 0 条 -> 运行后 2 条。
    assert.ok(
      contextText.includes('Last run: ok'),
      '模型请求中的编排上下文应反映真实服务运行后的 ok 状态',
    );
    assert.ok(
      contextText.includes('Enumerated journeys: 2'),
      '模型请求中的编排上下文应反映真实枚举旅程数 2',
    );

    // 独立核对真实机制状态，而不是只相信提示文本。
    const service = ctx.reflect.get(SERVICE_NAME);
    assert.ok(service, 'after 阶段仍可读取真实编排服务');
    const status = service.status();
    assert.equal(status.lastStatus, 'ok', '提示中的 ok 状态必须与真实服务状态一致');
    assert.equal(status.lastJourneyCount, 2, '提示中的旅程数必须与真实服务统计一致');

    // 真实回合完成：确定性模型响应被持久化为 assistant/message。
    const assistantEvents = events.filter(
      (e) => e && e.type === 'assistant/message',
    );
    assert.ok(assistantEvents.length >= 1, '真实回合应持久化 assistant/message 事件');
    const assistantText = assistantEvents
      .map((e) => {
        const message = e.data && e.data.message ? e.data.message : null;
        return message ? messageText(message) : '';
      })
      .join('\n');
    assert.ok(
      assistantText.includes('已枚举旅程 2 条'),
      '真实回合应使用确定性模型响应完成任务',
    );

    // 编排机制确实改变了本轮任务上下文：模型请求包含真实运行状态。
    state.requests = requests.length;
    state.events = events.length;
  };

  const result = await runTask({ prompt, responses, before, after });
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 应返回 {requests, events}');

  return {
    ok: true,
    entryId: entryId ?? null,
    journeys: state.journeys,
    toolCount: state.toolCount,
    requests: result.requests.length,
    events: result.events.length,
  };
}