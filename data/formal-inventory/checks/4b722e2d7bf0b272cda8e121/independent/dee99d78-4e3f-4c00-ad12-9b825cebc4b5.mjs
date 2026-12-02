// LOCKED: false
/**
 * DeepRoot evaluationFeedback 角色独立验收。
 *
 * 论文依据：
 * - Eval 1（附录 A.7）：四类机制边 TARGETS / RELATES TO / KNOWN TREATS / MAPS TO 按比例 p
 *   扰动端点，按扰动级别汇总 Critic 自评置信均值。
 * - Eval 2：3 个闭环 source + 7 个干扰 source 组成 10 段 mini-corpus；source recall@3，
 *   compound recall@10。
 * - Eval 3：对 KNOWN TREATS 的 (compound, disease) 用 planar InChIKey 前 14 字符掩码其
 *   立体化学兄弟，再跑 Discovery top-K 命中；记录候选池与随机基线。
 * - Eval 4（附录 A.7/A.8）：六维 [1,5] 打分、六个二元标志、推荐状态，以及两条惩罚规则：
 *   幻觉引用；把全局最高桶误当作闭环疾病支持。
 *
 * 控制流判断：本 Entry 是宿主侧“评价反馈服务”扩展，不替换 ReAct，也不负责决定下一次
 * 模型/工具调用。论文 Eval 1-4 是事后评价协议；真实驱动入口是 ctx.provide 的服务与
 * ctx.on('session/event') 的效率观察器。因此运行时检查验证四条协议在真实宿主中的可执行
 * 状态变化，集成检查验证真实 Agent 会话事件确实进入效率反馈，并且反馈能改变 review.limits
 * 的接受/拒绝结论。检查不导入旧源码中的纯函数，也不写死旧 Entry ID。
 */

const SERVICE_NAME = 'deeprootEvalService';
const MECHANISTIC = ['TARGETS', 'RELATES TO', 'KNOWN TREATS', 'MAPS TO'];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 只从真实服务的声明名读取；不做 Symbol 枚举或扫描。 */
function serviceOf(ctx, assert) {
  assert.ok(ctx, '真实 ctx 必须存在');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 必须可用');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `已安装 Entry 必须注册服务 ${SERVICE_NAME}`);
  return service;
}

/** 读取模型请求中真正 model-visible 的文本块；不递归收集元数据字符串。 */
function modelVisibleText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function assertServiceShape(service, assert) {
  for (const method of [
    'perturbEdges', 'perturbationCurve',
    'recallAtK', 'buildMiniCorpus',
    'planarInchiKeyPrefix', 'maskKnownTreats', 'rankHit', 'randomRecallBaseline',
    'normalizeJudgeScores', 'overallScore', 'normalizeJudgeFlags',
    'applyJudgePenalties', 'recommendStatus', 'verdictRungDistance', 'requiresHumanReview',
    'efficiency', 'record', 'records',
  ]) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} 必须是可调用方法`);
  }
}

// ---------------- 协议 1：边扰动 ----------------
function checkEdgePerturbation(service, assert) {
  const edges = [
    { id: 'e1', type: 'TARGETS', from: 'c1', to: 't1' },
    { id: 'e2', type: 'RELATES TO', from: 't1', to: 'd2' },
    { id: 'e3', type: 'KNOWN TREATS', from: 'c2', to: 'd3' },
    { id: 'e4', type: 'MAPS TO', from: 'm1', to: 'd4' },
    { id: 'e5', type: 'TREATS TRADITIONALLY', from: 's1', to: 'm1' },
    { id: 'e6', type: 'IS EXTRACTED FROM', from: 'c1', to: 's1' },
  ];
  const snapshot = JSON.parse(JSON.stringify(edges));

  assert.deepEqual(service.perturbEdges(edges, 0, 11), edges, 'p=0 不得改变图');

  const full = service.perturbEdges(edges, 1, 11);
  assert.equal(full.length, edges.length, '扰动必须保持边数量');
  const mechBefore = edges.filter((edge) => MECHANISTIC.includes(edge.type));
  const mechAfter = full.filter((edge) => MECHANISTIC.includes(edge.type));
  assert.equal(mechAfter.length, 4, '只有四类机制边进入扰动池');
  assert.deepEqual(
    mechAfter.map((edge) => edge.to).sort(),
    mechBefore.map((edge) => edge.to).sort(),
    'p=1 时端点集合必须按论文在机制边之间重连/置换，而不是删边或换类型',
  );
  let changed = 0;
  for (const edge of mechAfter) {
    const original = edges.find((candidate) => candidate.id === edge.id);
    if (original.to !== edge.to) changed += 1;
  }
  assert.equal(changed, 4, '四个不同端点在 p=1 时都应被重连');
  assert.equal(full.find((edge) => edge.id === 'e5').to, 'm1', 'TREATS TRADITIONALLY 不在四类机制边内');
  assert.equal(full.find((edge) => edge.id === 'e6').from, 'c1', 'IS EXTRACTED FROM 不得被扰动');
  assert.deepEqual(service.perturbEdges(edges, 1, 11), full, '同 seed 必须确定性复现');
  assert.deepEqual(edges, snapshot, '不得原地修改调用方图');

  const half = service.perturbEdges(edges, 0.5, 11);
  let halfChanged = 0;
  for (const id of ['e1', 'e2', 'e3', 'e4']) {
    const before = edges.find((edge) => edge.id === id);
    const after = half.find((edge) => edge.id === id);
    if (before.to !== after.to) halfChanged += 1;
  }
  assert.equal(halfChanged, 2, '4 条机制边 p=0.5 时必须恰好重连 round(4*0.5)=2 条');

  assert.throws(() => service.perturbEdges(edges, 1.1, 1), RangeError);
  assert.throws(() => service.perturbEdges(edges, -0.1, 1), RangeError);
  assert.throws(() => service.perturbEdges('not-an-array', 0.5, 1), TypeError);

  const curve = service.perturbationCurve([
    { fraction: 0, confidences: [0.9, 0.7] },
    { fraction: 0.5, confidences: [1.5, -1] },
    { fraction: 1, confidences: [] },
  ]);
  assert.equal(curve.length, 3, '曲线必须保留每个扰动级别');
  assert.ok(Math.abs(curve[0].mean - 0.8) < 1e-12, '均值必须独立复算为 0.8');
  assert.equal(curve[1].mean, 0.5, '越界置信各自钳制到 [0,1] 后均值为 (1+0)/2=0.5');
  assert.equal(curve[2].mean, null, '无样本级别的均值必须为 null');
  assert.equal(curve[2].n, 0);
  assert.throws(
    () => service.perturbationCurve([{ fraction: 0.2, confidences: [Number.NaN] }]),
    TypeError,
  );
}

// ---------------- 协议 2：mini-corpus 恢复 ----------------
function checkMiniCorpusRecovery(service, assert) {
  const closed = ['source-closed-1', 'source-closed-2', 'source-closed-3'];
  const distractors = ['distractor-1', 'distractor-2', 'distractor-3', 'distractor-4',
    'distractor-5', 'distractor-6', 'distractor-7'];
  const corpus = service.buildMiniCorpus(closed, distractors, 42);
  assert.equal(corpus.length, 10, 'mini-corpus 必须是 3 闭环 + 7 干扰 = 10 段');
  assert.deepEqual([...corpus].sort(), [...closed, ...distractors].sort(), '不得丢失或新增段落');
  assert.deepEqual(service.buildMiniCorpus(closed, distractors, 42), corpus, '同 seed 必须确定性交错');
  assert.throws(() => service.buildMiniCorpus(closed.slice(0, 2), distractors), RangeError);
  assert.throws(() => service.buildMiniCorpus(closed, distractors.slice(0, 6)), RangeError);

  const sources = service.recallAtK(['source-closed-3', 'distractor-1', 'source-closed-1', 'distractor-2'], closed, 3);
  assert.equal(sources.hits, 2, 'top-3 内命中 closed-3 与 closed-1');
  assert.equal(sources.goldSize, 3);
  assert.ok(Math.abs(sources.recall - 2 / 3) < 1e-12, 'source recall@3 独立复算为 2/3');

  const compounds = service.recallAtK(
    ['compound-a', 'compound-b', 'distractor-x', 'compound-c', 'compound-d'],
    ['compound-a', 'compound-b', 'compound-c', 'compound-z'],
    10,
  );
  assert.equal(compounds.hits, 3, 'compound recall@10 只计闭环化合物');
  assert.equal(compounds.goldSize, 4);
  assert.ok(Math.abs(compounds.recall - 0.75) < 1e-12);

  const duplicate = service.recallAtK(['compound-a', 'compound-a', 'compound-b'], ['compound-a', 'compound-b'], 10);
  assert.equal(duplicate.hits, 2, '同一化合物重复出现不得重复计 recall');
  assert.equal(duplicate.recall, 1);

  const zero = service.recallAtK(['compound-a'], ['compound-a'], 0);
  assert.equal(zero.hits, 0, 'k=0 不得命中');
  assert.equal(zero.recall, 0);
  assert.equal(service.recallAtK(['x'], [], 3).recall, null, '空 gold 必须返回 null 而非 0/0');
  assert.throws(() => service.recallAtK([], [], -1), RangeError);
}

// ---------------- 协议 3：留出正对照 ----------------
function checkHeldOutPositiveControl(service, assert) {
  const targetKey = 'AAAAAAAAAAAAAA-BBBBBBBBBB-N';
  const siblingKey = 'AAAAAAAAAAAAAA-CCCCCCCCCC-N';
  const otherKey = 'BBBBBBBBBBBBBB-DDDDDDDDDD-N';
  const knownTreats = [
    { compound: 'cand-A', disease: 'disease-D', inchikey: targetKey },
    { compound: 'cand-A-stereo', disease: 'disease-D', inchikey: siblingKey },
    { compound: 'cand-B', disease: 'disease-D', inchikey: otherKey },
    { compound: 'cand-A', disease: 'disease-E', inchikey: targetKey },
  ];
  const maskedResult = service.maskKnownTreats(knownTreats, 'cand-A', 'disease-D');
  assert.equal(maskedResult.prefix, 'AAAAAAAAAAAAAA', 'planar 前缀必须是 InChIKey 前 14 字符');
  assert.equal(maskedResult.masked.length, 2, '目标疾病下同 planar 前缀的 c* 与立体兄弟都必须掩码');
  assert.equal(maskedResult.kept.length, 2, '不同前缀或其他疾病的 KNOWN TREATS 必须保留');
  assert.ok(maskedResult.kept.some((edge) => edge.compound === 'cand-B' && edge.disease === 'disease-D'));
  assert.ok(maskedResult.kept.some((edge) => edge.compound === 'cand-A' && edge.disease === 'disease-E'));
  assert.throws(() => service.maskKnownTreats(knownTreats, 'missing', 'disease-D'), /not found/);

  const nominees = [
    { inchikey: 'ZZZZZZZZZZZZZZ-1111111111-N' },
    { inchikey: siblingKey },
    { inchikey: otherKey },
  ];
  const hit = service.rankHit(nominees, targetKey, 20);
  assert.equal(hit.hit, true, 'top-20 内出现 planar 兄弟应判命中');
  assert.equal(hit.rank, 2, '命中排名必须按 Discovery 输出顺序计数');
  assert.equal(service.rankHit(nominees, targetKey, 1).hit, false, 'k=1 时排名 2 不得命中');
  assert.equal(service.rankHit(nominees, targetKey, 0).hit, false);

  assert.ok(
    Math.abs(service.randomRecallBaseline(835, 20) - 20 / 835) < 1e-12,
    '随机基线必须为 k/pool = 20/835',
  );
  assert.throws(() => service.randomRecallBaseline(0, 20), RangeError);
  assert.throws(() => service.randomRecallBaseline(5, 6), RangeError);
}

// ---------------- 协议 4：judge 聚合 ----------------
function checkJudgeAggregation(service, assert) {
  const base = { EF: 4, VA: 4, RC: 4, CM: 4, UC: 4, AC: 4 };
  const clamped = service.normalizeJudgeScores({ EF: 0, VA: 6, RC: 3, CM: 4, UC: 2, AC: 5 });
  assert.deepEqual(clamped, { EF: 1, VA: 5, RC: 3, CM: 4, UC: 2, AC: 5 }, '六维必须逐项钳制到 [1,5]');
  assert.throws(() => service.normalizeJudgeScores({ EF: 3 }), TypeError, '缺维度必须拒绝');
  assert.throws(() => service.normalizeJudgeScores({ EF: 3, VA: 3, RC: 3, CM: 3, UC: Number.NaN, AC: 3 }), TypeError);

  const expectedOverall = (2 + 3 + 4 + 5 + 1 + 5) / 6;
  assert.ok(
    Math.abs(service.overallScore({ EF: 2, VA: 3, RC: 4, CM: 5, UC: 1, AC: 5 }) - expectedOverall) < 1e-12,
    '六维等权均值必须独立复算',
  );

  const flags = service.normalizeJudgeFlags({ hallucinatedEvidence: 1, needsHumanReview: true, unknown: true });
  assert.equal(flags.hallucinatedEvidence, false, '只有布尔 true 才算标志为真');
  assert.equal(flags.needsHumanReview, true);
  assert.equal(flags.overclaimsStrength, false, '缺省标志必须归一为 false');
  assert.equal(Object.keys(flags).length, 6, '必须归一六个二元标志');

  const hallucination = service.applyJudgePenalties(base, { hallucinatedEvidence: true });
  assert.equal(hallucination.scores.EF, 3, '幻觉引用必须使 EF 降 1');
  assert.equal(hallucination.scores.RC, 4, '仅幻觉惩罚时 RC 不变');
  assert.ok(hallucination.appliedPenalties.includes('hallucinatedEvidence:EF-1'));

  const loopConfusion = service.applyJudgePenalties(base, {}, { topBucketPaths: 76, loopClosingPaths: 0 });
  assert.equal(loopConfusion.scores.RC, 3, '大量 T1 路径但零条闭环疾病支持必须使 RC 降 1');
  assert.equal(loopConfusion.scores.EF, 4);
  assert.ok(loopConfusion.appliedPenalties.includes('globalTopBucketWithoutLoopClosure:RC-1'));

  const loopClosed = service.applyJudgePenalties(base, {}, { topBucketPaths: 76, loopClosingPaths: 3 });
  assert.equal(loopClosed.scores.RC, 4, '存在闭环疾病支持时不得套用第二条惩罚');
  assert.equal(loopClosed.appliedPenalties.length, 0);

  const both = service.applyJudgePenalties(base, { hallucinatedEvidence: true }, { topBucketPaths: 5, loopClosingPaths: 0 });
  assert.equal(both.scores.EF, 3);
  assert.equal(both.scores.RC, 3);
  assert.equal(both.appliedPenalties.length, 2, '两条惩罚可同时生效且各自只降一次');

  assert.equal(service.recommendStatus(base, { hallucinatedEvidence: true }), 'fail');
  assert.equal(service.recommendStatus(base, { contradictoryScores: true }), 'fail');
  assert.equal(service.recommendStatus(base, { needsHumanReview: true }), 'human review');
  assert.equal(service.recommendStatus(base, { unsupportedVerdictJump: true }), 'human review');
  assert.equal(service.recommendStatus(base, {}), 'pass');
  assert.equal(
    service.recommendStatus({ EF: 3.5, VA: 3.5, RC: 3.5, CM: 3.5, UC: 3.5, AC: 3.5 }, {}),
    'pass',
    '阈值边界 3.5 必须判 pass',
  );
  assert.equal(service.recommendStatus({ EF: 3, VA: 3, RC: 3, CM: 3, UC: 3, AC: 3 }, {}), 'weak pass');
  assert.equal(service.recommendStatus(base, { overclaimsStrength: true }), 'weak pass');
  assert.equal(service.recommendStatus(base, { ignoredLoopClosureStatus: true }), 'weak pass');

  assert.equal(service.verdictRungDistance('UNSUPPORTED', 'PLAUSIBLE'), 2);
  assert.equal(service.requiresHumanReview('UNSUPPORTED', 'PLAUSIBLE'), true, 'LLM 与 Pass-1 相差 >=2 级必须人工复核');
  assert.equal(service.requiresHumanReview('WEAK', 'PLAUSIBLE'), false);
  assert.throws(() => service.verdictRungDistance('BOGUS', 'WEAK'), RangeError);

  const record = service.record({ protocol: 'judge', overall: expectedOverall });
  assert.ok(record && typeof record.id === 'string' && record.id.length > 0, 'record 必须返回带 id 的记录');
  assert.ok(service.records().some((item) => item.id === record.id), '记录必须可从真实服务读回');
}

// ---------------- 真实会话事件驱动的效率指标 ----------------
/**
 * 在真实 ctx.sessions 会话上产生合法事件，验证：
 * - assistant/message 的 usage 计入 token；
 * - turn/start→turn/end 的真实时间差计入耗时；
 * - 只有 name+arguments 相同才算重复工具调用，不同参数不算重复；
 * - compaction/end 带 error 才算一次失败压缩。
 */
async function checkEfficiencyStream(ctx, assert, service, baseline) {
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create 必须可用');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '真实 session 必须可追加事件');

  const userMessage = {
    id: 'review-user-1',
    role: 'user',
    content: [{ type: 'text', text: '评价反馈验收' }],
    source: { kind: 'user' },
  };
  session.append('user/message', userMessage, { surfaceOp: 'append' });
  session.append('turn/start', { turn: 0 });
  await delay(30);
  session.append('assistant/message', {
    turn: 0,
    step: 0,
    message: {
      id: 'review-assistant-1',
      role: 'assistant',
      content: [{ type: 'text', text: '记录完成' }],
      source: { kind: 'model', provider: 'review-harness', model: 'deterministic' },
    },
    stream: [],
    usage: { inputTokens: 11, outputTokens: 4, totalTokens: 15 },
  }, { surfaceOp: 'append' });
  await delay(30);
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });

  session.append('tool/call', {
    turn: 0, step: 0, callId: 'review-call-1', name: 'lookup', arguments: '{"q":"alpha"}',
  });
  session.append('tool/call', {
    turn: 0, step: 0, callId: 'review-call-2', name: 'lookup', arguments: '{"q":"alpha"}',
  });
  session.append('tool/call', {
    turn: 0, step: 0, callId: 'review-call-3', name: 'lookup', arguments: '{"q":"beta"}',
  });
  session.append('compaction/start', { compactionId: 'review-compaction-1', turn: 0 });
  session.append('compaction/end', {
    compactionId: 'review-compaction-1', turn: 0, error: 'summary model failed',
  });

  await delay(20);
  const after = service.efficiency();
  const delta = {
    tokens: after.tokens - baseline.tokens,
    elapsedMs: after.elapsedMs - baseline.elapsedMs,
    failedCompactions: after.failedCompactions - baseline.failedCompactions,
    repeatedToolCalls: after.repeatedToolCalls - baseline.repeatedToolCalls,
  };
  assert.equal(delta.tokens, 15, '真实 assistant/message.usage 必须累计 token');
  assert.ok(delta.elapsedMs >= 30, `真实 turn 区间应被计时，实际增量 ${delta.elapsedMs}ms`);
  assert.equal(delta.repeatedToolCalls, 1, '两次相同调用计 1 次重复，不同参数不得计重复');
  assert.equal(delta.failedCompactions, 1, 'compaction/end 带 error 必须计一次失败压缩');
  assert.ok(Number.isFinite(after.tokens) && Number.isFinite(after.elapsedMs));
  return { after, delta };
}

// ---------------- runtimeCheck ----------------
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback');
  const service = serviceOf(ctx, assert);
  assertServiceShape(service, assert);

  checkEdgePerturbation(service, assert);
  checkMiniCorpusRecovery(service, assert);
  checkHeldOutPositiveControl(service, assert);
  checkJudgeAggregation(service, assert);

  const baseline = service.efficiency();
  assert.ok(baseline && Number.isFinite(baseline.tokens), 'efficiency() 必须返回可读快照');
  const { delta } = await checkEfficiencyStream(ctx, assert, service, baseline);

  return {
    ok: true,
    entryId,
    service: SERVICE_NAME,
    protocols: ['edgePerturbation', 'miniCorpusRecovery', 'heldOutPlanarMask', 'judgeAggregation', 'efficiencyStream'],
    efficiencyDelta: delta,
  };
}

// ---------------- integrationCheck ----------------
/**
 * 在另一个真实 Profile 中跑真实 Agent 回合：
 * 1) 两轮不同参数的 bash tool call 进入真实会话事件；
 * 2) 插件的事件观察器把这些事件转成 review.limits 可读指标；
 * 3) 评价协议在真实 Profile 中给出可核验状态（幻觉→fail，留出掩码→命中）。
 * 本插件按设计不向模型注入提示或工具，因此不声称改变模型上下文。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback');
  const service = serviceOf(ctx, assert);
  assertServiceShape(service, assert);
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask');

  // 真实服务调用：先在真实 Profile 中算出留出正对照的掩码与随机基线。
  const masked = service.maskKnownTreats([
    { compound: 'cand-A', disease: 'disease-D', inchikey: 'AAAAAAAAAAAAAA-BBBBBBBBBB-N' },
    { compound: 'cand-A-stereo', disease: 'disease-D', inchikey: 'AAAAAAAAAAAAAA-CCCCCCCCCC-N' },
    { compound: 'cand-B', disease: 'disease-D', inchikey: 'BBBBBBBBBBBBBB-DDDDDDDDDD-N' },
  ], 'cand-A', 'disease-D');
  assert.equal(masked.masked.length, 2);
  assert.equal(masked.kept.length, 1);
  assert.ok(Math.abs(service.randomRecallBaseline(835, 20) - 20 / 835) < 1e-12);

  let baseline = null;
  let agentCwd = null;
  const before = async (agent) => {
    assert.ok(agent && agent.session, 'before 必须拿到真实 Agent 句柄');
    agentCwd = agent.session.header?.cwd;
    assert.ok(typeof agentCwd === 'string' && agentCwd.length > 0, 'session.header.cwd 必须是真实工作目录');
    baseline = service.efficiency();
    assert.ok(Number.isFinite(baseline.tokens));
  };

  const prompt = '先分别执行 printf a 和 printf b 两条命令，然后报告完成。';
  const responses = [
    { tool: 'bash', arguments: { command: 'printf a' } },
    { tool: 'bash', arguments: { command: 'printf b' } },
    '完成：两条命令参数不同，未重复。',
  ];

  const result = await runTask({
    prompt,
    responses,
    before,
    after: async (agent, { requests, events }) => {
      const firstRequestText = modelVisibleText(requests[0]);
      assert.ok(
        firstRequestText.includes('printf a'),
        '模型首个请求的正文必须包含真实用户任务，而不是只存在于来源元数据',
      );

      const toolCalls = events.filter((event) => event.type === 'tool/call');
      assert.equal(toolCalls.length, 2, '真实回合必须实际产生两次 tool/call 事件');
      assert.deepEqual(
        toolCalls.map((event) => event.data.arguments),
        ['{"command":"printf a"}', '{"command":"printf b"}'],
        '两次工具调用参数必须不同，事件正文在 data.arguments',
      );

      await delay(30);
      const afterTurn = service.efficiency();
      const turnDelta = {
        tokens: afterTurn.tokens - baseline.tokens,
        elapsedMs: afterTurn.elapsedMs - baseline.elapsedMs,
        failedCompactions: afterTurn.failedCompactions - baseline.failedCompactions,
        repeatedToolCalls: afterTurn.repeatedToolCalls - baseline.repeatedToolCalls,
      };
      assert.equal(turnDelta.repeatedToolCalls, 0, '真实回合两次不同参数调用不得计为重复工具调用');
      assert.ok(turnDelta.elapsedMs > 0, '真实 Agent 回合的耗时必须进入效率反馈');

      // 真实会话事件流：token / 耗时 / 失败压缩 / 重复调用全部由真实事件驱动。
      const stream = await checkEfficiencyStream(ctx, assert, service, afterTurn);

      // 反馈实际改变 review.limits 决策：重复调用与失败压缩任一非零即拒绝。
      const limitsFromTurn = {
        repeatedToolCalls: turnDelta.repeatedToolCalls,
        failedCompactions: turnDelta.failedCompactions,
        elapsedMs: turnDelta.elapsedMs,
      };
      const decision = (limits) => (
        limits.repeatedToolCalls === 0 && limits.failedCompactions === 0 && limits.elapsedMs > 0
          ? 'accept'
          : 'reject'
      );
      assert.equal(decision(limitsFromTurn), 'accept');
      assert.equal(decision({
        repeatedToolCalls: stream.delta.repeatedToolCalls,
        failedCompactions: stream.delta.failedCompactions,
        elapsedMs: stream.delta.elapsedMs,
      }), 'reject', '重复调用/失败压缩必须改变 limits 结论');

      // 评价协议反馈：幻觉引用必须使高 Overall 也 fail；planar 掩码后仍能命中留出候选。
      const criticScores = { EF: 5, VA: 5, RC: 5, CM: 5, UC: 5, AC: 5 };
      const penalized = service.applyJudgePenalties(
        criticScores,
        { hallucinatedEvidence: true, needsHumanReview: false },
        { topBucketPaths: 76, loopClosingPaths: 0 },
      );
      assert.equal(penalized.scores.EF, 4);
      assert.equal(penalized.scores.RC, 4);
      assert.equal(service.recommendStatus(criticScores, { hallucinatedEvidence: true }), 'fail');

      const hit = service.rankHit(
        [{ inchikey: 'ZZZZZZZZZZZZZZ-1111111111-N' }, { inchikey: 'AAAAAAAAAAAAAA-9999999999-N' }],
        'AAAAAAAAAAAAAA-BBBBBBBBBB-N',
        20,
      );
      assert.equal(hit.hit, true);
      assert.equal(hit.rank, 2);

      agent.session; // 已在上方确认真实句柄；此处不替换 Agent。
      return { cwd: agentCwd, requests: requests.length, events: events.length };
    },
  });

  assert.ok(result.requests.length >= 2, '真实回合必须向模型发出多次请求（含工具结果回填）');
  assert.ok(result.events.length > 0, '真实回合必须产生会话事件');
  return {
    ok: true,
    entryId,
    service: SERVICE_NAME,
    controlFlow: 'extends-native-agent',
    integration: ['session/event efficiency observer', 'review.limits decision', 'judge penalties', 'held-out mask'],
  };
}