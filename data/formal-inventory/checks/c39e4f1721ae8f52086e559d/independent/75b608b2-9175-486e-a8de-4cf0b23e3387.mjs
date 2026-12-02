// LOCKED: false
// 独立验收检查（HealthFlow 式受治理经验记忆 / contextMemory）。
// 由验收审阅者独立编写：不导入生成插件的 tests.mjs，不复制其断言，不构造假 ctx，
// 不发起外部模型调用。所有结论均来自真实宿主：真实 cordis reflect 服务、真实
// systemPrompt 组装、真实 Agent 回合（runTask）产生的模型请求正文。
//
// 证据基准：论文机制（Eq.1 类型化准入 / Eq.2 加权重排与冲突集 / Eq.3 按结果类别
// 限定写回 / Eq.4 生命周期治理 + 预算 K、Ktype）+ 能力描述 + DSH 宿主契约
// （ctx.provide 服务、systemPrompt.section/context、真实回合请求）。

const TAG = `chk${Math.random().toString(36).slice(2, 10)}`;

const SERVICE_NAME = 'healthflowGovernedMemory';
const SECTION_NAME = 'healthflow-governed-memory';
const CONTEXT_NAME = 'healthflow-governed-memory-context';
const MEMORY_TYPES = ['safeguard', 'workflow', 'dataset_anchor', 'code_snippet'];

const EPS = 1e-9;

function near(assert, actual, expected, message) {
  assert.equal(typeof actual, 'number', `${message}（分数必须是数值）`);
  assert.ok(
    Math.abs(actual - expected) <= EPS,
    `${message}（期望 ${expected}，实际 ${actual}）`,
  );
}

// 构造记忆：routingCategory 默认按 id 派生，避免测试记忆意外落入同一冲突集。
function memory(over) {
  const id = over.id;
  return {
    id,
    type: over.type,
    routingCategory: over.routingCategory === undefined ? `route-${id}` : over.routingCategory,
    scope: over.scope === undefined ? 'task' : over.scope,
    taskFamily: over.taskFamily,
    datasetSignature: over.datasetSignature,
    schemaTags: over.schemaTags,
    riskTags: over.riskTags,
    operationTags: over.operationTags,
    confidence: over.confidence === undefined ? 0.5 : over.confidence,
    outcome: over.outcome,
    content: over.content === undefined ? '' : over.content,
    retired: over.retired === true,
  };
}

function sorted(list) {
  return list.slice().sort();
}

function countByType(items) {
  const counts = {};
  for (const item of items) counts[item.type] = (counts[item.type] || 0) + 1;
  return counts;
}

// 真实服务获取：只按源码声明的服务名读取，不枚举 reflect.store（其键为 Symbol）。
function serviceOf(ctx, assert, role) {
  assert.equal(role, 'contextMemory', 'Entry 角色必须是 contextMemory 才能按上下文记忆机制验收');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service && typeof service === 'object',
    `Entry 必须通过 ctx.provide('${SERVICE_NAME}') 提供真实服务，而不是只注册 prompt 片段`,
  );
  for (const method of ['setContext', 'addMemories', 'retrieve', 'writeback', 'lifecycle', 'snapshot', 'summary']) {
    assert.equal(
      typeof service[method],
      'function',
      `${SERVICE_NAME}.${method} 必须是可调用的真实服务方法`,
    );
  }
  return service;
}

async function assembleChecked(ctx, assert) {
  const assembled = await ctx.systemPrompt.assemble({});
  const section = assembled.sections.find((s) => s.name === SECTION_NAME);
  const contextSection = assembled.contexts.find((c) => c.name === CONTEXT_NAME);
  assert.ok(section && typeof section.text === 'string', `真实组装结果必须包含名为 ${SECTION_NAME} 的 prompt 片段`);
  assert.ok(
    contextSection && typeof contextSection.text === 'string',
    `真实组装结果必须包含名为 ${CONTEXT_NAME} 的上下文片段`,
  );
  return { assembled, sectionText: section.text, contextText: contextSection.text };
}

// ---------------------------------------------------------------------------
// 运行时检查：机制语义（准入/评分/冲突集/预算/注入/写回/生命周期）在真实宿主上成立
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert, { role }) {
  const service = serviceOf(ctx, assert, role);

  // 0) 挂载契约：服务与 prompt 片段必须同时真实存在，且片段名带唯一前缀（不污染其他 Entry）。
  const initial = await assembleChecked(ctx, assert);
  assert.ok(SECTION_NAME.startsWith('healthflow-'), 'prompt 片段名必须带独有前缀以区分同宿主其他插件');
  assert.ok(initial.assembled.sections.filter((s) => s.name === SECTION_NAME).length === 1, 'prompt 片段在组装结果中只能出现一次');

  // 1) Eq.1 类型化准入：四类记忆各有独立准入条件，正反例同时成立。
  const G = `${TAG}-gate`;
  service.setContext({
    taskFamily: `tf${G}`,
    datasetSignature: `ds${G}`,
    schemaTags: [`patient_id-${G}`],
    riskTags: [`risk-${G}`],
    operationTags: [`op-${G}`],
  });
  service.addMemories([
    memory({ id: `${G}-s-ok`, type: 'safeguard', riskTags: [`risk-${G}`] }),
    memory({ id: `${G}-s-no`, type: 'safeguard', riskTags: [`risk-${G}-other`] }),
    memory({ id: `${G}-d-ok`, type: 'dataset_anchor', datasetSignature: `ds${G}` }),
    memory({ id: `${G}-d-no`, type: 'dataset_anchor', datasetSignature: `ds${G}-other` }),
    memory({ id: `${G}-w-ok`, type: 'workflow', taskFamily: `tf${G}` }),
    memory({ id: `${G}-w-no`, type: 'workflow', taskFamily: `tf${G}-other` }),
    memory({ id: `${G}-c-schema`, type: 'code_snippet', schemaTags: [`patient_id-${G}`] }),
    memory({ id: `${G}-c-op`, type: 'code_snippet', operationTags: [`op-${G}`] }),
    memory({ id: `${G}-c-no`, type: 'code_snippet', schemaTags: [`lab_time-${G}`], operationTags: [`agg-${G}`] }),
  ]);
  const gateIds = sorted(service.retrieve({ budget: { K: 50, Ktype: 50 } }).map((m) => m.id));
  assert.deepEqual(
    gateIds,
    sorted([`${G}-s-ok`, `${G}-d-ok`, `${G}-w-ok`, `${G}-c-schema`, `${G}-c-op`]),
    '四类记忆必须只在各自结构条件满足时准入：safeguard=风险标签重叠、dataset_anchor=数据集签名全等、workflow=任务族全等、code_snippet=模式标签或操作标签重叠',
  );

  // 2) Eq.2 评分公式：Score = Σwu·su，su∈[0,1]，Σwu=1；重叠度按较大集合归一。
  const S = `${TAG}-score`;
  service.setContext({ riskTags: [`risk-${S}`] });
  service.addMemories([
    memory({ id: `${S}-partial`, type: 'safeguard', riskTags: [`risk-${S}`, `risk-${S}-extra`], confidence: 0.95 }),
    memory({ id: `${S}-exact`, type: 'safeguard', riskTags: [`risk-${S}`], confidence: 0.1 }),
  ]);
  const uniform = service.retrieve();
  const partial = uniform.find((m) => m.id === `${S}-partial`);
  const exact = uniform.find((m) => m.id === `${S}-exact`);
  assert.ok(partial && exact, '两种候选记忆都必须出现在检索结果中（routingCategory 不同即不同冲突集）');
  near(assert, exact.score, 0.2 * 1 + 0.2 * 0.1, '均匀权重下精确风险重叠加低置信度的分数必须按 Σwu·su 计算');
  near(assert, partial.score, 0.2 * 0.5 + 0.2 * 0.95, '部分重叠的相似度必须按较大集合归一');
  assert.ok(exact.score < partial.score, '默认权重下置信度必须参与排序，低置信精确项不能凭结构重叠压过高分项');

  const riskOnly = service.retrieve({ weights: { task: 0, dataset: 0, schema: 0, risk: 1, conf: 0 } });
  near(assert, riskOnly.find((m) => m.id === `${S}-exact`).score, 1, '仅风险权重下精确重叠的相似度必须为 1');
  near(assert, riskOnly.find((m) => m.id === `${S}-partial`).score, 0.5, '仅风险权重下部分重叠的相似度必须为 0.5');
  assert.ok(
    riskOnly.findIndex((m) => m.id === `${S}-exact`) < riskOnly.findIndex((m) => m.id === `${S}-partial`),
    '权重变化必须真实改变排序，说明权重不是被忽略的参数',
  );

  const weighted = service.retrieve({ weights: { task: 0, dataset: 0, schema: 0, risk: 3, conf: 1 } });
  near(assert, weighted.find((m) => m.id === `${S}-exact`).score, 0.75 * 1 + 0.25 * 0.1, '自定义权重必须先归一化到 Σwu=1 再加权求和');
  near(assert, weighted.find((m) => m.id === `${S}-partial`).score, 0.75 * 0.5 + 0.25 * 0.95, '归一化权重下的部分重叠分数必须可独立复算');

  // 3) Eq.2 冲突集：键为 type+routingCategory+scope，只保留最高分；键不同则共存。
  const C = `${TAG}-conflict`;
  service.setContext({ riskTags: [`risk-${C}`] });
  service.addMemories([
    memory({ id: `${C}-win`, type: 'safeguard', riskTags: [`risk-${C}`], routingCategory: 'split', scope: 'task', confidence: 0.9 }),
    memory({ id: `${C}-lose`, type: 'safeguard', riskTags: [`risk-${C}`], routingCategory: 'split', scope: 'task', confidence: 0.2 }),
    memory({ id: `${C}-scope`, type: 'safeguard', riskTags: [`risk-${C}`], routingCategory: 'split', scope: 'dataset', confidence: 0.5 }),
    memory({ id: `${C}-route`, type: 'safeguard', riskTags: [`risk-${C}`], routingCategory: 'impute', scope: 'task', confidence: 0.4 }),
  ]);
  const conflictIds = sorted(service.retrieve({ budget: { K: 50, Ktype: 50 } }).map((m) => m.id));
  assert.deepEqual(
    conflictIds,
    sorted([`${C}-win`, `${C}-scope`, `${C}-route`]),
    '同 type+routingCategory+scope 的冲突集只能保留最高分项，scope 或 routingCategory 不同则必须共存',
  );

  // 4) 预算：全局 K 与每类 Ktype 双重上界，含 0 边界。
  const B = `${TAG}-budget`;
  service.setContext({ taskFamily: `tf${B}`, riskTags: [`risk-${B}`] });
  const budgetMemories = [];
  for (let i = 0; i < 4; i += 1) {
    budgetMemories.push(memory({ id: `${B}-w${i}`, type: 'workflow', taskFamily: `tf${B}`, confidence: 0.5 }));
    budgetMemories.push(memory({ id: `${B}-s${i}`, type: 'safeguard', riskTags: [`risk-${B}`], confidence: 0.5 }));
  }
  service.addMemories(budgetMemories);
  const typeCapped = service.retrieve({ budget: { K: 6, Ktype: 2 } });
  assert.equal(typeCapped.length, 4, 'Ktype=2 时两类共 4 项入选，未触及全局预算');
  assert.equal(countByType(typeCapped).workflow, 2, '每类预算必须限制 workflow 条数为 2');
  assert.equal(countByType(typeCapped).safeguard, 2, '每类预算必须限制 safeguard 条数为 2');
  const globalCapped = service.retrieve({ budget: { K: 3, Ktype: 10 } });
  assert.equal(globalCapped.length, 3, '全局预算 K=3 必须限制返回总数');
  const zeroBudget = service.retrieve({ budget: { K: 0, Ktype: 2 } });
  assert.equal(zeroBudget.length, 0, 'K=0 边界必须返回空检索结果而不是忽略预算');
  const defaultBudget = service.retrieve();
  assert.ok(defaultBudget.length > 0, '默认预算下必须返回命中记忆');
  assert.ok(defaultBudget.length <= 6, '默认全局预算不得超过声明的 K=6');
  assert.ok((countByType(defaultBudget).workflow || 0) <= 2, '默认每类预算不得超过声明的 Ktype=2（workflow）');
  assert.ok((countByType(defaultBudget).safeguard || 0) <= 2, '默认每类预算不得超过声明的 Ktype=2（safeguard）');

  // 5) prompt 注入：命中项进入片段正文，未命中/退休项不得进入；上下文变化必须反映到组装结果。
  const P = `${TAG}-prompt`;
  service.setContext({ taskFamily: `tf${P}`, datasetSignature: `ds${P}`, riskTags: [`risk-${P}`] });
  service.addMemories([
    memory({ id: `${P}-live`, type: 'safeguard', riskTags: [`risk-${P}`], confidence: 0.9, content: `${P}-LIVE-CONTENT` }),
    memory({ id: `${P}-retired`, type: 'safeguard', riskTags: [`risk-${P}`], retired: true, content: `${P}-RETIRED-CONTENT` }),
    memory({ id: `${P}-off`, type: 'safeguard', riskTags: [`risk-${P}-else`], content: `${P}-INELIGIBLE-CONTENT` }),
  ]);
  const first = await assembleChecked(ctx, assert);
  assert.ok(first.sectionText.includes(`${P}-LIVE-CONTENT`), '命中记忆的正文必须注入 prompt 片段');
  assert.equal(
    first.sectionText.split(`${P}-LIVE-CONTENT`).length - 1,
    1,
    '单次组装正文里同一条记忆只能出现一次',
  );
  assert.ok(!first.sectionText.includes(`${P}-RETIRED-CONTENT`), '已退休记忆不得注入 prompt');
  assert.ok(!first.sectionText.includes(`${P}-INELIGIBLE-CONTENT`), '准入失败的记忆不得注入 prompt');
  assert.ok(first.contextText.includes(`datasetSignature=ds${P}`), '上下文片段必须反映当前数据集签名');
  assert.ok(first.contextText.includes(`riskTags=risk-${P}`), '上下文片段必须反映当前风险标签');
  const snapshot = service.snapshot();
  const summary = service.summary();
  assert.equal(summary.total, snapshot.memories.length, '治理摘要的总条数必须与真实记忆库一致');
  assert.equal(
    summary.active,
    snapshot.memories.filter((m) => !m.retired).length,
    '治理摘要的有效条数必须等于未退休记忆数',
  );
  assert.ok(
    first.sectionText.includes(`active memories: ${summary.active} / ${summary.total}`),
    'prompt 片段必须披露与真实库一致的治理计数',
  );

  service.setContext({ taskFamily: `tf${P}`, datasetSignature: `ds${P}`, riskTags: [`risk-${P}-next`] });
  const second = await assembleChecked(ctx, assert);
  assert.ok(!second.sectionText.includes(`${P}-LIVE-CONTENT`), '上下文变化后先前命中的记忆必须退出 prompt');
  assert.ok(second.contextText.includes(`riskTags=risk-${P}-next`), '上下文片段必须跟随 setContext 变化');

  service.addMemories([memory({ id: `${P}-late`, type: 'safeguard', riskTags: [`risk-${P}-next`], content: `${P}-LATE-CONTENT` })]);
  const third = await assembleChecked(ctx, assert);
  assert.ok(third.sectionText.includes(`${P}-LATE-CONTENT`), '重新组装必须反映最新加入的记忆');

  service.setContext({});
  const empty = await assembleChecked(ctx, assert);
  assert.ok(!empty.sectionText.includes(`${P}-LATE-CONTENT`), '无上下文命中时不得残留旧记忆');
  assert.ok(empty.sectionText.length > 0, '无命中时片段仍须给出明确说明而不是空串');

  // 6) Eq.3 按结果类别限定写回类型；未知结果类别必须拒绝。
  const W = `${TAG}-writeback`;
  const candidates = (key) => [
    memory({ id: `${W}-${key}-w`, type: 'workflow', taskFamily: `tf${W}` }),
    memory({ id: `${W}-${key}-d`, type: 'dataset_anchor', datasetSignature: `ds${W}` }),
    memory({ id: `${W}-${key}-c`, type: 'code_snippet', schemaTags: [`patient_id-${W}`] }),
    memory({ id: `${W}-${key}-s`, type: 'safeguard', riskTags: [`risk-${W}`] }),
  ];
  const successWriteback = service.writeback(candidates('success'), 'success');
  assert.deepEqual(
    sorted(successWriteback.added),
    sorted([`${W}-success-w`, `${W}-success-d`, `${W}-success-c`]),
    'success 只能写回 workflow/dataset_anchor/code_snippet',
  );
  assert.equal(successWriteback.rejected.length, 1, 'success 必须拒绝 safeguard（风险记忆不因成功回写）');
  assert.equal(successWriteback.rejected[0].memory.type, 'safeguard', 'success 拒绝的必须是 safeguard 候选');

  const failedWriteback = service.writeback(candidates('failed'), 'failed');
  assert.deepEqual(failedWriteback.added, [`${W}-failed-s`], 'failed 只能写回 safeguard');
  assert.equal(failedWriteback.rejected.length, 3, 'failed 必须拒绝程序性记忆与数据集锚点');

  const recoveredWriteback = service.writeback(candidates('recovered'), 'recovered');
  assert.deepEqual(
    sorted(recoveredWriteback.added),
    sorted([`${W}-recovered-s`, `${W}-recovered-w`, `${W}-recovered-c`]),
    'recovered 允许 safeguard 与受支持的程序性记忆，但不得写回 dataset_anchor',
  );
  assert.equal(recoveredWriteback.rejected.length, 1, 'recovered 必须且只能拒绝 dataset_anchor');
  assert.equal(recoveredWriteback.rejected[0].memory.type, 'dataset_anchor', 'recovered 拒绝的必须是 dataset_anchor 候选');

  const invalidWriteback = service.writeback([{ id: `${W}-bad`, type: 'not-a-memory-type', routingCategory: 'r', scope: 's' }], 'success');
  assert.equal(invalidWriteback.added.length, 0, '四类之外的类型不得写回');
  assert.equal(invalidWriteback.rejected.length, 1, '非法类型必须计入拒绝原因');
  assert.throws(() => service.writeback([], 'not-an-outcome'), /outcome/i, '未知结果类别必须显式报错');

  service.setContext({ taskFamily: `tf${W}`, datasetSignature: `ds${W}`, schemaTags: [`patient_id-${W}`], riskTags: [`risk-${W}`] });
  const afterWriteback = service.retrieve({ budget: { K: 50, Ktype: 50 } }).map((m) => m.id);
  for (const id of [`${W}-success-w`, `${W}-success-d`, `${W}-success-c`, `${W}-failed-s`, `${W}-recovered-w`, `${W}-recovered-c`]) {
    assert.ok(afterWriteback.includes(id), `写回成功的记忆必须能被后续检索命中：${id}`);
  }
  assert.ok(!afterWriteback.includes(`${W}-failed-w`), 'failed 结果被拒绝的 workflow 不得入库');
  assert.ok(!afterWriteback.includes(`${W}-recovered-d`), 'recovered 结果被拒绝的 dataset_anchor 不得入库');

  // 7) Eq.4 生命周期：先退休、再更新存活项置信度（夹到 [0,1]）、最后追加；不得因未被选中而删除。
  const L = `${TAG}-life`;
  service.setContext({ riskTags: [`risk-${L}`] });
  service.addMemories([
    memory({ id: `${L}-keep`, type: 'safeguard', riskTags: [`risk-${L}`], confidence: 0.5, content: `${L}-KEEP-CONTENT` }),
    memory({ id: `${L}-high`, type: 'safeguard', riskTags: [`risk-${L}`], confidence: 0.5, content: `${L}-HIGH-CONTENT` }),
    memory({ id: `${L}-drop`, type: 'safeguard', riskTags: [`risk-${L}`], confidence: 0.5, content: `${L}-DROP-CONTENT` }),
  ]);
  const lifecycleResult = service.lifecycle({
    retire: [`${L}-drop`],
    confidence: { [`${L}-keep`]: 0.3, [`${L}-high`]: 0.9 },
    add: [
      memory({ id: `${L}-new`, type: 'workflow', taskFamily: `tf${L}`, confidence: 0.7, content: `${L}-NEW-CONTENT` }),
      memory({ id: `${L}-keep`, type: 'safeguard', riskTags: [`risk-${L}`], confidence: 0.1, content: `${L}-CLOBBER-CONTENT` }),
    ],
  });
  assert.deepEqual(lifecycleResult.retired, [`${L}-drop`], '生命周期必须按 id 退休指定记忆');
  assert.deepEqual(lifecycleResult.appended, [`${L}-new`], '只有真正新增的 id 才计入追加，已更新的存活项不得被再次追加');

  const byId = (id) => service.snapshot().memories.find((m) => m.id === id);
  assert.equal(byId(`${L}-drop`), undefined, '退休记忆必须从库中移除');
  near(assert, byId(`${L}-keep`).confidence, 0.8, '存活项必须应用置信度更新（0.5+0.3）');
  assert.equal(byId(`${L}-keep`).content, `${L}-KEEP-CONTENT`, '追加阶段不得用同 id 新内容覆盖已更新的存活项');
  near(assert, byId(`${L}-high`).confidence, 1, '置信度必须夹到上界 1');
  assert.ok(byId(`${L}-new`), '新记忆必须追加进库');
  service.lifecycle({ confidence: { [`${L}-keep`]: -0.95 } });
  near(assert, byId(`${L}-keep`).confidence, 0, '置信度必须夹到下界 0');

  const lifeIds = service.retrieve({ budget: { K: 50, Ktype: 50 } }).map((m) => m.id);
  assert.ok(!lifeIds.includes(`${L}-drop`), '退休记忆不得再被检索');
  assert.ok(lifeIds.includes(`${L}-keep`) && lifeIds.includes(`${L}-high`), '存活项必须继续可检索，未入选不等于删除');
  const lifeAssembled = await assembleChecked(ctx, assert);
  assert.ok(!lifeAssembled.sectionText.includes(`${L}-DROP-CONTENT`), '退休记忆不得残留在 prompt 片段中');
  assert.ok(lifeAssembled.sectionText.includes(`${L}-KEEP-CONTENT`), '存活的更新项必须留在 prompt 片段中');
}

// ---------------------------------------------------------------------------
// 集成检查：机制产物必须真实进入模型请求正文（真实 Agent 回合，真实 system prompt）
// ---------------------------------------------------------------------------
function requestText(request) {
  const parts = [];
  for (const message of (request && request.messages) || []) {
    const content = message && message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

// 只取系统角色消息的文本：注入次数必须按"一次系统提示"统计，跨消息重复的对话历史不算重复注入。
function systemText(request) {
  const parts = [];
  for (const message of (request && request.messages) || []) {
    if (!message || (message.role !== 'system' && message.role !== 'developer')) continue;
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  const service = serviceOf(ctx, assert, role);
  assert.equal(typeof runTask, 'function', '集成检查必须由真实宿主提供 runTask');
  const T = `${TAG}-task`;

  // 回合 1：受治理记忆必须进入真实请求；准入失败与退休记忆不得进入。
  const first = await runTask({
    prompt: `为 MIMIC-IV demo 的预测建模任务制定分析计划。${T}`,
    responses: [
      '计划：先加载队列，再按患者级切分训练集与测试集。',
      '（无更多内容）',
    ],
    before: async () => {
      service.setContext({
        taskFamily: 'predictive_modeling',
        datasetSignature: 'mimic-iv-demo',
        schemaTags: ['patient_id'],
        riskTags: ['target_leakage'],
        operationTags: ['cohort_filter'],
      });
      service.addMemories([
        memory({ id: `${T}-guard`, type: 'safeguard', riskTags: ['target_leakage'], confidence: 0.9, content: `${T}-GUARD-HIT` }),
        memory({ id: `${T}-anchor`, type: 'dataset_anchor', datasetSignature: 'mimic-iv-demo', confidence: 0.8, content: `${T}-ANCHOR-HIT` }),
        memory({ id: `${T}-flow`, type: 'workflow', taskFamily: 'predictive_modeling', confidence: 0.8, content: `${T}-FLOW-HIT` }),
        memory({ id: `${T}-snippet`, type: 'code_snippet', operationTags: ['cohort_filter'], confidence: 0.7, content: `${T}-SNIPPET-HIT` }),
        memory({ id: `${T}-off`, type: 'safeguard', riskTags: ['cohort_definition'], confidence: 0.95, content: `${T}-OFF-MISS` }),
        memory({ id: `${T}-gone`, type: 'safeguard', riskTags: ['target_leakage'], retired: true, content: `${T}-RETIRED-MISS` }),
      ]);
      const before = await assembleChecked(ctx, assert);
      assert.ok(before.sectionText.includes(`${T}-GUARD-HIT`), '回合开始前真实组装结果必须已包含命中记忆');
      assert.ok(!before.sectionText.includes(`${T}-OFF-MISS`), '回合开始前组装结果不得包含准入失败记忆');
      assert.ok(!before.sectionText.includes(`${T}-RETIRED-MISS`), '回合开始前组装结果不得包含退休记忆');
    },
  });

  assert.ok(first.requests.length >= 1, '真实回合必须向模型发出至少一次请求');
  const firstText = requestText(first.requests[0]);
  const firstSystemText = systemText(first.requests[0]);
  assert.ok(firstSystemText.length > 0, '真实模型请求必须携带系统提示消息');
  assert.ok(firstText.includes(`为 MIMIC-IV demo 的预测建模任务制定分析计划。${T}`), '模型请求必须包含真实用户输入');
  for (const marker of [`${T}-GUARD-HIT`, `${T}-ANCHOR-HIT`, `${T}-FLOW-HIT`, `${T}-SNIPPET-HIT`]) {
    assert.ok(firstText.includes(marker), `真实模型请求必须携带命中的受治理记忆：${marker}`);
  }
  assert.equal(firstSystemText.split(`${T}-GUARD-HIT`).length - 1, 1, '单个模型请求的系统提示内同一条记忆只能注入一次');
  assert.ok(!firstText.includes(`${T}-OFF-MISS`), '风险标签不重叠的记忆不得进入真实模型请求');
  assert.ok(!firstText.includes(`${T}-RETIRED-MISS`), '退休记忆不得进入真实模型请求');
  assert.ok(first.events.some((e) => e.type === 'user/message'), '真实回合必须发布用户消息事件');
  assert.ok(
    first.events.some((e) => e.type === 'turn/end' && e.data && e.data.reason && e.data.reason.kind === 'completed'),
    '真实回合必须以 completed 原因结束',
  );

  // 回合 2：切换上下文后，旧记忆退出、新记忆进入，且每类预算在真实 prompt 中生效。
  const second = await runTask({
    prompt: `为 TJH 表型聚类任务制定分析计划。${T}`,
    responses: [
      '计划：先按患者聚合实验室时间序列，再做无监督聚类。',
      '（无更多内容）',
    ],
    before: async () => {
      assert.ok(
        service.snapshot().memories.some((m) => m.id === `${T}-guard`),
        '记忆库必须跨回合持久，上一回合写入的记忆仍然存在',
      );
      service.setContext({
        taskFamily: 'phenotyping',
        datasetSignature: 'tjh',
        schemaTags: ['lab_time'],
        riskTags: ['missingness'],
      });
      service.addMemories([
        memory({ id: `${T}-m-hi`, type: 'safeguard', riskTags: ['missingness'], confidence: 0.9, content: `${T}-MISS-HIGH` }),
        memory({ id: `${T}-m-mid`, type: 'safeguard', riskTags: ['missingness'], confidence: 0.8, content: `${T}-MISS-MID` }),
        memory({ id: `${T}-m-low`, type: 'safeguard', riskTags: ['missingness'], confidence: 0.2, content: `${T}-MISS-LOW` }),
        memory({ id: `${T}-m-lowest`, type: 'safeguard', riskTags: ['missingness'], confidence: 0.1, content: `${T}-MISS-LOWEST` }),
        memory({ id: `${T}-tjh`, type: 'dataset_anchor', datasetSignature: 'tjh', confidence: 0.8, content: `${T}-TJH-ANCHOR` }),
        memory({ id: `${T}-pheno`, type: 'workflow', taskFamily: 'phenotyping', confidence: 0.8, content: `${T}-PHENO-FLOW` }),
      ]);
      const before = await assembleChecked(ctx, assert);
      assert.ok(before.sectionText.includes(`${T}-MISS-HIGH`), '回合开始前组装结果必须包含最高分 safeguard');
      assert.ok(!before.sectionText.includes(`${T}-MISS-LOWEST`), '回合开始前组装结果必须截断超出每类预算的 safeguard');
      assert.ok(before.contextText.includes('riskTags=missingness'), '组装上下文必须反映切换后的风险标签');
    },
  });

  assert.ok(second.requests.length >= 1, '第二个真实回合必须发出请求');
  const secondText = requestText(second.requests[0]);
  const secondSystemText = systemText(second.requests[0]);
  assert.ok(secondText.includes(`${T}-MISS-HIGH`) && secondText.includes(`${T}-MISS-MID`), '每类预算内的两条最高分 safeguard 必须进入模型请求');
  assert.ok(!secondText.includes(`${T}-MISS-LOW`) && !secondText.includes(`${T}-MISS-LOWEST`), '超出每类预算的 safeguard 不得进入模型请求');
  assert.ok(secondText.includes(`${T}-TJH-ANCHOR`), '新数据集签名命中的锚点记忆必须进入模型请求');
  assert.ok(secondText.includes(`${T}-PHENO-FLOW`), '新任务族命中的程序性记忆必须进入模型请求');
  assert.ok(!secondText.includes(`${T}-GUARD-HIT`), '上一回合的风险标签不同，其 safeguard 不得进入本回合上下文');
  assert.equal((secondSystemText.match(/\[safeguard\]/g) || []).length, 2, '真实系统提示中 safeguard 条数必须等于每类预算上限 2');
  assert.ok(second.events.some((e) => e.type === 'user/message'), '第二个真实回合必须发布用户消息事件');

  // 回合 3：生命周期治理结果必须反映到真实模型请求。
  const third = await runTask({
    prompt: `复核经历修正后的分析计划。${T}`,
    responses: [
      '计划已按修正后的经验更新。',
      '（无更多内容）',
    ],
    before: async () => {
      service.setContext({ riskTags: ['lifecycle_check'] });
      service.addMemories([
        memory({ id: `${T}-life-keep`, type: 'safeguard', riskTags: ['lifecycle_check'], confidence: 0.5, content: `${T}-LIFE-KEEP` }),
        memory({ id: `${T}-life-weak`, type: 'safeguard', riskTags: ['lifecycle_check'], confidence: 0.6, content: `${T}-LIFE-WEAK` }),
        memory({ id: `${T}-life-retire`, type: 'safeguard', riskTags: ['lifecycle_check'], confidence: 0.8, content: `${T}-LIFE-RETIRED` }),
      ]);
      const lifecycle = service.lifecycle({
        retire: [`${T}-life-retire`],
        confidence: { [`${T}-life-keep`]: 0.4 },
      });
      assert.deepEqual(lifecycle.retired, [`${T}-life-retire`], '真实服务必须按 id 退休过期记忆');
      assert.equal(
        service.snapshot().memories.find((m) => m.id === `${T}-life-retire`),
        undefined,
        '退休记忆必须从真实记忆库中消失',
      );
      near(
        assert,
        service.snapshot().memories.find((m) => m.id === `${T}-life-keep`).confidence,
        0.9,
        '生命周期必须对存活项应用置信度更新（0.5+0.4）',
      );
      const before = await assembleChecked(ctx, assert);
      assert.ok(before.sectionText.includes(`${T}-LIFE-KEEP`), '存活记忆必须留在回合开始前的组装结果中');
      assert.ok(!before.sectionText.includes(`${T}-LIFE-RETIRED`), '退休记忆必须从回合开始前的组装结果中消失');
    },
  });

  assert.ok(third.requests.length >= 1, '第三个真实回合必须发出请求');
  const thirdText = requestText(third.requests[0]);
  assert.ok(thirdText.includes(`${T}-LIFE-KEEP`), '生命周期更新后的记忆必须进入真实模型请求');
  assert.ok(!thirdText.includes(`${T}-LIFE-RETIRED`), '被退休的记忆不得进入真实模型请求');
  assert.ok(third.events.some((e) => e.type === 'user/message'), '第三个真实回合必须发布用户消息事件');
}