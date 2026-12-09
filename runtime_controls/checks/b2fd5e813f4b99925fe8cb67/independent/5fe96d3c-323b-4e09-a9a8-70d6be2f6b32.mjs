// LOCKED: false
/**
 * DrugSAGE 跨任务记忆（contextMemory）真实宿主验收。
 *
 * 论文依据：经验记忆 Z=(R,H,Q) 记录解 / 精修 / 执行三类跨任务证据，并以紧凑摘要进入
 * 之后的模型上下文（§3.2、§3.3）；路由用任务签名（类型、指标、log 规模、描述相似度）
 * 选最近邻任务的最佳已验证解，修复按错误签名匹配已验证修复（§3.4、附录 I）。
 *
 * 本文件不导入插件源码或自测：所有行为都通过当前 Profile 中已安装插件注册的
 * systemPrompt 段与真实提供者服务（ctx.reflect.get）验证；纯函数数值由本文件用论文
 * 公式独立复算。runtimeCheck 验证写入→提示立即变化、三层摘要、迁移/采样/修复/路由
 * 的输入-输出关系与边界；integrationCheck 在另一个全新 Profile 中用确定性模型响应
 * 驱动真实 Agent 回合，确认记忆摘要真实进入模型可见上下文并随写入更新、跨会话保留、
 * 单请求正文内不重复注入。
 */

const SERVICE = 'drugsage-memory-store';
const MARKER = 'Z=(R,H,Q)';

const isTextBlock = (b) => b && b.type === 'text' && typeof b.text === 'string';

/** 只读取消息 content 中的文本块；不递归收集对象字符串。 */
function blockText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter(isTextBlock).map((b) => b.text).join('\n');
  return '';
}

/** 单个真实模型请求的正文（messages[].content 文本块）。 */
function requestBody(request) {
  return (request?.messages ?? []).map((m) => blockText(m?.content)).join('\n');
}

function occurrences(hay, needle) {
  if (typeof hay !== 'string' || needle === '') return 0;
  let n = 0;
  let at = 0;
  while ((at = hay.indexOf(needle, at)) !== -1) {
    n += 1;
    at += needle.length;
  }
  return n;
}

/** 真实装配结果中的记忆摘要段（按声明的前缀或摘要标记识别，不绑定旧 Entry ID）。 */
function memorySections(assembled) {
  return (assembled?.sections ?? []).filter((s) => {
    const name = typeof s?.name === 'string' ? s.name : '';
    const text = typeof s?.text === 'string' ? s.text : '';
    return name.startsWith('drugsage-memory') || text.includes(MARKER);
  });
}

/** 接受 R=1 / 1 solutions / solutions: 1 这类等价写法，验证的是计数而不是排版。 */
function shownCount(text, letter, word, n) {
  return (
    new RegExp(`\\b${letter}\\s*[=:]\\s*${n}\\b`).test(text) ||
    new RegExp(`\\b${n}\\s+${word}s?\\b`, 'i').test(text) ||
    new RegExp(`\\b${word}s?\\s*[=:]\\s*${n}\\b`, 'i').test(text)
  );
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function mad(values) {
  const m = median(values);
  return median(values.map((v) => Math.abs(v - m)));
}

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x));
}

/** 论文附录 I.1：方向对齐 → median/MAD 稳健标准化 → sigmoid 映射到 [-1,1]。 */
function paperStandardize(rawScores, higherIsBetter) {
  const aligned = rawScores.map((s) => (higherIsBetter ? s : -s));
  const m = median(aligned);
  const scale = Math.max(mad(aligned), 1e-9);
  return aligned.map((s) => 2 * sigmoid((s - m) / scale) - 1);
}

function requireStore(ctx, assert) {
  const store = ctx.reflect.get(SERVICE);
  assert.ok(store && typeof store === 'object', '已安装插件必须通过真实 DSH 服务暴露跨任务记忆写入协议');
  for (const key of ['addSolution', 'addRefinement', 'addExecution', 'familyTransfer', 'sampleParentWeights', 'matchFix', 'routeTask', 'fixes', 'sizes']) {
    assert.equal(typeof store[key], 'function', '记忆服务缺少声明的 ' + key + ' 能力');
  }
  return store;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', '此 Entry 属于 contextMemory 角色');
  const store = requireStore(ctx, assert);

  // 1. 空记忆：真实装配出的提示中恰好一段摘要，三层计数均为 0。
  const before = await ctx.systemPrompt.assemble({});
  const beforeHits = memorySections(before);
  assert.equal(beforeHits.length, 1, '系统提示中必须恰好注册一个跨任务记忆摘要段');
  const beforeText = beforeHits[0].text;
  assert.ok(
    shownCount(beforeText, 'R', 'solution', 0) && shownCount(beforeText, 'H', 'refinement', 0) && shownCount(beforeText, 'Q', 'execution', 0),
    '空记忆摘要必须如实显示 R/H/Q 均为 0：' + beforeText,
  );
  assert.equal(occurrences(beforeText, MARKER), 1, '单个摘要段内不得重复注入同一记忆标记');

  // 2. 按声明时机写入三层记忆，真实装配必须立即反映（动态段，不是静态提示）。
  assert.equal(store.addSolution({family: 'minimol', score: 0.91, task: 'dili', architecture: 'gated_mlp', hyperparams: {lr: 3e-4}}), 1);
  assert.equal(store.addRefinement({parentId: 'n0', childId: 'n1', delta: 0.05, edits: ['lr=1e-4'], rationale: 'lower lr stabilizes training'}), 1);
  assert.equal(store.addExecution({signature: 'np.nan_to_num', fix: 'replace nan with zero before scaler', verified: true}), 1);

  const after = await ctx.systemPrompt.assemble({});
  const afterHits = memorySections(after);
  assert.equal(afterHits.length, 1, '写入后摘要段数量不得变化（不得重复注册）');
  const afterText = afterHits[0].text;
  assert.notEqual(afterText, beforeText, '写入记忆后再次组装提示必须立即变化');
  assert.ok(
    shownCount(afterText, 'R', 'solution', 1) && shownCount(afterText, 'H', 'refinement', 1) && shownCount(afterText, 'Q', 'execution', 1),
    '摘要必须反映真实写入的 R/H/Q 条数：' + afterText,
  );
  assert.ok(afterText.includes('minimol=0.91'), '摘要必须包含解记忆中的模型家族与验证集得分');
  assert.ok(/1\s+verified\s+fix|verified\s+fix(?:es)?\s*[:=]\s*1/i.test(afterText), '摘要必须报告已验证修复数量');

  // 3. 摘要按真实记录重算：第二个家族、第二条（负向）精修必须改变计数与提升比例。
  assert.equal(store.addSolution({family: 'chemprop', score: 0.83, task: 'dili'}), 2);
  assert.equal(store.addRefinement({parentId: 'n1', childId: 'n2', delta: -0.02, rationale: 'wider head overfits'}), 2);
  const thirdText = memorySections(await ctx.systemPrompt.assemble({}))[0].text;
  assert.ok(shownCount(thirdText, 'R', 'solution', 2) && shownCount(thirdText, 'H', 'refinement', 2), '摘要计数必须随第二次写入更新');
  assert.ok(/1\s*\/\s*2\s+improved/i.test(thirdText), '精修摘要必须给出真实的正向比例 1/2（不得写反或沿用旧值）：' + thirdText);
  assert.ok(thirdText.includes('minimol=0.91') && thirdText.includes('chemprop=0.83'), '摘要必须保留每个家族的最佳已验证得分');

  // 4. 边界/反例：非法写入必须被拒绝且不改变状态。
  const sizesBefore = store.sizes();
  assert.equal(sizesBefore.R, 2);
  assert.equal(sizesBefore.H, 2);
  assert.equal(sizesBefore.Q, 1);
  assert.throws(() => store.addSolution({family: '', score: 0.5}), TypeError, '空家族名必须被拒绝');
  assert.throws(() => store.addSolution({family: 'gnn', score: Number.NaN}), TypeError, '非有限得分必须被拒绝');
  assert.throws(() => store.addRefinement({parentId: 'p', delta: 0.1}), TypeError, '缺少 childId 的精修必须被拒绝');
  assert.deepEqual(store.sizes(), sizesBefore, '被拒绝的写入不得改变记忆状态');

  // 5. familyTransfer：独立复算方向对齐 + median/MAD + sigmoid + 加权平均。
  const target = {name: 'target-reg', metric: 'MAE', taskType: 'regression', size: 1000, embedding: [1, 0]};
  const history = [{
    family: 'gnn',
    task: {name: 'hist-reg', metric: 'MAE', taskType: 'regression', size: 900, embedding: [1, 0]},
    scores: [0.2, 0.5, 0.6],
    higherIsBetter: false,
  }];
  const transfer = store.familyTransfer('gnn', target, history);
  const expected = paperStandardize([0.2, 0.5, 0.6], false).reduce((a, b) => a + b, 0) / 3;
  assert.ok(Math.abs(transfer - expected) < 1e-6, `familyTransfer 必须按论文稳健标准化计算（实际 ${transfer}，期望 ${expected}）`);
  assert.ok(transfer > 0 && transfer <= 1, 'MAE 越低越好：更优历史解必须产生正向迁移分');
  assert.equal(
    store.familyTransfer('gnn', target, [{...history[0], task: {...history[0].task, metric: 'AUROC', taskType: 'classification'}}]),
    0,
    '任务类型不匹配的历史记录权重为 0，不得贡献迁移分',
  );
  assert.equal(store.familyTransfer('absent-family', target, history), 0, '无历史记录的家族迁移分必须为 0');

  // 6. sampleParentWeights：概率归一、性能优先、扩展广度惩罚、历史迁移单调提升。
  const weights = store.sampleParentWeights([
    {score: 0.9, children: 0, transfer: 0},
    {score: 0.9, children: 4, transfer: 0},
    {score: 0.4, children: 0, transfer: 0},
  ]);
  assert.equal(weights.length, 3);
  assert.ok(Math.abs(weights.reduce((a, b) => a + b, 0) - 1) < 1e-9, '父节点采样权重必须归一化到 1');
  assert.ok(weights.every((w) => w >= 0), '采样权重不得为负');
  assert.ok(weights[0] > weights[1], '扩展次数更多的父节点采样权重必须更低');
  assert.ok(weights[0] > weights[2], '目标任务表现更好的父节点采样权重必须更高');
  const transferWeights = store.sampleParentWeights([
    {score: 0.7, children: 0, transfer: 1},
    {score: 0.7, children: 0, transfer: -1},
  ]);
  assert.ok(transferWeights[0] > transferWeights[1], '正向历史迁移必须提高候选父节点的采样权重');

  // 7. matchFix：只匹配已验证修复，长签名优先，未验证/未知签名不得命中。
  store.addExecution({signature: 'nan', fix: 'generic nan guard', verified: true});
  store.addExecution({signature: 'module_not_found_error', fix: 'pip install transformers==4.20.1', verified: false});
  const fixes = store.fixes();
  assert.ok(fixes.every((f) => f.verified !== false), 'fixes 只应暴露已验证修复');
  const hit = store.matchFix('ValueError: np.nan_to_num failed on input', fixes);
  assert.ok(hit && /replace nan with zero/.test(hit.fix), '必须命中已验证的更长错误签名修复');
  assert.equal(store.matchFix('module_not_found_error: transformers', fixes), null, '未验证修复不得被自动应用');
  assert.equal(store.matchFix('unrelated runtime error', fixes), null, '未知错误签名不得命中原有修复');

  // 8. routeTask：任务签名（指标、类型、log 规模、描述余弦）选最近邻，并按指标方向取最佳解。
  const routeTarget = {name: 'sol', metric: 'MAE', taskType: 'regression', size: 1000, embedding: [1, 0]};
  const near = {name: 'lipo', metric: 'MAE', taskType: 'regression', size: 1000, embedding: [1, 0.1]};
  const farDesc = {name: 'far-domain', metric: 'MAE', taskType: 'regression', size: 1000, embedding: [0.1, 1]};
  const routed = store.routeTask(routeTarget, [
    {task: farDesc, higherIsBetter: false, solutions: [{id: 'far-best', score: 0.2}]},
    {task: near, higherIsBetter: false, solutions: [{id: 'near-worse', score: 0.9}, {id: 'near-best', score: 0.5}]},
  ]);
  assert.equal(routed?.matchedTask, 'lipo', '必须按任务签名选择描述更接近的类比任务');
  assert.equal(routed?.solution?.id, 'near-best', '迁移的解必须按任务指标方向取最佳（MAE 取最小）');
  assert.ok(routed.weight > 0, '匹配权重必须为正');

  const metricMismatch = {...near, name: 'metric-mismatch', metric: 'AUROC'};
  const sizeMismatch = {...near, name: 'size-mismatch', size: 1000000};
  assert.equal(
    store.routeTask(routeTarget, [
      {task: metricMismatch, higherIsBetter: true, solutions: [{id: 'm', score: 0.9}]},
      {task: near, higherIsBetter: false, solutions: [{id: 'n', score: 0.5}]},
    ])?.matchedTask,
    'lipo',
    '指标更匹配的类比任务必须优先',
  );
  assert.equal(
    store.routeTask(routeTarget, [
      {task: sizeMismatch, higherIsBetter: false, solutions: [{id: 'big', score: 0.5}]},
      {task: near, higherIsBetter: false, solutions: [{id: 'n', score: 0.5}]},
    ])?.matchedTask,
    'lipo',
    '训练规模更接近的类比任务必须优先',
  );
  assert.equal(store.routeTask(routeTarget, []), null, '空记忆必须返回 null 而不是伪造解');
  assert.equal(
    store.routeTask(routeTarget, [{task: {...near, taskType: 'classification'}, higherIsBetter: true, solutions: [{id: 'x', score: 0.9}]}]),
    null,
    '任务类型不匹配时不得路由到无关任务的解',
  );
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', '此 Entry 属于 contextMemory 角色');
  const store = requireStore(ctx, assert);
  assert.ok(typeof runTask === 'function', 'integrationCheck 需要真实 runTask 驱动 Agent 回合');

  const seeded = memorySections(await ctx.systemPrompt.assemble({}));
  assert.equal(seeded.length, 1, '全新 Profile 中应已注册唯一记忆摘要段');

  // 阶段一：真实服务写入 → 真实 Agent 回合的模型上下文出现记忆摘要。
  await runTask({
    prompt: '依据跨任务记忆摘要，说明当前可复用的模型家族与已验证修复。',
    responses: ['当前记忆摘要包含 minimol 家族、精修记录与一条已验证修复。'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id, '真实 Agent 句柄必须可用');
      assert.equal(store.addSolution({family: 'minimol', score: 0.91, task: 'dili'}), 1);
      assert.equal(store.addRefinement({parentId: 'n0', childId: 'n1', delta: 0.04, rationale: 'lr warmup helps'}), 1);
      assert.equal(store.addExecution({signature: 'np.nan_to_num', fix: 'replace nan with zero before scaler', verified: true}), 1);
    },
    async after(agent, { requests, events }) {
      assert.equal(requests.length, 1, '确定性任务应只有一个模型请求');
      const body = requestBody(requests[0]);
      assert.ok(body.includes(MARKER), '模型可见正文必须包含跨任务记忆摘要段');
      assert.equal(occurrences(body, MARKER), 1, '单个请求正文内记忆摘要不得重复注入');
      assert.ok(
        shownCount(body, 'R', 'solution', 1) && shownCount(body, 'H', 'refinement', 1) && shownCount(body, 'Q', 'execution', 1),
        '模型请求必须看到写入后的三层记忆计数',
      );
      assert.ok(body.includes('minimol=0.91'), '模型请求必须看到解记忆中的家族与得分');
      assert.ok(/1\s+verified\s+fix|verified\s+fix(?:es)?\s*[:=]\s*1/i.test(body), '模型请求必须看到已验证修复数量');
      assert.ok(events.some((e) => e.type === 'turn/start') && events.some((e) => e.type === 'turn/end'), '必须完成真实 DSH 回合');
      const live = memorySections(await ctx.systemPrompt.assemble({}))[0].text;
      assert.ok(live.includes('minimol=0.91'), '真实服务状态与模型看到的摘要必须一致');
    },
  });

  // 阶段二：第二个真实 Agent 会话读取同一持久记忆，新增经验必须改变摘要且保留上一任务证据。
  await runTask({
    prompt: '再次依据记忆摘要，说明本次新增的经验与仍待解决的问题。',
    responses: ['更新后的摘要新增 chemprop 家族，并保留 minimol 与已验证修复。'],
    before() {
      assert.equal(store.addSolution({family: 'chemprop', score: 0.95, task: 'dili'}), 2);
      assert.equal(store.addRefinement({parentId: 'n1', childId: 'n2', delta: -0.02, rationale: 'wider head overfits'}), 2);
    },
    async after(agent, { requests, events }) {
      assert.equal(requests.length, 1, '确定性任务应只有一个模型请求');
      const body = requestBody(requests[0]);
      assert.ok(body.includes('minimol=0.91') && body.includes('chemprop=0.95'), '跨任务记忆必须保留并合并先前任务的家族证据');
      assert.ok(shownCount(body, 'R', 'solution', 2) && shownCount(body, 'H', 'refinement', 2), '第二个会话必须看到累计后的记忆计数');
      assert.ok(/1\s*\/\s*2\s+improved/i.test(body), '精修摘要必须反映真实的正/负增量比例');
      assert.equal(occurrences(body, MARKER), 1, '多轮/多会话请求仍不得重复注入同一摘要');
      assert.ok(events.some((e) => e.type === 'turn/start') && events.some((e) => e.type === 'turn/end'), '必须完成真实 DSH 回合');
      const live = memorySections(await ctx.systemPrompt.assemble({}))[0].text;
      assert.ok(live.includes('chemprop=0.95'), '第二个会话结束后真实服务状态必须包含新增家族');
    },
  });
}