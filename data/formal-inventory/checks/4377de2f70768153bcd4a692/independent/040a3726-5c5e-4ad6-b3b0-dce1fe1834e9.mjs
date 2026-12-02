// LOCKED: false
/**
 * 独立验收检查：ClinicalAgents 双记忆上下文扩展（working memory + experience memory）。
 *
 * 论文依据（arXiv:2603.26182v2 §3.3 Dual-Memory）：
 *  - 工作记忆 Mwork = ⟨E_t, H_t, τ_t⟩：E_t = E_{t-1} ∪ E^new（集合语义，去重累积）；
 *    H_t = UpdateHyp(H_{t-1}, H^new)（同一假设合并、保留较高置信度、累计支持次数）；τ_t 为动作轨迹。
 *  - 经验记忆 Mexp = ⟨D_guide, D_cdc⟩：查询由「证据 ⊕ 假设」拼接而成，
 *    K_t = Retriever(E_t ⊕ H_t, D_guide, n_guide)；
 *    D~cdc = Retriever(E_t ⊕ H_t, D_cdc, n_cdc)；
 *    Imp(e | E_t, D~cdc, H_t) = (1/n_cdc) Σ_i sim(q, d_i) · I[e ∈ E*_d_i] · I[e ∉ E_t]，
 *    E_t^p = { e ∈ Ẽcdc | Imp(e) > δ }（δ 为申报的缺省阈值 0.15）。
 *  - 组装期实时求值：两条记忆都以 systemPrompt 的 section/context 文本 provider 注入，
 *    每次组装重新计算，而不是注册期快照。
 *
 * 范围：本 Entry 申报 role = contextMemory，是纯确定性上下文扩展，不替换原生 Agent 循环，
 * 不实现 MCTS 编排 / AGRAG 图检索（那两项不属于本 Entry 的申报核心机制，故不作断言）。
 *
 * 取证方式（不导入插件源码、不复制插件自测、不枚举 reflect.store）：
 *  - runtimeCheck 通过真实宿主 ctx.reflect.get(<插件声明的服务名>) 取得服务，
 *    并用真实 await ctx.systemPrompt.assemble({}) 读取 section/context 正文。
 *  - 经验记忆语料通过宿主可达入口 loadCorpus 装入明确测试语料（安装不传 config，语料初始为空），
 *    召回、δ 过滤与重要度均用 retrieveCases() 的**可观测相似度分数**独立验算，不硬编码答案。
 *  - integrationCheck 在全新 Profile 中跑真实 Agent 回合，断言记忆正文确实进入模型可见上下文。
 *
 * 已知修正（相对 repair-20 冻结检查）：旧检查遗漏 await ctx.systemPrompt.assemble({})，
 * 读到的是 Promise 的 .sections（恒为 undefined），因此把「真实注册的 section」误判为缺失。
 * 原生 @deepseek-ai/dsh-system-prompt 的 assemble 返回 Promise<PromptAssembly>，必须 await。
 */

const SERVICE_NAME = 'clinicalagents-dual-memory:memory';
const WORKING_SECTION = 'clinicalagents-dual-memory:working-memory';
const EXPERIENCE_CONTEXT = 'clinicalagents-dual-memory:experience-memory';

// 申报的缺省显著性阈值 δ（Entry 配置契约 delta 默认值）。重要度仍由可观测相似度分数独立验算。
const DECLARED_DELTA = 0.15;

// ---------------------------------------------------------------------------
// 合成语料（runtimeCheck）。全部使用唯一前缀 qqev- 的词，避免与真实医学词表或其它条目串味。
// 形状按 Entry 声明的经验记忆契约：guides: string[]，cases: {diagnosis, evidence[], plan?}[]。
//
// 设计（用于独立验算，全部小写单词以便逐步核算）：
//   query q = qqevcough ⊕ qqevfever ⊕ qqevpneumonia        |q| = √3
//   case A = "qqevpneumonia qqevcough qqevfever qqevconsolidation"  |A| = 2, dot = 3 → sim = 0.86603
//   case B = "qqevpneumonia qqevcough qqevfever qqevwheeze"        |B| = 2, dot = 3 → sim = 0.86603
//   case C = "qqevpneumonia qqevrare qqevfinding"                  |C| = √3, dot = 1 → sim = 0.33333
//   n_cdc = 3（topCases 缺省 3，三例均有正相似度，全部进入检索集）
//   Imp(qqevconsolidation) = 0.86603/3 = 0.28868 > δ  → 进入 E^p
//   Imp(qqevwheeze)        = 0.86603/3 = 0.28868 > δ  → 进入 E^p
//   Imp(qqevrare)          = 0.33333/3 = 0.11111 ≤ δ  → 必须被 δ 过滤
//   Imp(qqevfinding)       = 0.33333/3 = 0.11111 ≤ δ  → 必须被 δ 过滤
//   qqevcough / qqevfever 已在 E_t 中（I[e ∉ E_t] = 0）→ 不得成为缺失证据
// 检查不硬编码上述数值，而在运行时由 retrieveCases() 的 score 重新求和验算。
// ---------------------------------------------------------------------------
const GUIDES = [
  'qqevcough qqevfever qqevpneumonia guideline sputum culture',
  'qqevfracture bone alignment guideline',
];
const CASES = [
  {
    diagnosis: 'qqevpneumonia',
    plan: 'antibiotics',
    evidence: ['qqevcough', 'qqevfever', 'qqevconsolidation'],
  },
  {
    diagnosis: 'qqevpneumonia',
    plan: 'observation',
    evidence: ['qqevcough', 'qqevfever', 'qqevwheeze'],
  },
  {
    diagnosis: 'qqevpneumonia',
    plan: 'follow up',
    evidence: ['qqevrare', 'qqevfinding'],
  },
];

// 集成阶段使用同一设计、不同前缀的语料，避免与 runtimeCheck 的状态混淆。
const IX_GUIDES = [
  'qqixcough qqixfever qqixpneumonia guideline sputum culture',
  'qqixfracture bone alignment guideline',
];
const IX_CASES = [
  { diagnosis: 'qqixpneumonia', plan: 'antibiotics', evidence: ['qqixcough', 'qqixfever', 'qqixconsolidation'] },
  { diagnosis: 'qqixpneumonia', plan: 'observation', evidence: ['qqixcough', 'qqixfever', 'qqixwheeze'] },
  { diagnosis: 'qqixpneumonia', plan: 'follow up', evidence: ['qqixrare', 'qqixfinding'] },
];

// 与插件 normalizeText 同一归一语义，仅用于在检查侧把证据原文映射为集合键（比较用，不复制机制）。
function normalizeKey(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function memoryOf(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 需要真实 DSH ctx');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '真实 DSH ctx 必须提供 ctx.reflect.get');
  let service;
  try {
    service = ctx.reflect.get(SERVICE_NAME);
  } catch (error) {
    assert.fail(`已安装插件必须注册服务 '${SERVICE_NAME}'，ctx.reflect.get 失败：${error?.message ?? String(error)}`);
  }
  assert.ok(service && typeof service === 'object', `已安装插件必须在真实宿主中注册服务 '${SERVICE_NAME}'`);
  return service;
}

async function assemble(ctx, assert) {
  const pending = ctx.systemPrompt.assemble({});
  assert.ok(
    pending && typeof pending.then === 'function',
    '原生 @deepseek-ai/dsh-system-prompt 的 systemPrompt.assemble 是异步接口，必须返回 Promise（检查必须 await 后读取 sections/contexts）',
  );
  const assembled = await pending;
  assert.ok(assembled && Array.isArray(assembled.sections), 'assemble 结果必须含 sections 数组');
  assert.ok(Array.isArray(assembled.contexts), 'assemble 结果必须含 contexts 数组');
  return assembled;
}

function textOf(list, name) {
  if (!Array.isArray(list)) return '';
  const found = list.find((item) => item && item.name === name);
  return found && typeof found.text === 'string' ? found.text : '';
}

// 先在原文中分行，再对所选行做规范化比较（不先把整段请求折叠成一行）。
function lines(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

// 只读取请求 messages[].content 中的文本块；不递归收集整个对象的字符串。
function requestText(request) {
  const parts = [];
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  for (const message of messages) {
    if (typeof message?.content === 'string') {
      parts.push(message.content);
      continue;
    }
    if (Array.isArray(message?.content)) {
      for (const block of message?.content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function messageText(data) {
  if (!data || typeof data !== 'object') return '';
  const content = data.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (entryId) assert.equal(typeof entryId, 'string', 'entryId 由检查宿主注入');
  if (role) assert.equal(role, 'contextMemory', '本 Entry 的申报角色是 contextMemory');

  const service = memoryOf(ctx, assert);
  for (const method of [
    'addEvidence',
    'updateHypotheses',
    'recordAction',
    'snapshot',
    'retrieveGuides',
    'retrieveCases',
    'missingEvidence',
    'reset',
    'stats',
    'loadCorpus',
  ]) {
    assert.equal(typeof service[method], 'function', `双记忆服务必须暴露 ${method}()`);
  }
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实 DSH ctx 必须提供 systemPrompt.assemble');

  const installedStats = service.stats();
  const installedEmpty = installedStats.guideCount === 0 && installedStats.caseCount === 0;

  // ---------- 1. 基线：空状态也必须渲染成完整的状态板（await 异步 assemble） ----------
  service.reset();
  const baseline = await assemble(ctx, assert);
  const baselineText = textOf(baseline.sections, WORKING_SECTION);
  assert.ok(baselineText.length > 0, `systemPrompt 必须注册工作记忆 section '${WORKING_SECTION}'`);
  assert.match(baselineText, /## Working memory/, '工作记忆 section 必须渲染共享状态板标题');
  assert.match(baselineText, /Step: 0/, 'reset 后工作记忆步数必须为 0');
  assert.match(baselineText, /- \(none recorded\)/, '空状态必须显式渲染为空，而不是省略状态板');
  assert.ok(!baselineText.includes('qqev'), '空状态不得凭空渲染证据/假设');

  // ---------- 2. 工作记忆：证据集合去重累积（E_t = E_{t-1} ∪ E^new） ----------
  const added = service.addEvidence(['qqwm cough', 'qqwm fever']);
  assert.ok(Array.isArray(added), 'addEvidence 必须返回本次真正新增的证据');
  assert.deepEqual(added, ['qqwm cough', 'qqwm fever'], 'addEvidence 必须原样登记新证据');
  let snapshot = service.snapshot();
  assert.deepEqual(snapshot.evidence, ['qqwm cough', 'qqwm fever'], '快照必须如实反映累积证据');
  assert.equal(snapshot.step, 0, '登记证据不应推进动作步数');
  assert.equal(snapshot.trajectory.length, 0, '证据登记不得被记为动作');

  const dup = service.addEvidence(['QQWM COUGH', '  qqwm   cough  ', 'qqwm heart rate 88']);
  assert.deepEqual(dup, ['qqwm heart rate 88'], '集合语义必须对大小写与空白归一后去重，只登记真正新增项');
  assert.deepEqual(
    service.snapshot().evidence,
    ['qqwm cough', 'qqwm fever', 'qqwm heart rate 88'],
    '去重不得覆盖首条证据原文',
  );

  // ---------- 3. 工作记忆：假设合并 H_t = UpdateHyp(H_{t-1}, H^new) ----------
  service.updateHypotheses([{ text: 'qqwm pneumonia', confidence: 0.4 }]);
  let hypotheses = service.snapshot().hypotheses;
  assert.equal(hypotheses.length, 1, '单条假设必须原样登记');
  assert.equal(hypotheses[0].text, 'qqwm pneumonia', '假设文本必须原样保留');
  assert.equal(hypotheses[0].confidence, 0.4, '首条假设置信度必须按输入登记');
  assert.match(
    textOf((await assemble(ctx, assert)).sections, WORKING_SECTION),
    /- qqwm pneumonia \(confidence=0\.40, support=1\)/,
    '假设必须以置信度与支持次数渲染进 systemPrompt',
  );

  service.updateHypotheses([{ text: 'QQWM PNEUMONIA', confidence: 0.85 }]);
  hypotheses = service.snapshot().hypotheses;
  assert.equal(hypotheses.length, 1, '同一假设（归一后同键）必须合并而不是新增一条');
  assert.equal(hypotheses[0].confidence, 0.85, '合并必须保留较高置信度');
  assert.equal(hypotheses[0].support, 2, '合并必须累计支持次数');
  const mergedWorking = textOf((await assemble(ctx, assert)).sections, WORKING_SECTION);
  const hypothesisLines = lines(mergedWorking).filter((line) => /qqwm pneumonia/i.test(line) && line.startsWith('- '));
  assert.equal(hypothesisLines.length, 1, '合并后的假设在上下文中只能出现一行');
  assert.match(hypothesisLines[0], /confidence=0\.85, support=2/, '上下文必须渲染合并后的置信度与支持次数');

  service.updateHypotheses([{ text: 'qqwm pneumonia', confidence: 0.3 }]);
  hypotheses = service.snapshot().hypotheses;
  assert.equal(hypotheses[0].confidence, 0.85, '更低置信度的同一假设不得下调既有置信度');
  assert.equal(hypotheses[0].support, 3, '重复观察必须继续累计支持次数');

  // ---------- 4. 工作记忆：动作轨迹 τ_t 与步进 ----------
  assert.equal(service.recordAction('qqwm perceive'), 1, '首个动作步数必须为 1');
  assert.equal(service.recordAction('qqwm verify'), 2, '动作轨迹必须逐步前进');
  snapshot = service.snapshot();
  assert.deepEqual(
    snapshot.trajectory.map((entry) => [entry.step, entry.action]),
    [
      [1, 'qqwm perceive'],
      [2, 'qqwm verify'],
    ],
    '动作轨迹必须保留步号与动作原文',
  );
  const trajectoryText = textOf((await assemble(ctx, assert)).sections, WORKING_SECTION);
  assert.match(trajectoryText, /- \[1\] qqwm perceive/, '轨迹第 1 步必须渲染进上下文');
  assert.match(trajectoryText, /- \[2\] qqwm verify/, '轨迹第 2 步必须渲染进上下文');

  // ---------- 5. 边界与拒绝路径：非法输入被拒且不破坏共享状态 ----------
  assert.throws(() => service.addEvidence(['   ']), TypeError, '空白证据必须被拒绝');
  assert.throws(() => service.addEvidence([{}]), TypeError, '无文本证据项必须被拒绝');
  assert.throws(() => service.addEvidence(['qqwm ok', 42]), TypeError, '批量中的非法项必须整批拒绝（原子性）');
  assert.throws(() => service.recordAction(''), TypeError, '空动作必须被拒绝');
  assert.throws(
    () => service.updateHypotheses([{ text: 'qqwm broken', confidence: Number.NaN }]),
    TypeError,
    'NaN 置信度必须被拒绝',
  );
  snapshot = service.snapshot();
  assert.deepEqual(
    snapshot.evidence,
    ['qqwm cough', 'qqwm fever', 'qqwm heart rate 88'],
    '非法输入不得污染证据集合（含整批原子性）',
  );
  assert.equal(snapshot.hypotheses.length, 1, '非法输入不得新增假设');
  assert.equal(snapshot.hypotheses[0].support, 3, '非法输入不得改变假设支持次数');
  assert.equal(snapshot.trajectory.length, 2, '非法输入不得推进轨迹');
  assert.equal(snapshot.step, 2, '非法输入不得改变步数');

  // ---------- 6. 组装期实时求值（不是注册期快照） ----------
  const beforeAppend = textOf((await assemble(ctx, assert)).sections, WORKING_SECTION);
  service.addEvidence(['qqwm sputum culture positive']);
  const afterAppend = textOf((await assemble(ctx, assert)).sections, WORKING_SECTION);
  assert.notEqual(afterAppend, beforeAppend, '新增证据后重新组装必须得到不同上下文（实时求值）');
  assert.ok(afterAppend.includes('qqwm sputum culture positive'), '新证据必须出现在下一次组装结果中');
  assert.ok(afterAppend.includes('qqwm cough'), '追加证据不得丢弃已有证据');

  // ---------- 7. 经验记忆：宿主可达的语料入口 + 指南检索 K_t ----------
  let stats = service.stats();
  assert.equal(typeof stats.guideCount, 'number', 'stats().guideCount 必须是数字');
  assert.equal(typeof stats.caseCount, 'number', 'stats().caseCount 必须是数字');
  const loaded = service.loadCorpus({ guides: GUIDES, cases: CASES });
  assert.ok(loaded && typeof loaded === 'object', 'loadCorpus 必须返回装载结果');
  stats = service.stats();
  assert.deepEqual(
    { guideCount: stats.guideCount, caseCount: stats.caseCount },
    { guideCount: GUIDES.length, caseCount: CASES.length },
    '装入的合成语料必须真正进入经验记忆存储（安装不传 config，语料初始为空）',
  );

  service.reset();
  service.addEvidence(['qqevcough', 'qqevfever']);
  service.updateHypotheses([{ text: 'qqevpneumonia', confidence: 0.6 }]);
  assert.equal(service.recordAction('qqev perceive'), 1, '经验记忆阶段的动作必须被登记');

  const guidesDefault = service.retrieveGuides();
  assert.ok(Array.isArray(guidesDefault), 'retrieveGuides() 必须返回数组');
  const guideTexts = guidesDefault.map((guide) => guide && guide.text);
  assert.ok(guideTexts.includes(GUIDES[0]), '必须检索到与「证据 ⊕ 假设」相关的指南');
  assert.ok(!guideTexts.includes(GUIDES[1]), '与查询无词重合的指南必须被相关性过滤（不得返回全部语料）');
  for (const guide of guidesDefault) {
    assert.equal(typeof guide.score, 'number', '检索结果必须给出相似度分数');
    assert.ok(guide.score > 0 && guide.score <= 1, '相似度必须落在 (0, 1] 区间');
  }
  assert.deepEqual(service.retrieveGuides(), guidesDefault, '检索必须是确定性的（同一状态同一结果）');
  assert.equal(service.retrieveGuides(1).length, 1, 'topN 必须生效');
  assert.equal(service.retrieveGuides(1)[0].text, guidesDefault[0].text, 'topN 截断必须取相关性最高者');
  assert.deepEqual(service.retrieveGuides(0), [], 'topN=0 必须返回空集而不是全量语料');

  // ---------- 8. 经验记忆：病例检索、缺失证据重要度与 δ 过滤 ----------
  const retrievedCases = service.retrieveCases();
  assert.ok(Array.isArray(retrievedCases), 'retrieveCases() 必须返回数组');
  assert.equal(retrievedCases.length, 3, 'topCases 缺省语义务必把 3 条词面相关病例全部纳入（重要度分母 n_cdc = 3）');
  for (const item of retrievedCases) assert.ok(item.score > 0, '检索病例必须带正相似度分数');

  const missing = service.missingEvidence();
  assert.ok(Array.isArray(missing), 'missingEvidence() 必须返回数组');

  const presentKeys = new Set(service.snapshot().evidence.map(normalizeKey));
  // 独立验算：Ẽcdc = ∪ E*_d_i；Imp(e) = (1/n) Σ_i sim(q, d_i)·I[e ∈ E*_d_i]·I[e ∉ E_t]
  const union = new Map();
  for (const item of retrievedCases) {
    for (const evidenceText of item.evidence) {
      const key = normalizeKey(evidenceText);
      if (key === '' || presentKeys.has(key)) continue;
      union.set(key, (union.get(key) || 0) + item.score);
    }
  }
  const expected = new Map();
  for (const [key, sum] of union) expected.set(key, sum / retrievedCases.length);

  const missingByKey = new Map(missing.map((item) => [normalizeKey(item.text), item]));
  assert.equal(missingByKey.size, missing.length, '缺失证据不得出现重复键');
  const expectedAbove = [...expected].filter(([, importance]) => importance > DECLARED_DELTA).map(([key]) => key);
  const expectedBelow = [...expected].filter(([, importance]) => importance <= DECLARED_DELTA).map(([key]) => key);

  for (const [key, importance] of expected) {
    if (importance > DECLARED_DELTA) {
      const item = missingByKey.get(key);
      assert.ok(item, `重要度 ${importance.toFixed(5)} > δ 的候选 '${key}' 必须进入缺失证据集 E^p`);
      assert.ok(
        Math.abs(item.importance - importance) < 1e-9,
        `重要度必须是「包含该证据的检索病例相似度均值」（'${key}' 期望 ${importance}，实际 ${item.importance}）`,
      );
      assert.ok(item.importance > DECLARED_DELTA, `缺失证据 '${key}' 的重要度必须高于 δ`);
    } else {
      assert.ok(
        !missingByKey.has(key),
        `重要度 ${importance.toFixed(5)} ≤ δ 的候选 '${key}' 必须被 δ 过滤，不得进入 E^p`,
      );
    }
  }
  assert.ok(expectedAbove.length >= 2, '语料设计必须让至少两个候选高于 δ（否则 δ 正向路径未被覆盖）');
  assert.ok(expectedBelow.length >= 2, '语料设计必须让至少两个候选低于 δ（否则 δ 负向过滤未被覆盖）');

  const missingTexts = missing.map((item) => item.text);
  assert.ok(missingTexts.includes('qqevconsolidation'), '只出现在高分病例中的证据必须成为缺失证据候选');
  assert.ok(missingTexts.includes('qqevwheeze'), '出现在另一条高分病例中的证据必须被累加计入重要度');
  assert.ok(missingTexts.indexOf('qqevrare') < 0, '只出现在低相似度病例中的证据必须被 δ 过滤');
  assert.ok(missingTexts.indexOf('qqevfinding') < 0, 'δ 过滤必须覆盖全部低分证据');
  for (const item of missing) {
    assert.ok(presentKeys.has(normalizeKey(item.text)) === false, '缺失证据候选不得是已经登记的现有证据');
  }
  for (let index = 1; index < missing.length; index++) {
    assert.ok(missing[index - 1].importance >= missing[index].importance, '缺失证据必须按重要度降序排列');
  }

  // ---------- 9. 「证据 ⊕ 假设」共同驱动检索；两条记忆都进入 systemPrompt ----------
  const guidesBeforeHypothesis = service.retrieveGuides(5).map((guide) => guide.text);
  assert.ok(guidesBeforeHypothesis.indexOf(GUIDES[1]) < 0, '假设变化前不得检索到无关指南');

  const assembledBefore = await assemble(ctx, assert);
  const workingBefore = textOf(assembledBefore.sections, WORKING_SECTION);
  const experienceBefore = textOf(assembledBefore.contexts, EXPERIENCE_CONTEXT);
  assert.ok(experienceBefore.length > 0, `systemPrompt 必须注册经验记忆 context '${EXPERIENCE_CONTEXT}'`);
  assert.match(experienceBefore, /## Experience memory/, '经验记忆 context 必须渲染检索到的知识标题');
  assert.ok(experienceBefore.includes(GUIDES[0]), '经验记忆 context 必须包含检索到的指南正文，而不是只渲染空列表');
  assert.match(experienceBefore, /diagnosis: qqevpneumonia/, '经验记忆 context 必须包含检索到的相似病例诊断');
  assert.ok(!experienceBefore.includes(GUIDES[1]), '假设变化前渲染的经验记忆不得包含无关指南');
  assert.match(
    workingBefore,
    /Potentially missing evidence \(from experience memory\):/,
    '工作记忆 section 必须渲染经验记忆给出的候选缺失证据',
  );
  assert.ok(workingBefore.includes('qqevconsolidation'), '缺失证据必须以条目标题出现在工作记忆上下文中');
  assert.match(workingBefore, /\(importance=0\.\d{3}\)/, '缺失证据必须渲染可核对的重要度数值');
  assert.ok(workingBefore.includes('- [1] qqev perceive'), '经验记忆启用后轨迹仍必须完整保留');

  service.updateHypotheses([{ text: 'qqevfracture bone alignment', confidence: 0.6 }]);
  const guidesAfterHypothesis = service.retrieveGuides(5).map((guide) => guide.text);
  assert.ok(guidesAfterHypothesis.includes(GUIDES[1]), '查询必须由证据与假设共同构成：加入骨折假设后必须检索到骨折指南');
  assert.ok(guidesAfterHypothesis.includes(GUIDES[0]), '新增假设不得丢弃证据侧仍相关的指南');
  const experienceAfter = textOf((await assemble(ctx, assert)).contexts, EXPERIENCE_CONTEXT);
  assert.ok(experienceAfter.includes(GUIDES[1]), '假设变化后重新组装的经验记忆必须实时包含新检索到的指南');

  // ---------- 10. reset 边界：清空后可重复使用，且不残留旧机制输出 ----------
  service.reset();
  snapshot = service.snapshot();
  assert.equal(snapshot.step, 0, 'reset 必须清零步数');
  assert.deepEqual(snapshot.evidence, [], 'reset 必须清空证据');
  assert.deepEqual(snapshot.hypotheses, [], 'reset 必须清空假设');
  assert.deepEqual(snapshot.trajectory, [], 'reset 必须清空轨迹');
  assert.deepEqual(service.missingEvidence(), [], '空查询不得凭空给出缺失证据');
  const resetText = textOf((await assemble(ctx, assert)).sections, WORKING_SECTION);
  assert.equal(resetText, baselineText, 'reset 后的上下文必须回到初始基线（无残留状态）');

  // 不把测试语料留在真实 Profile 里；安装时本来为空才恢复为空（不覆盖宿主配置的语料）。
  if (installedEmpty) {
    service.loadCorpus({ guides: [], cases: [] });
    assert.deepEqual(
      { guideCount: service.stats().guideCount, caseCount: service.stats().caseCount },
      { guideCount: 0, caseCount: 0 },
      '检查结束后必须能清空测试语料',
    );
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要检查宿主注入的 runTask');
  if (entryId) assert.equal(typeof entryId, 'string', 'entryId 由检查宿主注入');
  if (role) assert.equal(role, 'contextMemory', '本 Entry 的申报角色是 contextMemory');
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck 需要真实 DSH ctx');
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', '真实宿主必须提供 ctx.tools.definitions(agent)');

  const service = memoryOf(ctx, assert);
  const installedStats = service.stats();
  const installedEmpty = installedStats.guideCount === 0 && installedStats.caseCount === 0;

  const promptOne = 'qqix 任务一：依据共享工作记忆复述当前证据、假设与动作轨迹。';
  const promptTwo = 'qqix 任务二：证据更新后重新复述共享状态。';
  const guideText = IX_GUIDES[0];

  const first = await runTask({
    prompt: promptOne,
    responses: ['已依据共享工作记忆记录当前证据与假设。'],
    before(agent) {
      // 真实完整 Agent 才能通过真实工具注册表取到定义（只有 id 的伪对象会失败）。
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent 句柄');
      assert.equal(typeof agent.id, 'string', '真实原生 Agent 必须有会话 id');
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实 Agent 必须能解析出宿主工具定义');
      for (const definition of definitions) {
        assert.ok(definition && typeof definition.name === 'string', '工具定义必须有名称');
        assert.ok(definition.parameters && typeof definition.parameters === 'object', '工具定义必须带 JSON Schema 参数');
      }

      assert.deepEqual(
        service.loadCorpus({ guides: IX_GUIDES, cases: IX_CASES }),
        { guideCount: IX_GUIDES.length, caseCount: IX_CASES.length },
        '集成回合前必须能通过真实服务装入经验记忆语料',
      );
      service.reset();
      const added = service.addEvidence(['qqixcough', 'qqixfever']);
      assert.deepEqual(added, ['qqixcough', 'qqixfever'], '集成前必须能通过真实服务登记证据');
      service.updateHypotheses([{ text: 'qqixpneumonia', confidence: 0.6 }]);
      assert.equal(service.recordAction('qqix perceive'), 1, '集成前必须能通过真实服务登记动作');
      const snapshot = service.snapshot();
      assert.deepEqual(snapshot.evidence, ['qqixcough', 'qqixfever'], '真实服务状态必须可观察');
      assert.equal(snapshot.step, 1, '真实服务状态必须可观察步数');
    },
    after(agent, result) {
      const requests = result?.requests ?? [];
      const events = result?.events ?? [];
      assert.equal(requests.length, 1, '一个确定性文本响应必须对应一次真实模型请求');
      const text = requestText(requests[0]);

      assert.ok(text.includes(promptOne), '真实模型请求必须包含本轮用户输入');
      assert.match(text, /## Working memory/, '工作记忆 section 必须进入真实模型请求');
      assert.ok(text.includes('- qqixcough'), '已登记证据必须进入真实模型请求');
      assert.ok(text.includes('- qqixfever'), '累积证据必须完整进入真实模型请求');
      assert.ok(text.includes('- qqixpneumonia (confidence=0.60, support=1)'), '假设必须按声明格式进入真实模型请求');
      assert.ok(text.includes('- [1] qqix perceive'), '动作轨迹必须进入真实模型请求');

      // 经验记忆：检索到的指南与病例，以及 δ 过滤后的缺失证据，都必须改变模型可见上下文。
      assert.match(text, /## Experience memory/, '经验记忆 context 必须进入真实模型请求');
      assert.ok(text.includes(guideText), '检索到的指南正文必须进入真实模型请求');
      assert.match(text, /diagnosis: qqixpneumonia/, '检索到的相似病例必须进入真实模型请求');
      assert.match(text, /Potentially missing evidence \(from experience memory\):/, '缺失证据段必须进入真实模型请求');

      // 只在「缺失证据段」内核对 δ 过滤：检索到的历史病例本身会渲染其全部证据字段，
      // 因此不能把整段请求文本当作 δ 过滤的作用域。
      const requestLines = lines(text);
      const blockStart = requestLines.findIndex((line) =>
        /^Potentially missing evidence \(from experience memory\):$/.test(line),
      );
      assert.ok(blockStart >= 0, '模型请求必须含独占一行的缺失证据段标题');
      const block = [];
      for (let index = blockStart + 1; index < requestLines.length; index += 1) {
        const line = requestLines[index];
        if (!/^- .+ \(importance=0\.\d{3}\)$/.test(line)) break;
        block.push(line);
      }
      assert.ok(block.length > 0, '缺失证据段必须含条目，而不是只渲染标题');
      assert.ok(
        block.some((line) => line.includes('qqixconsolidation')),
        '高于 δ 的缺失证据必须进入真实模型请求',
      );

      // 用真实服务在同一状态下独立验算 E^p = { e | Imp(e) > δ }。
      const retrieved = service.retrieveCases();
      const presentKeys = new Set(service.snapshot().evidence.map(normalizeKey));
      const sums = new Map();
      for (const item of retrieved) {
        for (const evidenceText of item.evidence) {
          const key = normalizeKey(evidenceText);
          if (key === '' || presentKeys.has(key)) continue;
          sums.set(key, (sums.get(key) || 0) + item.score);
        }
      }
      const expectedBlock = [...sums]
        .filter(([, sum]) => sum / retrieved.length > DECLARED_DELTA)
        .map(([key]) => key)
        .sort();
      const filteredBlock = [...sums]
        .filter(([, sum]) => sum / retrieved.length <= DECLARED_DELTA)
        .map(([key]) => key)
        .sort();
      assert.deepEqual(
        block.map((line) => normalizeKey(line.replace(/^- /, '').replace(/ \(importance=.*$/, ''))).sort(),
        expectedBlock,
        '缺失证据段必须恰好是高于 δ 的候选集合（逐项独立验算）',
      );
      assert.ok(expectedBlock.length > 0 && filteredBlock.length > 0, '集成语料必须同时覆盖 δ 的通过项与过滤项');
      for (const line of block) {
        assert.match(line, /\(importance=0\.\d{3}\)$/, '缺失证据段每条必须渲染可核对的重要度');
      }
      for (const key of filteredBlock) {
        assert.ok(
          !block.some((line) => line.includes(key)),
          `低于 δ 的候选 '${key}' 必须被 δ 过滤，不得出现在缺失证据段`,
        );
      }

      assert.ok(Array.isArray(events) && events.length > 0, '真实 Agent 回合必须记录会话事件');
      const userEvents = events.filter((event) => event && event.type === 'user/message');
      assert.ok(userEvents.length > 0, '真实回合必须记录 user/message 事件');
      assert.ok(
        userEvents.some((event) => messageText(event.data).includes(promptOne)),
        'user/message 事件正文必须携带本轮真实用户输入',
      );

      const state = service.snapshot();
      assert.equal(state.step, 1, '真实回合结束后共享状态必须仍可读');
      assert.deepEqual(state.evidence, ['qqixcough', 'qqixfever'], '真实回合不得改动已登记证据');
    },
  });

  const second = await runTask({
    prompt: promptTwo,
    responses: ['已按更新后的共享状态执行验证。'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', '第二个任务同样必须运行在真实原生 Agent 上');
      assert.ok(Array.isArray(ctx.tools.definitions(agent)), '第二个任务同样必须运行在真实完整 Agent 上');
      const added = service.addEvidence(['qqixsputum']);
      assert.deepEqual(added, ['qqixsputum'], '第二个任务必须能继续累积证据');
      service.updateHypotheses([{ text: 'QQIXPNEUMONIA', confidence: 0.9 }]);
      assert.equal(service.recordAction('qqix verify'), 2, '第二个任务必须把轨迹推进到第 2 步');
      const snapshot = service.snapshot();
      assert.equal(snapshot.hypotheses.length, 1, '跨任务必须仍是同一条假设');
      assert.equal(snapshot.hypotheses[0].support, 2, '跨任务必须累计假设支持次数');
      assert.equal(snapshot.hypotheses[0].confidence, 0.9, '跨任务合并必须保留较高置信度');
    },
    after(agent, result) {
      const requests = result?.requests ?? [];
      assert.equal(requests.length, 1, '第二个任务同样对应一次真实模型请求');
      const text = requestText(requests[0]);
      assert.ok(text.includes(promptTwo), '第二个任务的模型请求必须包含本轮用户输入');
      assert.ok(
        text.includes('qqixcough') && text.includes('qqixfever') && text.includes('qqixsputum'),
        '跨任务证据必须累积进入模型请求',
      );
      const hypothesisLines = lines(text).filter((line) => /qqixpneumonia/i.test(line) && /confidence=/.test(line));
      assert.equal(hypothesisLines.length, 1, '跨任务合并后的假设在模型请求中只能出现一行');
      assert.match(hypothesisLines[0], /confidence=0\.90, support=2/, '模型请求必须体现合并后的置信度与支持次数');
      assert.ok(text.includes('- [2] qqix verify'), '模型请求必须体现推进后的动作轨迹');
      assert.equal(service.snapshot().step, 2, '第二个任务结束后轨迹必须停在第 2 步');
    },
  });

  const firstText = requestText(first.requests[0]);
  const secondText = requestText(second.requests[0]);
  assert.notEqual(firstText, secondText, '两次真实回合的模型请求必须不同：上下文必须随共享状态实时变化');
  assert.ok(!firstText.includes('qqixsputum'), '第一个回合的请求不得包含之后才登记的证据');
  assert.match(secondText, /## Working memory/, '第二个回合同样必须注入工作记忆 section');
  assert.match(secondText, /## Experience memory/, '第二个回合同样必须注入经验记忆 context');

  service.reset();
  assert.equal(service.snapshot().step, 0, 'integration 结束后真实服务必须可复位');
  if (installedEmpty) service.loadCorpus({ guides: [], cases: [] });
}