// LOCKED: false
// LOCKED: false
// 机制自测：纯规划/状态机逻辑的确定性单元测试 + 真实宿主上的 runtimeCheck。
// runtimeCheck 由 DSH 原生契约探针调用（tests.runtimeCheck(app.ctx, assert)），
// 只读取已安装 Profile 的真实服务与真实 systemPrompt，不构造假 ctx、不自行 apply。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  topologicalOrder,
  validateTaskSequence,
  planTasks,
  createChainExecutor,
  createPlannerService,
} from './index.mjs';

const SERVICE = 'crisprGptPlanner';
const PREFIX = 'crisprGptPlanner';

const TABLE = [
  { id: 't1', description: 'cas selection', dependsOn: [] },
  { id: 't2', description: 'delivery selection', dependsOn: ['t1'] },
  { id: 't3', description: 'grna design', dependsOn: ['t2'] },
  { id: 't4', description: 'off-target prediction', dependsOn: ['t3'] },
];

const MACHINES = {
  t1: { states: [{ name: 't1_select_cas' }, { name: 't1_confirm_cas' }] },
  t2: { states: [{ name: 't2_delivery' }] },
  t3: { states: [{ name: 't3_grna' }, { name: 't3_rank' }] },
  t4: { states: [{ name: 't4_offtarget' }] },
};

const FAIL_TABLE = [{ id: 'f1', description: 'failure probe', dependsOn: [] }];
const FAIL_MACHINES = { f1: { states: [{ name: 'f1_gate_check', next: () => '__fail__' }] } };

// ---------- 纯逻辑：任务表、拓扑与规划 ----------

test('插件按真实 DSH 契约导出 name / inject / apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject) && inject.includes('systemPrompt'));
  assert.equal(typeof apply, 'function');
});

test('任务表拒绝空表、重复 id、未知依赖与自依赖', () => {
  assert.throws(() => topologicalOrder([]), /non-empty array/);
  assert.throws(() => topologicalOrder([{ id: 'a' }, { id: 'a' }]), /duplicate task id/);
  assert.throws(() => topologicalOrder([{ id: 'a', dependsOn: ['b'] }]), /unknown task b/);
  assert.throws(() => topologicalOrder([{ id: 'a', dependsOn: ['a'] }]), /depends on itself/);
});

test('拓扑排序按依赖先行，并拒绝环', () => {
  assert.deepEqual(topologicalOrder(TABLE), ['t1', 't2', 't3', 't4']);
  const cyclic = [
    { id: 'a', dependsOn: ['b'] },
    { id: 'b', dependsOn: ['a'] },
  ];
  assert.throws(() => topologicalOrder(cyclic), /dependency cycle/);
});

test('序列校验拒绝未知、重复与依赖倒序', () => {
  assert.equal(validateTaskSequence(TABLE, ['t1', 't2']), true);
  assert.throws(() => validateTaskSequence(TABLE, ['t1', 'zzz']), /unknown task/);
  assert.throws(() => validateTaskSequence(TABLE, ['t1', 't1']), /duplicate task/);
  assert.throws(() => validateTaskSequence(TABLE, ['t2', 't1']), /before its dependency/);
  assert.throws(() => validateTaskSequence(TABLE, 't1'), /must be an array/);
});

test('规划把命中任务及其传递依赖按拓扑顺序展开', () => {
  assert.deepEqual(planTasks('please do grna design', TABLE).tasks, ['t1', 't2', 't3']);
  assert.deepEqual(planTasks('run off-target prediction', TABLE).tasks, ['t1', 't2', 't3', 't4']);
  assert.deepEqual(planTasks('cas selection', TABLE).tasks, ['t1']);
});

test('规划产出 ReAct 结构与可核验的思维链，且动作可配置', () => {
  const plan = planTasks('please do grna design', TABLE);
  assert.equal(plan.action, 'plan');
  assert.ok(plan.thoughts.length > 0);
  assert.ok(plan.thoughts.some((t) => t.includes('t3')));
  assert.match(plan.rationale, /planned 3 task\(s\) from 4 available task\(s\)/);
  const other = planTasks('cas selection', TABLE, { candidateActions: ['inspect'] });
  assert.equal(other.action, 'inspect');
  assert.throws(() => planTasks('cas selection', TABLE, { candidateActions: [] }), /non-empty array/);
});

test('未命中任何任务时退化为全表拓扑流程，空请求被拒绝', () => {
  const plan = planTasks('design a completely unrelated assay', TABLE);
  assert.deepEqual(plan.tasks, ['t1', 't2', 't3', 't4']);
  assert.ok(plan.thoughts.some((t) => t.includes('full topological workflow')));
  assert.throws(() => planTasks('   ', TABLE), /non-empty string/);
});

// ---------- 纯逻辑：状态机链执行器 ----------

test('链执行器按规划顺序跨任务逐状态推进并结束', () => {
  const plan = planTasks('please do grna design', TABLE);
  const ex = createChainExecutor(TABLE, plan, MACHINES);
  assert.deepEqual(ex.frozenTasks, ['t1', 't2', 't3']);
  assert.deepEqual(ex.current(), { task: 't1', state: 't1_select_cas' });

  const walked = [];
  let guard = 0;
  while (!ex.done && guard < 20) {
    const cur = ex.current();
    walked.push(`${cur.task}:${cur.state}`);
    const out = ex.step(`in-${walked.length}`);
    assert.equal(out.state, cur.state);
    guard += 1;
  }
  assert.deepEqual(walked, [
    't1:t1_select_cas',
    't1:t1_confirm_cas',
    't2:t2_delivery',
    't3:t3_grna',
    't3:t3_rank',
  ]);
  assert.equal(ex.done, true);
  assert.equal(ex.history.length, 5);
  assert.equal(ex.history[0].state, 't1_select_cas');
  assert.equal(ex.history[2].task, 't2');
  assert.deepEqual(ex.history[0], { task: 't1', state: 't1_select_cas', input: 'in-1' });
  assert.throws(() => ex.step('late'), /already finished/);
});

test('执行期任务集合冻结，增删任务被拒绝', () => {
  const plan = planTasks('please do grna design', TABLE);
  const ex = createChainExecutor(TABLE, plan, MACHINES);
  assert.throws(() => ex.addTask(), /cannot add tasks/);
  assert.throws(() => ex.removeTask(), /cannot remove tasks/);
  assert.deepEqual(ex.frozenTasks, ['t1', 't2', 't3']);
  assert.deepEqual(ex.current(), { task: 't1', state: 't1_select_cas' });
});

test('状态机 next 函数按输入选择分支', () => {
  const branchTable = [{ id: 'c1', description: 'branch probe', dependsOn: [] }];
  const branchMachines = {
    c1: {
      states: [
        { name: 'branch_decide', next: (input) => (input === 'alt_path' ? 'branch_alt' : 'branch_default') },
        { name: 'branch_default' },
        { name: 'branch_alt' },
      ],
    },
  };
  const plan = planTasks('branch probe', branchTable);
  const alt = createChainExecutor(branchTable, plan, branchMachines);
  alt.step('alt_path');
  assert.deepEqual(alt.current(), { task: 'c1', state: 'branch_alt' });
  const fallback = createChainExecutor(branchTable, plan, branchMachines);
  fallback.step('normal_path');
  assert.deepEqual(fallback.current(), { task: 'c1', state: 'branch_default' });
});

test('__fail__ 中止执行并拒绝后续推进', () => {
  const plan = planTasks('failure probe', FAIL_TABLE);
  const ex = createChainExecutor(FAIL_TABLE, plan, FAIL_MACHINES);
  ex.step('proceed');
  assert.ok(ex.failed);
  assert.match(ex.failed, /signalled failure/);
  assert.throws(() => ex.step('again'), /execution failed/);
});

test('未知 next 状态与缺失状态机都被拒绝', () => {
  const plan = planTasks('cas selection', TABLE);
  const badNext = createChainExecutor(TABLE, plan, { t1: { states: [{ name: 'a', next: 'nope' }] } });
  assert.throws(() => badNext.step('go'), /unknown next state/);
  const twoStep = planTasks('please do delivery selection', TABLE);
  assert.deepEqual(twoStep.tasks, ['t1', 't2']);
  assert.throws(() => createChainExecutor(TABLE, twoStep, { t1: MACHINES.t1 }), /missing or empty state machine/);
  assert.throws(() => createChainExecutor(TABLE, twoStep, null), /must be an object/);
});

test('key=value 输入带回为链级实验变量', () => {
  const plan = planTasks('please do grna design', TABLE);
  const ex = createChainExecutor(TABLE, plan, MACHINES);
  assert.deepEqual(ex.variables, {});
  ex.step('cas=cas9, sample=HEK293T');
  assert.deepEqual(ex.variables, { cas: 'cas9', sample: 'HEK293T' });
  ex.step('no variables here');
  assert.equal(ex.history.length, 2);
  assert.deepEqual(ex.variables, { cas: 'cas9', sample: 'HEK293T' });
});

// ---------- 服务层：提示词随机制状态实时变化 ----------

test('未规划时提示词说明无活动链，且不含执行器状态', () => {
  const service = createPlannerService();
  const warm = service.renderPrompt();
  assert.ok(warm.length > 0);
  assert.match(warm, /no task chain is active|current task chain: none/);
  assert.ok(!warm.includes('t1_select_cas'));
});

test('规划并建链后提示词包含依赖有序任务链与当前状态', () => {
  const service = createPlannerService();
  const warm = service.renderPrompt();
  const plan = service.planTasks('please do grna design', TABLE);
  const ex = service.createChainExecutor(TABLE, plan, MACHINES);
  const text = service.renderPrompt();
  assert.notEqual(text, warm);
  assert.ok(text.includes('please do grna design'));
  let pos = -1;
  for (const token of ['t1', 't2', 't3']) {
    const at = text.indexOf(token, pos + 1);
    assert.ok(at > pos, `期望按顺序出现 ${token}`);
    pos = at;
  }
  assert.ok(text.includes('t1_select_cas'));
  assert.ok(!ex.done);
});

test('推进状态后提示词跟随新状态，并保留已走过的状态', () => {
  const service = createPlannerService();
  const plan = service.planTasks('please do grna design', TABLE);
  const ex = service.createChainExecutor(TABLE, plan, MACHINES);
  const before = service.renderPrompt();
  const out = ex.step('cas=cas9');
  assert.equal(out.state, 't1_select_cas');
  const after = service.renderPrompt();
  assert.notEqual(after, before);
  assert.ok(after.includes('t1_confirm_cas'));
  assert.ok(after.includes('t1/t1_select_cas'));
  assert.ok(after.includes('cas=cas9'));
});

test('新链取代旧链：失败链的提示词不再展示上一链状态', () => {
  const service = createPlannerService();
  const plan = service.planTasks('please do grna design', TABLE);
  const ex = service.createChainExecutor(TABLE, plan, MACHINES);
  ex.step('confirmed by user');
  assert.ok(service.renderPrompt().includes('t1_confirm_cas'));

  const failPlan = service.planTasks('failure probe', FAIL_TABLE);
  const exFail = service.createChainExecutor(FAIL_TABLE, failPlan, FAIL_MACHINES);
  exFail.step('proceed');
  const text = service.renderPrompt();
  assert.ok(text.includes('f1_gate_check'));
  assert.match(text, /FAILED/);
  assert.ok(!text.includes('t1_confirm_cas'));
});

test('planAndChain 一步完成并返回同一链执行器与规划句柄', () => {
  const service = createPlannerService();
  const ex = service.planAndChain('run off-target prediction', TABLE, MACHINES);
  assert.deepEqual(ex.frozenTasks, ['t1', 't2', 't3', 't4']);
  assert.deepEqual(ex.current(), { task: 't1', state: 't1_select_cas' });
  assert.deepEqual(ex.plan.tasks, ['t1', 't2', 't3', 't4']);
  assert.equal(ex.executor, ex);
  const snapshot = service.snapshot();
  assert.deepEqual(snapshot.tasks, ['t1', 't2', 't3', 't4']);
  assert.equal(snapshot.request, 'run off-target prediction');
  assert.deepEqual(service.activeChain.tasks, ['t1', 't2', 't3', 't4']);
});

test('服务可配置默认任务表与状态机', () => {
  const service = createPlannerService({ taskTable: TABLE, stateMachines: MACHINES });
  const ex = service.planAndChain('cas selection');
  assert.deepEqual(ex.frozenTasks, ['t1']);
  assert.throws(() => createPlannerService().planTasks('cas selection', undefined), /taskTable is required/);
});

// ---------- 真实宿主上的机制检查 ----------

function sectionText(assembled) {
  const sections = (assembled && assembled.sections) || [];
  return sections
    .filter((s) => s && typeof s.name === 'string' && s.name.startsWith(`${PREFIX}.`))
    .map((s) => (typeof s.text === 'string' ? s.text : ''))
    .join('\n');
}

/**
 * 数据：真实宿主 Context、真实 systemPrompt。算法：读取已安装服务，验证规划/建链/推进
 * 与提示词 section 的实时渲染；不重新 apply 插件、不构造假服务。
 */
export async function runtimeCheck(ctx, assertion) {
  assertion.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '真实宿主应提供 ctx.reflect.get');
  const service = ctx.reflect.get(SERVICE);
  assertion.ok(service, `已安装 Profile 应暴露真实服务 ${SERVICE}`);
  for (const method of ['planTasks', 'createChainExecutor', 'planAndChain', 'renderPrompt', 'snapshot']) {
    assertion.equal(typeof service[method], 'function', `${SERVICE}.${method} 应为函数`);
  }
  assertion.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '宿主应提供 systemPrompt.assemble');

  // 1) 规划与建链走真实服务。
  const plan = service.planTasks('please do grna design', TABLE);
  assertion.deepEqual(plan.tasks, ['t1', 't2', 't3'], '规划应包含命中任务及其传递依赖');
  const ex = service.createChainExecutor(TABLE, plan, MACHINES);
  assertion.deepEqual(ex.current(), { task: 't1', state: 't1_select_cas' });

  // 2) 唯一前缀的 section 已注册，且文本由机制状态实时渲染。
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = ((assembled && assembled.sections) || []).filter(
    (s) => s && typeof s.name === 'string' && s.name.startsWith(PREFIX),
  );
  assertion.ok(sections.length >= 1, `提示词中应存在 ${PREFIX} 前缀的 section`);
  assertion.ok(
    sections.every((s) => s.name.startsWith(`${PREFIX}.`)),
    `插件 section 名应带 ${PREFIX}. 前缀`,
  );
  const planned = sectionText(assembled);
  assertion.ok(planned.includes('t1_select_cas'), '提示词应包含执行器当前状态');
  assertion.ok(planned.includes('t2') && planned.includes('t3'), '提示词应包含完整任务链');

  // 3) 推进状态后重新组装，文本必须变化（证明不是静态文案）。
  const stepOut = ex.step('cas=cas9');
  assertion.equal(stepOut.state, 't1_select_cas');
  const advanced = sectionText(await ctx.systemPrompt.assemble({}));
  assertion.notEqual(advanced, planned, '状态推进后提示词文本应变化');
  assertion.ok(advanced.includes('t1_confirm_cas'), '提示词应反映推进后的当前状态');

  // 4) 服务状态可被结构化读取，供审计与其它插件复用。
  const snapshot = service.snapshot();
  assertion.deepEqual(snapshot.tasks, ['t1', 't2', 't3']);
  assertion.deepEqual(snapshot.current, { task: 't1', state: 't1_confirm_cas' });
  assertion.deepEqual(snapshot.variables, { cas: 'cas9' });
}