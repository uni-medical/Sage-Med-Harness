// LOCKED: false
/**
 * 独立行为验收：检索式外部记忆 + 短期对话上下文（contextMemory 机制，ChatDrug ReDF）。
 *
 * 论文依据（arXiv:2305.18090 3.2/3.3 节）：
 *   x_R = argmax_{x' in DB} <x_c, x'> ∧ D(x_in, x'; x_t)
 *   - 领域反馈谓词 D 先过滤，再在通过 D 的候选中取与 x_c 相似度最高者；
 *   - 相似度按数据类型可插拔（小分子 Tanimoto 指纹，肽/蛋白 Levenshtein）；
 *   - 每轮把 (x_c, x_R) 作为 in-context 对写入后续 prompt。
 *
 * 本检查只通过真实 ctx 的已注册服务与真实 prompt 组装/真实 Agent 回合验证行为，
 * 不导入插件源码、不复用 tests.mjs。
 */

/** 上一轮被拒绝的候选 x_c（同时作为 x_in 使用）。 */
const X_C = 'c1ccccc1NCC';
/** 删除式候选：n-gram Tanimoto 更高（n=2: 0.800，n=3: 0.778），归一化 Levenshtein 更低（0.818）。 */
const X_R_TANIMOTO = 'c1ccccc1N';
/** 单点替换候选：归一化 Levenshtein 更高（0.909），Tanimoto 更低（0.667 / 0.500）。 */
const X_R_LEVENSHTEIN = 'c1cXccc1NCC';
/** 不满足领域反馈谓词 D 的反例候选。 */
const X_DECOY = 'CCCCCCCC';
const TASK = 'more soluble in water';

/** 领域反馈谓词：保留芳香核心与取代基，拒绝反例候选。 */
function domainFeedback(xIn, cand) {
  return cand !== X_DECOY && cand.includes('N') && cand.length >= 8;
}

function assemblyContexts(assembly) {
  return assembly && Array.isArray(assembly.contexts) ? assembly.contexts : [];
}

function assemblySections(assembly) {
  return assembly && Array.isArray(assembly.sections) ? assembly.sections : [];
}

/** 取一条真实模型请求里 messages[].content 的文本块（不递归收集整对象字符串）。 */
function modelVisibleText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

/**
 * 解析插件注册的上下文记忆服务。
 * 服务名由源码 `ctx.provide(`${PREFIX}Memory`, ...)` 声明，上下文名同族。
 */
function resolveMemoryService(ctx, assert, prefix) {
  const tried = [`${prefix}Memory`, 'chatdrugRedfMemory'];
  for (const name of tried) {
    let value;
    try {
      value = ctx.reflect.get(name);
    } catch {
      value = undefined;
    }
    if (value && typeof value === 'object') return { name, service: value };
  }
  assert.ok(
    false,
    `真实 Profile 中没有注册带插件前缀的上下文记忆服务（尝试过 ${tried.join(', ')}）；` +
      '该 Entry 声明的外部记忆/检索服务必须可被 ctx.reflect.get 读取',
  );
  return { name: '', service: null };
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory');

  const { service } = resolveMemoryService(ctx, assert, 'chatdrugRedf');
  for (const method of ['setCandidates', 'addCandidates', 'candidateCount', 'retrieve', 'recordRound', 'rounds', 'clearRounds', 'renderContext']) {
    assert.equal(typeof service[method], 'function', `上下文记忆服务必须提供 ${method}()`);
  }
  assert.ok(
    service.dataType === 'molecule' || service.dataType === 'sequence',
    `数据类型必须是 molecule 或 sequence，实际为 ${String(service.dataType)}`,
  );

  // ---- 机制 1：外部记忆库（候选药物字符串集合）真实保存状态 ----
  service.setCandidates([X_C, X_R_TANIMOTO]);
  assert.equal(service.candidateCount(), 2, 'setCandidates 必须替换外部记忆库内容');
  service.addCandidates([X_R_LEVENSHTEIN, X_DECOY]);
  assert.equal(service.candidateCount(), 4, 'addCandidates 必须扩展外部记忆库');

  // ---- 机制 2：领域反馈 D 先过滤，x_c 自身不得被检索 ----
  const feedbackCalls = [];
  const filtered = service.retrieve({
    xIn: X_C,
    xCurrent: X_C,
    task: TASK,
    feedbackFn: (xIn, cand, task) => {
      feedbackCalls.push([xIn, cand, task]);
      return cand === X_R_TANIMOTO;
    },
  });
  assert.ok(filtered, '存在满足 D 的候选时检索必须返回结果');
  assert.equal(filtered.candidate, X_R_TANIMOTO, 'D 只接受 X_R_TANIMOTO 时检索必须返回它');
  assert.notEqual(filtered.candidate, X_C, '被拒绝的当前候选自身不得作为检索结果');
  assert.notEqual(filtered.candidate, X_DECOY, '不满足 D 的候选必须被过滤');
  const feedbackCall = feedbackCalls.find(([, cand]) => cand === X_R_TANIMOTO);
  assert.ok(feedbackCall, '领域反馈谓词必须对候选逐个求值');
  assert.equal(feedbackCall[0], X_C, 'D 的第一个参数必须是 x_in（论文 D(x_in, x\'; x_t)）');
  assert.equal(feedbackCall[2], TASK, 'D 必须收到本轮任务描述 x_t');

  assert.equal(
    service.retrieve({ xIn: X_C, xCurrent: X_C, task: TASK, feedbackFn: () => false }),
    null,
    '没有候选满足 D 时检索必须返回 null（不能退回最高相似度候选）',
  );

  // ---- 机制 3：按数据类型的可插拔相似度决定 x_R ----
  // 同一组候选在 Tanimoto 与 Levenshtein 下的最高分候选不同（见文件头注释的数值）。
  const best = service.retrieve({ xIn: X_C, xCurrent: X_C, task: TASK, feedbackFn: domainFeedback });
  assert.ok(best, 'D 通过多个候选时必须返回其中相似度最高者');
  const expected = service.dataType === 'sequence' ? X_R_LEVENSHTEIN : X_R_TANIMOTO;
  const unexpected = service.dataType === 'sequence' ? X_R_TANIMOTO : X_R_LEVENSHTEIN;
  assert.equal(
    best.candidate,
    expected,
    `数据类型 ${service.dataType} 必须使用其配置的相似度排序：期望 ${expected}，得到 ${best.candidate}`,
  );
  assert.notEqual(best.candidate, unexpected, '相似度排序必须区分两种度量，不能只取候选顺序或首个通过 D 者');
  assert.ok(
    typeof best.similarity === 'number' && best.similarity > 0 && best.similarity <= 1,
    `相似度必须是 (0,1] 内的数值，实际为 ${String(best.similarity)}`,
  );

  // ---- 机制 4：短期对话记忆保存 (x_c, x_R) 对并动态渲染进真实 prompt 组装 ----
  service.clearRounds();
  assert.equal(service.rounds().length, 0, 'clearRounds 必须清空短期对话记忆');
  const before1 = await ctx.systemPrompt.assemble({});
  const ctxBefore = assemblyContexts(before1).find((c) => c && typeof c.name === 'string' && /:memory$/.test(c.name));
  if (ctxBefore) {
    assert.equal(String(ctxBefore.text).trim(), '', '未记录任何轮次时记忆上下文必须为空，不能注入陈旧状态');
  }

  service.recordRound({ xCurrent: X_C, xRetrieved: best.candidate, similarity: best.similarity });
  const rounds1 = service.rounds();
  assert.equal(rounds1.length, 1, '每轮必须保存一条 (x_c, x_R) 记录');
  assert.equal(rounds1[0].xCurrent, X_C, '轮次记录必须保存上一轮输出 x_c');
  assert.equal(rounds1[0].xRetrieved, best.candidate, '轮次记录必须保存检索结果 x_R');

  const assembled1 = await ctx.systemPrompt.assemble({});
  const memory1 = assemblyContexts(assembled1).find((c) => c && typeof c.name === 'string' && /:memory$/.test(c.name));
  assert.ok(memory1, '记录轮次后必须注册真实 prompt 上下文条目（x_c / x_R in-context 对）');
  const prefix = memory1.name.slice(0, -':memory'.length);
  assert.ok(prefix.length > 0, '上下文条目必须带插件前缀，实际为 ' + memory1.name);
  assert.ok(
    assemblySections(assembled1).some((s) => s && typeof s.name === 'string' && s.name.startsWith(prefix + ':') && String(s.text).trim().length > 0),
    '同一插件前缀下必须存在非空的静态策略 section',
  );
  const text1 = String(memory1.text);
  assert.ok(text1.includes(X_C), '注入的上下文必须包含上一轮被拒绝的输出 x_c');
  assert.ok(text1.includes(best.candidate), '注入的上下文必须包含检索到的相似且正确的 x_R');
  assert.ok(!text1.includes(X_DECOY), '不满足 D 的候选不得进入注入的上下文');
  assert.ok(text1.trim().length > 0, '记录轮次后记忆上下文不能为空');

  // 更新后立即反映在 assemble 结果中（不重新注册插件）。
  service.recordRound({ xCurrent: X_C, xRetrieved: X_R_LEVENSHTEIN, similarity: 0.909 });
  assert.equal(service.rounds().length, 2, '第二轮必须追加而不是替换');
  const assembled2 = await ctx.systemPrompt.assemble({});
  const memory2 = assemblyContexts(assembled2).find((c) => c && typeof c.name === 'string' && /:memory$/.test(c.name));
  assert.ok(memory2, '第二轮后记忆上下文条目仍必须存在');
  const text2 = String(memory2.text);
  assert.notEqual(text2, text1, '记录新轮次后 assemble 结果必须立即变化（动态文本，而非静态快照）');
  assert.ok(text2.includes(X_R_LEVENSHTEIN), '最新一轮的 x_R 必须出现在注入上下文中');
  assert.ok(
    service.renderContext().includes(X_R_LEVENSHTEIN),
    '服务自身的渲染必须与注入 prompt 的上下文一致',
  );

  service.clearRounds();
  const assembled3 = await ctx.systemPrompt.assemble({});
  const memory3 = assemblyContexts(assembled3).find((c) => c && typeof c.name === 'string' && /:memory$/.test(c.name));
  assert.ok(
    !memory3 || String(memory3.text).trim() === '',
    '清空轮次后 assemble 结果不得继续注入旧的 (x_c, x_R) 对',
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要宿主提供的 runTask');

  const { service } = resolveMemoryService(ctx, assert, 'chatdrugRedf');
  const plan = {
    retrieved: '',
    requestText: '',
  };

  const result = await runTask({
    prompt: '上一轮候选已被拒绝，请依据相似且正确的参考候选给出新的编辑结果。',
    responses: ['依据参考候选，新的编辑结果为 c1cXccc1NCC。'],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent');
      // 真实服务调用：写入外部记忆库，并用领域反馈 D 决定本轮检索结果。
      service.setCandidates([X_C, X_R_TANIMOTO, X_R_LEVENSHTEIN, X_DECOY]);
      assert.equal(service.candidateCount(), 4, '任务开始前外部记忆库必须真的持有候选集合');
      const pick = service.retrieve({
        xIn: X_C,
        xCurrent: X_C,
        task: TASK,
        // 只接受单点替换候选：D 必须覆盖相似度排序，否则会返回 Tanimoto 更高的 X_R_TANIMOTO。
        feedbackFn: (xIn, cand) => cand === X_R_LEVENSHTEIN,
      });
      assert.ok(pick, '任务输入阶段必须能检索到满足 D 的候选');
      assert.equal(pick.candidate, X_R_LEVENSHTEIN, 'D 必须压过相似度排序决定本轮 x_R');
      service.recordRound({ xCurrent: X_C, xRetrieved: pick.candidate, similarity: pick.similarity });
      plan.retrieved = pick.candidate;
      const assembled = await ctx.systemPrompt.assemble({});
      const memory = assemblyContexts(assembled).find((c) => c && typeof c.name === 'string' && /:memory$/.test(c.name));
      assert.ok(memory, '任务开始前真实 prompt 组装必须包含记忆上下文条目');
      assert.ok(String(memory.text).includes(plan.retrieved), '任务开始前记忆上下文必须携带本轮 x_R');
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合必须产生至少一个模型请求');
      assert.ok(Array.isArray(events) && events.length >= 1, '真实回合必须产生会话事件');
      plan.requestText = modelVisibleText(requests[0]);
      assert.ok(plan.requestText.length > 0, '第一个模型请求必须携带可见正文');
      assert.ok(
        plan.requestText.includes(plan.retrieved),
        '模型实际收到的请求必须包含检索到的相似且正确的 x_R',
      );
      assert.ok(
        plan.requestText.includes(X_C),
        '模型实际收到的请求必须包含上一轮被拒绝的输出 x_c（构成 in-context 对）',
      );
      assert.ok(
        !plan.requestText.includes(X_DECOY),
        '被领域反馈 D 过滤掉的候选不得出现在模型可见正文中',
      );
      assert.equal(
        countOccurrences(plan.requestText, X_C),
        1,
        '同一条请求正文中 (x_c) 提及必须去重，不得重复注入同一轮记忆',
      );
      // 真实服务调用：回读短期记忆状态，确认本回合确实由该机制驱动。
      const rounds = service.rounds();
      assert.equal(rounds.length, 1, '真实回合期间短期记忆必须保留本轮 (x_c, x_R) 对');
      assert.equal(rounds[0].xRetrieved, plan.retrieved, '短期记忆保存的 x_R 必须与注入上下文一致');
    },
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask 必须返回真实 requests');
  const firstRequest = result.requests[0];
  assert.ok(firstRequest && Array.isArray(firstRequest.messages), '第一个请求必须保留原始 DSH 消息');
  assert.ok(
    modelVisibleText(firstRequest) === plan.requestText,
    'after 阶段检查的请求正文必须与 runTask 返回的原始请求一致',
  );
}