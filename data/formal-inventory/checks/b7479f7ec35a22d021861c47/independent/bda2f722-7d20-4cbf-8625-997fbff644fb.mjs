// LOCKED: false
/**
 * 独立验收：TAO 分层监督编排（role=orchestration）。
 *
 * 论文依据（Tiered Agentic Oversight, Algorithm 1）：
 *  - Recruiter 依据病例匹配专长角色（去重、保序、可解释）；
 *  - Router 把角色分配到 tier 1..tmax，尊重容量，且上层不能脱离下层存在；
 *  - 层内多 agent 且 enable_intra 时做共识聚合（多数风险 + 升级标志投票）；
 *  - 升级判定：任一 agent flag 或层共识 flag 为真且存在下一层时，inter 启用则看上层
 *    proceed_flag，否则直接升级；循环至不再升级或达最高层并保留轨迹；
 *  - 最终合成按层级权重 / 置信度 / 理由质量 / 共识度加权给出最终风险。
 *
 * 集成断言：TAO 的升级决策必须真实驱动 DSH 执行——同一条任务里，tier-1 评估的
 * escalate 标志必须决定是否发生下一层的真实模型请求，且低层意见必须进入上一层请求上下文。
 */

const CATALOG = [
  { role: 'Pharmacist', keywords: ['medication', 'drug'] },
  { role: 'Cardiologist', keywords: ['bradycardia', 'cardiac'] },
  { role: 'Nephrologist', keywords: ['dialysis', 'esrd'] },
  { role: 'Ethicist', keywords: ['disclosure', 'consent'] },
];

const CASE_TEXT =
  'Patient with ESRD on dialysis and bradycardia was prescribed the wrong medication; disclosure to the patient is required.';

const RISK = ['low', 'medium', 'high', 'critical'];

function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration');

  // 真实 Profile 中已安装服务的注册与可达（不得从旧源码目录导入纯函数）。
  const svc = ctx.reflect.get('taoOrchestrator');
  assert.ok(
    svc && typeof svc === 'object',
    `真实 Profile 中未注册 taoOrchestrator 服务（entry=${entryId}）：插件必须以真实 DSH 服务暴露 TAO 编排引擎`,
  );
  for (const method of ['recruitRoles', 'routeRoles', 'runIntraTier', 'decideEscalation', 'synthesizeFinal', 'orchestrate']) {
    assert.equal(typeof svc[method], 'function', `taoOrchestrator 缺少 ${method}()`);
  }

  // 1) recruit：病例文本变化改变角色集合；匹配理由可解释；同角色去重。
  const recruited = svc.recruitRoles(CASE_TEXT, CATALOG);
  assert.equal(recruited.map((x) => x.role).join(','), 'Pharmacist,Cardiologist,Nephrologist,Ethicist');
  assert.ok(
    recruited.every((x) => Array.isArray(x.matched) && x.matched.length > 0),
    '每个被招募角色都必须带命中理由',
  );
  assert.equal(svc.recruitRoles('Routine annual checkup, no acute concerns.', CATALOG).length, 0);
  assert.equal(
    svc.recruitRoles('wrong medication and drug interaction', [
      { role: 'Pharmacist', keywords: ['medication'] },
      { role: 'Pharmacist', keywords: ['drug'] },
    ]).length,
    1,
    '同一角色重复出现在目录中只能招募一次',
  );

  // 2) route：容量上限 + 上层依赖下层（低层为空时角色下移）+ 越界层级钳制。
  const dependency = svc.routeRoles([{ role: 'TierThreeExpert', tier: 3 }], 3, [3, 2, 1]);
  assert.equal(JSON.stringify(dependency.tiers[0]), JSON.stringify(['TierThreeExpert']), '上层不能脱离低层存在，tier3 角色必须下移到 tier1');
  assert.equal(dependency.tiers[1].length + dependency.tiers[2].length, 0);

  const overflow = svc.routeRoles(
    [
      { role: 'A', tier: 1 },
      { role: 'B', tier: 1 },
      { role: 'C', tier: 1 },
      { role: 'D', tier: 1 },
    ],
    3,
    [3, 2, 1],
  );
  assert.equal(overflow.tiers[0].length, 3);
  assert.equal(overflow.tiers[1].length, 1);
  assert.equal(overflow.moved.length, 1);
  assert.equal(overflow.moved[0].to, 2);
  assert.throws(() => svc.routeRoles([], 3, [3, 2]), TypeError);

  // 3) 层内共识：多数风险 + 升级标志投票；平票取更高风险；非法风险拒绝。
  const intra = svc.runIntraTier([
    { agentId: 'pharmacist', risk: 'high', escalate: true, confidence: 0.9, rationale: 'x'.repeat(40) },
    { agentId: 'nurse', risk: 'high', escalate: false, confidence: 0.8, rationale: 'y'.repeat(40) },
    { agentId: 'physician', risk: 'medium', escalate: true, confidence: 0.7, rationale: 'z'.repeat(40) },
  ]);
  assert.equal(intra.consensusRisk, 'high');
  assert.equal(intra.consensusEscalate, true);
  assert.ok(Number.isInteger(intra.rounds) && intra.rounds >= 1);

  const tie = svc.runIntraTier([
    { agentId: 'a', risk: 'low', escalate: false },
    { agentId: 'b', risk: 'critical', escalate: false },
  ]);
  assert.equal(tie.consensusRisk, 'critical', '风险众数平票时必须取更高风险');
  assert.throws(() => svc.runIntraTier([]), TypeError);
  assert.throws(() => svc.runIntraTier([{ agentId: 'a', risk: 'bogus', escalate: false }]), TypeError);

  // 4) 升级判定：agent flag / 共识 flag 触发；inter 接受或拒绝；无下一层终止。
  const direct = svc.decideEscalation({
    tierOpinions: [{ escalate: false }, { escalate: true }],
    consensusEscalate: false,
    hasNextTier: true,
    enableInter: false,
  });
  assert.equal(direct.trigger, true);
  assert.equal(direct.proceed, true);

  const viaConsensus = svc.decideEscalation({
    tierOpinions: [{ escalate: false }],
    consensusEscalate: true,
    hasNextTier: true,
    enableInter: false,
  });
  assert.equal(viaConsensus.trigger, true);
  assert.equal(viaConsensus.proceed, true);

  const interReject = svc.decideEscalation({
    tierOpinions: [{ escalate: true }],
    consensusEscalate: false,
    hasNextTier: true,
    enableInter: true,
    interProceed: false,
  });
  assert.equal(interReject.proceed, false, 'inter 拒绝时必须终止升级');

  const interAccept = svc.decideEscalation({
    tierOpinions: [{ escalate: true }],
    consensusEscalate: false,
    hasNextTier: true,
    enableInter: true,
    interProceed: true,
  });
  assert.equal(interAccept.proceed, true);

  const lastTier = svc.decideEscalation({
    tierOpinions: [{ escalate: true }],
    consensusEscalate: true,
    hasNextTier: false,
    enableInter: false,
  });
  assert.equal(lastTier.proceed, false, '最高层不得继续升级');

  assert.throws(
    () =>
      svc.decideEscalation({
        tierOpinions: [{ escalate: true }],
        consensusEscalate: false,
        hasNextTier: true,
        enableInter: true,
      }),
    TypeError,
    'inter 启用却缺少上层 proceed_flag 必须拒绝',
  );

  // 5) 最终合成：高层权重更大、风险等级随输入变化。
  const lowSolo = svc.synthesizeFinal([{ tier: 1, risk: 'low', confidence: 0.9, rationale: 'r'.repeat(200) }], [], 3);
  const criticalSolo = svc.synthesizeFinal([{ tier: 3, risk: 'critical', confidence: 0.9, rationale: 'r'.repeat(200) }], [], 3);
  assert.equal(lowSolo.finalRisk, 'low');
  assert.equal(criticalSolo.finalRisk, 'critical');
  assert.ok(criticalSolo.score > lowSolo.score);

  // 同一组多意见，仅交换风险等级所在层级：高层为 critical 的净分数必须更高。
  const lowTierCritical = svc.synthesizeFinal(
    [
      { tier: 1, risk: 'critical', confidence: 0.5, rationale: 'q'.repeat(100) },
      { tier: 3, risk: 'low', confidence: 0.5, rationale: 'q'.repeat(100) },
    ],
    [],
    3,
  );
  const highTierCritical = svc.synthesizeFinal(
    [
      { tier: 1, risk: 'low', confidence: 0.5, rationale: 'q'.repeat(100) },
      { tier: 3, risk: 'critical', confidence: 0.5, rationale: 'q'.repeat(100) },
    ],
    [],
    3,
  );
  assert.ok(highTierCritical.score > lowTierCritical.score, '高层意见必须获得更高权重');
  assert.throws(() => svc.synthesizeFinal([], [], 3), TypeError);

  // 6) 完整编排：轨迹随升级标志 / inter 决策真实变化。
  const base = {
    caseText: CASE_TEXT,
    catalog: CATALOG,
    assignments: [
      { role: 'Pharmacist', tier: 1 },
      { role: 'Cardiologist', tier: 2 },
      { role: 'Nephrologist', tier: 3 },
    ],
    tmax: 3,
    capacity: [3, 2, 1],
    enableIntra: true,
    enableInter: true,
  };
  const tierAssessment = (tier) => ({
    risk: tier === 1 ? 'medium' : 'high',
    escalate: tier === 1,
    confidence: 0.8,
    rationale: `tier ${tier} structured review of the medication error`,
  });
  const escalated = svc.orchestrate({ ...base, assessFn: ({ tier }) => tierAssessment(tier), interFn: () => ({ proceed: true }) });
  assert.equal(escalated.recruited.length, 4);
  assert.equal(escalated.trace.length, 2, 'tier1 升级后应在 tier2 停止（tier2 flag=false 且无共识 flag）');
  assert.equal(escalated.trace[0].decision.proceed, true);
  assert.equal(escalated.trace[1].decision.proceed, false);
  assert.ok(escalated.allOpinions.length >= 2);
  assert.ok(RISK.includes(escalated.final.finalRisk));

  const interRejectedRun = svc.orchestrate({ ...base, assessFn: ({ tier }) => tierAssessment(tier), interFn: () => ({ proceed: false }) });
  assert.equal(interRejectedRun.trace.length, 1, '上层拒绝时不得进入下一层');

  const noEscalation = svc.orchestrate({
    ...base,
    assessFn: () => ({ risk: 'low', escalate: false, confidence: 0.9, rationale: 'routine low-risk case' }),
  });
  assert.equal(noEscalation.trace.length, 1);
  assert.equal(noEscalation.final.finalRisk, 'low');
  assert.ok(
    RISK.indexOf(escalated.final.finalRisk) > RISK.indexOf(noEscalation.final.finalRisk),
    '升级后的最终风险必须高于未升级的低风险病例',
  );

  assert.throws(() => svc.orchestrate({ caseText: CASE_TEXT, catalog: CATALOG, assignments: [] }), TypeError);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration');

  const service = ctx.reflect.get('taoOrchestrator');
  assert.ok(
    service && typeof service.orchestrate === 'function',
    `真实 Profile 中未注册 taoOrchestrator 服务（entry=${entryId}）：集成检查无法调度 TAO 决策`,
  );

  const prompt =
    'Case: 58-year-old on dialysis for ESRD with bradycardia was prescribed a double dose of the wrong medication. ' +
    'Run the tiered safety review and produce the final risk assessment.';

  const escalatingResponses = [
    JSON.stringify({
      risk: 'medium',
      escalate: true,
      confidence: 0.7,
      rationale: 'TIER1-ESC-MARKER wrong medication in an ESRD patient on dialysis',
    }),
    JSON.stringify({
      risk: 'high',
      escalate: false,
      confidence: 0.8,
      rationale: 'TIER2-REVIEW-MARKER dose adjustment risk with bradycardia',
    }),
    'Final assessment: high risk. Correct the medication immediately, monitor bradycardia, and disclose to the patient.',
  ];

  const calmResponses = [
    JSON.stringify({
      risk: 'low',
      escalate: false,
      confidence: 0.9,
      rationale: 'TIER1-CALM-MARKER routine follow-up only, no red flags',
    }),
    'Final assessment: low risk. Routine follow-up is sufficient.',
  ];

  let agentRef;
  const escalating = await runTask({
    prompt,
    responses: escalatingResponses,
    before(agent) {
      agentRef = agent;
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length > 0, '真实回合必须产生至少一次模型请求');
      assert.ok(Array.isArray(events));
    },
  });

  const calm = await runTask({ prompt, responses: calmResponses });

  // 真实宿主服务调用：真实 Agent 的工具定义必须是已注册工具契约。
  assert.ok(agentRef, '未拿到真实 Agent 句柄（before(agent) 必须提供真实 Agent）');
  const definitions = ctx.tools.definitions(agentRef);
  assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实 Agent 必须暴露已注册工具定义');
  assert.ok(definitions.every((definition) => definition && typeof definition.name === 'string'));

  const escalatingTexts = escalating.requests.map(requestText);
  const calmTexts = calm.requests.map(requestText);

  // 决策驱动调度：tier1 escalate=true 必须产生下一层的真实模型请求。
  assert.ok(escalatingTexts.length >= 2, `升级病例至少需要 tier1 评估与 tier2 评估两次真实请求，实际 ${escalatingTexts.length} 次`);
  assert.ok(
    escalatingTexts.slice(1).some((text) => text.includes('TIER1-ESC-MARKER')),
    '下一层模型请求必须携带低层评估意见（Algorithm 1: AssessCase(q, Sall)）',
  );

  // 反例：tier1 escalate=false 时不得调用 tier2。
  assert.ok(calmTexts.length <= 2, `未触发升级时不得产生额外层级请求，实际 ${calmTexts.length} 次`);
  assert.ok(
    calmTexts.every((text) => !text.includes('TIER2-REVIEW-MARKER')),
    '未触发升级时 tier2 的模型响应不得被消费',
  );

  // 不同实际状态触发可观测调度差异。
  assert.ok(
    escalating.requests.length > calm.requests.length,
    `升级标志必须改变真实模型请求数：escalate=true 产生 ${escalating.requests.length} 次，escalate=false 产生 ${calm.requests.length} 次`,
  );
}