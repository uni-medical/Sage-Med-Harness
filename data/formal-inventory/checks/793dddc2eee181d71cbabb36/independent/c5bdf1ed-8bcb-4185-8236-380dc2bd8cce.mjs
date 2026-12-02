// LOCKED: false
/**
 * 独立验收（repair-07）：ggplotAgent 序贯编排扩展服务（orchestration）。
 *
 * 绑定论文 Methods 2.1/2.2 与 Fig.1 的控制流，以及“编排扩展服务”接入形态：
 * - 固定七阶段顺序；参考图决定是否进入 imageUnderstanding；
 * - 执行失败 → codeDebugging → 重新执行；执行成功 → imageChecking；
 *   视觉失败同样回到 codeDebugging；两层验证都通过才是 succeeded；
 * - maxRetries 是两层共享的有界重试预算，次数精确可数；
 * - 数据校验/计划阶段失败直接终止，不进入代码调试循环；
 * - 步数预算、缺失处理器、抛异常处理器都有确定失败语义；
 * - 真实 DSH 服务 ggplotAgentPipeline 注册到 ctx，唯一 order=40 的 prompt
 *   上下文承载“最近一次真实 create/run 的流水线状态”，该状态进入真实
 *   Agent 回合的模型可见正文，终止流水线重跑不得夺回上下文。
 *
 * 与旧检查（repair-02/a6aee7b8…）的差异（依据见 review.json）：
 * 旧检查在同一脚本里先跑完 failing 流水线，又继续 create/run 了 9 条流水线，
 * 最后却要求上下文包含 failing 的描述；按“最近一次真实 create/run”语义，
 * 此时当前状态是最后一条 budget 流水线，断言与用例输入自相矛盾。本检查改为
 * 在每条流水线真实运行结束后、在其成为“当前”的时刻装配上下文并断言，
 * 末次统一验证最新状态、旧状态不残留与终止重跑守卫；不降低任何断言。
 *
 * 不导入插件自测/源码，不构造假 ctx，只通过 ctx 暴露的真实服务与真实
 * systemPrompt.assemble 观察行为；integrationCheck 使用 runTask 的真实回合。
 */

const STAGES = ['imageUnderstanding', 'dataValidation', 'planGeneration', 'codeGeneration', 'codeExecution', 'codeDebugging', 'imageChecking'];

const ok = async () => ({ ok: true });

/** 按阶段脚本化处理器，并记录真实调用顺序。 */
function scripted(plan) {
  const calls = [];
  const errors = [];
  const handlers = {};
  for (const stage of STAGES) {
    const respond = plan[stage];
    if (typeof respond !== 'function') continue;
    handlers[stage] = async (state) => {
      calls.push(stage);
      const result = await respond(state, calls.filter((s) => s === stage).length);
      if (result && result.ok === false) errors.push({ stage, reason: result.error });
      return result;
    };
  }
  return { calls, errors, handlers };
}

function matches(regex, value) {
  return typeof value === 'string' && regex.test(value);
}

/** 只读所选请求 messages[].content 中的文本块，不递归收集整个对象的字符串。 */
function visibleText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function occurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let at = 0;
  while ((at = haystack.indexOf(needle, at)) !== -1) {
    count += 1;
    at += needle.length;
  }
  return count;
}

/** 反例：非法请求必须被拒绝（抛错或显式 ok:false），不能产出可运行状态。 */
function rejected(create, request) {
  try {
    const value = create(request);
    return Boolean(value && value.ok === false);
  } catch {
    return true;
  }
}

/** 读取真实已注册服务：优先 ctx.reflect.get(声明名)，回退到同名属性。 */
function serviceOf(ctx, key) {
  let value;
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') value = ctx.reflect.get(key);
  } catch {
    value = undefined;
  }
  if (value === undefined || value === null) value = ctx ? ctx[key] : undefined;
  return value;
}

/** 真实 systemPrompt 装配：取出本 Entry 的 prompt 上下文部分（恰好一个）。 */
async function assembledContext(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实宿主必须提供 systemPrompt.assemble');
  const result = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(result?.contexts) ? result.contexts : [];
  const own = contexts.filter((entry) => typeof entry?.name === 'string' && /ggplotAgentPipeline/.test(entry.name));
  assert.equal(own.length, 1, `必须恰好有一个 ggplotAgentPipeline 前缀的 prompt 上下文部分，实际 ${own.length}`);
  assert.equal(typeof own[0].text, 'string', 'prompt 上下文文本必须在真实装配中解析为字符串');
  if (own[0].order !== undefined) {
    assert.equal(own[0].order, 40, 'ggplotAgent 上下文必须以 order=40 装配（single order=40 prompt context）');
  }
  return { entry: own[0], text: own[0].text };
}

/** 把一次执行失败推进到终止（用于让服务记住当前流水线状态）。 */
async function runFailingPipeline(svc, maxRetries, error) {
  const state = svc.create({ prompt: '生成差异表达火山图并标注显著基因', maxRetries });
  const trace = scripted({
    dataValidation: ok,
    planGeneration: ok,
    codeGeneration: ok,
    codeExecution: async () => ({ ok: false, error }),
    codeDebugging: ok,
    imageChecking: ok,
  });
  const returned = await svc.run(state, trace.handlers);
  return { state, returned, trace };
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration', '本 Entry 的 harness 角色应是 orchestration');

  // —— 真实宿主服务接入（不是 AgentFactory）——
  const svc = serviceOf(ctx, 'ggplotAgentPipeline');
  assert.ok(svc && typeof svc === 'object', '真实 ctx 上必须注册唯一前缀服务 ggplotAgentPipeline（经 ctx.reflect.get 读取）');
  if (ctx && ctx.ggplotAgentPipeline !== undefined) {
    // 宿主把服务暴露为按上下文代理，不是同一对象引用；这里只核对代理可转发同一机制。
    assert.equal(typeof ctx.ggplotAgentPipeline.run, 'function', 'ctx.ggplotAgentPipeline 代理必须暴露同一 run 机制');
    assert.equal(typeof ctx.ggplotAgentPipeline.create, 'function', 'ctx.ggplotAgentPipeline 代理必须暴露同一 create 机制');
  }
  assert.equal(typeof svc.create, 'function', '服务必须暴露 create(request)');
  assert.equal(typeof svc.run, 'function', '服务必须暴露 run(state, handlers)');
  assert.equal(typeof svc.describe, 'function', '服务必须暴露 describe(state)');
  assert.deepEqual(svc.stages, STAGES, '服务声明的阶段必须与论文固定顺序一致');

  const prompt = ctx.systemPrompt;
  const agents = serviceOf(ctx, 'agents');
  assert.equal(typeof agents?.create, 'function', '原生 agents.create 必须仍然可用（编排服务不得替换原生 Agent 工厂）');

  // 编排扩展服务不是 AgentFactory：create() 返回流水线状态，不是 SDK Agent 句柄。
  const probe = svc.create({ prompt: '火山图' });
  assert.equal(probe.agent, undefined, '编排服务不得冒充 AgentFactory 返回 agent');
  assert.equal(probe.session, undefined, '编排服务不得返回 SDK session 句柄');
  assert.equal(probe.dispose, undefined, '编排服务不得返回 Agent 句柄的 dispose');
  assert.equal(probe.cancel, undefined, '编排服务不得返回 Agent 句柄的 cancel');

  // —— 请求校验与无参考图路径 ——
  const plain = svc.create({ prompt: '火山图' });
  assert.equal(plain.stage, 'dataValidation', '无参考图应从 dataValidation 开始，跳过 imageUnderstanding');
  assert.equal(plain.status, 'running');
  assert.deepEqual(plain.history, []);
  assert.equal(plain.maxRetries, svc.defaultMaxRetries, '未指定 maxRetries 时应采用服务默认预算');
  assert.ok(Number.isInteger(plain.maxRetries) && plain.maxRetries >= 0, '默认重试预算必须是非负整数');
  const explicit = svc.create({ prompt: '火山图', maxRetries: 2 });
  assert.equal(explicit.maxRetries, 2, '显式 maxRetries 必须生效');
  const imaged = svc.create({ prompt: '仿照参考图', referenceImage: 'ref.png' });
  assert.equal(imaged.stage, 'imageUnderstanding', '提供参考图应从 imageUnderstanding 开始');
  assert.ok(rejected(svc.create, { prompt: '   ' }), '空 prompt 必须被拒绝');
  assert.ok(rejected(svc.create, { prompt: '火山图', maxRetries: -1 }), '负数 maxRetries 必须被拒绝');
  assert.ok(rejected(svc.create, { prompt: '火山图', referenceImage: '  ' }), '空 referenceImage 必须被拒绝');
  // 被拒绝的 create() 不是“真实流水线”，不得夺走当前上下文。
  const afterReject = await assembledContext(ctx, assert);
  assert.ok(afterReject.text.includes(svc.describe(imaged)), `被拒绝的 create 不得替换当前流水线状态（期望 ${JSON.stringify(svc.describe(imaged))}，实际 ${JSON.stringify(afterReject.text)}）`);

  // —— 反例 1：执行失败循环，预算精确耗尽 ——
  const debugReasons = [];
  const failing = svc.create({ prompt: '无标题火山图', maxRetries: 2 });
  const failTrace = scripted({
    imageUnderstanding: ok,
    dataValidation: ok,
    planGeneration: ok,
    codeGeneration: ok,
    codeExecution: async (_state, nth) => ({ ok: false, error: `parse error #${nth}` }),
    codeDebugging: async (state) => {
      debugReasons.push(state.lastReason);
      return { ok: true };
    },
    imageChecking: ok,
  });
  const failReturned = await svc.run(failing, failTrace.handlers);
  assert.equal(failReturned, failing, 'run 必须推进并返回同一个状态对象');
  assert.equal(failing.status, 'failed', '执行始终失败且预算耗尽时必须 failed');
  assert.equal(failing.retries, 2, 'maxRetries=2 时重试次数必须恰为 2');
  assert.equal(failTrace.calls.filter((s) => s === 'codeExecution').length, 3, '重试 2 次意味着执行 3 次');
  assert.equal(failTrace.calls.filter((s) => s === 'codeDebugging').length, 2, '每次执行失败都应恰好进入一次调试');
  assert.deepEqual(debugReasons, ['parse error #1', 'parse error #2'], '调试阶段必须拿到上一次真实错误原因');
  assert.deepEqual(failTrace.calls, ['dataValidation', 'planGeneration', 'codeGeneration', 'codeExecution', 'codeDebugging', 'codeExecution', 'codeDebugging', 'codeExecution'], '阶段顺序必须是固定序贯流水线');
  assert.equal(failTrace.calls.includes('imageUnderstanding'), false, '无参考图时不得执行图像理解阶段');
  assert.equal(failTrace.calls.includes('imageChecking'), false, '执行未成功时不得进入图像检查');
  assert.deepEqual(failing.history.map((h) => h.kind), ['ok', 'ok', 'ok', 'executionError', 'ok', 'executionError', 'ok', 'executionError'], 'history 必须逐次记录真实分类');

  // —— 反例 2：预算为 0 时首次执行失败立即终止 ——
  const zero = await runFailingPipeline(svc, 0, 'syntax error');
  assert.equal(zero.state.status, 'failed');
  assert.equal(zero.state.retries, 0, 'maxRetries=0 不得产生任何重试');
  assert.equal(zero.trace.calls.filter((s) => s === 'codeExecution').length, 1);
  assert.equal(zero.trace.calls.filter((s) => s === 'codeDebugging').length, 0, '预算为 0 时不得进入调试循环');

  // —— 正例：执行成功后视觉失败 → 调试 → 重执行 → 视觉通过才成功 ——
  const retried = svc.create({ prompt: '图例放右侧的火山图', maxRetries: 3 });
  const visualReasons = [];
  let imageChecks = 0;
  const retryTrace = scripted({
    imageUnderstanding: ok,
    dataValidation: ok,
    planGeneration: ok,
    codeGeneration: ok,
    codeExecution: ok,
    codeDebugging: async (state) => {
      visualReasons.push(state.lastReason);
      return { ok: true };
    },
    imageChecking: async () => {
      imageChecks += 1;
      return imageChecks === 1 ? { ok: false, error: '图例缺失且颜色映射错误' } : { ok: true };
    },
  });
  await svc.run(retried, retryTrace.handlers);
  assert.equal(retried.status, 'succeeded', '两层验证最终通过时必须 succeeded');
  assert.equal(retried.retries, 1, '一次视觉失败只消耗一次重试');
  assert.deepEqual(visualReasons, ['图例缺失且颜色映射错误'], '视觉反馈必须原样交给调试阶段');
  assert.deepEqual(retryTrace.calls, ['dataValidation', 'planGeneration', 'codeGeneration', 'codeExecution', 'imageChecking', 'codeDebugging', 'codeExecution', 'imageChecking'], '视觉失败后必须重新执行再复检，不能直接成功');
  assert.equal(retried.history.at(-1).stage, 'imageChecking');
  assert.equal(retried.history.at(-1).kind, 'ok', '只有最后一次图像检查通过才终止');
  assert.equal(matches(/succeeded/, svc.describe(retried)), true, 'describe 必须反映终态');

  // 终止状态不得再次驱动处理器。
  const rerunTrace = scripted({ dataValidation: async () => { throw new Error('must not rerun'); } });
  await svc.run(retried, rerunTrace.handlers);
  assert.equal(retried.status, 'succeeded', '已终止流水线重跑必须保持终态');
  assert.equal(rerunTrace.calls.length, 0, '已终止流水线不得再次调用处理器');

  // —— 反例 3：非执行/非视觉阶段失败不进入调试循环 ——
  const stageFail = svc.create({ prompt: '缺列数据', maxRetries: 3 });
  const stageTrace = scripted({
    dataValidation: ok,
    planGeneration: async () => ({ ok: false, error: '缺少 log2FC 列' }),
    codeGeneration: ok,
    codeExecution: ok,
    codeDebugging: ok,
    imageChecking: ok,
  });
  await svc.run(stageFail, stageTrace.handlers);
  assert.equal(stageFail.status, 'failed', '计划生成失败必须终止');
  assert.equal(stageFail.retries, 0, '数据/计划阶段失败不得消耗重试预算');
  assert.equal(stageTrace.calls.includes('codeDebugging'), false, '数据/计划阶段失败不得进入代码调试循环');
  assert.equal(stageTrace.calls.includes('codeExecution'), false);
  assert.match(String(stageFail.lastReason), /log2FC/, '失败原因必须保留');

  // —— 反例 4：缺失处理器与抛异常处理器 ——
  const missing = svc.create({ prompt: '火山图' });
  await svc.run(missing, {});
  assert.equal(missing.status, 'failed');
  assert.match(String(missing.lastReason), /missing handler/i, '缺失处理器必须确定失败并指出阶段');
  assert.equal(missing.history.length, 0, '未执行处理器不得伪造 history');

  const thrown = svc.create({ prompt: '火山图', maxRetries: 0 });
  const thrownTrace = scripted({
    dataValidation: ok,
    planGeneration: ok,
    codeGeneration: ok,
    codeExecution: async () => { throw new Error('R 进程崩溃'); },
  });
  await svc.run(thrown, thrownTrace.handlers);
  assert.equal(thrown.status, 'failed');
  assert.match(String(thrown.lastReason), /R 进程崩溃/, '处理器抛异常必须作为执行失败并保留原因');
  assert.equal(thrown.history.at(-1).kind, 'executionError', '抛异常必须被归类为执行错误');
  assert.equal(thrownTrace.calls.includes('codeDebugging'), false, 'maxRetries=0 时抛异常不得重试');

  // —— 步数预算 ——
  const budget = svc.create({ prompt: '火山图' });
  const okTrace = scripted({ dataValidation: ok, planGeneration: ok, codeGeneration: ok, codeExecution: ok, imageChecking: ok });
  await svc.run(budget, okTrace.handlers, { maxSteps: 2 });
  assert.equal(budget.status, 'failed', '步数预算耗尽必须失败而不是静默成功');
  assert.match(String(budget.lastReason), /step budget/i);
  assert.equal(budget.history.length, 2, 'maxSteps=2 时只能推进两步');

  // ================= 真实 prompt 上下文：最近一次真实 create/run =================
  // 说明：以下每一条流水线真实结束（或在运行中）之后立即装配，故“当前”语义与
  // 用例输入一致；不再用已被后续流水线取代的旧状态作期望。

  // (a) 失败终态成为当前状态。
  const failedNow = await runFailingPipeline(svc, 0, 'object not found: log2FC');
  assert.equal(failedNow.state.status, 'failed');
  const afterFailed = await assembledContext(ctx, assert);
  assert.ok(afterFailed.text.includes(svc.describe(failedNow.state)), `失败终态必须进入真实装配的 prompt 上下文（期望含 ${JSON.stringify(svc.describe(failedNow.state))}，实际 ${JSON.stringify(afterFailed.text)}）`);
  assert.match(afterFailed.text, /failed/, '失败状态必须对模型可见');
  assert.match(afterFailed.text, /codeExecution/, '上下文必须带上真实失败阶段');
  const failedText = afterFailed.text;

  // (b) 成功终态取代失败终态：状态变化必须改变正文，旧状态不得残留。
  const succeededState = svc.create({ prompt: '仿照参考图绘制火山图', referenceImage: 'ref.png', maxRetries: 2 });
  let visuals = 0;
  const successTrace = scripted({
    imageUnderstanding: ok,
    dataValidation: ok,
    planGeneration: ok,
    codeGeneration: ok,
    codeExecution: ok,
    codeDebugging: ok,
    imageChecking: async () => {
      visuals += 1;
      return visuals === 1 ? { ok: false, error: '坐标轴变量被交换' } : { ok: true };
    },
  });
  await svc.run(succeededState, successTrace.handlers);
  assert.equal(succeededState.status, 'succeeded');
  assert.equal(succeededState.retries, 1, '一次视觉失败只消耗一次重试');
  const afterSuccess = await assembledContext(ctx, assert);
  assert.ok(afterSuccess.text.includes(svc.describe(succeededState)), `成功终态必须进入真实装配的 prompt 上下文（期望含 ${JSON.stringify(svc.describe(succeededState))}，实际 ${JSON.stringify(afterSuccess.text)}）`);
  assert.match(afterSuccess.text, /succeeded/, '成功状态必须对模型可见');
  assert.ok(!afterSuccess.text.includes(svc.describe(failedNow.state)), '被取代的失败终态不得残留于上下文');
  assert.notEqual(afterSuccess.text, failedText, '机制状态变化必须改变 prompt 上下文，而不是恒定注入');

  // (c) 运行中的流水线：阶段处理器内部装配就能看到 live running 状态。
  const live = svc.create({ prompt: '运行中的火山图流水线', maxRetries: 1 });
  const duringRun = [];
  const liveTrace = scripted({
    dataValidation: ok,
    planGeneration: ok,
    codeGeneration: ok,
    codeExecution: async () => {
      duringRun.push((await assembledContext(ctx, assert)).text);
      return { ok: false, error: 'ggplot2 未安装' };
    },
    codeDebugging: async () => {
      duringRun.push((await assembledContext(ctx, assert)).text);
      return { ok: true };
    },
    imageChecking: ok,
  });
  await svc.run(live, liveTrace.handlers);
  assert.equal(live.status, 'failed', '预算耗尽后 live 流水线必须失败');
  assert.equal(live.retries, 1);
  // maxRetries=1：执行失败两次 + 调试一次 = 三个处理器内装配点。
  assert.equal(duringRun.length, 3, '两次执行与一次调试都应在处理器内装配到 live 状态');
  for (const seen of duringRun) {
    assert.match(seen, /running/, '运行中装配必须显示 running 的 live 流水线，而不是 idle');
    assert.ok(!/idle/.test(seen), '已有真实流水线时不得显示 idle');
  }
  assert.match(duringRun[0], /codeExecution/, '第一次执行时装配必须带真实阶段 codeExecution');
  assert.match(duringRun[1], /codeDebugging/, '调试阶段装配必须带真实阶段 codeDebugging');
  assert.match(duringRun[2], /codeExecution/, '重试执行时装配必须回到真实阶段 codeExecution');
  const afterLive = await assembledContext(ctx, assert);
  assert.ok(afterLive.text.includes(svc.describe(live)), `live 流水线终态必须进入上下文（期望含 ${JSON.stringify(svc.describe(live))}，实际 ${JSON.stringify(afterLive.text)}）`);

  // (d) 终止流水线重跑是 no-op：不得夺回 prompt 上下文。
  const stolenTrace = scripted({ dataValidation: async () => { throw new Error('must not steal context'); } });
  await svc.run(failedNow.state, stolenTrace.handlers);
  assert.equal(stolenTrace.calls.length, 0, '终止流水线重跑不得调用任何处理器');
  assert.equal(failedNow.state.status, 'failed', '终止流水线重跑必须保持原终态');
  const afterStolen = await assembledContext(ctx, assert);
  assert.ok(afterStolen.text.includes(svc.describe(live)), `终止流水线重跑不得把上下文拉回旧状态（期望仍含 ${JSON.stringify(svc.describe(live))}，实际 ${JSON.stringify(afterStolen.text)}）`);
  assert.ok(!afterStolen.text.includes(svc.describe(failedNow.state)), '终止流水线重跑后旧失败状态不得重新出现在上下文');

  // (e) 最近一次真实 create() 的 running 流水线立即成为当前状态，且单一注入。
  const pending = svc.create({ prompt: '新请求：带标题的火山图' });
  assert.equal(pending.status, 'running');
  const afterCreate = await assembledContext(ctx, assert);
  assert.ok(afterCreate.text.includes(svc.describe(pending)), `最近一次真实 create 的 running 流水线必须成为当前状态（期望含 ${JSON.stringify(svc.describe(pending))}，实际 ${JSON.stringify(afterCreate.text)}）`);
  assert.ok(!afterCreate.text.includes(svc.describe(live)), '上一条 live 状态不得与新的 running 流水线同时残留');
  assert.equal(occurrences(afterCreate.text, svc.describe(pending)), 1, '同一状态在一个装配上下文中只能出现一次');

  // 独立核对：不同流水线状态的描述必须不同（非恒真）。
  assert.notEqual(svc.describe(failedNow.state), svc.describe(succeededState), '不同终态的描述必须不同');
  assert.notEqual(svc.describe(pending), svc.describe(live), '不同流水线的描述必须不同');
  assert.notEqual(prompt, undefined, '真实 systemPrompt 必须存在');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration', '本 Entry 的 harness 角色应是 orchestration');

  const svc = serviceOf(ctx, 'ggplotAgentPipeline');
  assert.ok(svc && typeof svc === 'object', '真实 Profile 中必须存在 ggplotAgentPipeline 服务');
  assert.equal(typeof svc.run, 'function');
  assert.equal(typeof svc.describe, 'function');
  assert.equal(typeof runTask, 'function', 'integrationCheck 必须通过 runTask 完成真实 Agent 回合');
  assert.equal(typeof serviceOf(ctx, 'agents')?.create, 'function', '原生 Agent 工厂必须仍由宿主提供（本 Entry 只附加编排服务）');

  const turns = [];
  const runPhase = async (options) => {
    const result = await runTask(options);
    assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, `真实回合必须产生模型请求，实际 ${result.requests?.length}`);
    assert.ok(result.events.some((e) => e.type === 'turn/start'), '真实 Agent 回合必须包含 turn/start');
    assert.ok(result.events.some((e) => e.type === 'turn/end'), '真实 Agent 回合必须包含 turn/end');
    turns.push(result);
    return result;
  };

  // 任务一：失败流水线（执行错误耗尽预算）成为当前编排状态。
  let failedState;
  const failedResult = await runPhase({
    prompt: '为差异表达结果生成火山图；先确认当前 ggplotAgent 流水线的阶段与结果。',
    responses: ['已按当前流水线终态说明失败阶段与重试次数，不伪造成功。'],
    before: async () => {
      const trace = scripted({
        dataValidation: ok,
        planGeneration: ok,
        codeGeneration: ok,
        codeExecution: async () => ({ ok: false, error: 'object not found: log2FC' }),
        codeDebugging: ok,
        imageChecking: ok,
      });
      failedState = svc.create({ prompt: '火山图，阈值 log2FC=1', maxRetries: 1 });
      await svc.run(failedState, trace.handlers);
      assert.equal(failedState.status, 'failed', '前置任务必须真实跑完一次失败流水线');
      assert.equal(failedState.retries, 1, 'maxRetries=1 重试一次');
      assert.equal(trace.calls.filter((s) => s === 'codeExecution').length, 2, 'maxRetries=1 时执行两次');
      // 真实宿主服务：装配出的上下文已带上该状态。
      const assembled = await assembledContext(ctx, assert);
      assert.ok(assembled.text.includes(svc.describe(failedState)), 'before 中真实装配的 prompt 上下文必须带上失败流水线状态');
    },
    after: async (agent, { requests, events }) => {
      assert.ok(agent, '真实 Agent 回合必须返回 Agent');
      assert.ok(typeof agent?.session?.append === 'function' || typeof agent?.whenIdle === 'function', '必须是真实 SDK Agent（原生工厂未被替换）');
      const body = visibleText(requests[0]);
      const description = svc.describe(failedState);
      assert.ok(body.includes(description), `模型可见正文必须反映失败终态（期望 ${JSON.stringify(description)}，实际正文 ${JSON.stringify(body.slice(-400))}）`);
      assert.match(body, /failed/, '失败状态必须对模型可见，而不是显示空闲');
      assert.equal(occurrences(body, description), 1, '单个请求正文中该状态上下文只能出现一次（去重）');
      assert.ok(events.some((e) => e.type === 'turn/end'), 'after 观察到的会话事件必须包含回合结束');
    },
  });

  // 任务二：换一个成功状态，模型可见正文必须随之变化（真实状态驱动的上下文）。
  let succeededState;
  await runPhase({
    prompt: '再次报告当前 ggplotAgent 流水线状态。',
    responses: ['已按成功终态报告阶段与重试次数。'],
    before: async () => {
      let visuals = 0;
      const trace = scripted({
        imageUnderstanding: ok,
        dataValidation: ok,
        planGeneration: ok,
        codeGeneration: ok,
        codeExecution: ok,
        codeDebugging: ok,
        imageChecking: async () => {
          visuals += 1;
          return visuals === 1 ? { ok: false, error: '坐标轴变量被交换' } : { ok: true };
        },
      });
      succeededState = svc.create({ prompt: '仿照参考图绘制火山图', referenceImage: 'ref.png', maxRetries: 2 });
      await svc.run(succeededState, trace.handlers);
      assert.equal(succeededState.status, 'succeeded', '前置任务必须真实跑完一次成功流水线');
      assert.equal(trace.calls.filter((s) => s === 'imageChecking').length, 2, '视觉失败一次后必须复检一次');
      assert.equal(succeededState.retries, 1, '视觉失败只消耗一次重试');
    },
    after: async (_agent, { requests }) => {
      const body = visibleText(requests[0]);
      assert.ok(body.includes(svc.describe(succeededState)), `成功终态必须进入模型可见正文（期望 ${JSON.stringify(svc.describe(succeededState))}）`);
      assert.match(body, /succeeded/);
      assert.ok(!body.includes(svc.describe(failedState)), '旧失败状态不得残留于新回合正文');
      const firstBody = visibleText(failedResult.requests[0]);
      assert.notEqual(body, firstBody, '机制状态变化必须改变模型可见正文，而不是恒定注入');
    },
  });

  // 任务三：终止流水线重跑（no-op）不得夺回模型可见上下文。
  const stolen = [];
  const thirdResult = await runPhase({
    prompt: '复核当前 ggplotAgent 流水线，确认没有回退到历史失败状态。',
    responses: ['已按最新成功终态复核，未回退到历史失败状态。'],
    before: async () => {
      const trace = scripted({ dataValidation: async () => { stolen.push('dataValidation'); return { ok: true }; } });
      await svc.run(failedState, trace.handlers);
      assert.equal(stolen.length, 0, '终止流水线重跑不得再次调用处理器');
      assert.equal(failedState.status, 'failed', '终止流水线重跑必须保持终态');
      const assembled = await assembledContext(ctx, assert);
      assert.ok(assembled.text.includes(svc.describe(succeededState)), '终止流水线重跑后真实装配的上下文必须仍是最新成功终态');
    },
    after: async (_agent, { requests, events }) => {
      const body = visibleText(requests[0]);
      assert.ok(body.includes(svc.describe(succeededState)), 'no-op 重跑后模型可见正文必须仍是最新成功终态');
      assert.ok(!body.includes(svc.describe(failedState)), 'no-op 重跑后历史失败状态不得重新出现在模型可见正文');
      assert.equal(occurrences(body, svc.describe(succeededState)), 1, '最新状态在单个请求正文中只出现一次');
      assert.ok(events.some((e) => e.type === 'turn/end'), '第三个真实回合必须自然结束');
    },
  });

  assert.equal(turns.length, 3, '三个真实 Agent 任务都必须完成');
  assert.notEqual(visibleText(failedResult.requests[0]), visibleText(thirdResult.requests[0]), '不同机制状态下的模型可见正文必须不同');
}