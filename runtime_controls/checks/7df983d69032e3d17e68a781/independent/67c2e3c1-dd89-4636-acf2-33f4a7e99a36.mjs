// LOCKED: false
/**
 * 独立验收检查：evaluationFeedback（RhoAgent 双环评价反馈）。
 *
 * 检查原则：
 * 1. 不导入旧插件源码、self-test 或任何纯函数副本；只通过已安装插件声明的公开服务
 *    （ctx.reflect.get）与真实 DSH 会话 / 工具 / Agent 交互。
 * 2. runtimeCheck 在真实 ctx 上逐项验证声明的四个核心机制：会话事件观察、内环 critic
 *    阈值与重执行标记、外环 planner 确定性权重/约束调整、确定性受控噪声重采样；
 *    期望值由本文件独立按阈值重算，并包含反例与边界。
 * 3. integrationCheck 在另一个真实 Profile 中跑真实 Agent 任务。论文内环 critic 的
 *    “是否重执行该子步骤”属于决定后续执行的控制决策，因此必须存在模型可见的真实
 *    评价入口：真实模型调用该入口 -> 评价器在宿主内真实执行 -> 评价结论作为工具结果
 *    进入下一次真实模型请求。仅暴露一个只能人工调用的服务、静态提示或加载即止的
 *    状态机不满足验收。
 */

const SERVICE = 'rhoagentDualLoopFeedback';
/** 评价入口必须能让模型在真实会话中提交候选；名字只需可识别，不绑定旧实现。 */
const TOOL_NAME_PATTERN = /(rhoagent|dual.?loop|critic|evaluat|feedback)/i;

const REQUIRED_METHODS = [
  'getWeights',
  'getConstraints',
  'score',
  'critic',
  'endRound',
  'resample',
  'getRounds',
  'getEventSummary',
  'getLastCritic',
  'getLastPlanner',
];

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sumWeights(weights) {
  return Object.values(weights ?? {}).reduce((a, b) => a + (Number.isFinite(Number(b)) ? Number(b) : 0), 0);
}

function closeTo(actual, expected, eps = 1e-9) {
  return Number.isFinite(Number(actual)) && Math.abs(Number(actual) - Number(expected)) <= eps;
}

/** 独立重算内环 critic 的期望结果（不复用插件实现）。 */
function criticExpected(candidates, constraints) {
  const validIds = [];
  const failedIds = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (!isPlainObject(cand)) {
      failedIds.push(`idx:${i}`);
      continue;
    }
    const id = typeof cand.id === 'string' ? cand.id : `idx:${i}`;
    const sc = clamp01(cand.structureConsistency);
    const mp = clamp01(cand.motifPreservation);
    if (sc >= constraints.minStructureConsistency && mp >= constraints.minMotifPreservation) {
      validIds.push(id);
    } else {
      failedIds.push(id);
    }
  }
  return {
    validCount: validIds.length,
    total: candidates.length,
    validIds,
    failedIds,
    needsReexecution: validIds.length < constraints.minValidCandidates,
  };
}

/** 只从真实请求消息的正文 text block 提取模型可见文本（source 元数据不计入）。 */
function requestVisibleText(request) {
  const out = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') {
      out.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
    }
  }
  return out.join('\n');
}

function classifyIndependently(type) {
  switch (type) {
    case 'turn/start': return 'turn-start';
    case 'turn/end': return 'turn-end';
    case 'step/start': return 'step-start';
    case 'step/end': return 'step-end';
    case 'tool/call': return 'tool-call';
    case 'tool/result': return 'tool-result';
    case 'error': return 'error';
    default: return 'other';
  }
}

function requireService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '检查需要真实 ctx.reflect');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(isPlainObject(service) || (service && typeof service === 'object'), `真实 Profile 中应注册服务 ${SERVICE}`);
  for (const method of REQUIRED_METHODS) {
    assert.equal(typeof service[method], 'function', `服务 ${SERVICE} 缺少方法 ${method}`);
  }
  return service;
}

function maxDeviation(candidate, vector) {
  return candidate.vector.reduce((max, v, i) => Math.max(max, Math.abs(Number(vector[i]) - Number(v))), 0);
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback');

  const service = requireService(ctx, assert);

  /* ---------- 机制 1：观察真实 DSH 会话事件，维护可读取的评价服务 ---------- */
  const beforeSummary = service.getEventSummary();
  assert.ok(Number.isFinite(beforeSummary.total), 'getEventSummary().total 必须是数值');
  assert.ok(isPlainObject(beforeSummary.counts), 'getEventSummary().counts 必须是按类型统计的对象');

  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', '检查需要真实 ctx.sessions');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '应创建真实 DSH 会话');

  const callId = `call-${globalThis.crypto?.randomUUID?.() ?? Date.now()}`;
  const appended = ['turn/start', 'step/start', 'tool/call', 'step/end', 'turn/end'];
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('tool/call', {
    turn: 0,
    step: 0,
    callId,
    name: 'bash',
    arguments: JSON.stringify({ description: 'probe', command: 'true' }),
  });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });

  let summary = service.getEventSummary();
  const deadline = Date.now() + 1000;
  while (summary.total - beforeSummary.total < appended.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    summary = service.getEventSummary();
  }
  assert.ok(
    summary.total - beforeSummary.total >= appended.length,
    `真实会话追加 ${appended.length} 个事件后，服务只观察到 ${summary.total - beforeSummary.total} 个；服务未观察真实会话事件`,
  );
  const expectedKinds = {};
  for (const type of appended) {
    const kind = classifyIndependently(type);
    expectedKinds[kind] = (expectedKinds[kind] ?? 0) + 1;
  }
  for (const [kind, count] of Object.entries(expectedKinds)) {
    const delta = (summary.counts[kind] ?? 0) - (beforeSummary.counts[kind] ?? 0);
    assert.ok(delta >= count, `事件类型 ${kind} 的观察增量为 ${delta}，应至少为 ${count}`);
  }

  /* ---------- 机制 2：内环 critic 阈值、严格失败与重执行标记 ---------- */
  const constraints = service.getConstraints();
  assert.ok(Number.isFinite(constraints.minStructureConsistency), '约束 minStructureConsistency 必须是有限数');
  assert.ok(
    constraints.minStructureConsistency >= 0 && constraints.minStructureConsistency <= 1,
    `minStructureConsistency 应在 [0,1]，实际 ${constraints.minStructureConsistency}`,
  );
  assert.ok(
    constraints.minMotifPreservation >= 0 && constraints.minMotifPreservation <= 1,
    `minMotifPreservation 应在 [0,1]，实际 ${constraints.minMotifPreservation}`,
  );
  assert.ok(
    Number.isInteger(constraints.minValidCandidates) && constraints.minValidCandidates >= 0,
    `minValidCandidates 应为非负整数，实际 ${constraints.minValidCandidates}`,
  );

  const minValid = constraints.minValidCandidates;
  const exactlyAtThresholds = Array.from({ length: minValid }, (_, i) => ({
    id: `valid-${i}`,
    geometry: 0.5,
    baseInteraction: 0.5,
    structureConsistency: constraints.minStructureConsistency,
    motifPreservation: constraints.minMotifPreservation,
  }));
  const belowThreshold =
    constraints.minStructureConsistency > 0
      ? [{
        id: 'below-sc',
        geometry: 0.9,
        baseInteraction: 0.9,
        structureConsistency: Math.max(0, constraints.minStructureConsistency - 0.01),
        motifPreservation: constraints.minMotifPreservation,
      }]
      : constraints.minMotifPreservation > 0
        ? [{
          id: 'below-mp',
          geometry: 0.9,
          baseInteraction: 0.9,
          structureConsistency: constraints.minStructureConsistency,
          motifPreservation: Math.max(0, constraints.minMotifPreservation - 0.01),
        }]
        : [];
  const mixedCandidates = [...exactlyAtThresholds, ...belowThreshold, 'not-a-candidate-object'];
  const expectedMixed = criticExpected(mixedCandidates, constraints);
  const mixed = service.critic(mixedCandidates);
  assert.equal(mixed.total, mixedCandidates.length, 'critic.total 应等于候选数');
  assert.equal(mixed.validCount, expectedMixed.validCount, 'critic.validCount 与阈值独立重算不一致');
  assert.deepEqual(mixed.validIds, expectedMixed.validIds, 'critic.validIds 与阈值独立重算不一致');
  assert.deepEqual(mixed.failedIds, expectedMixed.failedIds, 'critic.failedIds 与阈值独立重算不一致');
  assert.equal(mixed.needsReexecution, expectedMixed.needsReexecution, 'critic.needsReexecution 与独立重算不一致');
  if (exactlyAtThresholds.length > 0) {
    assert.ok(mixed.validIds.includes('valid-0'), '结构/基序指标恰好等于阈值时仍应判为有效（>= 边界）');
  }
  assert.ok(mixed.failedIds.includes('idx:' + (mixedCandidates.length - 1)), '非对象候选必须被标记为失败');
  assert.deepEqual(service.getLastCritic(), mixed, 'getLastCritic 应返回最近一次真实 critic 结果');

  // 反例：足够多的有效候选 -> 不重执行；不足 -> 重执行。
  const enoughValid = Array.from({ length: minValid + 1 }, (_, i) => ({
    id: `enough-${i}`,
    structureConsistency: 1,
    motifPreservation: 1,
  }));
  const enough = service.critic(enoughValid);
  assert.equal(enough.validCount, enoughValid.length, '全有效候选的 validCount 应等于候选数');
  assert.equal(enough.needsReexecution, false, '有效候选数超过阈值时不得要求重执行');

  if (minValid > 0) {
    const tooFew = Array.from({ length: minValid - 1 }, (_, i) => ({
      id: `few-${i}`,
      structureConsistency: 1,
      motifPreservation: 1,
    }));
    const short = service.critic(tooFew);
    assert.equal(short.validCount, tooFew.length, '候选数不足时 validCount 应等于有效候选数');
    assert.equal(short.needsReexecution, true, `有效候选 ${tooFew.length} < ${minValid} 时必须要求重执行`);
  }

  // 反例：结构一致性不足即使基序达标也失败。
  if (constraints.minStructureConsistency > 0) {
    const scFail = service.critic([{
      id: 'sc-only-fail',
      structureConsistency: Math.max(0, constraints.minStructureConsistency - 0.05),
      motifPreservation: 1,
    }]);
    assert.equal(scFail.validCount, 0, '结构一致性低于阈值时不得判为有效');
  }

  assert.throws(() => service.critic('not-an-array'), TypeError, 'critic 对非数组输入应抛出 TypeError');

  /* ---------- 机制 3：外环 planner 的确定性权重/约束调整 ---------- */
  const weights0 = service.getWeights();
  assert.ok(closeTo(sumWeights(weights0), 1), `初始权重应归一化，实际和为 ${sumWeights(weights0)}`);
  const scoreBefore = service.score({ structureConsistency: 1, geometry: 0, baseInteraction: 0, motifPreservation: 0 }).score;
  assert.ok(closeTo(scoreBefore, weights0.structureConsistency, 1e-12), '单指标候选得分应等于对应权重');

  const constraintsBefore = service.getConstraints();
  const collapseRound = service.endRound({
    meanStructureConsistency: 0.9,
    structuralCollapse: true,
    totalCandidates: 4,
    validCandidates: 4,
    meanPairwiseDiversity: 0.9,
    experimentalFeedback: [{ candidateId: 'x', measurement: 0.42 }],
  });
  assert.ok(collapseRound.actions.includes('tighten-structure-consistency'), '结构塌陷标记应触发收紧结构一致性动作');
  assert.ok(
    service.getWeights().structureConsistency > weights0.structureConsistency,
    `结构塌陷后 structureConsistency 权重应提高：${weights0.structureConsistency} -> ${service.getWeights().structureConsistency}`,
  );
  assert.ok(
    closeTo(service.getConstraints().minStructureConsistency, Math.min(1, constraintsBefore.minStructureConsistency + 0.05), 1e-12),
    '结构塌陷后结构一致性阈值应按既定步长收紧（上限 1）',
  );
  assert.ok(closeTo(sumWeights(service.getWeights()), 1), 'planner 调整后权重仍应归一化');
  const scoreAfter = service.score({ structureConsistency: 1, geometry: 0, baseInteraction: 0, motifPreservation: 0 }).score;
  assert.ok(scoreAfter > scoreBefore, '权重调整后同一候选的复合得分必须随之变化');

  const scLowWeights = service.getWeights();
  const scLowBefore = service.getConstraints();
  service.endRound({
    meanStructureConsistency: 0.2,
    totalCandidates: 4,
    validCandidates: 4,
    meanPairwiseDiversity: 0.9,
  });
  assert.ok(
    service.getWeights().structureConsistency > scLowWeights.structureConsistency,
    '结构一致性均值 < 0.5 时也必须提高结构权重（不依赖 collapse 标记）',
  );
  assert.ok(
    closeTo(service.getConstraints().minStructureConsistency, Math.min(1, scLowBefore.minStructureConsistency + 0.05), 1e-12),
    '结构一致性均值 < 0.5 时也必须收紧结构阈值',
  );

  const relaxWeightsBefore = service.getWeights();
  const relaxBefore = service.getConstraints();
  const relaxRound = service.endRound({
    meanStructureConsistency: 0.95,
    totalCandidates: 10,
    validCandidates: 1,
    meanPairwiseDiversity: 0.9,
  });
  assert.ok(relaxRound.actions.includes('relax-motif-preservation'), '有效候选比例 < 0.5 应触发放宽基序阈值动作');
  assert.ok(
    closeTo(
      service.getConstraints().minMotifPreservation,
      Math.max(0.5, relaxBefore.minMotifPreservation - 0.05),
      1e-12,
    ),
    '基序阈值应按既定步长放宽且不低于 0.5',
  );
  assert.ok(
    service.getConstraints().minMotifPreservation <= relaxBefore.minMotifPreservation,
    '放宽基序阈值不得反向收紧',
  );
  assert.ok(closeTo(sumWeights(service.getWeights()), 1), '放宽约束后权重仍应归一化');
  assert.ok(
    closeTo(service.getWeights().structureConsistency, relaxWeightsBefore.structureConsistency, 1e-12),
    '仅有效比例不足时不应同时改变结构权重',
  );

  const diversityWeightsBefore = service.getWeights();
  const diversityBefore = service.getConstraints();
  const diversityRound = service.endRound({
    meanStructureConsistency: 0.95,
    totalCandidates: 10,
    validCandidates: 9,
    meanPairwiseDiversity: 0.05,
  });
  assert.ok(diversityRound.actions.includes('raise-base-interaction-weight'), '多样性 < 0.2 应触发提高 baseInteraction 权重动作');
  assert.ok(
    service.getWeights().baseInteraction > diversityWeightsBefore.baseInteraction,
    '多样性不足时 baseInteraction 权重应提高',
  );
  assert.ok(
    closeTo(service.getConstraints().minMotifPreservation, diversityBefore.minMotifPreservation, 1e-12),
    '多样性不足且有效比例正常时不应放宽基序阈值',
  );
  assert.ok(closeTo(sumWeights(service.getWeights()), 1), '多样性调整后权重仍应归一化');

  const stableWeightsBefore = service.getWeights();
  const stableConstraintsBefore = service.getConstraints();
  const stableRound = service.endRound({
    meanStructureConsistency: 0.6,
    totalCandidates: 10,
    validCandidates: 5,
    meanPairwiseDiversity: 0.5,
    experimentalFeedback: [],
  });
  assert.deepEqual(stableRound.actions, [], '指标均正常的一轮不应触发任何调整动作');
  for (const key of Object.keys(stableWeightsBefore)) {
    assert.ok(
      closeTo(service.getWeights()[key], stableWeightsBefore[key], 1e-12),
      `稳定轮不应改变权重 ${key}`,
    );
  }
  assert.deepEqual(service.getConstraints(), stableConstraintsBefore, '稳定轮不应改变约束');
  assert.deepEqual(service.getLastPlanner().actions, stableRound.actions, 'getLastPlanner 应返回最近一轮 planner 结果');
  assert.ok(service.getRounds().length >= 5, '每轮 endRound 都应记入 getRounds');

  // 边界：结构阈值收紧到 1 后不再越界，权重保持归一化。
  for (let i = 0; i < 12; i += 1) {
    service.endRound({
      meanStructureConsistency: 0.1,
      structuralCollapse: true,
      totalCandidates: 1,
      validCandidates: 1,
      meanPairwiseDiversity: 0.5,
    });
  }
  assert.equal(service.getConstraints().minStructureConsistency, 1, '结构阈值收紧必须封顶在 1');
  assert.ok(closeTo(sumWeights(service.getWeights()), 1), '反复调整后权重必须保持归一化');

  /* ---------- 机制 4：确定性受控噪声重采样 ---------- */
  const parent = { id: 'parent-candidate', vector: [0.5, -0.25, 0.75, 0] };
  const parentCopy = [...parent.vector];
  const a = service.resample(parent, { sigma: 0.1, steps: 4, seed: 7 });
  const b = service.resample(parent, { sigma: 0.1, steps: 4, seed: 7 });
  assert.deepEqual(a.vector, b.vector, '相同 seed 的受控噪声重采样必须完全可复现');
  assert.equal(a.parentId, 'parent-candidate', '重采样结果应保留父候选 id');
  assert.equal(a.vector.length, parent.vector.length, '重采样向量维度应与父候选一致');
  assert.deepEqual(parent.vector, parentCopy, '重采样不得修改父候选向量');

  const differentSeed = service.resample(parent, { sigma: 0.1, steps: 4, seed: 8 });
  assert.notDeepEqual(differentSeed.vector, a.vector, '不同 seed 应产生不同采样结果');
  assert.ok(
    maxDeviation(parent, differentSeed.vector) > 1e-6,
    '不同 seed 的采样不应退化为父候选本身',
  );

  const zeroSigma = service.resample(parent, { sigma: 0, steps: 4, seed: 7 });
  for (let i = 0; i < parent.vector.length; i += 1) {
    assert.ok(closeTo(zeroSigma.vector[i], parent.vector[i], 1e-12), 'sigma=0 时重采样结果应等于父候选');
  }

  const largerSigma = service.resample(parent, { sigma: 0.5, steps: 4, seed: 7 });
  assert.ok(
    maxDeviation(parent, largerSigma.vector) > maxDeviation(parent, a.vector),
    '同一 seed 下更大 sigma 应产生更大的邻域偏移',
  );

  assert.throws(() => service.resample({ id: 'no-vector' }), TypeError, '缺少 vector 的候选重采样应抛出 TypeError');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(typeof runTask === 'function', '集成检查需要真实 runTask');
  const service = requireService(ctx, assert);
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', '集成检查需要真实 ctx.tools');

  /* ---------- 阶段 1：真实任务中是否真的存在可被模型调用的评价入口 ---------- */
  const discoverySnapshot = service.getEventSummary();
  let toolName = null;

  const discovery = await runTask({
    prompt: '记录当前任务状态，本轮不要调用工具。',
    responses: ['已记录当前任务状态。'],
    before: (agent) => {
      assert.ok(agent && typeof agent === 'object', 'runTask.before 应收到真实 Agent');
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实 Agent 的工具定义不应为空');
      const matched = definitions.filter((definition) => definition && TOOL_NAME_PATTERN.test(String(definition.name)));
      assert.ok(
        matched.length > 0,
        '真实 Agent 的工具集中没有双环评价入口：内环 critic 的“是否重执行该子步骤”从未在真实执行中产生并进入下一次模型调用。'
          + ` 当前模型可见工具: ${definitions.map((definition) => definition?.name).join(', ')}`,
      );
      const definition = matched[0];
      toolName = definition.name;
      const parameters = definition.parameters ?? definition.inputSchema;
      assert.ok(isPlainObject(parameters), `评价入口 ${toolName} 必须声明参数 JSON Schema`);
      const properties = parameters.properties ?? {};
      assert.ok(
        properties.candidates,
        `评价入口 ${toolName} 必须接受 candidates 参数，供真实模型提交本轮候选并触发内环 critic`,
      );
      const required = Array.isArray(parameters.required) ? parameters.required : [];
      assert.deepEqual(
        required.filter((key) => key !== 'candidates'),
        [],
        `评价入口 ${toolName} 还要求额外参数 ${required.join(', ')}；集成检查只提供 candidates`,
      );
    },
    after: (agent, { events }) => {
      assert.ok(Array.isArray(events) && events.length > 0, '真实任务应产生会话事件');
      const afterSummary = service.getEventSummary();
      assert.ok(
        afterSummary.total - discoverySnapshot.total >= events.length,
        `真实任务产生 ${events.length} 个事件，评价服务只新增 ${afterSummary.total - discoverySnapshot.total} 个；评价器未观察真实执行`,
      );
      const expectedFromTask = {};
      for (const event of events) {
        const kind = classifyIndependently(event.type);
        expectedFromTask[kind] = (expectedFromTask[kind] ?? 0) + 1;
      }
      for (const [kind, count] of Object.entries(expectedFromTask)) {
        const delta = (afterSummary.counts[kind] ?? 0) - (discoverySnapshot.counts[kind] ?? 0);
        assert.ok(delta >= count, `真实任务中 ${kind} 事件 ${count} 个，评价服务只记录 ${delta} 个`);
      }
    },
  });
  assert.ok(discovery && Array.isArray(discovery.requests), 'runTask 应返回真实模型请求');
  assert.ok(toolName, '未发现模型可见的双环评价入口');

  /* ---------- 阶段 2：低质量候选 -> critic 标记重执行 -> 结论进入下一次真实模型请求 ---------- */
  const constraints = service.getConstraints();
  const lowCandidates = [
    {
      id: 'qc-low-1',
      geometry: 0.4,
      baseInteraction: 0.4,
      structureConsistency: Math.max(0, constraints.minStructureConsistency - 0.2),
      motifPreservation: Math.max(0, constraints.minMotifPreservation - 0.2),
    },
    {
      id: 'qc-low-2',
      geometry: 0.3,
      baseInteraction: 0.3,
      structureConsistency: Math.max(0, constraints.minStructureConsistency - 0.3),
      motifPreservation: Math.max(0, constraints.minMotifPreservation - 0.3),
    },
  ];
  const lowExpected = criticExpected(lowCandidates, constraints);
  if (constraints.minValidCandidates > 0) {
    assert.equal(lowExpected.needsReexecution, true, '低质量候选应触发内环重执行决策（有效数 < 阈值）');
  }
  const lowSnapshot = service.getEventSummary();

  await runTask({
    prompt: '提交本轮候选给内环评价，并按评价结论继续该子步骤。',
    responses: [
      { tool: toolName, arguments: { candidates: lowCandidates } },
      '已读取评价结果，按评价结论继续该子步骤。',
    ],
    after: (agent, { requests, events }) => {
      assert.ok(requests.length >= 2, `内环评价后应产生下一次真实模型请求，实际 ${requests.length} 次`);
      const callEvent = events.find((event) => event.type === 'tool/call' && event.data?.name === toolName);
      assert.ok(callEvent, `真实会话中模型未调用评价入口 ${toolName}`);
      const resultEvent = events.find(
        (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === callEvent.data.callId,
      );
      assert.ok(resultEvent, '评价入口必须产生真实 tool/result');
      assert.ok(
        resultEvent.data.message.isError !== true,
        `评价入口执行失败：${requestVisibleText({ messages: [resultEvent.data.message] })}`,
      );
      const nextText = requestVisibleText(requests[1]);
      const decision = nextText.match(/"needsReexecution"\s*:\s*(true|false)/);
      assert.ok(
        decision,
        '评价结论没有以 needsReexecution 字段进入下一次真实模型请求；内环决策未驱动后续执行',
      );
      assert.equal(
        decision[1],
        String(lowExpected.needsReexecution),
        '下一次模型请求中的 needsReexecution 与独立按阈值计算不一致',
      );
      const lastCritic = service.getLastCritic();
      assert.ok(lastCritic, '评价入口执行后服务应记录最近一次 critic 结果');
      assert.equal(lastCritic.needsReexecution, lowExpected.needsReexecution, '服务状态 needsReexecution 与独立计算不一致');
      assert.equal(lastCritic.validCount, lowExpected.validCount, '服务状态 validCount 与独立计算不一致');
      const afterSummary = service.getEventSummary();
      assert.ok(
        (afterSummary.counts['tool-call'] ?? 0) - (lowSnapshot.counts['tool-call'] ?? 0) >= 1,
        '评价服务未记录本次真实工具调用事件',
      );
      assert.ok(
        (afterSummary.counts['tool-result'] ?? 0) - (lowSnapshot.counts['tool-result'] ?? 0) >= 1,
        '评价服务未记录本次真实工具结果事件',
      );
    },
  });

  /* ---------- 阶段 3：反例，高质量候选 -> 不重执行 ---------- */
  const passingCount = Math.max(constraints.minValidCandidates, 1) + 1;
  const highCandidates = Array.from({ length: passingCount }, (_, i) => ({
    id: `qc-pass-${i}`,
    geometry: 1,
    baseInteraction: 1,
    structureConsistency: 1,
    motifPreservation: 1,
  }));
  const highExpected = criticExpected(highCandidates, constraints);
  assert.equal(highExpected.needsReexecution, false, '高质量候选不应触发重执行');

  await runTask({
    prompt: '提交本轮候选给内环评价，并按评价结论继续该子步骤。',
    responses: [
      { tool: toolName, arguments: { candidates: highCandidates } },
      '评价通过，继续。',
    ],
    after: (agent, { requests, events }) => {
      assert.ok(requests.length >= 2, `内环评价后应产生下一次真实模型请求，实际 ${requests.length} 次`);
      const callEvent = events.find((event) => event.type === 'tool/call' && event.data?.name === toolName);
      assert.ok(callEvent, `真实会话中模型未调用评价入口 ${toolName}`);
      const resultEvent = events.find(
        (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === callEvent.data.callId,
      );
      assert.ok(resultEvent, '评价入口必须产生真实 tool/result');
      assert.ok(
        resultEvent.data.message.isError !== true,
        `评价入口执行失败：${requestVisibleText({ messages: [resultEvent.data.message] })}`,
      );
      const nextText = requestVisibleText(requests[1]);
      const decision = nextText.match(/"needsReexecution"\s*:\s*(true|false)/);
      assert.ok(decision, '评价结论没有以 needsReexecution 字段进入下一次真实模型请求');
      assert.equal(decision[1], 'false', '高质量候选在下一次真实模型请求中必须显示 needsReexecution=false');
      const lastCritic = service.getLastCritic();
      assert.ok(lastCritic, '评价入口执行后服务应记录最近一次 critic 结果');
      assert.equal(lastCritic.needsReexecution, false, '高质量候选不应要求重执行');
      assert.equal(lastCritic.validCount, highExpected.validCount, '高质量候选的 validCount 与独立计算不一致');
      assert.ok(
        service.getConstraints().minValidCandidates <= highExpected.validCount,
        '有效候选数应不少于约束要求',
      );
    },
  });
}