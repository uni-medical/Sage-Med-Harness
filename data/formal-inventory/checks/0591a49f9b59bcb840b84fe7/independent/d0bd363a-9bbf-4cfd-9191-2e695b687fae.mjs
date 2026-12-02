// LOCKED: false
/**
 * 独立验收：ACMG 规则级编排扩展（role=orchestration）。
 *
 * 论文依据（medRxiv 2025.06.03.25328923）：
 *  - 文献依赖的 7 条 ACMG 规则（PVS1(RNA)、PS2/PM6、PS3、PS4、PM3、PP1、PP4）由 LLM 逐条判定；
 *    单一提示要求多个决策会显著降低准确率，因此必须拆成多个提示、每个提示只做一个规则判定。
 *  - 文献非依赖分支为确定性阈值：MAF（>5% BA1、>1% BS1、≤0.5% PM2_supporting）、
 *    REVEL 校准区间、SpliceAI ≥0.2 PP3 / 外显子同义 <0.2 BP7、PM4 框内改变、
 *    gnomAD v2 missense Z ≥3.09 PP2、PS4 两套计数阈值（1/2/4 与 2/4/16）。
 *  - 两轮提示迭代：首轮运行后收集每个单元的推理轨迹与输出，只生成通用证据处理指引
 *    （不得含单篇文献解读方向），对同一批单元复评并比较前后一致率。
 *  - 反幻觉约束：必须明确“已做基因检测”才能判定基因型（PS2/PM6）。
 *
 * 本文件只通过当前 ctx 中真实注册的服务与真实宿主回合断言，不导入插件源码纯函数、
 * 不读取旧版本目录、不依赖旧 Entry ID。
 */

function textBlocks(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
  }
  return out;
}

function messageText(message) {
  return textBlocks(message && message.content).join('\n');
}

function requestText(request) {
  const messages = (request && request.messages) || [];
  return messages.map(messageText).join('\n');
}

function protocolLines(requests) {
  const found = [];
  for (const request of requests || []) {
    for (const rawLine of requestText(request).split('\n')) {
      const line = rawLine.trim();
      const match = /^Round: (\d+)\. Planned units: (\d+)\. Completed units: (\d+)\.$/.exec(line);
      if (match) found.push({ round: Number(match[1]), planned: Number(match[2]), completed: Number(match[3]) });
    }
  }
  return found;
}

function counts(snapshot) {
  const units = Array.isArray(snapshot.units) ? snapshot.units : [];
  return {
    round: snapshot.round,
    planned: units.filter((u) => u.status === 'planned').length,
    completed: units.filter((u) => u.status === 'completed').length,
    total: units.length,
  };
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 宿主若不传 role/entryId 也不得伪造；仅在提供时核对，避免把调用约定差异误判为机制失败。
  if (typeof role === 'string') assert.equal(role, 'orchestration');
  if (typeof entryId === 'string') assert.ok(entryId.length > 0);

  // ---- 1) 真实 ctx 上的服务与真实提示段 ----
  const service = ctx.reflect.get('acmgRuleOrchestratorService');
  assert.ok(service && typeof service.planUnits === 'function', '插件必须通过带前缀的 ctx 服务注册编排器');

  const protocolSection = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(Array.isArray(assembled.sections), 'systemPrompt.assemble 必须返回 sections');
    const section = assembled.sections.find((s) => s && s.name === 'acmgRuleOrchestrator:protocol');
    assert.ok(section, '真实提示中必须包含 acmgRuleOrchestrator:protocol 段');
    assert.equal(typeof section.text, 'string');
    return section.text;
  };
  const baseline = await protocolSection();
  assert.match(baseline, /Round: 1\./, '初始轮次应为第 1 轮');

  // ---- 2) 真实状态变化驱动提示内容 ----
  const variantA = 'independent-runtime-A';
  const units = service.planUnits({ variantId: variantA });
  assert.equal(units.length, 7, '文献依赖规则应拆成 7 个单规则工作单元');
  assert.equal(new Set(units.map((u) => u.rule)).size, 7, '每个单元只能承载一个规则');
  assert.equal(new Set(units.map((u) => u.id)).size, 7, '每个单元必须有独立标识（不可共享同一执行单元）');

  let snap = counts(service.snapshot());
  assert.equal(snap.planned, 7);
  assert.equal(snap.completed, 0);
  let text = await protocolSection();
  assert.ok(
    text.includes(`Round: ${snap.round}. Planned units: ${snap.planned}. Completed units: ${snap.completed}.`),
    `提示段必须反映真实编排状态（期望 Round: ${snap.round}. Planned units: ${snap.planned}. Completed units: ${snap.completed}.）`,
  );

  service.recordResult({ unitId: units[0].id, reasoningTrace: '首轮推理轨迹', output: { applied: false } });
  snap = counts(service.snapshot());
  assert.equal(snap.planned, 6);
  assert.equal(snap.completed, 1);
  text = await protocolSection();
  assert.ok(
    text.includes(`Round: ${snap.round}. Planned units: ${snap.planned}. Completed units: ${snap.completed}.`),
    '完成一个单元后提示段必须随之变化（状态→上下文必须是活连接）',
  );

  // ---- 3) 单规则单决策约束（每个单元只允许一个判定） ----
  assert.throws(
    () => service.recordResult({ unitId: units[0].id, output: { applied: true } }),
    /already completed/,
    '同一单元不得记录第二个规则判定',
  );
  assert.throws(
    () => service.recordResult({ unitId: 'not-a-unit', output: {} }),
    /unknown unit/,
    '未知单元必须被拒绝',
  );
  assert.throws(
    () => service.planUnits({ variantId: 'x', rules: ['NOT_A_RULE'] }),
    RangeError,
    '非论文规则必须被拒绝',
  );

  // ---- 4) 文献非依赖分支：确定性阈值（按论文原文数值独立验算） ----
  assert.deepEqual(service.classifyAlleleFrequency(0.06), { rule: 'BA1', strength: 'StandAlone' });
  assert.deepEqual(service.classifyAlleleFrequency(0.02), { rule: 'BS1', strength: 'Strong' });
  assert.deepEqual(service.classifyAlleleFrequency(0.005), { rule: 'PM2_Supporting', strength: 'Supporting' });
  // 论文：MAF>5% BA1；MAF>1% BS1。5% 不满足 >5%，但满足 >1%，应为 BS1。
  assert.deepEqual(
    service.classifyAlleleFrequency(0.05),
    { rule: 'BS1', strength: 'Strong' },
    'MAF=5% 不是 >5%（不得 BA1），但 >1%，应应用 BS1',
  );
  assert.deepEqual(service.classifyAlleleFrequency(0.051), { rule: 'BA1', strength: 'StandAlone' });
  assert.equal(service.classifyAlleleFrequency(0.01), null, 'MAF=1% 不是 >1%，不得应用 BS1');

  assert.deepEqual(service.classifyRevel(0.003), { rule: 'BP4', strength: 'VeryStrong' });
  assert.deepEqual(service.classifyRevel(0.004), { rule: 'BP4', strength: 'Strong' });
  assert.deepEqual(service.classifyRevel(0.016), { rule: 'BP4', strength: 'Strong' });
  assert.deepEqual(service.classifyRevel(0.017), { rule: 'BP4', strength: 'Moderate' });
  assert.deepEqual(service.classifyRevel(0.2), { rule: 'BP4', strength: 'Supporting' });
  assert.equal(service.classifyRevel(0.5), null, 'REVEL 不确定区间不得应用规则');
  assert.deepEqual(service.classifyRevel(0.644), { rule: 'PP3', strength: 'Supporting' });
  assert.deepEqual(service.classifyRevel(0.773), { rule: 'PP3', strength: 'Moderate' });
  assert.deepEqual(service.classifyRevel(0.931), { rule: 'PP3', strength: 'Moderate' });
  assert.deepEqual(service.classifyRevel(0.932), { rule: 'PP3', strength: 'Strong' });

  assert.deepEqual(service.classifySpliceAi({ score: 0.2 }), { rule: 'PP3', strength: 'Supporting' });
  assert.equal(service.classifySpliceAi({ score: 0.1 }), null);
  assert.deepEqual(
    service.classifySpliceAi({ score: 0.1, isExonicSynonymous: true }),
    { rule: 'BP7', strength: 'Supporting' },
  );
  assert.deepEqual(
    service.classifyMissenseConstraint({ missenseZ: 3.09, isMissense: true }),
    { rule: 'PP2', strength: 'Supporting' },
  );
  assert.equal(service.classifyMissenseConstraint({ missenseZ: 3.08, isMissense: true }), null);
  assert.deepEqual(service.classifyInFrameChange({ isInFrameLengthChange: true }), { rule: 'PM4', strength: 'Moderate' });

  // PS4 两套阈值：敏感 1/2/4，特异 2/4/16。
  assert.deepEqual(service.classifyPs4ProbandCount(1), { rule: 'PS4', strength: 'Supporting' });
  assert.deepEqual(service.classifyPs4ProbandCount(2), { rule: 'PS4', strength: 'Moderate' });
  assert.deepEqual(service.classifyPs4ProbandCount(4), { rule: 'PS4', strength: 'Strong' });
  assert.equal(service.classifyPs4ProbandCount(1, { profile: 'specific' }), null);
  assert.deepEqual(service.classifyPs4ProbandCount(2, { profile: 'specific' }), { rule: 'PS4', strength: 'Supporting' });
  assert.deepEqual(service.classifyPs4ProbandCount(4, { profile: 'specific' }), { rule: 'PS4', strength: 'Moderate' });
  assert.deepEqual(service.classifyPs4ProbandCount(16, { profile: 'specific' }), { rule: 'PS4', strength: 'Strong' });

  // 反幻觉：未做基因检测不得由表型推断基因型（原文引言中的幻觉案例）。
  assert.deepEqual(
    service.summarizeDeNovo({ genotypeTested: false, isDeNovo: true, confirmedParentage: true }),
    { eligible: false, reason: 'genotype-not-tested' },
  );
  assert.deepEqual(
    service.summarizeDeNovo({ genotypeTested: true, isDeNovo: true, confirmedParentage: true }),
    { eligible: true, rule: 'PS2', strength: 'Strong' },
  );
  assert.equal(
    service.summarizeFunctionalEvidence({ hasTextualResult: false, hasFigureOnlyResult: true, direction: 'damaging' }).eligible,
    false,
    '仅有图内结果时不得应用 PS3（原文 PS3 误判案例）',
  );
  assert.equal(service.summarizeInTrans({ probandCount: 2, phaseConfirmed: false }).eligibleForPM3, false);

  // ---- 5) 两臂聚合（ACMG 组合规则） ----
  assert.equal(service.aggregateClassification([]).classification, 'Uncertain significance');
  assert.equal(service.aggregateClassification([{ rule: 'BA1', strength: 'StandAlone' }]).classification, 'Benign');
  assert.equal(
    service.aggregateClassification([
      { rule: 'PVS1_RNA', strength: 'VeryStrong' },
      { rule: 'PS3', strength: 'Strong' },
    ]).classification,
    'Pathogenic',
  );
  // ACMG Table 5：1 条 Strong(BS1) + 1 条 Supporting(BP4) 应为 Likely benign。
  assert.equal(
    service.aggregateClassification([
      { rule: 'BS1', strength: 'Strong' },
      { rule: 'BP4', strength: 'Supporting' },
    ]).classification,
    'Likely benign',
    '按 ACMG 组合规则，Benign Strong + Benign Supporting 应聚合为 Likely benign，而不是 VUS',
  );

  // ---- 6) 两轮提示迭代协议：只允许通用证据处理指引 ----
  // 原文：修订只提供通用证据处理指导，不提供单篇文献解读方向，避免过拟合。
  const publicationSpecific =
    'PMID 12345678 中 Figure 2 显示 luciferase 活性仅 18%，因此对 c.880G>A 直接应用 PS3_Strong。';
  assert.throws(
    () => service.proposeRevision({ generalGuidance: publicationSpecific }),
    /publication|single.?paper|specific|通用|文献解读/i,
    '修订建议含单篇文献解读方向时必须被拒绝，不能仅以常量标记 containsPublicationSpecificDirections=false',
  );

  // ---- 7) 复评与一致率比较 ----
  const apiNames = Object.keys(service).filter((key) => typeof service[key] === 'function');
  const snapshotJson = JSON.stringify(service.snapshot());
  const hasConcordance =
    apiNames.some((key) => /concord|agree|compare/i.test(key)) || /concord|agreement/i.test(snapshotJson);
  assert.ok(
    hasConcordance,
    `原文两轮协议要求对同一批单元复评并比较前后一致率；当前服务未暴露一致率比较（API=${apiNames.join(',')}）`,
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  if (typeof role === 'string') assert.equal(role, 'orchestration');
  if (typeof entryId === 'string') assert.ok(entryId.length > 0);

  const service = ctx.reflect.get('acmgRuleOrchestratorService');
  assert.ok(service && typeof service.planUnits === 'function', '全新 Profile 中必须加载并注册编排服务');
  const assertTools = (agent) => {
    const defs = ctx.tools.definitions(agent);
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions(agent) 必须返回真实工具定义数组');
    return defs.map((d) => d && d.name).filter((n) => typeof n === 'string');
  };

  // ---- 阶段 1：真实编排状态 → 模型可见上下文 ----
  const unitsA = service.planUnits({ variantId: 'integration-A' });
  assert.equal(unitsA.length, 7);
  service.recordResult({ unitId: unitsA[0].id, reasoningTrace: '单元 PVS1_RNA 推理：无异常剪接证据', output: { applied: false } });
  service.recordResult({ unitId: unitsA[1].id, reasoningTrace: '单元 PS2/PM6 推理：已做基因检测，非新发', output: { applied: false } });
  const stateA = counts(service.snapshot());

  const resultA = await runTask({
    prompt: '变异 NM_000001.1:c.100A>G 的 ACMG 文献依赖规则逐单元判定已开始，请报告当前编排状态与下一步动作。',
    responses: ['当前处于首轮编排，等待逐单元判定结果。'],
  });
  const seenA = protocolLines(resultA.requests);
  assert.ok(seenA.length > 0, '真实模型请求正文中必须出现插件协议段状态行（状态经 prompt section 暴露）');
  const latestA = seenA[seenA.length - 1];
  assert.deepEqual(
    latestA,
    { round: stateA.round, planned: stateA.planned, completed: stateA.completed },
    `模型可见状态必须等于真实服务状态（服务快照=${JSON.stringify(stateA)}，请求中=${JSON.stringify(latestA)}）`,
  );

  // ---- 阶段 2：不同真实状态 → 不同模型可见上下文（反例/对照） ----
  const unitsB = service.planUnits({ variantId: 'integration-B' });
  for (const unit of unitsB.slice(0, 5)) {
    service.recordResult({ unitId: unit.id, reasoningTrace: `单元 ${unit.rule} 首轮推理`, output: { applied: true } });
  }
  const stateB = counts(service.snapshot());
  const resultB = await runTask({
    prompt: '继续为变异 NM_000002.1:c.200T>C 记录单规则判定，并报告最新编排状态。',
    responses: ['已记录新的单规则判定。'],
  });
  const seenB = protocolLines(resultB.requests);
  assert.ok(seenB.length > 0, '第二次真实回合同样必须暴露编排状态');
  const latestB = seenB[seenB.length - 1];
  assert.deepEqual(latestB, { round: stateB.round, planned: stateB.planned, completed: stateB.completed });
  assert.ok(
    latestB.planned !== latestA.planned || latestB.completed !== latestA.completed,
    '不同真实单元状态必须产生不同的模型可见上下文（提示文本不能是静态常量）',
  );

  // ---- 阶段 3：编排是否实际驱动逐单元模型调用与结果回写 ----
  const rules = [...service.literatureRules];
  assert.equal(rules.length, 7);
  const unitResponses = rules.map((rule) => `单规则单元 ${rule}：依据现有证据，本单元判定为不适用（applied=false）。`);
  let toolNames = [];
  const resultC = await runTask({
    prompt: '对变异 NM_000003.1:c.300G>T 执行 ACMG 七条文献依赖规则的逐单元判定：每个单元独立上下文，每个单元只做一个规则判定。',
    responses: unitResponses,
    before(agent) {
      toolNames = assertTools(agent);
      const units = service.planUnits({ variantId: 'integration-C' });
      assert.equal(units.length, 7, '任务开始时应为 7 条文献依赖规则各建一个单元');
    },
  });

  const snapshotC = service.snapshot();
  const unitC = (snapshotC.units || []).filter((u) => u.variantId === 'integration-C');
  const completedC = unitC.filter((u) => u.status === 'completed');
  assert.ok(
    resultC.requests.length >= rules.length,
    `论文要求按单元拆分提示、每个单元只做一个规则判定，编排器应驱动 7 次单规则模型调用；`
      + `实际 requests=${resultC.requests.length}，已回写单元=${completedC.length}/7，`
      + `工具=${JSON.stringify(toolNames)}（无任何通往编排服务的工具/钩子时，单规则单元无法在真实回合中执行）`,
  );
  assert.equal(completedC.length, 7, '编排器必须把 7 个单规则单元的判定结果回写到服务状态');
  assert.ok(
    completedC.every((u) => u.output && typeof u.output === 'object'),
    '每个单元必须回写自己的判定输出（逐单元结果，而非一次性汇总）',
  );
}