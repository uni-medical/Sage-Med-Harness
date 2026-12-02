// LOCKED: false
/**
 * 独立验收：medchain-orchestrator（orchestration 扩展服务，保留原生 Agent）。
 *
 * 数据：全新真实 DSH Profile 中由插件提供的 medchainOrchestrator 服务、
 *       确定的输入/反馈值，以及 runTask 驱动的一个真实 Agent 回合。
 * 算法：验证五阶段顺序、同科室 3 专科 fan-out + 汇总者、任务 1/2 子步骤、
 *       反馈门与最大轮次边界、推进/停止原因；集成阶段把服务计算出的决策
 *       作为真实任务输入，并核对模型可见正文与真实会话事件，同时确认
 *       原生 SDK Agent 句柄未被替换。
 *
 * 不复制 tests.mjs，不构造 fake ctx，不发送外部模型请求。
 */

const STAGES = ['specialty-referral', 'history-taking', 'examination', 'diagnosis', 'treatment'];

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('')
      : '';

/** 只读取所选请求 messages[].content 的文本块，不递归收集 source 等元数据。 */
const requestText = (request) => {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map((message) => textOf(message.content)).join('\n');
};

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'this check is bound to the orchestration entry');
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');
  assert.ok(ctx.agents, 'the real DSH agents service must be available');
  assert.ok(entryId, 'the host must supply the checked entry id');

  const service = ctx.medchainOrchestrator;
  assert.ok(service && typeof service === 'object', 'the plugin must provide the medchainOrchestrator service');

  // 固定五阶段顺序：前一阶段只能推进到下一阶段，末阶段终止。
  const stages = service.listStages();
  assert.deepEqual(stages, STAGES, 'the five-stage clinical order must be fixed');
  assert.equal(service.nextStage(null), STAGES[0]);
  for (let i = 0; i < STAGES.length - 1; i += 1) {
    assert.equal(service.nextStage(STAGES[i]), STAGES[i + 1], 'stage ' + STAGES[i] + ' advances only to its successor');
  }
  assert.equal(service.nextStage(STAGES[STAGES.length - 1]), null, 'the treatment stage must terminate the pipeline');
  assert.throws(() => service.nextStage('bogus-stage'), /unknown stage/);
  assert.throws(() => service.substepsOf('bogus-stage'), /unknown stage/);

  // 配置文件经真实服务输出体现：阶段计划、fan-out 数量与反馈上限一致。
  const pipeline = service.buildPipelinePlan();
  assert.equal(pipeline.stages.length, STAGES.length);
  assert.deepEqual(pipeline.stages.map((stage) => stage.stage), STAGES);
  const specialistCount = pipeline.specialistCount;
  const maxRounds = pipeline.maxFeedbackRounds;
  assert.equal(specialistCount, 3, 'the paper mechanism uses three same-department specialists');
  assert.ok(Number.isInteger(maxRounds) && maxRounds >= 2, 'the feedback gate must allow at least one revision before its cap');

  for (const stage of pipeline.stages) {
    assert.deepEqual(stage.substeps, service.substepsOf(stage.stage), 'plan substeps must match the service substep contract');
    assert.equal(stage.steps.length, stage.substeps.length);
    assert.equal(stage.specialistCount, specialistCount);
    assert.equal(stage.maxFeedbackRounds, maxRounds);
    for (const step of stage.steps) {
      assert.equal(step.fanOut, specialistCount, 'each substep fans out to the configured specialist count');
      assert.equal(step.summarize, true, 'each substep must be summarized');
      assert.equal(step.feedback, true, 'each substep must pass the feedback gate');
    }
  }

  // 任务 1 拆分为一级/二级科室；任务 2 拆分为体格/辅助检查。
  assert.deepEqual(pipeline.stages[0].substeps, ['primary-department', 'secondary-department']);
  assert.deepEqual(pipeline.stages[1].substeps, ['physical-examination', 'auxiliary-examination']);
  const referralPlan = service.buildStagePlan('specialty-referral');
  assert.deepEqual(referralPlan.steps.map((step) => step.substep), ['primary-department', 'secondary-department']);
  assert.equal(referralPlan.specialistCount, specialistCount);
  assert.equal(referralPlan.maxFeedbackRounds, maxRounds);

  // 同科室 3 名专科并行产出意见，汇总者依赖全部专科意见。
  const batch = service.buildFanOutBatch('specialty-referral', 'primary-department', 'cardiology');
  assert.equal(batch.stage, 'specialty-referral');
  assert.equal(batch.substep, 'primary-department');
  assert.equal(batch.department, 'cardiology');
  assert.equal(batch.tasks.length, specialistCount + 1, 'one fan-out batch is all specialists plus one summarizer');
  const specialists = batch.tasks.filter((task) => task.role === 'specialist');
  const summarizers = batch.tasks.filter((task) => task.role === 'summarizer');
  assert.equal(specialists.length, specialistCount);
  assert.equal(summarizers.length, 1);
  assert.equal(new Set(batch.tasks.map((task) => task.id)).size, batch.tasks.length, 'batch task ids must be unique');
  assert.deepEqual(summarizers[0].dependsOn, specialists.map((task) => task.id), 'the summarizer depends on every specialist opinion');
  assert.ok(
    specialists.every(
      (task, index) =>
        task.index === index &&
        task.department === 'cardiology' &&
        task.stage === 'specialty-referral' &&
        task.substep === 'primary-department',
    ),
    'every specialist must carry the same department, stage and substep',
  );

  // 汇总输入按专科意见顺序保留；没有专科意见时拒绝汇总。
  const summary = service.buildSummarizerInput([
    { id: 's0', text: '  first opinion  ' },
    { text: 'second opinion' },
    { id: 's2', text: 'third opinion' },
  ]);
  assert.equal(summary.kind, 'summarize');
  assert.deepEqual(summary.inputs.map((input) => input.id), ['s0', 'specialist-1', 's2']);
  assert.deepEqual(summary.inputs.map((input) => input.text), ['first opinion', 'second opinion', 'third opinion']);
  assert.match(summary.instruction, /consolidated decision/);
  assert.throws(() => service.buildSummarizerInput([]), /non-empty array/);
  assert.throws(() => service.buildSummarizerInput([{ id: 's0', text: '   ' }]), /non-empty string/);

  // 反馈请求携带阶段、决策、轮次和上限。
  const feedbackRequest = service.buildFeedbackRequest(
    'history-taking',
    'physical-examination',
    'pulmonary consolidation',
    1,
  );
  assert.equal(feedbackRequest.kind, 'feedback');
  assert.equal(feedbackRequest.stage, 'history-taking');
  assert.equal(feedbackRequest.substep, 'physical-examination');
  assert.equal(feedbackRequest.decision, 'pulmonary consolidation');
  assert.equal(feedbackRequest.round, 1);
  assert.equal(feedbackRequest.maxRounds, maxRounds);
  assert.match(feedbackRequest.instruction, /verdict "correct" or "incorrect"/);

  // correct 立即确认推进；incorrect 先修订，到达上限时停止并给出明确原因。
  assert.deepEqual(service.evaluateFeedback({ verdict: 'correct' }, 0), {
    action: 'advance',
    round: 0,
    reason: 'feedback-confirmed',
  });
  assert.deepEqual(service.evaluateFeedback({ verdict: 'incorrect' }, 0), {
    action: 'revise',
    round: 1,
    reason: 'feedback-rejected',
  });
  assert.deepEqual(service.evaluateFeedback({ verdict: 'incorrect' }, maxRounds - 1), {
    action: 'stop',
    round: maxRounds - 1,
    reason: 'max-feedback-rounds-reached',
  });
  assert.deepEqual(service.evaluateFeedback({ verdict: 'correct' }, maxRounds - 1), {
    action: 'advance',
    round: maxRounds - 1,
    reason: 'feedback-confirmed',
  });
  assert.throws(() => service.evaluateFeedback({ verdict: 'maybe' }, 0), /verdict/);
  assert.throws(() => service.evaluateFeedback({ verdict: 'correct' }, -1), /round/);

  // 只有 confirmed 的阶段结果才能推进；末阶段返回 done。
  assert.deepEqual(service.advanceStage(STAGES[0], 'confirmed'), { nextStage: STAGES[1], done: false });
  assert.deepEqual(service.advanceStage('diagnosis', 'confirmed'), { nextStage: 'treatment', done: false });
  assert.deepEqual(service.advanceStage('treatment', 'confirmed'), { nextStage: null, done: true });
  assert.throws(() => service.advanceStage('diagnosis', 'pending'), /confirmed/);
  assert.throws(() => service.advanceStage('bogus-stage', 'confirmed'), /unknown stage/);

  // 无效子步骤、空科室必须被拒绝，不能静默生成批次。
  assert.throws(
    () => service.buildFanOutBatch('specialty-referral', 'auxiliary-examination', 'cardiology'),
    /not valid for stage/,
  );
  assert.throws(() => service.buildFanOutBatch('specialty-referral', 'primary-department', '   '), /department/);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'this check is bound to the orchestration entry');
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper');
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context');
  assert.ok(entryId, 'the host must supply the checked entry id');

  const service = ctx.medchainOrchestrator;
  assert.ok(service && typeof service === 'object', 'the plugin must provide medchainOrchestrator in the real Profile');

  // 用真实服务计算本轮要交给宿主 Agent 循环的编排决策。
  const stages = service.listStages();
  const pipeline = service.buildPipelinePlan();
  const stage = stages[1];
  const plan = service.buildStagePlan(stage);
  const batch = service.buildFanOutBatch(stage, plan.substeps[0], 'respiratory');
  const specialistCount = batch.tasks.filter((task) => task.role === 'specialist').length;
  const summarizerDeps = batch.tasks.find((task) => task.role === 'summarizer').dependsOn.length;
  const maxRounds = pipeline.maxFeedbackRounds;
  const gateRound = maxRounds - 1;
  const gate = service.evaluateFeedback({ verdict: 'incorrect' }, gateRound);
  assert.equal(gate.action, 'stop', 'at the feedback cap an incorrect decision must stop');
  assert.equal(gate.reason, 'max-feedback-rounds-reached');
  assert.equal(specialistCount, 3);
  assert.equal(summarizerDeps, specialistCount);

  const marker =
    'MEDCHAIN-ORCHESTRATION|stage=' +
    plan.stage +
    '|substeps=' +
    plan.substeps.join('+') +
    '|specialists=' +
    specialistCount +
    '|summarizerDeps=' +
    summarizerDeps +
    '|feedback=stop@' +
    gateRound;
  const prompt = '按 medchainOrchestrator 的本轮编排决策执行，并在最终回答中原样回报下列决策串：' + marker;
  const response = '已执行编排决策：' + marker;

  const { requests, events } = await runTask({
    prompt,
    responses: [response],
    before(agent) {
      // before 收到的是原生 SDK Agent，而不是替换工厂的自定义 run 包装。
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before must receive the real SDK Agent');
      assert.ok(agent.session && agent.session.id === agent.id, 'the native Agent must expose its live real session');
      for (const method of ['followup', 'cancel', 'whenIdle', 'runMaintenance', 'send', 'steer', 'inject']) {
        assert.equal(typeof agent[method], 'function', 'native SDK Agent must expose ' + method);
      }
      const liveGate = service.evaluateFeedback({ verdict: 'incorrect' }, gateRound);
      assert.deepEqual(liveGate, gate, 'the orchestrator decision must stay stable while the real turn is live');
    },
    after(agent, result) {
      assert.equal(result.requests.length, 1, 'the deterministic task must make exactly one model request');
      const request = result.requests[0];
      assert.ok(Array.isArray(request.messages) && request.messages.length > 0, 'the request must carry real messages');
      const body = requestText(request);
      assert.ok(body.includes(prompt), 'the real model request must carry the submitted task');
      assert.ok(body.includes(marker), 'the model-visible text must carry the orchestrator decision');

      const assistant = result.events.findLast((event) => event.type === 'assistant/message');
      assert.ok(assistant, 'the real turn must record an assistant message');
      assert.equal(textOf(assistant.data.message.content), response, 'the deterministic response must be committed');

      const afterGate = service.evaluateFeedback({ verdict: 'incorrect' }, gateRound);
      assert.deepEqual(afterGate, gate, 'the orchestrator must remain usable after the turn');
    },
  });

  assert.equal(requests.length, 1);
}