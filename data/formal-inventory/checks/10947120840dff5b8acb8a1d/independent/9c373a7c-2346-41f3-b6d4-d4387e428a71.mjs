// LOCKED: false
// 独立验收：DrugAgent 评价反馈服务（role=evaluationFeedback）。
// 不导入插件源码或自测纯函数；只通过当前 ctx 中已安装的真实服务与真实 DSH 会话语义验证行为。

const SERVICE_NAME = 'drugagentEvalFeedback';

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
    .join('\n');
}

async function settle(fn, predicate, attempts = 20) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    last = fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  return last;
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(entryId, 'entryId required');

  // 1) 真实注册表中的服务（带插件前缀），不是手工构造的 ctx 服务
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && typeof svc === 'object', `ctx.reflect.get(${SERVICE_NAME}) 应返回真实服务`);
  for (const m of ['recordEvent', 'setBaseline', 'setIdeas', 'getIdeas', 'summarize', 'evaluate', 'report', 'reports', 'reset']) {
    assert.equal(typeof svc[m], 'function', `服务应暴露 ${m}() 方法`);
  }

  // 2) 真实宿主会话（store-owned），不手工 ctx.emit
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '真实 session.append 必须可用');
  assert.ok(session.header && typeof session.header.cwd === 'string' && session.header.cwd.length > 0, '真实会话应带 cwd');
  svc.reset(session);

  // 3) 提交有效性三条规则：真实服务 evaluate 路径 + 基线状态
  svc.setBaseline(session, 0.9); // 容差 0.1 → floor 0.81
  const passCase = svc.evaluate(session, {
    codeRanWithoutError: true,
    producedSubmissionFile: true,
    formatCompliant: true,
    score: 0.88,
  });
  assert.equal(passCase.valid, true, '0.88 不低于基线 10% 以内，应判有效');
  assert.deepEqual(passCase.reasons, [], '有效提交不应带拒绝原因');

  const belowFloor = svc.evaluate(session, {
    codeRanWithoutError: true,
    producedSubmissionFile: true,
    formatCompliant: true,
    score: 0.7,
  });
  assert.equal(belowFloor.valid, false, '0.7 低于 0.9 基线的 10% 容差，应判无效');
  assert.ok(belowFloor.reasons.includes('performance-below-baseline-tolerance'), '应给出性能低于基线容差的原因');

  // 规则一：无 bug 且产出提交文件；规则二：格式合规。逐条反例。
  const noFile = svc.evaluate(session, {
    codeRanWithoutError: true,
    producedSubmissionFile: false,
    formatCompliant: true,
    score: 0.95,
  });
  assert.equal(noFile.valid, false, '缺少提交文件必须判无效');
  assert.ok(noFile.reasons.includes('missing-submission-file'));

  const codeError = svc.evaluate(session, {
    codeRanWithoutError: false,
    producedSubmissionFile: true,
    formatCompliant: true,
    score: 0.95,
  });
  assert.equal(codeError.valid, false, '代码运行报错必须判无效');
  assert.ok(codeError.reasons.includes('code-error'));

  const badFormat = svc.evaluate(session, {
    codeRanWithoutError: true,
    producedSubmissionFile: true,
    formatCompliant: false,
    score: 0.95,
  });
  assert.equal(badFormat.valid, false, '格式不合规必须判无效');
  assert.ok(badFormat.reasons.includes('format-noncompliant'));

  // 缺少性能证据属于无效，必须显式给出原因而不是静默放过
  const noPerf = svc.evaluate(session, { codeRanWithoutError: true, producedSubmissionFile: true, formatCompliant: true });
  assert.equal(noPerf.valid, false, '缺少 score/baseline 必须判无效');
  assert.ok(noPerf.reasons.includes('missing-performance-evidence'));

  // 输入契约反例
  assert.throws(() => svc.evaluate(session, { codeRanWithoutError: 'yes' }), TypeError, '非布尔标志必须拒绝');
  assert.throws(() => svc.evaluate(session, { codeRanWithoutError: true, producedSubmissionFile: true, formatCompliant: true, score: 0.9, baselineScore: 0.9, tolerance: -1 }), TypeError, '负容差必须拒绝');

  // 4) 性能报告 / 失败报告切换 + 想法集反馈（Planner 依据报告修订 idea space）
  svc.setIdeas(session, [
    { id: 'idea-lr', status: 'pending' },
    { id: 'idea-gnn', status: 'pending' },
  ]);
  assert.equal(svc.getIdeas(session).length, 2, 'setIdeas 应真实落地想法集');

  const perfReport = svc.report(session, { ideaId: 'idea-lr', validity: passCase, score: 0.88 });
  assert.equal(perfReport.kind, 'performance', '关键功能齐全时应产出性能报告');
  const afterPerf = svc.getIdeas(session);
  assert.equal(afterPerf[0].status, 'tried', '性能报告应把该想法标记为已尝试');
  assert.equal(afterPerf[0].score, 0.88, '性能报告应把分数写回想法');
  assert.equal(afterPerf[1].status, 'pending', '未评估的想法不应被改动');

  const failReport = svc.report(session, {
    ideaId: 'idea-gnn',
    missingCapabilities: ['protein-featurizer'],
    failureType: 'domain',
  });
  assert.equal(failReport.kind, 'failure', '关键功能缺失时必须改为失败报告');
  assert.ok(failReport.missingCapabilities.includes('protein-featurizer'), '失败报告应保留缺失能力清单');
  assert.equal(failReport.failureType, 'domain', '失败报告应保留四类归类之一');
  const afterFail = svc.getIdeas(session);
  assert.equal(afterFail[1].status, 'discarded', '失败报告应丢弃不可行想法');
  assert.equal(afterFail[0].status, 'tried', '已评估想法不应被失败报告回退');

  // 四类错误归类入口只接受声明集合；非法归类必须拒绝而不是静默丢弃
  assert.throws(
    () => svc.report(session, { ideaId: 'idea-gnn', missingCapabilities: ['x'], failureType: 'not-a-real-type' }),
    TypeError,
    '非法 failureType 必须拒绝',
  );
  assert.equal(svc.reports(session).length, 2, '被拒绝的报告不应写入报告历史');

  // 5) 真实会话事件观察：回合/步骤累计必须来自真实 append 的事件
  const before = svc.summarize(session);
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  const observed = await settle(() => svc.summarize(session), (s) => s.turns >= 1 && s.steps >= 1);
  assert.equal(observed.turns, before.turns + 1, '真实 turn/start 事件应使回合计数 +1');
  assert.equal(observed.steps, before.steps + 1, '真实 step/start 事件应使步骤计数 +1');

  // 6) 报告必须由真实事件统计驱动，而不是空壳
  const drivenReport = svc.report(session, { ideaId: 'idea-lr' });
  assert.equal(drivenReport.stats.steps, observed.steps, '报告统计应等于真实观察到的步骤数');
  assert.equal(drivenReport.stats.turns, observed.turns, '报告统计应等于真实观察到的回合数');

  // 7) reset 边界：清理后统计归零
  svc.reset(session);
  const cleared = svc.summarize(session);
  assert.equal(cleared.turns, 0, 'reset 后回合计数应归零');
  assert.equal(cleared.steps, 0, 'reset 后步骤计数应归零');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(entryId, 'entryId required');

  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && typeof svc.summarize === 'function', '全新 Profile 中也必须能读到已安装的评价服务');

  let seenSession = null;
  const task = await runTask({
    prompt: '用 bash 运行一次会失败的探测命令，然后把提交评分整理成反馈报告。',
    responses: [
      {
        tool: 'bash',
        arguments: { command: 'echo drugagent-probe; exit 3', description: '运行一次预期失败的探测命令' },
      },
      '探测命令以非零码结束，提交评分 0.88。',
    ],
    before(agent) {
      assert.ok(agent && agent.session, 'before 必须拿到真实完整 Agent');
      seenSession = agent.session;
      const defs = ctx.tools.definitions(agent);
      const bash = defs.find((d) => d && d.name === 'bash');
      assert.ok(bash, '真实工具注册表中应存在 bash 工具');
      const schemaText = JSON.stringify(bash.parameters ?? bash.inputSchema ?? {});
      assert.ok(schemaText.includes('"command"'), 'bash 必须要求 command 参数');
      assert.ok(schemaText.includes('"description"'), 'bash 必须要求 description 参数');
      // 真实服务设定任务输入：基线分与想法集
      svc.reset(agent.session);
      svc.setBaseline(agent.session, 0.9);
      svc.setIdeas(agent.session, [{ id: 'idea-bash', status: 'pending' }]);
      assert.equal(svc.getIdeas(agent.session)[0].status, 'pending', 'before 阶段应能写入真实想法集');
    },
    after(agent, { requests, events }) {
      assert.ok(agent && agent.session === seenSession, 'after 必须拿到同一真实 Agent 会话');

      // 真实用户输入进入模型请求正文（只读 content 文本块，不递归整段对象）
      const firstText = (requests?.[0]?.messages ?? [])
        .flatMap((m) => (typeof m.content === 'string' ? [m.content] : Array.isArray(m.content) ? m.content : []))
        .filter((b) => b && typeof b === 'object' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
      assert.ok(firstText.includes('用 bash 运行一次会失败的探测命令'), '模型请求正文应包含真实任务输入');

      // 真实事件：tool/call 与 tool/result 由宿主产生，失败保留为反例
      const callEvent = events.find((e) => e.type === 'tool/call');
      assert.ok(callEvent, '真实回合应产生 tool/call 事件');
      assert.equal(callEvent.data.name, 'bash', '真实工具调用应指向 bash');
      const resultEvent = events.find((e) => e.type === 'tool/result');
      assert.ok(resultEvent, '真实回合应产生 tool/result 事件');
      const resultText = textOfContent(resultEvent.data.message.content);
      assert.ok(resultText.includes('[exit code: 3]'), `失败命令的实际结果应在正文中: ${resultText.slice(0, 200)}`);

      // 核心机制：服务对真实工具活动的累计
      const stats = svc.summarize(agent.session);
      assert.equal(stats.toolCalls, 1, `服务应从真实会话事件累计到 1 次工具调用，实际 ${stats.toolCalls}`);
      assert.equal(stats.toolFailures, 0, '非零退出码是正文而非 tool error，不应计为工具失败');

      // 反馈闭环：报告由真实事件统计驱动，并据此修订想法集
      const report = svc.report(agent.session, { ideaId: 'idea-bash', missingCapabilities: ['protein-featurizer'], failureType: 'debugging' });
      assert.equal(report.kind, 'failure', '关键功能缺失时应产出失败报告');
      assert.equal(report.stats.toolCalls, 1, '报告的统计应来自真实工具调用');
      const ideas = svc.getIdeas(agent.session);
      assert.equal(ideas.length, 1, '想法集应仍为 before 阶段设定的那一项');
      assert.equal(ideas[0].status, 'discarded', '失败报告应真实驱动想法集丢弃该想法');

      // 三条规则判定：同一真实会话基线 0.9
      const ok = svc.evaluate(agent.session, { codeRanWithoutError: true, producedSubmissionFile: true, formatCompliant: true, score: 0.88 });
      assert.equal(ok.valid, true, '0.88 相对真实基线 0.9 应在 10% 容差内判为有效');
      const bad = svc.evaluate(agent.session, { codeRanWithoutError: true, producedSubmissionFile: true, formatCompliant: true, score: 0.5 });
      assert.equal(bad.valid, false, '0.5 相对真实基线 0.9 必须判无效');
      assert.ok(bad.reasons.includes('performance-below-baseline-tolerance'));
    },
  });

  assert.ok(Array.isArray(task.requests) && task.requests.length >= 1, 'runTask 应返回真实模型请求');
  assert.ok(Array.isArray(task.events) && task.events.length >= 1, 'runTask 应返回真实会话事件');
}