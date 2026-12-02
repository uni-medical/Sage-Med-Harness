// LOCKED: false
/**
 * 独立验收：bioresearcher-eval-feedback（role=evaluationFeedback）。
 *
 * 论文依据：BioResearcher 的 protocol 五维质量评分（completeness / detail / correctness /
 * logical soundness / structure）、code execution 成功率与错误四级分级（Table 1）、以及
 * reviewer 的 accept/revise 迭代上限（max 6 rounds）。本 Entry 声明把这些评价逻辑做成
 * 确定性反馈服务，并从真实 DSH 会话事件聚合 step 级记录、token、耗时、失败与重复工具调用。
 *
 * 覆盖：
 *   runtimeCheck  —— 真实 ctx 服务 + 真实 session.append 发布的 session/event；
 *                    逐会话聚合、重复调用判定（含参数敏感反例）、失败识别、usage 汇总、
 *                    reviewer 决策阈值、以及五维/错误分级计算函数经服务暴露后的实际数值。
 *   integrationCheck —— 真实 Agent 回合（runTask）：模型工具调用驱动一次真实失败命令，
 *                    after 中把服务报告与独立计数的事件逐项比对，验证反馈确实来自真实执行。
 */
const SERVICE = 'bioresearcherEvalFeedback.service';

function assertLike(cond, message) {
  if (!cond) throw new Error(message);
}

async function makeSession(ctx, assertLikeFn) {
  assertLikeFn(typeof ctx.sessions?.create === 'function', 'ctx.sessions.create 必须存在');
  const created = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const session = created && typeof created.append === 'function' ? created : created?.session;
  assertLikeFn(session && typeof session.append === 'function', 'ctx.sessions.create 必须返回可 append 的真实会话');
  return session;
}

function sessionIdOf(session) {
  return session?.id ?? session?.sessionId ?? session?.header?.id ?? null;
}

function suggestionCodes(report) {
  return Array.isArray(report?.suggestions) ? report.suggestions.map((s) => s?.code) : [];
}

/** 模型可见正文：只读 messages[].content 中的文本块。 */
function messageTexts(request) {
  const texts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') texts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block.text === 'string') texts.push(block.text);
      }
    }
  }
  return texts;
}

function countType(events, type) {
  return (events ?? []).filter((e) => e?.type === type).length;
}

function sumUsage(events) {
  let inputTokens = 0;
  let outputTokens = 0;
  let seen = 0;
  for (const event of events ?? []) {
    const usage = event?.data?.usage ?? event?.usage;
    if (!usage || typeof usage !== 'object') continue;
    if (Number.isFinite(usage.inputTokens)) {
      inputTokens += usage.inputTokens;
      seen += 1;
    }
    if (Number.isFinite(usage.outputTokens)) {
      outputTokens += usage.outputTokens;
      seen += 1;
    }
  }
  return { inputTokens, outputTokens, seen };
}

function toolDefinitionList(definitions) {
  if (Array.isArray(definitions)) return definitions;
  if (Array.isArray(definitions?.tools)) return definitions.tools;
  if (Array.isArray(definitions?.definitions)) return definitions.definitions;
  return [];
}

function requiredParams(definition) {
  const schema = definition?.parameters ?? definition?.inputSchema ?? definition?.schema ?? {};
  const required = schema?.required;
  return Array.isArray(required) ? required : [];
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback', '该 Entry 的角色必须是 evaluationFeedback');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `插件必须在真实 ctx 上注册服务 ${SERVICE}`);
  for (const method of ['record', 'report', 'reports', 'decide']) {
    assert.equal(typeof service[method], 'function', `服务必须暴露 ${method}()`);
  }

  // ---- 拒绝路径 ----
  assert.throws(() => service.report(''), TypeError, '空 sessionId 必须被拒绝');
  assert.throws(() => service.record(123, {}), TypeError, '非字符串 sessionId 必须被拒绝');

  // ---- 会话 A：真实 session.append 发布 session/event，含两次相同工具调用 ----
  const sessionA = await makeSession(ctx, assert);
  const idA = sessionIdOf(sessionA);
  assert.ok(typeof idA === 'string' && idA.length > 0, '真实会话必须有 id');

  sessionA.append('turn/start', { turn: 0 });
  sessionA.append('step/start', { turn: 0, step: 0 });
  sessionA.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'runtime-a-call-1',
    name: 'bash',
    arguments: JSON.stringify({ description: '列目录', command: 'ls' })
  });
  sessionA.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'runtime-a-call-2',
    name: 'bash',
    arguments: JSON.stringify({ description: '列目录', command: 'ls' })
  });
  sessionA.append('step/end', { turn: 0, step: 0 });

  const reportA = service.report(idA);
  assert.ok(reportA && typeof reportA === 'object', '真实会话必须产出可读报告');
  assert.equal(reportA.sessionId, idA, '报告必须按会话归属');
  assert.equal(reportA.turns, 1, 'turn/start 必须计为 1 个 turn');
  assert.equal(reportA.steps, 1, 'step/start 必须计为 1 个 step');
  assert.equal(reportA.toolCalls, 2, '两次 tool/call 必须计为 2 次工具调用');
  assert.ok(
    Number.isInteger(reportA.repeatedToolCalls) && reportA.repeatedToolCalls >= 1,
    '连续两次完全相同的工具调用必须被识别为重复调用'
  );
  assert.ok(
    suggestionCodes(reportA).includes('repeated-tool-calls'),
    '重复调用必须产生 repeated-tool-calls 改进建议'
  );
  assert.ok(Number.isFinite(reportA.elapsedMs) && reportA.elapsedMs >= 0, '报告必须给出耗时');
  assert.ok(Array.isArray(reportA.errors), '报告必须给出错误列表');

  // ---- 会话 B（反例）：同名但参数不同的调用不是重复调用 ----
  const sessionB = await makeSession(ctx, assert);
  const idB = sessionIdOf(sessionB);
  sessionB.append('turn/start', { turn: 0 });
  sessionB.append('step/start', { turn: 0, step: 0 });
  sessionB.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'runtime-b-call-1',
    name: 'bash',
    arguments: JSON.stringify({ description: '列目录', command: 'ls' })
  });
  sessionB.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'runtime-b-call-2',
    name: 'bash',
    arguments: JSON.stringify({ description: '当前目录', command: 'pwd' })
  });
  const reportB = service.report(idB);
  assert.ok(reportB, '会话 B 必须产出报告');
  assert.notEqual(reportA.sessionId, reportB.sessionId, '不同会话必须有独立记录');
  assert.equal(reportB.toolCalls, 2);
  assert.equal(
    reportB.repeatedToolCalls,
    0,
    '同名但 arguments 不同的两次调用不是重复调用（真实 tool/call 的 arguments 必须参与签名）'
  );

  // ---- 会话 C：token 用量汇总 + tool/result 失败识别 + 错误分级 ----
  const sessionC = await makeSession(ctx, assert);
  const idC = sessionIdOf(sessionC);
  sessionC.append('turn/start', { turn: 0 });

  service.record(idC, {
    type: 'assistant/message',
    data: { usage: { inputTokens: 120, outputTokens: 30 } }
  });
  service.record(idC, {
    type: 'assistant/message',
    data: { usage: { inputTokens: 400, outputTokens: 90, totalTokens: 500 } }
  });
  // 真实宿主失败以 tool/result + message.isError 表达；body 是模型可见正文
  service.record(idC, {
    type: 'tool/result',
    data: {
      turn: 0,
      step: 0,
      message: {
        role: 'tool',
        toolCallId: 'runtime-c-call-1',
        isError: true,
        content: [{ type: 'text', text: 'cannot open file: raw_counts.tsv' }]
      },
      error: { name: 'ToolError', code: 'ENOENT', reason: 'cannot open file: raw_counts.tsv' }
    }
  });

  const reportC = service.report(idC);
  assert.ok(reportC, '会话 C 必须产出报告');
  assert.equal(reportC.inputTokens, 520, '跨事件 input token 必须累加');
  assert.equal(reportC.outputTokens, 120, '跨事件 output token 必须累加');
  assert.equal(reportC.totalTokens, 650, 'total token 必须按 input+output 或事件 total 累加');
  assert.ok(reportC.toolFailures >= 1, '真实 tool/result 的 isError 失败必须计入失败数');
  assert.ok(
    suggestionCodes(reportC).includes('tool-failures'),
    '工具失败必须产生 tool-failures 建议'
  );
  assert.ok(reportC.errors.length >= 1, '失败必须记录错误条目');
  const level = reportC.errors[0].level;
  assert.ok(Number.isInteger(level) && level >= 1 && level <= 4, '错误条目必须带 1..4 的等级分级');

  // ---- 会话隔离：未知会话不得编造报告 ----
  const ghost = service.report('runtime-check:no-such-session');
  assert.ok(ghost === null || ghost === undefined, '未知会话不得编造报告');
  const all = service.reports();
  assert.ok(Array.isArray(all) && all.length >= 3, '报告列表必须包含全部已采集会话');
  assert.ok(all.some((r) => r.sessionId === idA) && all.some((r) => r.sessionId === idC));

  // ---- reviewer 决策：阈值驱动 accept / revise / exhaust ----
  const threshold = Number.isFinite(service.threshold) ? service.threshold : 4;
  const maxRounds = Number.isInteger(service.maxRounds) ? service.maxRounds : 6;
  assert.ok(threshold >= 1 && threshold <= 5, 'review 阈值必须在 [1,5]');
  assert.ok(maxRounds >= 1, 'maxRounds 必须为正');
  assert.equal(service.decide({ score: threshold, round: 0 }), 'accept', '达到阈值必须 accept');
  assert.equal(
    service.decide({ score: threshold, round: maxRounds }),
    'accept',
    '已达阈值的输出不因轮次被退回'
  );
  if (threshold > 1) {
    assert.equal(service.decide({ score: threshold - 1, round: 0 }), 'revise', '低于阈值必须 revise');
    assert.equal(
      service.decide({ score: threshold - 1, round: maxRounds }),
      'exhaust',
      '低于阈值且轮次耗尽必须 exhaust'
    );
  }

  // ---- 五维评分与错误分级（经真实服务暴露，数值独立验算） ----
  assert.equal(service.completenessScore([{ existingSteps: 3, necessarySteps: 4 }]), 0.75);
  assert.equal(
    service.completenessScore([
      { existingSteps: 2, necessarySteps: 2 },
      { existingSteps: 1, necessarySteps: 2 }
    ]),
    0.75
  );
  assert.equal(
    service.correctnessScore({ correctSteps: 3, totalSteps: 4, avgSentencesPerStep: 10 }),
    0.75,
    'BP=1 时正确性应为正确步骤占比'
  );
  assert.equal(
    service.correctnessScore({ correctSteps: 4, totalSteps: 4, avgSentencesPerStep: 0.0001 }),
    0.5,
    'BP 下限 0.5 必须生效'
  );
  assert.equal(service.logicalSoundnessScore({ reasonableSteps: 3, totalSteps: 4 }), 0.75);
  assert.equal(
    service.protocolOverallScore({
      completeness: 0.6,
      detail: 0.9,
      correctness: 0.8,
      logicalSoundness: 0.95,
      structure: 0.9
    }),
    4.15,
    '总体分必须为五维之和'
  );
  assert.throws(() => service.protocolOverallScore({ completeness: 0.6 }), TypeError);
  assert.equal(service.executionSuccessRate([{ success: true }, { success: false }]), 0.5);
  assert.equal(service.classifyExecutionError('cannot open file: a.csv'), 1);
  assert.equal(service.classifyExecutionError('syntax error in line 3'), 2);
  assert.equal(service.classifyExecutionError('subscript out of bounds'), 3);
  const dist = service.errorLevelDistribution([
    { success: true },
    { success: false, error: 'cannot open file' },
    { success: false, error: 'subscript out of bounds' }
  ]);
  assert.equal(dist[0], 1, '成功任务落入 level 0');
  assert.equal(dist[1], 1, '文件缺失落入 level 1');
  assert.equal(dist[3], 1, '越界落入 level 3');

  if (typeof sessionA.dispose === 'function') await sessionA.dispose();
  if (typeof sessionB.dispose === 'function') await sessionB.dispose();
  if (typeof sessionC.dispose === 'function') await sessionC.dispose();
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', '该 Entry 的角色必须是 evaluationFeedback');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service.report === 'function', `集成回合必须能读取 ${SERVICE}`);

  let agentSessionId = null;
  const reportSeen = { value: null };

  const result = await runTask({
    prompt: '请执行一条会失败的命令，然后确认失败并结束。',
    responses: [
      {
        tool: 'bash',
        arguments: { description: '运行会失败的命令', command: 'echo doomed; exit 3' }
      },
      '命令以非零退出码结束，失败已确认。'
    ],
    before(agent) {
      agentSessionId = agent?.sessionId ?? agent?.session?.id ?? null;
      const definitions = toolDefinitionList(ctx.tools.definitions(agent));
      const bash = definitions.find((d) => d?.name === 'bash');
      assert.ok(bash, '真实 Profile 必须提供 bash 工具');
      const required = requiredParams(bash);
      assert.ok(
        required.includes('description') && required.includes('command'),
        'bash 契约要求 description 与 command 两个必填参数'
      );
    },
    after(agent, { events }) {
      const sessionId = agentSessionId ?? agent?.sessionId ?? agent?.session?.id ?? null;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, '真实 Agent 必须有会话 id');
      const report = service.report(sessionId);
      reportSeen.value = report;
      assert.ok(report, '真实 Agent 回合必须被反馈服务采集为会话报告');

      const toolCalls = countType(events, 'tool/call');
      assert.ok(toolCalls >= 1, '真实回合必须产生 tool/call 事件');
      assert.equal(report.toolCalls, toolCalls, '报告的工具调用数必须与真实事件独立计数一致');

      const turns = countType(events, 'turn/start');
      if (turns > 0) assert.equal(report.turns, turns, '报告 turn 数必须与真实事件一致');
      const steps = countType(events, 'step/start');
      if (steps > 0) assert.equal(report.steps, steps, '报告 step 数必须与真实事件一致');

      const usage = sumUsage(events);
      if (usage.seen > 0) {
        assert.equal(report.inputTokens, usage.inputTokens, '报告 input token 必须与真实事件 usage 一致');
        assert.equal(report.outputTokens, usage.outputTokens, '报告 output token 必须与真实事件 usage 一致');
      } else {
        assert.ok(Number.isFinite(report.inputTokens) && Number.isFinite(report.outputTokens));
      }

      assert.ok(
        report.toolFailures >= 1,
        '真实 bash 以 [exit code: 3] 失败的执行必须被识别为工具失败'
      );
      assert.ok(
        suggestionCodes(report).includes('tool-failures'),
        '真实失败执行必须产出 tool-failures 改进建议'
      );
      assert.ok(report.errors.length >= 1, '真实失败执行必须记录可读错误条目');
    }
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 必须返回真实请求与事件');
  assert.ok(result.requests.length >= 2, '工具调用回合必须产生新一轮模型请求');
  const sawFailureText = result.requests.some((request) =>
    messageTexts(request).some((text) => /\[exit code: 3\]/.test(text))
  );
  assert.ok(sawFailureText, '模型可见历史必须包含真实失败命令的 [exit code: 3] 结果');
  assert.ok(reportSeen.value, 'after() 中必须已读取到真实会话报告');
}