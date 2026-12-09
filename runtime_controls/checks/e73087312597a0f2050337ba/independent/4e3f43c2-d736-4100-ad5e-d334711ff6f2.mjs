// LOCKED: false
// 独立验收：MEDEA 四阶段确定性编排（计划 → 上下文验证 → 完整性验证/有界修订 → 执行门控 → 共识/弃权）
// 以及它在真实 DSH Profile 中与原生 ReAct Agent 的接入。
//
// 约束（本文件是冻结的验收契约，修复实现必须满足）：
//  * runtimeCheck 只通过真实宿主读取插件注册的编排服务（ctx.reflect.get）和真实系统提示
//    （ctx.systemPrompt.assemble），不导入插件源码、不复制插件自带单元测试。
//  * integrationCheck 使用宿主 runTask 驱动真实 Agent 回合。检查自己绝不调用
//    advanceStage/requestRevision 等状态推进入口：管线状态必须由真实执行驱动。
//  * 真实 bash 工具契约：参数必须同时提供 description 与 command；非零退出码以正文
//    "[exit code: N]" 报告，属于正常工具结果（isError=false），组件必须自行识别失败。
//  * 冻结的模型可见契约：编排提示段渲染出 "Pipeline stage: <stage>" 与
//    "Revisions used: <used>/<max>"；阶段与修订数变化必须进入下一步真实模型请求。

const SERVICE_NAMES = ['medeaOrchestratorPipeline', 'medeaOrchestrator'];
const REQUIRED_OPS = [
  'getState',
  'advanceStage',
  'requestRevision',
  'buildPromptSection',
  'draftPlan',
  'verifyContext',
  'verifyIntegrity',
  'runPreExecutionCheck',
  'evaluatePostExecution',
  'weightedVote',
  'reachConsensus',
  'runDebate',
];
const STAGES = ['idle', 'plan', 'context', 'integrity', 'execute', 'consensus', 'done', 'blocked'];
const CRITERIA = ['clarity', 'toolUseFidelity', 'parameterPrecision', 'hallucinationRisk', 'logicalCoherence'];

const TOOLS = [
  {name: 'loadEmbeddings', requiredParams: ['cellType'], alternatives: ['loadFallbackEmbeddings']},
  {name: 'retrieveTargets', requiredParams: ['disease']},
  {name: 'enrichPathways', requiredParams: ['genes']},
];
const GOOD_PLAN = {
  objective: 'nominate therapeutic targets for hepatoblastoma',
  steps: [
    {objective: 'load hepatoblastoma cell embeddings', tool: 'loadEmbeddings', params: {cellType: 'hepatocyte'}},
    {objective: 'retrieve verified target genes', tool: 'retrieveTargets', params: {disease: 'hepatoblastoma'}},
  ],
};

/** 真实宿主服务入口：只按插件声明的前缀读取，不回退到自造对象。 */
function resolveService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx 必须是真实 DSH 上下文');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '宿主必须提供 ctx.reflect.get 读取已注册服务');
  for (const name of SERVICE_NAMES) {
    let value;
    try { value = ctx.reflect.get(name); } catch (error) { value = undefined; }
    if (value && typeof value === 'object') {
      for (const op of REQUIRED_OPS) {
        assert.equal(typeof value[op], 'function', '编排服务必须提供真实入口 ' + op + '()');
      }
      return value;
    }
  }
  assert.ok(false, '插件必须在真实宿主中注册编排服务（候选名：' + SERVICE_NAMES.join('、') + '）');
}

function mustThrow(assert, fn, pattern, message) {
  let error;
  try { fn(); } catch (caught) { error = caught; }
  assert.ok(error, message + '（必须抛出错误）');
  assert.match(String(error && error.message ? error.message : error), pattern, message);
}

function closeNumber(assert, actual, expected, label) {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-9,
    label + ': 期望 ' + expected + '，实际 ' + actual);
}

/** 只读取 messages[].content 的文本块，不递归收集整个对象。 */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
  }
  return text;
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map(message => contentText(message && message.content)).join('\n');
}

function findPipelineSection(assembled) {
  const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  return sections.find(section => section && typeof section.name === 'string' && /medea/i.test(section.name))
    || sections.find(section => section && typeof section.text === 'string' && /Pipeline stage:/i.test(section.text))
    || null;
}

function pipelineStageOf(text) {
  const match = /Pipeline stage:\s*([a-z]+)/i.exec(String(text || ''));
  return match ? match[1] : null;
}

function revisionUsageOf(text) {
  const match = /Revisions used:\s*(\d+)\s*\/\s*(\d+)/i.exec(String(text || ''));
  return match ? {used: Number(match[1]), max: Number(match[2])} : null;
}

function assistantText(event) {
  const message = event && event.data && event.data.message;
  return contentText(message && message.content);
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'runtimeCheck 需要真实 Entry 身份');
  assert.equal(role, 'orchestration', '本 Entry 的 harness 角色必须是 orchestration');
  const service = resolveService(ctx, assert);

  // ---- 初始状态与真实系统提示 ----
  const initial = service.getState();
  assert.ok(initial && typeof initial === 'object', 'getState 必须返回真实状态对象');
  assert.equal(initial.stage, 'idle', '全新 Profile 中管线必须从 idle 阶段开始');
  assert.equal(initial.revisions, 0, '初始修订计数必须为 0');
  assert.ok(Number.isInteger(initial.maxRevisions) && initial.maxRevisions >= 0, '修订预算必须是非负整数');

  let assembled = await ctx.systemPrompt.assemble({});
  let section = findPipelineSection(assembled);
  assert.ok(section, '真实系统提示必须包含插件注册的编排提示段');
  assert.equal(typeof section.text, 'string', '编排提示段正文必须解析为字符串');
  assert.ok(section.text.includes('Pipeline stage: idle'), '编排提示段必须反映真实初始阶段 idle');
  const pipelineSectionCount = (assembled.sections || []).filter(candidate =>
    candidate && typeof candidate.text === 'string' && /Pipeline stage:/i.test(candidate.text)).length;
  assert.equal(pipelineSectionCount, 1, '编排提示段只能注册一次，不得在真实提示中重复');
  const initialPromptText = section.text;

  // ---- 计划起草：输入决定步骤与参数占位 ----
  const drafted = service.draftPlan('nominate therapeutic targets for hepatoblastoma', TOOLS,
    {tools: ['loadEmbeddings', 'enrichPathways']});
  assert.equal(drafted.objective, 'nominate therapeutic targets for hepatoblastoma');
  assert.equal(drafted.steps.length, 2, '计划起草必须为每个所选工具生成一个步骤');
  assert.equal(drafted.steps[0].tool, 'loadEmbeddings');
  assert.equal(drafted.steps[1].tool, 'enrichPathways');
  assert.deepEqual(drafted.steps[0].params, {cellType: null}, '工具元数据必须决定步骤的必填参数占位');
  assert.deepEqual(drafted.steps[1].params, {genes: null}, '工具元数据必须决定步骤的必填参数占位');
  mustThrow(assert, () => service.draftPlan('nominate targets', TOOLS, {tools: ['ghostTool']}),
    /unknown tool|not in the registry/i, '未知工具不得被起草进计划');
  mustThrow(assert, () => service.draftPlan('nominate targets', TOOLS, {tools: []}),
    /at least one/i, '空工具列表不得起草出可执行计划');

  // ---- 上下文验证：缺失参数与未知工具 ----
  const brokenPlan = {
    objective: 'verify context for hepatoblastoma',
    steps: [
      {objective: 'load cell embeddings', tool: 'loadEmbeddings', params: {}},
      {objective: 'fetch targets', tool: 'ghostTool', params: {}},
    ],
  };
  const contextReport = service.verifyContext(brokenPlan, TOOLS);
  assert.equal(contextReport.ok, false, '缺失参数与未知工具必须使上下文验证失败');
  assert.ok(Array.isArray(contextReport.issues) && contextReport.issues.length === 2,
    '上下文验证必须报告恰好两个问题');
  const missingIssue = contextReport.issues[0];
  assert.equal(missingIssue.kind, 'missing-params');
  assert.equal(missingIssue.step, 0);
  assert.equal(missingIssue.tool, 'loadEmbeddings');
  assert.match(missingIssue.message, /cellType/, '缺失参数问题必须点名具体参数');
  assert.deepEqual(missingIssue.suggestions, ['loadFallbackEmbeddings'], '工具声明的替代方案必须进入建议');
  const unknownIssue = contextReport.issues[1];
  assert.equal(unknownIssue.kind, 'unknown-tool');
  assert.equal(unknownIssue.tool, 'ghostTool');
  assert.deepEqual(unknownIssue.suggestions, [], '未知工具不得伪造替代建议');
  assert.equal(service.verifyContext(GOOD_PLAN, TOOLS).ok, true, '完整参数计划必须通过上下文验证');
  assert.equal(service.verifyContext(GOOD_PLAN, TOOLS).issues.length, 0);
  const blankParamPlan = {
    objective: 'verify blank required parameter',
    steps: [{objective: 'retrieve targets', tool: 'retrieveTargets', params: {disease: '   '}}],
  };
  assert.equal(service.verifyContext(blankParamPlan, TOOLS).ok, false, '空白必填参数必须视为缺失');

  // ---- 完整性评分：五项准则与修订请求 ----
  const integrity = service.verifyIntegrity(GOOD_PLAN, TOOLS);
  assert.equal(integrity.ok, true, '完整计划必须通过完整性验证');
  assert.equal(integrity.revisionRequest, null, '通过完整性验证时不得请求修订');
  for (const criterion of CRITERIA) {
    assert.ok(integrity.criteria && integrity.criteria[criterion], '完整性报告必须包含准则 ' + criterion);
    assert.equal(integrity.criteria[criterion].pass, true, '完整计划必须通过准则 ' + criterion);
    assert.ok(Array.isArray(integrity.criteria[criterion].notes), '准则 ' + criterion + ' 必须记录说明');
  }
  const badIntegrity = service.verifyIntegrity({
    objective: 'targets',
    steps: [
      {objective: 'fetch targets', tool: 'retrieveTargets', params: {}},
      {objective: 'use an unregistered tool', tool: 'ghostTool', params: {}},
    ],
  }, TOOLS);
  assert.equal(badIntegrity.ok, false, '过短目标、缺失参数与未知工具必须使完整性验证失败');
  assert.ok(badIntegrity.revisionRequest && Array.isArray(badIntegrity.revisionRequest.failedCriteria),
    '完整性失败必须生成修订请求');
  for (const criterion of ['clarity', 'toolUseFidelity', 'parameterPrecision', 'hallucinationRisk']) {
    assert.ok(badIntegrity.revisionRequest.failedCriteria.includes(criterion),
      '未达标准则必须列入修订请求: ' + criterion);
  }
  assert.match(String(badIntegrity.revisionRequest.message), /integrity|criteria|failed/i,
    '修订请求必须说明失败原因');

  // ---- 执行门控：执行前校验 / 执行后质量判定 ----
  const passingStep = GOOD_PLAN.steps[1];
  const preOk = service.runPreExecutionCheck(passingStep, TOOLS);
  assert.equal(preOk.ok, true, '参数完整的步骤必须通过执行前校验');
  assert.equal(preOk.reason, null, '通过执行前校验时不得给出拒绝理由');
  const preMissing = service.runPreExecutionCheck(
    {objective: 'fetch targets', tool: 'retrieveTargets', params: {}}, TOOLS);
  assert.equal(preMissing.ok, false, '缺失参数的步骤必须被阻止执行');
  assert.match(String(preMissing.reason), /disease/, '拒绝理由必须点名缺失参数');
  const preUnknown = service.runPreExecutionCheck(
    {objective: 'call unknown tool', tool: 'ghostTool', params: {}}, TOOLS);
  assert.equal(preUnknown.ok, false, '未知工具必须被阻止执行');
  assert.match(String(preUnknown.reason), /unknown tool/i, '拒绝理由必须说明未知工具');

  const verdictError = service.evaluatePostExecution(passingStep, {error: 'timeout after 600s'});
  assert.equal(verdictError.ok, false, '有执行错误的结果必须判定为失败');
  assert.ok(verdictError.reasons.length >= 1, '失败判定必须给出理由');
  assert.match(verdictError.reasons.join(' '), /timeout/i, '失败理由必须保留执行错误信息');
  const verdictBlank = service.evaluatePostExecution(passingStep, {output: '   '});
  assert.equal(verdictBlank.ok, false, '空白输出必须判定为无信息量');
  assert.match(verdictBlank.reasons.join(' '), /informative|empty|short|output/i,
    '空白输出必须说明无信息量原因');
  const verdictShort = service.evaluatePostExecution(passingStep, {output: 'AB'}, {minOutputLength: 8});
  assert.equal(verdictShort.ok, false, '低于最小输出长度的结果必须判定为失败');
  const verdictGood = service.evaluatePostExecution(passingStep, {output: 'targets: TUBB, MTHFS'});
  assert.equal(verdictGood.ok, true, '有信息量的正常输出必须判定为通过');
  assert.equal(verdictGood.reasons.length, 0, '通过判定不得附带失败理由');
  assert.equal(verdictGood.step, 0, '执行后判定必须回显规范化的步骤索引');
  assert.equal(verdictGood.tool, 'retrieveTargets');

  // ---- 置信度加权投票：独立复算权重与占比 ----
  const vote = service.weightedVote([
    {source: 'analysis', text: 'analysis supports target A', confidence: 0.6},
    {source: 'literature', text: 'literature supports target A', confidence: 0.3},
    {source: 'analysis', text: 'analysis also supports target B', confidence: 0.2},
    {source: 'backbone', text: 'backbone prior supports target A', confidence: 0.1},
  ]);
  assert.equal(vote.ranked.length, 3, '投票必须按来源合并');
  assert.deepEqual(vote.ranked.map(row => row.source), ['analysis', 'literature', 'backbone'],
    '投票必须按合并权重降序排列');
  closeNumber(assert, vote.ranked[0].weight, 0.8, 'analysis 合并权重');
  closeNumber(assert, vote.ranked[1].weight, 0.3, 'literature 合并权重');
  closeNumber(assert, vote.ranked[2].weight, 0.1, 'backbone 合并权重');
  closeNumber(assert, vote.totalWeight, 1.2, '总权重');
  closeNumber(assert, vote.ranked[0].share, 0.8 / 1.2, 'analysis 占比');
  closeNumber(assert, vote.ranked[1].share, 0.3 / 1.2, 'literature 占比');
  closeNumber(assert, vote.ranked[2].share, 0.1 / 1.2, 'backbone 占比');
  closeNumber(assert, vote.ranked.reduce((sum, row) => sum + row.share, 0), 1, '占比之和');
  mustThrow(assert, () => service.weightedVote([{source: 'analysis', text: 'x', confidence: 1.5}]),
    /confidence|\[0, 1\]/i, '超出 [0,1] 的置信度必须被拒绝');

  // ---- 共识与有界辩论 ----
  const majority = service.reachConsensus([
    {source: 'analysis', text: 'analysis evidence', confidence: 0.9},
    {source: 'literature', text: 'literature evidence', confidence: 0.1},
  ], {threshold: 0.5});
  assert.equal(majority.consensus, true, '最高占比达到阈值必须宣布共识');
  assert.equal(majority.winner, 'analysis');
  assert.equal(majority.abstain, false);
  const split = service.reachConsensus([
    {source: 'analysis', text: 'analysis evidence', confidence: 0.4},
    {source: 'literature', text: 'literature evidence', confidence: 0.3},
    {source: 'backbone', text: 'backbone evidence', confidence: 0.3},
  ], {threshold: 0.5});
  assert.equal(split.consensus, false, '最高占比低于阈值时不得宣布共识');
  assert.equal(split.winner, null);
  assert.equal(split.abstain, true, '低于阈值必须按校准弃权处理');
  const noEvidence = service.reachConsensus([
    {source: 'analysis', text: 'analysis evidence', confidence: 0},
    {source: 'literature', text: 'literature evidence', confidence: 0},
  ]);
  assert.equal(noEvidence.abstain, true, '全部置信度为 0 时必须弃权');
  mustThrow(assert, () => service.reachConsensus([
    {source: 'analysis', text: 'analysis evidence', confidence: 0.5},
  ], {threshold: 1.5}), /threshold|\[0, 1\]/i, '非法阈值必须被拒绝');

  const preConsensusDebate = service.runDebate([
    {source: 'analysis', text: 'analysis evidence', confidence: 0.9},
    {source: 'literature', text: 'literature evidence', confidence: 0.1},
  ], {threshold: 0.5, maxRounds: 2});
  assert.equal(preConsensusDebate.rounds, 0, '首轮已达成共识时不得继续辩论');
  assert.equal(preConsensusDebate.consensus, true);
  assert.equal(preConsensusDebate.winner, 'analysis');

  const debateInputs = [
    {source: 'analysis', text: 'analysis evidence', confidence: 0.4},
    {source: 'literature', text: 'literature evidence', confidence: 0.4},
    {source: 'backbone', text: 'backbone evidence', confidence: 0.2},
  ];
  const boundedDebate = service.runDebate(debateInputs, {threshold: 0.99, maxRounds: 1});
  assert.equal(boundedDebate.rounds, 1, '未达成共识且预算为 1 时必须恰好执行 1 轮辩论');
  assert.equal(boundedDebate.consensus, false);
  assert.equal(boundedDebate.abstain, true);
  assert.equal(boundedDebate.arguments.length, 3, '辩论不得丢弃参与论据');
  for (const argument of boundedDebate.arguments) {
    assert.ok(argument.confidence >= 0 && argument.confidence <= 1, '辩论后置信度必须仍在 [0,1]');
  }
  assert.deepEqual(debateInputs.map(argument => argument.confidence), [0.4, 0.4, 0.2],
    '有界辩论不得原地修改调用方输入');
  const zeroRoundDebate = service.runDebate(debateInputs, {threshold: 0.9, maxRounds: 0});
  assert.equal(zeroRoundDebate.rounds, 0, '轮次预算为 0 时不得发起辩论');
  assert.equal(zeroRoundDebate.consensus, false);
  mustThrow(assert, () => service.runDebate(debateInputs, {maxRounds: -1}),
    /non-negative/i, '负轮次预算必须被拒绝');
  mustThrow(assert, () => service.advanceStage('bogus'), /unknown stage/i, '未知阶段必须被拒绝');

  // ---- 状态机必须真正记录决定（不能丢弃返回值） ----
  service.advanceStage('context');
  let state = service.getState();
  assert.equal(state.stage, 'context', 'advanceStage 必须写入可读取的管线状态，而不是丢弃返回值');
  assembled = await ctx.systemPrompt.assemble({});
  section = findPipelineSection(assembled);
  assert.ok(section, '阶段推进后真实系统提示仍必须包含编排提示段');
  assert.ok(section.text.includes('Pipeline stage: context'), '提示段必须反映推进后的阶段');
  assert.notEqual(section.text, initialPromptText, '阶段变化必须改变模型可见提示');

  const maxRevisions = state.maxRevisions;
  const revisionsBefore = state.revisions;
  service.requestRevision({failedCriteria: ['clarity'], message: 'plan clarity is insufficient'});
  state = service.getState();
  if (maxRevisions > 0) {
    assert.equal(state.stage, 'plan', '修订请求必须把管线退回计划阶段');
    assert.equal(state.revisions, revisionsBefore + 1, '修订请求必须消耗一个有界预算单位');
  } else {
    assert.equal(state.stage, 'blocked', '零预算时修订请求必须立即阻塞');
  }

  let guard = 0;
  while (service.getState().stage !== 'blocked' && guard < maxRevisions + 3) {
    service.requestRevision({failedCriteria: ['logicalCoherence'], message: 'revision requested by acceptance check'});
    guard += 1;
  }
  state = service.getState();
  assert.equal(state.stage, 'blocked', '修订预算耗尽后管线必须进入 blocked 阶段');
  assert.ok(state.revisions <= state.maxRevisions, '管线使用的修订数不得超过预算');
  const blockedRevisions = state.revisions;
  service.requestRevision({failedCriteria: ['clarity'], message: 'extra revision after exhaustion'});
  const afterExtraRevision = service.getState();
  assert.equal(afterExtraRevision.stage, 'blocked', '预算耗尽后必须保持 blocked');
  assert.equal(afterExtraRevision.revisions, blockedRevisions, '预算耗尽后不得继续消耗修订数');
  assembled = await ctx.systemPrompt.assemble({});
  section = findPipelineSection(assembled);
  assert.ok(section, '阻塞后真实系统提示仍必须包含编排提示段');
  assert.match(section.text, /blocked/i, '预算耗尽的终止决定必须进入模型可见提示');
  assert.ok(String(service.buildPromptSection()).includes('Pipeline stage: blocked'),
    'buildPromptSection 必须从真实状态渲染终止决定');
}

/** 真实 bash 工具调用：成功与失败两个方向都会经过原生工具注册表。 */
const BASH_OK = {description: 'Print the MEDEA integration marker', command: "printf 'MEDEA-INTEGRATION-MARKER\\n'"};
const BASH_FAIL = {description: 'Run a command that exits with code 7', command: 'exit 7'};

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck 需要真实 DSH 上下文');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'integrationCheck 需要真实 Entry 身份');
  assert.equal(role, 'orchestration', '本 Entry 的 harness 角色必须是 orchestration');
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要宿主 runTask 帮助函数');
  const service = resolveService(ctx, assert);

  const initial = service.getState();
  assert.equal(initial.stage, 'idle', '集成检查必须在全新 Profile 中从 idle 阶段开始');
  assert.equal(initial.revisions, 0, '集成检查开始前不得有修订记录');

  // 回合 A：真实成功执行必须自动驱动管线，并进入下一步模型请求。
  const turnA = await runTask({
    prompt: 'MEDEA-INTEGRATION-A: 使用 bash 执行给定的标记命令，然后汇报执行结论。',
    responses: [
      {tool: 'bash', arguments: BASH_OK},
      '已记录执行结果。',
    ],
    before: (agent) => {
      assert.ok(agent && agent.session && typeof agent.session === 'object', '真实回合必须由原生 Agent 会话承载');
      assert.equal(typeof agent.followup, 'function', '原生 Agent 必须保留 followup 输入入口');
      assert.equal(typeof agent.cancel, 'function', '原生 Agent 必须保留 cancel 终止入口');
      const initial = service.getState();
      assert.ok(STAGES.includes(initial.stage), '回合开始前读取的阶段必须是声明阶段之一: ' + initial.stage);
      assert.notEqual(initial.stage, 'blocked', '全新 Profile 的首个回合不应以阻塞状态开始');
    },
    after: async (agent, {requests, events}) => {
      const state = service.getState();
      assert.notEqual(state.stage, 'idle', '真实 Agent 回合必须自行驱动管线阶段，而不是等待检查手动推进');
      assert.ok(STAGES.includes(state.stage), '管线阶段必须来自声明的状态机: ' + state.stage);
      assert.ok(JSON.stringify(state).includes('bash'), '管线状态必须记录真实执行过的工具');

      assert.equal(requests.length, 2, '成功执行回合必须产生工具调用请求与后续模型请求');
      const firstText = requestText(requests[0]);
      const secondText = requestText(requests[1]);
      assert.ok(firstText.includes('MEDEA-INTEGRATION-A'), '第一个模型请求必须携带真实任务输入');
      const firstStage = pipelineStageOf(firstText);
      const secondStage = pipelineStageOf(secondText);
      assert.ok(firstStage, '第一个模型请求必须包含编排阶段提示');
      assert.ok(secondStage, '工具结果后的模型请求必须包含编排阶段提示');
      assert.notEqual(secondStage, 'idle', '工具执行后模型看到的阶段不得仍为 idle');
      assert.notEqual(secondStage, firstStage, '真实工具执行必须在本回合内改变模型可见的管线阶段');

      const toolResult = events.find(event => event.type === 'tool/result');
      assert.ok(toolResult, '真实 Agent 回合必须记录 tool/result 事件');
      assert.notEqual(toolResult.data.message.isError, true, '成功命令不得被报告为工具错误');
      assert.match(contentText(toolResult.data.message.content), /MEDEA-INTEGRATION-MARKER/,
        '真实 bash 输出必须进入会话事件');
      const assistant = events.findLast(event => event.type === 'assistant/message');
      assert.ok(assistant, '真实回合必须记录最终 assistant 消息');
      assert.equal(assistantText(assistant), '已记录执行结果。', '原生循环必须使用确定性最终响应结束回合');

      const assembled = await ctx.systemPrompt.assemble({});
      const section = findPipelineSection(assembled);
      assert.ok(section && section.text.includes('Pipeline stage: ' + state.stage),
        '真实现状必须持续出现在系统提示中: ' + state.stage);
    },
  });
  assert.ok(Array.isArray(turnA.requests) && turnA.requests.length > 0);

  // 回合 B：真实失败执行必须被识别，并把有界修订决定送进下一步模型请求。
  const beforeFailure = service.getState();
  const turnB = await runTask({
    prompt: 'MEDEA-INTEGRATION-B: 使用 bash 执行给定的失败命令，然后汇报处理决定。',
    responses: [
      {tool: 'bash', arguments: BASH_FAIL},
      '已记录失败并请求修订。',
    ],
    before: (agent) => {
      assert.equal(typeof agent.followup, 'function', '原生 Agent 必须保留 followup 输入入口');
      assert.equal(typeof agent.cancel, 'function', '原生 Agent 必须保留 cancel 终止入口');
      assert.equal(service.getState().revisions, beforeFailure.revisions,
        '回合开始前检查不得改动修订计数');
    },
    after: async (agent, {requests, events}) => {
      const state = service.getState();
      assert.ok(state.revisions >= beforeFailure.revisions + 1,
        '真实失败执行必须触发有界修订决定，而不是把失败留给调用方手动处理');
      assert.ok(state.revisions <= state.maxRevisions, '修订决定不得超过预算');
      assert.match(JSON.stringify(state), /exit code:\s*7|exited with|failed|failure/i,
        '管线状态必须记录真实执行失败或有界修订决定');

      assert.equal(requests.length, 2, '失败执行回合必须产生工具调用请求与后续模型请求');
      const firstText = requestText(requests[0]);
      const secondText = requestText(requests[1]);
      const before = revisionUsageOf(firstText);
      const after = revisionUsageOf(secondText);
      assert.ok(before, '失败回合的第一个模型请求必须包含修订预算提示');
      assert.ok(after, '失败回合的后续模型请求必须包含修订预算提示');
      assert.ok(after.used > before.used,
        '修订决定必须在本回合内改变模型下一步看到的修订计数: ' + before.used + ' -> ' + after.used);
      assert.equal(after.max, state.maxRevisions, '模型可见的修订上限必须等于真实预算');

      const toolResult = events.find(event => event.type === 'tool/result');
      assert.ok(toolResult, '失败命令必须产生真实 tool/result 事件');
      assert.notEqual(toolResult.data.message.isError, true,
        '非零退出码按真实 bash 契约以正文报告，不是工具错误');
      assert.match(contentText(toolResult.data.message.content), /exit code[: ]+7/i,
        '真实失败命令必须以 exit code 7 报告');
      const assistant = events.findLast(event => event.type === 'assistant/message');
      assert.ok(assistant && assistantText(assistant) === '已记录失败并请求修订。');
    },
  });
  assert.ok(Array.isArray(turnB.requests) && turnB.requests.length > 0);

  // 回合 C：在同一真实回合内连续执行失败命令，直到有界修订预算耗尽。
  // 终止决定（blocked）必须出现在该回合后续的真实模型请求中，而不是等调用方再来一回合；
  // 这样不依赖“修订预算跨回合保留还是按计划重置”的实现选择。
  const cStart = service.getState();
  const maxRevisions = cStart.maxRevisions;
  let blockedRequests = null;
  if (cStart.stage === 'blocked') {
    assert.ok(cStart.revisions >= maxRevisions, '已阻塞状态必须已耗尽修订预算');
    blockedRequests = turnB.requests;
    assert.match(requestText(turnB.requests[turnB.requests.length - 1]), /Pipeline stage:\s*blocked/i,
      '预算耗尽后阻塞状态必须出现在真实模型请求中');
  } else {
    const responses = [];
    for (let i = 0; i < maxRevisions + 1; i += 1) {
      responses.push({tool: 'bash', arguments: BASH_FAIL});
    }
    responses.push('已按预算汇报。');
    const turnC = await runTask({
      prompt: 'MEDEA-INTEGRATION-C: 连续执行失败命令，直到有界修订预算耗尽，然后汇报终止决定。',
      responses,
      before: (agent) => {
        assert.equal(typeof agent.followup, 'function', '原生 Agent 的 followup 入口必须保留');
        const state = service.getState();
        assert.ok(state.revisions < state.maxRevisions, '进入耗尽回合前预算不得已耗尽');
        assert.notEqual(state.stage, 'blocked', '预算未耗尽前不得提前阻塞');
      },
      after: async (agent, {requests, events}) => {
        const state = service.getState();
        assert.equal(state.stage, 'blocked', '真实失败执行耗尽修订预算后管线必须阻塞');
        assert.equal(state.revisions, state.maxRevisions, '阻塞时修订数必须恰好等于预算');
        assert.ok(requests.length >= 3, '耗尽回合必须产生多次真实模型请求');

        const failures = events.filter(event => event.type === 'tool/result');
        assert.ok(failures.length >= 2, '必须观察到多次真实失败命令');
        for (const failure of failures) {
          assert.notEqual(failure.data.message.isError, true,
            '非零退出码按真实 bash 契约以正文报告，不是工具错误');
          assert.match(contentText(failure.data.message.content), /exit code[: ]+7/i,
            '失败命令必须以 exit code 7 报告');
        }

        const usage = requests.map(request => revisionUsageOf(requestText(request)));
        assert.ok(usage.every(Boolean), '每个模型请求都必须携带修订预算提示');
        assert.ok(usage.every((entry, i) => i === 0 || entry.used >= usage[i - 1].used),
          '修订数在同一回合内必须单调不减');
        assert.equal(usage[usage.length - 1].used, maxRevisions, '收尾请求必须显示预算已耗尽');

        const blockedIndex = requests.findIndex(request => /Pipeline stage:\s*blocked/i.test(requestText(request)));
        assert.ok(blockedIndex >= 1, '阻塞决定必须出现在真实失败执行之后的请求中');
        assert.ok(requests.slice(blockedIndex).every(request => /Pipeline stage:\s*blocked/i.test(requestText(request))),
          '预算耗尽后的每个模型请求都必须保持 blocked 可见');
        assert.equal(assistantText(events.findLast(event => event.type === 'assistant/message')), '已按预算汇报。');
        blockedRequests = requests;
      },
    });
    assert.ok(Array.isArray(turnC.requests) && turnC.requests.length > 0);
  }
  const finalState = service.getState();
  assert.equal(finalState.stage, 'blocked', '真实失败执行耗尽修订预算后管线必须阻塞');
  assert.equal(finalState.revisions, finalState.maxRevisions, '阻塞时修订数必须等于预算');
  assert.ok(blockedRequests && blockedRequests.length > 0, '阻塞决定必须出现在真实模型请求中');
  assert.match(String(service.buildPromptSection()), /blocked/i, '阻塞状态必须持续被渲染到模型提示');
}
