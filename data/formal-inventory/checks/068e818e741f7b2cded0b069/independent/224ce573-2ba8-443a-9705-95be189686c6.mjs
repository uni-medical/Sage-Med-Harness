// LOCKED: false
/**
 * 独立验收：stella-memory（角色 contextMemory）
 *
 * 论文机制（STELLA §Self-evolving Mechanisms）：成功的多步计划蒸馏进 Template Library，
 * 已验证能力进入 Tool Ocean；两者按与「当前任务」的词法相似度检索后进入实际组装的 prompt。
 *
 * 本检查只经真实宿主服务与真实 Agent 回合取证，不导入插件实现、不复制自测：
 *  1. 检索是确定性的 Jaccard 词集相似度，期望分值在下方由词项并/交独立手算，不复用插件算法；
 *  2. 相似度门槛与注入条数上限必须真正过滤：零重叠任务不得注入，超出上限必须截断；
 *  3. 模板/工具的去重与更新必须改变注入正文，且同一请求正文中只出现一次（不重复注入）；
 *  4. 真实 Agent 回合中，机制注入的记忆必须出现在模型实际收到的 messages 正文里。
 *
 * 接入形式：本 Entry 是 contextMemory 运行机制服务，不声明替换 agent-loop，
 * 因此验收保留原生 Agent，只要求服务 + systemPrompt 前缀 section 在真实回合生效。
 */

/** 源码声明的服务名（`${PREFIX}Memory`）；改名时用 reflect.store 的 Impl.name 兜底，不依赖旧 Entry ID。 */
const DECLARED_SERVICE_NAMES = ['stella-memoryMemory', 'stellaMemory'];

/** capability 声明的插件前缀注入；section 名必须带该前缀。 */
const SECTION_PREFIX = 'stella-memory';

function serviceMethods() {
  return ['setQuery', 'addTemplate', 'addTool', 'rankTemplates', 'rankTools', 'markUsed', 'stats', 'snapshot'];
}

/**
 * 读取真实注册的服务值。store 的键是 Symbol，字符串枚举会漏服务，
 * 因此先按声明名 get，再用 Reflect.ownKeys 的 Impl.name 兜底。
 */
export function resolveMemoryService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', '需要真实 DSH context，不能用 stub');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '真实 DSH context 必须暴露 ctx.reflect.get');
  for (const name of DECLARED_SERVICE_NAMES) {
    const value = ctx.reflect.get(name);
    if (value && typeof value === 'object' && typeof value.addTemplate === 'function') return {name, service: value};
  }
  const store = ctx.reflect.store;
  if (store && typeof store === 'object') {
    for (const key of Reflect.ownKeys(store)) {
      const impl = store[key];
      if (!impl || typeof impl.name !== 'string' || !impl.value) continue;
      if (!impl.name.toLowerCase().includes('stella')) continue;
      if (typeof impl.value.addTemplate === 'function') return {name: impl.name, service: impl.value};
    }
  }
  assert.fail('当前 Profile 未注册 stella-memory 记忆服务；已尝试 ' + JSON.stringify(DECLARED_SERVICE_NAMES));
}

/** 只取模型可见正文：messages[].content 里的文本块，不递归收集整个请求对象。 */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

function modelText(request) {
  return (request.messages || []).map(message => contentText(message.content)).join('\n');
}

function countOf(haystack, needle) {
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function near(assert, actual, expected, label) {
  assert.equal(typeof actual, 'number', label + ' 必须是数值');
  assert.ok(Math.abs(actual - expected) < 1e-9, label + ' 独立计算应为 ' + expected + '，实际 ' + actual);
}

export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'contextMemory', '本 Entry 声明的 harness 角色是 contextMemory');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '需要真实的 systemPrompt 服务');
  const {service} = resolveMemoryService(ctx, assert);
  for (const method of serviceMethods()) {
    assert.equal(typeof service[method], 'function', '记忆服务必须暴露 ' + method + '()');
  }

  /** 读出本插件注册的注入正文（section 必须带插件前缀，且只注册一次）。 */
  const injectedText = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const sections = (assembled.sections || []).filter(section => typeof section.name === 'string' && section.name.startsWith(SECTION_PREFIX));
    assert.equal(sections.length, 1, '插件必须只注册一个 ' + SECTION_PREFIX + ' 前缀 section，实际 ' + sections.length);
    return sections.map(section => section.text).join('\n');
  };

  // 1. 未登记记忆时，真实 prompt 中不得出现任何注入内容。
  const before = await injectedText();
  assert.equal(before.trim(), '', '未登记记忆、未设定任务时不得注入内容');

  // 2. 登记第一条模板与第一个已验证工具（真实服务调用）。
  const templateGoal = 'chemotherapy resistance transcription factor screen';
  const templateSteps = ['differential expression', 'regulatory network', 'virtual perturbation screen'];
  const template = service.addTemplate({goal: templateGoal, steps: templateSteps});
  assert.equal(template.deduped, false, '首次登记模板不得报去重');
  assert.ok(typeof template.id === 'string' && template.id.length > 0, '模板必须返回 id');

  const toolName = 'virtual-perturbation-screen';
  const toolPurpose = 'predict which perturbation reverts resistant cells to drug sensitive state';
  const toolUsage = 'screen(candidates, model)';
  const tool = service.addTool({name: toolName, purpose: toolPurpose, usage: toolUsage, verified: true});
  assert.equal(tool.deduped, false, '首次登记工具不得报去重');
  assert.ok(typeof tool.id === 'string' && tool.id.length > 0, '工具必须返回 id');

  const stats = service.stats();
  assert.equal(stats.templates, 1, '登记后模板数应为 1');
  assert.equal(stats.tools, 1, '登记后工具数应为 1');
  assert.ok(Number.isInteger(stats.maxTemplates) && stats.maxTemplates >= 1, 'maxTemplates 必须是正整数上限');

  // 3. 当前任务变化 → 注入正文变化（检索真正按任务词法相似度工作）。
  //    任务词集（9 项）{virtual,perturbation,screen,drug,sensitive,chemotherapy,resistance,transcription,factor}。
  //    模板词集（5 项）{chemotherapy,resistance,transcription,factor,screen} → 交集 5、并集 9 → 5/9。
  const taskQuery = 'virtual perturbation screen drug sensitive chemotherapy resistance transcription factor';
  service.setQuery(taskQuery);
  const matched = await injectedText();
  assert.ok(matched.includes(template.id), '相关任务必须注入命中的模板 id');
  assert.ok(matched.includes(templateGoal), '注入正文必须包含模板目标');
  assert.ok(matched.includes(templateSteps.join(' -> ')), '注入正文必须包含模板步骤链');
  assert.ok(matched.includes(toolName), '注入正文必须包含已登记工具名');
  assert.ok(matched.includes('(verified)'), '已登记工具必须标注 verified');
  assert.ok(matched.includes(toolPurpose), '注入正文必须记录工具用途');
  assert.ok(matched.includes(toolUsage), '注入正文必须记录工具调用方式');
  assert.equal(countOf(matched, template.id), 1, '单个 prompt 正文中同一模板只能注入一次');
  assert.equal(countOf(matched, tool.id), 1, '单个 prompt 正文中同一工具只能注入一次（按 id 计数）');

  const rankedTemplate = service.rankTemplates(taskQuery);
  assert.equal(rankedTemplate.length, 1, '只有一条模板超过相似度门槛');
  assert.equal(rankedTemplate[0].id, template.id, '检索结果必须是刚登记的模板');
  near(assert, rankedTemplate[0].score, 5 / 9, '模板 Jaccard 分值');

  //    手算：工具词集来自 'virtual-perturbation-screen predict which perturbation reverts
  //    resistant cells to drug sensitive state'（停用词 which/to 去掉）→
  //    {virtual,perturbation,screen,predict,reverts,resistant,cells,drug,sensitive,state}（10 项）；
  //    与 9 项任务词集交集 {virtual,perturbation,screen,drug,sensitive} = 5、并集 14 → 5/14。
  const rankedTool = service.rankTools(taskQuery);
  assert.equal(rankedTool.length, 1, '工具检索必须命中已登记工具');
  assert.equal(rankedTool[0].name, toolName, '命中的工具名必须正确');
  near(assert, rankedTool[0].score, 5 / 14, '工具 Jaccard 分值');

  // 4. 反例：与记忆无关的任务既不得注入模板，也不得注入工具。
  service.setQuery('astronomy spectroscopy');
  assert.equal((await injectedText()).trim(), '', '零重叠任务不得注入任何记忆');
  assert.equal(service.rankTemplates('astronomy spectroscopy').length, 0, '相似度为 0 时不得返回模板');

  // 5. 第二条模板：检索必须区分不同任务，而不是把全部记忆都塞进 prompt。
  const otherGoal = 'protein structure prediction pipeline';
  const other = service.addTemplate({goal: otherGoal, steps: ['fold', 'evaluate']});
  assert.equal(other.deduped, false);
  service.setQuery('protein structure prediction');
  const otherText = await injectedText();
  assert.ok(otherText.includes(other.id), '第二种任务必须注入它自己的模板');
  assert.equal(countOf(otherText, template.id), 0, '无关的旧模板不得因切换任务而被注入');
  near(assert, service.rankTemplates('protein structure prediction')[0].score, 3 / 4, '第二条模板 Jaccard 分值');

  // 6. 重复蒸馏：同一计划（词序不同）必须去重并更新内容，注入正文随之变化。
  const deduped = service.addTemplate({
    goal: 'screen factor transcription resistance chemotherapy',
    steps: ['updated distillation step'],
  });
  assert.equal(deduped.deduped, true, '词序不同的同一目标必须被去重');
  assert.equal(deduped.id, template.id, '去重必须复用原模板 id');
  assert.equal(service.stats().templates, 2, '去重不得增加模板数量');
  service.setQuery('resistance transcription factor screen');
  const distilled = await injectedText();
  assert.ok(distilled.includes('updated distillation step'), '去重后的新步骤必须进入注入正文');
  assert.equal(distilled.includes('differential expression'), false, '旧步骤不得残留在注入正文中');
  assert.equal(countOf(distilled, template.id), 1, '去重后仍只能注入一次');

  // 7. 工具重新登记必须更新用途/验证状态，并反映到注入正文。
  const retool = service.addTool({
    name: toolName,
    purpose: 'predict perturbation effect and screen candidate transcription factor targets',
    usage: 'screen(candidates)',
    verified: false,
  });
  assert.equal(retool.deduped, true, '同名工具必须去重更新');
  assert.equal(service.stats().tools, 1, '去重不得增加工具数量');
  // 查询与更新后的工具词集相交：{virtual,perturbation,screen,predict,effect,resistant?}
  // 更新后工具词集 {virtual,perturbation,screen,predict,effect,candidate,transcription,factor,targets}（9 项），
  // 查询 'virtual perturbation screen predict effect transcription factor'（7 项）→ 交集 7、并集 9 → 7/9。
  service.setQuery('virtual perturbation screen predict effect transcription factor');
  const retooled = await injectedText();
  assert.ok(retooled.includes('(unverified)'), '验证状态变化必须反映到注入正文');
  assert.ok(retooled.includes('predict perturbation effect'), '新用途必须进入注入正文');
  assert.equal(countOf(retooled, tool.id), 1, '工具更新后仍只能注入一次');
  assert.equal(retooled.includes('reverts'), false, '旧用途不得残留在注入正文中');
  near(assert, service.rankTools('virtual perturbation screen predict effect transcription factor')[0].score, 7 / 9, '更新后工具 Jaccard 分值');

  // 8. 使用计数是真实状态，不只是渲染文本。
  const usesBefore = service.snapshot().templates.find(record => record.id === template.id).uses;
  assert.equal(service.markUsed('template', template.id), true, 'markUsed 必须命中已存在模板');
  assert.equal(service.markUsed('tool', tool.id), true, 'markUsed 必须命中已存在工具');
  assert.equal(service.snapshot().templates.find(record => record.id === template.id).uses, usesBefore + 1, '使用计数必须递增 1');
  assert.equal(service.markUsed('template', 'stella-memory-tpl-missing'), false, '不存在的 id 必须返回 false');
  assert.throws(() => service.markUsed('bogus', template.id), TypeError, '非法 kind 必须拒绝');

  // 9. 反例：非法输入必须拒绝，且不得改变真实状态。
  const beforeInvalid = service.stats();
  assert.throws(() => service.addTemplate(null), TypeError, 'null 模板输入必须拒绝');
  assert.throws(() => service.addTemplate({goal: '', steps: ['x']}), TypeError, '空目标必须拒绝');
  assert.throws(() => service.addTemplate({goal: 'the of and', steps: ['x']}), TypeError, '无可用词项的目标必须拒绝');
  assert.throws(() => service.addTemplate({goal: 'valid goal', steps: []}), TypeError, '空步骤必须拒绝');
  assert.throws(() => service.addTool({name: '', purpose: 'p'}), TypeError, '空工具名必须拒绝');
  assert.throws(() => service.addTool({name: 'x', purpose: ''}), TypeError, '空用途必须拒绝');
  assert.throws(() => service.addTool({name: 'x'}), TypeError, '缺少用途必须拒绝');
  assert.equal(service.stats().templates, beforeInvalid.templates, '被拒输入不得写入模板');
  assert.equal(service.stats().tools, beforeInvalid.tools, '被拒输入不得写入工具');

  // 10. 上限与截断：4 条同等匹配的记忆必须被默认上限截断，limit 必须真正生效。
  //     手算：每条目标 'tumor resistance mechanism <name>'（4 项），查询 'tumor resistance mechanism'（3 项）
  //     → 交集 3、并集 4 → 0.75（同分，靠 uses/时间排序）。
  for (const suffix of ['alpha', 'beta', 'gamma', 'delta']) {
    service.addTemplate({goal: 'tumor resistance mechanism ' + suffix, steps: ['step ' + suffix]});
  }
  const bounded = service.rankTemplates('tumor resistance mechanism');
  assert.equal(bounded.length, 3, '默认注入上限必须截断为 3 条（4 条同分候选中）');
  for (const entry of bounded) near(assert, entry.score, 3 / 4, '同分候选 Jaccard 分值');
  assert.equal(service.rankTemplates('tumor resistance mechanism', 2).length, 2, '显式 limit 必须生效');
  assert.equal(service.rankTemplates('tumor resistance mechanism', 0).length, 0, 'limit=0 必须返回空');
  const finalStats = service.stats();
  assert.equal(finalStats.templates, 6, '模板总数必须是 2 + 4');
  assert.ok(finalStats.templates <= finalStats.maxTemplates, '模板数不得超过配置上限');
  assert.ok(finalStats.tools <= finalStats.maxTools, '工具数不得超过配置上限');
  service.setQuery('tumor resistance mechanism');
  const boundedText = await injectedText();
  assert.equal(countOf(boundedText, 'Reusable strategy templates'), 1, '注入块标题在单次正文中只出现一次');
  assert.ok(boundedText.includes('tumor resistance mechanism'), '当前任务对应的记忆必须被注入');
  assert.equal(countOf(boundedText, template.id), 0, '零重叠的旧模板不得被注入');
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实宿主 runTask');
  const {service} = resolveMemoryService(ctx, assert);

  // 数据：确定性夹具。模板目标词集与首轮任务同词，
  // 手算 Jaccard 1.0；工具词集 {virtual,perturbation,screen,predict,effect,candidate,
  // transcription,factor,targets}（9 项）与查询交集 4、并集 11 → 4/11。
  const goal = 'chemotherapy resistance transcription factor perturbation screen';
  const taskPrompt = 'Identify the keystone transcription factor driving chemotherapy resistance and propose a perturbation screen with a verified tool.';
  const finalText = 'MTF1 is the keystone transcription factor; the perturbation screen is the next step.';
  const toolName = 'virtual-perturbation-screen';
  const toolPurpose = 'predict perturbation effect and screen candidate transcription factor targets';

  const template = service.addTemplate({goal, steps: ['differential expression', 'regulatory network', 'virtual perturbation screen']});
  assert.equal(template.deduped, false, '首次登记模板不得报去重');
  const tool = service.addTool({name: toolName, purpose: toolPurpose, usage: 'screen(candidates, model)', verified: true});
  assert.equal(tool.deduped, false, '首次登记工具不得报去重');

  const setQuery = typeof service.setQuery === 'function' ? service.setQuery.bind(service) : null;

  let firstCarrier = '';
  const first = await runTask({
    prompt: taskPrompt,
    responses: [finalText],
    before(agent) {
      assert.ok(agent && typeof agent.whenIdle === 'function', 'runTask 必须给出真实 Agent 句柄');
      if (setQuery) setQuery(goal);
      // 独立核对检索状态：同词目标 → 1.0，且工具在门槛之上（4/11）。
      const ranked = service.rankTemplates(goal);
      assert.equal(ranked.length, 1, '真实服务中必须只有一条模板命中当前任务');
      assert.equal(ranked[0].id, template.id);
      near(assert, ranked[0].score, 1, '任务词集与模板词集完全相同');
      const rankedTools = service.rankTools(goal);
      assert.ok(rankedTools.some(entry => entry.name === toolName), '当前任务必须检索到已登记工具');
      near(assert, rankedTools.find(entry => entry.name === toolName).score, 4 / 11, '工具 Jaccard 分值');
    },
    after(agent, {requests, events}) {
      assert.equal(requests.length, 1, '一条确定性响应必须只产生一次模型请求');
      const entries = requests[0].messages.map(message => ({role: message.role, text: contentText(message.content)}));
      const carriers = entries.filter(entry => entry.text.includes(template.id));
      assert.equal(carriers.length, 1, '机制注入的模板必须只出现在一个模型可见消息正文中');
      firstCarrier = carriers[0].text;
      assert.equal(countOf(firstCarrier, template.id), 1, '同一请求正文中同一模板只能出现一次');
      assert.ok(firstCarrier.includes('Reusable strategy templates'), '注入正文必须带记忆块标题');
      assert.ok(firstCarrier.includes(toolName), '真实请求必须携带注册工具的用途记忆');
      assert.equal(countOf(firstCarrier, tool.id), 1, '同一请求正文中同一工具只能出现一次（按 id 计数）');
      const userEntry = entries.find(entry => entry.text.includes('keystone transcription factor'));
      assert.ok(userEntry, '模型请求必须携带提交的任务提示');
      assert.ok(!userEntry.text.includes(template.id), '记忆注入不得改写用户任务正文');

      const turnStarts = events.filter(event => event.type === 'turn/start').length;
      const turnEnds = events.filter(event => event.type === 'turn/end').length;
      const assistant = events.filter(event => event.type === 'assistant/message').length;
      assert.equal(turnStarts, 1, '真实回合必须只有一次 turn/start');
      assert.equal(turnEnds, 1, '真实回合必须只有一次 turn/end');
      assert.equal(assistant, 1, '确定性响应必须只产生一条 assistant 消息');
      assert.equal(events.filter(event => event.type === 'turn/end')[0].data.reason.kind, 'completed', '真实回合必须正常结束');
    },
  });

  assert.ok(firstCarrier.length > 0, '首轮真实请求必须携带注入记忆');
  // 真实回合不得丢失已登记记忆（允许实现自行追加，但不得删除或替换 id）。
  const snapshotAfterFirst = service.snapshot();
  assert.ok(snapshotAfterFirst.templates.some(record => record.id === template.id), '真实回合后已登记模板必须仍在库中');
  assert.ok(snapshotAfterFirst.tools.some(record => record.id === tool.id), '真实回合后已登记工具必须仍在库中');

  // 反例：无关任务（无词法重叠）不得注入上一任务的记忆。
  const unrelated = 'Astronomy spectroscopy of distant galaxies and orbital mechanics.';
  const second = await runTask({
    prompt: unrelated,
    responses: ['No biomedical memory applies to this task.'],
    before(agent) {
      assert.ok(agent && typeof agent.whenIdle === 'function', 'runTask 必须给出真实 Agent 句柄');
      if (setQuery) setQuery('astronomy spectroscopy galaxies orbital mechanics');
      assert.equal(service.rankTemplates('astronomy spectroscopy galaxies orbital mechanics').length, 0, '无关任务不得检索到模板');
    },
    after(agent, {requests, events}) {
      assert.equal(requests.length, 1, '无关任务同样只能产生一次模型请求');
      const text = modelText(requests[0]);
      assert.ok(text.includes('Astronomy spectroscopy'), '无关任务的请求必须携带它自己的提示');
      assert.equal(countOf(text, template.id), 0, '无关任务不得注入上一任务的模板');
      assert.equal(countOf(text, tool.id), 0, '无关任务不得注入上一任务的工具');
      assert.equal(text.includes('Reusable strategy templates'), false, '无关任务不得注入记忆块');
      assert.equal(events.filter(event => event.type === 'turn/end').length, 1, '无关任务必须完成一次真实回合');
      assert.equal(events.find(event => event.type === 'turn/end').data.reason.kind, 'completed', '无关任务必须正常结束');
    },
  });
  assert.equal(second.requests.length, 1, '反例任务必须真实执行');

  const finalSnapshot = service.snapshot();
  assert.ok(finalSnapshot.templates.some(record => record.id === template.id), '两个真实回合后已登记模板不得被淘汰');
  assert.ok(finalSnapshot.tools.some(record => record.id === tool.id), '两个真实回合后已登记工具不得被淘汰');
  assert.ok(finalSnapshot.templates.length <= service.stats().maxTemplates, '模板数不得超出配置上限');
  assert.ok(Array.isArray(first.requests[0].messages) && first.requests[0].messages.length > 0, '真实请求必须保留原始 messages 结构');
}