// LOCKED: false
// 独立验收：Epidemiological Model Agent / evaluationFeedback（论文 §4.5 V&V + 反馈）。
// 仅通过当前 Profile 中已安装插件暴露的真实服务与真实 Agent 回合取证：
// 不导入插件源码、不复制安装自测、不构造假 ctx、不发起外部模型请求。
//
// 与旧检查的关键差异（有当前 SDK 源码依据）：
// 旧实现把评估摘要写成裸 `session.append('esm-eval/evaluation', ...)`，产出的未知事件
// 不带 `ignorable` 标记。原生持久化读取（sessionQuery.readSession 内部 replay 校验）
// 会以 "unknown to this harness and not marked ignorable" 拒绝整份会话日志。
// 当前 SDK 的公开契约是 `appendPluginRecord(session, 'plugin:<name>/<kind>', data)`：
// 记录名必须匹配 /^plugin:[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/ 且事件带
// `ignorable: true`，读取方用 `pluginRecordOf(event)` 识别。本检查因此不再断言旧事件名，
// 而断言：未知事件必须全部是 ignorable 的 plugin record，且真实会话可被原生重放。

const SERVICE_NAME = 'esm-eval:evaluator';
const PROMPT =
  '请根据评估器对当前流行病学候选模型的判定，汇总模型是否被接受，并列出后续需要执行的结构修订指令。';
const MODEL_REPLY =
  '评估器拒绝该候选模型：必须移除未批准的 R→D 转移，并补全免疫逃逸情景机制后重新提交。';

// 论文 Figure 2 / Table 4 / 6.2：SEIRD 流程图的合法转移。
// 论文明确把直接 R→D 列为无效转移（§4.2、§6.2）。
export const APPROVED = {
  compartments: ['S', 'E', 'I', 'R', 'D'],
  transitions: [
    { from: 'S', to: 'E' },
    { from: 'E', to: 'I' },
    { from: 'I', to: 'R' },
    { from: 'I', to: 'D' },
  ],
};

export function goodCandidate() {
  return {
    compartments: [...APPROVED.compartments],
    transitions: APPROVED.transitions.map((t) => ({ ...t })),
  };
}

// 守恒容器 S+E+I+R 逐步等于 population；D 为终态，按论文"排除死亡流"不参与守恒。
export function goodTrajectory() {
  return {
    population: 1000,
    terminalCompartments: ['D'],
    states: {
      S: [900, 800, 700],
      E: [50, 60, 70],
      I: [40, 100, 150],
      R: [10, 40, 80],
      D: [0, 5, 20],
    },
    parameters: { beta: 0.3, sigma: 0.2, gamma: 0.1 },
    cumulative: { infections: [0, 50, 150], deaths: [0, 5, 20] },
  };
}

// 只触发 "负状态"：把 S[1] 同步抬高 5，使 S+E+I+R 仍为 1000，避免与质量守恒混叠。
export function negativeStateTrajectory() {
  const t = goodTrajectory();
  t.states.I[1] = -5;
  t.states.S[1] = 905;
  return t;
}

// 论文 §6.3：高免疫逃逸情景的累计感染应高于低免疫逃逸；疫苗覆盖越广累计感染越低。
// 这里用 A(低) < B(高) 的累计感染排序作为情景一致性期望。
export function goodScenarios() {
  return [
    { id: 'A', metrics: { cumulativeInfections: 500 } },
    { id: 'B', metrics: { cumulativeInfections: 700 } },
  ];
}

export function goodExpectations() {
  return [{ lower: 'A', higher: 'B', metric: 'cumulativeInfections', direction: 'lower' }];
}

export function buildInput(overrides = {}) {
  const input = {
    candidate: goodCandidate(),
    approvedGraph: {
      compartments: [...APPROVED.compartments],
      transitions: APPROVED.transitions.map((t) => ({ ...t })),
    },
    trajectory: goodTrajectory(),
    scenarioResults: goodScenarios(),
    expectations: goodExpectations(),
    loss: 0,
  };
  for (const [key, value] of Object.entries(overrides)) input[key] = value;
  return input;
}

function failedLayers(result) {
  return (result.layers || []).filter((l) => !l.passed).map((l) => l.layer);
}

function issueCodes(result) {
  const codes = [];
  for (const layer of result.layers || []) for (const issue of layer.issues || []) codes.push(issue.code);
  return codes;
}

function directiveNames(result) {
  return (result.directives || []).map((d) => d.directive);
}

function requestText(request) {
  const lines = [];
  for (const message of request?.messages || []) {
    if (typeof message?.content === 'string') {
      lines.push(message.content);
      continue;
    }
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') lines.push(block.text);
    }
  }
  return lines.join('\n');
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// 第一层（真实服务，无 Agent 回合）：四层确定性判定、单因子隔离、指令映射与计数。
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, options = {}) {
  assert.equal(options.role, 'evaluationFeedback', '本 Entry 的 harness.role 必须为 evaluationFeedback');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get 必须存在（真实宿主服务读取入口）');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service,
    `${SERVICE_NAME} 未注册：插件在当前 Profile 装载/apply 失败，评估机制不可用`,
  );
  for (const method of ['evaluate', 'summary', 'records']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME} 必须暴露 ${method}()`);
  }

  const start = service.summary();
  assert.ok(start && typeof start.evaluations === 'number', 'summary() 必须报告评估计数');
  const expected = { evaluations: 0, accepted: 0, rejected: 0 };
  const run = (input) => {
    const result = service.evaluate(input);
    assert.ok(result && typeof result === 'object', 'evaluate() 必须返回评估结果');
    expected.evaluations += 1;
    if (result.accepted) expected.accepted += 1;
    else expected.rejected += 1;
    return result;
  };
  const expectOnly = (result, layer, codes, wantedDirectives) => {
    assert.equal(result.accepted, false, `仅 ${layer} 层失败时整体必须拒绝`);
    assert.deepEqual(failedLayers(result), [layer], `单因子用例只允许 ${layer} 层失败`);
    for (const code of codes) assert.ok(issueCodes(result).includes(code), `${layer} 层必须报告 ${code}`);
    for (const directive of wantedDirectives) {
      assert.ok(directiveNames(result).includes(directive), `失败必须映射到可执行指令 ${directive}`);
    }
  };

  // 1) 四层齐全且合法候选被接受。
  const base = run(buildInput());
  assert.equal(base.accepted, true, '合法候选必须被接受');
  assert.deepEqual(
    (base.layers || []).map((l) => l.layer),
    ['structure', 'numerics', 'scenario', 'loss'],
    '评估必须按 structure/numerics/scenario/loss 四层输出',
  );
  assert.ok((base.layers || []).every((l) => l.passed === true), '合法候选四层必须全部通过');
  assert.deepEqual(base.directives || [], [], '接受时不应产生修订指令');
  assert.equal(typeof base.lossThreshold, 'number', '结果必须暴露实际生效的 loss 阈值');

  // 2) 结构层：缺少流程图中要求的隔间与转移（论文 §6.2 结构验证）。
  const missing = run(buildInput({
    candidate: {
      compartments: ['S', 'E', 'I', 'R'],
      transitions: [
        { from: 'S', to: 'E' },
        { from: 'E', to: 'I' },
        { from: 'I', to: 'R' },
      ],
    },
  }));
  expectOnly(missing, 'structure', ['missing-compartment', 'missing-transition'], ['add-compartment', 'add-transition']);

  // 3) 结构层：未批准隔间与论文明确禁止的 R→D 直接死亡流。
  const unapproved = goodCandidate();
  unapproved.compartments.push('V');
  unapproved.transitions.push({ from: 'R', to: 'D' });
  const badGraph = run(buildInput({ candidate: unapproved }));
  expectOnly(badGraph, 'structure', ['unapproved-compartment', 'unapproved-transition'], ['remove-compartment', 'remove-transition']);

  // 4) 数值层：负状态（质量仍守恒）、负参数、质量失衡、累计量非单调、非有限值。
  const negState = run(buildInput({ trajectory: negativeStateTrajectory() }));
  expectOnly(negState, 'numerics', ['negative-state'], ['revise-structure']);

  const negParamTrajectory = goodTrajectory();
  negParamTrajectory.parameters.beta = -0.1;
  const negParam = run(buildInput({ trajectory: negParamTrajectory }));
  expectOnly(negParam, 'numerics', ['negative-parameter'], ['revise-structure']);

  const massTrajectory = goodTrajectory();
  massTrajectory.states.S[0] = 800; // 800+50+40+10 = 900 != 1000
  const mass = run(buildInput({ trajectory: massTrajectory }));
  expectOnly(mass, 'numerics', ['mass-imbalance'], ['fix-mass-balance']);

  const monotoneTrajectory = goodTrajectory();
  monotoneTrajectory.cumulative.deaths = [0, 5, 3];
  const nonMonotone = run(buildInput({ trajectory: monotoneTrajectory }));
  expectOnly(nonMonotone, 'numerics', ['non-monotonic-cumulative'], ['fix-cumulative-flow']);

  const nonFiniteTrajectory = goodTrajectory();
  nonFiniteTrajectory.states.E[2] = NaN;
  const nonFinite = run(buildInput({ trajectory: nonFiniteTrajectory }));
  expectOnly(nonFinite, 'numerics', ['non-finite-state'], ['fix-numerics']);

  // 5) 情景层：高免疫逃逸情景累计感染低于低逃逸情景，与论文 §6.3 的排序相反。
  const scenarioViolation = run(buildInput({
    scenarioResults: [
      { id: 'A', metrics: { cumulativeInfections: 900 } },
      { id: 'B', metrics: { cumulativeInfections: 700 } },
    ],
  }));
  expectOnly(scenarioViolation, 'scenario', ['scenario-ordering-violated'], ['add-mechanism']);

  // 同类失败另验 direction='higher' 的边界（旧实现曾把该方向判反）。
  const higherPass = run(buildInput({
    scenarioResults: [
      { id: 'A', metrics: { cumulativeInfections: 500 } },
      { id: 'B', metrics: { cumulativeInfections: 900 } },
    ],
    expectations: [{ lower: 'A', higher: 'B', metric: 'cumulativeInfections', direction: 'higher' }],
  }));
  assert.equal(higherPass.accepted, true, 'direction=higher 且高情景确实更高时必须通过');

  const higherFail = run(buildInput({
    scenarioResults: [
      { id: 'A', metrics: { cumulativeInfections: 900 } },
      { id: 'B', metrics: { cumulativeInfections: 500 } },
    ],
    expectations: [{ lower: 'A', higher: 'B', metric: 'cumulativeInfections', direction: 'higher' }],
  }));
  expectOnly(higherFail, 'scenario', ['scenario-ordering-violated'], ['add-mechanism']);

  // 6) loss 层：以服务实际生效阈值为边界；等于阈值接受，略高于阈值拒绝。
  const threshold = base.lossThreshold;
  assert.ok(Number.isFinite(threshold) && threshold >= 0, 'lossThreshold 必须是非负有限数');
  const atThreshold = run(buildInput({ loss: threshold }));
  assert.equal(atThreshold.accepted, true, `loss 恰好等于阈值 ${threshold} 时必须接受`);

  const epsilon = Math.max(1e-9, Math.abs(threshold) * 1e-6);
  const aboveThreshold = run(buildInput({ loss: threshold + epsilon }));
  // loss 门只要求"拒绝 + loss 层失败 + 记录 loss-above-threshold"（与旧检查一致）。
  // 该码没有自动化修订规则，落到 manual-review 属于已声明行为，不得在此加严。
  expectOnly(aboveThreshold, 'loss', ['loss-above-threshold'], []);

  // 7) 退化输入：不得抛出，必须被拒绝并保留完整分层报告。
  const degraded = run({});
  assert.equal(degraded.accepted, false, '空输入必须被拒绝');
  assert.equal((degraded.layers || []).length, 4, '空输入仍必须输出四层诊断');
  for (const layer of degraded.layers || []) {
    assert.equal(typeof layer.passed, 'boolean', '退化输入每层仍须给出显式判定');
  }

  // 8) 确定性：同输入重复评估得到同判定。
  const repeat = run(buildInput());
  assert.equal(repeat.accepted, base.accepted, '同输入必须得到确定性判定');
  assert.deepEqual(failedLayers(repeat), failedLayers(base));

  // 9) 已声明的失败码必须映射为可执行指令；未声明的输入缺口（如空输入、loss 门）
  // 允许落到 manual-review，这是插件已声明的降级行为，不得据此加严判定。
  const DECLARED_CODES = new Set([
    'missing-compartment',
    'unapproved-compartment',
    'missing-transition',
    'unapproved-transition',
    'negative-state',
    'negative-parameter',
    'mass-imbalance',
    'non-monotonic-cumulative',
    'non-finite-state',
    'non-finite-parameter',
    'scenario-ordering-violated',
  ]);
  const declaredDirectives = [missing, badGraph, negState, negParam, mass, nonMonotone, nonFinite, scenarioViolation, higherFail]
    .flatMap((result) => result.directives || [])
    .filter((directive) => DECLARED_CODES.has(directive.code));
  assert.ok(declaredDirectives.length >= 8, '已声明失败码必须产出结构化修订指令');
  for (const directive of declaredDirectives) {
    assert.ok(directive.directive !== 'manual-review', `已声明失败码 ${directive.code} 必须映射到自动指令`);
    assert.equal(typeof directive.hint, 'string', '指令必须带可读 hint');
    assert.equal(typeof directive.detail, 'string', '指令必须带原始判定细节');
    assert.equal(typeof directive.layer, 'string', '指令必须标注来源层');
  }

  // 10) 真实汇总计数与记录随输入变化而变化。
  const end = service.summary();
  assert.equal(end.evaluations - start.evaluations, expected.evaluations, '每次 evaluate 必须计入 evaluations');
  assert.equal(end.accepted - start.accepted, expected.accepted, 'accepted 计数必须与判定一致');
  assert.equal(end.rejected - start.rejected, expected.rejected, 'rejected 计数必须与判定一致');
  assert.equal(end.accepted + end.rejected, end.evaluations, 'accepted+rejected 必须等于 evaluations');
  assert.ok(end.directives - start.directives >= expected.rejected, '拒绝评估必须累积修订指令计数');

  const records = service.records();
  assert.ok(Array.isArray(records) && records.length >= 1, 'records() 必须返回真实评估记录');
  assert.ok(records.length <= end.evaluations, '记录数不得超过评估次数');
  const last = records[records.length - 1];
  assert.equal(last.accepted, true, '最近一条记录必须对应最后一次确定性评估');
  assert.ok(typeof last.id === 'string' && last.id.length > 0, '记录必须带稳定 id');
  assert.ok(Array.isArray(last.failedLayers) && Array.isArray(last.directives), '记录必须保留失败层与指令');
  const scenarioRecord = records.find((r) => Array.isArray(r.failedLayers) && r.failedLayers.includes('scenario'));
  assert.ok(scenarioRecord, 'records() 必须保留情景层失败证据');
  assert.ok(
    (scenarioRecord.directives || []).some((d) => d.directive === 'add-mechanism'),
    '情景失败记录必须保留 add-mechanism 指令',
  );
}

// ---------------------------------------------------------------------------
// 第二层（另一全新 Profile，真实 Agent 回合）：评估反馈落盘 + 原生会话重放。
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, options = {}) {
  const runTask = options.runTask;
  assert.equal(options.role, 'evaluationFeedback', '本 Entry 的 harness.role 必须为 evaluationFeedback');
  assert.equal(typeof runTask, 'function', '宿主的 runTask 必须可用');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get 必须存在');
  assert.equal(typeof ctx.sessionQuery?.readSession, 'function', 'ctx.sessionQuery.readSession 必须可用（原生重放入口）');
  assert.equal(typeof ctx.loader?.import, 'function', 'ctx.loader.import 必须可用（宿主固定 SDK 入口）');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `${SERVICE_NAME} 未注册：插件在全新 Profile 装载/apply 失败`);
  assert.equal(typeof service.evaluate, 'function', '评估服务必须暴露 evaluate');

  const start = service.summary();
  const expected = {
    evaluations: start.evaluations,
    accepted: start.accepted,
    rejected: start.rejected,
  };
  const evaluate = (input) => {
    const result = service.evaluate(input);
    expected.evaluations += 1;
    if (result.accepted) expected.accepted += 1;
    else expected.rejected += 1;
    return result;
  };

  let sessionId = null;
  let summaryAtTurnEnd = null;

  const result = await runTask({
    prompt: PROMPT,
    responses: [MODEL_REPLY],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent');
      assert.equal(typeof agent.whenIdle, 'function', 'before 收到的是真实完整 Agent 句柄');
      assert.ok(
        agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0,
        '真实 Agent 必须持有真实 Session',
      );
      sessionId = agent.session.id;

      // 真实服务调用：变化输入必须产生不同判定与不同可执行反馈。
      const accepted = evaluate(buildInput());
      assert.equal(accepted.accepted, true, '合法候选必须被真实服务接受');

      const bad = goodCandidate();
      bad.transitions.push({ from: 'R', to: 'D' });
      const rejected = evaluate(buildInput({ candidate: bad }));
      assert.equal(rejected.accepted, false, '含 R→D 的候选必须被拒绝');
      assert.ok(
        (rejected.directives || []).some((d) => d.directive === 'remove-transition'),
        '结构拒绝必须给出 remove-transition 指令',
      );

      const ordering = evaluate(buildInput({
        scenarioResults: [
          { id: 'A', metrics: { cumulativeInfections: 900 } },
          { id: 'B', metrics: { cumulativeInfections: 700 } },
        ],
      }));
      assert.equal(ordering.accepted, false, '情景排序反转必须被拒绝');
      assert.ok(
        (ordering.directives || []).some((d) => d.directive === 'add-mechanism'),
        '情景拒绝必须给出 add-mechanism 指令',
      );

      const live = service.summary();
      assert.equal(live.evaluations, expected.evaluations, '回合前的真实评估必须计入服务汇总');
      assert.equal(live.accepted, expected.accepted, '回合前 accepted 计数必须一致');
      assert.equal(live.rejected, expected.rejected, '回合前 rejected 计数必须一致');
    },
    after(agent, task) {
      assert.ok(task && Array.isArray(task.requests) && task.requests.length >= 1, '真实回合必须返回模型请求');
      assert.ok(Array.isArray(task.events) && task.events.length > 0, '真实回合必须返回会话事件');
      const visible = requestText(task.requests[0]);
      assert.ok(visible.includes(PROMPT), '真实用户提示必须进入模型可见正文');
      assert.ok(!visible.includes('plugin:'), '插件审计记录不得混入模型可见正文');
      summaryAtTurnEnd = service.summary();
      assert.equal(summaryAtTurnEnd.evaluations, expected.evaluations, 'Agent 回合不得凭空增减评估次数');
      assert.equal(summaryAtTurnEnd.accepted, expected.accepted, 'Agent 回合不得改写 accepted 计数');
      assert.equal(summaryAtTurnEnd.rejected, expected.rejected, 'Agent 回合不得改写 rejected 计数');
      if (!sessionId) sessionId = agent.session.id;
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 必须返回 requests 与 events');
  assert.ok(sessionId, '必须捕获真实会话 id');
  assert.ok(summaryAtTurnEnd, 'after() 必须在真实回合结束时执行');

  // 等宿主把 step/end 之后的微任务审计写入持久日志。
  await new Promise((resolve) => setTimeout(resolve, 100));

  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk.pluginRecordOf, 'function', '宿主 SDK 必须提供 pluginRecordOf');
  assert.ok(
    sdk.KNOWN_SESSION_EVENT_TYPES && typeof sdk.KNOWN_SESSION_EVENT_TYPES.has === 'function',
    '宿主 SDK 必须提供 KNOWN_SESSION_EVENT_TYPES',
  );

  // 原生重放校验：未知且非 ignorable 的事件会在此抛出 SESSION_QUERY_PERSISTENCE_FAILED。
  const log = await ctx.sessionQuery.readSession(sessionId);
  assert.ok(log && log.session && Array.isArray(log.events), 'readSession 必须返回真实会话头与完整事件日志');
  assert.equal(log.session.id, sessionId, '重放读回的头必须是同一真实会话');

  const events = log.events;
  const types = events.map((e) => e.type);
  const seqOf = (type) => {
    const event = events.find((e) => e.type === type);
    return event ? event.seq : -1;
  };
  for (const type of ['turn/start', 'step/start', 'step/end', 'turn/end', 'request/header']) {
    assert.ok(types.includes(type), `真实回合日志必须包含 ${type}`);
  }
  assert.ok(seqOf('turn/start') < seqOf('step/start'), 'turn/start 必须先于 step/start');
  assert.ok(seqOf('step/start') < seqOf('step/end'), 'step/start 必须先于 step/end');
  assert.ok(seqOf('step/end') < seqOf('turn/end'), 'step/end 必须先于 turn/end');

  // 旧实现写裸 `esm-eval/evaluation`，非 ignorable，导致整份会话无法被原生读取。
  assert.ok(!types.includes('esm-eval/evaluation'), '不得再写入旧的非 ignorable 事件类型 esm-eval/evaluation');
  for (const event of events) {
    if (sdk.KNOWN_SESSION_EVENT_TYPES.has(event.type)) continue;
    assert.equal(event.ignorable, true, `未知事件 ${event.type} 必须标记 ignorable，否则原生重放会拒绝整份日志`);
    assert.ok(
      sdk.pluginRecordOf(event),
      `未知事件 ${event.type} 必须是符合 plugin: 语法的 plugin record（appendPluginRecord 契约）`,
    );
  }

  const userMessages = events.filter((e) => e.type === 'user/message');
  assert.ok(
    userMessages.some((e) => messageText(e.data && e.data.content).includes(PROMPT)),
    '真实用户提示必须持久化在 user/message 事件的 content 中',
  );

  const pluginRecords = events.map((e) => sdk.pluginRecordOf(e)).filter(Boolean);
  const audits = pluginRecords.filter(
    (rec) =>
      rec.data &&
      typeof rec.data.evaluations === 'number' &&
      typeof rec.data.accepted === 'number' &&
      typeof rec.data.rejected === 'number',
  );
  assert.ok(audits.length >= 1, '插件必须在真实会话 step/end 上记录评估摘要（ignorable plugin record）');
  const audit = audits[audits.length - 1];
  assert.ok(audit.seq > seqOf('step/end'), '评估摘要必须记录在真实 step/end 之后');
  assert.equal(audit.data.evaluations, summaryAtTurnEnd.evaluations, '审计记录必须反映真实评估次数');
  assert.equal(audit.data.accepted, summaryAtTurnEnd.accepted, '审计记录必须反映真实接受计数');
  assert.equal(audit.data.rejected, summaryAtTurnEnd.rejected, '审计记录必须反映真实拒绝计数');
  if (typeof audit.data.directives === 'number') {
    assert.equal(audit.data.directives, summaryAtTurnEnd.directives, '审计记录必须反映真实指令计数');
  }

  // 回合后同一真实服务仍随输入变化，反馈可被后续生成消费（本 Entry 自身不驱动重试）。
  const post = service.evaluate(buildInput({ trajectory: negativeStateTrajectory() }));
  assert.equal(post.accepted, false, '回合后负状态候选仍须被拒绝');
  assert.ok(
    (post.directives || []).some((d) => d.directive === 'revise-structure'),
    '回合后数值失败仍须给出 revise-structure 指令',
  );
  const finalSummary = service.summary();
  assert.equal(finalSummary.evaluations, summaryAtTurnEnd.evaluations + 1, '回合后评估必须计入真实汇总');
  assert.equal(finalSummary.rejected, summaryAtTurnEnd.rejected + 1, '回合后拒绝必须计入真实汇总');
}