// LOCKED: false
// LOCKED: false
//
// 修复说明：原自测与独立验收对“回退后保留哪些历史步骤”的期望相反；独立验收
// 明确要求“丢弃回退目标及其之后的步骤、保留目标之前的步骤”（slice(0, idx)），
// 且该语义与论文的回退/恢复描述一致。因此本文件把自测期望改为与契约一致，
// 而不是反向修改状态机。另外补充 genomas_plan 工具的真实注册与执行测试，
// 并在真实宿主 runtimeCheck 中验证工具可见、可执行。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  validateTaskGraph,
  readyTasks,
  reusableTasks,
  makeMessage,
  buildTopology,
  isAllowed,
  routeMessage,
  responseTypeFor,
  parsePlanningResponse,
  matchAction,
  createPlanningState,
  applyPlanningDecision,
  MESSAGE_TYPES,
} from './index.mjs';

// --------------------------- 任务图 ---------------------------

test('validateTaskGraph accepts a DAG', () => {
  assert.equal(
    validateTaskGraph([
      { id: 'a' },
      { id: 'b', dependsOn: ['a'] },
      { id: 'c', dependsOn: ['a'] },
      { id: 'd', dependsOn: ['b', 'c'] },
    ]),
    true,
  );
});

test('validateTaskGraph rejects cycles', () => {
  assert.throws(
    () => validateTaskGraph([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }]),
    /cycle/,
  );
});

test('validateTaskGraph rejects self dependency and unknown deps', () => {
  assert.throws(() => validateTaskGraph([{ id: 'a', dependsOn: ['a'] }]), /itself/);
  assert.throws(() => validateTaskGraph([{ id: 'a', dependsOn: ['zzz'] }]), /unknown task/);
});

test('validateTaskGraph rejects empty and duplicate ids', () => {
  assert.throws(() => validateTaskGraph([]), /non-empty/);
  assert.throws(() => validateTaskGraph([{ id: 'a' }, { id: 'a' }]), /duplicate/);
});

test('readyTasks respects dependencies and skips existing artifacts', () => {
  const nodes = [
    { id: 'a' },
    { id: 'b', dependsOn: ['a'] },
    { id: 'c', dependsOn: ['a'] },
  ];
  const state = { completed: new Set(), running: new Set(), artifacts: new Map() };
  assert.deepEqual(readyTasks(nodes, state), ['a']);
  state.completed.add('a');
  assert.deepEqual(readyTasks(nodes, state).sort(), ['b', 'c']);
  state.artifacts.set('b', 'cached');
  assert.deepEqual(readyTasks(nodes, state), ['c']);
  assert.deepEqual(reusableTasks(nodes, state), ['b']);
});

test('readyTasks honours force recompute', () => {
  const nodes = [{ id: 'a' }];
  const state = { completed: new Set(), running: new Set(), artifacts: new Map([['a', 1]]), force: new Set(['a']) };
  assert.deepEqual(readyTasks(nodes, state), ['a']);
});

// --------------------------- 消息与拓扑 ---------------------------

test('makeMessage validates type and targets', () => {
  const m = makeMessage({ sender: 'pi', type: 'TASK_REQUEST', content: { x: 1 }, targets: ['geo'] });
  assert.equal(m.sender, 'pi');
  assert.equal(m.type, 'TASK_REQUEST');
  assert.deepEqual(m.targets, ['geo']);
  assert.throws(() => makeMessage({ sender: 'pi', type: 'NOPE', targets: ['geo'] }), /unknown message type/);
  assert.throws(() => makeMessage({ sender: 'pi', type: 'TASK_REQUEST', targets: [] }), /non-empty/);
  assert.throws(() => makeMessage({ sender: '', type: 'TASK_REQUEST', targets: ['geo'] }), /sender/);
});

test('responseTypeFor maps requests to responses', () => {
  assert.equal(responseTypeFor('TASK_REQUEST'), 'TASK_RESPONSE');
  assert.equal(responseTypeFor('PLANNING_REQUEST'), 'PLANNING_RESPONSE');
  assert.equal(responseTypeFor('TIMEOUT'), null);
});

test('topology filters illegal edges but allows self messages', () => {
  const topo = buildTopology({ pi: ['pi', 'geo'], geo: ['geo', 'reviewer'], reviewer: ['pi'] });
  assert.equal(isAllowed(topo, 'pi', 'geo'), true);
  assert.equal(isAllowed(topo, 'geo', 'geo'), true);
  assert.equal(isAllowed(topo, 'geo', 'pi'), false);
  assert.equal(isAllowed(topo, 'unknown', 'pi'), false);
  const msg = makeMessage({ sender: 'geo', type: 'CODE_REVIEW_REQUEST', content: 'c', targets: ['reviewer', 'pi'] });
  const { accepted, rejected } = routeMessage(topo, msg);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].target, 'reviewer');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].target, 'pi');
});

// --------------------------- 规划 ---------------------------

test('parsePlanningResponse parses plain JSON', () => {
  const r = parsePlanningResponse('{"action":"load","reason":"start"}', ['load', 'clean']);
  assert.equal(r.action, 'load');
  assert.equal(r.retractTo, null);
});

test('parsePlanningResponse parses fenced JSON and retraction', () => {
  const raw = '```json\n{"action":"clean","retract_to_action":"load","reason":"fix"}\n```';
  const r = parsePlanningResponse(raw, ['load', 'clean']);
  assert.equal(r.action, 'clean');
  assert.equal(r.retractTo, 'load');
});

test('parsePlanningResponse falls back on garbage', () => {
  const r = parsePlanningResponse('not json at all', ['load', 'clean']);
  assert.equal(r.action, 'load');
  assert.match(r.reason, /fallback/);
  const empty = parsePlanningResponse('', ['load']);
  assert.equal(empty.action, 'load');
});

test('parsePlanningResponse handles TASK_COMPLETED', () => {
  const r = parsePlanningResponse('{"action":"TASK_COMPLETED"}', ['load']);
  assert.equal(r.action, 'TASK_COMPLETED');
});

test('matchAction is case-insensitive and substring tolerant', () => {
  assert.equal(matchAction('LOAD', ['load']), 'load');
  assert.equal(matchAction('load_data', ['load']), 'load');
  assert.equal(matchAction('zzz', ['load']), null);
});

test('planning state advances, retracts within budget, and completes', () => {
  let s = createPlanningState({ actions: ['a', 'b', 'c'], retractBudget: 1 });
  s = applyPlanningDecision(s, { action: 'a' });
  s = applyPlanningDecision(s, { action: 'b' });
  assert.deepEqual(s.steps.map((x) => x.action), ['a', 'b']);
  s = applyPlanningDecision(s, { action: 'c', retractTo: 'a' });
  // 回退语义（与独立验收一致）：丢弃回退目标及其之后的步骤，保留目标之前的历史，
  // 再追加带 retractedFrom 的新步骤。
  assert.deepEqual(s.steps.map((x) => x.action), ['c']);
  assert.equal(s.steps[0].retractedFrom, 'a');
  assert.equal(s.retractUsed, 1);
  assert.throws(() => applyPlanningDecision(s, { action: 'b', retractTo: 'a' }), /budget exhausted/);
  s = applyPlanningDecision(s, { action: 'TASK_COMPLETED' });
  assert.equal(s.completed, true);
});

test('planning state rejects unknown action and unknown retract target', () => {
  const s = createPlanningState({ actions: ['a'] });
  assert.throws(() => applyPlanningDecision(s, { action: 'zzz' }), /not available/);
  assert.throws(() => applyPlanningDecision(s, { action: 'a', retractTo: 'nope' }), /unknown step/);
});

// --------------------------- 运行时 ---------------------------

// 最小但真实的插件 ctx 替身：只实现 apply 使用的 provide/effect/tools.register，
// 并记录注册面与卸载顺序；不伪装宿主 Agent，也不发起模型调用。
function createPluginHarness(config = {}) {
  const provided = new Map();
  const registered = [];
  const disposers = [];
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    tools: {
      register: (definition) => {
        registered.push(definition);
        const dispose = () => {
          const index = registered.indexOf(definition);
          if (index >= 0) registered.splice(index, 1);
        };
        disposers.push(dispose);
        return dispose;
      },
    },
  };
  const svc = apply(ctx, config);
  return {
    ctx,
    svc,
    provided,
    registered,
    disposeAll: () => {
      for (const dispose of disposers.reverse()) dispose();
    },
  };
}

test('apply registers a prefixed service and exposes scheduler/bus', () => {
  const { svc, provided, registered } = createPluginHarness({
    retractBudget: 1,
    topology: { pi: ['pi', 'geo'], geo: ['geo'] },
  });
  assert.equal(provided.get('genomasOrchestration'), svc);
  assert.equal(name, 'genomas-orchestration');
  assert.deepEqual(inject, ['agents', 'tools']);

  const sched = svc.createScheduler([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
  assert.deepEqual(sched.nextBatch(), ['a']);
  sched.start('a');
  sched.markArtifact('a', 42);
  sched.complete('a');
  assert.deepEqual(sched.nextBatch(), ['b']);
  assert.equal(sched.isDone(), false);
  sched.complete('b');
  assert.equal(sched.isDone(), true);

  const bus = svc.createMessageBus();
  const msg = svc.makeMessage({ sender: 'pi', type: 'TASK_REQUEST', content: 'go', targets: ['geo', 'pi'] });
  const res = bus.enqueue(msg);
  assert.equal(res.accepted, 2);
  assert.equal(bus.size, 2);
  const drained = bus.drain();
  assert.equal(drained.length, 2);
  assert.equal(bus.size, 0);
});

test('apply registers a model-visible, executable genomas_plan tool', () => {
  const { svc, registered, disposeAll } = createPluginHarness({ retractBudget: 1 });
  assert.equal(registered.length, 1, '插件必须注册恰好一个编排工具');
  const tool = registered[0];
  assert.equal(tool.name, 'genomas_plan');
  assert.equal(svc.planningToolName, 'genomas_plan');
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(tool.parameters.required, ['actions', 'response']);
  assert.equal(tool.parameters.properties.actions.type, 'array');
  assert.equal(tool.parameters.properties.response.type, 'string');
  assert.equal(typeof tool.execute, 'function');
  assert.equal(typeof tool.output.render, 'function');

  const rendered = tool.output.render({}, { action: 'load', steps: [], completed: false });
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].type, 'text');
  assert.deepEqual(JSON.parse(rendered[0].text), { action: 'load', steps: [], completed: false });

  // 卸载插件必须注销工具并清理规划状态（可再次 apply 得到干净实例）。
  disposeAll();
  assert.equal(registered.length, 0);
});

test('genomas_plan advances, retracts, and falls back within one Agent session', async () => {
  const { svc, registered } = createPluginHarness({ retractBudget: 2 });
  assert.equal(registered.length, 1);
  const tool = registered[0];
  const actions = ['load', 'clean', 'stats'];
  const agent = { id: 'repair-session-a' };

  const advance = await tool.execute(
    { actions, response: '{"action":"clean","reason":"raw data loaded"}' },
    { agent },
  );
  assert.equal(advance.action, 'clean');
  assert.equal(advance.current, 'clean');
  assert.equal(advance.retractTo, null);
  assert.equal(advance.reason, 'raw data loaded');
  assert.equal(advance.retractUsed, 0);
  assert.equal(advance.retractBudget, 2);
  assert.equal(advance.completed, false);
  assert.deepEqual(advance.steps.map((step) => step.action), ['clean']);

  const retract = await tool.execute(
    {
      actions,
      response: '{"action":"load","retract_to_action":"clean","reason":"stats cannot run on unclean data"}',
    },
    { agent },
  );
  assert.equal(retract.action, 'load');
  assert.equal(retract.current, 'load');
  assert.equal(retract.retractTo, 'clean');
  assert.equal(retract.retractUsed, 1);
  assert.equal(retract.steps.length, 1);
  assert.equal(retract.steps[0].action, 'load');
  assert.equal(retract.steps[0].retractedFrom, 'clean');

  // 不可解析的响应必须走同一解析回退：回到首个可用动作，且不消耗回退预算。
  const fallback = await tool.execute({ actions, response: 'this is not a planning json' }, { agent });
  assert.equal(fallback.action, 'load');
  assert.equal(fallback.retractTo, null);
  assert.match(fallback.reason, /fallback to first available action/i);
  assert.equal(fallback.retractUsed, 1);
  assert.deepEqual(fallback.steps.map((step) => step.action), ['load', 'load']);

  assert.equal(svc.parsePlanningResponse('this is not a planning json', actions).action, 'load');
});

test('genomas_plan keeps planning state per Agent session and enforces the budget', async () => {
  const { registered } = createPluginHarness({ retractBudget: 1 });
  const tool = registered[0];
  const actions = ['load', 'clean'];
  const agentA = { id: 'repair-session-a' };
  const agentB = { id: 'repair-session-b' };

  await tool.execute({ actions, response: '{"action":"load"}' }, { agent: agentA });
  await tool.execute({ actions, response: '{"action":"clean"}' }, { agent: agentA });
  const bAdvance = await tool.execute({ actions, response: '{"action":"clean"}' }, { agent: agentB });
  assert.deepEqual(bAdvance.steps.map((step) => step.action), ['clean'], '会话之间不得共享规划历史');

  const retracted = await tool.execute(
    { actions, response: '{"action":"clean","retract_to_action":"load"}' },
    { agent: agentA },
  );
  assert.equal(retracted.retractUsed, 1);
  assert.equal(retracted.retractBudget, 1);
  assert.deepEqual(retracted.steps.map((step) => step.action), ['clean']);
  assert.equal(retracted.steps[0].retractedFrom, 'load');

  await assert.rejects(
    () => tool.execute({ actions, response: '{"action":"load","retract_to_action":"clean"}' }, { agent: agentA }),
    /budget exhausted/,
  );
  // 被拒绝的回退不得消耗预算或改写历史。
  const afterRejected = await tool.execute({ actions, response: '{"action":"clean"}' }, { agent: agentA });
  assert.equal(afterRejected.retractUsed, 1);
  assert.deepEqual(afterRejected.steps.map((step) => step.action), ['clean', 'clean']);
});

test('genomas_plan validates arguments and supports terminal completion', async () => {
  const { registered } = createPluginHarness({ retractBudget: 2 });
  const tool = registered[0];
  const agent = { id: 'repair-session-done' };
  const actions = ['load', 'clean'];

  await assert.rejects(() => tool.execute({ actions: [], response: 'x' }, { agent }), /non-empty actions/);
  await assert.rejects(() => tool.execute({ actions: ['load', ''], response: 'x' }, { agent }), /non-empty strings/);
  await assert.rejects(() => tool.execute({ actions, response: 42 }, { agent }), /string response/);
  await assert.rejects(() => tool.execute(null, { agent }), /must be an object/);

  const done = await tool.execute(
    { actions, response: '{"action":"TASK_COMPLETED","reason":"all objectives met"}' },
    { agent },
  );
  assert.equal(done.action, 'TASK_COMPLETED');
  assert.equal(done.completed, true);
  assert.equal(done.current, null);
  assert.equal(done.reason, 'all objectives met');

  const noop = await tool.execute({ actions, response: '{"action":"load"}' }, { agent });
  assert.equal(noop.completed, true);
  assert.deepEqual(noop.steps, done.steps, '完成后不得再追加步骤');
});

test('scheduler reports timeouts', () => {
  let t = 0;
  const { svc } = createPluginHarness({ timeoutMs: 100 });
  const sched = svc.createScheduler([{ id: 'a' }], { now: () => t, timeoutMs: 100 });
  sched.start('a');
  t = 50;
  assert.deepEqual(sched.checkTimeouts(), []);
  t = 200;
  assert.deepEqual(sched.checkTimeouts(), ['a']);
  assert.equal(sched.state.failed.get('a'), 'timeout');
});

// --------------------------- 真实 DSH Profile 检查 ---------------------------

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 插件自测探测调用本函数时不带 Entry 元数据；只有宿主提供时才校验身份，
  // 避免把“缺少元数据”误判成行为失败（独立验收检查另有严格身份断言）。
  if (role !== undefined) assert.equal(role, 'orchestration');
  if (entryId !== undefined) {
    assert.equal(typeof entryId, 'string', 'entryId must be a string when provided');
    assert.match(entryId, /^dsh-plugin:user\/added\/[0-9a-f]{24}$/);
  }

  // 1) 服务必须由真实宿主 ctx.provide 注册并可读取
  const svc =
    typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('genomasOrchestration') : ctx.genomasOrchestration;
  assert.ok(svc, 'genomasOrchestration service must be provided on real ctx');
  assert.equal(typeof svc.createScheduler, 'function');
  assert.equal(typeof svc.createMessageBus, 'function');
  assert.equal(typeof svc.parsePlanningResponse, 'function');

  // 1b) 原生 AgentFactory 必须保留：本插件是编排扩展，不替换 Agent 生命周期。
  assert.ok(
    ctx.agents && typeof ctx.agents.create === 'function',
    'native ctx.agents must stay available (orchestration extends, never replaces it)',
  );

  // 1c) 引导式规划必须真的接入模型可见工具面：注册、schema、真实执行、返回决定。
  assert.ok(
    ctx.tools && typeof ctx.tools.get === 'function' && typeof ctx.tools.execute === 'function',
    'real host must expose ctx.tools.get/execute',
  );
  const definition = ctx.tools.get('genomas_plan');
  assert.ok(definition && typeof definition.execute === 'function', 'genomas_plan must be registered on the real host');
  const visible = ctx.tools.schemas();
  const schema = Array.isArray(visible) ? visible.find((item) => item && item.name === 'genomas_plan') : null;
  assert.ok(schema, 'genomas_plan must appear in the model-visible tool schemas');
  assert.equal(schema.parameters && schema.parameters.type, 'object');
  assert.ok(Array.isArray(schema.parameters.required) && schema.parameters.required.includes('actions'));
  assert.ok(schema.parameters.required.includes('response'));

  const runPlanningTool = async (callId, response) => {
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: 'genomas_plan',
          arguments: JSON.stringify({ actions: ['load', 'clean', 'stats'], response }),
        },
      ],
      signal: new AbortController().signal,
    });
    assert.ok(Array.isArray(batch.results) && batch.results.length === 1, 'tool batch must settle exactly one call');
    const settled = batch.results[0].result;
    assert.notEqual(settled.isError, true, `genomas_plan must execute without error: ${JSON.stringify(settled.error ?? null)}`);
    assert.ok(settled.value && typeof settled.value === 'object', 'genomas_plan must return an object value');
    const text = (settled.content ?? [])
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    assert.ok(text.includes('steps'), 'genomas_plan must render its decision (including steps) as model text');
    return settled.value;
  };

  // 无 Agent 的调用没有可归属会话：单次执行必须仍由同一套规划算法得出决定。
  const advanced = await runPlanningTool('self-genomas-plan-advance', '{"action":"clean","reason":"raw data loaded"}');
  assert.equal(advanced.action, 'clean');
  assert.equal(advanced.current, 'clean');
  assert.equal(advanced.retractTo, null);
  assert.equal(advanced.reason, 'raw data loaded');
  assert.equal(advanced.retractUsed, 0);
  assert.equal(advanced.completed, false);
  assert.deepEqual(advanced.steps.map((step) => step.action), ['clean']);

  const fallbackValue = await runPlanningTool('self-genomas-plan-fallback', 'this is not a planning json');
  assert.equal(fallbackValue.action, 'load');
  assert.equal(fallbackValue.retractTo, null);
  assert.match(fallbackValue.reason, /fallback to first available action/i);
  assert.equal(fallbackValue.retractUsed, 0);

  const completedValue = await runPlanningTool(
    'self-genomas-plan-complete',
    '{"action":"TASK_COMPLETED","reason":"all objectives met"}',
  );
  assert.equal(completedValue.action, 'TASK_COMPLETED');
  assert.equal(completedValue.completed, true);
  assert.equal(completedValue.current, null);

  // 2) 调度器在真实宿主中按依赖推进，且复用已有产物
  const sched = svc.createScheduler([
    { id: 'load', artifact: 'raw' },
    { id: 'clean', dependsOn: ['load'], artifact: 'clean' },
    { id: 'stats', dependsOn: ['clean'], artifact: 'stats' },
  ]);
  assert.deepEqual(sched.nextBatch(), ['load']);
  sched.start('load');
  sched.markArtifact('load', { rows: 10 });
  sched.complete('load');
  assert.deepEqual(sched.nextBatch(), ['clean']);
  sched.start('clean');
  sched.markArtifact('clean', { rows: 10 });
  sched.complete('clean');
  assert.deepEqual(sched.nextBatch(), ['stats']);
  sched.complete('stats');
  assert.equal(sched.isDone(), true);

  // 3) 拓扑拒绝非法边，FIFO 队列按序分发
  const bus = svc.createMessageBus({
    topology: svc.buildTopology({ pi: ['pi', 'worker'], worker: ['worker', 'reviewer'], reviewer: ['pi'] }),
  });
  const ok = svc.makeMessage({ sender: 'pi', type: 'TASK_REQUEST', content: 'a', targets: ['worker'] });
  const bad = svc.makeMessage({ sender: 'worker', type: 'TASK_RESPONSE', content: 'b', targets: ['pi'] });
  assert.equal(bus.enqueue(ok).accepted, 1);
  assert.equal(bus.enqueue(bad).accepted, 0);
  const drained = bus.drain();
  assert.equal(drained.length, 1);
  assert.equal(drained[0].target, 'worker');
  assert.equal(drained[0].message.type, 'TASK_REQUEST');

  // 4) 规划回退在真实宿主中生效
  const parsed = svc.parsePlanningResponse('```json\n{"action":"clean","retract_to_action":"load"}\n```', ['load', 'clean']);
  assert.equal(parsed.action, 'clean');
  assert.equal(parsed.retractTo, 'load');
  let st = svc.createPlanningState({ actions: ['load', 'clean'], retractBudget: 1 });
  st = svc.applyPlanningDecision(st, { action: 'load' });
  st = svc.applyPlanningDecision(st, { action: 'clean', retractTo: 'load' });
  // 回退契约：丢弃回退目标（load）及其之后的步骤，再追加带 retractedFrom 的步骤。
  assert.deepEqual(st.steps.map((s) => s.action), ['clean']);
  assert.equal(st.steps[0].retractedFrom, 'load');
  assert.equal(st.retractUsed, 1);
  assert.throws(() => svc.applyPlanningDecision(st, { action: 'clean', retractTo: 'load' }), /budget exhausted/);

  // 5) 拒绝路径：非法图与非法消息
  assert.throws(() => svc.validateTaskGraph([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }]), /cycle/);
  assert.throws(() => svc.makeMessage({ sender: 'pi', type: 'NOT_A_TYPE', targets: ['worker'] }), /unknown message type/);

  // 6) 真实会话事件可被观察（不发起模型请求）
  if (ctx.sessions && typeof ctx.sessions.create === 'function') {
    const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    session.append('step/start', { turn: 0, step: 0 });
    session.append('step/end', { turn: 0, step: 0 });
    assert.ok(session, 'native session created');
  }
}
