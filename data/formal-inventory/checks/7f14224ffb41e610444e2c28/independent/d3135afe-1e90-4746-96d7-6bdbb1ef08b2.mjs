// LOCKED: false
/**
 * 独立验收（contextMemory）：检索增强的提示上下文 + 累积验证反馈。
 *
 * 论文依据：EpiAgent §4.1（K ← RAG({S})，知识增强 prompt）与 Algorithm 1 第 7 行
 * Pgraph ← Pgraph ⊕ AFeedback(Vgraph)，即每轮把检索知识与「按时间顺序追加」的反馈
 * 合并进下一次生成所用的提示。
 *
 * 真实驱动入口：插件通过 ctx.provide('esmRagContext', service) 发布服务，并通过
 * ctx.systemPrompt.context({name:'esmRagContext:prompt', text: () => service.buildPrompt()})
 * 在每次 assemble/请求准入时实时生成上下文；宿主把该上下文作为
 * source.kind='runtime-context' 的 user/message 送入模型请求。
 *
 * 本文件不导入旧源码纯函数，不使用假 ctx，不构造手工事件，只驱动当前已安装的服务。
 */

const SERVICE_NAME = 'esmRagContext';
const CONTEXT_NAME = 'esmRagContext:prompt';

/** 读取插件声明的真实服务；未注册时给出可诊断的失败。 */
function serviceOf(ctx, assert) {
  let service;
  try {
    service = ctx.reflect.get(SERVICE_NAME);
  } catch (error) {
    assert.fail('插件服务 ' + SERVICE_NAME + ' 未注册（插件加载失败？）：' + (error && error.message ? error.message : error));
  }
  assert.ok(service && typeof service === 'object', '插件必须通过 ctx.provide 发布服务 ' + SERVICE_NAME);
  return service;
}

/** 只从消息 content 的文本块取正文，不递归整个对象。 */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** 单个真实模型请求的模型可见正文。 */
function modelText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const lines = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const text = contentText(message.content);
    if (text) lines.push(text);
  }
  return lines.join('\n');
}

function count(haystack, needle) {
  return haystack.split(needle).length - 1;
}

/** 从真实 assemble 结果中取本插件注册的 context 正文。 */
function pluginContext(assembled, assert) {
  const contexts = assembled && Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const entries = contexts.filter((entry) => entry && entry.name === CONTEXT_NAME);
  assert.equal(entries.length, 1, '真实 assemble 结果中必须恰好有一个 ' + CONTEXT_NAME + ' 上下文');
  return entries[0].text;
}

/** 运行时：检索、组装、反馈累积与实时刷新均由当前安装服务验证。 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory');
  const service = serviceOf(ctx, assert);
  for (const method of ['setScenario', 'setConstraints', 'addKnowledge', 'removeKnowledge', 'searchKnowledge', 'addFeedback', 'listFeedback', 'clearFeedback', 'buildPrompt', 'stats']) {
    assert.equal(typeof service[method], 'function', '插件服务必须提供 ' + method + '()');
  }

  // 干净起点（使用真实服务方法，不触碰宿主其他状态）
  service.setScenario('');
  service.setConstraints([]);
  service.clearFeedback();
  for (const id of ['audit-waning', 'audit-euler', 'audit-big']) service.removeKnowledge(id);

  // 1) 注册与空状态：context 真的进入 assemble，且不虚构情景
  const emptyText = pluginContext(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(emptyText.includes('## Scenario'), '组装的提示必须保留情景段');
  assert.ok(emptyText.includes('(no scenario set)'), '未设置情景时不得虚构情景内容');
  assert.equal(service.stats().knowledge, 0);
  assert.equal(service.stats().feedback, 0);

  // 2) 向量索引检索：add/search/top-k/分数/remove
  service.setScenario('AUDIT-RETRIEVAL high immune escape with waning immunity and booster vaccination');
  assert.equal(service.addKnowledge('audit-waning', 'waning immunity permits reinfection through an R to S transition'), 'audit-waning');
  service.addKnowledge('audit-euler', 'explicit euler solver numerical stability requires a small time step');
  const hits = service.searchKnowledge('waning immunity reinfection', 1);
  assert.equal(hits.length, 1, 'top-k 必须限制返回条数');
  assert.equal(hits[0].id, 'audit-waning', '语义最近的片段必须排在首位');
  assert.ok(hits[0].score > 0 && hits[0].score <= 1 + 1e-9, '余弦分数必须是 (0,1] 相似度，实际 ' + hits[0].score);
  assert.equal(service.searchKnowledge('waning immunity reinfection', 0).length, 0, 'top-k=0 必须返回空');
  assert.throws(() => service.searchKnowledge('waning', -1), TypeError, '负 top-k 必须被拒绝');
  assert.throws(() => service.addKnowledge('', 'text'), TypeError, '空知识 id 必须被拒绝');
  assert.throws(() => service.addKnowledge('audit-x', '   '), TypeError, '空知识正文必须被拒绝');
  assert.throws(() => service.setConstraints('not-an-array'), TypeError, '约束必须是数组');
  assert.throws(() => service.addFeedback(''), TypeError, '空反馈必须被拒绝');
  assert.equal(service.stats().knowledge, 2);

  // 3) 组装：情景 + 约束 + 按相似度排序的检索片段
  service.setConstraints(['non-negative compartments', 'population mass conservation']);
  const retrievedText = pluginContext(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(retrievedText.includes('## Constraints'));
  assert.ok(retrievedText.includes('- non-negative compartments'));
  assert.ok(retrievedText.includes('## Retrieved Domain Knowledge'));
  assert.ok(retrievedText.includes('waning immunity permits reinfection'));
  assert.match(retrievedText, /\[audit-waning score=\d\.\d{3}\]/);
  assert.ok(
    retrievedText.indexOf('waning immunity permits reinfection') < retrievedText.indexOf('explicit euler solver numerical stability'),
    '检索片段必须按分数从高到低进入提示',
  );

  // 4) 移除知识后，下一次组装立即不再包含该片段
  assert.equal(service.removeKnowledge('audit-euler'), true);
  assert.equal(service.removeKnowledge('audit-euler'), false, '重复移除必须返回 false');
  const afterRemoveText = pluginContext(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(!afterRemoveText.includes('explicit euler solver numerical stability'), '已移除的知识不得继续进入提示');
  assert.equal(service.stats().knowledge, 1);

  // 5) 反馈 append 语义：去重、分类、按序合并
  const first = service.addFeedback('invalid transition S->R without infection');
  assert.equal(first.added, true);
  assert.equal(first.entry.kind, 'structural');
  const duplicate = service.addFeedback('invalid transition S->R without infection');
  assert.equal(duplicate.added, false, '相同反馈不得重复追加');
  assert.equal(service.listFeedback().length, 1);
  service.addFeedback('NaN detected in solver tensor shape');
  service.addFeedback('scenario ordering of projected infections is inverted');
  service.addFeedback('misc note for the audit');
  assert.deepEqual(
    service.listFeedback().map((entry) => entry.kind),
    ['structural', 'execution', 'validation', 'other'],
    '反馈必须按 structural/execution/validation/other 分类',
  );
  const feedbackText = pluginContext(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(feedbackText.includes('## Accumulated Verification Feedback'));
  assert.match(feedbackText, /\(#1 structural\)/);
  assert.match(feedbackText, /\(#2 execution\)/);
  assert.match(feedbackText, /\(#3 validation\)/);
  assert.match(feedbackText, /\(#4 other\)/);
  assert.equal(count(feedbackText, 'invalid transition S->R without infection'), 1, '同一次组装中重复反馈只能出现一次');
  assert.ok(
    feedbackText.indexOf('invalid transition S->R without infection') < feedbackText.indexOf('NaN detected in solver tensor shape'),
    '反馈必须按追加顺序渲染',
  );

  // 6) 实时刷新：新状态必须立即出现在下一次真实 assemble 中
  service.addFeedback('missing waning immunity flow for the immune escape scenario');
  const liveText = pluginContext(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(
    liveText.includes('missing waning immunity flow for the immune escape scenario'),
    '再次 assemble 时必须包含刚追加的反馈（text 回调实时反映状态）',
  );
  assert.match(liveText, /\(#5 structural\)/, '新增反馈必须带新的顺序标识');

  // 7) 容量上限：溢出丢弃最旧条目，最新条目保留在提示中
  service.clearFeedback();
  for (let index = 1; index <= 70; index += 1) {
    service.addFeedback('audit feedback entry ' + index + ' scenario ordering');
  }
  const kept = service.listFeedback();
  assert.ok(kept.length > 0 && kept.length < 70, '反馈容量必须有上限，实际保留 ' + kept.length);
  assert.equal(kept[kept.length - 1].text, 'audit feedback entry 70 scenario ordering', '最新反馈必须保留');
  assert.ok(!kept.some((entry) => entry.text === 'audit feedback entry 1 scenario ordering'), '溢出时必须丢弃最旧条目');
  const cappedText = pluginContext(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(cappedText.includes('audit feedback entry 70 scenario ordering'), '容量上限后的最新反馈必须进入提示');
  assert.ok(!cappedText.includes('audit feedback entry 1 scenario ordering'), '被容量上限丢弃的旧反馈不得进入提示');

  // 8) 截断：检索到超长片段时组装文本必须有界并显式标记截断
  const big = 'waning immunity immune escape booster vaccination '.repeat(1500);
  service.addKnowledge('audit-big', big);
  const truncatedText = pluginContext(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(truncatedText.length < big.length, '超长状态必须被截断而不是原样注入（实际 ' + truncatedText.length + ' 字符）');
  assert.ok(truncatedText.endsWith('[truncated]'), '截断必须在提示中显式标记');
  assert.ok(truncatedText.startsWith('## Scenario'), '截断必须保留提示开头');
  service.removeKnowledge('audit-big');
  const restoredText = pluginContext(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(!restoredText.endsWith('[truncated]'), '移除超长片段后不应再截断');
  assert.ok(restoredText.includes('audit feedback entry 70 scenario ordering'), '移除超长片段后必须恢复完整累积反馈');

  // 9) 迭代历史摘要：容量溢出后顺序标识不得重复（模型按该标识判断反馈先后）
  const seqs = service.listFeedback().map((entry) => entry.seq);
  assert.ok(seqs.length > 1);
  assert.equal(
    new Set(seqs).size,
    seqs.length,
    '容量溢出后反馈顺序标识必须唯一，实际 ' + JSON.stringify(seqs),
  );
  for (let index = 1; index < seqs.length; index += 1) {
    assert.ok(seqs[index] > seqs[index - 1], '反馈顺序标识必须随追加递增，实际 ' + JSON.stringify(seqs));
  }
  

  // 收尾：恢复到无状态，避免影响同一 Profile 的后续检查
  service.setScenario('');
  service.setConstraints([]);
  service.clearFeedback();
}

/**
 * 集成：真实 Agent 回合中，插件状态必须进入模型请求，并跨回合累积。
 * 控制流说明：本 Entry 只提供上下文，不决定下一次模型/工具调用，故保留原生 Agent 循环，
 * 这里验证的是「上下文扩展」被真实宿主准入并驱动下一回合的模型可见输入。
 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', 'integrationCheck 必须获得真实 runTask');
  const service = serviceOf(ctx, assert);

  service.setScenario('');
  service.setConstraints([]);
  service.clearFeedback();
  for (const id of ['audit-waning', 'audit-euler']) service.removeKnowledge(id);
  assert.equal(service.stats().knowledge, 0);

  // 阶段一：基线回合，未设置的情景不得出现在模型可见正文里
  await runTask({
    prompt: '报告当前可用的流行病学建模上下文。',
    responses: ['当前没有检索到的领域知识或验证反馈。'],
    after(agent, {requests, events}) {
      assert.ok(agent && typeof agent === 'object', 'after 必须收到真实 Agent');
      assert.ok(requests.length >= 1, '基线回合必须产生真实模型请求');
      const baselineText = modelText(requests[0]);
      assert.ok(baselineText.length > 0, '模型请求必须包含可见正文');
      assert.equal(count(baselineText, 'AUDIT-INTEGRATION'), 0, '未设置的情景不得出现在基线请求中');
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件');
      const live = ctx.reflect.get(SERVICE_NAME);
      assert.equal(live.stats().feedback, 0, '基线回合期间不得凭空产生累积反馈');
    },
  });

  // 阶段二：通过真实服务写入情景/约束/知识/反馈，真实 Agent 回合必须读到
  let appliedText = '';
  await runTask({
    prompt: '结合检索知识与累计验证反馈，写出修订后的流行病学模型规格。',
    responses: ['已按检索知识补充 waning 通路，并按累计反馈修正转移。'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent');
      const live = serviceOf(ctx, assert);
      live.setScenario('AUDIT-INTEGRATION high immune escape with waning immunity and booster vaccination');
      live.setConstraints(['non-negative compartments', 'population mass conservation']);
      live.addKnowledge('audit-waning', 'waning immunity permits reinfection through an R to S transition');
      live.addKnowledge('audit-euler', 'explicit euler solver numerical stability requires a small time step');
      assert.equal(live.addFeedback('invalid transition S->R without infection').added, true, '阶段设置必须追加首条验证反馈');
      assert.equal(live.addFeedback('invalid transition S->R without infection').added, false, '阶段设置中的重复反馈必须被拒绝');
    },
    after(agent, {requests, events}) {
      assert.ok(requests.length >= 1, '设置状态后必须产生真实模型请求');
      appliedText = modelText(requests[0]);
      assert.ok(appliedText.includes('AUDIT-INTEGRATION'), '真实服务上设置的情景必须进入模型请求');
      assert.ok(appliedText.includes('## Scenario') && appliedText.includes('## Constraints'));
      assert.ok(appliedText.includes('non-negative compartments'), '约束必须进入模型请求');
      assert.ok(appliedText.includes('## Retrieved Domain Knowledge'), '检索片段必须进入模型请求');
      assert.ok(appliedText.includes('waning immunity permits reinfection through an R to S transition'));
      assert.match(appliedText, /\[audit-waning score=\d\.\d{3}\]/);
      assert.ok(
        appliedText.indexOf('waning immunity permits reinfection') < appliedText.indexOf('explicit euler solver numerical stability'),
        '模型请求中的检索片段必须按相似度排序',
      );
      assert.ok(appliedText.includes('## Accumulated Verification Feedback'), '累积反馈必须进入模型请求');
      assert.match(appliedText, /\(#\d+ structural\) invalid transition S->R without infection/);
      assert.equal(count(appliedText, 'invalid transition S->R without infection'), 1, '单个请求正文中重复反馈只能注入一次');
      const runtimeContext = events.filter(
        (event) => event && event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context',
      );
      assert.ok(runtimeContext.length >= 1, '宿主必须以 source.kind=runtime-context 的 user/message 准入插件上下文');
      assert.ok(
        runtimeContext.map((event) => contentText(event.data.content)).join('\n').includes('AUDIT-INTEGRATION'),
        'runtime-context 消息正文必须包含插件组装的内容',
      );
    },
  });
  assert.ok(appliedText.length > 0, '阶段二必须捕获真实模型可见正文');

  // 阶段三：新一轮验证反馈以 append 语义累积，并在下一次真实回合中按序可见
  let iteratedText = '';
  await runTask({
    prompt: '纳入上一轮新增的验证反馈，继续修订并说明反馈顺序。',
    responses: ['已按追加的反馈继续修订。'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object');
      const live = ctx.reflect.get(SERVICE_NAME);
      assert.ok(live && typeof live.addFeedback === 'function', '插件服务必须可再次读取');
      assert.equal(live.addFeedback('scenario ordering of projected infections is inverted').added, true, '新反馈必须成功追加');
      assert.equal(live.listFeedback().length, 2, 'append 语义必须保留上一轮反馈');
    },
    after(agent, {requests}) {
      assert.ok(requests.length >= 1);
      iteratedText = modelText(requests[0]);
      assert.ok(iteratedText.includes('AUDIT-INTEGRATION'), '既有上下文状态必须延续到下一真实回合');
      assert.match(iteratedText, /\(#\d+ structural\) invalid transition S->R without infection/, '首轮反馈必须仍然可见');
      assert.match(iteratedText, /\(#\d+ validation\) scenario ordering of projected infections is inverted/, '新反馈必须进入下一回合');
      const older = iteratedText.indexOf('invalid transition S->R without infection');
      const newer = iteratedText.indexOf('scenario ordering of projected infections is inverted');
      assert.ok(older >= 0 && newer > older, '反馈必须按追加顺序进入模型请求');
    },
  });
  assert.ok(iteratedText.length > 0);
}