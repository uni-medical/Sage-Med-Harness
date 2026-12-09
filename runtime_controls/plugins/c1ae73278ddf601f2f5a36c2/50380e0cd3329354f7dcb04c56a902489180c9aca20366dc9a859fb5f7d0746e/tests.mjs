// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  computeStepReward,
  discountedReturn,
  averageRolloutReturn,
  canonicalize,
  validateSnapshot,
  scoreDiagnosis,
  cohenKappa,
  toleranceAccuracy,
  backtrackingStats,
} from './index.mjs';

const STEP_TOOL = 'clinicalagents_eval_step';
const SERVICE = 'clinicalagentsEvalFeedbackService';

test('name and inject are declared', () => {
  assert.equal(name, 'clinicalagents-eval-feedback');
  assert.deepEqual(inject, ['tools']);
});

test('computeStepReward: evidence reduction gives positive reward', () => {
  const r = computeStepReward({ missingEvidenceCount: 3, topConfidence: 0.4 }, { missingEvidenceCount: 1, topConfidence: 0.4 }, { alpha: 1, beta: 1, gamma: 1 });
  assert.equal(r.deltaE, 2);
  assert.equal(r.deltaC, 0);
  assert.equal(r.reward, 2);
});

test('computeStepReward: confidence gain gives positive reward', () => {
  const r = computeStepReward({ missingEvidenceCount: 2, topConfidence: 0.3 }, { missingEvidenceCount: 2, topConfidence: 0.8 }, { alpha: 1, beta: 2, gamma: 1 });
  assert.equal(r.deltaC, 0.5);
  assert.equal(r.reward, 1);
});

test('computeStepReward: uninformative action is penalized', () => {
  const r = computeStepReward({ missingEvidenceCount: 2, topConfidence: 0.5 }, { missingEvidenceCount: 3, topConfidence: 0.4 }, { alpha: 1, beta: 1, gamma: 3 });
  assert.equal(r.uninformative, 1);
  assert.equal(r.reward, -3);
});

test('computeStepReward: rejects invalid confidence', () => {
  assert.throws(() => computeStepReward({ missingEvidenceCount: 1, topConfidence: 1.5 }, { missingEvidenceCount: 1, topConfidence: 0.5 }));
  assert.throws(() => computeStepReward({ missingEvidenceCount: -1, topConfidence: 0.5 }, { missingEvidenceCount: 1, topConfidence: 0.5 }));
  assert.throws(() => computeStepReward(null, { missingEvidenceCount: 1, topConfidence: 0.5 }));
  assert.throws(() => computeStepReward({ missingEvidenceCount: 1, topConfidence: 0.5 }, { missingEvidenceCount: 1, topConfidence: 0.5 }, { alpha: 0 }));
});

test('validateSnapshot: rejects non-objects and out-of-range signals', () => {
  assert.deepEqual(validateSnapshot({ missingEvidenceCount: 2, topConfidence: 0.5 }), { missingEvidenceCount: 2, topConfidence: 0.5 });
  assert.throws(() => validateSnapshot(null));
  assert.throws(() => validateSnapshot({ missingEvidenceCount: -1, topConfidence: 0.5 }));
  assert.throws(() => validateSnapshot({ missingEvidenceCount: 1, topConfidence: 1.5 }));
});

test('discountedReturn: geometric discount', () => {
  assert.equal(discountedReturn([1, 1, 1], 0.5), 1.75);
  assert.throws(() => discountedReturn([1], 0));
  assert.throws(() => discountedReturn('x'));
});

test('averageRolloutReturn: mean of rollouts', () => {
  assert.equal(averageRolloutReturn([[1, 0], [0, 1]], 1), 1);
  assert.throws(() => averageRolloutReturn([]));
});

test('canonicalize: synonym normalization', () => {
  assert.equal(canonicalize('URI'), 'upper respiratory infection');
  assert.equal(canonicalize('Heart Attack'), 'myocardial infarction');
  assert.equal(canonicalize('  Acute   Appendicitis '), 'acute appendicitis');
});

test('scoreDiagnosis: exact match scores 5', () => {
  assert.equal(scoreDiagnosis(['Appendicitis'], ['Acute Appendicitis']), 5);
  assert.equal(scoreDiagnosis(['myocardial infarction'], ['heart attack']), 5);
});

test('scoreDiagnosis: mismatch scores 1', () => {
  assert.equal(scoreDiagnosis(['Acute Appendicitis'], ['Gastritis']), 1);
});

test('scoreDiagnosis: granularity penalty', () => {
  assert.equal(scoreDiagnosis(['Type 2 Diabetes'], ['Diabetes']), 4);
  assert.equal(scoreDiagnosis(['Fracture'], ['Tibial Fracture']), 5);
});

test('scoreDiagnosis: rejects empty input', () => {
  assert.throws(() => scoreDiagnosis([], ['x']));
  assert.throws(() => scoreDiagnosis(['x'], []));
});

test('cohenKappa: perfect agreement', () => {
  assert.equal(cohenKappa([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]), 1);
});

test('cohenKappa: known value', () => {
  // 2x2 表：a=[1,1,2,2], b=[1,2,1,2] -> po=0.5, pe=0.5 -> kappa=0
  assert.equal(cohenKappa([1, 1, 2, 2], [1, 2, 1, 2]), 0);
  // 多类别：po=4/5=0.8，pe=2/5*1/5+2/5*3/5+1/5*1/5=0.36 -> kappa=0.6875
  assert.ok(Math.abs(cohenKappa([1, 1, 2, 2, 3], [1, 2, 2, 2, 3]) - 0.6875) < 1e-9);
  assert.throws(() => cohenKappa([1], [1, 2]));
});

test('toleranceAccuracy: within one point', () => {
  assert.equal(toleranceAccuracy([1, 2, 3], [2, 2, 5], 1), 2 / 3);
  assert.equal(toleranceAccuracy([1, 2, 3, 5], [2, 2, 1, 5], 1), 0.75);
  assert.throws(() => toleranceAccuracy([1], [1], -1));
});

test('backtrackingStats: rates', () => {
  const s = backtrackingStats([
    { initiallyCorrect: false, backtrackTriggered: true, recovered: true, excludedHypothesis: true },
    { initiallyCorrect: false, backtrackTriggered: true, recovered: false, excludedHypothesis: false },
    { initiallyCorrect: true, backtrackTriggered: false, recovered: false, excludedHypothesis: true },
  ]);
  assert.equal(s.triggerRate, 1);
  assert.equal(s.recoveryRate, 0.5);
  assert.equal(s.exclusionRate, 2 / 3);
  assert.equal(backtrackingStats([]).triggerRate, null);
  assert.equal(backtrackingStats([]).recoveryRate, null);
  assert.equal(backtrackingStats([]).exclusionRate, null);
  assert.throws(() => backtrackingStats([{ initiallyCorrect: 'no' }]));
});

test('apply: provides service and records snapshots', () => {
  const provided = {};
  const handlers = [];
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    on: (evt, fn) => { handlers.push({ evt, fn }); },
  };
  const svc = apply(ctx, { alpha: 1, beta: 1, gamma: 1, gammaD: 0.5 });
  assert.ok(provided[SERVICE]);
  assert.equal(handlers.length, 1);
  assert.equal(svc.summary().meanScore, null);
  svc.recordSnapshot({ missingEvidenceCount: 3, topConfidence: 0.2 });
  svc.recordSnapshot({ missingEvidenceCount: 1, topConfidence: 0.6 });
  const s = svc.summary();
  assert.equal(s.steps, 1);
  assert.equal(s.totalReward, 2.4);
  assert.equal(s.discountedReturn, 2.4);
});

test('apply: session/event handler counts events and ingests explicit step signals', () => {
  const handlers = [];
  const ctx = { provide: () => {}, on: (evt, fn) => handlers.push(fn) };
  const svc = apply(ctx, {});
  const fakeSession = { id: 's1' };
  handlers[0](fakeSession, { type: 'step/end', data: { missingEvidenceCount: 2, topConfidence: 0.5 } });
  handlers[0](fakeSession, { type: 'step/end', data: { missingEvidenceCount: 0, topConfidence: 0.9 } });
  handlers[0](fakeSession, { type: 'turn/end', data: {} });
  const s = svc.summary();
  assert.equal(s.steps, 1);
  assert.equal(s.events, 3);
  assert.equal(s.eventTypes['step/end'], 2);
});

test('apply: registers the prefixed evaluation tool on the real tools service', async () => {
  const provided = {};
  let definition;
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    on: () => {},
    tools: {
      register: (value) => {
        definition = value;
        return () => { definition = undefined; };
      },
    },
  };
  const svc = apply(ctx, {});
  assert.equal(provided[SERVICE], svc);
  assert.equal(definition.name, STEP_TOOL);
  assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['missingEvidenceCount', 'topConfidence']);
  assert.deepEqual(definition.parameters.required, ['missingEvidenceCount', 'topConfidence']);

  const exec = { agent: { id: 'unit-agent' } };
  const first = await definition.execute({ missingEvidenceCount: 3, topConfidence: 0.2 }, exec);
  assert.equal(first.baseline, true);
  assert.equal(first.reward, 0);
  assert.equal(first.steps, 0);

  const second = await definition.execute({ missingEvidenceCount: 1, topConfidence: 0.7 }, exec);
  assert.equal(second.baseline, false);
  assert.equal(second.reward, svc.computeStepReward({ missingEvidenceCount: 3, topConfidence: 0.2 }, { missingEvidenceCount: 1, topConfidence: 0.7 }).reward);
  assert.equal(second.steps, 1);
  assert.equal(svc.summary().totalReward, second.reward);

  const rendered = definition.output.render({}, second);
  assert.ok(Array.isArray(rendered) && rendered.length >= 1);
  assert.ok(rendered[0].text.includes(STEP_TOOL));
  assert.match(rendered[0].text, /reward/i);
  assert.ok(rendered[0].text.includes(JSON.stringify(second)));

  // 一个 Agent 的链与全局服务链相互独立
  svc.recordSnapshot({ missingEvidenceCount: 5, topConfidence: 0.1 });
  assert.equal(svc.summary().steps, 1);
});

test('apply: rejects invalid tool arguments without mutating state', async () => {
  let definition;
  const ctx = { provide: () => {}, on: () => {}, tools: { register: (value) => { definition = value; return () => {}; } } };
  const svc = apply(ctx, {});
  const exec = { agent: { id: 'unit-agent-invalid' } };
  await definition.execute({ missingEvidenceCount: 2, topConfidence: 0.4 }, exec);
  const before = svc.summary();
  await assert.rejects(() => definition.execute({ missingEvidenceCount: -1, topConfidence: 0.4 }, exec));
  await assert.rejects(() => definition.execute({ missingEvidenceCount: 2, topConfidence: 1.5 }, exec));
  const after = svc.summary();
  assert.equal(after.steps, before.steps);
  assert.equal(after.totalReward, before.totalReward);
});

test('apply: recordScore and recordBacktrack feed the summary', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const svc = apply(ctx, {});
  assert.equal(svc.recordScore(['Appendicitis'], ['Acute Appendicitis']), 5);
  assert.equal(svc.recordScore(['Type 2 Diabetes'], ['Diabetes']), 4);
  assert.equal(svc.summary().meanScore, 4.5);
  svc.recordBacktrack({ initiallyCorrect: false, backtrackTriggered: true, recovered: true, excludedHypothesis: true });
  assert.equal(svc.summary().backtracking.triggerRate, 1);
  assert.equal(svc.summary().backtracking.recoveryRate, 1);
  assert.equal(svc.summary().backtracking.exclusionRate, 1);
});

// ---------- 真实 DSH Profile 运行时检查 ----------
// 宿主原生契约探测调用本函数时不传 Entry 元数据；独立验收会传 {entryId, role}。
// 因此元数据只做可选校验，绝不允许缺失元数据导致真实运行时检查失败。
export async function runtimeCheck(ctx, assert, metadata = {}) {
  if (metadata && metadata.role !== undefined) assert.equal(metadata.role, 'evaluationFeedback');
  if (metadata && metadata.entryId !== undefined) assert.ok(metadata.entryId, 'entryId must not be empty');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', '真实 Profile 必须注册评价服务 ' + SERVICE);
  for (const method of ['summary', 'recordSnapshot', 'recordScore', 'recordBacktrack', 'computeStepReward', 'scoreDiagnosis', 'cohenKappa', 'toleranceAccuracy', 'backtrackingStats']) {
    assert.equal(typeof service[method], 'function', SERVICE + '.' + method + ' 必须是真实可调用方法');
  }

  // 权重由服务自证，再独立验算论文 Eq.(4)
  const alpha = service.computeStepReward({ missingEvidenceCount: 1, topConfidence: 0.5 }, { missingEvidenceCount: 0, topConfidence: 0.5 }).reward;
  const beta = 2 * service.computeStepReward({ missingEvidenceCount: 2, topConfidence: 0.2 }, { missingEvidenceCount: 2, topConfidence: 0.7 }).reward;
  const gamma = -service.computeStepReward({ missingEvidenceCount: 2, topConfidence: 0.8 }, { missingEvidenceCount: 3, topConfidence: 0.7 }).reward;
  assert.ok(alpha > 0 && beta > 0 && gamma >= 0, '论文权重必须为 α>0、β>0、γ≥0');
  const positive = service.computeStepReward({ missingEvidenceCount: 5, topConfidence: 0.3 }, { missingEvidenceCount: 2, topConfidence: 0.8 }).reward;
  assert.ok(Math.abs(positive - (3 * alpha + 0.5 * beta)) < 1e-9, 'ΔE=3、Δc=0.5 的奖励必须等于 3α+0.5β');
  const penalized = service.computeStepReward({ missingEvidenceCount: 2, topConfidence: 0.8 }, { missingEvidenceCount: 3, topConfidence: 0.7 }).reward;
  assert.ok(Math.abs(penalized + gamma) < 1e-9, '无信息动作必须扣 γ');

  // 服务链：首帧只建立基线，第二帧产生一步奖励
  const before = service.summary();
  service.recordSnapshot({ missingEvidenceCount: 4, topConfidence: 0.2 });
  service.recordSnapshot({ missingEvidenceCount: 1, topConfidence: 0.9 });
  const after = service.summary();
  assert.equal(after.steps, before.steps + 1, '两次快照必须恰好产生一步奖励');
  assert.ok(Math.abs(after.totalReward - before.totalReward - (3 * alpha + 0.7 * beta)) < 1e-9, '累计奖励必须符合论文公式');
  assert.ok(after.discountedReturn >= after.totalReward - 1e-9 || after.steps > 1, '折扣回报必须与累计奖励一致');

  // 1–5 分评分与可靠性统计
  assert.equal(service.scoreDiagnosis(['Appendicitis'], ['Acute Appendicitis']), 5);
  assert.equal(service.scoreDiagnosis(['Type 2 Diabetes'], ['Diabetes']), 4);
  assert.equal(service.scoreDiagnosis(['myocardial infarction'], ['heart attack']), 5);
  assert.equal(service.scoreDiagnosis(['Acute Appendicitis'], ['Gastritis']), 1);
  const scoreBefore = service.summary().meanScore;
  assert.equal(service.recordScore(['Appendicitis'], ['Acute Appendicitis']), 5);
  assert.equal(service.recordScore(['Type 2 Diabetes'], ['Diabetes']), 4);
  assert.equal(service.summary().meanScore, scoreBefore === null ? 4.5 : (scoreBefore + 4.5) / 2);
  assert.ok(Math.abs(service.cohenKappa([1, 1, 2, 2, 3], [1, 2, 2, 2, 3]) - 0.6875) < 1e-9, 'Cohen κ 必须按 po/pe 计算');
  assert.equal(service.toleranceAccuracy([1, 2, 3, 5], [2, 2, 1, 5], 1), 0.75);

  const stats = service.backtrackingStats([
    { initiallyCorrect: false, backtrackTriggered: true, recovered: false, excludedHypothesis: true },
    { initiallyCorrect: true, backtrackTriggered: false, recovered: false, excludedHypothesis: false },
    { initiallyCorrect: false, backtrackTriggered: true, recovered: true, excludedHypothesis: true },
  ]);
  assert.equal(stats.triggerRate, 1);
  assert.equal(stats.recoveryRate, 0.5);
  assert.ok(Math.abs(stats.exclusionRate - 2 / 3) < 1e-9);
  const emptyStats = service.backtrackingStats([]);
  assert.equal(emptyStats.triggerRate, null);
  assert.equal(emptyStats.recoveryRate, null);
  assert.equal(emptyStats.exclusionRate, null);
  assert.equal(service.recordBacktrack({ initiallyCorrect: false, backtrackTriggered: true, recovered: false, excludedHypothesis: false }).triggerRate, 1);

  // 真实会话事件观察
  const eventsBefore = service.summary().events;
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '真实会话必须可追加事件');
  session.append('turn/start', { turn: 1 });
  session.append(
    'user/message',
    { id: globalThis.crypto.randomUUID(), role: 'user', content: [{ type: 'text', text: 'runtime check' }], source: { kind: 'user' } },
    { surfaceOp: 'append' },
  );
  session.append('step/start', { turn: 1, step: 1 });
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.ok(service.summary().events >= eventsBefore + 5, '真实会话事件必须被观察器计数');

  // 真实工具：注册在原生 tools 服务上，参数契约正确，调用产生论文奖励并回流文本
  const definitions = ctx.tools.definitions();
  const definition = definitions.find((item) => item.name === STEP_TOOL);
  assert.ok(definition, '真实 Profile 必须注册工具 ' + STEP_TOOL);
  assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['missingEvidenceCount', 'topConfidence']);
  const exec = { agent: { id: 'runtime-probe-' + globalThis.crypto.randomUUID() } };
  const first = await definition.execute({ missingEvidenceCount: 3, topConfidence: 0.2 }, exec);
  assert.equal(first.baseline, true);
  assert.equal(first.reward, 0);
  const second = await definition.execute({ missingEvidenceCount: 1, topConfidence: 0.7 }, exec);
  assert.equal(second.baseline, false);
  const expected = service.computeStepReward({ missingEvidenceCount: 3, topConfidence: 0.2 }, { missingEvidenceCount: 1, topConfidence: 0.7 }).reward;
  assert.ok(Math.abs(second.reward - expected) < 1e-9, '工具单步奖励必须等于论文公式值');
  assert.ok(second.reward > 0, '缺失证据减少 + 置信度上升必须产生正奖励');
  const rendered = definition.output.render({}, second);
  assert.ok(Array.isArray(rendered) && rendered.length >= 1 && typeof rendered[0].text === 'string');
  assert.ok(rendered[0].text.includes(STEP_TOOL) && /reward/i.test(rendered[0].text));

  // 反例：必须抛错且不污染状态
  const stable = service.summary();
  assert.throws(() => service.recordSnapshot({ missingEvidenceCount: -1, topConfidence: 0.5 }));
  assert.throws(() => service.recordSnapshot({ missingEvidenceCount: 1, topConfidence: 1.5 }));
  assert.throws(() => service.recordSnapshot(null));
  assert.throws(() => service.scoreDiagnosis([], ['x']));
  assert.throws(() => service.cohenKappa([1], [1, 2]));
  await assert.rejects(() => definition.execute({ missingEvidenceCount: -2, topConfidence: 0.5 }, exec));
  const settled = service.summary();
  assert.equal(settled.steps, stable.steps, '非法输入不得产生新步骤');
  assert.equal(settled.totalReward, stable.totalReward, '非法输入不得改变累计奖励');
}