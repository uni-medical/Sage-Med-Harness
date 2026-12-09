// LOCKED: false
// 独立验收：CRISPR-GPT Planner/Task-executor 机制的 DSH 集成。
// 只通过已安装 Profile 的真实服务（ctx.reflect.get）与真实 Agent 回合验证，
// 不导入旧插件源码、不构造假 ctx、不调用外部模型。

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

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      if (typeof b === 'string') return b;
      if (b && typeof b.text === 'string') return b.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function requestText(req) {
  const msgs = req && Array.isArray(req.messages) ? req.messages : [];
  return msgs
    .map((m) => textFromContent(m && m.content))
    .filter(Boolean)
    .join('\n');
}

// assistant/message 的正文在 event.data.message.content（user/message 才是 event.data.content）。
function assistantTexts(events) {
  const out = [];
  for (const ev of events || []) {
    if (!ev || typeof ev.type !== 'string') continue;
    if (!ev.type.toLowerCase().includes('assistant')) continue;
    const msg = ev.data && ev.data.message;
    if (!msg) continue;
    const text = textFromContent(msg.content);
    if (text) out.push(text);
  }
  return out;
}

function assertOrdered(assert, text, tokens, label) {
  let pos = -1;
  for (const tok of tokens) {
    const idx = text.indexOf(tok, pos + 1);
    assert.ok(idx > pos, `${label}: 期望按规划顺序出现 ${tok}（实际正文片段：${JSON.stringify(text.slice(0, 600))}）`);
    pos = idx;
  }
}

function serviceOf(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '真实宿主应提供 ctx.reflect.get');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `已安装 Profile 应暴露真实服务 ${SERVICE}（插件未加载或未注册服务）`);
  assert.equal(typeof service.planTasks, 'function', `${SERVICE}.planTasks 应为函数`);
  assert.equal(typeof service.createChainExecutor, 'function', `${SERVICE}.createChainExecutor 应为函数`);
  return service;
}

function promptSectionText(ctx, assert) {
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '宿主应提供 systemPrompt.assemble');
  return ctx.systemPrompt.assemble({}).then((assembled) => {
    const sections = (assembled && assembled.sections) || [];
    const mine = sections.filter((s) => s && typeof s.name === 'string' && s.name.startsWith(PREFIX));
    assert.ok(mine.length >= 1, `提示中应存在唯一前缀 ${PREFIX} 的 section，实际：${sections.map((s) => s.name).join(',')}`);
    assert.ok(
      mine.every((s) => s.name.startsWith(`${PREFIX}.`)),
      `插件 section 名应带 ${PREFIX}. 前缀`,
    );
    return assembled;
  });
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof entryId, 'string');
  const service = serviceOf(ctx, assert);

  // 1) ReAct 式规划：请求命中 grna 任务时，依赖闭包按拓扑顺序产出。
  const plan = service.planTasks('please do grna design', TABLE);
  assert.deepEqual(plan.tasks, ['t1', 't2', 't3'], '规划应包含被选任务及其传递依赖，且依赖先行');
  assert.ok(Array.isArray(plan.thoughts) && plan.thoughts.length > 0, '规划应产出 ReAct 思维链记录');
  assert.equal(typeof plan.action, 'string');
  assert.ok(plan.action.length > 0, '规划应在候选动作集中选定一个动作');

  // 输入变化对应规划输出变化（独立任务、不同依赖闭包）。
  const planAll = service.planTasks('run off-target prediction', TABLE);
  assert.deepEqual(planAll.tasks, ['t1', 't2', 't3', 't4']);
  const planOne = service.planTasks('cas selection', TABLE);
  assert.deepEqual(planOne.tasks, ['t1']);

  // 2) 反例：空请求、未知任务、依赖倒序、重复任务、缺状态机都必须被拒绝。
  assert.throws(() => service.planTasks('   ', TABLE), /non-empty string|request/i, '空请求应被拒绝');

  const planBadOrder = { tasks: ['t2', 't1'], thoughts: [], action: 'plan' };
  assert.throws(
    () => service.createChainExecutor(TABLE, planBadOrder, MACHINES),
    /before its dependency|depend|order/i,
    '依赖倒序的计划应被拒绝',
  );
  assert.throws(
    () => service.createChainExecutor(TABLE, { tasks: ['t1', 'zzz'], thoughts: [], action: 'plan' }, MACHINES),
    /unknown task/i,
    '未知任务应被拒绝',
  );
  assert.throws(
    () => service.createChainExecutor(TABLE, { tasks: ['t1', 't1'], thoughts: [], action: 'plan' }, MACHINES),
    /duplicate/i,
    '重复任务应被拒绝',
  );
  assert.throws(
    () => service.createChainExecutor(TABLE, { tasks: ['t1', 't2'], thoughts: [], action: 'plan' }, { t1: MACHINES.t1 }),
    /missing or empty state machine/i,
    '缺失状态机应被拒绝',
  );

  // 3) 状态机链执行：按规划顺序跨任务推进，记录每步状态变量与输入。
  const ex = service.createChainExecutor(TABLE, plan, MACHINES);
  assert.deepEqual(ex.frozenTasks, ['t1', 't2', 't3'], '执行开始时应冻结规划任务集合');
  assert.deepEqual(ex.current(), { task: 't1', state: 't1_select_cas' });

  const walked = [];
  let guard = 0;
  while (!ex.done && guard < 20) {
    const cur = ex.current();
    walked.push(`${cur.task}:${cur.state}`);
    const out = ex.step(`in-${walked.length}`);
    assert.equal(out.state, cur.state, '每步输出应带回该步状态变量');
    guard += 1;
  }
  assert.deepEqual(
    walked,
    ['t1:t1_select_cas', 't1:t1_confirm_cas', 't2:t2_delivery', 't3:t3_grna', 't3:t3_rank'],
    '链应按规划顺序逐状态推进',
  );
  assert.equal(ex.done, true, '全部状态推进后执行应结束');
  assert.equal(ex.history.length, 5, '每一步都应进入执行历史');
  assert.equal(ex.history[0].state, 't1_select_cas');
  assert.equal(ex.history[2].task, 't2', '历史应记录跨任务推进');
  assert.throws(() => ex.step('late'), /finished|already/i, '结束后不得继续推进');

  // 4) 执行开始后禁止增删任务，且冻结集合不变。
  const exFrozen = service.createChainExecutor(TABLE, plan, MACHINES);
  assert.throws(() => exFrozen.addTask(), /cannot add tasks|add/i);
  assert.throws(() => exFrozen.removeTask(), /cannot remove tasks|remove/i);
  assert.deepEqual(exFrozen.frozenTasks, ['t1', 't2', 't3'], '拒绝增删后任务集合必须保持不变');
  assert.deepEqual(exFrozen.current(), { task: 't1', state: 't1_select_cas' });

  // 5) 条件转移：转移函数依据输入选择不同状态。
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
  const branchPlan = service.planTasks('branch probe', branchTable);
  const exAlt = service.createChainExecutor(branchTable, branchPlan, branchMachines);
  exAlt.step('alt_path');
  assert.deepEqual(exAlt.current(), { task: 'c1', state: 'branch_alt' }, '条件转移应按输入进入备选分支');
  const exDefault = service.createChainExecutor(branchTable, branchPlan, branchMachines);
  exDefault.step('normal_path');
  assert.deepEqual(exDefault.current(), { task: 'c1', state: 'branch_default' }, '条件转移另一输入应进入默认分支');

  // 6) 失败中止：状态机报错后执行标记失败，后续推进被拒绝。
  const failTable = [{ id: 'f1', description: 'failure probe', dependsOn: [] }];
  const failMachines = {
    f1: { states: [{ name: 'f1_gate_check', next: () => '__fail__' }] },
  };
  const failPlan = service.planTasks('failure probe', failTable);
  const exFail = service.createChainExecutor(failTable, failPlan, failMachines);
  exFail.step('proceed');
  assert.ok(exFail.failed, '失败状态应记录为 failed');
  assert.throws(() => exFail.step('again'), /fail/i, '失败后不得继续推进');

  // 7) prompt section 已注册且带唯一前缀。
  const assembled = await promptSectionText(ctx, assert);
  const mine = assembled.sections.filter((s) => typeof s.name === 'string' && s.name.startsWith(PREFIX));
  for (const s of mine) {
    assert.equal(typeof s.text, 'string');
    assert.ok(s.text.length > 0, 'prompt section 应包含当前规划/执行状态说明');
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof entryId, 'string');
  const service = serviceOf(ctx, assert);

  // 预热：尚未规划时，真实模型请求中的机制状态基线。
  const warm = await runTask({
    prompt: 'Warm up the orchestrator.',
    responses: ['ready.'],
    after: () => {
      const again = ctx.reflect.get(SERVICE);
      assert.equal(again, service, '预热阶段应能再次读取同一真实服务');
    },
  });
  assert.ok(Array.isArray(warm.requests) && warm.requests.length >= 1, '真实回合应返回模型请求');
  const baseText = requestText(warm.requests[0]);
  assert.ok(!baseText.includes('t1_select_cas'), '未规划时不应出现执行器的当前状态');

  // 阶段 1：真实服务完成规划+建链后，真实 Agent 回合的模型可见上下文应包含
  // 依赖有序任务链与执行器当前状态（机制状态驱动上下文，而非静态提示）。
  const plan = service.planTasks('please do grna design', TABLE);
  assert.deepEqual(plan.tasks, ['t1', 't2', 't3']);
  let ex = null;
  let phase1Text = '';
  await runTask({
    prompt: 'Execute the planned experiment task chain.',
    responses: ['计划链已接收。'],
    before: (agent) => {
      assert.ok(agent && typeof agent.send === 'function', 'before 应收到真实原生 Agent 句柄');
      ex = service.createChainExecutor(TABLE, plan, MACHINES);
      assert.deepEqual(ex.current(), { task: 't1', state: 't1_select_cas' });
    },
    after: (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '阶段 1 应产生模型请求');
      phase1Text = requestText(requests[0]);
      assertOrdered(assert, phase1Text, ['t1', 't2', 't3'], '阶段 1');
      assert.ok(
        phase1Text.includes('t1_select_cas'),
        `阶段 1: 模型可见上下文应包含真实执行器当前状态（实际：${JSON.stringify(phase1Text.slice(0, 600))}）`,
      );
      assert.notEqual(phase1Text, baseText, '规划后模型上下文应随机制状态变化，而非固定文案');
      const texts = assistantTexts(events);
      assert.ok(texts.some((t) => t.includes('计划链已接收。')), '真实助手回合应落盘并返回声明响应');
    },
  });
  assert.ok(ex && !ex.done, '阶段 1 后执行器应停在首个状态');

  // 阶段 2：推进真实状态机后，同一 Profile 的新回合应展示推进后的状态变量。
  await runTask({
    prompt: 'Continue the planned experiment task chain.',
    responses: ['已推进到下一状态。'],
    before: () => {
      const out = ex.step('confirmed by user');
      assert.equal(out.state, 't1_select_cas', '推进应记录上一步状态变量');
    },
    after: (agent, { requests }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '阶段 2 应产生模型请求');
      const text = requestText(requests[0]);
      assert.deepEqual(ex.current(), { task: 't1', state: 't1_confirm_cas' }, '真实服务状态应已推进');
      assert.equal(ex.history.length, 1, '推进后执行历史应包含该步');
      assert.ok(
        text.includes('t1_confirm_cas'),
        `阶段 2: 模型可见上下文应反映推进后的当前状态（实际：${JSON.stringify(text.slice(0, 600))}）`,
      );
      assert.notEqual(text, phase1Text, '状态推进应改变模型可见上下文');
    },
  });

  // 阶段 3：失败中止后，模型可见状态应包含失败所在状态变量，且不得表现为可继续。
  const failTable = [{ id: 'f1', description: 'failure probe', dependsOn: [] }];
  const failPlan = service.planTasks('failure probe', failTable);
  let exFail = null;
  await runTask({
    prompt: 'Proceed with the gated protocol.',
    responses: ['已收到中止信号。'],
    before: () => {
      exFail = service.createChainExecutor(failTable, failPlan, {
        f1: { states: [{ name: 'f1_gate_check', next: () => '__fail__' }] },
      });
      exFail.step('proceed');
      assert.ok(exFail.failed, '失败状态应被记录');
      assert.throws(() => exFail.step('again'), /fail/i, '失败中止后不得继续推进');
    },
    after: (agent, { requests }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '阶段 3 应产生模型请求');
      const text = requestText(requests[0]);
      assert.ok(
        text.includes('f1_gate_check'),
        `阶段 3: 中止状态应向模型可见（实际：${JSON.stringify(text.slice(0, 600))}）`,
      );
      assert.ok(exFail.failed, '回合结束后真实服务仍应保持失败状态');
      assert.ok(!text.includes('t1_confirm_cas'), '新规划/中止后不得继续展示上一链的当前状态');
    },
  });
}