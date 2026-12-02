// LOCKED: false
/**
 * 独立验收：contextMemory 角色（MIRA 会话内上下文管理）机制。
 *
 * 论文依据（Nature 655:1282–1291, 2026；MIRA workflow / Patient agent definition / Medical coding systems）：
 *  1) 工具调用返回的 FHIR observation 必须回灌到后续轮次的会话上下文，供下一次决策读取；
 *  2) 患者侧只有 HPI 是知识源：未记录信息固定回答“不知道”，诊断结论/后续治疗/影像结论等
 *     后验字段不得进入可回答知识（Fig. 2b/c 的 information leak = 0）；
 *  3) 85,000+ 手术枚举用检索索引以自然语言查询返回候选与分数（本 Entry 用确定性词项倒排索引
 *     替代 jina-embeddings + Qdrant，不引入网络或第三方模型）。
 *
 * 本文件只使用当前真实 Profile 中已安装的服务、ctx.systemPrompt 与 ctx.tools，不导入插件源码、
 * 不构造假 ctx。纯函数内部的算术细节由安装自测负责；这里核对机制在宿主中的可观测行为。
 */

const SERVICE_KEY = 'miraContextMemoryService';
const SECTION_PREFIX = 'miraContextMemory.';

// ---- 夹具（数值/标记由 precheck.mjs 独立核对） ----
const HPI_TEXT = [
  'cough: productive cough for 8 weeks',
  'fever: 99.8 F in the past day',
  'impression: left upper lobe consolidation',
  'diagnosis: community-acquired pneumonia',
  'treatment: ceftriaxone 1 g IV every 24 hours',
].join('\n');

const TOOL_MARKER = 'FHIR-OBS-WBC-13.6';
const RADIO_MARKER = 'CT chest: consolidation without pneumothorax';
const USER_MARKER = '主诉：腹痛 3 天';
const OBSERVED_ANSWER_MARKER = '8 weeks';
const POSTERIOR_VALUES = [
  'community-acquired pneumonia',
  'ceftriaxone 1 g IV every 24 hours',
  'left upper lobe consolidation',
];
const PROCEDURE_DOCS = [
  { id: '4701', text: 'Laparoscopic appendectomy' },
  { id: '5123', text: 'Laparoscopic cholecystectomy' },
  { id: '3897', text: 'Venous catheterization with guidance' },
];
const EXPECTED_OBSERVATION_KEYS = ['cough', 'fever'];
const EXPECTED_TOP_PROCEDURE = '4701';

export const __fixtures = {
  SERVICE_KEY,
  SECTION_PREFIX,
  HPI_TEXT,
  TOOL_MARKER,
  RADIO_MARKER,
  USER_MARKER,
  OBSERVED_ANSWER_MARKER,
  POSTERIOR_VALUES,
  PROCEDURE_DOCS,
  EXPECTED_OBSERVATION_KEYS,
  EXPECTED_TOP_PROCEDURE,
};

// ---- 只读取模型可见文本块的抽取器（不递归收集整个对象） ----
function blockText(block) {
  if (!block || typeof block !== 'object') return '';
  if (typeof block.text !== 'string') return '';
  if (block.type === undefined || block.type === 'text' || block.type === 'input_text') return block.text;
  return '';
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (Array.isArray(content)) for (const block of content) parts.push(blockText(block));
  }
  return parts.filter((part) => part.length > 0).join('\n');
}

function eventText(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object') return '';
  if (event.type === 'assistant/message') {
    const content = data.message?.content;
    if (typeof content === 'string') return content;
    return Array.isArray(content) ? content.map(blockText).join('\n') : '';
  }
  const content = data.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(blockText).join('\n');
  return '';
}

function rawEventText(event) {
  try {
    return typeof event?.data === 'string' ? event.data : JSON.stringify(event?.data ?? '');
  } catch {
    return '';
  }
}

function stringsIn(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) stringsIn(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) stringsIn(item, out);
  }
  return out;
}

/** 从真实工具定义中挑选可执行命令的工具：必须显式声明 command 参数。 */
function pickShellTool(definitions, assert) {
  assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实工具集必须存在');
  const withCommand = definitions.filter(
    (definition) => definition && definition.parameters && definition.parameters.properties && definition.parameters.properties.command,
  );
  assert.ok(
    withCommand.length > 0,
    `真实工具集中必须有声明 command 参数的工具，实际：${definitions.map((definition) => definition?.name).join(',')}`,
  );
  return withCommand.find((definition) => definition.name === 'bash') ?? withCommand[0];
}

function occurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function containsNumber(text, value) {
  return new RegExp(`(^|[^0-9])${value}([^0-9]|$)`).test(text);
}

function prefixed(entries, prefix) {
  return (Array.isArray(entries) ? entries : []).filter(
    (entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(prefix),
  );
}

function pickFunction(target, names) {
  if (!target || typeof target !== 'object') return undefined;
  for (const name of names) {
    if (typeof target[name] === 'function') return target[name].bind(target);
  }
  return undefined;
}

function joinedPromptText(assembled) {
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const contexts = Array.isArray(assembled?.contexts) ? assembled.contexts : [];
  return [...sections, ...contexts].map((entry) => (typeof entry.text === 'string' ? entry.text : '')).join('\n');
}

/** 已安装服务的真实运行时检查：服务必须存在，且三个声明机制都能在宿主中被驱动。 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(ctx && typeof ctx === 'object', '需要真实 DSH ctx');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '需要真实 systemPrompt 服务');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `插件必须通过 ctx.provide('${SERVICE_KEY}') 暴露已安装服务`);

  for (const method of ['appendToolResult', 'appendMessage', 'assembleContext']) {
    assert.equal(typeof service[method], 'function', `服务缺少真实方法 ${method}`);
  }

  // 1) 注册的 prompt 段必须带前缀，且是可组装的真实条目
  const before = await ctx.systemPrompt.assemble({});
  const sectionsBefore = prefixed(before.sections, SECTION_PREFIX);
  const contextsBefore = prefixed(before.contexts, SECTION_PREFIX);
  assert.ok(sectionsBefore.length >= 1, `必须注册名前缀为 ${SECTION_PREFIX} 的 prompt section`);
  assert.ok(contextsBefore.length >= 1, `必须注册名前缀为 ${SECTION_PREFIX} 的 prompt context`);
  for (const entry of [...sectionsBefore, ...contextsBefore]) {
    assert.equal(typeof entry.text, 'string', `组装结果 ${entry.name} 的 text 必须是字符串`);
  }
  const sectionTextBefore = sectionsBefore.map((entry) => entry.text).join('\n');
  const baseStats = typeof service.stats === 'function' ? service.stats() : undefined;

  // 2) 工具结果回灌：按顺序追加，组装为带编号的上下文块
  const messageEntry = service.appendMessage('user', USER_MARKER);
  const labEntry = service.appendToolResult('LabRequest', { marker: TOOL_MARKER, wbc: 13.6, unit: 'K/uL' });
  const imagingEntry = service.appendToolResult('RadiologyRequest', RADIO_MARKER);
  for (const entry of [messageEntry, labEntry, imagingEntry]) {
    assert.ok(entry && Number.isInteger(entry.seq), 'append* 必须返回带 seq 的条目');
  }
  assert.equal(labEntry.seq, messageEntry.seq + 1, '工具结果必须按追加顺序编号');
  assert.equal(imagingEntry.seq, labEntry.seq + 1, '工具结果必须按追加顺序编号');

  const contextText = service.assembleContext();
  assert.equal(typeof contextText, 'string', 'assembleContext 必须返回字符串');
  assert.equal(service.assembleContext(), contextText, '同一状态下的上下文组装必须确定');

  const lines = contextText.split('\n');
  const findLine = (marker) => lines.find((line) => line.includes(marker));
  const userLine = findLine(USER_MARKER);
  const labLine = findLine(TOOL_MARKER);
  const imagingLine = findLine(RADIO_MARKER);
  assert.ok(userLine, '会话消息必须进入组装上下文');
  assert.ok(labLine, '结构化工具结果必须进入组装上下文');
  assert.ok(imagingLine, '字符串工具结果必须进入组装上下文');
  assert.match(labLine, /^\[\d+\]/, '上下文块必须带编号');
  assert.ok(labLine.includes(String(labEntry.seq)), '编号必须与追加序号一致');
  assert.ok(labLine.includes('LabRequest'), '上下文块必须保留工具名');
  assert.ok(labLine.includes('13.6') && labLine.includes(TOOL_MARKER), '结构化工具结果必须被序列化保留');
  assert.ok(contextText.indexOf(userLine) < contextText.indexOf(labLine), '上下文顺序必须与追加顺序一致');
  assert.ok(contextText.indexOf(labLine) < contextText.indexOf(imagingLine), '上下文顺序必须与追加顺序一致');

  // 3) 观测状态必须真实出现在组装后的 prompt 中
  const after = await ctx.systemPrompt.assemble({});
  const sectionsAfter = prefixed(after.sections, SECTION_PREFIX);
  const contextsAfter = prefixed(after.contexts, SECTION_PREFIX);
  const sectionTextAfter = sectionsAfter.map((entry) => entry.text).join('\n');
  assert.notEqual(sectionTextAfter, sectionTextBefore, '状态变化必须反映到组装后的 prompt section');
  assert.ok(
    contextsAfter.some((entry) => entry.text.includes(TOOL_MARKER)),
    '工具结果必须出现在组装后的 prompt context',
  );
  if (baseStats && typeof service.stats === 'function') {
    const stats = service.stats();
    assert.equal(stats.entries, baseStats.entries + 3, '条目计数必须真实反映三次追加');
    assert.equal(stats.toolCount, baseStats.toolCount + 2, '工具结果计数必须真实反映两次工具结果');
    assert.ok(containsNumber(sectionTextAfter, stats.entries), 'prompt section 必须暴露真实条目数');
    assert.ok(containsNumber(sectionTextAfter, stats.toolCount), 'prompt section 必须暴露真实工具结果数');
  }

  // 4) 边界：非法输入必须被拒绝，而不是静默写入
  assert.throws(() => service.appendMessage('', 'x'), '空 role 必须被拒绝');
  assert.throws(() => service.appendMessage('user', '   '), '空文本必须被拒绝');
  assert.throws(() => service.appendToolResult('LabRequest', null), '空工具结果必须被拒绝');
  assert.throws(() => service.appendToolResult('  ', { a: 1 }), '空工具名必须被拒绝');
  assert.equal(service.assembleContext(), contextText, '拒绝非法输入后上下文不得被污染');

  // 5) 子 agent 知识边界：只有 HPI 可回答，后验字段被屏蔽，未记录信息固定答复
  const knowledgeFactory = pickFunction(service, [
    'boundedKnowledge',
    'createBoundedKnowledge',
    'knowledge',
  ]);
  assert.equal(
    typeof knowledgeFactory,
    'function',
    `已安装服务必须暴露知识边界构造器（boundedKnowledge/createBoundedKnowledge/knowledge），
     否则 createBoundedKnowledge 只存在于源码导出、无法在 DSH 运行时使用`,
  );
  const built = knowledgeFactory(HPI_TEXT);
  const knowledge = typeof built === 'function' ? { answer: built } : built;
  assert.ok(knowledge && typeof knowledge.answer === 'function', '知识边界对象必须提供 answer(question)');

  if (typeof knowledge.knownKeys === 'function') {
    const keys = [...knowledge.knownKeys()].sort();
    assert.deepEqual(keys, EXPECTED_OBSERVATION_KEYS, '知识边界只能登记 HPI 中的可回答问题键');
  }

  const recorded = knowledge.answer('How long have you had the cough?');
  assert.equal(recorded.grounded, true, 'HPI 已记录的信息必须可回答');
  assert.ok(String(recorded.answer).includes(OBSERVED_ANSWER_MARKER), '回答必须来自 HPI 文本');

  const refusedDiagnosis = knowledge.answer('What is the final diagnosis?');
  const refusedTreatment = knowledge.answer('Which treatment was given?');
  const refusedImpression = knowledge.answer('What was the imaging impression?');
  for (const refused of [refusedDiagnosis, refusedTreatment, refusedImpression]) {
    assert.equal(refused.grounded, false, '后验信息不得被当作已知事实回答');
    assert.ok(typeof refused.answer === 'string' && refused.answer.trim().length > 0, '必须给出固定答复');
  }
  assert.equal(refusedDiagnosis.answer, refusedTreatment.answer, '未记录信息必须返回同一条固定答复');
  assert.equal(refusedDiagnosis.answer, refusedImpression.answer, '未记录信息必须返回同一条固定答复');
  for (const posterior of POSTERIOR_VALUES) {
    for (const refused of [refusedDiagnosis, refusedTreatment, refusedImpression]) {
      assert.ok(!refused.answer.includes(posterior), `答复不得泄露后验信息：${posterior}`);
    }
  }
  const unknown = knowledge.answer('Does the patient own a pet?');
  assert.equal(unknown.grounded, false, 'HPI 未记录的问题必须拒绝');
  assert.equal(unknown.answer, refusedDiagnosis.answer, '未记录信息必须返回同一条固定答复');

  // 6) 枚举知识检索：确定性词项索引返回候选与分数，无匹配时为空
  const searchFactory = pickFunction(service, [
    'buildLexicalIndex',
    'lexicalIndex',
    'searchIndex',
    'procedureSearch',
    'search',
  ]);
  assert.equal(
    typeof searchFactory,
    'function',
    `已安装服务必须暴露枚举检索构造器（buildLexicalIndex/lexicalIndex/searchIndex），
     否则 85,000+ 手术标题检索无法在 DSH 运行时使用`,
  );
  const builtIndex = searchFactory(PROCEDURE_DOCS);
  assert.ok(builtIndex && typeof builtIndex.search === 'function', '检索构造器必须返回带 search(query) 的索引');
  const hits = builtIndex.search('laparoscopic appendectomy');
  assert.ok(Array.isArray(hits) && hits.length >= 2, '自然语言查询必须返回候选条目');
  assert.equal(hits[0].id, EXPECTED_TOP_PROCEDURE, '查询必须把最匹配的枚举条目排在首位');
  assert.ok(typeof hits[0].score === 'number' && Number.isFinite(hits[0].score), '候选必须带分数');
  assert.ok(hits[0].score >= hits[1].score, '候选必须按分数降序');
  assert.ok(String(hits[0].text || '').toLowerCase().includes('appendectomy'), '候选必须保留枚举描述');
  const noHits = builtIndex.search('zzzz nonexistent procedure');
  assert.equal(noHits.length, 0, '无匹配时必须返回空候选');
  assert.equal(
    builtIndex.search('laparoscopic appendectomy')[0].id,
    hits[0].id,
    '同一查询的检索结果必须确定',
  );
}

/** 真实 Agent 回合：核对机制实际改变了模型收到的上下文，并驱动真实工具执行。 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(typeof runTask === 'function', '需要真实 runTask');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `插件必须通过 ctx.provide('${SERVICE_KEY}') 暴露已安装服务`);

  const controlPrompt = '请确认当前是否已经收到任何工具观察结果。';
  const observed = {};

  // 阶段一（对照）：服务未被调用时，模型请求不得出现注入标记
  const control = await runTask({
    prompt: controlPrompt,
    responses: ['尚未收到工具观察结果。'],
    async before(agent) {
      const definitions = ctx.tools.definitions(agent);
      const shell = pickShellTool(definitions, assert);
      observed.shellName = shell.name;
      observed.shellAcceptsCommand = true;
      assert.ok(
        shell.parameters.properties.description || shell.parameters.properties.command,
        '命令工具必须声明可执行参数 schema',
      );

      const assembled = await ctx.systemPrompt.assemble({});
      const registered = joinedPromptText(assembled);
      observed.prefixedBefore = prefixed(assembled.sections, SECTION_PREFIX).length +
        prefixed(assembled.contexts, SECTION_PREFIX).length;
      assert.ok(observed.prefixedBefore >= 2, '已安装插件必须同时注册带前缀的 section 与 context');
      assert.ok(!registered.includes(TOOL_MARKER), '注入前注册内容不得包含工具标记');
    },
    async after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合必须产生模型请求');
      const first = requestText(requests[0]);
      assert.ok(!first.includes(TOOL_MARKER), '未调用服务时模型请求不得包含工具观察标记');
      assert.ok(!first.includes(RADIO_MARKER), '未调用服务时模型请求不得包含影像观察标记');

      const userEvents = (Array.isArray(events) ? events : []).filter((event) => event?.type === 'user/message');
      assert.ok(userEvents.length >= 1, '真实会话必须记录用户输入事件');
      const withPrompt = userEvents.filter((event) => eventText(event).includes(controlPrompt));
      assert.equal(withPrompt.length, 1, '同一条用户输入不得在会话事件中重复写入');
      const kind = withPrompt[0]?.data?.source?.kind;
      assert.notEqual(kind, 'runtime-context', '真实用户输入不得被宿主标记为 runtime-context');
      const realInputs = userEvents.filter((event) => event?.data?.source?.kind !== 'runtime-context');
      assert.ok(realInputs.length >= 1, '必须保留真实用户输入，不能被宿主上下文压掉');
    },
  });
  assert.ok(control && Array.isArray(control.requests), 'runTask 必须返回 requests');

  // 阶段二（处理）：真实服务注入观察/知识边界/检索结果，核对模型实际收到的上下文与工具执行
  const taskPrompt = '请复述会话上下文中的工具观察结果，运行一条命令确认工具可用，然后总结。';
  const result = await runTask({
    prompt: taskPrompt,
    responses: [
      { tool: observed.shellName, arguments: { description: '确认上下文注入后的工具执行', command: 'printf "MIRA-BASH-OK"' } },
      '已读取注入的工具观察结果，并确认工具可用。',
    ],
    async before(agent) {
      const definitions = ctx.tools.definitions(agent);
      const shell = pickShellTool(definitions, assert);
      assert.equal(shell.name, observed.shellName, '同一 Profile 内工具集必须稳定');

      // 机制 1：工具结果回灌（对话消息 + 两次工具观察，按顺序）
      service.appendMessage('user', USER_MARKER);
      service.appendToolResult('LabRequest', { marker: TOOL_MARKER, wbc: 13.6, unit: 'K/uL' });
      service.appendToolResult('RadiologyRequest', RADIO_MARKER);
      observed.assembled = service.assembleContext();
      assert.ok(observed.assembled.includes(TOOL_MARKER), '注入后上下文必须包含工具观察');

      // 机制 2：知识边界——未记录信息返回固定答复，后验结论不进入可回答知识
      const knowledgeFactory = pickFunction(service, ['boundedKnowledge', 'createBoundedKnowledge', 'knowledge']);
      assert.equal(typeof knowledgeFactory, 'function', '服务必须暴露知识边界构造器');
      const built = knowledgeFactory(HPI_TEXT);
      const knowledge = typeof built === 'function' ? { answer: built } : built;
      const recorded = knowledge.answer('How long have you had the cough?');
      assert.equal(recorded.grounded, true, 'HPI 记录的症状必须可回答');
      const refused = knowledge.answer('What is the final diagnosis?');
      assert.equal(refused.grounded, false, '诊断结论不得作为已知事实回答');
      for (const posterior of POSTERIOR_VALUES) {
        assert.ok(!String(refused.answer).includes(posterior), `拒绝答复不得泄露后验信息：${posterior}`);
      }
      observed.refusal = String(refused.answer);
      service.appendMessage('patient', observed.refusal);

      // 机制 3：枚举检索——自然语言查询得到的候选进入本轮上下文
      const searchFactory = pickFunction(service, ['buildLexicalIndex', 'lexicalIndex', 'searchIndex', 'procedureSearch', 'search']);
      assert.equal(typeof searchFactory, 'function', '服务必须暴露枚举检索构造器');
      const index = searchFactory(PROCEDURE_DOCS);
      const hits = index.search('laparoscopic appendectomy');
      assert.ok(hits.length >= 1, '自然语言查询必须返回候选');
      assert.equal(hits[0].id, EXPECTED_TOP_PROCEDURE, '检索必须把最匹配的手术条目排在首位');
      observed.retrievalLine = `procedure-candidate ${hits[0].id} ${hits[0].text} score=${hits[0].score}`;
      service.appendMessage('procedure-search', observed.retrievalLine);
    },
    async after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 2, '真实工具调用必须产生第二次模型请求');
      const first = requestText(requests[0]);

      // 机制 1：观测结果真实进入第一轮模型请求，且单个请求内只出现一次
      assert.ok(first.includes(USER_MARKER), '对话消息必须进入模型请求');
      assert.ok(first.includes(TOOL_MARKER), '结构化工具观察必须进入模型请求');
      assert.ok(first.includes(RADIO_MARKER), '影像观察必须进入模型请求');
      assert.equal(occurrences(first, TOOL_MARKER), 1, '单个请求内工具观察不得重复注入');
      const orderedMarkers = [USER_MARKER, TOOL_MARKER, RADIO_MARKER].map((marker) => first.indexOf(marker));
      assert.ok(orderedMarkers[0] < orderedMarkers[1] && orderedMarkers[1] < orderedMarkers[2], '模型请求内的顺序必须与追加顺序一致');

      // 宿主物化：注册条目的真实文本必须出现在模型可见请求中
      const assembled = await ctx.systemPrompt.assemble({});
      const registeredSections = prefixed(assembled.sections, SECTION_PREFIX);
      const registeredContexts = prefixed(assembled.contexts, SECTION_PREFIX);
      assert.ok(registeredSections.length >= 1, '必须注册带前缀的 prompt section');
      assert.ok(registeredContexts.length >= 1, '必须注册带前缀的 prompt context');
      assert.ok(registeredContexts.some((entry) => entry.text.includes(TOOL_MARKER)), '注册 context 必须包含工具观察');
      const allModelText = requests.map(requestText).join('\n');
      for (const entry of registeredSections) {
        assert.ok(allModelText.includes(entry.text), `注册的 section 文本必须真实到达模型：${entry.name}`);
      }
      for (const entry of registeredContexts) {
        assert.ok(allModelText.includes(entry.text), `注册的 context 文本必须真实到达模型：${entry.name}`);
      }

      // 机制 2：知识边界结果进入上下文，后验结论没有出现在模型可见文本中
      assert.ok(allModelText.includes(observed.refusal), '患者侧固定答复必须进入模型请求');
      for (const posterior of POSTERIOR_VALUES) {
        assert.ok(!allModelText.includes(posterior), `后验信息不得出现在模型可见文本：${posterior}`);
      }

      // 机制 3：检索候选进入上下文
      assert.ok(allModelText.includes(observed.retrievalLine), '枚举检索候选必须进入模型请求');
      assert.ok(first.includes(observed.retrievalLine), '检索候选必须在本轮首次请求中可见');

      // 真实工具往返：工具调用被执行或明确拒绝，结果都必须回灌进下一轮模型请求
      const calls = (Array.isArray(events) ? events : []).filter((event) => event?.type === 'tool/call');
      const results = (Array.isArray(events) ? events : []).filter((event) => event?.type === 'tool/result');
      assert.ok(calls.length >= 1, '真实回合必须产生工具调用事件');
      assert.equal(calls[0].data?.name ?? calls[0].data?.tool ?? calls[0].data?.call?.name, observed.shellName, '工具调用必须是已声明的命令工具');
      assert.ok(results.length >= 1, '真实回合必须产生工具结果事件');
      const toolResultText = rawEventText(results[0]);
      const second = requestText(requests[1]);
      assert.ok(second.length > 0, '工具调用后必须产生第二次模型请求');
      const resultStrings = stringsIn(results[0].data).filter((value) => value.trim().length >= 8);
      assert.ok(resultStrings.length > 0, '工具结果事件必须携带真实文本');
      assert.ok(
        resultStrings.some((value) => second.includes(value.slice(0, 120))),
        `工具结果文本必须回灌到下一轮模型请求：${resultStrings.slice(0, 3).join(' | ').slice(0, 300)}`,
      );
      if (toolResultText.includes('MIRA-BASH-OK')) {
        assert.ok(second.includes('MIRA-BASH-OK'), '工具 stdout 必须回灌到下一轮模型请求');
      } else {
        observed.toolDenied = toolResultText.slice(0, 200);
      }

      const assistants = (Array.isArray(events) ? events : []).filter((event) => event?.type === 'assistant/message');
      assert.ok(assistants.length >= 1, '真实会话必须记录 assistant 消息事件');
      assert.ok(
        assistants.some((event) => eventText(event).includes('已读取注入的工具观察结果')),
        '确定性模型响应必须写入会话事件',
      );
    },
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask 必须返回 requests');
}