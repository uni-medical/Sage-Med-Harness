// LOCKED: false
// 独立验收：追加式结构化记忆（contextMemory 扩展）。
// 只调用当前 Profile 中真实安装的插件服务与真实 DSH 宿主服务，不导入自测或旧源码纯函数。

const SERVICE_NAME = 'autoba-structured-memory:memory';
const SECTION_NAME = 'autoba-structured-memory:history';
const CONTEXT_NAME = 'autoba-structured-memory:history-context';
const HEADER = 'Accumulated analysis history';

/** 只读取消息 content 中的文本块；不递归收集整个请求对象的字符串。 */
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** 拼接所选请求 messages[].content 的文本块。 */
function modelText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  const parts = [];
  for (const message of request.messages) {
    parts.push(textOfContent(message && message.content));
  }
  return parts.join('\n\n');
}

function lastRequestText(result) {
  const requests = Array.isArray(result && result.requests) ? result.requests : [];
  if (requests.length === 0) return {count: 0, text: ''};
  return {count: requests.length, text: modelText(requests[requests.length - 1])};
}

const PLAN_TEXT = [
  'You provided input in the format "file path: file description" in a list:',
  '- /data/SRR1374921.fastq.gz: single-end mouse RNA-seq reads, LoGlu group',
  '',
  'Your overarching goal is: find differentially expressed genes between LoGlu and HiGlu',
  '',
  'Your plan involves the following tasks:',
  '1. trim adapters with Trimmomatic',
  '2. align reads with HISAT2',
].join('\n');

const STEP_ONE = {
  task: 'trim adapters with Trimmomatic',
  code: 'trimmomatic SE -phred33 /data/integration-A.fastq.gz /data/integration-A.trimmed.fastq.gz',
  outcome: 'exit 0',
};
const STEP_TWO = {
  task: 'align reads with HISAT2 to mm39',
  code: 'hisat2 --rna-strandness R -x /ref/mm39 -U /data/integration-A.trimmed.fastq.gz -S /data/integration-A.sam',
  outcome: 'exit 0',
};

/**
 * 真实宿主行为验收（独立 Profile）。
 * 断言：服务注册、空历史不注入、规划与步骤追加后真实提示组装变化、
 * 追加顺序、去重查询、校验失败不破坏状态、清空后恢复空状态。
 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory', '此 Entry 必须以 contextMemory 角色接入');
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt 必须存在');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'ctx.systemPrompt.assemble 必须是真实宿主服务');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `真实 Profile 必须注册服务 ${SERVICE_NAME}（插件 apply 未执行或未 provide）`);
  for (const method of ['setPlanning', 'recordStep', 'hasTask', 'size', 'render', 'clear']) {
    assert.equal(typeof service[method], 'function', `服务缺少方法 ${method}`);
  }

  service.clear();
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  const emptySection = emptyAssembly.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(emptySection, `真实提示组装必须包含插件段落 ${SECTION_NAME}`);
  assert.equal(emptySection.text.trim(), '', '空历史时该段落不应产生任何历史文本');

  assert.throws(() => service.recordStep({task: '   ', code: 'echo ok', outcome: 'exit 0'}), TypeError);
  assert.throws(() => service.recordStep({task: 'trim', code: '', outcome: 'exit 0'}), TypeError);
  assert.throws(() => service.setPlanning('   '), TypeError);
  assert.equal(service.size(), 0, '校验失败的追加不得改变历史状态');

  service.setPlanning(PLAN_TEXT);
  const first = service.recordStep(STEP_ONE);
  assert.equal(first.task, STEP_ONE.task, 'recordStep 必须返回真实条目');
  assert.equal(service.size(), 1);

  let assembled = await ctx.systemPrompt.assemble({});
  let section = assembled.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(section && section.text.length > 0, '记录后历史段落必须有内容');
  assert.ok(section.text.includes('/data/SRR1374921.fastq.gz: single-end mouse RNA-seq reads, LoGlu group'),
    '组装后的历史必须包含规划阶段记录的数据列表');
  assert.ok(section.text.includes('find differentially expressed genes between LoGlu and HiGlu'),
    '组装后的历史必须包含规划阶段的全局目标');
  assert.ok(section.text.includes('2. align reads with HISAT2'),
    '组装后的历史必须包含规划阶段的任务计划');
  assert.ok(section.text.includes(STEP_ONE.code), '组装后的历史必须包含已执行步骤生成的代码');
  assert.ok(section.text.includes('Execution outcome: exit 0'), '组装后的历史必须包含执行结果');

  const contextEntry = assembled.contexts.find((c) => c.name === CONTEXT_NAME);
  assert.ok(contextEntry, `真实提示组装必须包含插件上下文 ${CONTEXT_NAME}`);
  assert.ok(contextEntry.text.includes(STEP_ONE.code),
    '上下文档位必须与段落一致地携带同一条历史记录');

  assert.equal(service.hasTask(STEP_ONE.task), true, '已记录的步骤必须可被识别为已完成');
  assert.equal(service.hasTask(STEP_TWO.task), false, '计划中但未执行的步骤不得被误判为已完成');

  service.recordStep(STEP_TWO);
  assert.equal(service.size(), 2);
  assembled = await ctx.systemPrompt.assemble({});
  section = assembled.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(section.text.includes(STEP_ONE.code), '追加第二步后第一步记录必须保留（追加式）');
  assert.ok(section.text.includes(STEP_TWO.code), '追加第二步后新记录必须进入组装结果');
  assert.ok(section.text.indexOf(STEP_ONE.code) < section.text.indexOf(STEP_TWO.code),
    '历史必须按追加顺序渲染');
  assert.equal(service.hasTask(STEP_TWO.task), true);

  const before = section.text;
  service.clear();
  assembled = await ctx.systemPrompt.assemble({});
  section = assembled.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(section, '清空后段落注册必须仍然存在');
  assert.equal(section.text.trim(), '', '清空历史后不得残留任何旧记录');
  assert.notEqual(before.trim(), '', '先前组装必须确实包含记录（反例对照）');
  assert.equal(service.hasTask(STEP_ONE.task), false, '清空后不得再报告旧任务已完成');
}

/**
 * 真实 Agent 回合验收（另一个全新 Profile）。
 * 通过 before(agent) 用真实服务写入任务输入，检查模型实际收到的上下文
 * 随历史从“无”到“规划+步骤一”再到“步骤二”的变化，并核对真实会话事件。
 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', '集成检查必须获得真实 runTask');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.recordStep === 'function',
    `真实 Profile 必须注册服务 ${SERVICE_NAME}`);
  service.clear();

  service.clear();
  const turn1 = await runTask({
    prompt: '开始执行分析计划。',
    responses: ['当前没有历史记录。'],
  });
  const request1 = lastRequestText(turn1);
  assert.ok(request1.count >= 1, '真实 Agent 回合必须产生模型请求');
  assert.ok(request1.text.includes('开始执行分析计划。'), '模型请求必须包含真实用户输入');
  assert.ok(!request1.text.includes(HEADER), '历史为空时不得向模型注入历史标题');
  assert.ok(!request1.text.includes(STEP_ONE.code), '历史为空时不得向模型注入步骤代码');

  let seenAgent = null;
  const turn2 = await runTask({
    prompt: '记录规划并执行第一步。',
    responses: ['第一步已完成，并已追加到历史。'],
    before(agent) {
      seenAgent = agent;
      service.setPlanning(PLAN_TEXT);
      service.recordStep(STEP_ONE);
    },
    after(agent) {
      assert.ok(agent, 'after 必须收到真实 Agent');
      assert.equal(agent, seenAgent, 'before 与 after 必须对应同一个真实 Agent');
    },
  });
  const request2 = lastRequestText(turn2);
  assert.ok(request2.count >= 1);
  assert.ok(request2.text.includes(HEADER), '写入规划与步骤后模型请求必须包含历史标题');
  assert.ok(request2.text.includes('/data/SRR1374921.fastq.gz: single-end mouse RNA-seq reads, LoGlu group'),
    '模型请求必须包含历史中的数据列表');
  assert.ok(request2.text.includes('find differentially expressed genes between LoGlu and HiGlu'),
    '模型请求必须包含历史中的全局目标');
  assert.ok(request2.text.includes(STEP_ONE.code), '模型请求必须包含已执行步骤的代码');
  assert.ok(request2.text.includes('Execution outcome: exit 0'), '模型请求必须包含步骤执行结果');
  assert.equal(service.hasTask(STEP_ONE.task), true, '真实服务状态必须记录步骤一已完成');
  assert.equal(service.hasTask(STEP_TWO.task), false, '步骤二尚未执行，不得标记为已完成');

  const turn3 = await runTask({
    prompt: '继续执行第二步。',
    responses: ['第二步已完成，并已追加到历史。'],
    before() {
      service.recordStep(STEP_TWO);
    },
  });
  const request3 = lastRequestText(turn3);
  assert.ok(request3.count >= 1);
  assert.ok(request3.text.includes(STEP_ONE.code), '追加步骤二后，模型请求必须保留步骤一的历史');
  assert.ok(request3.text.includes(STEP_TWO.code), '追加步骤二后，模型请求必须携带新步骤代码');
  assert.ok(request3.text.indexOf(STEP_ONE.code) < request3.text.indexOf(STEP_TWO.code),
    '模型请求中的历史必须按追加顺序出现');

  const events = Array.isArray(turn3.events) ? turn3.events : [];
  assert.ok(events.length > 0, '真实会话必须产生事件');
  const userMessages = events.filter((event) => event && event.type === 'user/message');
  assert.ok(userMessages.some((event) => textOfContent(event.data && event.data.content).includes('继续执行第二步。')),
    '真实会话必须保存本次用户输入事件');
  assert.ok(userMessages.some((event) => textOfContent(event.data && event.data.content).includes(STEP_ONE.code))
    || events.some((event) => event.type === 'user/message'
      && event.data && event.data.source && event.data.source.kind === 'runtime-context'),
  '历史必须以可持久化上下文形式进入真实会话，或由宿主作为 runtime-context 事件物化');
}