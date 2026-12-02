// 独立准入检查（本轮独立编写，不复用插件自测，不导入插件纯函数）。
// 只通过真实 DSH ctx 提供的宿主服务，验证已安装插件在真实 Profile 中的实际行为：
//  A. 编排服务是否真的注册并可被宿主读取（buildChain/execute/记忆/topK）；
//  B. prompt 上下文是否真的进入 systemPrompt 装配结果（模型可见的编排说明）；
//  C. RAG top-k、图选择、工具选择是否真的决定动作序列（且随输入变化）；
//  D. 记忆命中是否真的复用同一条链；execute 是否按顺序执行并串联中间结果；
//  E. 边界输入是否按契约失败；
//  F. 集成：在真实 Agent 回合中，计划选出的工具确实是真实可调用工具，
//     计划决定驱动真实 tool/call 与 tool/result 回流，输出以 tool 消息进入后续模型请求，
//     且记忆跨调用点保持。
//
// 修复依据（上轮 integration 失败）：after 中引用了未定义的 toolRoleTexts，
// 导致真实 bash 回合已成功、工具标记已回流后检查自身 ReferenceError。
// 本轮补齐 messageTexts/toolRoleTexts 两个真实消息正文抽取辅助函数：
//  - messageTexts 明确接收“单条消息对象”，按 content 文本块抽取；
//  - toolRoleTexts 明确接收“一次真实模型请求”，抽取其中 role='tool' 的消息正文。
// 该绑定不是检查专用全局变量，也不由插件提供；只读取 requests[].messages 的真实契约。

const SERVICE = 'edTgtOrchestratorService';
const CONTEXT = 'edTgtOrchestrator-chain';
const MARKER = 'ed-tgt-plan-HG';
const TOOL_COMMAND = `echo ${MARKER}`;

const graph = (id, description) => ({ id, description });

// 从单条真实消息对象抽取文本块正文。
// user/message 的正文在 event.data.content；assistant/message 的正文在 event.data.message.content；
// 模型请求 messages[] 的正文同样在 message.content（文本块数组或字符串）。
export function messageTexts(message) {
  if (!message || typeof message !== 'object') return [];
  if (typeof message.content === 'string') return [message.content];
  if (!Array.isArray(message.content)) return [];
  const texts = [];
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
  }
  return texts;
}

// 从一次真实模型请求抽取 role='tool' 的消息正文（工具结果回流给模型的通道）。
// 单独成函数是为了让“只看所选请求的 tool 消息”这一断言可读且不被伪造成整段 JSON。
export function toolRoleTexts(request) {
  const texts = [];
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  for (const message of messages) {
    if (!message || message.role !== 'tool') continue;
    texts.push(...messageTexts(message));
  }
  return texts;
}

// 从请求的消息数组抽取全部文本块（用于内核 prompt 上下文出现次数计数）。
function textBlocksOf(messages) {
  const texts = [];
  for (const message of messages) {
    if (!message || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    }
  }
  return texts;
}

function eventJson(event) {
  try {
    return JSON.stringify(event && event.data);
  } catch {
    return '';
  }
}

function parseToolCallArguments(raw) {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw && typeof raw === 'object' ? raw : null;
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'harness role 必须是 orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 必须存在');

  // A. 真实宿主 ctx 是否能读到插件注册的编排服务。
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `真实 ctx 必须注册 ${SERVICE}`);
  assert.equal(typeof svc.buildChain, 'function', 'service.buildChain 必须存在');
  assert.equal(typeof svc.execute, 'function', 'service.execute 必须存在');
  assert.equal(typeof svc.memorySize, 'function', 'service.memorySize 必须存在');
  assert.equal(typeof svc.clearMemory, 'function', 'service.clearMemory 必须存在');
  assert.equal(svc.topK, 5, 'paper 声明默认 top-k=5，未注入配置时应为 5');

  // B. prompt 上下文真的进入 systemPrompt 装配结果，且只注册一次。
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembled.contexts), 'systemPrompt.assemble 必须返回 contexts');
  const chainContexts = assembled.contexts.filter((entry) => entry && entry.name === CONTEXT);
  assert.equal(chainContexts.length, 1, `prompt 上下文 ${CONTEXT} 必须恰好注册一次`);
  const contextText = String(chainContexts[0].text);
  assert.ok(contextText.includes('buildChain(taskName, input)'), '上下文必须告诉模型 buildChain(taskName, input)');
  assert.ok(contextText.includes('execute(chain, toolImpls)'), '上下文必须告诉模型 execute(chain, toolImpls)');
  assert.ok(contextText.includes('EMKG/DCDG/HG'), '上下文必须声明图集合');
  assert.ok(contextText.includes(`top-${svc.topK}`), '上下文必须声明实际 topK');

  svc.clearMemory();
  assert.equal(svc.memorySize(), 0, 'clearMemory 后记忆必须为空');

  // C1. RAG top-k：7 个知识块只能取 k=5，且相似度最高者排第一。
  const retrieval = svc.buildChain('triage audit kb', {}, {
    knowledgeBase: [
      { id: 'exact', text: 'triage audit kb' },
      { id: 'd1', text: 'lorem ipsum dolor sit amet' },
      { id: 'd2', text: 'consectetur adipiscing elit sed do' },
      { id: 'd3', text: 'eiusmod tempor incididunt ut labore' },
      { id: 'd4', text: 'et dolore magna aliqua ut enim' },
      { id: 'd5', text: 'ad minim veniam quis nostrud' },
      { id: 'd6', text: 'exercitation ullamco laboris nisi' },
    ],
    graphLibrary: [graph('HG', 'hybrid graph')],
    toolLibrary: [{ id: 'EchoTool', description: 'echo tool' }],
  });
  assert.equal(retrieval.reused, false, '新任务不得被当成记忆命中');
  assert.equal(retrieval.retrieved.length, svc.topK, 'RAG 必须恰好取 top-k 个知识块');
  assert.equal(retrieval.retrieved[0].id, 'exact', '与任务名完全匹配的知识块必须排第一');
  for (let i = 1; i < retrieval.retrieved.length; i += 1) {
    assert.ok(
      retrieval.retrieved[i - 1].score >= retrieval.retrieved[i].score,
      '检索结果必须按相似度非递增排序',
    );
  }
  assert.equal(retrieval.chain.actions.length, 3, '执行链必须固定为三步');
  assert.deepEqual(
    retrieval.chain.actions.map((action) => action.toolName),
    ['dataMapping', 'graphRetrieval', 'EchoTool'],
    '执行链必须是 dataMapping -> graphRetrieval -> 选中工具',
  );
  assert.deepEqual(retrieval.chain.actions[0].input, { task: 'triage audit kb', payload: {} }, 'dataMapping 输入必须携带任务与 payload');
  assert.deepEqual(retrieval.chain.actions[1].input, { graph: 'HG', task: 'triage audit kb' }, 'graphRetrieval 输入必须携带选中图');
  assert.deepEqual(retrieval.chain.actions[2].input, { task: 'triage audit kb', graph: 'HG' }, '下游工具输入必须携带任务与图');
  assert.deepEqual(
    retrieval.chain.actions.map((action) => action.output),
    [null, null, null],
    '计划阶段不能预填执行输出',
  );

  // C2. 图/工具选择对输入敏感：triage 走 HG + LightGBM。
  const triageInput = { age: 57, vitalSigns: { oxygenSaturation: 90 } };
  const triage = svc.buildChain('emergency triage', triageInput, {
    knowledgeBase: [
      { id: 'triage-kb', text: 'emergency triage' },
      { id: 'med-kb', text: 'medication recommendation prescription safety' },
    ],
    graphLibrary: [
      graph('EMKG', 'authoritative clinical clinical guideline knowledge'),
      graph('DCDG', 'dynamic longitudinal patient trajectory records'),
      graph('HG', 'hybrid emergency triage vital signs dynamic data'),
    ],
    toolLibrary: [
      { id: 'LightGBM', description: 'tabular triage severity classifier' },
      { id: 'MLP', description: 'dense drug pair interaction embedding' },
    ],
  });
  assert.equal(triage.reused, false);
  assert.equal(triage.chain.graph, 'HG', 'triage 任务必须选中急诊混合图 HG');
  assert.equal(triage.chain.actions[2].toolName, 'LightGBM', 'triage 任务必须选中 LightGBM 工具');
  assert.equal(triage.retrieved.length, 2, '知识块少于 k 时只能返回实际数量');
  assert.equal(svc.memorySize(), 2, '每个新任务写入一条记忆');

  // C3. 同一服务内换任务，选择结果随之改变（EMKG + MLP）。
  const med = svc.buildChain('medication recommendation', { age: 70 }, {
    knowledgeBase: [{ id: 'med-kb', text: 'medication recommendation prescription safety' }],
    graphLibrary: [
      graph('EMKG', 'medication recommendation guideline safety'),
      graph('DCDG', 'dynamic patient encounter records'),
      graph('HG', 'hybrid graph'),
    ],
    toolLibrary: [
      { id: 'MLP', description: 'medication recommendation multi class probability distribution' },
      { id: 'LightGBM', description: 'tabular triage severity classifier' },
    ],
  });
  assert.equal(med.reused, false);
  assert.equal(med.chain.graph, 'EMKG', 'medication recommendation 任务必须选中 EMKG');
  assert.equal(med.chain.actions[2].toolName, 'MLP', 'medication recommendation 任务必须选中 MLP');
  assert.ok(med.chain.graph !== triage.chain.graph, '不同任务必须得到不同图');
  assert.ok(med.chain.actions[2].toolName !== triage.chain.actions[2].toolName, '不同任务必须得到不同工具');

  // C4. 同类任务词序/描述差异也会改变图选择（HG vs DCDG）。
  const detectHybrid = svc.buildChain('drug interaction detection', { pair: ['clopidogrel', 'omeprazole'] }, {
    knowledgeBase: [{ id: 'pair-kb', text: 'drug pair interaction risk' }],
    graphLibrary: [
      graph('EMKG', 'guideline authority'),
      graph('DCDG', 'clinical records'),
      graph('HG', 'drug interaction detection hybrid graph'),
    ],
    toolLibrary: [{ id: 'MLP', description: 'drug pair interaction embedding classifier' }],
  });
  assert.equal(detectHybrid.chain.graph, 'HG');
  const detectDynamic = svc.buildChain('drug interaction detection dynamic', { pair: ['clopidogrel', 'omeprazole'] }, {
    knowledgeBase: [{ id: 'pair-kb', text: 'drug pair interaction risk' }],
    graphLibrary: [
      graph('EMKG', 'guideline authority'),
      graph('HG', 'hybrid guideline knowledge'),
      graph('DCDG', 'dynamic drug interaction detection records'),
    ],
    toolLibrary: [{ id: 'MLP', description: 'drug pair interaction embedding classifier' }],
  });
  assert.equal(detectDynamic.chain.graph, 'DCDG');
  assert.ok(detectDynamic.chain.graph !== detectHybrid.chain.graph, '任务上下文差异必须改变图选择');

  // C5. 图/工具选择器可被替换（paper 声明的 LLM 适配器注入点）。
  const injected = svc.buildChain('custom selector task', { value: 1 }, {
    knowledgeBase: [{ id: 'k1', text: 'custom selector' }],
    graphLibrary: [graph('HG', 'hybrid graph')],
    toolLibrary: [{ id: 'IgnoredTool', description: 'ignored' }],
    graphSelector: () => ({ id: 'EMKG' }),
    toolSelector: (_taskContext, graphId) => ({ id: `custom-${graphId}` }),
  });
  assert.equal(injected.chain.graph, 'EMKG', '注入的 graphSelector 必须决定图');
  assert.equal(injected.chain.actions[2].toolName, 'custom-EMKG', '注入的 toolSelector 必须决定工具');

  // D1. 记忆命中：同名任务（大小写/标点归一化后相同）复用同一条链，忽略新输入。
  const beforeReuseSize = svc.memorySize();
  const reused = svc.buildChain('EMERGENCY triage!', { age: 99 }, {
    knowledgeBase: [],
    graphLibrary: [graph('EMKG', 'authoritative clinical guideline knowledge')],
    toolLibrary: [{ id: 'OtherTool', description: 'other' }],
  });
  assert.equal(reused.reused, true, '同名任务必须命中记忆');
  assert.equal(reused.chain, triage.chain, '记忆命中必须返回同一条链对象');
  assert.equal(reused.chain.graph, 'HG', '记忆命中不得被新图库改写计划');
  assert.equal(reused.chain.actions[2].toolName, 'LightGBM', '记忆命中不得被新工具库改写计划');
  assert.equal(svc.memorySize(), beforeReuseSize, '记忆命中不得新增记忆条目');

  // D2. execute 按顺序执行，把每步输出作为 previous 传给下一步，并记录 trace/result。
  const seen = [];
  let firstOut = null;
  let secondOut = null;
  let finalOut = null;
  const executed = await svc.execute(triage.chain, {
    dataMapping: (actionInput) => {
      seen.push('dataMapping');
      assert.equal(actionInput.previous, null, '第一个动作的 previous 必须为 null');
      assert.deepEqual(actionInput.payload, triageInput, '第一个动作必须收到真实 payload');
      firstOut = { mapped: actionInput.payload, normalized: true };
      return firstOut;
    },
    graphRetrieval: (actionInput) => {
      seen.push('graphRetrieval');
      assert.deepEqual(actionInput.previous, firstOut, '第二个动作必须收到第一个动作的输出');
      secondOut = { graph: actionInput.graph, nodes: 3 };
      return secondOut;
    },
    LightGBM: (actionInput) => {
      seen.push('LightGBM');
      assert.deepEqual(actionInput.previous, secondOut, '第三个动作必须收到第二个动作的输出');
      finalOut = { severity: 2, graph: actionInput.graph };
      return finalOut;
    },
  });
  assert.deepEqual(seen, ['dataMapping', 'graphRetrieval', 'LightGBM'], 'execute 必须按链顺序执行');
  assert.equal(executed.graph, 'HG', 'execute 结果必须保留图标识');
  assert.equal(executed.trace.length, 3, 'trace 必须覆盖全部动作');
  assert.deepEqual(executed.trace.map((step) => step.toolName), ['dataMapping', 'graphRetrieval', 'LightGBM']);
  assert.deepEqual(executed.trace[1].input, triage.chain.actions[1].input, 'trace 必须记录动作原始输入');
  assert.deepEqual(executed.trace[0].output, firstOut, 'trace 必须记录每步输出');
  assert.deepEqual(executed.result, finalOut, 'result 必须是最后一个动作的输出');

  // E. 边界输入必须按契约失败。
  assert.throws(() => svc.buildChain('', {}), /taskName must be a non-empty string/);
  assert.throws(() => svc.buildChain('emergency triage', null), /input is required/);
  assert.throws(
    () => svc.buildChain('brand new task', {}),
    /graphLibrary must be a non-empty array/,
    '空图库必须失败而不是静默产链',
  );
  assert.throws(
    () => svc.buildChain('malformed kb task', {}, { knowledgeBase: [{ id: 'no-text' }], graphLibrary: [graph('HG', 'hybrid')], toolLibrary: [{ id: 't', description: 't' }] }),
    /knowledgeBase\[0\] must have a text string/,
    '知识块缺 text 必须失败',
  );
  await assert.rejects(
    () => svc.execute({ graph: 'HG', actions: [{ toolName: 'missingTool', input: {} }] }, {}),
    /missing tool implementation: missingTool/,
    '缺工具实现必须失败',
  );
  await assert.rejects(
    () => svc.execute({ graph: 'HG', actions: [{ toolName: 'boom', input: {} }] }, { boom: () => { throw new Error('tool impl exploded'); } }),
    /tool impl exploded/,
    '工具实现抛错必须向上传播',
  );
  await assert.rejects(() => svc.execute(null, {}), /chain with actions array is required/);
  assert.equal(svc.memorySize(), 6, '失败调用不得写入记忆；每条新任务恰好一条');

  return {
    service: SERVICE,
    context: CONTEXT,
    topK: svc.topK,
    plans: {
      triage: { graph: triage.chain.graph, tool: triage.chain.actions[2].toolName },
      medication: { graph: med.chain.graph, tool: med.chain.actions[2].toolName },
    },
  };
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'harness role 必须是 orchestration');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 必须存在');
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.buildChain === 'function', `集成阶段必须能读到 ${SERVICE}`);

  const TASK = 'integration triage planning';
  const planHolder = { plan: null, med: null };

  const result = await runTask({
    prompt:
      `Use the task-graph-tool orchestrator to plan "${TASK}", then prove the plan by calling the ` +
      `selected downstream tool once. The selected tool is bash: run \`${TOOL_COMMAND}\`.`,
    before: async (agent) => {
      // 真实宿主工具定义：计划选出的工具必须真实存在于本回合的工具表。
      const definitions = await ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实 Profile 必须返回工具定义数组');
      const names = definitions.map((definition) => definition.name);
      assert.ok(names.includes('bash'), '真实 Profile 必须暴露 bash 工具');
      const bashDefinition = definitions.find((definition) => definition.name === 'bash');
      assert.ok(bashDefinition && bashDefinition.parameters, 'bash 必须带 JSON schema 参数');
      assert.ok(bashDefinition.parameters.properties && bashDefinition.parameters.properties.command, 'bash schema 必须声明 command');
      assert.ok(bashDefinition.parameters.properties.description, 'bash schema 必须声明 description');
      const required = bashDefinition.parameters.required;
      assert.ok(Array.isArray(required), 'bash schema 必填名必须在顶层 required 数组');
      assert.ok(required.includes('command'), 'bash 的 command 必须是必填参数');
      assert.ok(required.includes('description'), 'bash 的 description 必须是必填参数');

      // 真实编排服务：计划在此刻由插件产生（memory 未命中），并锁定图/工具。
      const plan = svc.buildChain(TASK, { age: 61, vitalSigns: { oxygenSaturation: 89 } }, {
        knowledgeBase: [
          { id: 'triage-kb', text: 'emergency triage' },
          { id: 'med-kb', text: 'medication recommendation prescription safety' },
        ],
        graphLibrary: [
          graph('EMKG', 'authoritative clinical guideline knowledge'),
          graph('DCDG', 'dynamic longitudinal patient trajectory records'),
          graph('HG', 'hybrid emergency triage vital signs dynamic data'),
        ],
        toolLibrary: [{ id: 'bash', description: 'execute a shell command' }],
      });
      assert.equal(plan.reused, false, '集成任务首次规划不得命中记忆');
      assert.equal(plan.chain.graph, 'HG', '集成任务必须选中 HG');
      assert.equal(plan.chain.actions[2].toolName, 'bash', '计划第三动作必须是真实 bash 工具');
      assert.ok(names.includes(plan.chain.actions[2].toolName), '计划选出的工具必须在真实工具表中');
      planHolder.plan = plan;

      // 同一真实服务、不同任务：图选择随输入变化（记忆按任务名分键）。
      const another = svc.buildChain('integration medication recommendation', { age: 54 }, {
        knowledgeBase: [{ id: 'med-kb', text: 'medication recommendation prescription safety' }],
        graphLibrary: [
          graph('EMKG', 'medication recommendation guideline safety'),
          graph('DCDG', 'dynamic patient records'),
          graph('HG', 'hybrid graph'),
        ],
        toolLibrary: [{ id: 'bash', description: 'execute a shell command' }],
      });
      assert.equal(another.chain.graph, 'EMKG', '第二个任务必须选中 EMKG');
      assert.ok(another.chain.graph !== plan.chain.graph, '不同任务的计划必须不同');
      planHolder.med = another;
    },
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'Prove the plan-selected action executes inside the real agent turn',
          command: TOOL_COMMAND,
        },
      },
      'Plan-driven tool execution finished.',
    ],
    after: async (_agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 2, '真实回合必须至少发起两次模型请求（工具调用前后）');
      for (const request of requests) assert.ok(Array.isArray(request.messages), 'requests[].messages 必须是真实消息数组');

      // 编排 prompt 上下文必须真实进入首次模型请求，且只出现一次。
      const firstTexts = textBlocksOf(requests[0].messages);
      const promptHits = firstTexts.filter((text) => text.includes('Task-Graph-Tool orchestration is available via')).length;
      assert.equal(promptHits, 1, '编排 prompt 上下文必须真实出现且只出现一次');
      const firstText = firstTexts.join('\n');
      assert.ok(firstText.includes('buildChain(taskName, input)'), '模型必须看到 buildChain 用法');
      assert.ok(firstText.includes(`top-${svc.topK}`), '模型必须看到实际 topK');

      // 计划决定的工具调用必须真实发生，并且结果回流给模型。
      const toolCalls = events.filter((event) => event && event.type === 'tool/call');
      assert.equal(toolCalls.length, 1, '真实回合必须恰好发生一次计划选定的工具调用');
      const call = toolCalls[0].data;
      assert.equal(call.name, 'bash', '真实 tool/call 必须是 bash');
      const callArguments = parseToolCallArguments(call.arguments);
      assert.ok(callArguments, '真实 tool/call 参数必须可解析');
      assert.equal(String(callArguments.command).trim(), TOOL_COMMAND, '真实 tool/call 必须携带计划标记命令，而不是只回显在模型请求里');
      assert.ok(typeof call.callId === 'string' && call.callId.length > 0, '真实 tool/call 必须带 callId');

      const toolResults = events.filter((event) => event && event.type === 'tool/result');
      assert.ok(toolResults.length >= 1, '真实工具调用必须产生 tool/result');
      const resultEvent = toolResults.find((event) => eventJson(event).includes(MARKER));
      assert.ok(resultEvent, '真实 tool/result 必须包含计划标记（bash 实际执行的 stdout）');
      const toolMessage = resultEvent.data.message;
      assert.ok(toolMessage && typeof toolMessage === 'object', 'tool/result 的 data.message 必须是完整工具消息');
      assert.equal(toolMessage.role, 'tool', '工具结果消息的 role 必须是 tool');
      assert.equal(toolMessage.isError, false, '真实 bash 成功执行，结果不得是工具基础设施错误');
      assert.equal(toolMessage.toolCallId, call.callId, 'tool/result 必须按 tool/call 的 callId 关联');
      assert.ok(
        messageTexts(toolMessage).some((text) => text.includes(MARKER)),
        '工具结果消息正文必须包含 bash 实际输出',
      );

      // 关键：计划标记必须经真实 bash 执行，并以 tool 消息出现在后续模型请求中。
      const finalRequest = requests[requests.length - 1];
      const finalToolTexts = toolRoleTexts(finalRequest);
      assert.ok(
        finalToolTexts.some((text) => text.includes(MARKER)),
        '计划工具的真实输出必须以 role=tool 消息回流到后续模型请求',
      );
      assert.ok(
        !toolRoleTexts(requests[0]).some((text) => text.includes(MARKER)),
        '工具执行前的模型请求不得已包含该工具输出（排除预填/伪造）',
      );

      assert.ok(events.some((event) => event && event.type === 'turn/end'), '真实回合必须正常结束');

      // 记忆跨调用点保持：同一真实服务实例仍然复用刚才的计划。
      const cached = svc.buildChain(TASK, {});
      assert.equal(cached.reused, true, '真实回合后同任务必须命中记忆');
      assert.equal(cached.chain, planHolder.plan.chain, '记忆必须返回回合前生成的那条链');
      assert.equal(cached.chain.graph, 'HG', '记忆中的计划图必须保持不变');
      assert.ok(svc.memorySize() >= 2, '真实服务至少保留两个任务的计划');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 必须返回真实 requests/events');
  assert.ok(result.requests.length >= 2, 'runTask 结果必须包含真实模型请求');
  return {
    task: TASK,
    marker: MARKER,
    plan: planHolder.plan && {
      graph: planHolder.plan.chain.graph,
      actions: planHolder.plan.chain.actions.map((action) => action.toolName),
    },
  };
}