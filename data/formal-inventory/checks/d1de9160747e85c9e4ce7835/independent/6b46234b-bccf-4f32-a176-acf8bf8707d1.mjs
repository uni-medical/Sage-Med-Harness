// LOCKED: false
/**
 * 独立验收：分诊多智能体评审的确定性评价/反馈服务。
 * 只通过当前 Profile 中真实注册的服务与真实 Agent 回合验证行为，不导入插件源码。
 */

const SERVICE_NAME = 'triageEvalFeedback';

function textBlocksOfMessage(message) {
  if (typeof message?.content === 'string') return [message.content];
  if (!Array.isArray(message?.content)) return [];
  return message.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text);
}

function countTypes(list) {
  const counts = Object.create(null);
  for (const item of list) counts[item.type] = (counts[item.type] ?? 0) + 1;
  return counts;
}

/** 数据：真实 DSH 服务与真实 Session；算法：逐项验证论文指标、讨论更新规则、消融排序与事件观察。 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'evaluationFeedback', 'runtimeCheck must run under the evaluationFeedback role');
  assert.equal(typeof entryId, 'string', 'entryId must be reported by the host');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', 'the plugin must actually register the triageEvalFeedback service');
  for (const method of ['computeDiscordance', 'decideUpdate', 'runDiscussionRound', 'ablationSweep', 'summarizeEvents', 'getEvents', 'getSummary', 'getConfig']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable by the host`);
  }

  const config = service.getConfig();
  assert.ok(Number.isFinite(config.minReasonQuality) && config.minReasonQuality >= 0 && config.minReasonQuality <= 1, 'minReasonQuality must be a probability');
  assert.ok(Number.isInteger(config.maxEvents) && config.maxEvents > 0, 'maxEvents must be a positive integer');

  // 1) 论文附录 D 的五个不一致指标：逐例计数并独立验算比例。
  const metrics = service.computeDiscordance([4, 1, 3, 5, 2], [2, 3, 3, 1, 4]);
  assert.equal(metrics.total, 5);
  assert.equal(metrics.misclassified, 4);
  assert.equal(metrics.undertriageCount, 2, 'predictions 4 vs 2 and 5 vs 1 are undertriage');
  assert.equal(metrics.overtriageCount, 2, 'predictions 1 vs 3 and 2 vs 4 are overtriage');
  assert.equal(metrics.significantUndertriageCount, 2, 'truth in {1,2} predicted as {3,4,5}');
  assert.equal(metrics.significantOvertriageCount, 1, 'truth in {2,3,4} predicted as 1');
  assert.equal(metrics.totalDiscordance, 0.8);
  assert.equal(metrics.undertriageRate, 0.4);
  assert.equal(metrics.overtriageRate, 0.4);
  assert.equal(metrics.significantUndertriageRate, 0.4);
  assert.equal(metrics.significantOvertriageRate, 0.2);

  // 同一真实服务在输入变化时输出必须变化：完美预测归零，边界标签不误计。
  const perfect = service.computeDiscordance([2, 3, 3, 1, 4], [2, 3, 3, 1, 4]);
  assert.equal(perfect.totalDiscordance, 0);
  assert.equal(perfect.significantUndertriageCount, 0);
  assert.equal(perfect.significantOvertriageCount, 0);
  const boundary = service.computeDiscordance([5, 1, 1], [1, 5, 2]);
  assert.equal(boundary.undertriageCount, 1);
  assert.equal(boundary.overtriageCount, 2);
  assert.equal(boundary.significantUndertriageCount, 1);
  assert.equal(boundary.significantOvertriageCount, 1, 'truth 5 predicted 1 is overtriage but not significant overtriage');
  const empty = service.computeDiscordance([], []);
  assert.equal(empty.total, 0);
  assert.equal(empty.totalDiscordance, null);
  assert.throws(() => service.computeDiscordance([0], [1]), TypeError, 'label 0 must be rejected');
  assert.throws(() => service.computeDiscordance([6], [1]), TypeError, 'label 6 must be rejected');
  assert.throws(() => service.computeDiscordance([2.5], [1]), TypeError, 'non-integer labels must be rejected');
  assert.throws(() => service.computeDiscordance([2], [2, 3]), TypeError, 'length mismatch must be rejected');

  // 2) 置信度/理由驱动的反馈规则：严格更高置信度 + 理由门槛。
  const adopt = service.decideUpdate({ownLabel: 3, ownConfidence: 0.6, ownReasonQuality: 0.7, peerLabel: 2, peerConfidence: 0.9, peerReasonQuality: 0.8});
  assert.equal(adopt.adopt, true);
  assert.equal(adopt.label, 2);
  assert.equal(adopt.confidence, 0.9);
  assert.ok(Math.abs(adopt.confidenceGain - 0.3) < 1e-9, 'confidence gain must be measured from the inputs');

  const tie = service.decideUpdate({ownLabel: 3, ownConfidence: 0.9, ownReasonQuality: 0.7, peerLabel: 2, peerConfidence: 0.9, peerReasonQuality: 0.9});
  assert.equal(tie.adopt, false, 'equal confidence keeps the own label');
  assert.equal(tie.label, 3);
  const lower = service.decideUpdate({ownLabel: 3, ownConfidence: 0.95, ownReasonQuality: 0.9, peerLabel: 2, peerConfidence: 0.9, peerReasonQuality: 0.9});
  assert.equal(lower.adopt, false, 'lower peer confidence keeps the own label');
  assert.equal(lower.label, 3);

  const gated = service.decideUpdate({ownLabel: 3, ownConfidence: 0.5, ownReasonQuality: 0.7, peerLabel: 2, peerConfidence: 0.95, peerReasonQuality: 0.2, minReasonQuality: 0.5});
  assert.equal(gated.reasonAccepted, false);
  assert.equal(gated.adopt, false, 'a peer reason below the gate must not change the label');
  assert.equal(gated.label, 3);

  // 阈值是真实参数：同一输入在不同门槛下给出不同采纳结果。
  const strict = service.decideUpdate({ownLabel: 3, ownConfidence: 0.5, ownReasonQuality: 0.7, peerLabel: 2, peerConfidence: 0.9, peerReasonQuality: 0.7, minReasonQuality: 0.9});
  assert.equal(strict.adopt, false);
  const loose = service.decideUpdate({ownLabel: 3, ownConfidence: 0.5, ownReasonQuality: 0.7, peerLabel: 2, peerConfidence: 0.9, peerReasonQuality: 0.7, minReasonQuality: 0.6});
  assert.equal(loose.adopt, true);
  assert.equal(loose.label, 2);

  // 3) 一轮讨论：每个智能体采纳可采纳同伴中置信度最高的标签。
  const states = [
    {id: 'doctor-a', label: 3, confidence: 0.5, reasonQuality: 0.8},
    {id: 'doctor-b', label: 2, confidence: 0.9, reasonQuality: 0.9},
    {id: 'doctor-c', label: 4, confidence: 0.7, reasonQuality: 0.9},
  ];
  const round = service.runDiscussionRound(states);
  assert.equal(round.decisions.length, 3);
  assert.deepEqual(round.states.map((s) => s.label), [2, 2, 2]);
  const aDecision = round.decisions.find((d) => d.agentId === 'doctor-a');
  assert.equal(aDecision.adoptedFrom, 'doctor-b');
  assert.equal(aDecision.label, 2);
  const bDecision = round.decisions.find((d) => d.agentId === 'doctor-b');
  assert.equal(bDecision.adoptedFrom, null, 'the most confident agent keeps its label');
  const repeated = service.runDiscussionRound(states);
  assert.deepEqual(repeated.states, round.states, 'a discussion round must be deterministic');
  assert.throws(() => service.runDiscussionRound([
    {id: 'dup', label: 1, confidence: 0.5, reasonQuality: 0.5},
    {id: 'dup', label: 2, confidence: 0.5, reasonQuality: 0.5},
  ]), TypeError, 'duplicate agent ids must be rejected');

  // 4) 消融扫描：按真实指标排序并保留每个配置的指标。
  const truths = [1, 2, 3, 4, 5];
  const sweep = service.ablationSweep([
    {name: 'two-agent', agentCount: 2, knowledgeSource: 'none', predictions: [1, 2, 3, 4, 5]},
    {name: 'four-agent', agentCount: 4, knowledgeSource: 'esi-handbook', predictions: [1, 2, 3, 4, 5]},
    {name: 'six-agent', agentCount: 6, knowledgeSource: 'pubmed', predictions: [1, 2, 2, 4, 5]},
  ], truths);
  assert.equal(sweep.results.length, 3);
  assert.equal(sweep.results[2].knowledgeSource, 'pubmed', 'config metadata must be preserved');
  assert.equal(sweep.results[2].metrics.totalDiscordance, 0.2);
  assert.equal(sweep.best.name, 'two-agent', 'equal discordance is broken by fewer agents');
  const rankedAgain = service.ablationSweep([
    {name: 'two-agent', agentCount: 2, predictions: [4, 2, 3, 4, 5]},
    {name: 'four-agent', agentCount: 4, predictions: [1, 2, 3, 4, 5]},
  ], truths);
  assert.equal(rankedAgain.best.name, 'four-agent', 'a better prediction set must win the sweep');
  assert.throws(() => service.ablationSweep([], truths), TypeError, 'empty sweeps must be rejected');

  // 5) 真实 Session 事件观察：插件必须真的挂在 session/event 上，而不只是暴露函数。
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}});
  assert.ok(session && typeof session.id === 'string', 'a real session must be creatable');
  const before = service.getSummary().total;
  session.append('user/message', {
    id: 'independent-' + globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{type: 'text', text: 'ESI triage acceptance probe'}],
    source: {kind: 'user'},
  }, {surfaceOp: 'append'});
  const after = service.getSummary().total;
  assert.equal(after, before + 1, 'one real committed event must be observed exactly once');
  const observed = service.getEvents();
  const last = observed[observed.length - 1];
  assert.equal(last.type, 'user/message');
  assert.equal(last.sessionId, session.id, 'the recorded event must carry the real session id');
  assert.ok(Number.isFinite(last.ts), 'the recorded event must carry a timestamp');
}

/** 数据：一条真实用户提示 + 一条确定性模型文本；算法：验证真实 Agent 回合被服务观察并产出可用反馈。 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof entryId, 'string');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.getEvents === 'function', 'integration requires the real evaluation service');

  const prompt = 'Patient: 58-year-old female slipped on ice, wrist pain 5/10, no deformity, vitals normal. What is the ESI level? Reply with "ESI level N. Confidence: 0.X." and one rationale.';
  const baseline = {total: -1};

  const result = await runTask({
    prompt,
    responses: ['ESI level 3. Confidence: 0.6. Rationale: normal vitals but possible hidden injury may require two resources.'],
    before: (agent) => {
      baseline.total = service.getSummary().total;
      assert.ok(agent && typeof agent.id === 'string', 'before() must receive a real Agent');
      assert.ok(agent.session && agent.session.id === agent.id, 'the Agent must own its real session');
    },
    after: (agent, {requests, events}) => {
      // 模型确实看到了任务提示：只读取所选请求的文本块。
      assert.ok(requests.length >= 1, 'the run must make a real model request');
      const requestText = requests[0].messages.flatMap(textBlocksOfMessage).join('\n');
      assert.ok(requestText.includes('58-year-old female slipped on ice'), 'the model-visible request must contain the task prompt');

      // 真实 Agent 回合完整结束。
      assert.ok(events.some((e) => e.type === 'turn/start') && events.some((e) => e.type === 'turn/end'), 'the run must contain a complete real turn');

      // 插件必须观察到这一真实会话的事件，且本轮每个事件恰好记录一次。
      // baseline 在契约探测与监听注册之后采集，因此只比较本轮回合内新增的记录数。
      assert.ok(baseline.total >= 0);
      const observed = service.getEvents().filter((e) => e.sessionId === agent.id);
      assert.equal(service.getSummary().total - baseline.total, events.length, 'the service must record exactly one entry per committed event during the real turn');
      const observedTypes = countTypes(observed);
      assert.ok((observedTypes['turn/start'] ?? 0) >= 1, 'the service must record turn/start');
      assert.ok((observedTypes['turn/end'] ?? 0) >= 1, 'the service must record turn/end');
      assert.ok((observedTypes['user/message'] ?? 0) >= 1, 'the service must record the user message');
      assert.ok((observedTypes['assistant/message'] ?? 0) >= 1, 'the service must record the assistant reply');

      // 从真实持久化事件读取模型回答，再从该回答生成反馈评价。
      const assistantEvent = events.find((e) => e.type === 'assistant/message');
      assert.ok(assistantEvent, 'the run must persist an assistant/message event');
      const answer = (assistantEvent.data?.message?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
      const labelMatch = /ESI level\s*([1-5])/i.exec(answer);
      assert.ok(labelMatch, 'the assistant answer must state an ESI label, got: ' + answer.slice(0, 200));
      const confidenceMatch = /Confidence:\s*([01](?:\.\d+)?)/i.exec(answer);
      assert.ok(confidenceMatch, 'the assistant answer must state its confidence');
      const ownLabel = Number(labelMatch[1]);
      const ownConfidence = Number(confidenceMatch[1]);
      assert.ok(ownConfidence >= 0 && ownConfidence <= 1);

      // 反馈规则作用于本轮真实产出：更强同伴被采纳，同置信度同伴被拒绝。
      const adopted = service.decideUpdate({ownLabel, ownConfidence, ownReasonQuality: 0.8, peerLabel: 2, peerConfidence: 0.9, peerReasonQuality: 0.9});
      assert.equal(adopted.adopt, true, 'a strictly more confident peer with a sound reason must replace the label');
      assert.equal(adopted.label, 2);
      const kept = service.decideUpdate({ownLabel, ownConfidence, ownReasonQuality: 0.8, peerLabel: 2, peerConfidence: ownConfidence, peerReasonQuality: 0.9});
      assert.equal(kept.adopt, false, 'an equally confident peer must not replace the label');
      assert.equal(kept.label, ownLabel);

      // 本轮真实标签与临床真值 2 比较：应计为显著分诊不足。
      const evaluated = service.computeDiscordance([ownLabel], [2]);
      assert.equal(evaluated.total, 1);
      assert.equal(evaluated.undertriageCount, ownLabel > 2 ? 1 : 0);
      assert.equal(evaluated.significantUndertriageCount, ownLabel >= 3 ? 1 : 0);

      // 汇总必须与插件真实观察到的事件一致。
      const summary = service.getSummary();
      assert.ok((summary.counts['user/message'] ?? 0) >= 1);
      assert.ok(summary.total >= events.length);
      const recomputed = service.summarizeEvents(service.getEvents());
      assert.equal(recomputed.total, summary.total);
      assert.deepEqual(recomputed.counts, summary.counts);
    },
  });

  assert.ok(result.requests.length >= 1 && result.events.length > 0);
}