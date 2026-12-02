// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeTask,
  buildPathway,
  evaluateResult,
  nextPhase,
  registerTool,
  normalizeRules,
  renderState,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'stella-orchestration');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeTask rejects empty', () => {
  assert.throws(() => normalizeTask(''), TypeError);
  assert.throws(() => normalizeTask('   '), TypeError);
  assert.throws(() => normalizeTask(42), TypeError);
  assert.equal(normalizeTask('  do x  '), 'do x');
});

test('buildPathway indexes steps', () => {
  const p = buildPathway('task', ['a', 'b']);
  assert.equal(p.task, 'task');
  assert.equal(p.steps.length, 2);
  assert.equal(p.steps[1].index, 1);
  assert.equal(p.steps[0].status, 'pending');
  assert.throws(() => buildPathway('t', []), TypeError);
  assert.throws(() => buildPathway('t', ['ok', '']), TypeError);
});

test('evaluateResult passes when artifacts and steps satisfied', () => {
  const out = evaluateResult(
    { artifacts: { report: 'x' }, completedSteps: [0, 1] },
    { requiredArtifacts: ['report'], minSteps: 2 },
  );
  assert.equal(out.passed, true);
  assert.equal(out.gap, false);
  assert.equal(out.defects.length, 0);
});

test('evaluateResult flags missing artifact and short steps', () => {
  const out = evaluateResult(
    { artifacts: {}, completedSteps: [0] },
    { requiredArtifacts: ['report'], minSteps: 3 },
  );
  assert.equal(out.passed, false);
  const kinds = out.defects.map((d) => d.kind).sort();
  assert.deepEqual(kinds, ['insufficient-steps', 'missing-artifact']);
});

test('evaluateResult treats capabilityGap as not passed', () => {
  const out = evaluateResult(
    { artifacts: { report: 1 }, completedSteps: [0], capabilityGap: true },
    { requiredArtifacts: ['report'], minSteps: 1 },
  );
  assert.equal(out.passed, false);
  assert.equal(out.gap, true);
});

test('evaluateResult rejects non-object', () => {
  assert.throws(() => evaluateResult(null, {}), TypeError);
  assert.throws(() => evaluateResult('x', {}), TypeError);
});

test('nextPhase routes to done on pass', () => {
  const r = nextPhase({ rounds: 1 }, { passed: true, gap: false }, 3);
  assert.equal(r.phase, 'done');
  assert.equal(r.status, 'passed');
});

test('nextPhase routes to tool-creation on gap', () => {
  const r = nextPhase({ rounds: 0 }, { passed: false, gap: true }, 3);
  assert.equal(r.phase, 'tool-creation');
});

test('nextPhase routes to dev on plain defects', () => {
  const r = nextPhase({ rounds: 0 }, { passed: false, gap: false }, 3);
  assert.equal(r.phase, 'dev');
});

test('nextPhase exhausts budget', () => {
  const r = nextPhase({ rounds: 3 }, { passed: false, gap: false }, 3);
  assert.equal(r.phase, 'done');
  assert.equal(r.status, 'budget-exhausted');
});

test('nextPhase treats maxRounds as a hard cap even on a passing judgment', () => {
  const r = nextPhase({ rounds: 3 }, { passed: true, gap: false }, 3);
  assert.equal(r.phase, 'done');
  assert.equal(r.status, 'budget-exhausted');
  assert.equal(r.rounds, 3);
});

test('registerTool dedupes', () => {
  const a = registerTool([], 'screen');
  assert.equal(a.added, true);
  assert.deepEqual(a.tools, ['screen']);
  const b = registerTool(a.tools, 'screen');
  assert.equal(b.added, false);
  assert.deepEqual(b.tools, ['screen']);
  assert.throws(() => registerTool([], ''), TypeError);
});

test('normalizeRules keeps only well-formed policy values', () => {
  assert.deepEqual(normalizeRules(undefined), { minSteps: 1, requiredArtifacts: [] });
  assert.deepEqual(normalizeRules({ minSteps: 0 }), { minSteps: 1, requiredArtifacts: [] });
  assert.deepEqual(
    normalizeRules({ minSteps: 2, requiredArtifacts: ['report', ' report ', '', 7] }),
    { minSteps: 2, requiredArtifacts: ['report'] },
  );
});

test('renderState lists each active run once and is empty without active runs', () => {
  assert.equal(renderState([]), '');
  assert.equal(renderState([{ id: 'r1', status: 'passed', rounds: 2, phase: 'done', defects: [] }]), '');

  const text = renderState([
    { id: 'r1', status: 'running', rounds: 1, phase: 'dev', defects: [{ kind: 'reported', detail: 'fix it' }] },
    { id: 'r2', status: 'budget-exhausted', rounds: 3, phase: 'done', defects: [] },
  ]);
  assert.ok(text.startsWith('Active orchestration runs:'));
  assert.equal(text.split('r1').length - 1, 1);
  assert.ok(!text.includes('r2'));
  assert.ok(text.includes('round 1'));
  assert.ok(text.includes('fix it'));
});

test('orchestrator full loop: gap then pass', () => {
  const svc = apply({ provide() {}, systemPrompt: null }, { maxRounds: 3, rules: { requiredArtifacts: ['report'], minSteps: 1 } });
  const run = svc.start('find mechanism', ['analyze', 'predict']);
  assert.equal(run.status, 'running');
  assert.equal(run.phase, 'dev');

  const r1 = svc.submit(run.id, { artifacts: {}, completedSteps: [0], capabilityGap: true, requestedTool: 'virtual-screen' });
  assert.equal(r1.status, 'running');
  assert.equal(r1.phase, 'dev');
  assert.deepEqual(r1.toolsCreated, ['virtual-screen']);
  assert.equal(r1.rounds, 1);

  const r2 = svc.submit(run.id, { artifacts: { report: 'ok' }, completedSteps: [0, 1] });
  assert.equal(r2.status, 'passed');
  assert.equal(r2.phase, 'done');
  assert.equal(r2.rounds, 2);
  assert.throws(() => svc.submit(run.id, {}), /already finished/);
});

test('orchestrator exhausts budget', () => {
  const svc = apply({ provide() {}, systemPrompt: null }, { maxRounds: 2, rules: { requiredArtifacts: ['report'], minSteps: 1 } });
  const run = svc.start('t', ['s']);
  svc.submit(run.id, { artifacts: {}, completedSteps: [0] });
  const r = svc.submit(run.id, { artifacts: {}, completedSteps: [0] });
  assert.equal(r.status, 'budget-exhausted');
});

test('orchestrator distinguishes a budget stop from a pass even at the cap', () => {
  const svc = apply({ provide() {}, systemPrompt: null }, { maxRounds: 1, rules: { minSteps: 1 } });
  const run = svc.start('t', ['s']);
  const stopped = svc.submit(run.id, { artifacts: {}, completedSteps: [0] });
  assert.equal(stopped.status, 'budget-exhausted');
  assert.equal(stopped.termination, 'max-rounds');
  assert.equal(stopped.lastJudgment, 'passed');
  assert.deepEqual(stopped.defects, []);
  assert.equal(stopped.phase, 'done');
});

test('orchestrator treats a gap without a tool name as unrecoverable', () => {
  const svc = apply({ provide() {}, systemPrompt: null }, { maxRounds: 3, rules: { minSteps: 1 } });
  const run = svc.start('t', ['s']);
  const r = svc.submit(run.id, { artifacts: {}, completedSteps: [0], capabilityGap: true });
  assert.equal(r.status, 'failed');
  assert.equal(r.phase, 'done');
  assert.equal(r.termination, 'unrecoverable');
  assert.deepEqual(r.toolsCreated, []);
  assert.equal(svc.list().filter((item) => item.status === 'running').length, 0);
});

test('orchestrator rejects unknown run', () => {
  const svc = apply({ provide() {}, systemPrompt: null }, {});
  assert.throws(() => svc.submit('nope', {}), /unknown run/);
  assert.equal(svc.get('nope'), null);
});

test('orchestrator exposes the effective rules and round budget', () => {
  const svc = apply({ provide() {}, systemPrompt: null }, {});
  assert.equal(svc.maxRounds, 3);
  assert.deepEqual(svc.rules, { minSteps: 1, requiredArtifacts: [] });
});

/* ---------------- 真实 DSH Profile 运行时检查 ---------------- */

function countOccurrences(text, needle) {
  if (typeof text !== 'string' || typeof needle !== 'string' || needle === '') return 0;
  return text.split(needle).length - 1;
}

/** 读取真实注册的编排状态段：必须唯一、带前缀、动态文本。 */
async function readStateSection(ctx, assert) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const matches = sections.filter((section) => typeof section.name === 'string' && section.name.startsWith('stellaOrchestrator'));
  assert.equal(matches.length, 1, '真实提示中必须恰好有一个 stellaOrchestrator 前缀状态段');
  assert.equal(typeof matches[0].text, 'string', '状态段文本必须是字符串');
  return matches[0];
}

export async function runtimeCheck(ctx, assert, options = {}) {
  // 独立行为检查会显式传入 entryId / role；原生自检不会传，因此只在提供时校验，
  // 避免把独立检查专用参数变成插件自检的前置条件。
  const { entryId, role } = options ?? {};
  if (role !== undefined) {
    assert.equal(role, 'orchestration', '本 Entry 的 harness.role 必须是 orchestration');
  }
  if (entryId !== undefined) {
    assert.ok(typeof entryId === 'string' && entryId !== '', 'entryId 必须是非空字符串');
  }

  // 1. 通过真实 host 的服务表获取服务，不依赖间接属性或全局枚举。
  assert.equal(typeof ctx?.reflect?.get, 'function', 'runtimeCheck 需要真实 DSH ctx');
  const svc = ctx.reflect.get('stellaOrchestrator');
  assert.ok(svc, '插件必须注册 stellaOrchestrator 服务');
  for (const method of ['start', 'submit', 'get', 'list']) {
    assert.equal(typeof svc[method], 'function', `stellaOrchestrator.${method} 必须是函数`);
  }

  const rules = svc.rules && typeof svc.rules === 'object' ? svc.rules : {};
  const minSteps = Number.isInteger(rules.minSteps) && rules.minSteps > 0 ? rules.minSteps : 1;
  const requiredArtifacts = Array.isArray(rules.requiredArtifacts)
    ? rules.requiredArtifacts.filter((key) => typeof key === 'string' && key !== '')
    : [];
  const maxRounds = Number.isInteger(svc.maxRounds) ? svc.maxRounds : 3;
  assert.ok(maxRounds >= 3, '运行时检查需要至少 3 轮预算以同时观察中间通过、缺口重试与预算终止');

  const satisfying = () => ({
    artifacts: Object.fromEntries(requiredArtifacts.map((key) => [key, 'ok'])),
    completedSteps: Array.from({ length: minSteps }, (_, index) => index),
  });
  const failing = () => ({ artifacts: {}, completedSteps: [] });

  // 2. 没有活动 run 时状态段不注入任何内容。
  const emptySection = await readStateSection(ctx, assert);
  assert.equal(emptySection.text.trim(), '', '没有活动 run 时状态段必须为空');

  // 3. Manager 分解：路径逐步带下标且待办。
  const run = svc.start('runtime check: 识别耐药机制', ['差异表达分析', '识别 keystone 基因']);
  assert.equal(run.status, 'running');
  assert.equal(run.phase, 'dev');
  assert.equal(run.rounds, 0);
  assert.deepEqual(run.pathway.map((step) => step.index), [0, 1]);
  assert.ok(run.pathway.every((step) => step.status === 'pending'));
  assert.equal(run.trace.length, 1);

  // 4. Critic 拒绝空记录：返回可操作缺陷，仍停在 Dev 并更新轮次。
  const critic = svc.submit(run.id, { ...failing(), selfReportedDefects: ['缺少 keystone 基因预测步骤'] });
  assert.equal(critic.rounds, 1);
  assert.equal(critic.status, 'running');
  assert.equal(critic.phase, 'dev');
  assert.ok(critic.defects.length >= 2);
  assert.ok(critic.defects.every((defect) => defect.kind !== '' && defect.detail !== ''));
  assert.ok(critic.defects.some((defect) => defect.detail.includes('缺少 keystone 基因预测步骤')));

  // 5. 真实 prompt 组装：轮次与缺陷详情可见，且每个 run 只出现一次。
  const criticSection = await readStateSection(ctx, assert);
  assert.equal(countOccurrences(criticSection.text, run.id), 1, '活动 run 只应注入一次');
  assert.ok(criticSection.text.includes('round 1'), '状态段必须包含当前轮次');
  assert.equal(countOccurrences(criticSection.text, critic.defects[0].detail), 1, '缺陷详情只应注入一次');

  // 6. 缺口 → Tool Creation：登记工具后回到 Dev，重复缺口不重复登记。
  const gapRun = svc.start('runtime check: 能力缺口', ['设计虚拟筛选']);
  const gap1 = svc.submit(gapRun.id, { ...satisfying(), capabilityGap: true, requestedTool: 'runtime-screen' });
  assert.equal(gap1.status, 'running');
  assert.equal(gap1.phase, 'dev');
  assert.deepEqual(gap1.toolsCreated, ['runtime-screen']);
  assert.equal(gap1.rounds, 1);
  const gap2 = svc.submit(gapRun.id, { ...satisfying(), capabilityGap: true, requestedTool: 'runtime-screen' });
  assert.equal(gap2.rounds, 2);
  assert.deepEqual(gap2.toolsCreated, ['runtime-screen'], '同一工具不得重复登记');
  const gapSection = await readStateSection(ctx, assert);
  assert.equal(countOccurrences(gapSection.text, gapRun.id), 1);
  assert.equal(countOccurrences(gapSection.text, run.id), 1);

  // 7. 通过路径：满足规则后终止，状态为 passed 且缺陷清空。
  const passed = svc.submit(run.id, satisfying());
  assert.equal(passed.status, 'passed');
  assert.equal(passed.phase, 'done');
  assert.equal(passed.rounds, 2);
  assert.deepEqual(passed.defects, []);
  let finishedThrew = false;
  try {
    svc.submit(run.id, satisfying());
  } catch (error) {
    finishedThrew = true;
    assert.match(String(error.message), /already finished/);
  }
  assert.equal(finishedThrew, true, '已终止的 run 必须拒绝继续提交');
  const passedSection = await readStateSection(ctx, assert);
  assert.ok(!passedSection.text.includes(run.id), '已终止的 run 不得出现在活动状态中');

  // 8. 缺口 run 继续推进直到硬预算终止，且与通过终止可区分。
  const gapDone = gap2.status === 'running' ? svc.submit(gapRun.id, satisfying()) : gap2;
  assert.notEqual(gapDone.status, 'running', '缺口 run 在预算耗尽后必须终止');
  assert.notEqual(gapDone.status, passed.status, '通过终止与预算终止必须可区分');

  // 9. 预算路径：连续失败提交恰好 maxRounds 次后终止。
  const budgetRun = svc.start('runtime check: 预算', ['单步']);
  let budget = budgetRun;
  let submits = 0;
  while (budget.status === 'running' && submits <= maxRounds + 3) {
    budget = svc.submit(budgetRun.id, failing());
    submits += 1;
  }
  assert.equal(submits, maxRounds, '必须在 maxRounds 次判定后终止');
  assert.equal(budget.rounds, maxRounds);
  assert.notEqual(budget.status, 'running');
  assert.notEqual(budget.status, passed.status);

  // 10. 拒绝路径：未知 run 与非法输入必须抛错。
  let unknownThrew = false;
  try {
    svc.submit('does-not-exist', {});
  } catch (error) {
    unknownThrew = true;
    assert.match(String(error.message), /unknown run/);
  }
  assert.equal(unknownThrew, true, '未知 run 必须被拒绝');
  assert.equal(svc.get('does-not-exist'), null);
  for (const badStart of [[42, ['s']], ['', ['s']], ['t', []], ['t', ['']]]) {
    let threw = false;
    try {
      svc.start(...badStart);
    } catch {
      threw = true;
    }
    assert.equal(threw, true, `非法 start 输入必须被拒绝: ${JSON.stringify(badStart)}`);
  }
  const invalidRun = svc.start('runtime check: 非法输入', ['单步']);
  let badSubmitThrew = false;
  try {
    svc.submit(invalidRun.id, null);
  } catch {
    badSubmitThrew = true;
  }
  assert.equal(badSubmitThrew, true, '非法判定结果必须被拒绝');
  assert.equal(svc.get(invalidRun.id).rounds, 0, '非法判定不得推进轮次');
  assert.equal(svc.submit(invalidRun.id, satisfying()).status, 'passed');

  // 11. 全部终止后状态段恢复为空，且不残留活动 run。
  const finalSection = await readStateSection(ctx, assert);
  assert.equal(finalSection.text.trim(), '');
  assert.equal(svc.list().filter((item) => item.status === 'running').length, 0);

  return { runs: svc.list().length, maxRounds };
}