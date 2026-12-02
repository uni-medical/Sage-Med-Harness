// LOCKED: false
/**
 * 独立验收：CellVoyager evaluationFeedback 机制（CellBench 评测协议的确定性计算）
 * 与真实 DSH 接入契约。
 *
 * 接入形式：扩展服务（ctx.provide('cellvoyagerEvalService')）+ ctx.on('session/event')
 * 观察真实会话；保留原生 Agent，不替换 agent-loop。本文件不导入生成测试，不构造假 ctx。
 */

const SERVICE_NAME = 'cellvoyagerEvalService';

function getService(ctx, assert) {
  let service;
  try {
    service = ctx[SERVICE_NAME];
  } catch (error) {
    service = undefined;
  }
  if (!service && typeof ctx.get === 'function') {
    try {
      service = ctx.get(SERVICE_NAME);
    } catch (error) {
      service = undefined;
    }
  }
  assert.ok(
    service && typeof service === 'object',
    'evaluationFeedback entry must provide ' + SERVICE_NAME + ' on the real DSH context'
  );
  for (const method of ['eventCount', 'countsFor', 'sessionIds', 'scoreProposals', 'judgeAgreement', 'rubric', 'feedbackDelta', 'match', 'normalize']) {
    assert.equal(typeof service[method], 'function', SERVICE_NAME + ' is missing required method ' + method);
  }
  return service;
}

function approx(assert, actual, expected, label) {
  assert.equal(typeof actual, 'number', label + ' must be numeric, got ' + typeof actual);
  assert.ok(Math.abs(actual - expected) < 1e-9, label + ': expected ' + expected + ', got ' + actual);
}

async function append(session, type, data) {
  const result = session.append(type, data);
  if (result && typeof result.then === 'function') await result;
}

async function settle(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return predicate();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 数据：真实 DSH Profile 上下文；算法：以服务输入/输出变化和真实 session 事件投影验收机制。 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'evaluationFeedback', 'independent check targets the evaluationFeedback role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is supplied by the host');
  const service = getService(ctx, assert);

  // (1) 归一化文本匹配：大小写/标点/空白差异不得影响命中，无关分析不得命中。
  assert.equal(service.normalize('  Pseudotime   Trajectory, Inference! '), 'pseudotime trajectory inference');
  assert.equal(service.normalize('DEGs: CD8+ T cells'), 'degs cd8 t cells');
  assert.equal(service.normalize(''), '');
  assert.throws(() => service.normalize(42), /string/, 'normalize must reject non-string input');
  assert.throws(() => service.normalize(null), /string/, 'normalize must reject null');

  const groundTruth = [
    'pseudotime trajectory inference for nephron development',
    'differential expression of CD8 T cells',
  ];
  assert.equal(service.match('Pseudotime trajectory inference for nephron development', groundTruth).matched, true);
  assert.equal(service.match('differential expression of CD8 T cells', groundTruth).matched, true);
  assert.equal(service.match('spatial deconvolution of tumor microenvironment', groundTruth).matched, false);
  assert.throws(() => service.match('', groundTruth), /proposal/, 'empty proposal must be rejected');
  assert.throws(() => service.match('x', []), /groundTruth/, 'empty ground truth must be rejected');

  // (2) micro（按分析条目加权）/ macro（按论文等权）命中率，独立验算：
  // p1 3 条提议命中 2；p2 1 条命中 1；p3 1 条命中 0
  // micro = 3/5 = 0.6；macro = (2/3 + 1 + 0)/3 = 5/9
  const proposals = [
    {paperId: 'p1', text: 'pseudotime trajectory inference for nephron development'},
    {paperId: 'p1', text: 'cell type annotation'},
    {paperId: 'p1', text: 'spatial deconvolution of tumor microenvironment'},
    {paperId: 'p2', text: 'differential expression of CD8 T cells'},
    {paperId: 'p3', text: 'ligand receptor signaling analysis between stromal fibroblasts and endothelial cells'},
  ];
  const heldOut = {
    p1: ['pseudotime trajectory inference for nephron development', 'cell type annotation'],
    p2: ['differential expression of CD8 T cells'],
    p3: ['transcriptional noise analysis across cell types'],
  };
  const scored = service.scoreProposals(proposals, heldOut);
  approx(assert, scored.micro, 3 / 5, 'micro hit rate (matched proposals / proposals)');
  approx(assert, scored.macro, (2 / 3 + 1 + 0) / 3, 'macro hit rate (equal weight per paper)');
  assert.ok(scored.perPaper && typeof scored.perPaper === 'object', 'per-paper breakdown is required');
  assert.equal(scored.perPaper.p1.matched, 2, 'p1 matched proposals');
  assert.equal(scored.perPaper.p1.total, 3, 'p1 proposal total');
  assert.equal(scored.perPaper.p3.matched, 0, 'p3 miss must not be counted as a hit');
  assert.equal(scored.perPaper.p3.total, 1, 'p3 proposal total');

  const emptyScore = service.scoreProposals([], {});
  approx(assert, emptyScore.micro, 0, 'empty micro');
  approx(assert, emptyScore.macro, 0, 'empty macro');

  // 反例：某条提议只能命中它自己论文的留出分析，不能跨论文计为命中。
  const scoped = service.scoreProposals(
    [{paperId: 'a', text: 'differential expression of CD8 T cells'}],
    {a: ['pseudotime trajectory inference'], b: ['differential expression of CD8 T cells']}
  );
  approx(assert, scoped.micro, 0, 'proposals must be scored only against their own paper ground truth');
  approx(assert, scoped.macro, 0, 'cross-paper hit must not raise macro');

  // (3) judge 与人工标注一致率：10 条中 7 条一致；长度不匹配必须拒绝。
  const judge = ['yes', 'no', 'yes', 'yes', 'no', 'yes', 'no', 'yes', 'yes', 'no'];
  const human = ['yes', 'no', 'yes', 'no', 'no', 'yes', 'yes', 'yes', 'no', 'no'];
  approx(assert, service.judgeAgreement(judge, human), 0.7, 'judge/human agreement rate');
  approx(assert, service.judgeAgreement(['y', 'n', 'y'], ['y', 'n', 'y']), 1, 'perfect agreement');
  approx(assert, service.judgeAgreement([], []), 0, 'empty labeled subset');
  assert.throws(() => service.judgeAgreement(['y'], ['y', 'n']), /length/, 'label length mismatch must be rejected');

  // (4) rubric 聚合与校验（Appendix Figure 1 域：creativity 1-4，biologicalRelevance Yes/No，soundness Yes/Mostly/No，furtherExploration Yes/No）
  const aggregate = service.rubric([
    {creativity: 4, biologicalRelevance: 'Yes', soundness: 'Yes', furtherExploration: 'Yes'},
    {creativity: 2, biologicalRelevance: 'No', soundness: 'Mostly', furtherExploration: 'Yes'},
    {creativity: 3, biologicalRelevance: 'Yes', soundness: 'No', furtherExploration: 'No'},
  ]);
  assert.equal(aggregate.meanCreativity, 3, 'mean creativity of 4,2,3');
  assert.equal(aggregate.count, 3, 'aggregate count');
  assert.equal(aggregate.biologicalRelevanceYes, 2, 'biologicalRelevance Yes count');
  assert.equal(aggregate.furtherExplorationYes, 2, 'furtherExploration Yes count');
  assert.throws(
    () => service.rubric([{creativity: 5, biologicalRelevance: 'Maybe', soundness: 'Sometimes', furtherExploration: 'Perhaps'}]),
    /rubric|creativity|biological|soundness|further|invalid/i,
    'rubric aggregation must reject out-of-domain scores instead of averaging them'
  );

  // (5) 反馈回灌：修订前后评分配对，支持正负增量，soundness 变化单独标记。
  const improved = service.feedbackDelta({creativity: 2, soundness: 'Mostly'}, {creativity: 4, soundness: 'Yes'});
  assert.equal(improved.creativityDelta, 2, 'creativity improvement delta');
  assert.equal(improved.soundnessChanged, true, 'soundness change flag');
  const worsened = service.feedbackDelta({creativity: 3, soundness: 'No'}, {creativity: 2, soundness: 'No'});
  assert.equal(worsened.creativityDelta, -1, 'negative delta must not be clamped');
  assert.equal(worsened.soundnessChanged, false, 'unchanged soundness must be false');

  // (6) 真实会话事件投影：用 ctx.sessions.create + session.append 发送事件，由原生 session/event 发布。
  const baseline = service.eventCount();
  assert.ok(baseline >= 0, 'eventCount baseline is callable');
  const first = await ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}});
  assert.ok(first && typeof first.id === 'string' && first.id.length > 0, 'real session created');
  await append(first, 'step/start', {turn: 0, step: 0});
  await append(first, 'step/end', {turn: 0, step: 0});
  await append(first, 'step/start', {turn: 0, step: 1});
  await append(first, 'step/end', {turn: 0, step: 1});

  const second = await ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}});
  await append(second, 'step/start', {turn: 0, step: 0});

  await settle(() => {
    const a = service.countsFor(first.id);
    const b = service.countsFor(second.id);
    return a['step/start'] === 2 && a['step/end'] === 2 && b['step/start'] === 1;
  }, 3000);

  const firstCounts = service.countsFor(first.id);
  const secondCounts = service.countsFor(second.id);
  assert.equal(firstCounts['step/start'], 2, 'first real session: step/start counted twice, got ' + JSON.stringify(firstCounts));
  assert.equal(firstCounts['step/end'], 2, 'first real session: step/end counted twice, got ' + JSON.stringify(firstCounts));
  assert.equal(secondCounts['step/start'], 1, 'second real session counted independently, got ' + JSON.stringify(secondCounts));
  assert.equal(secondCounts['step/end'] || 0, 0, 'no cross-session leakage of step/end');
  assert.ok(service.eventCount() >= baseline + 5, 'eventCount must include all 5 appended events, got ' + service.eventCount());
  assert.ok(service.sessionIds().includes(first.id), 'first session id projected');
  assert.ok(service.sessionIds().includes(second.id), 'second session id projected');
}

/** 数据：另一个全新真实 DSH Profile 与确定性模型响应；算法：跑真实 Agent 回合，核对机制对该回合的记录与反馈。 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'evaluationFeedback', 'integration check targets the evaluationFeedback role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is supplied by the host');
  assert.equal(typeof runTask, 'function', 'integration check requires the host runTask helper');
  const service = getService(ctx, assert);
  const baseline = service.eventCount();
  const sessions = [];

  const proposal = 'Pseudotime trajectory inference for nephron development';
  const revised = 'Pseudobulk pseudotime trajectory inference by donor';
  const proposalTruth = {p1: [proposal]};
  const revisedTruth = {p1: [revised]};

  const first = await runTask({
    prompt: 'Propose exactly one single-cell analysis for a nephron development paper. Reply with one sentence, no code.',
    responses: [proposal],
    before(agent) {
      assert.ok(service.eventCount() >= baseline, 'real service is callable before the Agent turn');
      sessions.push(agent.id);
    },
    after(agent, {requests, events}) {
      assert.equal(requests.length, 1, 'one declared response must produce exactly one model request');
      assert.ok(JSON.stringify(requests[0].messages).includes('nephron development'), 'real prompt reached the model request');
      const types = events.map((event) => event.type);
      assert.ok(types.includes('turn/start') && types.includes('turn/end'), 'real Agent turn events observed');
      const counts = service.countsFor(agent.id);
      assert.equal(counts['turn/start'], 1, 'the evaluation service must record this real turn start, got ' + JSON.stringify(counts));
      assert.equal(counts['turn/end'], 1, 'the evaluation service must record this real turn end, got ' + JSON.stringify(counts));

      const hit = service.scoreProposals([{paperId: 'p1', text: proposal}], proposalTruth);
      assert.equal(hit.micro, 1, 'deterministic feedback for the real model output');
      assert.equal(hit.macro, 1, 'deterministic macro feedback for the real model output');
      const aggregate = service.rubric([{creativity: 4, biologicalRelevance: 'Yes', soundness: 'Yes', furtherExploration: 'Yes'}]);
      assert.equal(aggregate.meanCreativity, 4, 'rubric aggregation on the real evaluation');

      const agreement = service.judgeAgreement(['yes', 'no', 'yes'], ['yes', 'no', 'yes']);
      assert.equal(agreement, 1, 'judge agreement on the annotated subset');
      assert.equal(requests.length, 1, 'metric computation must not trigger extra model requests');
    },
  });

  const second = await runTask({
    prompt: 'Expert feedback: redo the analysis with pseudobulk by donor. Reply with one revised sentence, no code.',
    responses: [revised],
    before(agent) {
      assert.ok(service.sessionIds().includes(sessions[0]), 'first real task session stays recorded');
      sessions.push(agent.id);
    },
    after(agent, {requests, events}) {
      assert.equal(requests.length, 1, 'one declared response must produce exactly one model request');
      assert.ok(JSON.stringify(requests[0].messages).includes('pseudobulk by donor'), 'expert feedback reached the model request');
      const types = events.map((event) => event.type);
      assert.ok(types.includes('turn/start') && types.includes('turn/end'), 'second real Agent turn events observed');
      const counts = service.countsFor(agent.id);
      assert.equal(counts['turn/start'], 1, 'second real turn start recorded, got ' + JSON.stringify(counts));
      assert.equal(counts['turn/end'], 1, 'second real turn end recorded, got ' + JSON.stringify(counts));
      assert.equal(counts['step/start'] >= 1, true, 'second real turn steps recorded');

      const delta = service.feedbackDelta({creativity: 2, soundness: 'Mostly'}, {creativity: 3, soundness: 'Yes'});
      assert.equal(delta.creativityDelta, 1, 'feedback round improvement delta');
      assert.equal(delta.soundnessChanged, true, 'feedback round soundness change');
      const revisedScore = service.scoreProposals([{paperId: 'p1', text: revised}], revisedTruth);
      assert.equal(revisedScore.micro, 1, 'revised analysis scored against held-out ground truth');
    },
  });

  assert.ok(service.sessionIds().includes(sessions[0]) && service.sessionIds().includes(sessions[1]), 'both real task sessions recorded');
  assert.ok(service.eventCount() >= baseline + 4, 'eventCount grew across both real tasks');
  assert.equal(service.countsFor(sessions[0])['turn/start'], 1, 'first session bucket isolated from the second turn');
  assert.equal(service.countsFor(sessions[1])['turn/start'], 1, 'second session bucket isolated from the first turn');
  assert.equal(sessions[0] === sessions[1], false, 'each real task uses its own DSH session');
  assert.ok(first.requests.length === 1 && second.requests.length === 1, 'no auxiliary model calls were made by the mechanism');
}