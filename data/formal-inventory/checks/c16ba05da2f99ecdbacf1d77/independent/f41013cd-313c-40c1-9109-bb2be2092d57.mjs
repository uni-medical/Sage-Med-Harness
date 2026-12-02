// LOCKED: false
/**
 * 独立验收：MARCH evaluationFeedback 机制插件。
 *
 * 论文依据（MARCH, ACL 2026 short paper）：
 *  - §3.3 / Prompt 4-5：三位 fellow 对 attending 共识报告给出 stance
 *    {answer: agree|disagree, confidence: 1-3, reason, evidences}；
 *    attending 按四种情形判定是否继续下一轮讨论（全部 agree 停；低置信度且无证据停；
 *    高置信度高证据反对继续；多数反对继续），并给每位 fellow 下一轮可执行 instructions。
 *  - §3.3 Case Study：attending 的反馈报告含关键发现、逐条追溯哪位 fellow 引入的修改、
 *    给每个 fellow 的定向建议。
 *  - Table 2 / §4：消融配置（resident-only / SR-SA / SR-MA / MR-MA）、fellow 数量扫描
 *    （Table 5）、BLEU/ROUGE-L/METEOR 与 CE precision/recall/F1。
 *
 * 角色能力声明：运行期从 session/event 观察 turn/step 事件，按轮次收集 stance 与 attending
 * 修订，生成结构化反馈报告并作为下一轮可读取服务暴露；同时统计 token、工具调用重复度、
 * 失败压缩次数。离线部分为确定性纯函数（由安装自测负责数值细节，这里只经真实服务
 * 交叉核验少量独立算例）。
 *
 * 真实宿主契约（经 DSH 源码核对，非自创接口）：
 *  - session/event 钩子签名 (session, event)，事件正文在 event.data。
 *  - tool/call 事件 data 为 {turn, step, callId, name, arguments}，arguments 是原始 JSON 字符串。
 *  - token usage 随 assistant/message 事件的 data.usage 携带（TokenUsage.inputTokens/outputTokens），
 *    turn/end 只有 {turn, reason}。
 *  - 压缩失败记录为 compaction/end 的 error 字段。
 *  - 服务用 ctx.reflect.get(源码声明的名字) 读取。
 *
 * 控制流声明：本 Entry 是评价/反馈服务（扩展原生 Agent），不是 ReAct 循环替换；
 * 它不决定下一次模型/工具调用。因此本验收验证“真实事件 -> 评价状态/反馈输出”的可读服务
 * 链路，并要求该输出确实由真实回合产生、可被下一轮读取；不宣称它替代 Agent 循环。
 */

const SERVICE_NAME = 'marchEvalService';

function requireService(ctx) {
  const service = ctx.reflect.get(SERVICE_NAME);
  if (!service) {
    throw new Error(
      `plugin must register the readable evaluation service ${SERVICE_NAME}; ` +
        'ctx.reflect.get returned no value',
    );
  }
  return service;
}

function requireApi(assert, service) {
  for (const key of [
    'metrics',
    'recordStances',
    'recordFeedback',
    'latestFeedback',
    'evaluateReport',
    'evaluateAblation',
    'evaluateFellowCountSweep',
    'clinicalEfficacy',
    'makeKeywordExtractor',
  ]) {
    assert.equal(typeof service[key], 'function', `service.${key} must be a function`);
  }
}

/** 在真实 session 上追加日志型事件（非 surface 事件，无 surfaceOp）。 */
function appendLogEvents(session) {
  const sameArgs = JSON.stringify({ command: 'printf alpha', description: 'alpha probe' });
  const otherArgs = [
    JSON.stringify({ command: 'printf beta', description: 'beta probe' }),
    JSON.stringify({ command: 'printf gamma', description: 'gamma probe' }),
  ];
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  for (let i = 0; i < 3; i += 1) {
    session.append('tool/call', {
      turn: 0,
      step: 0,
      callId: `call-same-${i}`,
      name: 'bash',
      arguments: sameArgs,
    });
  }
  otherArgs.forEach((args, i) => {
    session.append('tool/call', {
      turn: 0,
      step: 0,
      callId: `call-other-${i}`,
      name: 'bash',
      arguments: args,
    });
  });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: 'completed' });
  // 真实 DSH 压缩失败事实：compaction/end 携带 error 字符串。
  session.append('compaction/end', { compactionId: 'compaction-probe', turn: null, error: 'summarizer failed' });
  // 以真实会话日志为准（可能包含 session/created 等既有事件），避免硬编码事件总数。
  const log = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : session.ownEvents();
  return { expectedEvents: log.length, expectedRepeats: 1 };
}

/**
 * 运行期检查：真实 Profile 中服务已注册、真实会话事件驱动指标、stance 判定、反馈报告、
 * 以及经服务暴露的离线指标（独立算例，不复用插件自测数据）。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is required');

  const service = requireService(ctx);
  requireApi(assert, service);

  // 1) 真实会话 + 真实事件 -> 运行指标
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'real session id required');
  const { expectedEvents, expectedRepeats } = appendLogEvents(session);

  const m = service.metrics(session.id);
  assert.ok(m, 'metrics must exist for the real session that published events');
  assert.equal(m.turns, 1, 'one real turn/start must be counted');
  assert.equal(m.steps, 1, 'one real step/start must be counted');
  assert.equal(m.toolCalls, 5, 'all five real tool/call events must be counted');
  // 期望值独立复算：3 次同参连续调用在阈值 3 下记 1 次重复；后两次不同参不重复。
  assert.equal(m.repeatedToolCalls, expectedRepeats, 'repeat detection must use the real arguments field');
  assert.equal(m.failedCompactions, 1, 'a real compaction/end with error is a failed compaction');
  assert.equal(m.events, expectedEvents, 'every event in the real session log must be observed exactly once');
  assert.equal(m.inputTokens + m.outputTokens, m.totalTokens, 'totalTokens must equal the token sum');
  assert.equal(service.metrics('this-session-does-not-exist'), null, 'unknown session must read as null');

  // 2) 论文 §3.3 Prompt 5 的四类继续/终止判定（经真实服务调用）
  const allAgree = service.recordStances(session.id, [
    { answer: 'agree', confidence: 3, reason: 'agree', evidences: ['e1'] },
    { answer: 'agree', confidence: 2 },
  ]);
  assert.equal(allAgree.continue, false, 'case 1: all agree must stop the discussion');

  const majorityDisagree = service.recordStances(session.id, [
    { answer: 'disagree', confidence: 1, reason: 'r1' },
    { answer: 'disagree', confidence: 1, reason: 'r2' },
    { answer: 'agree', confidence: 3 },
  ]);
  assert.equal(majorityDisagree.continue, true, 'case 4: majority disagree must continue');

  const strongEvidence = service.recordStances(session.id, [
    { answer: 'disagree', confidence: 3, reason: 'nodule omitted', evidences: ['reference report: nodule'] },
    { answer: 'agree', confidence: 2 },
    { answer: 'agree', confidence: 2 },
  ]);
  assert.equal(strongEvidence.continue, true, 'case 3: confident dissent with evidence must continue');

  const weakDissent = service.recordStances(session.id, [
    { answer: 'disagree', confidence: 1, reason: 'unsure', evidences: [] },
    { answer: 'agree', confidence: 3 },
    { answer: 'agree', confidence: 3 },
  ]);
  assert.equal(weakDissent.continue, false, 'case 2: weak, unsupported dissent must stop');

  assert.throws(
    () => service.recordStances(session.id, [{ answer: 'maybe', confidence: 1 }]),
    RangeError,
    'an invalid stance answer must be rejected, not silently recorded',
  );
  assert.throws(
    () => service.recordStances(session.id, [{ answer: 'agree', confidence: 4 }]),
    RangeError,
    'confidence outside [1,3] must be rejected',
  );

  // 3) 反馈报告：关键发现 / 逐 fellow 归因 / 逐 fellow 指令 / 下一轮可读取
  assert.equal(service.latestFeedback(session.id), null, 'no feedback before one is recorded');
  assert.throws(
    () => service.recordFeedback(session.id, { attendingReport: 'x', fellows: [] }),
    TypeError,
    'feedback requires fellows',
  );

  const feedback = service.recordFeedback(session.id, {
    attendingReport: 'consensus: right pleural effusion and a lung nodule',
    previousReport: 'lungs are clear',
    fellows: [
      { id: 'fellow-a', report: 'a lung nodule', stance: { answer: 'disagree', confidence: 3, evidences: ['report evidence'] } },
      { id: 'fellow-b', report: 'right pleural effusion', stance: { answer: 'agree', confidence: 2 } },
    ],
  });
  assert.ok(feedback && typeof feedback === 'object', 'recordFeedback must return the report');
  assert.equal(feedback.attendingReport, 'consensus: right pleural effusion and a lung nodule');
  assert.ok(Array.isArray(feedback.keyFindings) && feedback.keyFindings.includes('nodule'));
  assert.ok(feedback.keyFindings.includes('effusion'));
  assert.ok(!feedback.keyFindings.includes('clear'), 'terms only from the previous report are not new findings');

  assert.ok(Array.isArray(feedback.attributions), 'attributions must be an array');
  const attribution = new Map(feedback.attributions.map((a) => [a.fellowId, a.introducedTerms]));
  assert.ok(attribution.get('fellow-a')?.includes('nodule'), 'fellow-a must be traced to the nodule change');
  assert.ok(attribution.get('fellow-b')?.includes('effusion'), 'fellow-b must be traced to the effusion change');

  assert.ok(Array.isArray(feedback.instructions) && feedback.instructions.length === 2, 'one instruction per fellow');
  assert.ok(feedback.instructions[0].includes('fellow-a'));
  assert.ok(feedback.instructions[1].includes('fellow-b'));
  assert.ok(feedback.instructions[0] !== feedback.instructions[1], 'instructions must depend on each stance');
  assert.ok(service.latestFeedback(session.id) === feedback, 'the next round can read the latest report');
  assert.equal(service.latestFeedback('this-session-does-not-exist'), null);

  // 4) 离线指标经服务调用（独立算例）
  const extractor = service.makeKeywordExtractor({
    'pleural effusion': ['effusion'],
    'lung nodule': ['nodule'],
    atelectasis: ['atelectasis'],
  });
  // ref {effusion, atelectasis}; cand {effusion, nodule} -> tp=1, P=0.5, R=0.5, F1=0.5
  const ce = service.clinicalEfficacy('right pleural effusion with atelectasis', 'pleural effusion and lung nodule', extractor);
  assert.equal(ce.truePositives, 1);
  assert.equal(ce.precision, 0.5);
  assert.equal(ce.recall, 0.5);
  assert.equal(ce.f1, 0.5);

  // ref/cand 等长四词、LCS=2 -> rougeL F=0.5；BLEU-4 对未命中的 n-gram 必须平滑（Chen&Cherry），
  // 因此 0 < bleu4 < unigram precision=0.5；METEOR 为 0..1 的近似值且必须小于完全匹配。
  const partial = service.evaluateReport('a b c d', 'a b x y');
  assert.ok(Math.abs(partial.rougeL - 0.5) < 1e-9, 'ROUGE-L F must be the LCS F value');
  assert.equal(partial.bleu1, 0.5, 'unigram precision must be 2/4');
  assert.ok(partial.bleu4 > 0 && partial.bleu4 < 0.5, 'BLEU-4 must smooth unseen n-grams (nonzero) without exceeding unigram precision');
  assert.ok(partial.meteor > 0 && partial.meteor < 1, 'METEOR approximation must reward partial matches on a 0..1 scale');

  // 完全相同的四词报告：BLEU-4 与 ROUGE-L 都必须为 1；METEOR 只允许分块惩罚造成的极小折减
  // （官方 METEOR 对同一句也约为 0.99，故用 0.95 作为近似下限，不绑定具体平滑常数）。
  const perfect = service.evaluateReport('lung nodule is present', 'lung nodule is present', { extractor });
  assert.equal(perfect.bleu4, 1, 'BLEU-4 of an identical 4-token report must be 1');
  assert.equal(perfect.rougeL, 1);
  assert.ok(perfect.meteor > 0.95, 'METEOR must be near 1 for an identical report');
  assert.equal(perfect.ceF1, 1);

  // 消融：resident-only 未命中标签 -> CE-F1=0；sr-ma 命中 -> 1（两样本平均）
  const ablation = service.evaluateAblation(
    [
      { reference: 'lung nodule and effusion', candidates: { 'resident-only': 'normal study', 'sr-ma': 'lung nodule and effusion' } },
      { reference: 'lung nodule', candidates: { 'resident-only': 'normal study', 'sr-ma': 'lung nodule' } },
    ],
    { extractor },
  );
  assert.equal(ablation['resident-only'].n, 2);
  assert.equal(ablation['resident-only'].ceF1, 0);
  assert.equal(ablation['sr-ma'].ceF1, 1);
  assert.ok(ablation['resident-only'].rougeL < ablation['sr-ma'].rougeL, 'the ablation must separate the two configs');

  // fellow 数量扫描：按数量升序返回曲线
  const sweep = service.evaluateFellowCountSweep(
    [{ reference: 'lung nodule', byFellowCount: { 3: 'lung nodule', 1: 'normal study' } }],
    { extractor },
  );
  assert.equal(sweep.length, 2);
  assert.equal(sweep[0].fellowCount, 1);
  assert.equal(sweep[0].ceF1, 0);
  assert.equal(sweep[1].fellowCount, 3);
  assert.equal(sweep[1].ceF1, 1);

  assert.throws(
    () => service.clinicalEfficacy('a', 'b', null),
    TypeError,
    'CE requires a configured label extractor',
  );

  return {
    service: SERVICE_NAME,
    sessionId: session.id,
    metrics: m,
    feedbackReadable: true,
  };
}

/**
 * 集成检查：在另一个全新真实 DSH Profile 中完成一个真实 Agent 回合。
 * before 用真实服务设定评价输入（stance + 反馈报告），并核对原生 bash 工具契约；
 * 回合内由确定性模型发出 4 次真实 bash 工具调用（3 次同参 + 1 次不同参）；
 * after 用真实事件独立复算计数并与服务状态比对，验证真实回合确实驱动了评价状态，
 * 且反馈报告可被下一轮读取。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is required');
  const service = requireService(ctx);
  requireApi(assert, service);

  const alpha = { command: 'printf alpha', description: 'alpha evidence probe' };
  const beta = { command: 'printf beta', description: 'beta evidence probe' };
  const responses = [
    { tool: 'bash', arguments: { ...alpha } },
    { tool: 'bash', arguments: { ...alpha } },
    { tool: 'bash', arguments: { ...alpha } },
    { tool: 'bash', arguments: { ...beta } },
    'Evidence probes finished; consensus feedback is ready for the next round.',
  ];

  let sessionId = null;

  const before = (agent) => {
    const definitions = ctx.tools.definitions(agent);
    assert.ok(Array.isArray(definitions) && definitions.length > 0, 'real tool definitions must be available');
    const bash = definitions.find((d) => d && d.name === 'bash');
    assert.ok(bash, 'the native bash tool must be defined in this profile');
    const params = bash.parameters;
    assert.ok(params && params.type === 'object' && params.properties, 'bash parameters must be a JSON Schema object');
    assert.ok(params.properties.command, 'bash.command must be declared in properties');
    assert.ok(params.properties.description, 'bash.description must be declared in properties');
    assert.ok(Array.isArray(params.required), 'bash parameters must use a top-level required array');
    assert.ok(params.required.includes('command') && params.required.includes('description'));

    // DSH Agent 以其会话 id 标识（集成驱动器用 agent.id 匹配 session.id）。
    sessionId = agent && (agent.id || (agent.session && agent.session.id));
    assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'the real agent session id is required');

    // 论文 §3.3：三分之二 fellow 反对 -> attending 必须继续讨论
    const verdict = service.recordStances(sessionId, [
      { answer: 'disagree', confidence: 2, reason: 'consensus omits the nodule', evidences: ['retrieved report mentions a nodule'] },
      { answer: 'disagree', confidence: 2, reason: 'consensus omits the effusion', evidences: ['retrieved report mentions an effusion'] },
      { answer: 'agree', confidence: 1, reason: 'looks acceptable' },
    ]);
    assert.equal(verdict.continue, true, 'a real majority dissent must continue the discussion');

    // 反馈报告作为下一轮输入，在该真实会话上可读取
    const report = service.recordFeedback(sessionId, {
      attendingReport: 'consensus: lung nodule and pleural effusion',
      previousReport: 'lungs are clear',
      fellows: [
        { id: 'fellow-a', report: 'lung nodule', stance: { answer: 'disagree', confidence: 3, evidences: ['e'] } },
        { id: 'fellow-b', report: 'pleural effusion', stance: { answer: 'agree', confidence: 2 } },
      ],
    });
    assert.equal(report.instructions.length, 2);
    assert.ok(service.latestFeedback(sessionId));
  };

  const after = (agent, { requests, events }) => {
    const sid = sessionId || agent.id || (agent.session && agent.session.id);
    assert.ok(typeof sid === 'string' && sid.length > 0);

    assert.ok(Array.isArray(requests) && requests.length >= 2, 'tool results must feed a further real model request');
    assert.ok(Array.isArray(events) && events.length > 0);

    const calls = events.filter((e) => e && e.type === 'tool/call');
    const turnStarts = events.filter((e) => e && e.type === 'turn/start');
    const stepStarts = events.filter((e) => e && e.type === 'step/start');
    assert.equal(calls.length, 4, 'the deterministic model issued four real bash calls');
    assert.ok(calls.every((c) => c.data && c.data.name === 'bash'), 'all calls target the real bash tool');

    const metrics = service.metrics(sid);
    assert.ok(metrics, 'the evaluation service must have observed the real run session');
    assert.equal(metrics.turns, turnStarts.length, 'turn metric must match real turn/start events');
    assert.equal(metrics.steps, stepStarts.length, 'step metric must match real step/start events');
    assert.equal(metrics.toolCalls, calls.length, 'tool metric must match real tool/call events');

    // 独立复算：同参连续调用达到默认阈值 3 记 1 次重复；不同参的重置。
    const signatures = calls.map((c) => `${c.data.name}\u0000${c.data.arguments}`);
    let runs = 0;
    let prev = null;
    let expectedRepeats = 0;
    for (const sig of signatures) {
      if (sig === prev) {
        runs += 1;
        if (runs >= 3) expectedRepeats += 1;
      } else {
        prev = sig;
        runs = 1;
      }
    }
    assert.ok(expectedRepeats >= 1, 'the run must contain a real repeated tool call');
    assert.equal(metrics.repeatedToolCalls, expectedRepeats, 'repeat detection must use the real tool arguments');

    const usageEvents = events.filter(
      (e) => e && e.type === 'assistant/message' && e.data && e.data.usage,
    );
    const expectedTokens = usageEvents
      .reduce((acc, e) => {
        const usage = e.data && e.data.usage;
        if (!usage) return acc;
        const input = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0;
        const output = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0;
        return acc + input + output;
      }, 0);
    if (usageEvents.length > 0) {
      assert.ok(expectedTokens > 0, 'reported usage must carry positive token counts');
      assert.equal(metrics.totalTokens, expectedTokens, 'token usage must come from real assistant/message usage');
    } else {
      assert.equal(metrics.totalTokens, 0, 'with no reported usage the metric must stay zero (not invented)');
    }

    // 反馈仍是下一轮可读取的最近一次报告，归因可追溯到 fellow。
    const feedback = service.latestFeedback(sid);
    assert.ok(feedback, 'the feedback report must stay readable for the next round');
    assert.equal(feedback.attendingReport, 'consensus: lung nodule and pleural effusion');
    assert.ok(feedback.keyFindings.includes('nodule'));
    assert.ok(feedback.keyFindings.includes('effusion'));
    assert.equal(feedback.instructions.length, 2);
    assert.ok(feedback.instructions[0].includes('fellow-a'));
    assert.ok(feedback.instructions[1].includes('fellow-b'));
    assert.ok(feedback.instructions[0] !== feedback.instructions[1]);
    const attribution = new Map(feedback.attributions.map((a) => [a.fellowId, a.introducedTerms]));
    assert.ok(attribution.get('fellow-a')?.includes('nodule'));
    assert.ok(attribution.get('fellow-b')?.includes('effusion'));

    return { sessionId: sid, metrics, feedback };
  };

  const result = await runTask({
    prompt: 'Run the evidence probes and then hand the consensus feedback to the next round.',
    responses,
    before,
    after,
  });
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events));
  return { requests: result.requests.length, events: result.events.length, sessionId };
}