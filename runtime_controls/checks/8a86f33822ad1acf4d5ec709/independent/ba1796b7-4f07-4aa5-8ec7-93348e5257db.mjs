// LOCKED: false
/**
 * 独立验收：Biomni-A1 风格“计划-检索-代码执行-观察”编排扩展（orchestration，扩展原生 Agent）。
 *
 * 依据论文 Methods “Biomni-A1”：给定查询先由独立检索器从资源目录选出相关子集，再由 LLM 生成
 * 编号步骤计划；每步由代码表达（Python/R/Bash），在编码环境执行，观察回灌到后续推理，直到收敛。
 * 依据本 Entry 能力说明，需逐项验证：
 *   1. 唯一前缀服务 biomniPlanLoop 由真实宿主发布（不替换 AgentFactory，保留原生 Agent）；
 *   2. 检索阶段：目录打分排序、稳定去重、受 maxResources 上限约束（含注入 retriever 路径）；
 *   3. 迭代阶段：planner -> coder -> executor -> 观察回灌 planner 的真实数据流；
 *   4. 三类停止：planner 收敛 / 达到 maxSteps / 重复动作（无进展）；
 *   5. 可复现运行记录与只读快照（计划、检索结果、代码、观察、耗时、状态、停止原因）；
 *   6. 动态 prompt section：当前循环状态（步数、剩余预算、最近观察摘要）真实进入组装结果；
 *   7. 集成：在全新真实 Profile 中，真实服务驱动的循环状态实际改变后续真实 Agent 回合的模型可见正文。
 *
 * 说明：纯函数（normalizeResource/scoreResource/validatePlan 等）由安装自测负责；本文件只通过
 * 已安装的真实服务与真实宿主行为验证机制，不导入旧源码目录，也不按旧 Entry ID 触发。
 */

const SERVICE_KEY = 'biomniPlanLoop';
const SECTION_PREFIX = 'biomniPlanLoop';

/** 取 content（字符串或块数组）中的文本块，不递归收集其它字段。 */
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 单个请求内、模型可见的 messages[].content 文本块拼接。 */
function textOfRequest(request) {
  return (request?.messages ?? []).map((message) => textOfContent(message.content)).join('\n\n');
}

/** assistant/message 事件的正文在 event.data.message.content。 */
function textOfEvent(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object') return '';
  if (data.message && typeof data.message === 'object') {
    const text = textOfContent(data.message.content);
    if (text) return text;
  }
  return textOfContent(data.content);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 单步完成（planner 收敛）的最简真实循环，观察输出使用唯一令牌以便在 prompt 中定位。 */
function loopWithObservation(svc, token) {
  return svc.createPlanLoop({
    catalog: [
      { id: 'scanpy', kind: 'software', name: 'scanpy', description: 'single cell rna normalization' },
      { id: 'pdb', kind: 'database', name: 'PDB', description: 'protein structure' },
    ],
    planner: async ({ history }) => {
      if (history.length >= 1) return { steps: ['summarize'], done: true, answer: `answer-${token}` };
      return { steps: ['normalize counts'], done: false };
    },
    coder: async () => ({ language: 'python', code: `scanpy.pp.normalize_total() # ${token}` }),
    executor: async () => ({ ok: true, output: `normalized counts ${token}` }),
  });
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(role === undefined || role === 'orchestration', `若检查器提供 role 则必须是 orchestration，实际 ${String(role)}`);
  assert.ok(entryId, 'entryId 必须由检查器提供');

  // 1. 真实宿主发布的前缀服务（不是 fake ctx，也不是外部模型调用）。
  assert.equal(typeof ctx?.reflect?.get, 'function', '真实 ctx 必须提供 reflect.get');
  const svc = ctx.reflect.get(SERVICE_KEY);
  assert.ok(svc, `真实宿主必须发布服务 ${SERVICE_KEY}`);
  assert.equal(typeof svc.createPlanLoop, 'function', '服务必须暴露 createPlanLoop');
  const cfg = svc.config;
  assert.ok(cfg && Number.isInteger(cfg.maxSteps) && cfg.maxSteps >= 1, 'svc.config.maxSteps 必须是正整数');
  assert.ok(Number.isInteger(cfg.maxResources) && cfg.maxResources >= 0, 'svc.config.maxResources 必须是自然数');
  assert.ok(Number.isInteger(cfg.maxRepeats) && cfg.maxRepeats >= 1, 'svc.config.maxRepeats 必须是正整数');

  // 2. 带前缀的 prompt section 已注册，并反映配置预算。
  const assembledIdle = await ctx.systemPrompt.assemble({});
  const sectionIdle = (assembledIdle.sections ?? []).find((s) => s.name.startsWith(SECTION_PREFIX));
  assert.ok(sectionIdle, `组装结果必须包含以 ${SECTION_PREFIX} 为前缀的 prompt section`);
  assert.equal(typeof sectionIdle.text, 'string', 'section.text 必须解析为字符串');
  assert.ok(sectionIdle.text.includes(`maxSteps=${cfg.maxSteps}`), 'section 必须反映真实 maxSteps 预算');
  assert.ok(sectionIdle.text.includes(`maxResources=${cfg.maxResources}`), 'section 必须反映真实 maxResources 预算');
  assert.ok(sectionIdle.text.includes('biomniPlanLoop'), 'section 必须带服务前缀，避免污染其它机制');
  const idleText = sectionIdle.text;

  // 3. 检索阶段：默认检索器按查询对目录打分，丢弃零分项，选中 scanpy。
  let plannerSawObservation = null;
  let executorCalls = 0;
  const loopMain = loopWithObservation(svc, 'OBS-MAIN-7731');
  const snapMain = await loopMain.run('single cell rna normalization');
  assert.equal(snapMain.status, 'done', 'planner 收敛后状态必须是 done');
  assert.equal(snapMain.stopReason, 'planner-done', '停止原因必须是 planner-done');
  assert.equal(snapMain.answer, 'answer-OBS-MAIN-7731', '收敛答案必须来自 planner 真实返回值');
  assert.equal(snapMain.steps.length, 1, '一回合计划收敛应只执行一步（实际计数）');
  assert.equal(
    JSON.stringify(snapMain.selectedResources.map((r) => r.id)),
    JSON.stringify(['scanpy']),
    '检索必须按查询选中 scanpy 并丢弃零分资源 PDB',
  );

  // 4. 代码执行与观察回灌：观察必须真实进入下一次 planner 输入，且记录可复现。
  const loopFeedback = svc.createPlanLoop({
    catalog: [{ id: 'scanpy', kind: 'software', name: 'scanpy', description: 'single cell rna' }],
    planner: async ({ history }) => {
      if (history.length >= 1) {
        plannerSawObservation = history[0]?.observation?.output ?? null;
        return { steps: ['finish'], done: true, answer: 'fed-back' };
      }
      return { steps: ['normalize counts'] };
    },
    coder: async () => ({ language: 'bash', code: 'echo normalize' }),
    executor: async () => {
      executorCalls += 1;
      return { ok: true, output: 'OBS-FEEDBACK-4412 normalized 1200 cells' };
    },
  });
  const snapFeedback = await loopFeedback.run('single cell rna normalization');
  assert.equal(executorCalls, 1, 'executor 必须被真实调用一次（实际计数）');
  assert.equal(
    plannerSawObservation,
    'OBS-FEEDBACK-4412 normalized 1200 cells',
    '上一步观察必须回灌到下一次 planner 输入',
  );
  assert.equal(snapFeedback.answer, 'fed-back', '回灌后必须采用新的 planner 结论');
  const step = snapFeedback.steps[0];
  assert.ok(step, '运行记录必须包含步骤');
  assert.equal(step.action.language, 'bash', '记录必须保存代码语言');
  assert.equal(step.action.code, 'echo normalize', '记录必须保存代码');
  assert.equal(step.observation.output, 'OBS-FEEDBACK-4412 normalized 1200 cells', '记录必须保存观察');
  assert.ok(Number.isFinite(step.elapsedMs) && step.elapsedMs >= 0, '记录必须保存非负耗时');
  assert.ok(step.stepText.length > 0, '记录必须保存该步计划文本');

  // 5. 只读快照：宿主拿到的是冻结对象，不能事后篡改运行记录。
  assert.ok(Object.isFrozen(snapFeedback), '快照必须是只读（冻结）对象');
  assert.ok(Object.isFrozen(snapFeedback.steps[0]), '步骤记录必须只读（冻结）');
  assert.equal(snapFeedback.status, 'done', '快照状态与真实运行一致');

  // 6. 注入 retriever 路径：按上限截断并稳定去重（上限取真实配置，不写死）。
  const cap = cfg.maxResources;
  if (cap >= 2) {
    const retrieverCatalog = Array.from({ length: cap + 2 }, (_, i) => ({
      id: `res-${i}`,
      kind: 'database',
      name: `Resource ${i}`,
      description: 'query-independent',
    }));
    let seenLimit = null;
    const loopRetriever = svc.createPlanLoop({
      catalog: [],
      retriever: async ({ catalog, limit }) => {
        seenLimit = limit;
        // 返回超过上限的资源，并重复首个 id 以验证稳定去重。
        return [...retrieverCatalog, retrieverCatalog[0]];
      },
      planner: async () => ({ steps: ['noop'], done: true, answer: 'retrieved' }),
      coder: async () => ({ language: 'python', code: 'pass' }),
      executor: async () => ({ ok: true, output: '' }),
    });
    const snapRetriever = await loopRetriever.run('anything');
    assert.equal(seenLimit, cap, 'retriever 必须收到真实 maxResources 上限');
    assert.equal(snapRetriever.selectedResources.length, cap, '检索结果不得超过 maxResources（实际计数）');
    assert.equal(
      new Set(snapRetriever.selectedResources.map((r) => r.id)).size,
      cap,
      '检索结果必须按 id 稳定去重',
    );
    assert.equal(snapRetriever.selectedResources[0].id, 'res-0', '去重保留首次出现顺序');
  }

  // 7. 无进展停止：重复动作必须在预算耗尽前以重复原因停止（上限取真实配置，步数实际计数）。
  let repeatedExecutions = 0;
  const loopRepeat = svc.createPlanLoop({
    catalog: [],
    planner: async () => ({ steps: ['loop forever'] }),
    coder: async () => ({ language: 'python', code: 'same_action()' }),
    executor: async () => {
      repeatedExecutions += 1;
      return { ok: true, output: 'same observation' };
    },
  });
  const snapRepeat = await loopRepeat.run('repeat query');
  assert.equal(snapRepeat.status, 'stopped', '重复动作必须停止运行');
  if (cfg.maxRepeats < cfg.maxSteps) {
    assert.match(String(snapRepeat.stopReason), /repeat/i, '停止原因必须标明重复动作');
    assert.equal(snapRepeat.steps.length, cfg.maxRepeats, '重复动作停止前执行步数等于 maxRepeats（实际计数）');
    assert.equal(repeatedExecutions, snapRepeat.steps.length, 'executor 实际执行次数必须等于记录步数（被丢弃的重复动作不执行）');
    assert.ok(snapRepeat.steps.length < cfg.maxSteps, '重复停止必须早于 maxSteps 预算');
  } else {
    // 配置使重复阈值不小于步数上限时，预算先行：只要求仍是明确的停止状态。
    assert.equal(snapRepeat.steps.length, cfg.maxSteps, '重复阈值不小于预算时必须在 maxSteps 处停止（实际计数）');
  }

  // 8. 预算停止：每步代码唯一时不得误判重复，必须在 maxSteps 处停止（实际计数）。
  let budgetSteps = 0;
  const loopBudget = svc.createPlanLoop({
    catalog: [],
    planner: async () => ({ steps: ['keep going'] }),
    coder: async ({ stepIndex }) => {
      budgetSteps += 1;
      return { language: 'r', code: `print(${stepIndex})` };
    },
    executor: async () => ({ ok: true, output: 'ok' }),
  });
  const snapBudget = await loopBudget.run('budget query');
  assert.equal(snapBudget.status, 'stopped', '预算耗尽必须停止');
  assert.equal(snapBudget.stopReason, 'max-steps', '预算停止原因必须是 max-steps');
  assert.equal(snapBudget.steps.length, cfg.maxSteps, '执行步数必须等于 maxSteps（实际计数）');
  assert.equal(budgetSteps, cfg.maxSteps, 'coder 实际调用次数必须等于 maxSteps');

  // 9. 反例：非法输入必须拒绝，不能静默成功。
  await assert.rejects(
    () => loopBudget.run(''),
    (err) => Boolean(err) && err.name === 'TypeError',
    '空查询必须抛 TypeError',
  );
  const loopBadLanguage = svc.createPlanLoop({
    catalog: [],
    planner: async () => ({ steps: ['x'] }),
    coder: async () => ({ language: 'java', code: 'x' }),
    executor: async () => ({ ok: true, output: '' }),
  });
  await assert.rejects(
    () => loopBadLanguage.run('q'),
    (err) => Boolean(err) && err.name === 'TypeError',
    '非 python/r/bash 代码语言必须抛 TypeError',
  );
  const loopBadRetriever = svc.createPlanLoop({
    catalog: [],
    retriever: async () => 'not-an-array',
    planner: async () => ({ steps: ['x'] }),
    coder: async () => ({ language: 'python', code: 'x' }),
    executor: async () => ({ ok: true, output: '' }),
  });
  await assert.rejects(
    () => loopBadRetriever.run('q'),
    (err) => Boolean(err) && err.name === 'TypeError',
    'retriever 返回值非数组必须抛 TypeError',
  );

  // 10. 动态 prompt 状态：最近一次真实循环的步数、剩余预算与观察摘要必须进入组装文本。
  //     （当前实现只注入静态配置串，State 恒为 idle；此断言用于要求修复者把循环状态接上。）
  const finalToken = 'OBS-PROMPT-8890';
  const loopPrompt = loopWithObservation(svc, finalToken);
  const snapPrompt = await loopPrompt.run('single cell rna normalization');
  const executedSteps = snapPrompt.steps.length;
  assert.equal(executedSteps, 1, '最终循环应执行一步（实际计数）');
  assert.equal(snapPrompt.steps[0].observation.output.includes(finalToken), true, '最终循环观察必须含唯一令牌');

  const assembledAfter = await ctx.systemPrompt.assemble({});
  const sectionAfter = (assembledAfter.sections ?? []).find((s) => s.name.startsWith(SECTION_PREFIX));
  assert.ok(sectionAfter, '运行后组装结果仍必须包含该 prompt section');
  const textAfter = sectionAfter.text;
  assert.notEqual(textAfter, idleText, '循环运行后 prompt section 文本必须随状态变化，不能保持 idle');
  assert.ok(!/No plan loop has started/.test(textAfter), '运行后不得再声称循环未开始');
  assert.match(
    textAfter,
    new RegExp(`(steps?|stepCount)=${executedSteps}\\b`, 'i'),
    `prompt section 必须注入真实已执行步数 ${executedSteps}`,
  );
  assert.ok(
    textAfter.includes(finalToken),
    'prompt section 必须注入最近一次观察摘要（含唯一令牌，证明状态真实来自运行）',
  );
  const remaining = cfg.maxSteps - executedSteps;
  assert.ok(
    new RegExp(`(steps?|stepCount)=${executedSteps}\\s*/\\s*${cfg.maxSteps}\\b`, 'i').test(textAfter) ||
      new RegExp(`(remaining|left|budget)[^\\n]{0,80}?\\b${remaining}\\b`, 'i').test(textAfter),
    `prompt section 必须体现剩余预算 ${remaining}（steps=${executedSteps}/${cfg.maxSteps} 或 remaining=${remaining}）`,
  );

  // 11. 扩展而非替换：真实宿主保留原生 Agent 工厂（服务只做计划/执行编排）。
  assert.ok(
    ctx.agents === undefined || typeof ctx.agents.create === 'function' || typeof ctx.agents.resume === 'function',
    '原生 Agent 工厂接口必须仍可用（本 Entry 只扩展不替换）',
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(role === undefined || role === 'orchestration', `若检查器提供 role 则必须是 orchestration，实际 ${String(role)}`);
  assert.ok(entryId, 'entryId 必须由检查器提供');
  assert.equal(typeof runTask, 'function', '集成检查必须获得 runTask');

  const svc = ctx.reflect.get(SERVICE_KEY);
  assert.ok(svc, `全新 Profile 中真实宿主必须发布服务 ${SERVICE_KEY}`);
  assert.equal(typeof svc.createPlanLoop, 'function', '服务必须暴露 createPlanLoop');
  const cfg = svc.config;
  assert.ok(Number.isInteger(cfg?.maxSteps) && cfg.maxSteps >= 1, 'svc.config.maxSteps 必须是正整数');

  // 阶段一：用真实服务跑一次确定性循环（注入桩回调，不发起外部模型请求），把唯一观察写入编排状态。
  const tokenA = 'OBS-INTEG-A1';
  const snapA = await loopWithObservation(svc, tokenA).run('single cell rna normalization');
  assert.equal(snapA.status, 'done', '阶段一循环必须收敛');
  assert.equal(snapA.steps.length, 1, '阶段一循环执行步数实际为 1');
  const stepsA = snapA.steps.length;

  const resultA = await runTask({
    prompt: 'Report the current plan-loop state in one sentence.',
    responses: ['Stage one complete.'],
  });
  assert.ok(Array.isArray(resultA?.requests) && resultA.requests.length >= 1, '必须产生真实模型请求');
  const textA = textOfRequest(resultA.requests[0]);
  assert.match(textA, new RegExp(SERVICE_KEY, 'i'), '真实模型请求正文必须包含该编排 section');
  assert.ok(textA.includes(tokenA), '第一回合模型可见正文必须携带真实循环的最近观察');
  assert.match(
    textA,
    new RegExp(`(steps?|stepCount)=${stepsA}\\b`, 'i'),
    '第一回合模型可见正文必须携带真实已执行步数',
  );
  const headerCount = (textA.match(/Biomni-style plan loop/gi) ?? []).length;
  assert.equal(headerCount, 1, '同一请求正文中该 section 只能出现一次（不得重复注入）');

  const assistantA = (resultA.events ?? []).filter((event) => event?.type === 'assistant/message');
  assert.ok(assistantA.length >= 1, '真实回合必须产生 assistant/message 事件');
  const replyA = assistantA.map(textOfEvent).join('\n');
  assert.ok(replyA.includes('Stage one complete.'), 'assistant 事件正文必须来自确定性模型响应');

  // 阶段二：再跑一次不同步数的循环，验证下一真实回合的上下文被新编排状态覆盖（动态而非静态）。
  const tokenB = 'OBS-INTEG-B2';
  const snapB = await loopWithObservation(svc, tokenB).run('single cell rna normalization');
  assert.equal(snapB.status, 'done', '阶段二循环必须收敛');
  const stepsB = snapB.steps.length;
  assert.equal(stepsB, 1, '阶段二循环执行步数实际为 1');

  const resultB = await runTask({
    prompt: 'Report the current plan-loop state again.',
    responses: ['Stage two complete.'],
  });
  assert.ok(Array.isArray(resultB?.requests) && resultB.requests.length >= 1, '第二回合必须产生真实模型请求');
  const textB = textOfRequest(resultB.requests[0]);
  assert.ok(textB.includes(tokenB), '第二回合模型可见正文必须携带最新循环观察，而不是旧状态');
  assert.match(
    textB,
    new RegExp(`(steps?|stepCount)=${stepsB}\\b`, 'i'),
    '第二回合模型可见正文必须携带最新已执行步数',
  );
  const assistantB = (resultB.events ?? []).filter((event) => event?.type === 'assistant/message');
  assert.ok(assistantB.length >= 1, '第二回合必须产生 assistant/message 事件');
  assert.ok(assistantB.map(textOfEvent).join('\n').includes('Stage two complete.'), '第二回合回复必须来自声明响应序列');
}