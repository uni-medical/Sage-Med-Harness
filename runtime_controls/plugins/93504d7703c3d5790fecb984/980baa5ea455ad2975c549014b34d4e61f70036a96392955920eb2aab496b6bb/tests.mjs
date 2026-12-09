// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, name, inject, __test } from './index.mjs';

const {
  normalizeConfig,
  createWorkingMemory,
  computeReward,
  discountedReturn,
  selectTopK,
  selectAction,
  planStep,
  advance,
  shouldBacktrack,
  isTerminal,
  summarize,
  renderWorkingMemory,
  createOrchestrator,
} = __test;

test('name and inject are declared', () => {
  assert.equal(name, 'clinicalagents-mcts-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeConfig rejects invalid topK', () => {
  assert.throws(() => normalizeConfig({ topK: 0 }), /topK/);
  assert.throws(() => normalizeConfig({ topK: 1.5 }), /topK/);
});

test('normalizeConfig rejects invalid discount', () => {
  assert.throws(() => normalizeConfig({ discount: 0 }), /discount/);
  assert.throws(() => normalizeConfig({ discount: 1.2 }), /discount/);
});

test('normalizeConfig fills defaults', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.topK, 3);
  assert.equal(cfg.rollouts, 2);
  assert.equal(cfg.maxSteps, 4);
  assert.equal(cfg.discount, 0.9);
});

test('createWorkingMemory rejects non-array evidence', () => {
  assert.throws(() => createWorkingMemory({ evidence: 'x' }), /evidence/);
});

test('createWorkingMemory rejects out-of-range confidence', () => {
  assert.throws(() => createWorkingMemory({ confidence: 1.5 }), /confidence/);
});

test('createWorkingMemory copies arrays', () => {
  const src = ['a'];
  const mem = createWorkingMemory({ evidence: src });
  src.push('b');
  assert.deepEqual(mem.evidence, ['a']);
});

test('computeReward rewards missing-evidence reduction', () => {
  const cfg = normalizeConfig({ alpha: 2, beta: 1, gamma: 0.5 });
  const prev = createWorkingMemory({ missing: ['x', 'y'], confidence: 0.2 });
  const next = createWorkingMemory({ missing: ['x'], confidence: 0.2 });
  assert.equal(computeReward(prev, next, cfg), 2);
});

test('computeReward rewards confidence gain', () => {
  const cfg = normalizeConfig({ alpha: 1, beta: 3, gamma: 0.5 });
  const prev = createWorkingMemory({ missing: [], confidence: 0.2 });
  const next = createWorkingMemory({ missing: [], confidence: 0.5 });
  assert.ok(Math.abs(computeReward(prev, next, cfg) - 0.9) < 1e-9);
});

test('computeReward penalizes uninformative action', () => {
  const cfg = normalizeConfig({ alpha: 1, beta: 1, gamma: 2 });
  const prev = createWorkingMemory({ missing: ['x'], confidence: 0.4 });
  const next = createWorkingMemory({ missing: ['x'], confidence: 0.4 });
  assert.equal(computeReward(prev, next, cfg), -2);
});

test('discountedReturn applies geometric discount', () => {
  const cfg = normalizeConfig({ discount: 0.5 });
  assert.equal(discountedReturn([1, 1, 1], 0, cfg), 1.75);
  assert.equal(discountedReturn([1, 1, 1], 1, cfg), 1.5);
});

test('selectTopK sorts by prior and truncates', () => {
  const out = selectTopK([
    { action: 'a', prior: 0.1 },
    { action: 'b', prior: 0.9 },
    { action: 'c', prior: 0.5 },
  ], 2);
  assert.deepEqual(out.map((x) => x.action), ['b', 'c']);
});

test('selectTopK rejects empty priors', () => {
  assert.throws(() => selectTopK([], 2), /priors/);
});

test('selectTopK rejects negative prior', () => {
  assert.throws(() => selectTopK([{ action: 'a', prior: -1 }], 1), /prior/);
});

test('selectAction combines Q and prior', () => {
  const cfg = normalizeConfig({ lambda: 1 });
  const chosen = selectAction(
    [{ action: 'a', prior: 0.1 }, { action: 'b', prior: 0.9 }],
    [1.0, 0.0],
    cfg,
  );
  assert.equal(chosen.action, 'a');
  assert.ok(Math.abs(chosen.score - 1.1) < 1e-9);
});

test('planStep picks action using rollouts and reports backtrack', () => {
  const cfg = normalizeConfig({ topK: 2, rollouts: 2, lambda: 0.5, discount: 1 });
  const memory = { evidence: ['fever'], missing: ['ct'], confidence: 0.3 };
  const priors = [
    { action: 'order-ct', prior: 0.6 },
    { action: 'treat', prior: 0.4 },
  ];
  const rollout = (action) => (action === 'order-ct' ? [1, 1] : [0, 0]);
  const result = planStep({ memory, priors, stageMap: { ct: 'imaging' } }, cfg, rollout);
  assert.equal(result.action, 'order-ct');
  assert.equal(result.backtrack, true);
  assert.equal(result.backtrackStage, 'imaging');
  assert.equal(result.candidates.length, 2);
});

test('planStep requires rollout function', () => {
  const cfg = normalizeConfig({});
  assert.throws(
    () => planStep({ memory: {}, priors: [{ action: 'a', prior: 1 }] }, cfg, null),
    /rollout/,
  );
});

test('advance merges evidence and computes reward', () => {
  const cfg = normalizeConfig({ alpha: 1, beta: 1, gamma: 0.5 });
  const prev = { evidence: ['fever'], missing: ['ct', 'xray'], confidence: 0.2 };
  const { memory, reward } = advance(prev, {
    addEvidence: ['ct'],
    missing: ['xray'],
    confidence: 0.4,
    action: 'order-ct',
  }, cfg);
  assert.deepEqual(memory.evidence, ['fever', 'ct']);
  assert.deepEqual(memory.missing, ['xray']);
  assert.deepEqual(memory.trajectory, ['order-ct']);
  assert.ok(Math.abs(reward - 1.2) < 1e-9);
});

test('advance rejects invalid confidence', () => {
  const cfg = normalizeConfig({});
  assert.throws(() => advance({}, { confidence: 2 }, cfg), /confidence/);
});

test('advance trims trajectory to maxTrajectory', () => {
  const cfg = normalizeConfig({ maxTrajectory: 2 });
  const { memory } = advance({ trajectory: ['a', 'b'] }, { action: 'c' }, cfg);
  assert.deepEqual(memory.trajectory, ['b', 'c']);
});

test('shouldBacktrack reflects missing evidence', () => {
  assert.equal(shouldBacktrack({ missing: [] }), false);
  assert.equal(shouldBacktrack({ missing: ['ct'] }), true);
});

test('isTerminal matches terminal action list', () => {
  assert.equal(isTerminal('term', ['term']), true);
  assert.equal(isTerminal('other', ['term']), false);
  assert.equal(isTerminal('term', null), false);
});

test('summarize renders memory fields', () => {
  const text = summarize({ evidence: ['fever'], hypotheses: ['flu'], missing: [], confidence: 0.5 });
  assert.match(text, /evidence\(1\): fever/);
  assert.match(text, /confidence: 0\.500/);
});

test('renderWorkingMemory marks absent state and keeps snapshot format', () => {
  assert.match(renderWorkingMemory(null), /no working memory recorded yet/);
  const text = renderWorkingMemory({ evidence: ['fever', 'ct'], missing: [], confidence: 0.73, trajectory: ['order-ct'] });
  assert.ok(text.includes('clinicalagentsMcts working memory snapshot'));
  assert.ok(text.includes('evidence(2): fever, ct'));
  assert.ok(text.includes('missing(0): none'));
  assert.ok(text.includes('confidence: 0.730'));
  assert.ok(text.includes('trajectory(1): order-ct'));
});

test('createOrchestrator exposes deterministic service', () => {
  const svc = createOrchestrator({ topK: 1, rollouts: 1, discount: 1 });
  const result = svc.planStep(
    { memory: { missing: [] }, priors: [{ action: 'a', prior: 1 }] },
    () => [2],
  );
  assert.equal(result.action, 'a');
  assert.equal(result.q, 2);
  assert.equal(result.backtrack, false);
});

/**
 * 真实宿主自检：安装后的 Profile 已由宿主装配本插件，这里只读取已登记的服务与 prompt 上下文，
 * 不再调用 apply（重复 provide 会与宿主的同一服务冲突），也不使用 fake ctx。
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 需要真实宿主 ctx');
  assert.equal(typeof ctx.reflect?.get, 'function', '宿主必须提供 ctx.reflect.get 以读取已登记服务');

  const svc = ctx.reflect.get('clinicalagentsMctsOrchestrator');
  assert.ok(svc && typeof svc === 'object', '真实 Profile 必须已通过 ctx.provide 登记 clinicalagentsMctsOrchestrator');
  for (const method of ['createWorkingMemory', 'planStep', 'advance', 'computeReward', 'shouldBacktrack', 'isTerminal', 'summarize']) {
    assert.equal(typeof svc[method], 'function', `编排服务缺少 ${method}()`);
  }

  const cfg = svc.config;
  assert.ok(cfg && typeof cfg === 'object', '编排服务必须暴露实际生效配置');
  for (const key of ['topK', 'rollouts', 'maxSteps', 'lambda', 'alpha', 'beta', 'gamma', 'discount', 'maxTrajectory']) {
    assert.ok(Number.isFinite(cfg[key]), `config.${key} 必须是有限数值`);
  }
  assert.ok(cfg.topK >= 1 && cfg.rollouts >= 1 && cfg.maxSteps >= 1, 'topK/rollouts/maxSteps 必须为正');

  // 工作记忆：复制语义与输入边界。
  const sourceEvidence = ['fever'];
  const memory = svc.createWorkingMemory({ evidence: sourceEvidence, hypotheses: ['pneumonia'], missing: ['ct'], confidence: 0.2 });
  sourceEvidence.push('cough');
  assert.deepEqual(memory.evidence, ['fever'], '工作记忆必须复制调用方数组');
  assert.throws(() => svc.createWorkingMemory({ evidence: 'fever' }), /evidence/);
  assert.throws(() => svc.createWorkingMemory({ confidence: 1.5 }), /confidence/);

  // top-K 候选、每个候选 rollouts 次确定性模拟、Q 为折扣回报均值、按 Q + lambda*prior 选择。
  const priors = [
    { action: 'order-ct', prior: 0.7 },
    { action: 'treat', prior: 0.3 },
  ];
  let rolloutCalls = 0;
  const rollout = (action) => {
    rolloutCalls += 1;
    return action === 'order-ct' ? [0.8, 0.4] : [0, 0];
  };
  const step = svc.planStep({ memory, priors, stageMap: { ct: 'imaging' } }, rollout);
  assert.equal(step.action, 'order-ct', 'PUCT 变体必须选择 Q + lambda*prior 最高的动作');
  assert.equal(step.backtrack, true, '缺失证据必须触发回溯');
  assert.equal(step.backtrackStage, 'imaging', '缺失证据类型必须映射到回溯阶段');
  const expectedCandidates = Math.min(cfg.topK, priors.length);
  assert.equal(step.candidates.length, expectedCandidates, '候选数必须为 min(topK, 先验数)');
  assert.equal(rolloutCalls, expectedCandidates * cfg.rollouts, '每个候选必须执行 rollouts 次模拟');
  const expectedQ = 0.8 + cfg.discount * 0.4;
  assert.ok(Math.abs(step.q - expectedQ) < 1e-9, 'Q 必须是 N 次折扣回报的均值');
  assert.ok(Math.abs(step.score - (step.q + cfg.lambda * step.prior)) < 1e-9, '选择分数必须为 Q + lambda*prior');

  // 状态推进、奖励与终止判定。
  const advanced = svc.advance(memory, { addEvidence: ['ct', 'ct'], missing: [], confidence: 0.6, action: 'order-ct' });
  assert.deepEqual(advanced.memory.evidence, ['fever', 'ct'], '证据必须去重合并');
  assert.deepEqual(advanced.memory.missing, [], 'missing 必须被更新替换');
  assert.deepEqual(advanced.memory.trajectory, ['order-ct'], '动作必须追加到轨迹');
  assert.ok(Math.abs(advanced.reward - (cfg.alpha * 1 + cfg.beta * 0.4)) < 1e-9, '奖励必须符合论文公式');
  assert.equal(svc.shouldBacktrack(advanced.memory), false, '缺失证据清空后不再回溯');
  assert.equal(svc.isTerminal('order-ct', ['stop']), false);
  assert.equal(svc.isTerminal('stop', ['stop']), true);
  assert.throws(() => svc.planStep({ memory, priors: [] }, rollout), /priors/);
  assert.throws(() => svc.planStep({ memory, priors }, null), /rollout/);
  assert.throws(() => svc.advance(memory, { confidence: -1 }), /confidence/);

  // 状态通道：宿主 ctx 上的写入必须进入实际 prompt 上下文，且渲染格式可核对。
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', '宿主必须提供 systemPrompt.assemble');
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const rendered = contexts.find((entry) => entry && typeof entry.name === 'string' && /WorkingMemory$/.test(entry.name));
  assert.ok(rendered, '必须注册 WorkingMemory prompt 上下文');
  assert.equal(typeof rendered.text, 'string', 'prompt 上下文必须产出文本');
  ctx[`clinicalagentsMctsState`] = {
    evidence: ['fever', 'ct'],
    hypotheses: ['pneumonia'],
    missing: ['sputum'],
    confidence: 0.73,
    trajectory: ['order-ct'],
  };
  const assembledWithState = await ctx.systemPrompt.assemble({});
  const withState = (assembledWithState.contexts || []).find((entry) => entry && entry.name === rendered.name);
  assert.ok(withState && typeof withState.text === 'string', '写入状态后上下文必须可再次组装');
  for (const line of [
    'clinicalagentsMcts working memory snapshot',
    'evidence(2): fever, ct',
    'hypotheses(1): pneumonia',
    'missing(1): sputum',
    'confidence: 0.730',
    'trajectory(1): order-ct',
  ]) {
    assert.ok(withState.text.includes(line), `prompt 必须包含: ${line}`);
  }
  try { delete ctx['clinicalagentsMctsState']; } catch { /* 清理失败不改变自检结论 */ }
}