// 独立验收：PerTurboAgent 的「轮次作用域动作记忆」上下文机制（harness.role = contextMemory）。
//
// 机制声明（来自能力说明 + 论文）：
//   - 维护一个按轮（round）组织的 (action, result) 日志：任务初始化时写入目标表型与 ADG 基因集；
//     每一步把「上一步动作 + 结果」追加到当前轮；
//   - 在每次组装上下文时把该记忆渲染进系统提示（ctx.systemPrompt.section 的动态文本），
//     因此调用方更新记忆后，下一次真实模型请求的可见上下文立即反映新状态；
//   - 一轮结束时归档该轮的完整轨迹，后续轮次仍能读到已归档轨迹（可解释性 / 跨轮利用）。
//
// 验收目标：不依赖旧实现的内部接口细节，只要求
//   (1) 真实 profile 中存在可由调用方驱动的记忆 API（init/record/endRound）；
//   (2) 真实 ctx.systemPrompt.assemble() 的输出随记忆状态变化；
//   (3) 真实 Agent 回合（runTask + 确定性 adapter）的模型可见消息里承载该记忆，
//       且其内容由调用方追加的记忆驱动（不是固定样板文本）。
// 所有发现（section / 服务名）都从真实 profile 的 assemble 输出推导，不写死旧版本哈希或旧 ID。

const PHENOTYPE = 'IndependentActionMemoryPhenotype';
const ADGS = ['RPL10', 'RPS3'];
const ROUND0_ACTION = 'GSEA on control cells';
const ROUND0_RESULT_OBJECT = { pathway: 'Ribosome biogenesis' };
const ROUND0_RESULT_MARK = 'Ribosome biogenesis';
const ROUND0_ACTION_2 = 'Reflect on stored results';
const ROUND0_RESULT_2 = 'mTOR signaling connects the hits';
const ROUND1_ACTION = 'Predict new perturbations';
const ROUND1_RESULT = 'MTOR, RPTOR';

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || !needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function sectionNames(assembly) {
  const sections = assembly && Array.isArray(assembly.sections) ? assembly.sections : [];
  return sections.map((section) => section && section.name).filter((name) => typeof name === 'string' && name.length > 0);
}

function contextNames(assembly) {
  const contexts = assembly && Array.isArray(assembly.contexts) ? assembly.contexts : [];
  return contexts.map((context) => context && context.name).filter((name) => typeof name === 'string' && name.length > 0);
}

function allSectionText(assembly) {
  const sections = assembly && Array.isArray(assembly.sections) ? assembly.sections : [];
  return sections.map((section) => (typeof section?.text === 'string' ? section.text : '')).join('\n\n');
}

function safeGet(ctx, name) {
  try {
    return ctx.reflect.get(name);
  } catch {
    return undefined;
  }
}

function hasCallerApi(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof value.init === 'function' &&
      typeof value.record === 'function' &&
      typeof value.endRound === 'function',
  );
}

function memoryNameCandidates(assembly) {
  const candidates = new Set([
    'perturboActionMemory',
    'actionMemory',
    'action-memory',
    'roundMemory',
  ]);
  for (const name of [...sectionNames(assembly), ...contextNames(assembly)]) {
    if (/perturbo|action.?memory|round.?log|round.?memory/i.test(name)) {
      candidates.add(name);
      const prefix = name.split('.')[0];
      if (prefix && prefix !== name) candidates.add(prefix);
    }
  }
  return [...candidates];
}

/**
 * 从真实 profile 的上下文中取得记忆 API。
 * 名字由 assemble 输出里与机制相关的 section/context 名推导，避免写死实现细节；
 * 服务必须暴露调用方使用的 init/record/endRound 三个操作。
 */
async function locateMemoryService(ctx) {
  const assembly = await ctx.systemPrompt.assemble({});
  const candidates = memoryNameCandidates(assembly);
  for (const name of candidates) {
    const value = safeGet(ctx, name);
    if (hasCallerApi(value)) return value;
  }
  throw new Error(
    `无法在真实 profile 中取得动作记忆的调用方 API（需要 init/record/endRound）。` +
      `已尝试服务名：${JSON.stringify(candidates)}；` +
      `当前已注册 section：${JSON.stringify(sectionNames(assembly))}；` +
      `context：${JSON.stringify(contextNames(assembly))}`,
  );
}

/** 找到承载记忆的 section，并要求它被唯一注入（避免同一状态被重复注入两遍）。 */
function findMemorySectionText(assembly, marker) {
  const sections = assembly && Array.isArray(assembly.sections) ? assembly.sections : [];
  const matches = sections.filter((section) => typeof section?.text === 'string' && section.text.includes(marker));
  if (matches.length !== 1) {
    throw new Error(
      `期望恰好一个系统提示 section 承载动作记忆，实际 ${matches.length} 个；` +
        `包含标记 ${JSON.stringify(marker)} 的 section 名：${JSON.stringify(matches.map((section) => section.name))}；` +
        `全部 section 名：${JSON.stringify(sectionNames(assembly))}`,
    );
  }
  return matches[0].text;
}

/**
 * 真实模型请求的可见文本：只取 messages[].content 里的文本块，
 * 不递归扫描 JSON，避免把 trace / 元数据中的同名文本误判为「模型可见上下文」。
 */
function modelVisibleText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', '本验收只适用于 harness.role=contextMemory 的 Entry');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', '真实宿主必须提供 systemPrompt.assemble');

  // 1) 取得调用方 API（真实 ctx.reflect.get 调用）。
  const memory = await locateMemoryService(ctx);

  // 2) 未初始化时不得泄露某次任务的目标表型。
  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(baseline.sections) && baseline.sections.length > 0, '组装结果应包含系统提示 section');
  assert.ok(
    !allSectionText(baseline).includes(PHENOTYPE),
    '记忆未初始化时，系统提示不应出现目标表型',
  );

  // 3) 任务初始化（目标表型 + ADG 基因集）后，组装出的提示必须立即反映。
  memory.init({ phenotype: PHENOTYPE, adgs: ADGS });
  const afterInitAssembly = await ctx.systemPrompt.assemble({});
  const afterInitText = findMemorySectionText(afterInitAssembly, PHENOTYPE);
  assert.ok(afterInitText.includes('RPL10'), '组装出的记忆应包含 ADG 基因 RPL10');
  assert.ok(afterInitText.includes('RPS3'), '组装出的记忆应包含 ADG 基因 RPS3');
  assert.ok(/round\s*0/i.test(afterInitText), '初始化后应处于第 0 轮');
  assert.ok(
    /(no actions|no action|empty|尚无|暂无|未记录)/i.test(afterInitText),
    '初始化后当前轮应明确表示为空日志',
  );

  // 4) 追加一条 (action, result) 后，下一次组装必须包含该动作与结果。
  memory.record(ROUND0_ACTION, ROUND0_RESULT_OBJECT);
  const oneStepText = findMemorySectionText(await ctx.systemPrompt.assemble({}), PHENOTYPE);
  assert.ok(oneStepText.includes(ROUND0_ACTION), '组装出的记忆应包含已记录的动作');
  assert.ok(oneStepText.includes(ROUND0_RESULT_MARK), '组装出的记忆应包含该动作的结果');
  assert.ok(oneStepText.includes('RPL10') && oneStepText.includes('RPS3'), '每一步组装都应保留 ADG 基因集');

  // 5) 再追加一步：当前轮内「全部先前动作与结果」都要保留，并按发生顺序排列。
  memory.record(ROUND0_ACTION_2, ROUND0_RESULT_2);
  const twoStepText = findMemorySectionText(await ctx.systemPrompt.assemble({}), PHENOTYPE);
  assert.ok(twoStepText.includes(ROUND0_ACTION) && twoStepText.includes(ROUND0_RESULT_MARK));
  assert.ok(twoStepText.includes(ROUND0_ACTION_2) && twoStepText.includes(ROUND0_RESULT_2));
  assert.ok(
    twoStepText.indexOf(ROUND0_ACTION) < twoStepText.indexOf(ROUND0_ACTION_2),
    '同一轮内的动作应按发生顺序渲染（先记录的动作在前）',
  );
  assert.notEqual(twoStepText, afterInitText, '追加记忆后组装出的提示必须发生变化（动态 section）');

  // 6) 结束本轮：当前轮清空、完整轨迹归档，且归档只出现一次。
  memory.endRound();
  const archivedText = findMemorySectionText(await ctx.systemPrompt.assemble({}), PHENOTYPE);
  assert.ok(archivedText.includes(ROUND0_ACTION), '归档轨迹应保留该轮动作');
  assert.ok(archivedText.includes(ROUND0_ACTION_2), '归档轨迹应保留该轮全部动作');
  assert.ok(archivedText.includes(ROUND0_RESULT_MARK) && archivedText.includes(ROUND0_RESULT_2), '归档轨迹应保留该轮结果');
  assert.equal(
    countOccurrences(archivedText, ROUND0_ACTION),
    1,
    '已归档的动作不应在「当前轮」里重复出现（归档必须与当前轮分离）',
  );
  if (typeof memory.snapshot === 'function') {
    const snapshot = memory.snapshot();
    assert.equal(snapshot?.round, 1, '结束一轮后快照的轮次应为 1');
    assert.ok(Array.isArray(snapshot?.archive) && snapshot.archive.length === 1, '结束一轮后应归档 1 轮轨迹');
  }

  // 7) 进入下一轮后仍能读到归档轨迹，同时新动作进入当前轮。
  memory.record(ROUND1_ACTION, ROUND1_RESULT);
  const nextRoundText = findMemorySectionText(await ctx.systemPrompt.assemble({}), PHENOTYPE);
  assert.ok(nextRoundText.includes(ROUND1_ACTION) && nextRoundText.includes(ROUND1_RESULT), '新轮动作应进入当前轮日志');
  assert.ok(nextRoundText.includes(ROUND0_ACTION), '进入新轮后归档轨迹仍可读取');
  assert.equal(countOccurrences(nextRoundText, ROUND0_ACTION), 1, '跨轮后归档轨迹只应渲染一次');

  // 8) 边界与负向契约：缺失目标表型 / 空 ADG 集 / 空动作 / 缺失结果都必须被拒绝。
  assert.throws(() => memory.init({ phenotype: '', adgs: ADGS }), '空目标表型必须被拒绝');
  assert.throws(() => memory.init({ phenotype: PHENOTYPE, adgs: [] }), '空 ADG 基因集必须被拒绝');
  assert.throws(() => memory.record('', 'some result'), '空动作必须被拒绝');
  assert.throws(() => memory.record('An action', undefined), '缺失结果必须被拒绝');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', '本验收只适用于 harness.role=contextMemory 的 Entry');
  assert.equal(typeof runTask, 'function', '集成阶段必须由宿主提供 runTask');

  const memory = await locateMemoryService(ctx);
  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(!allSectionText(baseline).includes(PHENOTYPE), '集成阶段起始时记忆不应带着某次任务的目标表型');

  // 真实回合 1：调用方在本轮追加两步动作，模型可见系统提示必须包含任务初始化信息与这两步日志。
  const first = await runTask({
    prompt: '根据当前动作记忆，说明本轮的目标表型、ADG 基因集，以及已经执行过哪些动作。',
    responses: ['已根据当前动作记忆定位任务目标与已执行动作。'],
    before() {
      memory.init({ phenotype: PHENOTYPE, adgs: ADGS });
      memory.record(ROUND0_ACTION, ROUND0_RESULT_OBJECT);
      memory.record(ROUND0_ACTION_2, ROUND0_RESULT_2);
    },
    after(agent, { requests, events }) {
      assert.ok(requests.length > 0, '真实回合必须产生模型请求');
      assert.ok(
        events.some((event) => event && event.type === 'turn/end' && event.data?.reason?.kind === 'completed'),
        '真实回合必须正常结束',
      );
    },
  });
  assert.ok(first.requests.length > 0, '回合 1 必须捕获到模型请求');
  const firstText = modelVisibleText(first.requests[0]);
  assert.ok(firstText.length > 0, '模型请求必须包含可见的系统提示文本');
  assert.ok(firstText.includes(PHENOTYPE), '真实模型请求应包含任务目标表型');
  assert.ok(firstText.includes('RPL10') && firstText.includes('RPS3'), '真实模型请求应包含 ADG 基因集');
  assert.ok(firstText.includes(ROUND0_ACTION) && firstText.includes(ROUND0_RESULT_MARK), '真实模型请求应包含第一步动作及其结果');
  assert.ok(firstText.includes(ROUND0_ACTION_2) && firstText.includes(ROUND0_RESULT_2), '真实模型请求应包含第二步动作及其结果');
  assert.ok(
    firstText.indexOf(ROUND0_ACTION) < firstText.indexOf(ROUND0_ACTION_2),
    '真实模型请求中的动作应按发生顺序出现',
  );

  // 真实回合 2：结束第 0 轮并写入第 1 轮动作；下一个真实请求必须反映这次状态变化。
  const second = await runTask({
    prompt: '根据更新后的动作记忆，说明上一轮归档的轨迹，以及当前轮已经执行的动作。',
    responses: ['上一轮轨迹已归档，当前轮已记录新的预测动作。'],
    before() {
      memory.endRound();
      memory.record(ROUND1_ACTION, ROUND1_RESULT);
    },
    after(agent, { requests }) {
      assert.ok(requests.length > 0, '真实回合必须产生模型请求');
    },
  });
  assert.ok(second.requests.length > 0, '回合 2 必须捕获到模型请求');
  const secondText = modelVisibleText(second.requests[0]);
  assert.ok(secondText.includes(PHENOTYPE), '新回合仍应携带任务目标表型');
  assert.ok(secondText.includes(ROUND0_ACTION) && secondText.includes(ROUND0_ACTION_2), '新回合应能读到上一轮归档轨迹');
  assert.equal(countOccurrences(secondText, ROUND0_ACTION), 1, '已归档轨迹在新回合只应出现一次');
  assert.ok(secondText.includes(ROUND1_ACTION) && secondText.includes(ROUND1_RESULT), '新回合应包含当前轮新追加的动作');
  assert.ok(!firstText.includes(ROUND1_ACTION), '回合 1 早于该动作写入，不应提前出现（证明上下文由真实记忆状态驱动）');
}