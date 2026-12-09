// LOCKED: false
/**
 * 独立验收：guideline-to-plan 的评估反馈机制（evaluationFeedback）。
 *
 * 论文依据（OncoAgent, Sec. 2.1 / 2.2 / 3.1 / 3.4, Table 3）：
 *   - 计划是工具调用的 JSON 数组；执行前按 tool-call schema 校验；
 *   - 出现违例时把结构化反馈回灌 planner，迭代自修正直到符合 schema 或有界终止；
 *   - 离线用 Tool Call F1 对 agent 计划与人工参考计划做集合级评分，
 *     并按指南/部位分组聚合以发现跨域退化。
 *
 * 真实接入方式：本 Entry 是评估反馈服务（扩展原生 Agent，不替换 ReAct，
 * 不做外层循环编排）。服务由宿主通过 ctx.reflect.get 解析；planner/宿主在真实
 * Agent 回合中调用 validatePlan / scorePlan / aggregate / refine。
 * refine 的有界循环决定“是否再请求一次修订、何时终止”，集成阶段必须证明这些
 * 决定实际驱动了真实 DSH 模型请求，而不只是返回一个未执行的服务状态。
 *
 * 本检查不导入插件源码或自测，不访问外部模型，不伪造 ctx/event。
 */

const PLAN_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    required: ['tool', 'args'],
    additionalProperties: false,
    properties: {
      tool: { type: 'string', enum: ['segment', 'union', 'dilate', 'subtract'] },
      args: { type: 'object' },
    },
  },
};

const REFERENCE_PLAN = [
  { tool: 'segment', args: { structure: 'Lung_L' } },
  { tool: 'union', args: { inputs: ['Lung_L', 'Lung_R'] } },
  { tool: 'dilate', args: { input: 'GTV', mm: 30 } },
  { tool: 'subtract', args: { a: 'CTV_base', b: 'OAR_union' } },
];

const near = (assert, actual, expected, label, tolerance = 1e-9) => {
  assert.equal(typeof actual, 'number', label + ': expected a number result');
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    label + ': expected ' + expected + ', got ' + actual,
  );
};

/** 单个消息的模型可见正文；content 可能是字符串或文本块数组。 */
function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 只读取所选模型请求 messages[].content 中的文本块，不递归收集对象字符串。 */
function requestText(request) {
  const parts = [];
  for (const message of (request && request.messages) || []) parts.push(messageText(message));
  return parts.join('\n');
}

/** 所选请求中所有 user 角色消息的正文；用于确认反馈/任务提示确实作为用户输入送达。 */
function userTexts(request) {
  const messages = (request && request.messages) || [];
  return messages
    .filter((message) => message && message.role === 'user')
    .map(messageText)
    .filter((text) => text.length > 0);
}

/** assistant/message 的正文在 event.data.message.content；返回纯文本。 */
function assistantText(event) {
  const message = event && event.data && event.data.message;
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

function requireService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '需要真实 DSH ctx.reflect');
  const service = ctx.reflect.get('oncoagentPlanEvalService');
  assert.ok(service, '真实 Profile 中必须注册 oncoagentPlanEvalService（评估反馈服务）');
  for (const method of ['validatePlan', 'scorePlan', 'aggregate', 'refine', 'records', 'summary']) {
    assert.equal(typeof service[method], 'function', '服务缺少 ' + method + '(…)');
  }
  return service;
}

function violationPairs(result) {
  return (result.violations || []).map((violation) => violation.path + '|' + violation.keyword).sort();
}

/**
 * 运行时阶段：在全新真实 DSH Profile 中直接调用已安装插件服务。
 * 覆盖：schema 校验与结构化反馈（含 required/enum/additionalProperties 及
 * “属性确实缺失”的独立反例）、有界自修正、Tool Call F1、分组聚合。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof entryId, 'string');
  assert.ok(entryId.length > 0, 'runtimeCheck 需要真实 Entry id');
  const service = requireService(ctx, assert);

  /* ---------- 1. schema 校验：正例、空计划、默认 schema ---------- */
  const valid = service.validatePlan(REFERENCE_PLAN, PLAN_SCHEMA);
  assert.equal(valid.valid, true, '符合 schema 的计划应通过');
  assert.deepEqual(valid.violations, []);
  assert.equal(valid.feedback, '');
  assert.equal(service.validatePlan([], PLAN_SCHEMA).valid, true, '空计划也满足无 minItems 的数组 schema');

  const defaultValid = service.validatePlan(REFERENCE_PLAN);
  assert.equal(defaultValid.valid, true, '未传 schema 时应使用插件的默认计划 schema');
  const defaultBad = service.validatePlan([{ tool: 'explode', args: {} }]);
  assert.equal(defaultBad.valid, false);
  assert.ok(
    defaultBad.violations.some((violation) => violation.path === '$[0].tool' && violation.keyword === 'enum'),
    '默认 schema 仍必须拒绝未知工具名',
  );

  /* ---------- 2. 三类独立违例 + 结构化反馈 ---------- */
  // 输入事实：index 0 有工具名 explode 和额外属性 extra；index 1 是空对象，
  // 因此 tool 与 args 两个 required 属性都确实不存在。
  const brokenPlan = [
    { tool: 'explode', args: {}, extra: 1 },
    {},
  ];
  const broken = service.validatePlan(brokenPlan, PLAN_SCHEMA);
  assert.equal(broken.valid, false);
  assert.equal(broken.violations.length, 4, 'index0 产生 enum+additionalProperties，index1 产生两个 required');
  assert.deepEqual(violationPairs(broken), [
    '$[0].extra|additionalProperties',
    '$[0].tool|enum',
    '$[1].args|required',
    '$[1].tool|required',
  ]);
  assert.ok(broken.feedback.includes('4 violation'), '反馈头必须按实际违例数计数');
  for (const marker of ['$[0].tool [enum]', '$[0].extra [additionalProperties]', '$[1].tool [required]', '$[1].args [required]']) {
    assert.ok(broken.feedback.includes(marker), '结构化反馈缺少 ' + marker);
  }
  assert.equal(service.validatePlan(brokenPlan, PLAN_SCHEMA).feedback, broken.feedback, '同一输入必须产生确定性反馈');

  // 上一版检查的错误：{args:{}} 已含 args，只缺 tool；不能声称 args 缺失。
  const missingTool = service.validatePlan([{ args: {} }], PLAN_SCHEMA);
  assert.equal(missingTool.valid, false);
  assert.equal(missingTool.violations.length, 1);
  assert.equal(missingTool.violations[0].path, '$[0].tool');
  assert.equal(missingTool.violations[0].keyword, 'required');
  assert.equal(missingTool.feedback.includes('$[0].args'), false, 'args 属性存在，不应出现 args required 违例');

  // 独立反例：只缺 args。
  const missingArgs = service.validatePlan([{ tool: 'dilate' }], PLAN_SCHEMA);
  assert.equal(missingArgs.valid, false);
  assert.equal(missingArgs.violations.length, 1);
  assert.equal(missingArgs.violations[0].path, '$[0].args');
  assert.equal(missingArgs.violations[0].keyword, 'required');
  assert.equal(missingArgs.feedback.includes('$[0].tool'), false, 'tool 属性存在，不应出现 tool required 违例');

  // 独立反例：空对象同时缺 tool 与 args。
  const missingBoth = service.validatePlan([{}], PLAN_SCHEMA);
  assert.equal(missingBoth.valid, false);
  assert.equal(missingBoth.violations.length, 2);
  assert.deepEqual(violationPairs(missingBoth), ['$[0].args|required', '$[0].tool|required']);

  const notPlan = service.validatePlan('not-a-plan', PLAN_SCHEMA);
  assert.equal(notPlan.valid, false);
  assert.equal(notPlan.violations[0].keyword, 'type');
  assert.equal(notPlan.violations[0].path, '$');
  const undefinedPlan = service.validatePlan(undefined, PLAN_SCHEMA);
  assert.equal(undefinedPlan.valid, false);
  assert.equal(undefinedPlan.violations[0].keyword, 'type');
  const noSchema = service.validatePlan(REFERENCE_PLAN, null);
  assert.equal(noSchema.valid, false);
  assert.equal(noSchema.violations[0].keyword, 'schema');
  assert.equal(noSchema.feedback, 'No plan schema configured.');

  // 输入敏感性：同一计划在更严格 schema 下必须由 valid 变为 invalid。
  const strictSchema = {
    type: 'array',
    items: {
      type: 'object',
      required: ['tool', 'args', 'confidence'],
      additionalProperties: false,
      properties: {
        tool: { type: 'string', enum: ['segment', 'union', 'dilate', 'subtract'] },
        args: { type: 'object' },
        confidence: { type: 'number' },
      },
    },
  };
  const strict = service.validatePlan(REFERENCE_PLAN, strictSchema);
  assert.equal(strict.valid, false);
  assert.equal(strict.violations.length, 4);
  assert.deepEqual(
    strict.violations.map((violation) => violation.path).sort(),
    ['$[0].confidence', '$[1].confidence', '$[2].confidence', '$[3].confidence'],
  );
  assert.ok(strict.violations.every((violation) => violation.keyword === 'required'));

  /* ---------- 3. Tool Call F1：集合级、多重集、顺序无关 ---------- */
  const identical = service.scorePlan(REFERENCE_PLAN, REFERENCE_PLAN);
  assert.equal(identical.ok, true);
  assert.equal(identical.matched, 4);
  near(assert, identical.precision, 1, 'identical precision');
  near(assert, identical.recall, 1, 'identical recall');
  near(assert, identical.f1, 1, 'identical f1');

  const shuffled = [REFERENCE_PLAN[3], REFERENCE_PLAN[0], REFERENCE_PLAN[2], REFERENCE_PLAN[1]];
  near(assert, service.scorePlan(shuffled, REFERENCE_PLAN).f1, 1, 'order-insensitive f1');

  const altShape = REFERENCE_PLAN.map((call) => ({
    name: call.tool,
    arguments: Object.fromEntries(Object.entries(call.args).reverse()),
  }));
  near(assert, service.scorePlan(altShape, REFERENCE_PLAN).f1, 1, 'name/arguments 形状与键序无关');

  const halfOverlap = service.scorePlan([REFERENCE_PLAN[0], REFERENCE_PLAN[2]], REFERENCE_PLAN);
  assert.equal(halfOverlap.matched, 2);
  near(assert, halfOverlap.precision, 1, 'half precision');
  near(assert, halfOverlap.recall, 0.5, 'half recall');
  near(assert, halfOverlap.f1, 2 / 3, 'half f1');

  const duplicated = service.scorePlan([REFERENCE_PLAN[0], REFERENCE_PLAN[0], REFERENCE_PLAN[0]], REFERENCE_PLAN);
  assert.equal(duplicated.matched, 1, '重复调用不能重复计分');
  near(assert, duplicated.precision, 1 / 3, 'duplicate precision');
  near(assert, duplicated.recall, 1 / 4, 'duplicate recall');
  near(assert, duplicated.f1, 2 / 7, 'duplicate f1');

  const wrongArgs = service.scorePlan(
    [REFERENCE_PLAN[0], { tool: 'dilate', args: { input: 'GTV', mm: 999 } }],
    REFERENCE_PLAN,
  );
  assert.equal(wrongArgs.matched, 1);
  near(assert, wrongArgs.precision, 0.5, 'wrong-args precision');
  near(assert, wrongArgs.recall, 0.25, 'wrong-args recall');
  near(assert, wrongArgs.f1, 1 / 3, 'wrong-args f1');

  near(assert, service.scorePlan([], []).f1, 1, 'empty/empty f1');
  near(assert, service.scorePlan([], REFERENCE_PLAN).f1, 0, 'empty/nonempty f1');
  near(assert, service.scorePlan(REFERENCE_PLAN, []).f1, 0, 'nonempty/empty f1');
  const malformed = service.scorePlan([REFERENCE_PLAN[0], 42], REFERENCE_PLAN);
  assert.equal(malformed.ok, false);
  assert.ok(Array.isArray(malformed.errors) && malformed.errors.length > 0);

  /* ---------- 4. 按指南/部位分组聚合 ---------- */
  const aggregation = service.aggregate([
    { predicted: REFERENCE_PLAN, reference: REFERENCE_PLAN, group: 'IJROBP' },
    { predicted: [REFERENCE_PLAN[0], REFERENCE_PLAN[2]], reference: REFERENCE_PLAN, group: 'prostate' },
    { predicted: [], reference: REFERENCE_PLAN, group: 'prostate' },
    { predicted: REFERENCE_PLAN, reference: REFERENCE_PLAN },
  ]);
  assert.equal(aggregation.ok, true);
  assert.equal(aggregation.caseCount, 4);
  assert.equal(aggregation.perCase.length, 4);
  near(assert, aggregation.groups.IJROBP.meanF1, 1, 'IJROBP group mean');
  near(assert, aggregation.groups.prostate.meanF1, (2 / 3 + 0) / 2, 'prostate group mean');
  near(assert, aggregation.groups.ungrouped.meanF1, 1, 'ungrouped mean');
  near(assert, aggregation.overallMeanF1, (1 + 2 / 3 + 0 + 1) / 4, 'overall mean');
  assert.ok(aggregation.groups.prostate.meanF1 < aggregation.groups.IJROBP.meanF1, '分组必须暴露跨部位退化');
  assert.equal(service.aggregate(null).ok, false);
  assert.equal(service.aggregate([42]).ok, false);

  /* ---------- 5. 有界自修正 ---------- */
  const feedbackSeen = [];
  const converged = await service.refine(
    [{ tool: 'explode', args: {} }],
    async (plan, feedback) => {
      feedbackSeen.push({ plan, feedback });
      return REFERENCE_PLAN;
    },
    PLAN_SCHEMA,
  );
  assert.equal(converged.valid, true);
  assert.equal(converged.attempts, 1);
  assert.equal(feedbackSeen.length, 1);
  assert.ok(feedbackSeen[0].feedback.includes('$[0].tool [enum]'));
  assert.deepEqual(converged.plan, REFERENCE_PLAN);
  near(assert, service.scorePlan(converged.plan, REFERENCE_PLAN).f1, 1, 'converged plan f1');

  let unnecessaryCalls = 0;
  const alreadyValid = await service.refine(
    REFERENCE_PLAN,
    async () => {
      unnecessaryCalls += 1;
      return REFERENCE_PLAN;
    },
    PLAN_SCHEMA,
  );
  assert.equal(alreadyValid.valid, true);
  assert.equal(alreadyValid.attempts, 0, '已合规计划不应触发修订');
  assert.equal(unnecessaryCalls, 0);

  let exhaustedCalls = 0;
  const exhausted = await service.refine(
    [{ tool: 'explode', args: {} }],
    async () => {
      exhaustedCalls += 1;
      if (exhaustedCalls > 12) throw new Error('refinement did not terminate within a bounded number of attempts');
      return [{ tool: 'stillbad', args: {} }];
    },
    PLAN_SCHEMA,
  );
  assert.equal(exhausted.valid, false);
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.attempts, exhaustedCalls);
  assert.ok(exhaustedCalls >= 1 && exhaustedCalls <= 12, '自修正必须有界');

  const badRefiner = await service.refine([{ tool: 'explode', args: {} }], null, PLAN_SCHEMA);
  assert.equal(badRefiner.valid, false);
  assert.match(badRefiner.error, /refine must be a function/);

  return {
    entryId,
    mechanisms: ['schema-validation', 'violation-feedback', 'tool-call-f1', 'group-aggregation', 'bounded-self-refine'],
    violationsChecked: broken.violations.length,
    convergedAttempts: converged.attempts,
    exhaustedAttempts: exhausted.attempts,
  };
}

/**
 * 集成阶段：在另一个全新真实 DSH Profile 中执行真实 Agent 回合。
 * 插件的有界自修正循环通过 agent.followup 实际发起两次修订回合，收敛后停止；
 * 插件的反馈文本必须进入真实模型请求，真实修订产出再被 F1/分组聚合计分；
 * 最后用 sessionQuery.readSession 回放持久化会话，核对 turn/step/assistant 生命周期。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof entryId, 'string');
  assert.ok(entryId.length > 0);
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask');
  const service = requireService(ctx, assert);

  const initialPlan = [{ tool: 'segment', args: {} }, {}];
  const draftOne = [{ tool: 'segment', args: {} }, { tool: 'explode', args: {} }];
  const draftTwo = REFERENCE_PLAN;
  const prompt = '根据食管癌指南生成 CTV/PTV 的工具调用计划；收到校验反馈时修订计划。';

  const observed = [];
  let agentId = null;
  let stopObserve;
  let refineResult = null;

  try {
    await runTask({
      prompt,
      responses: [
        JSON.stringify(draftOne),
        JSON.stringify(draftTwo),
        '计划已通过校验并完成评估。',
      ],
      before: async (agent) => {
        assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before 必须收到真实 Agent');
        agentId = agent.id;
        stopObserve = ctx.on(
          'session/event',
          (session, event) => {
            if (session && session.id === agentId) observed.push(event);
          },
          { global: true },
        );
        assert.equal(typeof stopObserve, 'function', '必须能订阅真实会话事件');

        // 输入夹具事实：index1 是空对象，tool 与 args 都确实缺失。
        const pre = service.validatePlan(initialPlan, PLAN_SCHEMA);
        assert.equal(pre.valid, false);
        assert.equal(pre.violations.length, 2);
        assert.deepEqual(violationPairs(pre), ['$[1].args|required', '$[1].tool|required']);
        assert.ok(pre.violations.every((violation) => violation.keyword === 'required'));

        const feedbacks = [];
        refineResult = await service.refine(
          initialPlan,
          async (plan, feedback) => {
            feedbacks.push(feedback);
            const start = observed.length;
            agent.followup({
              id: globalThis.crypto.randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: '上一版计划未通过 schema 校验，请依据反馈输出修订后的 JSON 计划数组：\n' + feedback }],
              source: { kind: 'user' },
            });
            await agent.whenIdle();
            const messages = observed
              .slice(start)
              .filter((event) => event && event.type === 'assistant/message')
              .map(assistantText)
              .filter((text) => typeof text === 'string' && text.trim().length > 0);
            assert.ok(messages.length > 0, '每次修订回合必须产生真实 assistant 消息');
            const text = messages[messages.length - 1];
            try {
              return JSON.parse(text);
            } catch (error) {
              throw new Error('修订回复不是 JSON 计划: ' + text.slice(0, 200));
            }
          },
          PLAN_SCHEMA,
        );

        assert.equal(refineResult.valid, true);
        assert.equal(refineResult.attempts, 2, '两次真实修订后收敛');
        assert.equal(feedbacks.length, 2);
        assert.ok(feedbacks[0].includes('$[1].tool [required]'));
        assert.ok(feedbacks[0].includes('$[1].args [required]'));
        assert.ok(feedbacks[1].includes('$[1].tool [enum]'));
        assert.equal(feedbacks[1].includes('[required]'), false, '第二次反馈只应包含当前 enum 违例');
        near(assert, service.scorePlan(refineResult.plan, REFERENCE_PLAN).f1, 1, '真实修订产物 f1');
      },
      after: async (agent, { requests, events }) => {
        assert.equal(agent.id, agentId);
        assert.equal(requests.length, 3, '两次修订请求 + 一次真实任务请求');
        assert.equal(events.filter((event) => event.type === 'turn/start').length, 3);
        assert.equal(events.filter((event) => event.type === 'turn/end').length, 3);
        assert.equal(events.filter((event) => event.type === 'assistant/message').length, 3);
        for (const event of events.filter((candidate) => candidate.type === 'turn/end')) {
          assert.equal(event.data.reason.kind, 'completed', '真实回合必须正常完成');
        }

        // 反馈/任务提示必须作为 user 消息实际进入对应模型请求：
        // 不能只断言它在 assistant/tool schema 或历史拼接中出现；历史重复不算本轮注入。
        const firstUsers = userTexts(requests[0]);
        const secondUsers = userTexts(requests[1]);
        const thirdUsers = userTexts(requests[2]);
        assert.ok(firstUsers.some((text) => text.includes('Plan failed schema validation')), '第一次修订请求必须收到插件反馈');
        assert.ok(firstUsers.some((text) => text.includes('$[1].tool [required]')));
        assert.ok(firstUsers.some((text) => text.includes('$[1].args [required]')));
        assert.ok(secondUsers.some((text) => text.includes('$[1].tool [enum]')), '第二次修订请求必须收到第二轮反馈');
        assert.ok(secondUsers.some((text) => text.includes('$[1].tool [enum]') && !text.includes('[required]')));
        assert.ok(thirdUsers.some((text) => text.includes(prompt)), '任务提示必须作为真实用户输入送达');
        assert.ok(thirdUsers.some((text) => text.includes(prompt) && !text.includes('Plan failed schema validation')));
        assert.ok(requestText(requests[0]).includes('$[1].tool [required]'));
        assert.ok(requestText(requests[1]).includes('$[1].tool [enum]'));
        assert.ok(requestText(requests[2]).includes(prompt));

        // 真实 turn/step 生命周期。
        const turnStarts = events.filter((event) => event.type === 'turn/start').map((event) => event.data.turn);
        const turnEnds = events.filter((event) => event.type === 'turn/end').map((event) => event.data.turn);
        assert.deepEqual([...turnStarts].sort(), [...turnEnds].sort());
        for (const turn of turnStarts) {
          assert.ok(events.some((event) => event.type === 'step/start' && event.data.turn === turn));
          assert.ok(events.some((event) => event.type === 'step/end' && event.data.turn === turn));
        }

        // 插件从真实 session/event 记录执行反馈，而不是只暴露空接口。
        const rows = service.records(agent.id);
        const stepEnds = rows.filter((row) => row.kind === 'step-end');
        assert.ok(stepEnds.length >= 3, '插件必须记录三个真实回合的 step/end；实际 ' + stepEnds.length);
        const summary = service.summary(agent.id);
        assert.equal(summary.total, rows.length);
        assert.equal(summary.total, stepEnds.length);

        // 真实产出计划的 F1 与分组聚合（独立数值推导：partial=[REF0] => P=1,R=1/4,F1=2/5）。
        const partial = service.scorePlan([REFERENCE_PLAN[0]], REFERENCE_PLAN);
        near(assert, partial.precision, 1, 'integration partial precision');
        near(assert, partial.recall, 0.25, 'integration partial recall');
        near(assert, partial.f1, 0.4, 'integration partial f1');
        const crossSite = service.aggregate([
          { predicted: refineResult.plan, reference: REFERENCE_PLAN, group: 'IJROBP' },
          { predicted: [REFERENCE_PLAN[0]], reference: REFERENCE_PLAN, group: 'prostate' },
        ]);
        assert.equal(crossSite.ok, true);
        near(assert, crossSite.groups.IJROBP.meanF1, 1, 'integration IJROBP meanF1');
        near(assert, crossSite.groups.prostate.meanF1, 0.4, 'integration prostate meanF1');
        near(assert, crossSite.overallMeanF1, 0.7, 'integration overallMeanF1');
        assert.ok(crossSite.groups.prostate.meanF1 < crossSite.groups.IJROBP.meanF1, '真实回合产出下也必须暴露跨域退化');

        // 会话回放：原生 sessionQuery.readSession 必须能读回并校验完整事件日志。
        assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', '需要真实 ctx.sessionQuery.readSession');
        const replay = await ctx.sessionQuery.readSession(agent.id);
        assert.equal(replay.session.id, agent.id);
        assert.ok(Array.isArray(replay.events) && replay.events.length >= events.length, '回放日志必须包含全部实时事件');
        assert.equal(replay.events.filter((event) => event.type === 'turn/start').length, 3);
        assert.equal(replay.events.filter((event) => event.type === 'step/end').length, 3);
        assert.equal(replay.events.filter((event) => event.type === 'assistant/message').length, 3);
        const seqs = replay.events.map((event) => event.seq);
        for (let index = 1; index < seqs.length; index += 1) {
          assert.equal(seqs[index], seqs[index - 1] + 1, '回放事件的 seq 必须连续');
        }
      },
    });
  } finally {
    stopObserve?.();
  }

  return {
    entryId,
    mechanism: 'bounded-self-refine-driven-via-real-agent-requests',
    realModelRequests: 3,
    convergeAttempts: refineResult && refineResult.attempts,
    replayedSession: agentId,
  };
}