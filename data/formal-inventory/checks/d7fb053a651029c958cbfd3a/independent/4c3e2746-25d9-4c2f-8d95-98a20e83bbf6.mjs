// Independent acceptance checks for an AutoDNA-style `evaluationFeedback` entry.
//
// Paper control flow: AutoDNA's EPA closes the "design-experiment-optimize" loop.
// The user declares prioritized objectives (enzymatic synthesis: maximize yield
// first, then minimize execution time). Each round's validated measurement either
// keeps optimizing the first unmet objective (`continue`), advances to the next
// objective once the earlier one is met (`advance`), or stops when all objectives
// are met or when optimizing a later objective regresses an already-met earlier
// objective beyond tolerance (`stop`/`regression`). This entry implements only the
// deterministic verdict layer; it extends the native ReAct agent (service +
// required runtime-context snapshot + real session-event intake) and does not
// replace the agent loop or call a model.
//
// The checks never import the plugin source or its self-tests. They use the real
// Profile surface (reflect service, systemPrompt assembly, real Sessions) and real
// Agent turns produced by `runTask`, and recompute every expected verdict here.

export const FEEDBACK_PREFIX = 'autodna-feedback-evaluator:';
export const OBSERVATION_EVENT = 'autodna-feedback/observation';
export const SERVICE_NAME = 'autodnaFeedback';

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const directionOf = (objective) =>
  objective.direction === 'minimize' ? 'minimize' : 'maximize';

export const toleranceOf = (objective) => {
  const tolerance = objective.tolerance;
  return isFiniteNumber(tolerance) && tolerance >= 0 ? tolerance : 0;
};

export const meetsTarget = (objective, value) => {
  if (!isFiniteNumber(value)) return false;
  return directionOf(objective) === 'maximize'
    ? value >= objective.target
    : value <= objective.target;
};

// A value that misses `objective.target` by `margin` in the bad direction.
export const unmetValue = (objective, margin = 1) =>
  directionOf(objective) === 'maximize'
    ? objective.target - margin
    : objective.target + margin;

// A value that clears `objective.target` by `margin` in the good direction.
export const metValue = (objective, margin = 1) =>
  directionOf(objective) === 'maximize'
    ? objective.target + margin
    : objective.target - margin;

// Degrade a value by `drop` in the bad direction.
export const degrade = (objective, value, drop) =>
  directionOf(objective) === 'maximize' ? value - drop : value + drop;

// Positive when `current` is worse than `baseline`.
export const regressionDrop = (objective, baseline, current) =>
  directionOf(objective) === 'maximize' ? baseline - current : current - baseline;

// Independent recomputation of the expected deterministic verdict.
export function expectedVerdict(config, observations) {
  const objectives = config.objectives;
  if (!observations.length) {
    return {
      action: 'continue',
      reason: 'no-observations',
      active: objectives[0].key,
      met: [],
      regressions: [],
    };
  }

  const series = new Map(objectives.map((objective) => [objective.key, []]));
  for (const observation of observations) {
    for (const objective of objectives) {
      const value = observation && observation.values ? observation.values[objective.key] : undefined;
      if (isFiniteNumber(value)) series.get(objective.key).push(value);
    }
  }
  const latest = new Map();
  for (const [key, values] of series) latest.set(key, values[values.length - 1]);

  const met = objectives
    .filter((objective) => {
      const value = latest.get(objective.key);
      return value !== undefined && meetsTarget(objective, value);
    })
    .map((objective) => objective.key);
  const activeIndex = objectives.findIndex((objective) => !met.includes(objective.key));
  const active = activeIndex === -1 ? undefined : objectives[activeIndex];

  const regressions = [];
  if (activeIndex > 0) {
    for (let index = 0; index < activeIndex; index += 1) {
      const objective = objectives[index];
      const values = series.get(objective.key);
      if (values.length < 2) continue;
      const best = directionOf(objective) === 'maximize' ? Math.max(...values) : Math.min(...values);
      const current = values[values.length - 1];
      const drop = regressionDrop(objective, best, current);
      const allowed = toleranceOf(objective) + config.regressionTolerance;
      if (drop > allowed) regressions.push({ key: objective.key, best, current, drop, allowed });
    }
  }

  const last = observations[observations.length - 1];
  const round = Number.isInteger(last && last.round) ? last.round : observations.length - 1;

  if (regressions.length) {
    return { action: 'stop', reason: 'regression', active: active.key, met, regressions };
  }
  if (met.length === objectives.length) {
    return { action: 'stop', reason: 'all-targets-met', active: null, met, regressions: [] };
  }
  if (round >= config.maxRounds) {
    return { action: 'stop', reason: 'max-rounds', active: active.key, met, regressions: [] };
  }

  const value = latest.get(active.key);
  const gap = value === undefined
    ? null
    : directionOf(active) === 'maximize'
      ? active.target - value
      : value - active.target;
  return {
    action: activeIndex === 0 ? 'continue' : 'advance',
    reason: value === undefined ? 'missing-measurement' : 'below-target',
    active: active.key,
    met,
    regressions: [],
    gap,
  };
}

// Fixtures are derived from the runtime snapshot, never from hard-coded config.
// The regression fixtures keep the earlier objective met while degrading it beyond
// tolerance, so `regression` is genuinely distinct from plain `below-target`.
export function scenarios(config) {
  const objectives = config.objectives;
  const first = objectives[0];
  const second = objectives[1];
  const allowed = toleranceOf(first) + config.regressionTolerance;
  const base = metValue(first, allowed + 2);
  const secondUnmet = unmetValue(second, 1);
  const firstUnmet = unmetValue(first, 1);
  const allMet = {};
  for (const objective of objectives) allMet[objective.key] = metValue(objective, 1);

  return [
    {
      id: 'continue-first-target',
      observations: [{ round: 0, values: { [first.key]: firstUnmet } }],
    },
    {
      id: 'advance-to-next-target',
      observations: [{ round: 0, values: { [first.key]: metValue(first, 1), [second.key]: secondUnmet } }],
    },
    {
      id: 'all-targets-met',
      observations: [{ round: 0, values: allMet }],
    },
    {
      id: 'regression-within-tolerance',
      observations: [
        { round: 0, values: { [first.key]: base, [second.key]: secondUnmet } },
        { round: 1, values: { [first.key]: degrade(first, base, allowed / 2), [second.key]: secondUnmet } },
      ],
    },
    {
      id: 'regression-beyond-tolerance',
      observations: [
        { round: 0, values: { [first.key]: base, [second.key]: secondUnmet } },
        { round: 1, values: { [first.key]: degrade(first, base, allowed + 0.5), [second.key]: secondUnmet } },
      ],
    },
    {
      id: 'missing-measurement',
      observations: [{ round: 0, values: { [second.key]: secondUnmet } }],
    },
    {
      id: 'max-rounds',
      observations: [{ round: config.maxRounds, values: { [first.key]: firstUnmet } }],
    },
    {
      id: 'max-rounds-boundary',
      observations: [{ round: config.maxRounds - 1, values: { [first.key]: firstUnmet } }],
    },
  ];
}

const messageText = (message) => {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
};

const requestMessages = (request) => (request && Array.isArray(request.messages) ? request.messages : []);
const requestText = (request) => requestMessages(request).map(messageText).join('\n');
const sourceKind = (message) => message && message.source && message.source.kind;
const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1;

// One runtime-context snapshot per message; collect only the messages that carry
// the verdict prefix and keep their real source metadata.
const verdictCarriers = (request) => requestMessages(request)
  .filter((message) => sourceKind(message) === 'runtime-context' && messageText(message).includes(FEEDBACK_PREFIX))
  .map((message) => ({ kind: sourceKind(message), text: messageText(message) }));

const assembledText = async (ctx) => {
  const assembled = await ctx.systemPrompt.assemble({});
  const parts = [];
  for (const context of assembled.contexts || []) parts.push(String(context.text));
  for (const section of assembled.sections || []) parts.push(String(section.text));
  return parts.join('\n');
};

const configFrom = (snapshot) => ({
  objectives: snapshot.objectives,
  maxRounds: snapshot.maxRounds,
  regressionTolerance: snapshot.regressionTolerance,
});

const sortedKeys = (values) => (Array.isArray(values) ? [...values].sort() : values);
const closeTo = (actual, expected) => isFiniteNumber(actual) && Math.abs(actual - expected) < 1e-9;

const assertVerdict = (assert, verdict, expected, label) => {
  assert.ok(verdict, `${label}: 必须产生真实判定`);
  assert.equal(verdict.action, expected.action, `${label}: action 应为 ${expected.action}`);
  assert.equal(verdict.reason, expected.reason, `${label}: reason 应为 ${expected.reason}`);
  if (expected.active === null) {
    assert.equal(verdict.activeObjective, null, `${label}: 全部达标后不应再有活跃目标`);
  } else {
    assert.equal(verdict.activeObjective, expected.active, `${label}: 当前活跃目标`);
  }
  assert.deepEqual(sortedKeys(verdict.metObjectives), sortedKeys(expected.met), `${label}: 已达标目标集合`);
  if (expected.regressions.length) {
    assert.ok(Array.isArray(verdict.regressions) && verdict.regressions.length === expected.regressions.length,
      `${label}: 应报告 ${expected.regressions.length} 处真实回退`);
    const actualByKey = new Map(verdict.regressions.map((entry) => [entry.key, entry]));
    for (const regression of expected.regressions) {
      const reported = actualByKey.get(regression.key);
      assert.ok(reported, `${label}: 应报告 ${regression.key} 的回退`);
      assert.ok(closeTo(reported.drop, regression.drop), `${label}: ${regression.key} 回退幅度应为 ${regression.drop}，实际 ${reported.drop}`);
      assert.ok(closeTo(reported.allowed, regression.allowed), `${label}: ${regression.key} 允许容差应为 ${regression.allowed}`);
    }
  } else {
    assert.deepEqual(verdict.regressions, [], `${label}: 不应报告回退`);
  }
  if (verdict.action === 'stop') {
    assert.equal(verdict.hypothesis, null, `${label}: 停止时不应再给改进假设`);
  } else {
    assert.equal(typeof verdict.hypothesis, 'string', `${label}: 未停止时应给出改进假设`);
    assert.ok(verdict.hypothesis.length > 0, `${label}: 假设不应为空`);
    if (expected.gap === null) {
      assert.equal(verdict.gap, null, `${label}: 缺少测量时不应编造差距`);
    } else if (expected.gap !== undefined) {
      assert.ok(closeTo(verdict.gap, expected.gap), `${label}: 当前差距应为 ${expected.gap}，实际 ${verdict.gap}`);
    }
  }
};

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback', '检查角色应为 evaluationFeedback');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, '真实 Profile 中应能解析 autodnaFeedback 服务');
  for (const method of ['evaluate', 'observe', 'snapshot', 'reset']) {
    assert.equal(typeof service[method], 'function', `服务应暴露 ${method}()`);
  }

  const initial = service.snapshot();
  const config = configFrom(initial);
  assert.ok(Array.isArray(config.objectives) && config.objectives.length >= 2,
    '真实配置应至少包含两个有优先级的目标');
  const keys = config.objectives.map((objective) => objective.key);
  assert.equal(new Set(keys).size, keys.length, '目标 key 不应重复');
  for (const objective of config.objectives) {
    assert.equal(typeof objective.key, 'string', '目标应有 key');
    assert.ok(isFiniteNumber(objective.target), `目标 ${objective.key} 应有数值阈值`);
    assert.ok(directionOf(objective) === objective.direction, `目标 ${objective.key} 方向应为 maximize/minimize`);
    assert.ok(isFiniteNumber(objective.tolerance) && objective.tolerance >= 0,
      `目标 ${objective.key} 的容差应为非负数`);
  }
  assert.ok(Number.isInteger(config.maxRounds) && config.maxRounds >= 1, '应配置有限的 maxRounds');
  assert.ok(isFiniteNumber(config.regressionTolerance) && config.regressionTolerance >= 0,
    '应配置非负的回归容忍度');

  service.reset();
  assert.equal(service.snapshot().observations.length, 0, 'reset() 应清空观测');
  const resetVerdict = service.snapshot().lastVerdict;
  if (resetVerdict !== null) {
    assert.equal(resetVerdict.reason, 'no-observations', 'reset() 后不应残留旧判定');
  }
  assertVerdict(assert, service.evaluate(), expectedVerdict(config, []), '空状态');

  const freshText = await assembledText(ctx);
  assert.equal(countOccurrences(freshText, FEEDBACK_PREFIX), 1, '同一次组装中反馈上下文只应注入一次');
  assert.ok(freshText.includes('no verdict yet'), '尚未判定时上下文应说明无判定');

  // Real session event channel: real Session + real observation events, no fake ctx.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(typeof session.append, 'function', '真实 Session 应支持 append');
  const emit = (values, round) => session.append(OBSERVATION_EVENT, { values, round });

  for (const scenario of scenarios(config)) {
    service.reset();
    for (const observation of scenario.observations) emit(observation.values, observation.round);
    const snap = service.snapshot();
    assert.equal(snap.observations.length, scenario.observations.length,
      `${scenario.id}: 每个真实会话事件应记录一次观测`);
    if (scenario.observations.length) {
      assert.deepEqual(snap.observations[snap.observations.length - 1].values,
        scenario.observations[scenario.observations.length - 1].values,
        `${scenario.id}: 观测应来自事件负载`);
    }
    assertVerdict(assert, snap.lastVerdict, expectedVerdict(config, scenario.observations), scenario.id);
  }

  // Prompt snapshot follows the real state: advance then regression stop.
  const [first, second] = config.objectives;
  const allowed = toleranceOf(first) + config.regressionTolerance;
  const base = metValue(first, allowed + 2);
  const advanceValues = { [first.key]: base, [second.key]: unmetValue(second, 1) };
  service.reset();
  emit(advanceValues, 0);
  const advanceText = await assembledText(ctx);
  assert.equal(countOccurrences(advanceText, FEEDBACK_PREFIX), 1, 'advance 快照应只注入一次');
  assert.ok(advanceText.includes(`${FEEDBACK_PREFIX} action=advance`), '上下文应随真实状态切换为 advance');
  assert.ok(advanceText.includes(`active=${second.key}`), '上下文应包含当前推进目标');
  assert.ok(advanceText.includes(`met=${first.key}`), '上下文应记录已达标目标');

  const regressed = degrade(first, base, allowed + 0.5);
  emit({ [first.key]: regressed, [second.key]: unmetValue(second, 1) }, 1);
  const stopText = await assembledText(ctx);
  assert.equal(countOccurrences(stopText, FEEDBACK_PREFIX), 1, 'regression 快照应只注入一次');
  assert.ok(stopText.includes(`${FEEDBACK_PREFIX} action=stop`), '上下文应反映停止判定');
  assert.ok(stopText.includes('reason=regression'), '停止原因应为真实回退');
  assert.ok(stopText.includes(`regressions=${first.key}`), '上下文应点名回退目标');
  assert.notEqual(advanceText, stopText, '不同真实状态应生成不同模型可见上下文');

  // Invalid event payload is ignored without mutating recorded state.
  service.reset();
  emit({ [first.key]: 'not-a-number' }, 0);
  assert.equal(service.snapshot().observations.length, 0, '非法事件不应污染状态');
  emit({ [first.key]: unmetValue(first, 1) }, 0);
  assert.equal(service.snapshot().observations.length, 1, '非法事件之后合法事件仍应被记录');

  // Direct service call rejects invalid values and keeps prior state intact.
  const countBefore = service.snapshot().observations.length;
  assert.throws(() => service.observe({ [first.key]: 'not-a-number' }, 1), TypeError,
    '非法观测应被拒绝');
  assert.throws(() => service.observe(null, 1), TypeError, '空观测应被拒绝');
  assert.equal(service.snapshot().observations.length, countBefore, '非法观测不得改变状态');

  service.reset();
  assert.equal(service.snapshot().observations.length, 0, 'reset() 应清空先前的合法观测');
  const finalVerdict = service.snapshot().lastVerdict;
  if (finalVerdict !== null) {
    assert.equal(finalVerdict.reason, 'no-observations', 'reset() 后不应残留旧判定');
  }
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', '检查角色应为 evaluationFeedback');
  assert.equal(typeof runTask, 'function', '集成检查应能驱动真实 Agent 回合');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, '真实 Profile 中应能解析 autodnaFeedback 服务');
  const config = configFrom(service.snapshot());
  assert.ok(Array.isArray(config.objectives) && config.objectives.length >= 2,
    '真实配置应至少包含两个有优先级的目标');

  const [first, second] = config.objectives;
  const allowed = toleranceOf(first) + config.regressionTolerance;
  // Keep the earlier objective met in both rounds: this is a real regression of an
  // achieved objective while optimizing the next one, not a plain below-target miss.
  const base = metValue(first, allowed + 2);
  const regressed = degrade(first, base, allowed + 0.5);
  assert.ok(meetsTarget(first, base), '回退夹具的基线必须已达标');
  assert.ok(meetsTarget(first, regressed), '回退夹具的当前值仍应达标，避免与 below-target 混淆');
  assert.ok(regressionDrop(first, base, regressed) > allowed, '回退夹具必须超过允许容差');

  const secondUnmet = unmetValue(second, 1);
  const advanceValues = { [first.key]: base, [second.key]: secondUnmet };
  const regressionValues = { [first.key]: regressed, [second.key]: secondUnmet };
  const advanceExpected = expectedVerdict(config, [{ round: 0, values: advanceValues }]);
  const regressionExpected = expectedVerdict(config, [
    { round: 0, values: advanceValues },
    { round: 1, values: regressionValues },
  ]);
  assert.equal(advanceExpected.action, 'advance', '首轮期望应为推进到下一目标');
  assert.equal(advanceExpected.active, second.key);
  assert.equal(regressionExpected.reason, 'regression', '第二轮期望应为真实回退停止');

  const marker = 'autodna-feedback-user-turn';
  const promptOne = `请依据当前评估快照继续优化，标记 ${marker}。`;
  const promptTwo = `请确认当前评估快照是否应停止，标记 ${marker}。`;
  let firstAgent;
  let firstCarrierText = '';

  const turnOne = await runTask({
    prompt: promptOne,
    responses: ['已读取当前评估快照，继续推进。'],
    before: (agent) => {
      firstAgent = agent;
      assert.ok(agent && agent.session, 'before 应收到真实 Agent 与会话');
      service.reset();
      service.observe(advanceValues, 0);
    },
    after: (agent, { requests }) => {
      assert.ok(agent && agent.session, 'after 应收到真实 Agent 与会话');
      assert.ok(requests.length >= 1, 'after 应看到真实模型请求');
      const carriers = verdictCarriers(requests[0]);
      assert.equal(carriers.length, 1, '首轮请求应恰好携带一个反馈快照');
      assert.equal(carriers[0].kind, 'runtime-context', '反馈快照必须以宿主 runtime-context 注入');
      firstCarrierText = carriers[0].text;
      assert.equal(countOccurrences(firstCarrierText, FEEDBACK_PREFIX), 1, '单条快照内前缀只应出现一次');
      assert.ok(firstCarrierText.includes('action=advance'), '首轮模型可见上下文应为 advance');
      assert.ok(firstCarrierText.includes(`active=${second.key}`), '首轮应点名下一目标');
      assert.ok(firstCarrierText.includes(`met=${first.key}`), '首轮应记录已达标目标');
      const userMessages = requestMessages(requests[0]).filter((message) =>
        sourceKind(message) !== 'runtime-context' && messageText(message).includes(marker));
      assert.equal(userMessages.length, 1, '真实用户输入应去重且不被宿主上下文压制');
    },
  });

  assert.ok(firstAgent && firstAgent.session, 'before 应收到真实 Agent 会话');
  assert.ok(turnOne.requests.length >= 1, '首轮应产生真实模型请求');
  assertVerdict(assert, service.snapshot().lastVerdict, advanceExpected, '首轮真实回合');
  assert.ok(turnOne.events.some((event) => event.type === 'user/message'
    && event.data && sourceKind(event.data) === 'runtime-context'
    && messageText(event.data).includes(FEEDBACK_PREFIX)
    && messageText(event.data).includes('action=advance')),
  '首轮会话日志应留存真实 runtime-context 快照事件');

  let secondCarrierText = '';
  const turnTwo = await runTask({
    prompt: promptTwo,
    responses: ['已读取停止判定。'],
    before: (agent) => {
      assert.ok(agent && agent.session, '第二轮 before 应收到真实 Agent 与会话');
      service.observe(regressionValues, 1);
    },
    after: (agent, { requests }) => {
      assert.ok(agent && agent.session, '第二轮 after 应收到真实 Agent 与会话');
      assert.ok(requests.length >= 1, '第二轮应看到真实模型请求');
      const carriers = verdictCarriers(requests[0]);
      assert.ok(carriers.length >= 1, '第二轮请求应携带反馈快照');
      const latest = carriers[carriers.length - 1];
      assert.equal(latest.kind, 'runtime-context', '第二轮反馈快照必须以 runtime-context 注入');
      secondCarrierText = latest.text;
      assert.equal(countOccurrences(secondCarrierText, FEEDBACK_PREFIX), 1, '第二轮最新快照内前缀只应出现一次');
      assert.ok(secondCarrierText.includes('action=stop'), '第二轮模型可见上下文应切换为 stop');
      assert.ok(secondCarrierText.includes('reason=regression'), '第二轮停止原因应为真实回退');
      assert.ok(secondCarrierText.includes(`regressions=${first.key}`), '第二轮应点名回退目标');
      assert.notEqual(secondCarrierText, firstCarrierText, '反馈快照必须随真实状态变化，不能是静态文本');
    },
  });

  assert.ok(turnTwo.requests.length >= 1, '第二轮应产生真实模型请求');
  assert.ok(service.snapshot().observations.length >= 2, '两个真实回合应累积观测');
  assertVerdict(assert, service.snapshot().lastVerdict, regressionExpected, '第二轮真实回合');
  assert.notEqual(requestText(turnOne.requests[0]), requestText(turnTwo.requests[0]),
    '两轮请求应因真实状态不同而不同');
}