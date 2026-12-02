// LOCKED: false
// 独立验收检查（repair-61）—— 由人工审阅者编写，供后续修复者复用，不随后续修复而改动。
//
// 论文依据（Methods 5.1）：Uberon 节点文本 -> 向量库语义检索；沿本体层级扩展邻居；
// OLS 类外部校验回调；歧义时保留多值；MONDO 图剪枝 + 加权邻接 + 受控 k 谱式聚类。
// 对应到本 Entry（role=contextMemory）：结构化记录库（长期记忆）+ 确定性哈希词袋检索 +
// 层级邻居扩展 + 外部校验回调 + 多值消歧 + 图剪枝/谱式聚类，并通过 systemPrompt.context
// 动态物化进真实 prompt；不含 supervisor/worker 调度，不做生物学/临床验证。
//
// 与旧冻结检查（repair-30 / e7c53b5dfa7d4fb67126044f）的差异仅限一处事实性错误：
// 旧检查在写入 SRX_REVIEW_A1 之后（第 99 行）才断言“写入前 prompt 不应出现该记录”
// （第 107 行），顺序自相矛盾，属检查自身缺陷而非插件缺陷；本文件按“先断言不存在 ->
// 再写入 -> 再断言存在”的正确顺序重写同一断言，其余实质断言全部保留并加强。

const SERVICE_NAME = 'scbasecount-memory.service';
const CONTEXT_PREFIX = 'scbasecount-memory';

const ONTOLOGY_INPUT = [
  { id: 'UBERON:0000465', label: 'anatomical entity', parents: [] },
  { id: 'UBERON:0000955', label: 'brain', parents: ['UBERON:0000465'] },
  { id: 'UBERON:0001870', label: 'cortex', parents: ['UBERON:0000955'] },
  { id: 'UBERON:0002037', label: 'cerebellum', parents: ['UBERON:0000955'] },
  { id: 'UBERON:0002107', label: 'liver', parents: [] },
];

// 注意：cortex 文本故意与 cerebellum 文本分别保持 'cortex neuron' 与 'brain nervous system'，
// 使 'brain cortex' 的余弦差值 0.0918 > ambiguityMargin(0.05)，从而“只选 cortex”可判定。
const NODE_TEXT = {
  'UBERON:0000465': 'anatomical entity',
  'UBERON:0000955': 'brain nervous system',
  'UBERON:0001870': 'cortex neuron',
  'UBERON:0002037': 'brain nervous system',
  'UBERON:0002107': 'liver hepatocyte',
};

function readService(ctx) {
  if (ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get(SERVICE_NAME, false);
  if (typeof ctx.get === 'function') return ctx.get(SERVICE_NAME);
  return undefined;
}

async function assembledMemoryText(ctx) {
  const assembly = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
  const entry = contexts.find((c) => typeof c.name === 'string' && c.name.startsWith(CONTEXT_PREFIX)) ?? null;
  return { assembly, entry, text: entry && typeof entry.text === 'string' ? entry.text : '' };
}

async function expectReject(fn, label, assertion) {
  let threw = false;
  try {
    await fn();
  } catch {
    threw = true;
  }
  assertion.ok(threw, `${label}: 必须拒绝`);
}

function requestTexts(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

function messageBodyText(data) {
  const content = data && data.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* runtimeCheck：真实宿主 ctx + 真实服务 + 真实 assemble                */
/* ------------------------------------------------------------------ */

export async function runtimeCheck(ctx, assert, options = {}) {
  const { entryId, role } = options !== null && typeof options === 'object' ? options : {};
  assert.ok(ctx, 'runtimeCheck 需要真实宿主 ctx');
  assert.equal(role, 'contextMemory', `检查必须以 contextMemory 角色驱动（实际 ${String(role)}）`);
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 必须是非空字符串');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实 ctx.systemPrompt.assemble 必需');

  const service = readService(ctx);
  assert.ok(service, `真实服务 ${SERVICE_NAME} 必须已注册（entry ${entryId}）`);

  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const tokenA = `SRX_R61_A_${tag}`;
  const tokenB = `SRX_R61_B_${tag}`;

  // ---- 1) 结构化记录库 + 动态 prompt context（正确顺序：先断言不存在，再写入，再断言存在） ----
  const baseRecords = service.recordCount();
  const before = await assembledMemoryText(ctx);
  assert.ok(before.entry, `真实 assemble 结果必须包含 ${CONTEXT_PREFIX} 动态 context`);
  assert.ok(before.text.length > 0, '动态 context 正文非空');
  assert.ok(
    before.text.includes(`Stored records: ${baseRecords};`),
    '动态 context 的记录数必须反映真实服务当前状态',
  );
  assert.ok(!before.text.includes(tokenA), '写入前真实 assemble 不得包含尚未写入的记录（证明不是静态文本）');

  const recordA = service.putRecord({ key: 'srx', value: tokenA, tissue: 'brain', tags: ['cortex', 'semantic'] });
  assert.equal(service.recordCount(), baseRecords + 1, '写入后记录数 +1');
  assert.deepEqual(recordA.tags, ['cortex', 'semantic'], '自由文本标签随记录原样保存');
  assert.equal(service.latestRecord('srx').value, tokenA, 'latestRecord 返回最新写入');

  const afterWrite = await assembledMemoryText(ctx);
  assert.ok(afterWrite.text.includes(tokenA), '写入后真实 assemble 立即反映该记录');
  assert.ok(afterWrite.text.includes(`Stored records: ${baseRecords + 1};`), '动态 context 记录数随写入更新');
  assert.ok(!afterWrite.text.includes(tokenB), '未写入的记录不得提前出现');

  // ---- 2) 本体层级 + 哈希词袋检索 + 层级扩展 ----
  assert.equal(service.setOntology(ONTOLOGY_INPUT.map((n) => ({ ...n, parents: [...n.parents] }))), 5, '本体节点数应为 5');
  const baseIndex = service.indexSize();
  for (const [id, text] of Object.entries(NODE_TEXT)) service.indexNode(id, text);
  assert.equal(service.indexSize(), baseIndex + 5, '索引节点数应增加 5');

  // 'brain cortex'：cortex 0.5 > brain/cerebellum 0.4082，差值 0.0918 > margin 0.05 => 只选 cortex。
  const q2 = await service.resolve('brain cortex');
  assert.deepEqual(q2.selected, ['UBERON:0001870'], '语义检索按余弦排序选中 cortex');
  assert.equal(q2.ambiguous, false, '差值超过 ambiguityMargin 时不算歧义');

  // 层级扩展：'cortex neuron' 只直接命中 cortex；expandDepth=1 时父节点 brain 以半分成候选。
  const q1 = await service.resolve('cortex neuron', { expandDepth: 1 });
  assert.deepEqual(q1.selected, ['UBERON:0001870'], '扩展邻居不得越过 ambiguityMargin 进入选中');
  const brainNeighbor = q1.candidates.find((c) => c.id === 'UBERON:0000955');
  assert.ok(brainNeighbor, 'expandDepth=1 必须沿父子层级扩展到 brain');
  assert.equal(brainNeighbor.source, 'neighbor', '扩展命中来源标记为 neighbor');
  assert.ok(Math.abs(brainNeighbor.score - 0.5) < 1e-9, '扩展候选得分应为直接命中得分的 0.5 倍');

  const q1Flat = await service.resolve('cortex neuron', { expandDepth: 0 });
  assert.equal(q1Flat.candidates.length, 1, 'expandDepth=0 时不得加入层级邻居');
  assert.deepEqual(q1Flat.selected, ['UBERON:0001870'], 'expandDepth=0 仍返回直接命中');

  const q4 = await service.resolve('zzzz qqqq');
  assert.deepEqual(q4.selected, [], '无共享词元的查询不得返回标签');
  assert.equal(q4.ambiguous, false, '空结果不算歧义');

  // ---- 3) 外部校验回调：真实改变候选与选中 ----
  const validatorCalls = [];
  service.setValidator(async (id, query) => {
    validatorCalls.push({ id, query });
    return id === 'UBERON:0000955';
  });
  const validated = await service.resolve('brain nervous system');
  assert.deepEqual(validated.selected, ['UBERON:0000955'], '外部校验只确认 brain 时选中集合随即改变');
  assert.equal(validated.ambiguous, false, '校验收缩为单值后不再标记歧义');
  assert.ok(validatorCalls.some((c) => c.id === 'UBERON:0002037'), '校验回调必须收到同分歧义候选 cerebellum');
  assert.equal(validatorCalls.every((c) => c.query === 'brain nervous system'), true, '校验回调收到原始查询');

  // ---- 4) 多值消歧 + 受控上限 + 外部不可用时降级 ----
  service.setValidator(null);
  const multi = await service.resolve('brain nervous system');
  assert.equal(multi.selected.length, 2, '等分候选保留两个值而非强行单选');
  assert.ok(
    multi.selected.includes('UBERON:0000955') && multi.selected.includes('UBERON:0002037'),
    '多值必须包含两个同分本体',
  );
  assert.equal(multi.ambiguous, true, 'selected.length>1 时 ambiguous=true');

  const truncated = await service.resolve('brain nervous system', { maxSelected: 1 });
  assert.equal(truncated.selected.length, 1, '受控 maxSelected 限制多值上限');
  assert.ok(multi.selected.includes(truncated.selected[0]), '截断结果必须是原多值集合的子集');

  service.setValidator(() => {
    throw new Error('OLS unavailable');
  });
  const degraded = await service.resolve('brain nervous system');
  assert.ok(degraded && Array.isArray(degraded.selected), '校验回调抛错时降级返回结构化结果，不中断运行');
  assert.equal(degraded.selected.length, 2, '外部校验不可用时回退为未校验的等分多值');
  service.setValidator(null);

  // ---- 5) 图剪枝 + 确定性受控 k 谱式聚类 ----
  const clustered = service.pruneAndCluster(
    ['n1', 'n2', 'n3'],
    [
      { from: 'n1', to: 'n2', weight: 5 },
      { from: 'n2', to: 'n3', weight: 0 },
      { from: 'n1', to: 'n3', weight: 1 },
      { from: 'n1', to: 'n9', weight: 5 },
    ],
    { minWeight: 1, k: 2, iterations: 50 },
  );
  assert.deepEqual(clustered.pruned.nodes, ['n1', 'n2', 'n3'], '剪枝保留目标节点');
  assert.equal(clustered.pruned.edges.length, 2, 'weight=0 与未知节点边被剪掉，保留 2 条');
  assert.equal(clustered.labels.length, 3, '每个保留节点都有簇标签');

  const nodes4 = ['a', 'b', 'c', 'd'];
  const edges4 = [
    { from: 'a', to: 'b', weight: 10 },
    { from: 'c', to: 'd', weight: 10 },
    { from: 'a', to: 'c', weight: 0.5 },
  ];
  const c1 = service.pruneAndCluster(nodes4, edges4, { minWeight: 2, k: 2, iterations: 50 });
  const c2 = service.pruneAndCluster(nodes4, edges4, { minWeight: 2, k: 2, iterations: 50 });
  assert.deepEqual(c1.labels, c2.labels, '谱式聚类必须确定性复现');
  assert.equal(c1.labels[0], c1.labels[1], '强连通组分 a/b 同簇');
  assert.equal(c1.labels[2], c1.labels[3], '强连通组分 c/d 同簇');
  assert.notEqual(c1.labels[0], c1.labels[2], '断开组分不同簇');
  assert.equal(new Set(c1.labels).size, 2, 'k=2 仅产生 2 个受控簇');

  // ---- 6) 记忆更新 + 最近解析状态立即反映在同一动态 text 中 ----
  service.putRecord({ key: 'srx', value: tokenB, tissue: 'cortex', tags: ['resolved'] });
  const afterSecond = await assembledMemoryText(ctx);
  assert.ok(afterSecond.text.includes(tokenA), '旧记录仍保留在长期记忆中');
  assert.ok(afterSecond.text.includes(tokenB), '新记录立即出现在真实 assemble 结果');
  assert.equal(service.latestRecord('srx').value, tokenB, '最新记录状态同步');
  assert.ok(afterSecond.text.includes(`Last label resolution for query "brain nervous system"`), '最近解析查询反映在 prompt 中');
  assert.ok(afterSecond.text.includes('ambiguous=true'), '多值歧义状态反映在 prompt 中');
  const resolutions = service.lastResolutions();
  assert.ok(Array.isArray(resolutions) && resolutions.length >= 6, '每次 resolve 都记录在内部解析历史中');
  assert.equal(resolutions[resolutions.length - 1].query, 'brain nervous system', '解析历史最后一条对应最近查询');

  // ---- 7) 非法输入被拒绝后服务仍可用 ----
  await expectReject(() => service.indexNode('UBERON:9999999', 'unknown'), '未知本体节点索引', assert);
  await expectReject(() => service.putRecord({ value: 'no-key' }), '缺少 key 的记录', assert);
  await expectReject(() => service.resolve(''), '空查询', assert);
  await expectReject(() => service.setOntology([{ id: 'orphan', parents: ['missing'] }]), '未知父节点本体', assert);
  assert.equal(service.ontologySize(), 5, '非法本体未破坏既有本体');
  assert.equal(readService(ctx), service, '服务仍可用且未被破坏');
}

/* ------------------------------------------------------------------ */
/* integrationCheck：同一真实 Profile 中两个真实 Agent 回合             */
/* ------------------------------------------------------------------ */

export async function integrationCheck(ctx, assert, options = {}) {
  const { entryId, role, runTask } = options !== null && typeof options === 'object' ? options : {};
  assert.ok(ctx, 'integrationCheck 需要真实宿主 ctx');
  assert.equal(role, 'contextMemory', `检查必须以 contextMemory 角色驱动（实际 ${String(role)}）`);
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 必须是非空字符串');
  assert.equal(typeof runTask, 'function', 'integrationCheck 必须拿到宿主真实 runTask');

  const service = readService(ctx);
  assert.ok(service, `真实服务 ${SERVICE_NAME} 必须已注册（entry ${entryId}）`);

  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const tokenA = `SRX_IT_A_${tag}`;
  const tokenB = `SRX_IT_B_${tag}`;
  const pingA = `PING_A_${tag}`;
  const pingB = `PING_B_${tag}`;
  const queryA = 'brain cortex tissue';
  const queryB = 'cortex neuron layer';

  // 真实服务侧准备：本体 + 索引 + 第一条长期记忆 + 一次真实解析（决定 prompt 中的最近解析行）。
  assert.equal(service.setOntology(ONTOLOGY_INPUT.map((n) => ({ ...n, parents: [...n.parents] }))), 5, '真实 Profile 内本体节点数应为 5');
  for (const [id, text] of Object.entries(NODE_TEXT)) service.indexNode(id, text);
  const baseRecords = service.recordCount();
  service.putRecord({ key: 'srx', value: tokenA, tissue: 'brain', tags: ['integration', 'turn1'] });
  const resolutionA = await service.resolve(queryA);
  assert.ok(Array.isArray(resolutionA.selected) && resolutionA.selected.length > 0, '真实解析产生选中标签');

  const first = await runTask({
    prompt: `${pingA} 请报告你看到的外部记忆（记录与最近一次标签解析）后回答 OK。`,
    responses: ['FIRST_TURN_DONE'],
  });
  assert.ok(first && Array.isArray(first.requests) && first.requests.length >= 1, '第一回合必须产生真实模型请求');
  const firstBody = requestTexts(first.requests[0]);
  assert.ok(firstBody.length > 0, '第一回合请求体必须有可读文本内容');
  assert.ok(firstBody.includes(pingA), '第一回合请求体包含本次用户输入（是真实请求而非伪造）');
  assert.equal(countOccurrences(firstBody, tokenA), 1, '第一条长期记忆在单个请求体中恰好注入一次（不重复膨胀）');
  assert.ok(!firstBody.includes(tokenB), '尚未写入的第二条记录不得出现在第一回合请求中');
  assert.ok(firstBody.includes('Stored records:'), '请求体中的动态 context 携带真实记录统计');

  const userEvents = (first.events || []).filter((e) => e && e.type === 'user/message');
  assert.ok(userEvents.length >= 1, '第一回合必须产生 user/message 事件');
  const runtimeMsg = userEvents.find((e) => e.data && e.data.source && e.data.source.kind === 'runtime-context');
  assert.ok(runtimeMsg, '宿主必须把动态 context 物化为 runtime-context 消息');
  assert.equal(runtimeMsg.data.source.form, 'snapshot', 'runtime-context 消息以 snapshot 形式记录');
  const sections = Array.isArray(runtimeMsg.data.source.sections) ? runtimeMsg.data.source.sections : [];
  const memorySection = sections.find((s) => typeof s.name === 'string' && s.name.startsWith(CONTEXT_PREFIX));
  assert.ok(memorySection, 'snapshot 的 sections 保留插件的 context name');
  assert.ok(typeof memorySection.text === 'string' && memorySection.text.includes(tokenA), 'snapshot section 正文包含真实记录');
  assert.ok(messageBodyText(runtimeMsg.data).includes(tokenA), 'runtime-context 消息正文包含真实记录');

  const assistantEvents = (first.events || []).filter((e) => e && e.type === 'assistant/message');
  assert.ok(assistantEvents.length >= 1, '第一回合必须产生 assistant/message 事件');
  assert.ok(
    assistantEvents.some((e) => messageBodyText(e.data && e.data.message).includes('FIRST_TURN_DONE')),
    '第一回合模型回复被真实记录',
  );
  assert.equal(service.latestRecord('srx').value, tokenA, '第一回合后最新记录仍是第一条');

  // 第二回合：写入新记录并解析新查询，同一 Profile 的动态 context 必须立即反映。
  service.putRecord({ key: 'srx', value: tokenB, tissue: 'cortex', tags: ['integration', 'turn2'] });
  const resolutionB = await service.resolve(queryB);
  assert.ok(Array.isArray(resolutionB.selected) && resolutionB.selected.length > 0, '第二次真实解析产生选中标签');
  assert.ok(service.lastResolutions().some((r) => r.query === queryB), '第二次解析进入真实解析历史');
  assert.equal(service.recordCount(), baseRecords + 2, '真实服务内两条记录均存在');

  const second = await runTask({
    prompt: `${pingB} 请再次报告外部记忆中的最新记录与最近标签解析后回答 OK。`,
    responses: ['SECOND_TURN_DONE'],
  });
  assert.ok(second && Array.isArray(second.requests) && second.requests.length >= 1, '第二回合必须产生真实模型请求');
  const secondBody = requestTexts(second.requests[0]);
  assert.ok(secondBody.includes(pingB), '第二回合请求体包含本次用户输入');
  assert.equal(countOccurrences(secondBody, tokenB), 1, '第二条记录在第二回合单个请求体中恰好注入一次');
  assert.ok(countOccurrences(secondBody, tokenA) >= 1, '第一回合历史中的旧记录仍可在第二回合上下文中读到');
  assert.ok(secondBody.includes(queryB), '第二回合请求体反映最近一次真实标签解析查询');
  assert.ok(secondBody.includes('ambiguous='), '第二回合请求体携带解析歧义状态');

  const secondRuntime = (second.events || []).find(
    (e) => e && e.type === 'user/message' && e.data && e.data.source && e.data.source.kind === 'runtime-context',
  );
  assert.ok(secondRuntime, '第二回合同样必须产生 runtime-context 消息');
  assert.equal(secondRuntime.data.source.form, 'snapshot', '第二回合 runtime-context 仍是 snapshot');
  const secondSections = Array.isArray(secondRuntime.data.source.sections) ? secondRuntime.data.source.sections : [];
  const secondMemory = secondSections.find((s) => typeof s.name === 'string' && s.name.startsWith(CONTEXT_PREFIX));
  assert.ok(secondMemory, '第二回合 snapshot 保留插件 context name');
  assert.ok(secondMemory.text.includes(tokenB), '第二回合 snapshot 携带新写入记录');
  assert.ok(secondMemory.text.includes(queryB), '第二回合 snapshot 携带最近解析查询');

  const secondAssistant = (second.events || []).filter((e) => e && e.type === 'assistant/message');
  assert.ok(
    secondAssistant.some((e) => messageBodyText(e.data && e.data.message).includes('SECOND_TURN_DONE')),
    '第二回合模型回复被真实记录',
  );
  assert.equal(service.latestRecord('srx').value, tokenB, '两回合后最新记录为第二条');
  assert.equal(readService(ctx), service, '两回合后服务实例未被替换或破坏');
}