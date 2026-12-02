// LOCKED: false
/**
 * 独立验收：SciToolKG 式工具链编排扩展（scitoolkgOrchestrator）。
 *
 * 论文依据（SciToolAgent / SciToolKG）：规划器依据查询与工具依赖图产出有序 Plan Chain，
 * 每一步的输入来自用户输入或上一步输出；执行器逐步调用工具并校验输入/输出格式，
 * 格式不匹配时返回结构化错误而不是静默跳过，最后由汇总器报告每步结果与失败项。
 * 本 Entry 声明为 orchestration 扩展（不替换 AgentFactory），因此验收聚焦：
 *   1) 真实注册的 scitoolkgOrchestrator 服务与依赖图拓扑排序；
 *   2) 查询关键词驱动的候选选择与 Plan Chain 输入来源标注；
 *   3) 逐步执行、结果前递、格式校验、失败停机与汇总；
 *   4) systemPrompt 上下文的真实注入及其在模型请求中的可见性。
 * 纯函数（topoSort/selectCandidates/...）由安装自测负责，这里不导入旧源码。
 */

/** 只读取消息 content 中的文本块，不递归收集整个对象的字符串。 */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((message) => textOf(message && message.content)).join('\n');
}

/** user/message 的事件 data 就是 UserMessage，正文在 data.content。 */
function userMessageText(event) {
  if (!event || event.type !== 'user/message' || !event.data) return '';
  return typeof event.data.content === 'string' ? event.data.content : textOf(event.data.content);
}

const X = 'runtime-check';

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(entryId, 'harness must supply the current entryId');
  assert.equal(role, 'orchestration', 'entry declares the orchestration harness role');

  const svc = ctx.reflect.get('scitoolkgOrchestrator');
  assert.ok(svc, 'source declares ctx.provide("scitoolkgOrchestrator", service); it must be readable via ctx.reflect.get');
  for (const method of ['registerTool', 'listTools', 'plan', 'execute', 'getRun']) {
    assert.equal(typeof svc[method], 'function', `service.${method} must be callable`);
  }

  // 依赖边故意逆序注册，用于证明规划顺序来自依赖图而不是注册顺序。
  const calls = [];
  const ensure = (def) => {
    if (!svc.listTools().some((tool) => tool.name === def.name)) svc.registerTool(def);
  };
  ensure({
    name: `${X}:SafetySummary`,
    inputs: ['cas'],
    outputs: ['safety'],
    requires: [`${X}:SMILESToCAS`],
    run: (input) => {
      calls.push({ tool: 'SafetySummary', input });
      return { safety: `safety:${input.cas}`, formats: ['safety'] };
    },
  });
  ensure({
    name: `${X}:SMILESToCAS`,
    inputs: ['smiles'],
    outputs: ['cas'],
    requires: [`${X}:InChIKeyToSMILES`],
    run: (input) => {
      calls.push({ tool: 'SMILESToCAS', input });
      return { cas: '77-92-9', formats: ['cas'] };
    },
  });
  ensure({
    name: `${X}:InChIKeyToSMILES`,
    inputs: ['inchikey'],
    outputs: ['smiles'],
    requires: [],
    run: (input) => {
      calls.push({ tool: 'InChIKeyToSMILES', input });
      return { smiles: 'C(C(=O)O)C(CC(=O)O)(C(=O)O)O', formats: ['smiles'] };
    },
  });
  ensure({ name: `${X}:CityWeather`, inputs: ['city'], outputs: ['forecast'], requires: [], run: () => ({ forecast: 'sunny' }) });

  const listed = svc.listTools();
  const casNode = listed.find((tool) => tool.name === `${X}:SMILESToCAS`);
  assert.ok(casNode, 'registerTool must publish the registered tool node');
  assert.deepEqual(casNode.inputs, ['smiles'], 'registered input formats are exposed');
  assert.deepEqual(casNode.outputs, ['cas'], 'registered output formats are exposed');
  assert.deepEqual(casNode.requires, [`${X}:InChIKeyToSMILES`], 'registered dependency edges are exposed');

  // ---- 规划：依赖图拓扑排序 + 输入来源标注 ----
  const full = svc.plan('convert inchikey to smiles, then smiles to cas, then safety summary');
  assert.equal(full.reason, 'ok', 'a covered query must produce an executable plan');
  assert.deepEqual(
    full.chain.map((step) => step.tool),
    [`${X}:InChIKeyToSMILES`, `${X}:SMILESToCAS`, `${X}:SafetySummary`],
    'Plan Chain must be topologically ordered by declared dependencies',
  );
  assert.deepEqual(full.chain.map((step) => step.step), [0, 1, 2], 'Plan Chain steps must be sequentially numbered');
  assert.equal(full.chain[0].inputFrom, 'user', 'the head step consumes user input');
  assert.equal(full.chain[1].inputFrom, `${X}:InChIKeyToSMILES`, 'the second step consumes the previous tool output');
  assert.equal(full.chain[2].inputFrom, `${X}:SMILESToCAS`, 'the third step consumes the previous tool output');
  assert.deepEqual(full.chain[2].expectedInput, ['cas'], 'each step carries its expected input format');
  assert.deepEqual(full.chain[2].expectedOutput, ['safety'], 'each step carries its expected output format');

  // ---- 规划：查询变化确实改变 Plan Chain ----
  const narrow = svc.plan('inchikey');
  assert.deepEqual(narrow.chain.map((step) => step.tool), [`${X}:InChIKeyToSMILES`], 'format keyword only pulls the covered tool');
  assert.ok(
    !narrow.chain.some((step) => step.tool === `${X}:CityWeather`),
    'unrelated registered tools must not enter the Plan Chain',
  );
  const none = svc.plan('nothing about this query');
  assert.equal(none.reason, 'no-candidate-tools', 'unmatched query must not invent a chain');
  assert.deepEqual(none.chain, [], 'unmatched query yields an empty chain');

  // ---- 执行：逐步调用、输出前递、汇总 ----
  // 用户输入是普通值（与插件自带 runtimeCheck 的 execute(runId, 7) 用法一致）；
  // 格式元数据只在调用方显式提供时才用于校验，不能反过来让所有标量调用都失败。
  const firstIndex = calls.length;
  const run = await svc.execute(full.runId, 'KRKNYBCHXYNGOX-UHFFFAOYSA-N');
  assert.equal(run.summary.completed, true, 'an executable chain must run from a plain user input');
  assert.equal(run.summary.total, 3, 'summary counts every planned step');
  assert.equal(run.summary.succeeded, 3, 'summary counts every success');
  assert.equal(run.summary.failed, 0, 'a successful chain reports no failures');
  assert.equal(run.records[0].tool, `${X}:InChIKeyToSMILES`, 'step 0 executed the planned tool');
  assert.equal(run.records[1].output.cas, '77-92-9', 'step 1 result is recorded');
  assert.equal(run.records[2].output.safety, 'safety:77-92-9', 'the chain output is the last step result');
  const casCall = calls.slice(firstIndex).find((call) => call.tool === 'SMILESToCAS');
  assert.ok(casCall, 'the dependent tool executor must actually run');
  assert.equal(casCall.input.smiles, 'C(C(=O)O)C(CC(=O)O)(C(=O)O)O', 'the dependent tool receives the previous tool output');
  const stored = svc.getRun(full.runId);
  assert.equal(stored.records.length, 3, 'getRun reflects the real execution records');
  assert.equal(stored.plan.reason, 'ok', 'getRun keeps the planned chain of this run');

  // ---- 反例：用户输入格式不匹配必须结构化失败且不执行任何工具 ----
  const beforeMismatch = calls.length;
  const userMismatch = svc.plan('convert inchikey to smiles, then smiles to cas, then safety summary');
  const bad = await svc.execute(userMismatch.runId, { formats: ['cas'], value: '77-92-9' });
  assert.equal(bad.summary.completed, false, 'format mismatch must not be reported as success');
  assert.equal(bad.summary.failed, 1, 'the mismatching step is reported as a failure');
  assert.match(String(bad.records[0].error), /input-format-mismatch/, 'mismatch must be a structured error');
  assert.match(String(bad.records[0].error), /inchikey/, 'the structured error names the missing format');
  assert.equal(calls.length, beforeMismatch, 'a mismatching head step must not execute any tool');

  // ---- 反例：依赖环必须被拒绝而不是给出错误顺序 ----
  ensure({ name: `${X}:CycleA`, inputs: [], outputs: [], requires: [`${X}:CycleB`], run: () => 1 });
  ensure({ name: `${X}:CycleB`, inputs: [], outputs: [], requires: [`${X}:CycleA`], run: () => 1 });
  const cycle = svc.plan('cyclea');
  assert.equal(cycle.reason, 'dependency-cycle', 'a dependency cycle must be reported, not silently ordered');
  assert.deepEqual(cycle.chain, [], 'a dependency cycle yields no executable chain');
  assert.equal(cycle.cycles.length, 1, 'the cycle is reported');

  // ---- 反例：重复注册与未知 runId ----
  assert.throws(
    () => svc.registerTool({ name: `${X}:SMILESToCAS`, inputs: [], outputs: [], run: () => 1 }),
    /already registered/,
    'duplicate tool registration must be rejected',
  );
  await assert.rejects(() => svc.execute('no-such-run-id', 1), /unknown runId/, 'unknown runId must be rejected');

  // ---- 反例：工具抛错时停机并汇总，而不是继续后续步骤 ----
  ensure({ name: `${X}:BoomTool`, inputs: ['raw'], outputs: ['x'], requires: [], run: () => { throw new Error('kaboom'); } });
  ensure({ name: `${X}:AfterBoom`, inputs: ['x'], outputs: ['y'], requires: [`${X}:BoomTool`], run: () => 'continued' });
  const boomPlan = svc.plan('boomtool');
  const boom = await svc.execute(boomPlan.runId, { formats: ['raw'], value: 'v' });
  assert.equal(boom.summary.completed, false, 'a failing tool must not produce a completed summary');
  assert.equal(boom.records.length, 1, 'execution must stop at the failing step');
  assert.equal(boom.summary.failures[0].tool, `${X}:BoomTool`, 'the summary names the failing tool');
  assert.match(String(boom.records[0].error), /kaboom/, 'the tool error is preserved in the record');

  // ---- 提示上下文：真实 assemble 可见声明中的规划协议 ----
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
  const protocol = contexts.find((entry) => entry.name === 'scitoolkg-plan-chain');
  assert.ok(protocol, 'apply must register the scitoolkg-plan-chain prompt context');
  assert.ok(
    protocol.text.includes('scitoolkgOrchestrator.plan'),
    'the injected context must describe the real plan entry point',
  );
  assert.ok(
    protocol.text.includes('scitoolkgOrchestrator.execute'),
    'the injected context must describe the real execute entry point',
  );

  // ---- 核心机制：跨步格式不匹配（上一步输出 ≠ 下一步输入）必须结构化失败 ----
  // 论文 §5 的失败案例正是“没有识别输出/输入不匹配”。当前仅校验用户输入一步，
  // 依赖步直接采用下游声明的 inputs 作为“已提供格式”，因此这类不匹配会被静默执行。
  ensure({ name: `${X}:StepA`, inputs: ['raw'], outputs: ['smiles'], requires: [], run: () => ({ smiles: 'CCO', formats: ['smiles'] }) });
  ensure({ name: `${X}:StepB`, inputs: ['cas'], outputs: ['report'], requires: [`${X}:StepA`], run: () => ({ report: 'ran-with-incompatible-input' }) });
  const crossPlan = svc.plan('stepa then stepb');
  assert.equal(crossPlan.reason, 'ok', 'the two-step chain must be planned');
  const cross = await svc.execute(crossPlan.runId, { formats: ['raw'], value: 'sample' });
  assert.equal(
    cross.summary.completed,
    false,
    'step B declares input "cas" while step A outputs "smiles": this format mismatch must return a structured error, not run',
  );
  assert.equal(cross.records.length, 1, 'the incompatible step must not execute');
  assert.match(
    String(cross.records[1] && cross.records[1].error),
    /input-format-mismatch/,
    'cross-step mismatch must be reported as input-format-mismatch',
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(entryId, 'harness must supply the current entryId');
  assert.equal(role, 'orchestration', 'entry declares the orchestration harness role');

  const svc = ctx.reflect.get('scitoolkgOrchestrator');
  assert.ok(svc, 'the live profile must publish scitoolkgOrchestrator');

  const calls = [];
  const tools = [
    {
      name: 'InChIKeyToSMILES',
      inputs: ['inchikey'],
      outputs: ['smiles'],
      requires: [],
      run: (input) => {
        calls.push({ tool: 'InChIKeyToSMILES', input });
        return { smiles: 'C(C(=O)O)C(CC(=O)O)(C(=O)O)O', formats: ['smiles'] };
      },
    },
    {
      name: 'SMILESToCAS',
      inputs: ['smiles'],
      outputs: ['cas'],
      requires: ['InChIKeyToSMILES'],
      run: (input) => {
        calls.push({ tool: 'SMILESToCAS', input });
        return { cas: '77-92-9', formats: ['cas'] };
      },
    },
    {
      name: 'SafetySummary',
      inputs: ['cas'],
      outputs: ['safety'],
      requires: ['SMILESToCAS'],
      run: (input) => {
        calls.push({ tool: 'SafetySummary', input });
        return { safety: `operator safety summary for ${input.cas}`, formats: ['safety'] };
      },
    },
  ];
  for (const def of tools) {
    if (!svc.listTools().some((tool) => tool.name === def.name)) svc.registerTool(def);
  }
  assert.equal(
    svc.listTools().filter((tool) => ['InChIKeyToSMILES', 'SMILESToCAS', 'SafetySummary'].includes(tool.name)).length,
    3,
    'the registered graph must be live in the fresh profile',
  );

  const prompt =
    '按 scitoolkg 协议处理：给定 inchikey KRKNYBCHXYNGOX-UHFFFAOYSA-N，先 inchikey 转 smiles，再 smiles 转 cas，最后输出 safety summary，并汇报执行汇总。';
  const answer =
    'scitoolkg 规划链：InChIKeyToSMILES → SMILESToCAS → SafetySummary；汇总 succeeded=3, failed=0。';

  let plan = null;
  let seenRequests = [];
  let seenEvents = [];
  let visibleTools = [];
  let agentSeen = null;

  await runTask({
    prompt,
    responses: [answer],
    before(agent) {
      agentSeen = agent || null;
      plan = svc.plan(prompt);
    },
    after(agent, { requests, events }) {
      if (!agentSeen && agent) agentSeen = agent;
      seenRequests = Array.isArray(requests) ? requests : [];
      seenEvents = Array.isArray(events) ? events : [];
      visibleTools = ctx.tools.definitions().map((def) => String(def && def.name));
    },
  });

  assert.ok(agentSeen, 'runTask must expose the real agent to before/after');
  assert.ok(plan, 'before(agent) must have planned through the real service');
  assert.equal(plan.reason, 'ok', 'the task prompt must select a covered tool chain');
  assert.deepEqual(
    plan.chain.map((step) => step.tool),
    ['InChIKeyToSMILES', 'SMILESToCAS', 'SafetySummary'],
    'the real task prompt drives a dependency-ordered plan',
  );

  // after 阶段：真实服务执行该计划，确认规划结果确实驱动逐步执行。
  const execution = await svc.execute(plan.runId, 'KRKNYBCHXYNGOX-UHFFFAOYSA-N');
  assert.equal(execution.summary.completed, true, 'the planned chain must execute to completion');
  assert.equal(execution.summary.succeeded, 3, 'all three planned steps execute');
  assert.equal(calls.length, 3, 'the real tool executors ran exactly once per step');
  assert.equal(
    calls[2].input.cas,
    '77-92-9',
    'the dependent step consumed the previous step output inside the live profile',
  );
  assert.match(String(calls[2].tool), /SafetySummary/, 'the last planned step is the one executed last');

  // 真实模型请求中必须能看到插件注入的规划协议（上下文机制实际生效）。
  assert.ok(seenRequests.length > 0, 'the agent turn must produce real model requests');
  const protocolVisible = seenRequests.some((request) => {
    const text = requestText(request);
    return text.includes('scitoolkgOrchestrator.plan') && text.includes('scitoolkgOrchestrator.execute');
  });
  assert.ok(
    protocolVisible,
    'the scitoolkg plan/execute protocol must reach the real model request messages',
  );
  const contextEvent = seenEvents.find(
    (event) => event && event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context',
  );
  assert.ok(contextEvent, 'the prompt context must be delivered as a runtime-context user message');
  assert.ok(
    userMessageText(contextEvent).includes('scitoolkgOrchestrator.plan'),
    'the durable runtime-context message must carry the scitoolkg protocol text',
  );

  // 真实驱动入口：主 Agent 只有通过模型可见工具才能按协议调用该服务。
  // 当前只有 systemPrompt 段落而没有工具绑定，模型无法真正调用 plan/execute。
  assert.ok(
    visibleTools.some((name) => /scitoolkg|orchestrat/i.test(name)),
    `no model-visible tool exposes scitoolkgOrchestrator; the prompt tells the model to call plan/execute but visible tools are: ${visibleTools.join(', ')}`,
  );
}