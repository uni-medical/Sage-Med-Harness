// LOCKED: false
// 独立验收：ClinicalAgents MCTS 式编排扩展服务（不替换 AgentFactory）。
// 论文依据：ClinicalAgents 的 Clinical Orchestrator 以工作记忆 M_t = <E_t,H_t,tau_t> 为状态，
// top-K 候选 + N 次 rollout 的折扣回报均值估计 Q，按 Q + lambda*prior 选动作（PUCT 变体），
// 以 R = alpha*max(0,dE_m) + beta*max(0,dc) - gamma*I[无信息] 计奖励；E_m 非空时回溯并给出阶段；
// 选中终止动作或达到 eta 时结束。本 Entry 声明为扩展服务 + 带前缀 prompt 上下文，保留原生 Agent。
// 因此本检查验证：机制数学与状态机在真实宿主中正确执行；服务产出的工作记忆实际进入真实
// 模型可见提示；状态输入变化会改变模型可见上下文；反例（无缺失证据/无信息动作/终止判定/
// 非法输入）不会被误触发。

const SERVICE = 'clinicalagentsMctsOrchestrator';

function near(a, b, eps = 1e-9) {
  return Math.abs(Number(a) - Number(b)) <= eps;
}

function requestText(request) {
  const blocks = [];
  const messages = (request && Array.isArray(request.messages)) ? request.messages : [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') blocks.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') blocks.push(block.text);
      }
    }
  }
  return blocks.join('\n');
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  }
  return '';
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

function findWorkingMemoryContext(assembled) {
  const contexts = (assembled && Array.isArray(assembled.contexts)) ? assembled.contexts : [];
  const named = contexts.filter((c) => c && typeof c.name === 'string');
  const primary = named.find((c) => /^clinicalagents.*WorkingMemory$/i.test(c.name));
  return primary || named.find((c) => /WorkingMemory$/.test(c.name)) || null;
}

function topKPriors(priors, topK) {
  return priors
    .map((entry, index) => ({ action: entry.action, prior: entry.prior, index }))
    .sort((a, b) => (b.prior - a.prior) || (a.index - b.index))
    .slice(0, Math.min(topK, priors.length));
}

function publishWorkingMemory(ctx, stateKey, memory) {
  // 插件源码通过 ctx[PREFIX + 'State'] 读取提示状态；这是它声明的状态通道。
  ctx[stateKey] = memory;
}

/** 真实 Profile：逐项验证声明的 MCTS 机制，而不是只确认服务存在。 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'Entry 角色必须为 orchestration');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `真实 Profile 必须通过 ctx.provide 暴露 ${SERVICE}`);
  for (const method of ['createWorkingMemory', 'planStep', 'advance', 'computeReward', 'shouldBacktrack', 'isTerminal', 'summarize']) {
    assert.equal(typeof svc[method], 'function', `编排服务缺少 ${method}()`);
  }

  const cfg = svc.config;
  assert.ok(cfg && typeof cfg === 'object', '编排服务必须暴露实际生效配置');
  for (const key of ['topK', 'rollouts', 'maxSteps', 'lambda', 'alpha', 'beta', 'gamma', 'discount', 'maxTrajectory']) {
    assert.ok(Number.isFinite(cfg[key]), `config.${key} 必须是有限数值`);
  }
  assert.ok(cfg.topK >= 1 && cfg.rollouts >= 1 && cfg.maxSteps >= 1, 'topK/rollouts/maxSteps 必须为正');
  assert.ok(cfg.lambda > 0, 'lambda 必须为正，PUCT 变体才同时使用 Q 与先验');
  assert.ok(cfg.discount > 0 && cfg.discount <= 1, 'discount 必须在 (0,1]');
  assert.ok(cfg.alpha >= 0 && cfg.beta >= 0 && cfg.gamma >= 0, '奖励权重必须非负');

  // 工作记忆快照：复制语义与输入边界。
  const sourceEvidence = ['fever'];
  const mem = svc.createWorkingMemory({
    evidence: sourceEvidence,
    hypotheses: ['pneumonia'],
    trajectory: ['perceive'],
    confidence: 0.35,
    missing: ['ct'],
  });
  sourceEvidence.push('mutated-after-create');
  assert.equal(mem.evidence.length, 1, '工作记忆必须复制证据数组，不能持有调用方引用');
  assert.equal(mem.evidence[0], 'fever');
  assert.throws(() => svc.createWorkingMemory({ evidence: 'fever' }), /evidence/, '非数组证据必须被拒绝');
  assert.throws(() => svc.createWorkingMemory({ confidence: 1.5 }), /confidence/, '越界置信度必须被拒绝');

  // top-K：按先验降序、同分保持输入顺序、截断到 min(topK,n)。
  const priors = [
    { action: 'a', prior: 0.10 },
    { action: 'b', prior: 0.90 },
    { action: 'c', prior: 0.50 },
    { action: 'd', prior: 0.30 },
  ];
  const policy = { a: [1, 0], b: [0], c: [0.2, 0.6], d: [0.5] };
  const calls = [];
  const rollout = (action) => {
    calls.push(action);
    return policy[action].slice();
  };
  const step = svc.planStep({ memory: mem, priors, stageMap: { ct: 'imaging' } }, rollout);
  const expectedCandidates = topKPriors(priors, cfg.topK);
  const k = expectedCandidates.length;
  assert.equal(step.candidates.length, k, '候选数必须等于 min(topK, 先验数)');
  assert.equal(step.candidates.map((c) => c.action).join(','), expectedCandidates.map((c) => c.action).join(','), 'top-K 候选必须按先验排序');
  for (const candidate of expectedCandidates) {
    assert.equal(calls.filter((action) => action === candidate.action).length, cfg.rollouts, `${candidate.action} 必须执行 N 次 rollout`);
  }
  assert.equal(calls.length, k * cfg.rollouts, 'rollout 总次数必须为 K*N');

  // Q = 折扣回报均值；选择 = argmax(Q + lambda*prior)。
  const qOf = (action) => policy[action].reduce((sum, reward, index) => sum + Math.pow(cfg.discount, index) * reward, 0);
  for (const candidate of step.candidates) {
    assert.ok(near(candidate.q, qOf(candidate.action)), `${candidate.action} 的 Q 必须等于折扣回报均值`);
    const sourcePrior = priors.find((p) => p.action === candidate.action);
    assert.ok(near(candidate.prior, sourcePrior.prior), `${candidate.action} 必须保留外部先验`);
  }
  const scores = expectedCandidates.map((candidate) => qOf(candidate.action) + cfg.lambda * candidate.prior);
  const bestIndex = scores.indexOf(Math.max(...scores));
  const expectedAction = expectedCandidates[bestIndex].action;
  assert.equal(step.action, expectedAction, '选中动作必须是 max(Q + lambda*prior)');
  assert.ok(near(step.q, qOf(expectedAction)), '返回的 Q 必须对应选中动作');
  assert.ok(near(step.score, scores[bestIndex]), '返回分数必须等于 Q + lambda*prior');
  assert.equal(step.backtrack, true, '缺失证据非空时必须触发回溯');
  assert.equal(step.backtrackStage, 'imaging', '缺失证据类型必须映射到回退阶段');

  // 反例：Q 相同时先验决定选择；先验相同时 Q 决定选择（证明两项都真实参与）。
  const priorDecides = svc.planStep({ memory: mem, priors: [{ action: 'x', prior: 0.9 }, { action: 'y', prior: 0.1 }] }, () => [0]);
  assert.equal(priorDecides.action, 'x', 'Q 相同时必须先验更高者胜出');
  const qDecides = svc.planStep({ memory: mem, priors: [{ action: 'x', prior: 0.5 }, { action: 'y', prior: 0.5 }] }, (action) => (action === 'y' ? [1] : [0]));
  assert.equal(qDecides.action, 'y', '先验相同时必须 Q 更高者胜出');

  // 折扣：越早的奖励权重越高。
  const flat = svc.createWorkingMemory({});
  const single = (rewards) => svc.planStep({ memory: flat, priors: [{ action: 'only', prior: 1 }] }, () => rewards.slice()).q;
  const early = single([1, 0]);
  const late = single([0, 1]);
  assert.ok(near(early, 1) && near(late, cfg.discount), '折扣回报必须按 gamma^k 衰减');
  if (cfg.discount < 1) assert.ok(early > late, 'discount<1 时早奖励回报必须更高');

  // 奖励函数三项与无信息惩罚阈值。
  const prev = svc.createWorkingMemory({ missing: ['a', 'b'], confidence: 0.2 });
  const fewerMissing = svc.createWorkingMemory({ missing: ['a'], confidence: 0.2 });
  assert.ok(near(svc.computeReward(prev, fewerMissing), cfg.alpha * 1), 'Δ缺失证据减少必须给 alpha 奖励');
  const moreConfident = svc.createWorkingMemory({ missing: [], confidence: 0.5 });
  assert.ok(near(svc.computeReward(prev, moreConfident), cfg.alpha * 2 + cfg.beta * 0.3), '同时减少缺失并提升置信度必须累加');
  const confidenceOnly = svc.createWorkingMemory({ missing: ['a', 'b'], confidence: 0.5 });
  assert.ok(near(svc.computeReward(prev, confidenceOnly), cfg.beta * 0.3), '仅置信度提升必须给 beta 奖励');
  const uninformative = svc.createWorkingMemory({ missing: ['a', 'b', 'c'], confidence: 0.2 });
  assert.ok(near(svc.computeReward(prev, uninformative), -cfg.gamma), '缺失证据增加且置信度不升必须罚 gamma');
  const bothFlat = svc.createWorkingMemory({ missing: ['a', 'b'], confidence: 0.2 });
  assert.ok(near(svc.computeReward(prev, bothFlat), -cfg.gamma), '完全无信息动作必须罚 gamma');

  // 执行后的状态推进：证据去重、假设合并、缺失替换、轨迹追加、奖励与 computeReward 一致。
  const advanced = svc.advance(prev, {
    addEvidence: ['c', 'c'],
    addHypotheses: ['h1'],
    missing: ['a'],
    confidence: 0.6,
    action: 'order-ct',
  });
  assert.equal(advanced.memory.evidence.join(','), 'c', '证据必须去重合并');
  assert.equal(advanced.memory.hypotheses.join(','), 'h1', '假设必须合并');
  assert.equal(advanced.memory.missing.join(','), 'a', '缺失证据必须按更新替换');
  assert.equal(advanced.memory.trajectory[advanced.memory.trajectory.length - 1], 'order-ct', '动作必须写入轨迹');
  assert.ok(near(advanced.reward, cfg.alpha * 1 + cfg.beta * 0.4), 'advance 奖励必须与 R 公式一致');
  assert.throws(() => svc.advance(prev, { confidence: 5 }), /confidence/, '越界更新必须被拒绝');

  // 轨迹上限边界（maxTrajectory 必须实际生效）。
  const longTrajectory = Array.from({ length: cfg.maxTrajectory }, (_, index) => `s${index}`);
  const trimmed = svc.advance({ trajectory: longTrajectory }, { action: 'z' });
  assert.equal(trimmed.memory.trajectory.length, cfg.maxTrajectory, '轨迹长度必须被 maxTrajectory 截断');
  assert.equal(trimmed.memory.trajectory[trimmed.memory.trajectory.length - 1], 'z', '新动作必须保留在轨迹末尾');
  assert.equal(trimmed.memory.trajectory[0], 's1', '必须从头部丢弃最旧动作');

  // 回溯反例：缺失集合为空时不得回溯，也不得给出阶段。
  const clean = svc.createWorkingMemory({ missing: [], confidence: 0.9 });
  const cleanStep = svc.planStep({ memory: clean, priors: [{ action: 'term', prior: 1 }], stageMap: { ct: 'imaging', default: 'perception' } }, () => [0]);
  assert.equal(cleanStep.backtrack, false, '缺失证据为空时不得触发回溯');
  assert.equal(cleanStep.backtrackStage, null, '无缺失证据时不得给出回退阶段');
  assert.equal(svc.shouldBacktrack(clean), false);
  const defaultStage = svc.planStep({ memory: svc.createWorkingMemory({ missing: ['unknown'] }), priors: [{ action: 'go', prior: 1 }], stageMap: { default: 'perception' } }, () => [0]);
  assert.equal(defaultStage.backtrack, true);
  assert.equal(defaultStage.backtrackStage, 'perception', '无精确映射时必须使用声明的默认回退阶段');
  assert.equal(svc.planStep({ memory: svc.createWorkingMemory({ missing: ['unknown'] }), priors: [{ action: 'go', prior: 1 }] }, () => [0]).backtrackStage, null, '无 stageMap 时不得伪造回退阶段');

  // 终止判定与非法输入。
  assert.equal(svc.isTerminal('term', ['term']), true, '终止动作必须被识别');
  assert.equal(svc.isTerminal('other', ['term']), false);
  assert.equal(svc.isTerminal('term', undefined), false, '无终止动作表时不得误判终止');
  assert.throws(() => svc.planStep({ memory: clean, priors: [] }, () => [0]), /priors/, '空先验必须被拒绝');
  assert.throws(() => svc.planStep({ memory: clean, priors: [{ action: 'a', prior: -1 }] }, () => [0]), /prior/, '负先验必须被拒绝');
  assert.throws(() => svc.planStep({ memory: clean, priors: [{ action: 'a', prior: 1 }] }, null), /rollout/, '缺少 rollout 函数必须被拒绝');

  // 确定性：同一输入两次结果一致，且不修改输入工作记忆。
  const memorySnapshot = JSON.stringify(mem);
  const first = svc.planStep({ memory: mem, priors, stageMap: { ct: 'imaging' } }, rollout);
  const second = svc.planStep({ memory: mem, priors, stageMap: { ct: 'imaging' } }, rollout);
  assert.equal(JSON.stringify(first), JSON.stringify(second), '相同输入必须得到确定性结果');
  assert.equal(JSON.stringify(mem), memorySnapshot, 'planStep 不得修改调用方工作记忆');

  // 带前缀 prompt 上下文：必须真实渲染服务产出的工作记忆状态。
  const assembled = await ctx.systemPrompt.assemble({});
  const contextEntry = findWorkingMemoryContext(assembled);
  assert.ok(contextEntry, '必须注册带前缀的 WorkingMemory prompt 上下文');
  assert.ok(/WorkingMemory$/.test(contextEntry.name), 'prompt 上下文名必须带 WorkingMemory 前缀');
  assert.equal(typeof contextEntry.text, 'string', 'prompt 上下文必须产出文本');
  const prefix = contextEntry.name.replace(/WorkingMemory$/, '');
  const stateKey = `${prefix}State`;
  const renderedState = svc.createWorkingMemory({
    evidence: ['fever', 'ct'],
    hypotheses: ['pneumonia'],
    missing: ['sputum'],
    confidence: 0.73,
    trajectory: ['order-ct'],
  });
  publishWorkingMemory(ctx, stateKey, renderedState);
  const assembledWithState = await ctx.systemPrompt.assemble({});
  const rendered = (assembledWithState.contexts || []).find((c) => c && c.name === contextEntry.name);
  assert.ok(rendered && typeof rendered.text === 'string', '状态写入后上下文必须可再次组装');
  assert.ok(rendered.text.includes(`${prefix} working memory snapshot`), 'prompt 必须标注工作记忆快照前缀');
  assert.ok(rendered.text.includes('evidence(2): fever, ct'), 'prompt 必须包含真实证据集');
  assert.ok(rendered.text.includes('hypotheses(1): pneumonia'), 'prompt 必须包含真实假设集');
  assert.ok(rendered.text.includes('missing(1): sputum'), 'prompt 必须包含缺失证据');
  assert.ok(rendered.text.includes('confidence: 0.730'), 'prompt 必须包含置信度');
  assert.ok(rendered.text.includes('trajectory(1): order-ct'), 'prompt 必须包含动作轨迹');
  try { delete ctx[stateKey]; } catch { /* 状态通道清理失败不改变验收结论 */ }
}

/** 另一个全新真实 Profile：真实 Agent 回合内，服务产出的决策状态必须改变模型可见上下文。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'Entry 角色必须为 orchestration');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.planStep === 'function', `真实 Profile 必须可读取 ${SERVICE} 服务`);

  const initialAssembly = await ctx.systemPrompt.assemble({});
  const contextEntry = findWorkingMemoryContext(initialAssembly);
  assert.ok(contextEntry, '集成前必须已注册带前缀的 WorkingMemory prompt 上下文');
  const prefix = contextEntry.name.replace(/WorkingMemory$/, '');
  const stateKey = `${prefix}State`;
  const header = `${prefix} working memory snapshot`;
  const prompt1 = '请依据当前工作记忆快照决定下一步临床动作，并说明依据。';
  const prompt2 = '依据更新后的工作记忆重新规划下一步。';

  // 阶段一：真实服务执行论文控制环的一步（选动作 -> 执行 -> 更新工作记忆）。
  const memoryA = svc.createWorkingMemory({
    evidence: ['fever', 'cough'],
    hypotheses: ['pneumonia'],
    missing: ['ct'],
    confidence: 0.35,
  });
  const priorsA = [
    { action: 'order-ct', prior: 0.55 },
    { action: 'treat-now', prior: 0.30 },
    { action: 'refer', prior: 0.15 },
  ];
  const returnsA = { 'order-ct': [0.2, 0.6], 'treat-now': [0.1], refer: [0] };
  let rolloutsA = 0;
  const planA = svc.planStep({ memory: memoryA, priors: priorsA, stageMap: { ct: 'imaging' } }, (action) => {
    rolloutsA += 1;
    return returnsA[action].slice();
  });
  const candidatesA = topKPriors(priorsA, svc.config.topK);
  assert.equal(planA.candidates.length, candidatesA.length, '集成中 top-K 候选数必须与先验/配置一致');
  assert.equal(rolloutsA, candidatesA.length * svc.config.rollouts, '集成中每个候选必须执行 N 次 rollout');
  const scoresA = candidatesA.map((candidate) => {
    const q = returnsA[candidate.action].reduce((sum, reward, index) => sum + Math.pow(svc.config.discount, index) * reward, 0);
    return { action: candidate.action, score: q + svc.config.lambda * candidate.prior };
  });
  const expectedA = scoresA.reduce((best, current) => (current.score > best.score ? current : best), { score: -Infinity });
  assert.equal(planA.action, expectedA.action, '集成选出的动作必须由 Q + lambda*prior 独立复算得到');
  assert.equal(planA.backtrack, true, '集成输入存在缺失证据，必须触发回溯');
  assert.equal(planA.backtrackStage, 'imaging', '集成输入的回退阶段必须由缺失证据映射得到');

  const advanced = svc.advance(memoryA, {
    addEvidence: ['ct: dense consolidation'],
    missing: [],
    confidence: 0.82,
    action: planA.action,
  });
  assert.equal(advanced.memory.trajectory.join(','), planA.action, '服务选中的动作必须进入工作记忆轨迹');
  assert.equal(svc.shouldBacktrack(advanced.memory), false, '执行后缺失证据清空，不得再触发回溯');
  const evidenceLine = `evidence(3): ${advanced.memory.evidence.join(', ')}`;
  const trajectoryLine = `trajectory(1): ${advanced.memory.trajectory.join(' -> ')}`;

  // 真实 Agent 回合：before 中调用真实服务得到状态并写入插件声明的 prompt 状态通道。
  const task1 = await runTask({
    prompt: prompt1,
    responses: ['下一步：执行服务选中的动作，并复核新证据。'],
    before: async (agent) => {
      assert.ok(agent, 'runTask 必须提供真实 Agent 句柄');
      publishWorkingMemory(ctx, stateKey, advanced.memory);
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实 Agent 回合必须产生模型请求');
      const text = requestText(requests[0]);
      assert.equal(countOccurrences(text, header), 1, '单个真实请求内工作记忆快照只能注入一次');
      assert.equal(countOccurrences(text, prompt1), 1, '单个真实请求内用户输入只能出现一次');
      for (const line of [
        evidenceLine,
        'hypotheses(1): pneumonia',
        'missing(0): none',
        'confidence: 0.820',
        trajectoryLine,
      ]) {
        assert.ok(text.includes(line), `模型可见提示必须包含服务状态行：${line}`);
      }
      const userEvent = events.find((event) => event && event.type === 'user/message' && messageText(event.data && event.data.content).includes(prompt1));
      assert.ok(userEvent, '真实用户消息事件必须携带本次任务输入');
      assert.ok(events.some((event) => event && event.type === 'assistant/message'), '真实回合必须产生 assistant 消息事件');
    },
  });
  assert.ok(task1 && Array.isArray(task1.requests) && task1.requests.length >= 1, 'runTask 必须返回真实请求');

  // 阶段二：改变机制输入（缺失证据与置信度），模型可见上下文必须随之改变且不留旧状态。
  const memoryB = svc.createWorkingMemory({
    evidence: ['fever'],
    hypotheses: ['pneumonia', 'bronchitis'],
    missing: ['ct', 'sputum culture'],
    confidence: 0.4,
    trajectory: ['order-ct'],
  });
  const planB = svc.planStep({
    memory: memoryB,
    priors: [{ action: 'perception', prior: 1 }],
    stageMap: { 'sputum culture': 'perception', ct: 'imaging' },
  }, () => [0]);
  assert.equal(planB.backtrack, true, '新状态缺失证据非空，必须触发回溯');
  assert.equal(planB.backtrackStage, 'imaging', '回溯阶段必须来自缺失证据的映射');
  assert.equal(svc.shouldBacktrack(memoryB), true);

  const task2 = await runTask({
    prompt: prompt2,
    responses: ['下一步：回到信息采集阶段补齐缺失证据。'],
    before: async (agent) => {
      assert.ok(agent, 'runTask 必须提供真实 Agent 句柄');
      publishWorkingMemory(ctx, stateKey, memoryB);
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '第二个真实回合必须产生模型请求');
      const text = requestText(requests[0]);
      assert.equal(countOccurrences(text, header), 1, '第二个真实请求内工作记忆快照只能注入一次');
      assert.equal(countOccurrences(text, prompt2), 1, '第二个真实请求内用户输入只能出现一次');
      for (const line of [
        'evidence(1): fever',
        'hypotheses(2): pneumonia, bronchitis',
        'missing(2): ct, sputum culture',
        'confidence: 0.400',
        'trajectory(1): order-ct',
      ]) {
        assert.ok(text.includes(line), `状态变化后模型可见提示必须包含：${line}`);
      }
      assert.equal(countOccurrences(text, 'ct: dense consolidation'), 0, '新状态不得残留上一状态的证据');
      assert.equal(countOccurrences(text, 'confidence: 0.820'), 0, '新状态不得残留上一状态的置信度');
      const userEvent = events.find((event) => event && event.type === 'user/message' && messageText(event.data && event.data.content).includes(prompt2));
      assert.ok(userEvent, '第二个真实用户消息事件必须携带本次任务输入');
    },
  });
  assert.ok(task2 && Array.isArray(task2.requests) && task2.requests.length >= 1, 'runTask 必须返回第二个真实请求');

  // 收尾：确认插件状态通道可被清理，不影响后续任务。
  try { delete ctx[stateKey]; } catch { /* 清理失败不影响机制断言 */ }
}