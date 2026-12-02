// LOCKED: false
/**
 * 独立验收：CXRAgent Director 编排扩展（service-only orchestration，保留原生 AgentFactory）。
 *
 * 绑定论文第 III 节的核心机制与真实接入契约：
 *  - 唯一服务 cxragentDirector：工具循环、EDV 校验、四模式规划、团队回调、综合；
 *  - 所有模型/工具/团队步骤由调用方注入，插件不自行请求模型；
 *  - 诊断规划由 Director 的 Thought 显式给出（最终 Thought.strategy），或由 EDV 状态派生；
 *  - 真实宿主 systemPrompt 段落反映当前编排状态（单一会话、单一状态行）。
 *
 * 不导入插件自测，不构造假 ctx；服务用 ctx.reflect.get 读取。
 */

const STRATEGIES = ['Skip', 'Relay', 'Dispatch', 'Probe'];

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 只读取消息 content 的文本块，不递归收集对象字符串。 */
function textOf(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  const parts = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** 单个模型请求正文；role 省略时合并全部消息。 */
function bodyText(messages, role) {
  const parts = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (role && message && message.role !== role) continue;
    const text = textOf(message);
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

function countOf(haystack, needle) {
  if (!haystack || !needle) return 0;
  let count = 0, index = 0;
  while ((index = haystack.indexOf(needle, index)) >= 0) {
    count += 1;
    index += needle.length;
  }
  return count;
}

async function rejectsWithTypeError(fn) {
  try {
    await fn();
    return false;
  } catch (error) {
    return error instanceof TypeError;
  }
}

async function rejectsWithRangeError(fn) {
  try {
    await fn();
    return false;
  } catch (error) {
    return error instanceof RangeError;
  }
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration', 'Entry role must be orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'Entry id must be available at runtime');
  const svc = ctx.reflect.get('cxragentDirector');
  assert.ok(svc && typeof svc === 'object', 'cxragentDirector service must be registered under its unique name');
  assert.equal(ctx.reflect.get('cxragentDirector'), svc, 'cxragentDirector service lookup must be stable');
  assert.equal(typeof svc.run, 'function', 'service must expose the Director loop');
  assert.equal(typeof svc.createSession, 'function', 'service must expose per-session state');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real host systemPrompt service is required');

  const issues = [];
  const check = (condition, message) => {
    if (!condition) issues.push(message);
  };

  // ---- 1. 工具调用循环：Thought 基于 I、q、累积 Log 决策；Action 执行；Observation 并入 Log ----
  const thinkSeen = [], invokeSeen = [], order = [];
  const loop = await svc.run({
    query: 'q-loop',
    image: 'img-loop',
    think: async (input) => {
      order.push('think:' + input.iteration);
      thinkSeen.push({
        iteration: input.iteration,
        query: input.query,
        image: input.image,
        log: input.log.map((entry) => ({...entry})),
      });
      if (input.iteration === 0) return {continue: true, tools: ['ToolA']};
      if (input.iteration === 1) return {continue: true, tools: ['ToolB']};
      return {continue: false};
    },
    invoke: async (input) => {
      order.push('invoke:' + input.iteration);
      invokeSeen.push({iteration: input.iteration, tools: [...input.tools], logLength: input.log.length});
      if (input.iteration === 0) {
        return [{
          tool: 'ToolA',
          conclusion: 'Pneumonia',
          supportiveEvidence: ['right upper lobe opacity', 'focal consolidation'],
          refutingEvidence: ['clear lung fields'],
          confidence: 'high',
        }];
      }
      return [{
        tool: 'ToolB',
        conclusion: 'Cardiomegaly',
        supportiveEvidence: ['enlarged cardiac silhouette'],
        confidence: 'High',
      }];
    },
  });

  check(loop.iterations.length === 3, 'loop must run thought/action/observation for the two continued rounds and stop on the third Thought');
  check(loop.records.length === 2 && loop.log.length === 2, 'observations from both tool rounds must be validated and appended exactly once');
  check(same(order, ['think:0', 'invoke:0', 'think:1', 'invoke:1', 'think:2']), 'loop order must be Thought -> Action -> Observation -> Thought');
  check(thinkSeen[0].query === 'q-loop' && thinkSeen[0].image === 'img-loop', 'Thought must receive the caller image and query unchanged');
  check(thinkSeen[1].log.length === 1 && thinkSeen[1].log[0].tool === 'ToolA', 'the second Thought must see the accumulated Log, not an empty log');
  check(thinkSeen[1].log[0].confidence === 'Medium', 'EDV must downgrade a High conclusion with 2 supportive and 1 refuting evidence item to Medium before the next Thought');
  check(thinkSeen[1].log[0].needsRevalidation === true, 'EDV must expose the re-invocation signal in the Log so the Director can switch tools');
  check(same(invokeSeen[0].tools, ['ToolA']) && same(invokeSeen[1].tools, ['ToolB']), 'Action must execute exactly the tools selected by each Thought');
  check(invokeSeen[1].logLength === 1, 'invoke must receive the accumulated Log available at that iteration');
  check(loop.log[1].tool === 'ToolB' && loop.log[1].confidence === 'High' && loop.log[1].needsRevalidation === false, 'a clean high-confidence conclusion must stay High and need no revalidation');
  check(loop.synthesis.accepted.length === 1 && loop.synthesis.cautious.length === 1 && loop.synthesis.rejected.length === 0,
    'synthesis must separate the clean conclusion from the revalidation-flagged one');

  // ---- 2. EDV 纯逻辑：置信度聚合、冲突检测/消解、证据归一 ----
  const mid = svc.normalizeEdvRecord({tool: 'T', conclusion: 'Pneumonia', supportiveEvidence: ['opacity'], confidence: 'MID'});
  check(mid.confidence === 'Medium', 'EDV confidence normalization must map mid to Medium');
  const highTwoSupport = {conclusion: 'X', supportiveEvidence: ['a', 'b'], refutingEvidence: ['c'], confidence: 'High'};
  const highEven = {conclusion: 'Y', supportiveEvidence: ['a'], refutingEvidence: ['b'], confidence: 'High'};
  check(svc.effectiveConfidence(highTwoSupport) === 'Medium', 'effective confidence must be Medium when refuting evidence exists but is outweighed');
  check(svc.effectiveConfidence(highEven) === 'Low', 'effective confidence must be Low when refuting evidence is at least as strong as supportive evidence');
  check(svc.needsRevalidation(highTwoSupport) === true && svc.needsRevalidation(highEven) === true, 'any significant refuting evidence must request revalidation');
  check(svc.needsRevalidation({conclusion: 'Z', supportiveEvidence: ['a'], confidence: 'High'}) === false, 'clean supportive evidence must not request revalidation');

  const sameToolA = svc.normalizeEdvRecord({tool: 'CheXagent', conclusion: 'Pneumonia', confidence: 'High'});
  const sameToolB = svc.normalizeEdvRecord({tool: 'CheXagent', conclusion: 'No finding', confidence: 'High'});
  const detected = svc.detectConflicts([sameToolA, sameToolB]);
  const unrelated = svc.detectConflicts([sameToolA, svc.normalizeEdvRecord({tool: 'LLaVA-Rad', conclusion: 'No finding', confidence: 'High'})]);
  check(detected.conflicts.length === 1, 'contradictory conclusions from the same tool family must be detected as one conflict');
  check(unrelated.conflicts.length === 0, 'identical text from different tools must not be treated as a cross-tool conflict by itself');
  const tie = svc.resolveConflict(detected.conflicts.length ? detected.conflicts[0] : {left: 'a', right: 'b', leftConfidence: ['High'], rightConfidence: ['High']});
  check(tie.cautious === true && tie.winner === null, 'equal-confidence conflict resolution must stay cautious instead of inventing a winner');
  const decisive = svc.resolveConflict({left: 'pneumonia', right: 'no finding', leftConfidence: ['High'], rightConfidence: ['Low']});
  check(decisive.cautious === false && decisive.winner === 'pneumonia', 'stronger evidence must resolve the conflict deterministically');

  check(svc.selectStrategy({records: []}) === 'Skip', 'no validated records must plan Skip');
  check(svc.selectStrategy({records: [{}], conflicts: [], straightforward: true}) === 'Skip', 'straightforward evidence must plan Skip');
  check(svc.selectStrategy({records: [{}], conflicts: [], ambiguous: true}) === 'Probe', 'ambiguous evidence must plan Probe');
  check(svc.selectStrategy({records: [{}, {}], conflicts: [], multiFacet: true}) === 'Dispatch', 'multi-facet evidence must plan Dispatch');
  check(svc.selectStrategy({records: [{}], conflicts: []}) === 'Relay', 'routine refinement state must plan Relay');

  let boundedLog = [];
  for (let i = 0; i < 300; i += 1) boundedLog = svc.appendLog(boundedLog, [{i}]);
  check(boundedLog.length === 256 && boundedLog[boundedLog.length - 1].i === 299, 'log merging must keep the most recent 256 observations');
  check(svc.buildTeamPlan('Skip', [{role: 'Cardiologist', mission: 'assess heart'}]).members.length === 0, 'Skip must never recruit a team');
  check(await rejectsWithRangeError(() => svc.buildTeamPlan('Dispatch', Array.from({length: 9}, (_, i) => ({role: 'R' + i, mission: 'M' + i})))), 'team size above the declared bound must be rejected');

  // ---- 3. 规划 + 团队执行：Skip / Probe / Dispatch / Relay 四模式都须真实可达 ----
  let skipTeamCalls = 0;
  const skip = await svc.run({
    query: 'q-skip',
    image: 'img-skip',
    think: async ({iteration}) => (iteration === 0 ? {continue: true, tools: ['ToolA']} : {continue: false}),
    invoke: async () => [{tool: 'ToolA', conclusion: 'Normal', supportiveEvidence: ['clear lungs'], confidence: 'High'}],
    roles: [{role: 'Cardiologist', mission: 'assess heart'}],
    team: async () => { skipTeamCalls += 1; return {answers: ['must-not-run']}; },
  });
  check(skip.strategy === 'Skip', 'a single clean finding without an explicit plan must stay Skip');
  check(skipTeamCalls === 0 && skip.teamPlan.members.length === 0, 'Skip must not invoke the team callback');
  check(skip.teamOutput === null && skip.synthesis.teamOutput === null, 'Skip must keep team output empty');

  const roles = [
    {role: 'Cardiologist', mission: 'Assess the cardiac silhouette'},
    {role: 'Pulmonologist', mission: 'Assess the lung fields'},
  ];
  const dispatchCalls = [];
  const dispatch = await svc.run({
    query: 'q-dispatch',
    image: 'img-dispatch',
    think: async ({iteration}) => (iteration === 0
      ? {continue: true, tools: ['ToolA', 'ToolB']}
      : {continue: false, strategy: 'Dispatch'}),
    invoke: async () => [
      {tool: 'ToolA', conclusion: 'Cardiomegaly', supportiveEvidence: ['enlarged silhouette'], confidence: 'High'},
      {tool: 'ToolB', conclusion: 'Pneumonia', supportiveEvidence: ['right lower lobe opacity'], confidence: 'High'},
    ],
    roles,
    team: async ({strategy, plan, image, query}) => {
      dispatchCalls.push({strategy, image, query, roles: plan.members.map((member) => member.role), missions: plan.members.map((member) => member.mission)});
      return {parallel: plan.members.map((member) => member.role)};
    },
  });
  check(dispatch.strategy === 'Dispatch', 'the Director Thought strategy Dispatch must drive the diagnostic plan, got ' + dispatch.strategy);
  check(dispatchCalls.length === 1 && dispatchCalls[0].strategy === 'Dispatch', 'Dispatch must invoke the caller team callback exactly once');
  if (dispatchCalls.length === 1) {
    check(same(dispatchCalls[0].roles, ['Cardiologist', 'Pulmonologist']), 'Dispatch must dispatch the caller roles to domain experts');
    check(same(dispatchCalls[0].missions, ['Assess the cardiac silhouette', 'Assess the lung fields']), 'Dispatch missions must be passed through unchanged');
    check(dispatchCalls[0].image === 'img-dispatch' && dispatchCalls[0].query === 'q-dispatch', 'the team must receive the original image and query');
  }
  check(dispatch.teamOutput && same(dispatch.teamOutput.parallel, ['Cardiologist', 'Pulmonologist']), 'the team result must reach synthesis');

  const relayRoles = [
    {role: 'Radiologist', mission: 'Initial read'},
    {role: 'Senior Radiologist', mission: 'Refine the initial read'},
  ];
  const relayCalls = [];
  const relay = await svc.run({
    query: 'q-relay',
    image: 'img-relay',
    think: async ({iteration}) => (iteration === 0
      ? {continue: true, tools: ['ToolA']}
      : {continue: false, strategy: 'Relay'}),
    invoke: async () => [{tool: 'ToolA', conclusion: 'Pneumonia', supportiveEvidence: ['opacity'], confidence: 'High'}],
    roles: relayRoles,
    team: async ({strategy, plan}) => {
      relayCalls.push({strategy, roles: plan.members.map((member) => member.role), missions: plan.members.map((member) => member.mission)});
      return {refined: true};
    },
  });
  check(relay.strategy === 'Relay', 'the Director Thought strategy Relay must drive sequential refinement, got ' + relay.strategy);
  check(relayCalls.length === 1 && relayCalls[0].strategy === 'Relay', 'Relay must invoke the caller team callback exactly once');
  if (relayCalls.length === 1) {
    check(same(relayCalls[0].roles, ['Radiologist', 'Senior Radiologist']), 'Relay must preserve the caller refinement order');
    check(same(relayCalls[0].missions, ['Initial read', 'Refine the initial read']), 'Relay missions must be passed through in order');
  }
  check(relay.teamOutput && relay.teamOutput.refined === true, 'Relay team result must reach synthesis');

  const probeCalls = [];
  const memory = {prior: 'tool-log'};
  const probe = await svc.run({
    query: 'q-probe',
    image: 'img-probe',
    think: async ({iteration}) => (iteration === 0 ? {continue: true, tools: ['CheXagent']} : {continue: false}),
    invoke: async () => [
      {tool: 'CheXagent', conclusion: 'Pneumonia', supportiveEvidence: ['right upper lobe opacity'], confidence: 'High'},
      {tool: 'CheXagent', conclusion: 'No finding', supportiveEvidence: ['clear lung fields'], confidence: 'High'},
    ],
    roles,
    memory,
    team: async ({strategy, plan, memory: seenMemory}) => {
      probeCalls.push({strategy, roles: plan.members.map((member) => member.role), memory: seenMemory});
      return {answers: ['Is there consolidation?', 'Is the cardiothoracic ratio normal?']};
    },
  });
  check(probe.strategy === 'Probe', 'same-tool contradictory conclusions must plan Probe, got ' + probe.strategy);
  check(probe.conflicts.length === 1 && probe.conflicts[0].resolution.cautious === true, 'the tie conflict must be recorded as cautious');
  check(probeCalls.length === 1 && probeCalls[0].strategy === 'Probe', 'Probe must invoke the caller team callback exactly once');
  check(probe.teamOutput && probe.teamOutput.answers.length === 2, 'Probe team answers must reach synthesis');
  if (probeCalls.length === 1) {
    check(same(probeCalls[0].roles, ['Cardiologist', 'Pulmonologist']), 'Probe must recruit the caller roles');
    check(probeCalls[0].memory === memory, 'Probe team must receive the caller memory object');
  }

  // ---- 4. 明确反例/边界 ----
  check(await rejectsWithTypeError(() => svc.run({
    query: 'q-empty-tools',
    image: 'img',
    think: async () => ({continue: true, tools: []}),
    invoke: async () => [],
  })), 'a continued Thought without tools must be rejected');
  check(await rejectsWithTypeError(() => svc.run({
    query: 'q-bad-invoke',
    image: 'img',
    think: async ({iteration}) => (iteration === 0 ? {continue: true, tools: ['ToolA']} : {continue: false}),
    invoke: async () => ({not: 'an array'}),
  })), 'invoke must be rejected unless it returns an array of tool outputs');
  check(await rejectsWithTypeError(() => svc.run({
    query: 'q-team-required',
    image: 'img',
    think: async ({iteration}) => (iteration === 0 ? {continue: true, tools: ['ToolA']} : {continue: false}),
    invoke: async () => [
      {tool: 'ToolA', conclusion: 'Pneumonia', supportiveEvidence: ['a'], confidence: 'High'},
      {tool: 'ToolA', conclusion: 'No finding', supportiveEvidence: ['b'], confidence: 'High'},
    ],
    roles,
  })), 'a non-Skip plan with recruited roles must require the team callback');
  check(await rejectsWithRangeError(() => svc.run({
    query: 'q-iterations',
    image: 'img',
    maxIterations: 0,
    think: async () => ({continue: false}),
    invoke: async () => [],
  })), 'maxIterations outside the declared bound must be rejected');
  check(await rejectsWithTypeError(() => svc.run({
    query: 'q-bad-strategy',
    image: 'img',
    think: async ({iteration}) => (iteration === 0
      ? {continue: true, tools: ['ToolA']}
      : {continue: false, strategy: 'Nonsense'}),
    invoke: async () => [{tool: 'ToolA', conclusion: 'Normal', supportiveEvidence: ['clear'], confidence: 'High'}],
  })), 'a final Thought strategy outside Skip/Relay/Dispatch/Probe must be rejected');

  // ---- 5. 真实提示组装：编排状态进入模型可见上下文，且不重复 ----
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  const emptySections = (emptyAssembly.sections || []).filter((section) => section.name === 'cxragent-director/state');
  const emptyText = emptySections.map((section) => String(section.text)).join('\n');
  check(emptySections.length === 1, 'exactly one cxragent-director/state prompt section must be registered');
  check(emptyText.includes('no active orchestration session'), 'before any Director run the prompt must state that no session is active');
  check(countOf(emptyText, 'no active orchestration session') === 1, 'empty-state guidance must appear once');

  const directorSession = svc.createSession({id: 'runtime-review', query: 'review prompt'});
  directorSession.setResult(probe);
  const activeAssembly = await ctx.systemPrompt.assemble({});
  const activeSections = (activeAssembly.sections || []).filter((section) => section.name === 'cxragent-director/state');
  const activeText = activeSections.map((section) => String(section.text)).join('\n');
  check(activeSections.length === 1, 'the director prompt section must remain single after a state change');
  check(activeText.includes('runtime-review'), 'the prompt state must name the real session id');
  check(activeText.includes('strategy=Probe'), 'the prompt state must expose the planned strategy: ' + activeText.slice(0, 240));
  check(activeText.includes('validatedRecords=2'), 'the prompt state must expose the validated record count: ' + activeText.slice(0, 240));
  check(countOf(activeText, 'strategy=Probe') === 1, 'the strategy state line must not be duplicated in one assembled prompt');
  check(countOf(activeText, 'validatedRecords=2') === 1, 'the validated-record state must not be duplicated in one assembled prompt');

  assert.equal(issues.length, 0, 'CXRAgent Director acceptance failed:\n' + issues.join('\n'));
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'orchestration', 'Entry role must be orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'Entry id must be available at runtime');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask helper');
  const svc = ctx.reflect.get('cxragentDirector');
  assert.ok(svc && typeof svc.run === 'function', 'cxragentDirector must be available in the fresh integration profile');

  // 真实原生 AgentFactory 保留：公共 create 返回完整 SDK 句柄并登记，随后释放。
  const nativeId = globalThis.crypto.randomUUID();
  const native = await ctx.agents.create({sessionId: nativeId, meta: {cwd: process.cwd()}});
  try {
    assert.ok(native && native.agent && native.agent.id === nativeId, 'native agents.create must return the requested session-backed Agent');
    assert.equal(typeof native.agent.followup, 'function', 'native Agent must accept followup');
    assert.equal(typeof native.agent.whenIdle, 'function', 'native Agent must expose whenIdle');
    assert.equal(typeof native.agent.cancel, 'function', 'native Agent must expose cancel');
    assert.equal(typeof native.dispose, 'function', 'native handle must be disposable');
    assert.equal(ctx.agents.get(nativeId)?.id, nativeId, 'native Agent must be published in the host registry');
  } finally {
    await native.dispose();
  }

  // 阶段 1：尚未运行 Director 时，真实 Agent 的模型正文显示空状态。
  const baseline = await runTask({
    prompt: 'Describe the orchestration state before any director session exists.',
    responses: ['baseline acknowledged'],
  });
  assert.ok(baseline.requests.length >= 1, 'baseline task must make a real model request');
  const baselineSystem = bodyText(baseline.requests[0].messages, 'system');
  assert.ok(baselineSystem.includes('no active orchestration session'), 'baseline prompt must expose the empty Director state');
  assert.equal(countOf(baselineSystem, 'no active orchestration session'), 1, 'empty Director guidance must appear once in a single request body');
  assert.ok(!baselineSystem.includes('strategy=Probe'), 'baseline request must not claim a planned strategy');

  // 阶段 2：before 用真实服务执行一次 Director 循环并绑定到当前 Agent 会话，
  // 随后真实回合的模型正文必须携带该状态（编排改变上下文）。
  let planned = null;
  const plannedRun = await runTask({
    prompt: 'Apply the CXRAgent director plan recorded for this session.',
    responses: ['planned turn acknowledged'],
    before: async (agent) => {
      const roles = [
        {role: 'Thoracic Specialist', mission: 'Exclude pneumothorax'},
        {role: 'Pulmonary Radiologist', mission: 'Distinguish pneumonia from edema'},
      ];
      const director = svc.createSession({id: agent.session.id, query: 'integration planning'});
      const loop = await svc.run({
        query: 'integration planning',
        image: 'integration-image',
        think: async ({iteration}) => (iteration === 0 ? {continue: true, tools: ['CheXagent']} : {continue: false}),
        invoke: async () => [
          {tool: 'CheXagent', conclusion: 'Pneumonia', supportiveEvidence: ['right upper lobe opacity'], confidence: 'High'},
          {tool: 'CheXagent', conclusion: 'No finding', supportiveEvidence: ['clear lung fields'], confidence: 'High'},
        ],
        roles,
        memory: {prior: 'integration-tool-log'},
        team: async ({strategy, plan, memory}) => ({
          strategy,
          answers: plan.members.map((member) => member.mission),
          prior: memory && memory.prior,
        }),
      });
      director.setResult(loop);
      planned = {
        sessionId: agent.session.id,
        strategy: loop.strategy,
        records: loop.records.length,
        team: loop.teamOutput,
        roles: loop.teamPlan.members.map((member) => member.role),
      };
      assert.equal(loop.strategy, 'Probe', 'same-tool contradictory conclusions must plan Probe in the real host');
      assert.ok(loop.teamOutput, 'the Probe team callback must execute in the real host');
    },
    after: async (agent, {requests, events}) => {
      assert.ok(requests.length >= 1, 'planned task must make a real model request');
      const system = bodyText(requests[0].messages, 'system');
      assert.ok(system.includes('strategy=Probe'), 'director state must change the real Agent context with the planned strategy');
      assert.equal(countOf(system, 'strategy=Probe'), 1, 'planned strategy must appear exactly once in a single request body');
      assert.ok(system.includes('validatedRecords=2'), 'director state must expose the two EDV-validated records');
      assert.equal(countOf(system, 'validatedRecords=2'), 1, 'validated record count must appear exactly once in a single request body');
      assert.ok(system.includes(agent.session.id), 'director state must be bound to the real Agent session id');
      assert.ok(!system.includes('no active orchestration session'), 'planned state must replace the empty-state guidance');
      assert.ok(bodyText(requests[0].messages, 'user').includes('Apply the CXRAgent director plan'), 'model-visible text must include the real task input');
      assert.ok(events.some((event) => event.type === 'user/message'), 'the real session must record the user message event');
      assert.ok(events.some((event) => event.type === 'turn/start') && events.some((event) => event.type === 'turn/end'), 'the real Agent turn must start and complete');
    },
  });

  assert.ok(planned, 'the planned Director state must be produced in before()');
  assert.equal(planned.strategy, 'Probe', 'the planned Probe strategy must be retained');
  assert.equal(planned.records, 2, 'both tool conclusions must be EDV-validated');
  assert.equal(planned.team && planned.team.strategy, 'Probe', 'the team callback must receive the planned Probe strategy');
  assert.deepEqual(planned.roles, ['Thoracic Specialist', 'Pulmonary Radiologist'], 'the team plan must preserve caller role order');
  assert.equal(planned.team && planned.team.prior, 'integration-tool-log', 'the team must receive the accumulated memory');
  assert.ok(plannedRun.requests.length >= 1, 'planned task must return real requests');
}