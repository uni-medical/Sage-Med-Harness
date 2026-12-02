// 独立验收：evaluationFeedback 角色（MA-RAG Solver/Ranking 评分 + 一致性门控）。
// 只通过已安装 Profile 的真实 ctx 调用服务、真实 Session/Agent 与真实事件，
// 不导入插件源码、不复制 tests.mjs、不注入假 ctx、不调用外部模型。
//
// 机制契约（来自 manifest/paper）：
//   - apply(ctx, config) 以唯一名称 maragEvalFeedback 暴露服务；
//   - Qint = -mean(token logprob)；无 token logprob 时必须为 null，不得伪造；
//   - Qext 仅在注入 verifier 时有 [0,10] 整数；未注入时为 null；
//   - 排序按 score 降序（Qext 优先，否则 Qint），同分按文本更短、再按原始下标；
//   - 一致性门控：maxProb = 最大加权选项占比；maxProb < epsilon 时触发检索；
//   - 轮次记录按真实 sessionId 分组，step/end 的候选来自该步真实 assistant 文本。

const SERVICE = 'maragEvalFeedback';

function textFromMessage(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function appendUser(session, text) {
  session.append(
    'user/message',
    {
      id: `acceptance-user-${globalThis.crypto.randomUUID()}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' },
  );
}

// 真实 assistant/message 事件：data 为 {turn, step, message, stream}。
// 这里不是合成的 data.candidates；候选答案必须由实现从该 message/stream 推导。
function appendAssistant(session, turn, step, text) {
  const messageId = `acceptance-assistant-${globalThis.crypto.randomUUID()}`;
  session.append(
    'assistant/message',
    {
      turn,
      step,
      message: {
        id: messageId,
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'acceptance-check', model: 'deterministic' },
      },
      stream: [{ type: 'text-chunks', time0: 0, index: 0, dt: [1], texts: [text] }],
    },
    { surfaceOp: 'append' },
  );
}

function serviceOf(ctx, assert) {
  const service = ctx.reflect.get(SERVICE);
  assert.ok(
    service && typeof service === 'object',
    `entry 必须通过 ctx.provide('${SERVICE}', service) 暴露真实服务`,
  );
  for (const method of [
    'scoreCandidates',
    'rankHistory',
    'consistencyGate',
    'getRoundReport',
    'reset',
  ]) {
    assert.equal(
      typeof service[method],
      'function',
      `${SERVICE}.${method} 必须是可调用的真实服务方法`,
    );
  }
  return service;
}

function near(assert, actual, expected, message) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) < 1e-9,
    `${message}：期望 ${expected}，实际 ${actual}`,
  );
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback', '本检查只接受 evaluationFeedback 角色');
  const service = serviceOf(ctx, assert);

  // ---- 1. Qint / Qext / 排序 / history 文本（宿主显式提供 token logprob 的场景）----
  const scored = service.scoreCandidates('Which pharyngeal arch gives rise to the recurrent laryngeal nerve?', [
    {
      text: 'It derives from the 3rd and 4th arches. <answer>A</answer>',
      logprobs: [-1.5, -1.8],
    },
    {
      text: 'It derives from the 6th pharyngeal arch. <answer>B</answer>',
      logprobs: [-0.2, -0.3],
    },
  ]);
  assert.equal(scored.length, 2, 'scoreCandidates 必须为每个候选返回一条评分');
  near(assert, scored[0].qint, 1.65, 'Qint 必须等于 -mean(token logprob)（候选 1）');
  near(assert, scored[1].qint, 0.25, 'Qint 必须等于 -mean(token logprob)（候选 2）');
  assert.equal(scored[0].option, 'A', '必须从 <answer>X</answer> 提取最终选项 A');
  assert.equal(scored[1].option, 'B', '必须从 <answer>X</answer> 提取最终选项 B');
  assert.ok(
    scored.every((candidate) => candidate.qext === null),
    '未注入 verifier 时 Qext 必须为 null（manifest 声明），不得伪造外部评分',
  );

  const { ranked, historyText } = service.rankHistory(scored);
  assert.equal(ranked.length, 2, 'rankHistory 必须保留全部候选');
  assert.match(
    String(ranked[0].text),
    /6th pharyngeal arch/,
    '排序必须让 Qint 更高（0.25 > 1.65 的负熵更小）的候选排第一',
  );
  assert.ok(
    String(historyText).indexOf('6th pharyngeal arch') <
      String(historyText).indexOf('3rd and 4th'),
    'historyText 必须按排名顺序写入真实候选文本',
  );
  assert.match(String(historyText), /0\.25/, 'historyText 必须包含候选 2 的真实 Qint 0.25');
  assert.match(String(historyText), /1\.65/, 'historyText 必须包含候选 1 的真实 Qint 1.65');

  // ---- 2. 一致性门控的独立算术 ----
  const majority = service.consistencyGate(
    service.scoreCandidates('q', [
      { text: 'first <answer>A</answer>' },
      { text: 'second <answer>A</answer>' },
      { text: 'third <answer>B</answer>' },
    ]),
  );
  near(assert, majority.maxProb, 2 / 3, 'A,A,B 的最大选项占比必须是 2/3');
  assert.equal(majority.option, 'A', 'A,A,B 的多数选项必须是 A');

  const split = service.consistencyGate(
    service.scoreCandidates('q', [
      { text: 'one <answer>A</answer>' },
      { text: 'two <answer>B</answer>' },
      { text: 'three <answer>C</answer>' },
      { text: 'four <answer>D</answer>' },
    ]),
  );
  near(assert, split.maxProb, 0.25, '四选项各一票时最大占比必须是 0.25');
  const epsilon =
    typeof service.epsilon === 'number'
      ? service.epsilon
      : typeof split.epsilon === 'number'
        ? split.epsilon
        : undefined;
  assert.ok(
    typeof epsilon === 'number' && epsilon > 0 && epsilon <= 1,
    `epsilon 必须是 (0,1] 内的真实阈值，实际 ${String(epsilon)}`,
  );
  assert.equal(
    split.triggerRetrieval,
    0.25 < epsilon,
    `门控必须严格按 maxProb(${split.maxProb}) < epsilon(${epsilon}) 判定`,
  );

  const unanimous = service.consistencyGate(
    service.scoreCandidates('q', [
      { text: 'one <answer>A</answer>' },
      { text: 'two <answer>A</answer>' },
      { text: 'three <answer>A</answer>' },
    ]),
  );
  near(assert, unanimous.maxProb, 1, '三个候选同为 A 时 maxProb 必须是 1');
  assert.equal(unanimous.triggerRetrieval, false, '全体一致时不得触发检索（epsilon <= 1）');

  const empty = service.consistencyGate([]);
  assert.equal(empty.maxProb, 0, '空候选集没有共识，maxProb 必须是 0');
  assert.equal(empty.triggerRetrieval, true, '空候选集（无任何共识）必须触发检索');

  const unparsed = service.consistencyGate(
    service.scoreCandidates('q', [{ text: 'I cannot determine the answer.' }]),
  );
  assert.equal(unparsed.maxProb, 0, '无最终选项的候选无法构成共识，maxProb 必须是 0');
  assert.equal(unparsed.triggerRetrieval, true, '无可解析选项时必须触发检索而不是静默通过');

  // ---- 3. 真实 session + 真实事件：step/end 必须从 assistant 文本得到候选 ----
  const cwd = process.cwd();
  const session = ctx.sessions.create(undefined, { meta: { cwd } });
  session.append('turn/start', { turn: 1 });
  appendUser(session, 'Which arch gives rise to the RLN?');
  session.append('step/start', { turn: 1, step: 1 });
  appendAssistant(session, 1, 1, 'The RLN arises from the 6th pharyngeal arch. <answer>B</answer>');
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

  const first = service.getRoundReport(session.id);
  assert.ok(
    first,
    '真实 step/end（仅 {turn,step} + assistant/message）必须产生轮次记录；不得依赖宿主不存在的 data.candidates',
  );
  assert.equal(first.sessionId, session.id, '轮次记录必须按真实 sessionId 分组');
  assert.ok(Number.isInteger(first.round) && first.round >= 1, '轮次编号必须从 1 开始');
  assert.equal(first.scored.length, 1, '该步只有一个真实 assistant 答案，必须只评一个候选');
  assert.equal(first.scored[0].option, 'B', '必须从真实 assistant 文本提取选项 B');
  assert.match(
    String(first.scored[0].text),
    /6th pharyngeal arch/,
    '候选文本必须来自真实 assistant/message，而不是合成 payload',
  );
  assert.ok(
    String(first.historyText).includes('6th pharyngeal arch'),
    'historyText 必须包含本轮真实候选文本',
  );
  near(assert, first.gate.maxProb, 1, '单一真实最终答案的 maxProb 必须是 1');
  assert.equal(first.gate.triggerRetrieval, false, '单一最终答案无冲突，不得触发检索');

  // 同一 session 的下一轮：只评本轮候选，不累积上一轮候选。
  session.append('turn/start', { turn: 2 });
  appendUser(session, 'Reconsider: is it the 3rd or 4th arch?');
  session.append('step/start', { turn: 2, step: 1 });
  appendAssistant(session, 2, 1, 'It is the 4th arch. <answer>A</answer>');
  session.append('step/end', { turn: 2, step: 1 });
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });

  const second = service.getRoundReport(session.id);
  assert.ok(second, '第二轮真实 step/end 必须产生新的轮次记录');
  assert.ok(second.round > first.round, '同一 session 的轮次编号必须递增');
  assert.equal(second.scored.length, 1, '每轮只评本轮候选，不得把历史候选重复计入');
  assert.equal(second.scored[0].option, 'A', '第二轮必须反映本轮真实答案 A');
  assert.ok(
    !second.scored.some((candidate) => candidate.option === 'B'),
    '第二轮不得残留上一轮候选 B',
  );
  assert.equal(second.sessionId, session.id, '第二轮仍属于同一真实 session');

  // ---- 4. 会话隔离与 reset ----
  const other = ctx.sessions.create(undefined, { meta: { cwd } });
  appendUser(other, 'Unrelated session question');
  assert.equal(
    service.getRoundReport(other.id),
    null,
    '尚未发生 step/end 的 session 不得出现轮次记录',
  );
  other.append('turn/start', { turn: 1 });
  other.append('step/start', { turn: 1, step: 1 });
  appendAssistant(other, 1, 1, 'The answer is C. <answer>C</answer>');
  other.append('step/end', { turn: 1, step: 1 });
  const otherReport = service.getRoundReport(other.id);
  assert.ok(otherReport, '另一个真实 session 的 step/end 必须产生自己的轮次记录');
  assert.equal(otherReport.scored[0].option, 'C', '另一 session 的候选必须来自它自己的 assistant 文本');
  assert.equal(
    service.getRoundReport(session.id).round,
    second.round,
    '写入 session B 不得覆盖 session A 的轮次',
  );

  service.reset(session.id);
  assert.equal(service.getRoundReport(session.id), null, 'reset(sessionId) 必须只清除该 session 的轮次');
  assert.ok(service.getRoundReport(other.id), 'reset(sessionId) 不得清除其他 session 的轮次');
  service.reset();
  assert.equal(service.getRoundReport(other.id), null, 'reset() 必须清除全部轮次记录');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback', '本检查只接受 evaluationFeedback 角色');
  const service = serviceOf(ctx, assert);

  const prompt =
    'A 47-year-old man has hoarseness after thyroid surgery. Which pharyngeal arch gives rise to the injured nerve? End with <answer>X</answer>.';
  const finalAnswer =
    'The injured nerve is the recurrent laryngeal nerve, which arises from the 6th pharyngeal arch. <answer>A</answer>';

  let reportBeforeTurn;
  const result = await runTask({
    prompt,
    responses: [
      {
        tool: 'todo_write',
        arguments: {
          todos: [{ content: 'identify the embryologic origin of the RLN', status: 'in_progress' }],
        },
      },
      finalAnswer,
    ],
    before: (agent) => {
      // 本角色只允许提供机制服务，原生 Agent 循环必须保留（不得用 AgentFactory 替换）。
      for (const method of [
        'cancel',
        'whenIdle',
        'runMaintenance',
        'send',
        'followup',
        'steer',
        'inject',
      ]) {
        assert.equal(
          typeof agent[method],
          'function',
          `真实任务必须仍由原生 Agent 驱动：缺少 agent.${method}`,
        );
      }
      assert.ok(agent.session && agent.session.id === agent.id, 'agent 必须持有真实 session');
      reportBeforeTurn = service.getRoundReport(agent.id);
      assert.equal(
        reportBeforeTurn,
        null,
        '真实 turn 开始前不得存在该 session 的反馈轮次（否则不是由本任务事件驱动）',
      );
    },
    after: (agent, { requests, events }) => {
      const stepEnds = events.filter((event) => event.type === 'step/end');
      const assistantEvents = events.filter((event) => event.type === 'assistant/message');
      assert.equal(assistantEvents.length, 2, '两次确定性响应必须产生两条真实 assistant/message');
      assert.equal(stepEnds.length, 2, '两次确定性响应必须关闭两个真实 step');
      assert.equal(requests.length, 2, '真实任务必须恰好使用声明的响应序列（tool -> text）');

      const lastAssistant = assistantEvents[assistantEvents.length - 1];
      const lastText = textFromMessage(lastAssistant.data && lastAssistant.data.message);
      assert.ok(lastText.includes('6th pharyngeal arch'), '最后一条真实 assistant 文本必须包含任务答案');
      assert.ok(lastText.includes('<answer>A</answer>'), '最后一条真实 assistant 文本必须带最终选项 A');

      const report = service.getRoundReport(agent.id);
      assert.ok(
        report,
        '真实任务结束后必须存在该 session 的反馈轮次（step/end 事件驱动，而非宿主伪造的候选 payload）',
      );
      assert.equal(report.sessionId, agent.id, '反馈轮次必须绑定真实任务的 sessionId');
      assert.ok(Number.isInteger(report.round) && report.round >= 1, '必须记录真实轮次编号');
      assert.ok(
        Array.isArray(report.scored) && report.scored.length >= 1,
        '反馈轮次必须包含真实任务的评分候选',
      );
      const answerCandidate = report.scored.find(
        (candidate) => candidate.option === 'A' && String(candidate.text).includes('6th pharyngeal arch'),
      );
      assert.ok(
        answerCandidate,
        '评分候选必须来自真实 assistant 答案（选项 A、含 6th pharyngeal arch），不得是空候选或合成候选',
      );
      assert.equal(
        answerCandidate.qint,
        null,
        '真实 turn 没有 token logprob，Qint 必须保持 null，不得伪造分数',
      );
      near(assert, report.gate.maxProb, 1, '唯一可解析最终答案时 maxProb 必须是 1');
      assert.equal(
        report.gate.triggerRetrieval,
        false,
        '唯一可解析最终答案无冲突，不得触发检索；无文本的 tool-call step 不得进入选项投票',
      );
      assert.match(String(report.historyText), /6th pharyngeal arch/, 'historyText 必须包含真实答案文本');
      assert.match(String(report.historyText), /\d/, 'historyText 必须包含真实评分信息');

      // 反馈状态属于本次真实 session，不得泄漏到未参与任务的 session。
      assert.equal(
        service.getRoundReport('acceptance-check-not-a-session'),
        null,
        '未参与任务的 sessionId 不得返回轮次',
      );
    },
  });

  assert.ok(result && Array.isArray(result.events) && result.events.length > 0, 'runTask 必须返回真实事件');
}