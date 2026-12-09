/**
 * 独立验收（冻结）：scBaseCount / SRAgent 的 supervisor-worker 层级编排扩展。
 *
 * 论文依据（bioRxiv 2025.02.27.640494）：
 * - 2.2 节：SRAgent 是围绕 LLM 与 SRA 专用工具的层级 agentic workflow（LangGraph），supervisor 把工作拆成
 *   find-datasets / metadata / tissue_ontology / entrez 等子 Agent，子 Agent 再调用下层 Agent；子 Agent 与工具
 *   异步并行，且只有每个 Agent 的最终结果回传 supervisor（降低单 Agent 的任务复杂度与 token）。
 * - Methods 5.1：为遵守 NCBI 速率限制，任务每 1-5 分钟触发、每次处理 3-5 个数据集、峰值 300 个/小时。
 *
 * 控制流程判定：论文中“谁做哪个子任务、哪些子任务可并行、哪些现在不能发”由 supervisor 的编排决定直接
 * 决定实际执行。本 Entry 声明为“扩展式编排服务，不替换 AgentFactory / 原生 Agent 回合”：控制算法以确定性
 * 服务（planTasks / routeTask / scheduleBatch / aggregateResults / rate-limit gate）暴露，并把带前缀的
 * 编排 section 注册进 systemPrompt，由 supervisor Agent 回合真正携带并执行。因此本检查不要求 Loop 替换，
 * 但要求：(a) 真实宿主上下文中的服务与 section 由插件真实注册；(b) 每项核心机制随输入状态产生可观测、
 * 可独立验算的输出变化（含反例）；(c) 真实 DSH Profile 的完整 Agent 回合中，服务给出的批次/节流决策
 * 真的被携带进模型输入，并按该决策执行真实工具调用与结果回写，不同真实状态产生不同执行。
 *
 * 相对旧冻结模块（repair-30/9f95c363a00fcbde50deebef）修正并说明依据：
 * 1) 旧模块“窗口滚动后应重新放行”的夹具 windowStart=limits.windowMs、now=limits.windowMs 自相矛盾：
 *    此刻距窗口起点为 0ms、计数已满，按任何合理的累计窗口语义都应拒绝，上一轮实际失败正是该断言
 *    （见 pending-check-context/07246f57081e857c3d5da29a-wave60.json）。现改为 windowStart=0、now=windowMs，
 *    并补充 boundary-1ms 仍拒绝、小时预算滚动两个边界，均与 Methods 5.1 的窗口/小时预算独立推导一致。
 * 2) 旧模块“负中间输出计数被拒绝”一条用错误文本描述（实为反例断言），保留断言。
 * 3) 集成回合的 bash 调用参数改为按真实工具定义（properties + 顶层 required）核对，不在顶层调用
 *    ctx.tools.definitions() 猜测 Agent 可见工具；中间输出计数改为按真实 tool/result 正文行数统计，
 *    不再预设常量；节流回合增加“被节流子任务从未真实执行”的反例核对。
 */
const SECTION_SUFFIX = ':routing';
const SERVICE_SUFFIX = ':orchestrator';
const HOUR_MS = 3600000;
const FINAL_MARKER = 'scbc-final:';
const INTERMEDIATE_MARKER = 'intermediate:';

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** 只读取所选请求的 messages[].content 文本块，不递归收集整个请求对象。 */
function requestText(requests) {
  const out = [];
  for (const request of requests) {
    if (!request || !Array.isArray(request.messages)) continue;
    const lines = [];
    for (const message of request.messages) {
      const text = messageText(message && message.content);
      if (text) lines.push(text);
    }
    out.push(lines.join('\n'));
  }
  return out;
}

async function resolveOrchestrator(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  const section = sections.find((s) => s && typeof s.name === 'string' && s.name.endsWith(SECTION_SUFFIX));
  let svc;
  if (typeof ctx.reflect?.get === 'function') {
    if (section) {
      const prefix = section.name.slice(0, -SECTION_SUFFIX.length);
      svc = ctx.reflect.get(`${prefix}${SERVICE_SUFFIX}`);
    }
    if (!svc) svc = ctx.reflect.get(`scbasecount-supervisor-worker${SERVICE_SUFFIX}`);
  }
  return { assembled, section, svc };
}

function uniqueCapabilities(workers) {
  const caps = [];
  for (const w of workers) {
    for (const c of w.capabilities) if (!caps.includes(c)) caps.push(c);
  }
  return caps.sort();
}

function capabilityOwners(workers) {
  const owners = new Map();
  for (const w of workers) {
    for (const c of w.capabilities) {
      if (!owners.has(c)) owners.set(c, []);
      owners.get(c).push(w.id);
    }
  }
  return owners;
}

function perHourBudget(limits) {
  return Math.min(limits.peakPerHour, Math.floor(HOUR_MS / limits.windowMs) * limits.maxPerWindow);
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', '该 Entry 只能在 orchestration 角色下验收');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '宿主须提供真实 systemPrompt');
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', '宿主须提供真实服务注册表');

  const { section, svc } = await resolveOrchestrator(ctx);
  assert.ok(svc, '真实宿主未注册编排服务：插件未加载，或未执行 ctx.provide');
  assert.ok(section, '真实 systemPrompt 未包含带前缀的编排 section');
  assert.equal(typeof section.text, 'string', 'section 文本必须可解析');
  assert.ok(section.text.trim().length > 0, 'section 文本不得为空');
  for (const method of ['listWorkers', 'plan', 'route', 'aggregate', 'gate', 'getRun']) {
    assert.equal(typeof svc[method], 'function', `编排服务缺少 ${method}`);
  }

  const workers = svc.listWorkers();
  assert.ok(Array.isArray(workers) && workers.length >= 2, 'worker 目录应至少包含 supervisor 与一个 worker');
  const ids = new Set(workers.map((w) => w.id));
  assert.equal(ids.size, workers.length, 'worker id 必须唯一');
  const caps = uniqueCapabilities(workers);
  assert.ok(caps.length >= 2, '真实 worker 目录应声明至少两种能力，才能观察按能力路由');
  const owners = capabilityOwners(workers);

  // 1) 提示 section 必须暴露“当前 worker 目录与节流参数”，而不是静态介绍词。
  for (const w of workers) {
    assert.ok(section.text.includes(w.id), `section 应列出真实 worker ${w.id}`);
    for (const c of w.capabilities) {
      assert.ok(section.text.includes(c), `section 应列出 ${w.id} 的能力 ${c}`);
    }
  }
  const limits = svc.limits;
  assert.ok(limits && typeof limits === 'object', '服务应暴露 limits 节流参数');
  const numericTokens = new Set(section.text.split(/\D+/).filter(Boolean));
  for (const key of ['maxConcurrent', 'windowMs', 'maxPerWindow', 'peakPerHour']) {
    const value = limits[key];
    assert.ok(Number.isInteger(value) && value > 0, `limits.${key} 必须是正整数`);
    assert.ok(numericTokens.has(String(value)), `section 应暴露 ${key}=${value}`);
  }
  const budget = perHourBudget(limits);

  // 2) 能力 → worker 路由（含未声明能力反例）。
  for (const [capability, capOwners] of owners) {
    const routed = svc.route({ capability });
    assert.equal(routed.routed, true, `能力 ${capability} 应可被路由`);
    assert.ok(capOwners.includes(routed.workerId), `${capability} 不能路由到未声明该能力的 worker`);
    if (capOwners.length === 1) {
      assert.equal(routed.workerId, capOwners[0], `唯一声明 ${capability} 的 worker 应被选中`);
    }
  }
  const missing = svc.route({ capability: 'acceptance-capability-no-worker-declares' });
  assert.equal(missing.routed, false, '未声明能力必须明确不可路由');
  assert.equal(missing.workerId, null, '不可路由时不得编造 worker');

  // 3) 依赖链串行 + 独立任务并行，均受并发上限约束。
  const chainLen = Math.max(1, Math.min(3, caps.length, limits.maxPerWindow, budget));
  const chainCaps = caps.slice(0, chainLen);
  const chainSteps = chainCaps.map((c, i) => ({
    id: `c${i}`,
    capability: c,
    dependsOn: i === 0 ? [] : [`c${i - 1}`],
  }));
  const chainPlan = svc.plan({ id: 'acceptance-chain', steps: chainSteps });
  assert.equal(chainPlan.plan.taskId, 'acceptance-chain', 'plan 应保留任务身份');
  assert.equal(chainPlan.plan.subtasks.length, chainSteps.length, 'plan 应逐条展开子任务');
  assert.equal(chainPlan.schedule.perHourCap, budget, '每小时上限应由窗口参数独立推导');
  assert.equal(chainPlan.schedule.emitted, chainSteps.length, '容量内依赖链应全部可调度');
  const chainOrder = chainPlan.schedule.batches.flatMap((b) => b.items.map((i) => i.id));
  assert.deepEqual(chainOrder, chainSteps.map((s) => s.id), '依赖链必须按依赖前缀顺序调度');
  for (const batch of chainPlan.schedule.batches) {
    assert.ok(batch.items.length <= limits.maxConcurrent, '批次不得超过并发上限');
    for (const item of batch.items) {
      const step = chainSteps.find((s) => s.id === item.id);
      assert.equal(item.workerId, svc.route({ capability: step.capability }).workerId,
        `子任务 ${item.id} 的调度 worker 必须来自按能力路由`);
    }
  }
  const replay = svc.plan({ id: 'acceptance-chain', steps: chainSteps });
  assert.deepEqual(replay.schedule.batches, chainPlan.schedule.batches, '同一真实服务状态的计划必须确定');

  const parallelCount = Math.max(1, Math.min(limits.maxConcurrent, limits.maxPerWindow, budget));
  const parallelSteps = Array.from({ length: parallelCount }, (_, i) => ({
    id: `p${i}`,
    capability: chainCaps[i % chainCaps.length],
  }));
  const parallel = svc.plan({ id: 'acceptance-parallel', steps: parallelSteps });
  assert.equal(parallel.schedule.batches.length, 1, '不超过并发/窗口上限的独立任务应合成一个批次');
  assert.equal(parallel.schedule.batches[0].items.length, parallelCount, '独立任务应并行填满可用并发');
  assert.equal(parallel.schedule.emitted, parallelCount);
  assert.equal(parallel.schedule.throttled, 0, '容量足够时不应无端节流');

  // 4) 节流：超过窗口容量时只调度当前窗口预算，其余记为 deferred。
  const total = limits.maxPerWindow * 2 + 1;
  const manySteps = Array.from({ length: total }, (_, i) => ({ id: `m${i}`, capability: chainCaps[i % chainCaps.length] }));
  const throttledPlan = svc.plan({ id: 'acceptance-throttle', steps: manySteps });
  const expectedEmitted = Math.min(total, limits.maxPerWindow, budget);
  assert.ok(expectedEmitted < total, '夹具必须超出窗口容量，才能观察节流');
  assert.equal(throttledPlan.schedule.emitted, expectedEmitted, `窗口/小时容量下可调度数应为 ${expectedEmitted}`);
  assert.equal(throttledPlan.schedule.throttled, total - expectedEmitted, '节流数必须为超出部分');
  assert.equal(throttledPlan.schedule.deferred.length, total - expectedEmitted, 'deferred 必须逐项列出');
  assert.equal(throttledPlan.schedule.batches.flatMap((b) => b.items).length, expectedEmitted,
    '批次条目总数必须等于实际调度数');
  assert.ok(throttledPlan.schedule.batches.every((b) => b.items.length <= limits.maxConcurrent),
    '节流后也不得突破并发上限');
  const scheduledIds = new Set(throttledPlan.schedule.batches.flatMap((b) => b.items.map((i) => i.id)));
  for (const id of throttledPlan.schedule.deferred) {
    assert.ok(!scheduledIds.has(id), `被节流的 ${id} 不得同时出现在可执行批次中`);
  }
  assert.equal(scheduledIds.size + throttledPlan.schedule.deferred.length, total, '调度与节流必须覆盖全部子任务');

  // 5) 聚合：只回传最终结果，中间输出只计数不回传。
  const aggregated = svc.aggregate([
    { id: 'b', workerId: 'worker-b', output: 'final-b', intermediateOutputs: 2, intermediateText: 'must-not-leak' },
    { id: 'a', workerId: 'worker-a', output: 'final-a', intermediateOutputs: 1 },
  ]);
  assert.equal(aggregated.count, 2, '聚合条目数应为最终结果数');
  assert.deepEqual(aggregated.finals.map((f) => f.id), ['a', 'b'], '最终结果应确定性排序');
  assert.equal(aggregated.suppressedIntermediateOutputs, 3, '被抑制的中间输出应准确累加');
  assert.ok(!JSON.stringify(aggregated).includes('must-not-leak'), '中间输出正文不得回传 supervisor');
  let negativeRejected = false;
  try {
    svc.aggregate([{ id: 'x', workerId: 'w', intermediateOutputs: -1 }]);
  } catch (error) {
    negativeRejected = error instanceof TypeError;
  }
  assert.ok(negativeRejected, '负数的中间输出计数必须被拒绝');

  // 6) 速率闸门：累计窗口、窗口滚动重放、小时预算与非法状态。
  let state = { windowStart: 0, windowCount: 0, hourStart: 0, hourCount: 0 };
  let allowed = 0;
  let denied = null;
  for (let i = 0; i < limits.maxPerWindow + 1; i++) {
    const decision = svc.gate(state, 0);
    if (decision.allowed) {
      allowed++;
      state = decision.state;
    } else {
      denied = decision;
    }
  }
  assert.equal(allowed, limits.maxPerWindow, '同一窗口内允许数必须等于 maxPerWindow');
  assert.ok(denied && denied.allowed === false, '超过窗口上限后必须拒绝');
  assert.equal(denied.retryAfterMs, limits.windowMs, '拒绝时的等待必须等于窗口剩余时间');
  assert.equal(denied.state.windowCount, limits.maxPerWindow, '被拒绝的调用不得推进窗口计数');

  const beforeBoundary = svc.gate(
    { windowStart: 0, windowCount: limits.maxPerWindow, hourStart: 0, hourCount: 0 },
    limits.windowMs - 1,
  );
  assert.equal(beforeBoundary.allowed, false, '窗口边界前 1ms 仍须拒绝');
  assert.equal(beforeBoundary.retryAfterMs, 1, '拒绝等待必须精确到 1ms');
  const rollover = svc.gate(
    { windowStart: 0, windowCount: limits.maxPerWindow, hourStart: 0, hourCount: 0 },
    limits.windowMs,
  );
  assert.equal(rollover.allowed, true, '一个完整窗口过去后应重新放行');
  assert.equal(rollover.state.windowCount, 1, '滚动后计数应从本次调用重新开始');
  assert.equal(rollover.state.windowStart, limits.windowMs, '滚动后窗口起点应为本次调用时刻');

  const hourBound = svc.gate(
    { windowStart: 1000, windowCount: 0, hourStart: 0, hourCount: limits.peakPerHour },
    1000,
  );
  assert.equal(hourBound.allowed, false, '达到每小时峰值后必须拒绝');
  assert.equal(hourBound.retryAfterMs, HOUR_MS - 1000, '小时拒绝等待必须等于小时预算剩余时间');
  assert.equal(hourBound.state.hourCount, limits.peakPerHour, '拒绝时不得为小时计数放行');
  const hourRollover = svc.gate(
    { windowStart: HOUR_MS, windowCount: 0, hourStart: 0, hourCount: limits.peakPerHour },
    HOUR_MS,
  );
  assert.equal(hourRollover.allowed, true, '一个小时过去后应重新放行');
  assert.equal(hourRollover.state.hourCount, 1, '小时滚动后计数应从本次调用重新开始');

  let gateRejected = false;
  try {
    svc.gate({}, 0);
  } catch (error) {
    gateRejected = error instanceof TypeError;
  }
  assert.ok(gateRejected, '缺少窗口状态的闸门输入必须被拒绝');
  let cycleRejected = false;
  try {
    svc.plan({
      id: 'cycle',
      steps: [
        { id: 'x', capability: chainCaps[0], dependsOn: ['y'] },
        { id: 'y', capability: chainCaps[0], dependsOn: ['x'] },
      ],
    });
  } catch (error) {
    cycleRejected = error instanceof TypeError;
  }
  assert.ok(cycleRejected, '依赖环必须被拒绝，而不是生成调度');

  // 7) 运行登记：计划可回读，未知 runId 不伪造。
  assert.equal(typeof chainPlan.runId, 'string');
  const stored = svc.getRun(chainPlan.runId);
  assert.ok(stored && stored.plan && stored.plan.taskId === 'acceptance-chain');
  assert.equal(svc.getRun('acceptance-unknown-run'), null);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', '该 Entry 只能在 orchestration 角色下验收');
  const { section, svc } = await resolveOrchestrator(ctx);
  assert.ok(svc, '真实 Profile 未注册编排服务');
  assert.ok(section, '真实 systemPrompt 未包含编排 section');

  const limits = svc.limits;
  const workers = svc.listWorkers();
  const caps = uniqueCapabilities(workers);
  const budget = perHourBudget(limits);
  const workerLine = section.text.split('\n').find((line) => line.trim().startsWith('- '));
  assert.ok(workerLine, '编排 section 应包含可核对的 worker 目录行');

  const bashArgument = (token, id) => ({
    command: `printf '${FINAL_MARKER}${token}\\n${INTERMEDIATE_MARKER}${id}\\n'`,
    description: `执行编排子任务 ${id}（${token}）`,
  });

  const collectToolResults = (events) => {
    const byCall = new Map();
    for (const event of events) {
      if (event && event.type === 'tool/result' && event.data && event.data.message) {
        byCall.set(event.data.message.toolCallId, {
          text: messageText(event.data.message.content),
          isError: event.data.message.isError === true,
        });
      }
    }
    return byCall;
  };

  const assistantTexts = (events) => events
    .filter((e) => e && e.type === 'assistant/message' && e.data && e.data.message)
    .map((e) => messageText(e.data.message.content));

  // ---------- 回合一：依赖链计划（真实服务状态 → 真实执行） ----------
  const chainLen = Math.max(1, Math.min(3, caps.length, limits.maxPerWindow, budget));
  const chainCaps = caps.slice(0, chainLen);
  const chainSteps = chainCaps.map((c, i) => ({
    id: `t${i}`,
    capability: c,
    dependsOn: i === 0 ? [] : [`t${i - 1}`],
  }));
  const planned = svc.plan({ id: 'sra-curation', steps: chainSteps });
  const batches = planned.schedule.batches.map((b) => b.items.map((i) => `${i.id}@${i.workerId}`));
  const order = planned.schedule.batches.flatMap((b) => b.items);
  assert.equal(order.length, chainSteps.length, '依赖链应完整进入真实回合，而不是被截断');
  assert.equal(planned.schedule.throttled, 0, '容量内的依赖链不应被节流');

  const directive = `批次计划=${JSON.stringify(batches)}`;
  const limitsLine = `节流参数: maxConcurrent=${limits.maxConcurrent}, maxPerWindow=${limits.maxPerWindow}/${limits.windowMs}ms, perHourCap=${planned.schedule.perHourCap}`;
  const prompt = [
    '你在 supervisor-worker 编排服务给出的批次计划内执行 SRA 元数据整理。',
    directive,
    limitsLine,
    '严格按批次顺序，每个子任务执行一次真实 bash 命令；命令输出包含 scbc-final 与 intermediate 行。',
    '所有子任务完成后，最终答复写成 "编排聚合: <最终结果列表>; suppressed=<被抑制中间输出数>; batches=<批次数>"，且不回传 intermediate 行。',
  ].join('\n');
  const finalReport = `编排聚合: ${order.map((i) => `${i.id}@${i.workerId}`).join(' | ')}; suppressed=${order.length}; batches=${batches.length}`;
  const responses = order.map((item) => ({
    tool: 'bash',
    arguments: bashArgument(`${item.id}@${item.workerId}`, item.id),
  })).concat([finalReport]);

  let replayTokens = null;
  const first = await runTask({
    prompt,
    responses,
    before: async (agent) => {
      assert.ok(agent && agent.session, 'before 必须拿到真实完整 Agent（含 session）');
      assert.ok(agent.session.header && typeof agent.session.header.cwd === 'string' && agent.session.header.cwd.length > 0,
        '真实会话必须带工作目录');
      const definitions = await ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实 Agent 的工具目录不应为空');
      const definition = definitions.find((d) => d && d.name === 'bash');
      assert.ok(definition, '真实 Agent 必须可见 bash 工具，编排批次才能被真实执行');
      const parameters = definition.parameters;
      assert.ok(parameters && parameters.type === 'object', 'bash 参数必须是 JSON Schema 对象');
      assert.ok(parameters.properties && parameters.properties.command, 'bash 应声明 command');
      assert.ok(parameters.properties.description, 'bash 应声明 description');
      assert.ok(Array.isArray(parameters.required) && parameters.required.includes('command'),
        'bash 的 command 必须在顶层 required 中');
      assert.ok(parameters.required.includes('description'), 'bash 的 description 必须在顶层 required 中');
      const replay = svc.plan({ id: 'sra-curation', steps: chainSteps });
      assert.deepEqual(replay.schedule.batches, planned.schedule.batches, '回合内真实服务计划必须与检查一致');
      replayTokens = replay.schedule.batches.flatMap((b) => b.items).map((i) => `${i.id}@${i.workerId}`);
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合必须产生模型请求');
      assert.ok(requests.length <= responses.length, '真实回合的模型请求数不得超出确定性响应预算（不得超发）');

      const texts = requestText(requests);
      assert.ok(texts.some((t) => t.includes(directive)), '真实模型请求必须携带由服务计划生成的任务输入');
      assert.ok(texts.some((t) => t.includes(workerLine.trim())), '真实模型请求必须携带编排 section 的 worker 目录');
      assert.ok(texts.some((t) => t.includes(limitsLine)), '真实模型请求必须携带服务当前节流参数');

      const bashCalls = events.filter((e) => e && e.type === 'tool/call' && e.data && e.data.name === 'bash');
      assert.equal(bashCalls.length, order.length, '真实 bash 调用数必须等于服务调度的子任务数');
      const results = collectToolResults(events);
      bashCalls.forEach((call, index) => {
        const args = JSON.parse(call.data.arguments);
        assert.ok(typeof args.command === 'string' && args.command.includes(`${order[index].id}@${order[index].workerId}`),
          `第 ${index + 1} 次真实调用应执行调度项 ${order[index].id}`);
        assert.ok(typeof args.description === 'string' && args.description.length > 0, 'bash 调用必须带 description');
        const result = results.get(call.data.callId);
        assert.ok(result, '每次真实调用都应有 tool/result');
        assert.equal(result.isError, false, '编排执行不应产生工具错误');
        assert.ok(result.text.includes(`${FINAL_MARKER}${order[index].id}@${order[index].workerId}`),
          '真实工具输出应包含对应子任务的最终结果');
        assert.ok(!result.text.includes('[exit code: '), '成功的编排子任务不应带非零退出码');
      });

      // 用真实 tool/result 正文回写聚合：中间输出只计数，不回传正文。
      const aggregated = svc.aggregate(order.map((item) => {
        const call = bashCalls.find((c) => {
          const args = JSON.parse(c.data.arguments);
          return args.command.includes(`${item.id}@${item.workerId}`);
        });
        const result = results.get(call.data.callId);
        const intermediateOutputs = result.text.split('\n')
          .filter((line) => line.trim().startsWith(INTERMEDIATE_MARKER)).length;
        return { id: item.id, workerId: item.workerId, output: `${item.id}@${item.workerId}`, intermediateOutputs };
      }));
      assert.equal(aggregated.count, order.length, '聚合条目数应为真实子任务数');
      assert.equal(aggregated.suppressedIntermediateOutputs, order.length,
        '每个真实子任务的中间输出都应被抑制并计数');
      assert.ok(!JSON.stringify(aggregated).includes(INTERMEDIATE_MARKER), '聚合结果不得包含中间输出正文');

      const finals = assistantTexts(events);
      const finalMessage = finals[finals.length - 1] || '';
      for (const final of aggregated.finals) {
        assert.ok(finalMessage.includes(final.output), `最终答复应回传 ${final.output}`);
      }
      assert.ok(finalMessage.includes(`suppressed=${aggregated.suppressedIntermediateOutputs}`),
        '最终答复必须回写被抑制的中间输出计数');
      assert.ok(finalMessage.includes(`batches=${batches.length}`), '最终答复必须回写真实批次数');
      assert.ok(!finalMessage.includes(INTERMEDIATE_MARKER), '聚合后的最终答复不得回传中间输出正文');
      assert.deepEqual(replayTokens, order.map((i) => `${i.id}@${i.workerId}`),
        'before 中真实服务给出的调度必须与回合内实际执行顺序一致');
    },
  });
  assert.ok(first && Array.isArray(first.requests) && Array.isArray(first.events), 'runTask 必须返回真实请求与事件');

  // ---------- 回合二：超出窗口容量的真实节流状态 ----------
  const total = limits.maxPerWindow * 2 + 1;
  const manySteps = Array.from({ length: total }, (_, i) => ({ id: `q${i}`, capability: caps[i % caps.length] }));
  const throttledPlan = svc.plan({ id: 'sra-bulk', steps: manySteps });
  const expectedEmitted = Math.min(total, limits.maxPerWindow, budget);
  assert.equal(throttledPlan.schedule.emitted, expectedEmitted, '过量任务的可调度量必须等于窗口预算');
  assert.equal(throttledPlan.schedule.throttled, total - expectedEmitted, '超出窗口预算的数量必须被记为节流');
  assert.ok(throttledPlan.schedule.throttled > 0, '过量任务必须触发服务节流');
  const firstBatch = throttledPlan.schedule.batches[0].items;
  const dispatched = firstBatch.map((i) => `${i.id}@${i.workerId}`);
  const deferred = throttledPlan.schedule.deferred;
  for (const id of deferred) {
    assert.ok(!dispatched.some((d) => d.startsWith(`${id}@`)), `被节流的 ${id} 不得出现在允许批次中`);
  }
  const throttledDirective = `调度=${JSON.stringify(throttledPlan.schedule.batches.map((b) => b.items.map((i) => `${i.id}@${i.workerId}`)))}; throttled=${throttledPlan.schedule.throttled}; deferred=${deferred.join(',')}`;
  const throttledPrompt = [
    '你在 supervisor-worker 编排服务的节流状态下工作。',
    throttledDirective,
    limitsLine,
    '只执行第一个允许的批次，每个子任务执行一次真实 bash 命令；不要执行被节流的子任务。',
    '最终答复写成 "节流编排: dispatched=<本次执行数>; throttled=<被节流数>"。',
  ].join('\n');
  const throttledFinal = `节流编排: dispatched=${firstBatch.length}; throttled=${throttledPlan.schedule.throttled}`;
  const throttledResponses = firstBatch.map((item) => ({
    tool: 'bash',
    arguments: bashArgument(`${item.id}@${item.workerId}`, item.id),
  })).concat([throttledFinal]);

  const second = await runTask({
    prompt: throttledPrompt,
    responses: throttledResponses,
    before: async (agent) => {
      assert.ok(agent && agent.session && agent.session.header, 'before 必须拿到真实完整 Agent');
      const replay = svc.plan({ id: 'sra-bulk', steps: manySteps });
      assert.deepEqual(replay.schedule.batches, throttledPlan.schedule.batches, '节流调度在真实服务上必须确定');
      assert.equal(replay.schedule.throttled, throttledPlan.schedule.throttled);
      assert.deepEqual(replay.schedule.deferred, deferred);
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '节流回合必须产生模型请求');
      assert.ok(requests.length <= throttledResponses.length, '节流回合的模型请求数不得超出确定性响应预算');
      const texts = requestText(requests);
      assert.ok(texts.some((t) => t.includes(throttledDirective)), '真实模型请求必须携带节流状态');
      assert.ok(texts.some((t) => t.includes(`throttled=${throttledPlan.schedule.throttled}`)),
        '被节流的实际数量必须出现在真实模型请求中');
      assert.ok(!texts.some((t) => t.includes(prompt)),
        '不同真实服务状态必须产生不同的任务输入（不得复用非节流回合的输入）');

      const bashCalls = events.filter((e) => e && e.type === 'tool/call' && e.data && e.data.name === 'bash');
      assert.equal(bashCalls.length, firstBatch.length, '节流状态下只应执行第一个允许批次');
      const results = collectToolResults(events);
      bashCalls.forEach((call, index) => {
        const args = JSON.parse(call.data.arguments);
        assert.ok(args.command.includes(dispatched[index]), `本轮只应执行 ${dispatched[index]}`);
        for (const id of deferred) {
          assert.ok(!args.command.includes(`${FINAL_MARKER}${id}@`), `被节流的 ${id} 不得被真实执行`);
        }
        const result = results.get(call.data.callId);
        assert.ok(result, '允许批次的每次真实调用都应有 tool/result');
        assert.equal(result.isError, false, '允许批次的真实调用应成功');
        assert.ok(result.text.includes(`${FINAL_MARKER}${dispatched[index]}`), '真实工具输出应包含该子任务结果');
      });

      const finals = assistantTexts(events);
      const finalMessage = finals[finals.length - 1] || '';
      assert.ok(finalMessage.includes(`dispatched=${firstBatch.length}`), '最终答复应回写实际执行数');
      assert.ok(finalMessage.includes(`throttled=${throttledPlan.schedule.throttled}`), '最终答复应回写被节流数');
    },
  });
  assert.ok(second && Array.isArray(second.requests) && Array.isArray(second.events),
    'runTask 必须返回真实请求与事件');
}