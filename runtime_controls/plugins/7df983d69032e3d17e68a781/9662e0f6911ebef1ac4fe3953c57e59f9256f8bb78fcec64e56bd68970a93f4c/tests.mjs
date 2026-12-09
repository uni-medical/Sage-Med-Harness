// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scoreCandidate,
  criticCheck,
  plannerUpdate,
  summarizeExperimentalFeedback,
  resampleNeighborhood,
  makeRng,
  classifyEvent,
  apply,
  name,
  inject,
} from './index.mjs';

const SERVICE_NAME = 'rhoagentDualLoopFeedback';
const CRITIC_TOOL = 'rhoagent_dual_loop_critic';
const RESAMPLE_TOOL = 'rhoagent_dual_loop_resample';
const ROUND_TOOL = 'rhoagent_dual_loop_end_round';

/** 最小假 ctx：只实现 apply 装配所需的宿主接口，用于验证注册行为本身。 */
function makeFakeCtx() {
  const listeners = [];
  const registered = [];
  const promptSections = [];
  const provided = new Map();
  const ctx = {
    on(type, cb) {
      listeners.push({ type, cb });
    },
    provide(serviceName, value) {
      provided.set(serviceName, value);
    },
    tools: {
      register(definition) {
        registered.push(definition);
      },
    },
    systemPrompt: {
      section(section) {
        promptSections.push(section);
      },
    },
  };
  return { ctx, listeners, registered, promptSections, provided };
}

function findTool(registered, toolName) {
  const definition = registered.find((entry) => entry.name === toolName);
  assert.ok(definition, `应注册工具 ${toolName}`);
  return definition;
}

function sumWeights(weights) {
  return Object.values(weights).reduce((a, b) => a + b, 0);
}

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('tools'), 'inject 必须等待 tools 服务，才能注册模型可见评价入口');
  assert.ok(inject.includes('systemPrompt'), 'inject 必须等待 systemPrompt 服务，才能注入协议说明');
});

test('scoreCandidate weights sum to 1 and bounded', () => {
  const r = scoreCandidate({ geometry: 1, baseInteraction: 1, structureConsistency: 1, motifPreservation: 1 });
  assert.ok(Math.abs(r.score - 1) < 1e-9);
  const s = Object.values(r.weights).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(s - 1) < 1e-9);
});

test('scoreCandidate clamps out-of-range and rejects non-object', () => {
  const r = scoreCandidate({ geometry: 5, baseInteraction: -3, structureConsistency: 0.5, motifPreservation: 0.5 });
  assert.equal(r.parts.geometry, 1);
  assert.equal(r.parts.baseInteraction, 0);
  assert.throws(() => scoreCandidate(null), TypeError);
});

test('criticCheck flags reexecution when valid below threshold', () => {
  const cands = [
    { id: 'a', structureConsistency: 0.9, motifPreservation: 0.9 },
    { id: 'b', structureConsistency: 0.2, motifPreservation: 0.9 },
  ];
  const r = criticCheck(cands, { minStructureConsistency: 0.5, minMotifPreservation: 0.8, minValidCandidates: 2 });
  assert.equal(r.validCount, 1);
  assert.equal(r.needsReexecution, true);
  assert.deepEqual(r.validIds, ['a']);
  assert.deepEqual(r.failedIds, ['b']);
});

test('criticCheck passes when enough valid candidates', () => {
  const cands = [
    { id: 'a', structureConsistency: 0.9, motifPreservation: 0.9 },
    { id: 'b', structureConsistency: 0.8, motifPreservation: 0.9 },
  ];
  const r = criticCheck(cands, { minStructureConsistency: 0.5, minMotifPreservation: 0.8, minValidCandidates: 2 });
  assert.equal(r.needsReexecution, false);
});

test('criticCheck rejects non-array', () => {
  assert.throws(() => criticCheck('x'), TypeError);
});

test('plannerUpdate tightens structure on collapse', () => {
  const r = plannerUpdate(
    { meanStructureConsistency: 0.3, totalCandidates: 10, validCandidates: 8, meanPairwiseDiversity: 0.5 },
    {},
  );
  assert.ok(r.weights.structureConsistency > 0.3);
  assert.ok(r.constraints.minStructureConsistency > 0.5);
  assert.ok(r.actions.includes('tighten-structure-consistency'));
});

test('plannerUpdate relaxes motif when valid ratio low', () => {
  const r = plannerUpdate(
    { meanStructureConsistency: 0.9, totalCandidates: 10, validCandidates: 2, meanPairwiseDiversity: 0.5 },
    {},
  );
  assert.ok(r.constraints.minMotifPreservation < 0.8);
  assert.ok(r.actions.includes('relax-motif-preservation'));
});

test('plannerUpdate raises baseInteraction on low diversity', () => {
  const r = plannerUpdate(
    { meanStructureConsistency: 0.9, totalCandidates: 10, validCandidates: 9, meanPairwiseDiversity: 0.05 },
    {},
  );
  assert.ok(r.actions.includes('raise-base-interaction-weight'));
});

test('plannerUpdate rejects non-object', () => {
  assert.throws(() => plannerUpdate(null), TypeError);
});

test('makeRng deterministic for same seed', () => {
  const a = makeRng(42);
  const b = makeRng(42);
  for (let i = 0; i < 5; i += 1) assert.equal(a(), b());
});

test('resampleNeighborhood deterministic and near parent', () => {
  const cand = { id: 'c1', vector: [0, 0, 0, 0] };
  const r1 = resampleNeighborhood(cand, { sigma: 0.1, steps: 5, seed: 7 });
  const r2 = resampleNeighborhood(cand, { sigma: 0.1, steps: 5, seed: 7 });
  assert.deepEqual(r1.vector, r2.vector);
  assert.equal(r1.parentId, 'c1');
  for (const v of r1.vector) assert.ok(Math.abs(v) < 1);
});

test('resampleNeighborhood rejects missing vector', () => {
  assert.throws(() => resampleNeighborhood({ id: 'x' }), TypeError);
});

test('classifyEvent maps known types', () => {
  assert.equal(classifyEvent({ type: 'step/start' }).kind, 'step-start');
  assert.equal(classifyEvent({ type: 'turn/end' }).kind, 'turn-end');
  assert.equal(classifyEvent({ type: 'tool/result' }).kind, 'tool-result');
  assert.equal(classifyEvent({}).kind, 'unknown');
});

test('apply requires ctx.on', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

test('summarizeExperimentalFeedback aggregates bounded window', () => {
  const empty = summarizeExperimentalFeedback([]);
  assert.deepEqual(empty, { count: 0, measured: 0, mean: null, lowSupport: false, ignored: 0 });

  const summary = summarizeExperimentalFeedback(
    [{ measurement: 0.2 }, { measurement: 0.6 }, { measurement: 'bad' }, { measurement: 0.4 }],
  );
  assert.equal(summary.count, 4);
  assert.equal(summary.measured, 3);
  assert.equal(summary.ignored, 1);
  assert.ok(Math.abs(summary.mean - 0.4) < 1e-12);
  assert.equal(summary.lowSupport, true);

  const windowed = summarizeExperimentalFeedback([{ measurement: 0.9 }, { measurement: 0.1 }], 1);
  assert.equal(windowed.measured, 1);
  assert.equal(windowed.ignored, 1);
  assert.equal(windowed.lowSupport, false);

  const malformed = summarizeExperimentalFeedback('not-an-array');
  assert.equal(malformed.measured, 0);
  assert.equal(malformed.ignored, 1);
});

test('plannerUpdate weighs low-support experimental feedback within bounds', () => {
  const r = plannerUpdate(
    {
      meanStructureConsistency: 0.9,
      totalCandidates: 10,
      validCandidates: 9,
      meanPairwiseDiversity: 0.5,
      experimentalFeedback: [{ candidateId: 'x', measurement: 0.3 }],
    },
    {},
  );
  assert.deepEqual(r.actions, ['weigh-experimental-support']);
  assert.ok(r.weights.motifPreservation > 0.2, '实验支持不足时应提高 motifPreservation 权重');
  assert.ok(Math.abs(sumWeights(r.weights) - 1) < 1e-9, '调整后权重仍应归一化');
  assert.equal(r.constraints.minMotifPreservation, 0.8);
  assert.equal(r.experimental.lowSupport, true);

  const stable = plannerUpdate(
    {
      meanStructureConsistency: 0.6,
      totalCandidates: 10,
      validCandidates: 5,
      meanPairwiseDiversity: 0.5,
      experimentalFeedback: [{ candidateId: 'y', measurement: 0.9 }],
    },
    {},
  );
  assert.deepEqual(stable.actions, [], '实验支持充分时不得产生额外动作');
  assert.equal(stable.weights.motifPreservation, 0.2);
});

test('apply registers model-visible tools, prompt section and service', () => {
  const { ctx, listeners, registered, promptSections, provided } = makeFakeCtx();
  const service = apply(ctx, {
    constraints: { minStructureConsistency: 0.5, minMotifPreservation: 0.8, minValidCandidates: 2 },
  });
  assert.deepEqual(service.getToolNames(), [CRITIC_TOOL, RESAMPLE_TOOL, ROUND_TOOL]);
  assert.equal(registered[0].name, CRITIC_TOOL, 'critic 必须是最先注册的评价入口');
  assert.equal(typeof registered[0].execute, 'function');
  assert.equal(typeof registered[0].output.render, 'function');
  assert.equal(provided.get(SERVICE_NAME), service, '服务必须通过 ctx.provide 暴露');
  assert.equal(promptSections.length, 1);
  assert.ok(listeners.some((entry) => entry.type === 'session/event'), '必须观察真实会话事件');
  assert.ok(/rhoagent_dual_loop_critic/.test(promptSections[0].text), '协议说明应指向真实工具名');

  const listener = listeners.find((entry) => entry.type === 'session/event');
  listener.cb({ id: 's1' }, { type: 'step/start' });
  listener.cb({ id: 's1' }, { type: 'tool/result' });
  listener.cb({ id: 's1' }, { type: 'mystery/type' });
  const summary = service.getEventSummary();
  assert.equal(summary.total, 3);
  assert.equal(summary.counts['step-start'], 1);
  assert.equal(summary.counts['tool-result'], 1);
  assert.equal(summary.counts.other, 1);
});

test('critic tool returns model-visible reexecution decision', async () => {
  const { ctx, registered } = makeFakeCtx();
  const service = apply(ctx, {
    constraints: { minStructureConsistency: 0.5, minMotifPreservation: 0.8, minValidCandidates: 2 },
  });
  const critic = findTool(registered, CRITIC_TOOL);

  const low = await critic.execute({
    candidates: [
      { id: 'ok', structureConsistency: 1, motifPreservation: 1 },
      { id: 'bad', structureConsistency: 0.1, motifPreservation: 0.9 },
    ],
  });
  assert.equal(low.needsReexecution, true);
  assert.equal(low.validCount, 1);
  assert.equal(low.decision, 'reexecute-substep');
  assert.deepEqual(service.getLastCritic().needsReexecution, true);
  const renderedLow = critic.output.render({}, low).map((block) => block.text).join('\n');
  assert.match(renderedLow, /"needsReexecution"\s*:\s*true/);
  assert.match(renderedLow, /rhoagent_dual_loop_resample/);

  const high = await critic.execute({
    candidates: [
      { id: 'a', structureConsistency: 1, motifPreservation: 1 },
      { id: 'b', structureConsistency: 0.9, motifPreservation: 0.9 },
    ],
  });
  assert.equal(high.needsReexecution, false);
  assert.equal(high.decision, 'continue-substep');
  const renderedHigh = critic.output.render({}, high).map((block) => block.text).join('\n');
  assert.match(renderedHigh, /"needsReexecution"\s*:\s*false/);

  await assert.rejects(async () => critic.execute({ candidates: 'not-an-array' }), TypeError);
  await assert.rejects(async () => critic.execute({}), TypeError);
});

test('resample tool is deterministic and respects zero sigma', async () => {
  const { ctx, registered } = makeFakeCtx();
  apply(ctx, {});
  const resample = findTool(registered, RESAMPLE_TOOL);
  const parent = { id: 'p', vector: [0.5, -0.25, 0.75] };

  const first = await resample.execute({ parent, sigma: 0.1, steps: 4, seed: 7 });
  const second = await resample.execute({ parent, sigma: 0.1, steps: 4, seed: 7 });
  assert.deepEqual(first.variants[0].vector, second.variants[0].vector);
  assert.equal(first.variants[0].parentId, 'p');
  assert.deepEqual(parent.vector, [0.5, -0.25, 0.75], '重采样不得修改父向量');

  const zero = await resample.execute({ parent, sigma: 0, steps: 4, seed: 7 });
  for (let i = 0; i < parent.vector.length; i += 1) {
    assert.ok(Math.abs(zero.variants[0].vector[i] - parent.vector[i]) < 1e-12);
  }

  const many = await resample.execute({ parent, sigma: 0.1, steps: 2, seeds: [1, 2, 3] });
  assert.equal(many.variants.length, 3);
  assert.deepEqual(new Set(many.variants.map((variant) => variant.seed)), new Set([1, 2, 3]));

  await assert.rejects(async () => resample.execute({}), TypeError);
});

test('round tool updates planner state and proposes next-round seeds', async () => {
  const { ctx, registered } = makeFakeCtx();
  const service = apply(ctx, {});
  const round = findTool(registered, ROUND_TOOL);
  const parent = { id: 'p', vector: [0.5, -0.25] };

  const value = await round.execute({
    roundStats: {
      meanStructureConsistency: 0.2,
      totalCandidates: 10,
      validCandidates: 2,
      meanPairwiseDiversity: 0.05,
      experimentalFeedback: [{ candidateId: 'x', measurement: 0.3 }],
    },
    parent,
    seeds: [7],
  });
  assert.ok(value.actions.includes('tighten-structure-consistency'));
  assert.ok(value.actions.includes('relax-motif-preservation'));
  assert.ok(Math.abs(sumWeights(value.weights) - 1) < 1e-9);
  assert.equal(value.experimentalSummary.lowSupport, true);
  assert.equal(value.nextRoundSeeds.length, 1);
  assert.deepEqual(value.nextRoundSeeds[0].vector, service.resample(parent, { sigma: 0.1, steps: 5, seed: 7 }).vector);
  assert.deepEqual(service.getLastPlanner().actions, value.actions);
  assert.equal(service.getRounds().length, 1);

  const stable = await round.execute({
    roundStats: { meanStructureConsistency: 0.6, totalCandidates: 10, validCandidates: 5, meanPairwiseDiversity: 0.5 },
  });
  assert.deepEqual(stable.actions, [], '稳定轮不得产生调整动作');
  assert.deepEqual(stable.nextRoundSeeds, [], '未提供父向量时不得编造种子');
  assert.equal(service.getRounds().length, 2);

  await assert.rejects(async () => round.execute({}), TypeError);
});

/**
 * 本文件自带的准入自检：只能在插件已被宿主真实挂载的 Profile 中运行。
 * 不得重复调用 apply（宿主已挂载会因重复注册服务而失败），必须经 ctx.reflect.get 取真实服务。
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'runtimeCheck 需要真实 ctx.reflect');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `真实 Profile 中应注册服务 ${SERVICE_NAME}`);
  for (const method of [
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
    'getToolNames',
  ]) {
    assert.equal(typeof service[method], 'function', `服务缺少方法 ${method}`);
  }

  // 机制入口：模型可见工具面必须由真实工具注册表提供，且 critic 排在最前。
  const toolNames = service.getToolNames();
  assert.deepEqual(toolNames, [CRITIC_TOOL, RESAMPLE_TOOL, ROUND_TOOL]);
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'runtimeCheck 需要真实 ctx.tools');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实 Profile 的工具定义不应为空');
  const criticDefinition = definitions.find((definition) => definition && definition.name === CRITIC_TOOL);
  assert.ok(criticDefinition, `模型可见工具集中应包含 ${CRITIC_TOOL}`);
  assert.deepEqual(
    (criticDefinition.parameters?.required ?? []).filter((key) => key !== 'candidates'),
    [],
    'critic 工具除 candidates 外不得要求额外参数',
  );
  const resampleDefinition = definitions.find((definition) => definition && definition.name === RESAMPLE_TOOL);
  const roundDefinition = definitions.find((definition) => definition && definition.name === ROUND_TOOL);
  assert.ok(resampleDefinition && roundDefinition, '重采样与 planner 入口必须同时模型可见');

  // 机制 1：真实会话事件被观察。
  const beforeSummary = service.getEventSummary();
  assert.ok(Number.isFinite(beforeSummary.total), 'getEventSummary().total 必须是数值');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'runtimeCheck 需要真实 ctx.sessions');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '应创建真实 DSH 会话');
  const appended = ['turn/start', 'step/start', 'tool/call', 'step/end', 'turn/end'];
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('tool/call', {
    turn: 0,
    step: 0,
    callId: `call-${Date.now()}`,
    name: 'bash',
    arguments: JSON.stringify({ description: 'probe', command: 'true' }),
  });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  let summary = service.getEventSummary();
  const deadline = Date.now() + 2000;
  while (summary.total - beforeSummary.total < appended.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    summary = service.getEventSummary();
  }
  assert.ok(
    summary.total - beforeSummary.total >= appended.length,
    `真实会话追加 ${appended.length} 个事件后只观察到 ${summary.total - beforeSummary.total} 个`,
  );
  assert.ok((summary.counts['tool-call'] ?? 0) - (beforeSummary.counts['tool-call'] ?? 0) >= 1);
  assert.ok((summary.counts['turn-end'] ?? 0) - (beforeSummary.counts['turn-end'] ?? 0) >= 1);

  // 机制 2：内环 critic 阈值边界、严格失败与重执行标记。
  const constraints = service.getConstraints();
  const minValid = constraints.minValidCandidates;
  const validAtThreshold = {
    id: 'at-threshold',
    structureConsistency: constraints.minStructureConsistency,
    motifPreservation: constraints.minMotifPreservation,
  };
  const belowThreshold = {
    id: 'below-threshold',
    structureConsistency: Math.max(0, constraints.minStructureConsistency - 0.01),
    motifPreservation: Math.max(0, constraints.minMotifPreservation - 0.01),
  };
  const mixedCandidates = [validAtThreshold, belowThreshold, 'not-a-candidate-object'];
  const mixed = service.critic(mixedCandidates);
  assert.equal(mixed.total, mixedCandidates.length);
  assert.equal(mixed.validCount, 1, '恰好等于阈值应判为有效，低于阈值应失败');
  assert.deepEqual(mixed.validIds, ['at-threshold']);
  assert.deepEqual(mixed.failedIds, ['below-threshold', 'idx:2']);
  assert.equal(mixed.needsReexecution, minValid > 1);
  assert.deepEqual(service.getLastCritic(), mixed, 'getLastCritic 应返回最近一次 critic 结果');
  assert.throws(() => service.critic('not-an-array'), TypeError);

  const toolValue = await criticDefinition.execute({ candidates: mixedCandidates }, {});
  assert.equal(toolValue.needsReexecution, mixed.needsReexecution);
  assert.equal(toolValue.validCount, mixed.validCount);
  const visible = criticDefinition.output.render({}, toolValue).map((block) => block.text).join('\n');
  assert.match(visible, /"needsReexecution"\s*:(true|false)/, 'critic 结果必须以可解析形式进入模型可见输出');
  if (minValid > 1) {
    const few = service.critic([validAtThreshold]);
    assert.equal(few.needsReexecution, true, '有效候选不足时必须要求重执行');
  }

  // 机制 3：外环 planner 的确定性调整与实验反馈有界聚合。
  const weightsBefore = service.getWeights();
  assert.ok(Math.abs(sumWeights(weightsBefore) - 1) < 1e-9);
  const scoreBefore = service.score({ structureConsistency: 1, geometry: 0, baseInteraction: 0, motifPreservation: 0 }).score;
  assert.ok(Math.abs(scoreBefore - weightsBefore.structureConsistency) < 1e-12);
  const constraintsBefore = service.getConstraints();
  const updated = service.endRound({
    meanStructureConsistency: 0.2,
    totalCandidates: 10,
    validCandidates: 2,
    meanPairwiseDiversity: 0.05,
    experimentalFeedback: [{ candidateId: 'x', measurement: 0.3 }],
  });
  assert.ok(updated.actions.includes('tighten-structure-consistency'));
  assert.ok(updated.actions.includes('relax-motif-preservation'));
  assert.ok(updated.actions.includes('raise-base-interaction-weight'));
  assert.ok(updated.actions.includes('weigh-experimental-support'));
  assert.ok(service.getWeights().structureConsistency > weightsBefore.structureConsistency);
  assert.ok(Math.abs(sumWeights(service.getWeights()) - 1) < 1e-9);
  assert.ok(Math.abs(service.getConstraints().minStructureConsistency
    - Math.min(1, constraintsBefore.minStructureConsistency + 0.05)) < 1e-12);
  assert.ok(Math.abs(service.getConstraints().minMotifPreservation
    - Math.max(0.5, constraintsBefore.minMotifPreservation - 0.05)) < 1e-12);
  assert.deepEqual(service.getLastPlanner().actions, updated.actions);
  assert.ok(service.getRounds().length >= 1);

  const stable = service.endRound({
    meanStructureConsistency: 0.6,
    totalCandidates: 10,
    validCandidates: 5,
    meanPairwiseDiversity: 0.5,
    experimentalFeedback: [],
  });
  assert.deepEqual(stable.actions, [], '指标正常的稳定轮不得产生调整动作');

  // 机制 4：确定性受控噪声重采样。
  const parent = { id: 'parent-candidate', vector: [0.5, -0.25, 0.75, 0] };
  const parentCopy = [...parent.vector];
  const first = service.resample(parent, { sigma: 0.1, steps: 4, seed: 7 });
  const again = service.resample(parent, { sigma: 0.1, steps: 4, seed: 7 });
  assert.deepEqual(first.vector, again.vector, '相同 seed 的重采样必须完全可复现');
  assert.equal(first.parentId, 'parent-candidate');
  assert.deepEqual(parent.vector, parentCopy, '重采样不得修改父候选');
  const differentSeed = service.resample(parent, { sigma: 0.1, steps: 4, seed: 8 });
  assert.notDeepEqual(differentSeed.vector, first.vector);
  const zeroSigma = service.resample(parent, { sigma: 0, steps: 4, seed: 7 });
  for (let i = 0; i < parent.vector.length; i += 1) {
    assert.ok(Math.abs(zeroSigma.vector[i] - parent.vector[i]) < 1e-12, 'sigma=0 应回落到父候选');
  }
  assert.throws(() => service.resample({ id: 'no-vector' }), TypeError);

  const resampled = await resampleDefinition.execute({ parent, sigma: 0.1, steps: 4, seed: 7 }, {});
  assert.deepEqual(resampled.variants[0].vector, first.vector);
  const roundsBefore = service.getRounds().length;
  const roundValue = await roundDefinition.execute({
    roundStats: { meanStructureConsistency: 0.6, totalCandidates: 10, validCandidates: 5, meanPairwiseDiversity: 0.5 },
    parent,
    seeds: [7],
    sigma: 0.1,
    steps: 4,
  }, {});
  assert.equal(service.getRounds().length, roundsBefore + 1);
  assert.deepEqual(roundValue.nextRoundSeeds[0].vector, first.vector);
}