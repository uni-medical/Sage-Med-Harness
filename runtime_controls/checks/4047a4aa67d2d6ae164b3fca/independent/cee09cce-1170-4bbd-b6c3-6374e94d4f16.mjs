// LOCKED: false
/**
 * MARCH 共识编排（orchestration 角色）独立验收。
 *
 * 论文依据：MARCH 三阶段流水线 + 出席者四类续轮规则 + T(t+1)=Aatt(T(t),{Si})。
 * 本 Entry 声明为“扩展原生 Agent 的编排服务”，因此验收分两层：
 * 1) runtimeCheck：从真实宿主反射取 marchOrchestrator 服务，用真实配置驱动完整流水线，
 *    核对 top-k、并行 fellow、四类续轮规则、T(t) 前馈、非法 JSON 拒绝与稳定/最大轮停止。
 * 2) integrationCheck：在真实 Agent 回合中通过模型可见的工具入口执行同一算法；
 *    核对阶段准入（过早 synthesize 被拒）、终止由插件强制执行（停止后继续提交被拒）、
 *    续轮决定把下一轮要求写回真实模型请求。
 *
 * 工具入口契约（修复目标）：注册且仅注册一个名字含 "march" 的模型可见工具；
 * 参数为 JSON Schema object，需含一个 stage 枚举（draft/retrieve/revise/synthesize/
 * stance/adjudicate）和一个阶段输出 JSON 字段；retrieve 结果只向后续阶段提供 top-k 证据；
 * 每位 fellow 的 revise/stance 逐份提交；停止后任何 stage 提交都必须以工具错误拒绝。
 */
const STAGES = ['draft', 'retrieve', 'revise', 'synthesize', 'stance', 'adjudicate'];

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 只读模型请求中 messages[].content 的文本块，不递归收集对象字符串。 */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => contentText(message?.content)).join('\n');
}

function toolResultText(event) {
  const message = event?.data?.message;
  return contentText(message?.content);
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration');
  assert.ok(ctx?.reflect && typeof ctx.reflect.get === 'function', '需要真实宿主反射上下文');

  const service = ctx.reflect.get('marchOrchestrator');
  assert.ok(service && typeof service.run === 'function', '真实宿主必须注册 marchOrchestrator 服务并暴露 run');

  const config = service.config && typeof service.config === 'object' ? service.config : {};
  const fellows = Number.isInteger(config.maxFellows) && config.maxFellows > 0 ? config.maxFellows : 3;
  const topK = Number.isInteger(config.topK) && config.topK > 0 ? config.topK : 3;
  const maxRounds = Number.isInteger(config.maxRounds) && config.maxRounds > 0 ? config.maxRounds : 3;
  assert.ok(fellows >= 2 && fellows <= 10, '配置的 fellow 数量应在 [2,10]，实际 ' + fellows);
  assert.ok(topK >= 1, 'topK 必须为正整数');
  assert.ok(maxRounds >= 2, 'maxRounds 应至少为 2 才能验证续轮');

  const draftJson = (report) => JSON.stringify({ report });
  const stanceJson = (answer, confidence, evidences = []) => JSON.stringify({
    answer, confidence, reason: `reason-${answer}-${confidence}`, evidences,
  });
  const attendingJson = (action, report) => JSON.stringify({ action, report, reasons: [], instructions: [] });

  function scenario({ stanceAt, reportAt, evidence = ['e1', 'e2', 'e3', 'e4', 'e5'] }) {
    const log = { revise: 0, draftSeen: null, inputSeen: null, evidenceSeen: [], stance: [], adjudicate: [], synthesizeCount: 0 };
    const peak = { active: 0, max: 0 };
    const agents = {
      async draft(input) { log.inputSeen = input; return draftJson('D1'); },
      async retrieve() { return evidence; },
      async revise(_input, draft, selected) {
        peak.active += 1;
        peak.max = Math.max(peak.max, peak.active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        peak.active -= 1;
        log.revise += 1;
        log.draftSeen = draft;
        log.evidenceSeen.push(Array.isArray(selected) ? selected.slice() : selected);
        return draftJson(`R${log.revise}`);
      },
      async synthesize(_input, revisions) {
        log.synthesizeCount += 1;
        log.revisionsSeen = Array.isArray(revisions) ? revisions.slice() : revisions;
        return attendingJson('Yes', 'C0');
      },
      async stance(_input, revision, consensus) {
        log.stance.push({ revision, consensus });
        return stanceAt(log.stance.length - 1, consensus);
      },
      async adjudicate(_input, consensus, stances) {
        log.adjudicate.push({ consensus, stances: Array.isArray(stances) ? stances.length : -1 });
        return attendingJson('Yes', reportAt(log.adjudicate.length, consensus));
      },
    };
    return { agents, log, peak };
  }

  // 1) 全体同意：一轮停止，top-k 证据、并行 fellow、draft 前馈都必须真实生效。
  const unanimous = scenario({
    stanceAt: () => stanceJson('agree', 3),
    reportAt: (round) => `C${round}`,
  });
  const unanimousOut = await service.run(unanimous.agents, { caseId: 'case-A' });
  assert.equal(unanimousOut.rounds, 1, '全体同意必须在第 1 轮停止');
  assert.equal(typeof unanimousOut.stopReason, 'string');
  assert.ok(unanimousOut.stopReason.length > 0, '停止原因必须被记录');
  assert.equal(unanimous.log.inputSeen?.caseId, 'case-A', '编排必须把任务输入传给各阶段');
  assert.equal(unanimous.log.revise, fellows, '每位 fellow 都必须产出修订');
  assert.equal(unanimous.peak.max, fellows, '多个 fellow 的修订必须并行发起');
  assert.equal(unanimous.log.draftSeen, 'D1', '修订阶段必须使用真实 draft 报告');
  const expectedEvidence = Math.min(5, topK);
  assert.ok(unanimous.log.evidenceSeen.every((selected) => Array.isArray(selected) && selected.length === expectedEvidence),
    `retriever 必须只把 top-${topK} 证据交给 fellow，实际 ${JSON.stringify(unanimous.log.evidenceSeen)}`);
  assert.equal(unanimous.log.stance.length, fellows, '每个 fellow 都必须给出 stance');
  assert.equal(unanimous.log.adjudicate.length, 1, '第 1 轮必须由 attending 更新报告');
  assert.equal(unanimousOut.report, 'C1', '报告必须按 T(t+1)=Aatt(T(t),{Si}) 更新');

  // 2) 少数低置信且无证据：一轮停止（规则 2）。
  const weak = scenario({
    stanceAt: (index) => (index % fellows === 1 ? stanceJson('disagree', 1, []) : stanceJson('agree', 3)),
    reportAt: (round) => `W${round}`,
  });
  const weakOut = await service.run(weak.agents, { caseId: 'case-B' });
  assert.equal(weakOut.rounds, 1, '低置信且无证据的少数反对必须停止');
  assert.equal(weakOut.report, 'W1');

  // 3) 少数强反对且带证据：持续续轮直到最大轮数（规则 3）。
  const strong = scenario({
    stanceAt: (index) => (index % fellows === 1 ? stanceJson('disagree', 3, ['ev1']) : stanceJson('agree', 3)),
    reportAt: (round) => `S${round}`,
  });
  const strongOut = await service.run(strong.agents, { caseId: 'case-C' });
  assert.equal(strongOut.rounds, maxRounds, '有有力证据的强反对必须继续讨论');
  assert.equal(strongOut.report, `S${maxRounds}`);
  assert.equal(strong.log.stance.length, fellows * maxRounds, '每轮都应由全部 fellow 重新表态');
  assert.equal(strong.log.adjudicate.length, maxRounds);
  assert.equal(strong.log.stance[fellows].consensus, 'S1', '下一轮表态必须看到上一轮更新的共识 T(t)');
  assert.ok(strong.log.stance.every((entry) => entry.revision.startsWith('R')), 'stance 必须基于各 fellow 的修订稿');

  // 4) 多数反对：即使低置信且无证据也必须续轮（规则 4）。
  const majorityCount = Math.floor(fellows / 2) + 1;
  const majority = scenario({
    stanceAt: (index) => (index % fellows < majorityCount ? stanceJson('disagree', 1, []) : stanceJson('agree', 3)),
    reportAt: (round) => `M${round}`,
  });
  const majorityOut = await service.run(majority.agents, { caseId: 'case-D' });
  assert.equal(majorityOut.rounds, maxRounds, '多数反对必须继续讨论');
  assert.equal(majorityOut.report, `M${maxRounds}`);

  // 5) 共识稳定：继续讨论但报告不变时必须提前终止。
  const stable = scenario({
    stanceAt: (index) => (index % fellows === 1 ? stanceJson('disagree', 3, ['ev1']) : stanceJson('agree', 3)),
    reportAt: () => 'C0',
  });
  const stableOut = await service.run(stable.agents, { caseId: 'case-E' });
  assert.equal(stableOut.rounds, 1, '报告稳定后必须提前终止');
  assert.match(String(stableOut.stopReason), /stable|稳定/i, '稳定终止原因必须可识别');

  // 6) 非法输出必须整体拒绝且指出阶段/成员，不能静默降级。
  const base = scenario({ stanceAt: () => stanceJson('agree', 3), reportAt: () => 'C0' });
  await assert.rejects(
    () => service.run({ ...base.agents, draft: async () => 'not-json' }, {}),
    (error) => /draft|json/i.test(String(error)),
    '非法 draft 必须被拒绝',
  );
  await assert.rejects(
    () => service.run({ ...base.agents, stance: async () => stanceJson('agree', 9) }, {}),
    (error) => /stance|confidence/i.test(String(error)),
    '非法 stance 置信度必须被拒绝并标注阶段',
  );
  await assert.rejects(
    () => service.run({ ...base.agents, adjudicate: async () => '{"action":"Maybe","report":"x"}' }, {}),
    (error) => /action|attending|Yes/i.test(String(error)),
    '非法 attending 决定必须被拒绝',
  );
  await assert.rejects(() => service.run({}, {}), '缺失 agent 回调必须被拒绝');

  // 7) 提示协议必须由唯一前缀的段落真实进入系统提示。
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const marchSections = sections.filter((section) => /^march/i.test(String(section?.name ?? '')));
  assert.equal(marchSections.length, 1, '必须恰好注册一个 march 前缀的 prompt section');
  const protocolText = String(marchSections[0].text ?? '');
  assert.match(protocolText, /disagree/, '编排协议必须说明 stance 取值');
  assert.match(protocolText, /confidence/, '编排协议必须说明置信度要求');
  assert.match(protocolText, /json/i, '编排协议必须要求严格 JSON 输出');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration');
  assert.ok(ctx?.reflect && typeof ctx.reflect.get === 'function');

  let service;
  let toolInfo;

  // 阶段 0：真实 Agent 回合中发现插件真实的模型可见编排入口与配置。
  await runTask({
    prompt: '准备 MARCH 共识编排验收。',
    responses: ['准备完成。'],
    before(agent) {
      service = ctx.reflect.get('marchOrchestrator');
      assert.ok(service && typeof service.run === 'function', '真实 Profile 中必须存在 marchOrchestrator 服务');

      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实 Agent 必须可见工具定义');
      const candidates = definitions.filter((definition) => /march/i.test(String(definition?.name ?? '')));
      assert.equal(candidates.length, 1,
        '必须恰好注册一个模型可见的 MARCH 编排工具，实际可见工具: ' + definitions.map((definition) => definition.name).join(','));
      const definition = candidates[0];
      const parameters = definition.parameters;
      assert.ok(parameters && parameters.type === 'object' && parameters.properties && typeof parameters.properties === 'object',
        '编排工具的 parameters 必须是 JSON Schema object');
      const properties = parameters.properties;
      const stageField = Object.keys(properties).find((key) => Array.isArray(properties[key]?.enum) && properties[key].enum.includes('draft'));
      const outputField = Object.keys(properties).find((key) => key !== stageField
        && (properties[key]?.type === 'string' || properties[key]?.type === 'object'));
      assert.ok(stageField, '编排工具必须声明含 draft 的 stage 枚举参数');
      assert.ok(outputField, '编排工具必须声明阶段输出参数');
      for (const stage of STAGES) assert.ok(properties[stageField].enum.includes(stage), 'stage 枚举缺少 ' + stage);
      const required = Array.isArray(parameters.required) ? parameters.required : [];
      assert.ok(required.includes(stageField) && required.includes(outputField), 'stage 与阶段输出必须是必填参数');
      toolInfo = { name: definition.name, stageField, outputField, outputIsString: properties[outputField]?.type === 'string' };
    },
  });

  const config = service.config && typeof service.config === 'object' ? service.config : {};
  const fellows = Number.isInteger(config.maxFellows) && config.maxFellows > 0 ? config.maxFellows : 3;
  const topK = Number.isInteger(config.topK) && config.topK > 0 ? config.topK : 3;
  assert.ok(fellows >= 2 && fellows <= 8, '集成检查要求配置的 fellow 数量在 [2,8]，实际 ' + fellows);

  const stageArgs = (stage, value) => ({
    [toolInfo.stageField]: stage,
    [toolInfo.outputField]: toolInfo.outputIsString ? JSON.stringify(value) : value,
  });

  const buildRun = (stancesByRound, reports, evidence) => {
    const responses = [];
    responses.push({ tool: toolInfo.name, arguments: stageArgs('draft', { report: 'Draft: case-A' }) });
    responses.push({ tool: toolInfo.name, arguments: stageArgs('retrieve', { evidence }) });
    for (let index = 0; index < fellows; index += 1) {
      responses.push({ tool: toolInfo.name, arguments: stageArgs('revise', { report: `R${index + 1}` }) });
    }
    responses.push({ tool: toolInfo.name, arguments: stageArgs('synthesize', { action: 'Yes', report: 'T0', reasons: [], instructions: [] }) });
    const stanceIndices = {};
    for (let round = 0; round < stancesByRound.length; round += 1) {
      stanceIndices[round] = [];
      for (let index = 0; index < fellows; index += 1) {
        stanceIndices[round].push(responses.length);
        responses.push({ tool: toolInfo.name, arguments: stageArgs('stance', stancesByRound[round][index]) });
      }
      const adjudicateIndex = responses.length;
      responses.push({ tool: toolInfo.name, arguments: stageArgs('adjudicate', reports[round]) });
      stanceIndices[round].push(adjudicateIndex);
    }
    return { responses, stanceIndices };
  };

  const agreeStance = { answer: 'agree', confidence: 3, reason: 'ok', evidences: ['ev1'] };
  const weakDisagree = { answer: 'disagree', confidence: 1, reason: 'unsure', evidences: [] };
  const strongDisagree = { answer: 'disagree', confidence: 3, reason: 'nodule missed', evidences: ['ev2'] };
  const evidence = ['ev1', 'ev2', 'ev3', 'ev4', 'ev5'];

  // 阶段 1：全体同意 → attending 终止；终止后继续提交必须被插件拒绝。
  const allAgreeStances = Array.from({ length: fellows }, () => ({ ...agreeStance }));
  const agreed = buildRun([allAgreeStances], [{ action: 'No', report: 'T0', reasons: ['all agree'], instructions: [] }], evidence);
  const extraStanceIndex = agreed.responses.length;
  agreed.responses.push({ tool: toolInfo.name, arguments: stageArgs('stance', { ...agreeStance, reason: 'late' }) });
  agreed.responses.push('共识已达成，最终报告 T0。');
  assert.ok(agreed.responses.length <= 64, '确定性响应不得超过 64 项');
  const agreedAdjudicateIndex = agreed.stanceIndices[0][fellows];

  const agreedOut = await runTask({
    prompt: '用 MARCH 共识协议为病例 case-A 生成报告：先起草，再按检索证据修订，最后逐轮表态直到共识。',
    responses: agreed.responses,
    before(agent) {
      const current = ctx.reflect.get('marchOrchestrator');
      assert.ok(current && typeof current.run === 'function', '真实回合中服务仍必须可读');
      assert.ok(ctx.tools.definitions(agent).some((definition) => definition.name === toolInfo.name),
        '编排工具必须在真实回合的工具集中可见');
    },
    after(agent, { requests, events }) {
      const results = events.filter((event) => event.type === 'tool/result');
      assert.equal(results.length, agreed.responses.length - 1, '每个工具响应都必须在真实会话中产生 tool/result');
      assert.equal(requests.length, agreed.responses.length, '确定性响应必须全部被真实模型请求消费');

      // 起草、检索、修订都真实进入会话。
      assert.equal(results[0]?.data?.message?.isError ?? false, false, '合法 draft 必须被接受');
      assert.equal(results[1]?.data?.message?.isError ?? false, false, 'retrieve 阶段必须被接受');
      const evidenceText = toolResultText(results[1]);
      assert.ok(evidenceText.includes('ev1'), 'retrieve 结果必须把选中的证据交给后续阶段');
      const expectedEvidence = Math.min(evidence.length, topK);
      if (expectedEvidence < evidence.length) {
        assert.ok(!evidenceText.includes('ev4') && !evidenceText.includes('ev5'),
          'retrieve 结果必须只包含 top-' + expectedEvidence + ' 证据');
      }

      // attending 的停止决定必须写入 tool/result 并进入下一次真实请求。
      const adjudicateResult = results[agreedAdjudicateIndex];
      assert.equal(adjudicateResult?.data?.message?.isError ?? false, false, '停止判定本身是合法结果');
      const adjudicateText = toolResultText(adjudicateResult);
      assert.ok(adjudicateText.includes('T0'), 'attending 结果必须带回当前共识报告');
      assert.match(adjudicateText, /stop|consensus|complete|agree|结束|共识/i,
        '全体同意后 attending 结果必须明确停止/达成共识');
      const afterStopRequest = requestText(requests[extraStanceIndex]);
      assert.ok(afterStopRequest.includes('T0'), '停止决定必须进入后续真实模型请求上下文');
      assert.match(afterStopRequest, /stop|consensus|complete|结束|共识/i,
        '停止决定必须以可执行的指令进入后续请求');

      // 终止由插件强制执行：停止后继续提交 stance 必须失败。
      const extraResult = results[extraStanceIndex];
      assert.equal(extraResult?.data?.message?.isError, true,
        '共识终止后继续提交阶段必须被拒绝为工具错误，不能只靠提示词劝阻');

      // 编排协议真实进入系统提示（march 段落的效果）。
      assert.match(requestText(requests[0]), /disagree/, '系统提示必须包含 stance 协议');
      assert.match(requestText(requests[0]), /confidence/, '系统提示必须包含置信度协议');
    },
  });
  assert.ok(agreedOut.requests.length > 0);

  // 阶段 2：阶段顺序由插件准入 —— 未提交全部 fellow 修订时 synthesize 必须被拒。
  const earlyResponses = [];
  earlyResponses.push({ tool: toolInfo.name, arguments: stageArgs('draft', { report: 'Draft: case-B' }) });
  earlyResponses.push({ tool: toolInfo.name, arguments: stageArgs('retrieve', { evidence }) });
  earlyResponses.push({ tool: toolInfo.name, arguments: stageArgs('synthesize', { action: 'Yes', report: 'T0', reasons: [], instructions: [] }) });
  earlyResponses.push('阶段准入未通过，未生成共识。');
  const earlyOut = await runTask({
    prompt: '直接综合出共识报告。',
    responses: earlyResponses,
    before(agent) {
      assert.ok(ctx.reflect.get('marchOrchestrator')?.run, '真实回合中服务必须可读');
    },
    after(agent, { events }) {
      const results = events.filter((event) => event.type === 'tool/result');
      const earlyResult = results[2];
      const refused = earlyResult?.data?.message?.isError === true
        || /revis|need|before|invalid|stage|阶段|修订/i.test(toolResultText(earlyResult));
      assert.ok(refused, '缺少 fellow 修订时 synthesize 必须被插件拒绝，不能提前进入终审');
    },
  });
  assert.ok(earlyOut.events.length > 0);

  // 阶段 3：强反对且带证据 → 插件判定续轮，并把下一轮要求写入真实请求；
  // 下一轮全体同意 → 终止。
  const dissent = buildRun(
    [
      [strongDisagree, ...Array.from({ length: fellows - 1 }, () => ({ ...agreeStance }))],
      Array.from({ length: fellows }, () => ({ ...agreeStance })),
    ],
    [
      { action: 'Yes', report: 'T1', reasons: ['focus on lung'], instructions: ['检查肺结节'] },
      { action: 'No', report: 'T1', reasons: ['agree'], instructions: [] },
    ],
    evidence,
  );
  dissent.responses.push('第 2 轮达成共识，最终报告 T1。');
  assert.ok(dissent.responses.length <= 64, '确定性响应不得超过 64 项');
  const firstAdjudicateIndex = dissent.stanceIndices[0][fellows];
  const secondRoundFirstStanceIndex = firstAdjudicateIndex + 1;
  const secondAdjudicateIndex = dissent.stanceIndices[1][fellows];

  const dissentOut = await runTask({
    prompt: '用 MARCH 共识协议处理病例 case-B：fellow 对当前共识有强反对并给出证据。',
    responses: dissent.responses,
    before(agent) {
      assert.ok(ctx.reflect.get('marchOrchestrator')?.run, '真实回合中服务必须可读');
      assert.ok(ctx.tools.definitions(agent).some((definition) => definition.name === toolInfo.name));
    },
    after(agent, { requests, events }) {
      const results = events.filter((event) => event.type === 'tool/result');
      assert.equal(results.length, dissent.responses.length - 1, '每个工具响应都必须产生真实 tool/result');
      assert.equal(requests.length, dissent.responses.length, '确定性响应必须全部被真实模型请求消费');

      const firstAdjudicate = toolResultText(results[firstAdjudicateIndex]);
      assert.equal(results[firstAdjudicateIndex]?.data?.message?.isError ?? false, false, '续轮判定自身是合法结果');
      assert.match(firstAdjudicate, /continue|round|discuss|yes|继续|下一轮/i,
        '强反对且带证据时插件必须决定继续讨论');

      const nextRoundRequest = requestText(requests[secondRoundFirstStanceIndex]);
      assert.ok(nextRoundRequest.includes('T1'), '下一轮表态必须收到更新后的共识 T1');
      assert.match(nextRoundRequest, /检查肺结节|round|继续|discuss|continue/i,
        '续轮要求必须以可执行指令进入下一真实模型请求');

      const secondAdjudicate = toolResultText(results[secondAdjudicateIndex]);
      assert.equal(results[secondAdjudicateIndex]?.data?.message?.isError ?? false, false);
      assert.ok(secondAdjudicate.includes('T1'), '最终共识必须带回 T1');
      assert.match(secondAdjudicate, /stop|consensus|complete|agree|结束|共识/i,
        '全体同意后必须终止讨论');
    },
  });
  assert.ok(dissentOut.requests.length > 0);
}