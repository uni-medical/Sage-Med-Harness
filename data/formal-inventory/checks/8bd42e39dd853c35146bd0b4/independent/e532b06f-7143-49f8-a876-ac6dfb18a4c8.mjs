// LOCKED: false
/**
 * 独立验收：RhoAgent 风格 planner-executor 编排扩展服务（不替换 AgentFactory）。
 * 数据：真实 DSH Profile 中由插件注册的 rhoPlannerExecutor 服务、真实 Agent 与确定性模型响应。
 * 算法：先断言 planner 规格分解/可行性/分层排序的确定性输出，再用真实 Agent 回合验证这些输出
 * 经宿主进入模型可见上下文并可观察地改变任务编排内容；不以生成测试或模拟服务替代。
 */

const PIPELINE = ['extractConstraints', 'selectModalities', 'validateFeasibility', 'generateBackbone', 'designSequence', 'prioritize'];
const COORDS_CLEAN = [[0, 0, 0], [5, 0, 0], [10, 0, 0], [15, 0, 0], [20, 0, 0], [25, 0, 0]];
const COORDS_BROKEN = [[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0], [4, 0, 0], [5, 0, 0]];
const REF_DBN = '((..))';
const FEASIBLE_GOAL = 'design 6-30 nt scaffold motif: ACGU structure: ((..))';
const BLOCKED_GOAL = '设计 5-6 nt 支架，基序: ACGUACGU';

function textOf(request) {
  const blocks = (request && Array.isArray(request.messages) ? request.messages : [])
    .flatMap((message) => (message && Array.isArray(message.content) ? message.content : []));
  return blocks.filter((block) => block && block.type === 'text').map((block) => block.text).join('\n');
}

function codesOf(result) {
  return ((result && result.issues) || []).map((issue) => issue && issue.code).filter((code) => typeof code === 'string');
}

function hasIssue(result, pattern) {
  return codesOf(result).some((code) => pattern.test(code));
}

function close(assert, actual, expected, label) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), label + ' 必须是有限数值，实际 ' + String(actual));
  assert.ok(Math.abs(actual - expected) <= 1e-12, label + ' 期望 ' + expected + '，实际 ' + actual);
}

function attempt(fn) {
  try { return { value: fn() }; } catch (error) { return { error }; }
}

function expectReject(assert, label, fn) {
  const result = attempt(fn);
  assert.ok(result.error instanceof Error, label + ' 必须被拒绝并抛错，实际返回 ' + JSON.stringify(result.value));
  return result.error;
}

function planOrBlocked(assert, svc, goal, label) {
  const result = attempt(() => svc.plan(goal));
  assert.ok(result.error instanceof Error || (result.value && result.value.blocked === true),
    label + ' 必须抛错或被判定不可行，实际 ' + JSON.stringify(result.value && result.value.feasibility));
  return result;
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', '本 Entry 声明的 harness 角色应为 orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定真实 Entry ID');
  const svc = ctx.reflect.get('rhoPlannerExecutor');
  assert.ok(svc && typeof svc === 'object', '插件必须通过 ctx.provide 注册 rhoPlannerExecutor 服务');
  for (const name of ['plan', 'prioritize', 'extractConstraints', 'validateFeasibility', 'geometricSanity', 'secondaryStructureRecall']) {
    assert.equal(typeof svc[name], 'function', 'rhoPlannerExecutor.' + name + ' 必须是函数');
  }

  // 1. planner：模板库匹配（关键词/模态/步骤序列）
  const plan = svc.plan(FEASIBLE_GOAL);
  assert.equal(plan.templateId, 'scaffold-motif', 'scaffold 目标应匹配 scaffold-motif 模板，实际 ' + plan.templateId);
  assert.equal(plan.matchedKeywords, 2, 'scaffold + motif 两个关键词命中，实际 ' + plan.matchedKeywords);
  assert.deepEqual(plan.constraints.lengthRange, [6, 30], '长度区间应解析为 [6,30]');
  assert.deepEqual(plan.constraints.motifs, ['ACGU'], 'motif 应解析为 ACGU');
  assert.equal(plan.constraints.structure.dbn, REF_DBN, '二级结构配对串应保留原文');
  assert.equal(plan.constraints.structure.length, 6, '配对串长度应为 6');
  assert.equal(plan.constraints.structure.pairCount, 2, '配对串应含 2 对碱基');
  for (const modality of ['secondaryStructure', 'baseInteraction', 'structuralMotif']) {
    assert.ok((plan.modalities || []).includes(modality), 'scaffold 规划应包含模态 ' + modality + '，实际 ' + JSON.stringify(plan.modalities));
  }
  assert.ok(Array.isArray(plan.steps) && plan.steps.length > 0, '可行规划必须给出步骤列表');
  for (const step of PIPELINE) {
    assert.ok(plan.steps.includes(step), '可行规划缺少声明步骤 ' + step + '，实际 ' + plan.steps.join(','));
  }
  assert.ok(plan.steps.indexOf('validateFeasibility') < plan.steps.indexOf('generateBackbone'), '可行性校验必须先于骨架生成');
  assert.ok(plan.steps.indexOf('generateBackbone') < plan.steps.indexOf('prioritize'), '候选排序必须在生成之后');
  assert.equal(plan.blocked, false, '可行规划不得标记 blocked');

  const optimize = svc.plan('optimize 30 nt sequence');
  assert.equal(optimize.templateId, 'sequence-optimize', 'optimize 目标应匹配 sequence-optimize 模板');
  assert.deepEqual(optimize.constraints.lengthRange, [30, 30], '单个长度应解析为闭区间 [30,30]');
  assert.equal(optimize.blocked, false);
  assert.ok(!optimize.steps.includes('generateBackbone'), 'sequence-optimize 模板不应生成骨架步骤，实际 ' + optimize.steps.join(','));

  const generic = svc.plan('something unrelated entirely');
  assert.equal(generic.templateId, 'generic-design', '无关键词目标必须落到 generic-design 兜底模板');
  assert.equal(generic.matchedKeywords, 0, '兜底模板不得报告关键词命中');

  const custom = svc.plan('custom thing', {
    templates: [
      { id: 'custom-a', keywords: ['custom'], modalities: ['sequenceMotif'], steps: ['extractConstraints', 'designSequence', 'prioritize'] },
      { id: 'fallback-b', keywords: [], modalities: [], steps: ['extractConstraints'] },
    ],
  });
  assert.equal(custom.templateId, 'custom-a', 'config/调用方模板库必须优先于默认模板');
  assert.deepEqual(custom.steps, ['extractConstraints', 'designSequence', 'prioritize'], '自定义模板步骤必须原样使用');
  assert.deepEqual(custom.modalities, ['sequenceMotif'], '自定义模板模态必须原样使用');

  // 2. 约束提取（含 T→U 归一化与目标子序列）
  const extracted = svc.extractConstraints('design 12-30 nt structure: ((..)) motif: acgu target: UUUU');
  assert.deepEqual(extracted.lengthRange, [12, 30], '约束提取应返回长度区间');
  assert.deepEqual(extracted.motifs, ['ACGU'], 'motif 应做 T→U 归一化，实际 ' + JSON.stringify(extracted.motifs));
  assert.equal(extracted.targetSubsequence, 'UUUU', '应提取目标子序列');
  assert.equal(extracted.structure.length, 6, '应提取配对串长度');
  const chinese = svc.plan(BLOCKED_GOAL);
  assert.equal(chinese.templateId, 'scaffold-motif', '中文支架关键词应匹配 scaffold-motif');
  assert.deepEqual(chinese.constraints.lengthRange, [5, 6], '中文目标的长度区间应被解析');
  assert.deepEqual(chinese.constraints.motifs, ['ACGUACGU'], '中文基序应被解析');

  // 3. 可行性校验：每类冲突都必须被明确分类
  const feasible = svc.validateFeasibility({ lengthRange: [6, 30], motifs: ['ACGU'], structure: { dbn: REF_DBN, length: 6, pairCount: 2 }, targetSubsequence: null });
  assert.equal(feasible.feasible, true, '可行约束不得报告问题，实际 ' + JSON.stringify(feasible.issues));
  assert.deepEqual(feasible.issues, []);

  const blockedCases = [
    [FEASIBLE_GOAL.replace('6-30', '5-6').replace('ACGU structure', 'ACGUACGU structure'), 'motif-exceeds-length', 'motif 超出长度上限'],
    ['design 10-20 nt scaffold structure: ((..))', 'structure-length-outside-range', '配对串长度落在区间外'],
    ['design 6-30 nt scaffold structure: ......', 'structure-has-no-pairs', '配对串不含碱基对'],
    ['design 3 nt target: GGCC', 'subsequence-exceeds-length', '目标子序列超出长度上限'],
  ];
  for (const [goal, code, label] of blockedCases) {
    const result = svc.plan(goal);
    assert.equal(result.blocked, true, label + ' 必须判定不可行: ' + goal);
    assert.ok(codesOf(result.feasibility).includes(code), label + ' 必须产出 issue code ' + code + '，实际 ' + JSON.stringify(codesOf(result.feasibility)));
    assert.ok(!result.steps.includes('generateBackbone') && !result.steps.includes('designSequence'),
      label + ' 时不得把执行步骤排入计划，实际 ' + result.steps.join(','));
  }

  const inverted = expectReject(assert, '倒置长度区间', () => svc.plan('design 80-50 nt scaffold'));
  assert.ok(inverted instanceof RangeError, '倒置长度区间应抛 RangeError，实际 ' + inverted.constructor.name);

  for (const goal of ['design 3-12 nt scaffold structure: (.)x', 'design 3-12 nt scaffold structure: (x)']) {
    planOrBlocked(assert, svc, goal, '非法配对串字符（' + goal + '）');
  }

  // 4. 几何合理性：相邻距离 + 坐标有效 + 原子冲突计数
  const clean = svc.geometricSanity({ sequence: 'ACGUAC', coords: COORDS_CLEAN });
  assert.equal(clean.ok, true, '相邻距离全部在 [3,8] 内应通过几何检查');
  assert.equal(clean.score, 1, '无相邻距离违规时几何分应为 1');
  assert.deepEqual(clean.issues, [], '通过几何检查时不应有 issue');
  assert.ok(Number.isInteger(clean.clashCount) && clean.clashCount === 0,
    '几何检查必须返回整数原子冲突计数，干净结构应为 0，实际 ' + String(clean.clashCount));

  for (const [coords, expected, label] of [
    [[[0, 0, 0], [3, 0, 0]], true, '距离下边界 3'],
    [[[0, 0, 0], [8, 0, 0]], true, '距离上边界 8'],
    [[[0, 0, 0], [2.9, 0, 0]], false, '低于下界 2.9'],
    [[[0, 0, 0], [8.1, 0, 0]], false, '高于上界 8.1'],
  ]) {
    assert.equal(svc.geometricSanity({ sequence: 'AA', coords }).ok, expected, '相邻距离边界判定错误：' + label);
  }

  const tight = svc.geometricSanity({ sequence: 'ACGUAC', coords: COORDS_BROKEN });
  assert.equal(tight.ok, false, '全部相邻距离为 1 时必须失败');
  assert.equal(tight.score, 0, '全部相邻距离违规时几何分应为 0');

  const mismatch = svc.geometricSanity({ sequence: 'ACGU', coords: [[0, 0, 0], [5, 0, 0]] });
  assert.equal(mismatch.ok, false, '坐标数量与序列长度不一致必须失败');
  assert.equal(mismatch.score, 0);
  assert.ok(mismatch.issues.length > 0, '坐标数量不匹配必须记录 issue');

  const clash = svc.geometricSanity({
    sequence: 'ACGUAC',
    coords: [[0, 0, 0], [5, 0, 0], [8, 0, 0], [8, 3, 0], [4, 3, 0], [0.5, 0.7, 0]],
  });
  assert.equal(clash.ok, false, '非相邻核苷酸原子重叠（0.86 Å）必须使几何检查失败');
  assert.ok(Number.isInteger(clash.clashCount) && clash.clashCount >= 1,
    'manifest 声明原子冲突计数：必须报告整数 clashCount>=1，实际 ' + String(clash.clashCount));
  assert.ok(hasIssue(clash, /clash|collision|overlap|steric/i),
    '原子冲突必须进入 issues 分类，实际 ' + JSON.stringify(codesOf(clash)));

  // 5. 二级结构一致性：碱基对召回率
  assert.equal(svc.secondaryStructureRecall({ dbn: REF_DBN }, REF_DBN).recall, 1, '完全一致时召回率为 1');
  assert.equal(svc.secondaryStructureRecall({ dbn: REF_DBN }, REF_DBN).matched, 2, '完全一致时应匹配 2 对碱基');
  const half = svc.secondaryStructureRecall({ dbn: '(....)' }, REF_DBN);
  assert.equal(half.recall, 0.5, '只保留 1/2 对碱基时召回率应为 0.5，实际 ' + half.recall);
  assert.equal(half.matched, 1, '半匹配应报告 matched=1');
  assert.equal(svc.secondaryStructureRecall({ dbn: '(.)' }, REF_DBN).recall, 0, '长度不一致不得计入召回');

  // 6. 三级流水线排序：权重合成、失败分类、缺省三级不伪造分数
  const spec = { constraints: { structure: { dbn: REF_DBN } } };
  const candidates = [
    { id: 'geo-ok', sequence: 'ACGUAC', dbn: '......', coords: COORDS_CLEAN },
    { id: 'struct-ok', sequence: 'ACGUAC', dbn: REF_DBN, coords: COORDS_BROKEN },
    { id: 'bad-both', sequence: 'ACGUAC', dbn: '......', coords: COORDS_BROKEN },
  ];
  const ranked = svc.prioritize(candidates, spec);
  assert.deepEqual(ranked.map((row) => row.id), ['struct-ok', 'geo-ok', 'bad-both'],
    '默认权重 (0.3/0.4/0.3) 下 struct-ok 应排第一（0.4/0.7 > 0.3/0.7），实际 ' + JSON.stringify(ranked.map((row) => [row.id, row.composite])));
  const byId = Object.fromEntries(ranked.map((row) => [row.id, row]));
  close(assert, byId['struct-ok'].composite, 0.4 / 0.7, '默认权重 struct-ok composite');
  close(assert, byId['geo-ok'].composite, 0.3 / 0.7, '默认权重 geo-ok composite');
  assert.equal(byId['bad-both'].composite, 0, '两级均为 0 时 composite 应为 0');
  assert.deepEqual([...byId['struct-ok'].failures].sort(), ['geometry', 'tertiary-unverified'], 'struct-ok 失败分类应为 geometry + tertiary-unverified');
  assert.deepEqual([...byId['geo-ok'].failures].sort(), ['secondary-structure', 'tertiary-unverified'], 'geo-ok 失败分类应为 secondary-structure + tertiary-unverified');
  assert.deepEqual([...byId['bad-both'].failures].sort(), ['geometry', 'secondary-structure', 'tertiary-unverified'], 'bad-both 失败分类应包含三级');
  for (const row of ranked) {
    assert.equal(row.tertiary.verified, false, '缺省三级必须标记未验证');
    assert.equal(row.tertiary.score, null, '缺省三级不得伪造分数');
  }

  const geometryOnly = svc.prioritize(candidates, spec, { geometryWeight: 1, secondaryWeight: 0, tertiaryWeight: 0 });
  assert.deepEqual(geometryOnly.map((row) => row.id), ['geo-ok', 'struct-ok', 'bad-both'],
    '几何权重独占时排序应翻转为 geo-ok 第一，实际 ' + JSON.stringify(geometryOnly.map((row) => [row.id, row.composite])));
  close(assert, geometryOnly[0].composite, 1, '几何独占权重下 geo-ok composite');

  const withTertiary = svc.prioritize(candidates, spec, { tertiaryScorer: (candidate) => (candidate.id === 'geo-ok' ? 1 : 0) });
  assert.deepEqual(withTertiary.map((row) => row.id), ['geo-ok', 'struct-ok', 'bad-both'],
    '注入三级回调后 geo-ok 应升为第一（0.6 > 0.4）');
  assert.equal(withTertiary[0].tertiary.verified, true, '回调返回有限数值时三级必须标记已验证');
  close(assert, withTertiary[0].composite, 0.6, '三级回调下 geo-ok composite');
  close(assert, withTertiary[1].composite, 0.4, '三级回调下 struct-ok composite');
  assert.ok(!withTertiary[0].failures.includes('tertiary-unverified'), '已验证的三级不得再报告 tertiary-unverified');

  const one = [{ id: 'x', sequence: 'ACGUAC', dbn: REF_DBN, coords: COORDS_CLEAN }];
  const high = svc.prioritize(one, spec, { tertiaryScorer: () => 7 });
  assert.equal(high[0].tertiary.score, 1, '三级分数必须 clamp 到 [0,1]，7 应变为 1');
  close(assert, high[0].composite, 1, 'clamp 后 composite');
  const low = svc.prioritize(one, spec, { tertiaryScorer: () => -3 });
  assert.equal(low[0].tertiary.score, 0, '三级分数必须 clamp 到 [0,1]，-3 应变为 0');
  close(assert, low[0].composite, 0.7, 'clamp 到 0 后 composite');
  const invalid = svc.prioritize(one, spec, { tertiaryScorer: () => NaN });
  assert.equal(invalid[0].tertiary.verified, false, '回调返回非有限值时必须标记未验证');
  assert.equal(invalid[0].tertiary.score, null, '回调返回非有限值时不得伪造分数');
  assert.ok(invalid[0].failures.includes('tertiary-unverified'), '非有限回调必须保留 tertiary-unverified 分类');

  // 7. 纯函数/确定性：同输入同输出、非法入参显式拒绝
  assert.deepEqual(svc.plan(FEASIBLE_GOAL), plan, 'plan 必须对同一输入确定复现');
  assert.deepEqual(svc.extractConstraints('motif: ACGT'), svc.extractConstraints('motif: ACGT'), 'extractConstraints 必须确定复现');
  assert.deepEqual(svc.prioritize(candidates, spec), ranked, 'prioritize 必须对同一输入确定复现');
  assert.ok(typeof svc.plan(FEASIBLE_GOAL).then !== 'function', 'plan 必须是同步纯函数');
  assert.ok(typeof svc.prioritize(candidates, spec).then !== 'function', 'prioritize 必须是同步纯函数');

  for (const [label, fn] of [
    ['plan(非字符串目标)', () => svc.plan(42)],
    ['prioritize(非数组候选)', () => svc.prioritize('no', spec)],
    ['geometricSanity(null)', () => svc.geometricSanity(null)],
    ['secondaryStructureRecall(缺少 dbn)', () => svc.secondaryStructureRecall({}, REF_DBN)],
  ]) {
    const error = expectReject(assert, label, fn);
    assert.ok(error instanceof TypeError, label + ' 应抛 TypeError，实际 ' + error.constructor.name);
  }
}

/** 数据：真实 Agent 回合与模型实际收到的请求。算法：宿主用插件服务决定注入的规格/排序/终止信息，并以事件与请求内容断言其真实进入会话与上下文。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', '本 Entry 声明的 harness 角色应为 orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定真实 Entry ID');
  const rootService = ctx.reflect.get('rhoPlannerExecutor');
  assert.ok(rootService && typeof rootService.plan === 'function', '插件必须在 Profile 根上下文注册 rhoPlannerExecutor 服务');
  assert.equal(typeof ctx.agents?.create, 'function', '插件为扩展服务，原生 AgentFactory 必须保留');

  const planText = (plan) => 'PLAN template=' + plan.templateId
    + ';steps=' + plan.steps.join('+')
    + ';length=' + plan.constraints.lengthRange.join('-')
    + ';motif=' + plan.constraints.motifs.join(',');

  // 阶段 1：可行规格进入真实回合的模型可见上下文
  const plan = rootService.plan(FEASIBLE_GOAL);
  assert.equal(plan.blocked, false, '可行目标不应被判定 blocked');
  const feasibleTask = await runTask({
    prompt: '请按规划完成 6-30 nt 支架与基序设计，并保留二级结构配对。',
    responses: ['已按规划完成设计。'],
    before(agent) {
      const service = agent.ctx.reflect.get('rhoPlannerExecutor');
      assert.ok(service && typeof service.plan === 'function', '真实 Agent 作用域必须能取得插件服务');
      const current = service.plan(FEASIBLE_GOAL);
      assert.equal(current.blocked, false, 'Agent 作用域内可行规划不应 blocked');
      agent.inject({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: planText(current) }],
        source: { kind: 'user' },
      });
    },
    after(agent, { requests, events }) {
      const service = agent.ctx.reflect.get('rhoPlannerExecutor');
      const current = service.plan(FEASIBLE_GOAL);
      assert.equal(requests.length, 1, '可行规划应只产生一个真实模型请求，实际 ' + requests.length);
      const text = textOf(requests[0]);
      assert.ok(text.includes('PLAN template=' + current.templateId), '模型请求必须包含规划模板，实际请求缺少 PLAN 规格');
      for (const step of current.steps) {
        assert.ok(text.includes(step), '模型请求必须包含规划步骤 ' + step);
      }
      assert.ok(text.includes(current.constraints.lengthRange.join('-')), '模型请求必须包含长度区间');
      assert.ok(text.includes(current.constraints.motifs[0]), '模型请求必须包含 motif');
      assert.ok(events.some((event) => event.type === 'user/message' && JSON.stringify(event.data).includes('PLAN template=')),
        '规划规格必须作为真实 user 消息进入会话事件');
      assert.ok(events.some((event) => event.type === 'turn/start') && events.some((event) => event.type === 'turn/end'),
        '规划驱动的一次任务必须包含完整 turn/start 与 turn/end');
    },
  });
  assert.ok(feasibleTask.requests.length === 1, '可行阶段必须只消费一个真实模型请求');

  // 阶段 2：不可行规划终止执行，且执行步骤不得进入模型上下文
  const blockedPlan = rootService.plan(BLOCKED_GOAL);
  assert.equal(blockedPlan.blocked, true, '5-6 nt 支架携带 8 nt 基序必须判定不可行');
  assert.ok(codesOf(blockedPlan.feasibility).includes('motif-exceeds-length'), '不可行规划必须给出 motif-exceeds-length');
  const blockedTask = await runTask({
    prompt: BLOCKED_GOAL,
    responses: ['规划不可行，已终止设计。'],
    before(agent) {
      const service = agent.ctx.reflect.get('rhoPlannerExecutor');
      const current = service.plan(BLOCKED_GOAL);
      assert.equal(current.blocked, true, 'Agent 作用域内不可行规划必须 blocked');
      assert.ok(codesOf(current.feasibility).includes('motif-exceeds-length'), 'Agent 作用域内必须保留不可行分类');
      agent.inject({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: 'BLOCKED codes=' + codesOf(current.feasibility).join('+') + ';不要执行生成步骤' }],
        source: { kind: 'user' },
      });
    },
    after(agent, { requests, events }) {
      assert.equal(requests.length, 1, '终止阶段应只产生一个真实模型请求，实际 ' + requests.length);
      const text = textOf(requests[0]);
      assert.ok(text.includes('BLOCKED codes='), '模型请求必须包含不可行结论');
      assert.ok(text.includes('motif-exceeds-length'), '模型请求必须包含不可行分类');
      assert.ok(!text.includes('steps='), '不可行规划不得把执行步骤写入模型上下文');
      assert.ok(events.some((event) => event.type === 'turn/end'), '终止阶段仍须有完整 turn/end');
    },
  });
  assert.ok(blockedTask.requests.length === 1, '终止阶段必须只消费一个真实模型请求');

  // 阶段 3/4：同一候选集在默认权重与几何独占权重下选出不同候选，并进入真实请求
  const rankCandidates = [
    { id: 'geo-ok', sequence: 'ACGUAC', dbn: '......', coords: COORDS_CLEAN },
    { id: 'struct-ok', sequence: 'ACGUAC', dbn: REF_DBN, coords: COORDS_BROKEN },
  ];
  const rankSpec = { constraints: { structure: { dbn: REF_DBN } } };
  const rankPrompt = '对两个候选做分层排序并选出可执行候选。';

  const defaultRank = rootService.prioritize(rankCandidates, rankSpec);
  assert.equal(defaultRank[0].id, 'struct-ok', '默认权重下应选择 struct-ok，实际 ' + defaultRank[0].id);
  close(assert, defaultRank[0].composite, 0.4 / 0.7, '默认权重选中候选 composite');
  const defaultTask = await runTask({
    prompt: rankPrompt,
    responses: ['已按默认权重选择。'],
    before(agent) {
      const service = agent.ctx.reflect.get('rhoPlannerExecutor');
      const ranked = service.prioritize(rankCandidates, rankSpec);
      assert.equal(ranked[0].id, 'struct-ok', 'Agent 作用域默认权重应选 struct-ok');
      agent.inject({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: 'RANK selected=' + ranked[0].id + ';composite=' + ranked[0].composite }],
        source: { kind: 'user' },
      });
    },
    after(agent, { requests }) {
      const service = agent.ctx.reflect.get('rhoPlannerExecutor');
      const ranked = service.prioritize(rankCandidates, rankSpec);
      assert.equal(ranked[0].id, 'struct-ok', '复核默认权重排序应确定复现');
      const text = textOf(requests[0]);
      assert.ok(text.includes('RANK selected=struct-ok'), '模型请求必须包含按默认权重选中的候选，实际缺少 RANK');
      assert.ok(!text.includes('RANK selected=geo-ok'), '默认权重不得选中 geo-ok');
    },
  });
  assert.ok(defaultTask.requests.length === 1, '默认权重阶段必须只消费一个真实模型请求');

  const geometryOnly = rootService.prioritize(rankCandidates, rankSpec, { geometryWeight: 1, secondaryWeight: 0, tertiaryWeight: 0 });
  assert.equal(geometryOnly[0].id, 'geo-ok', '几何独占权重下应选择 geo-ok，实际 ' + geometryOnly[0].id);
  close(assert, geometryOnly[0].composite, 1, '几何独占权重选中候选 composite');
  const geometryTask = await runTask({
    prompt: rankPrompt,
    responses: ['已按几何权重选择。'],
    before(agent) {
      const service = agent.ctx.reflect.get('rhoPlannerExecutor');
      const ranked = service.prioritize(rankCandidates, rankSpec, { geometryWeight: 1, secondaryWeight: 0, tertiaryWeight: 0 });
      assert.equal(ranked[0].id, 'geo-ok', 'Agent 作用域几何独占权重应选 geo-ok');
      agent.inject({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: 'RANK selected=' + ranked[0].id + ';composite=' + ranked[0].composite }],
        source: { kind: 'user' },
      });
    },
    after(agent, { requests }) {
      const service = agent.ctx.reflect.get('rhoPlannerExecutor');
      const ranked = service.prioritize(rankCandidates, rankSpec, { geometryWeight: 1, secondaryWeight: 0, tertiaryWeight: 0 });
      assert.equal(ranked[0].id, 'geo-ok', '复核几何独占权重排序应确定复现');
      const text = textOf(requests[0]);
      assert.ok(text.includes('RANK selected=geo-ok'), '模型请求必须包含按几何权重选中的候选，实际缺少 RANK');
      assert.ok(!text.includes('RANK selected=struct-ok'), '几何独占权重不得选中 struct-ok');
    },
  });
  assert.ok(geometryTask.requests.length === 1, '几何独占权重阶段必须只消费一个真实模型请求');
}