// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  SERVICE_KEY,
  PROMPT_SECTION,
  PHASES,
  ERROR_DIMENSIONS,
  DEFAULT_MAX_IE_ROUNDS,
  createRoundBudget,
  createBudgetPolicy,
  validatePlan,
  classifyError,
  groupErrorsByDimension,
  createResourcePool,
  canTransition,
  transition,
  createOrchestrator,
  apply,
} from './index.mjs';

const POLICY_MARKER = 'IE orchestration policy (biomedagent-ie-orchestrator)';

function sectionText(section) {
  if (!section) return '';
  if (typeof section.text === 'string') return section.text;
  if (typeof section.text === 'function') return String(section.text({}));
  return '';
}

test('exports metadata', () => {
  assert.equal(name, 'biomedagent-ie-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(SERVICE_KEY, 'biomedagent-ie-orchestrator');
  assert.equal(PROMPT_SECTION, 'biomedagent-ie-orchestrator-policy');
  assert.deepEqual([...PHASES], ['planning', 'coding', 'execution']);
  assert.deepEqual([...ERROR_DIMENSIONS], ['syntax', 'parameter', 'logic', 'format']);
  assert.equal(DEFAULT_MAX_IE_ROUNDS, 3);
});

test('round budget consumes and exhausts', () => {
  const b = createRoundBudget(2);
  assert.equal(b.remaining('planning'), 2);
  assert.deepEqual(b.consume('planning'), { ok: true, phase: 'planning', used: 1, maxRounds: 2 });
  assert.deepEqual(b.consume('planning'), { ok: true, phase: 'planning', used: 2, maxRounds: 2 });
  assert.deepEqual(b.consume('planning'), { ok: false, reason: 'exhausted', phase: 'planning', used: 2, maxRounds: 2 });
  assert.equal(b.remaining('coding'), 2);
  assert.throws(() => b.consume('execution'), RangeError);
  assert.throws(() => createRoundBudget(-1), RangeError);
  assert.throws(() => createRoundBudget(1.5), RangeError);
});

test('budget policy describes a per-run cap without holding usage', () => {
  const policy = createBudgetPolicy(2);
  assert.equal(policy.scope, 'run');
  assert.equal(policy.maxRounds, 2);
  assert.equal(policy.remaining('planning'), 2);
  assert.equal(policy.remaining('execution'), 0);
  assert.throws(() => policy.consume('execution'), RangeError);
  assert.throws(() => policy.consume('bogus'), Error);
  assert.throws(() => policy.consume('planning'), Error);
  assert.equal(policy.snapshot().used.planning, 0);
  // 每个任务拿到独立账目
  const a = policy.forRun();
  const b = policy.forRun();
  a.consume('planning');
  assert.equal(a.remaining('planning'), 1);
  assert.equal(b.remaining('planning'), 2);
});

test('validatePlan accepts valid and rejects invalid', () => {
  const good = { goal: 'g', steps: [{ id: 's1', goal: 'a' }, { id: 's2', goal: 'b', tool: 'BWA' }] };
  assert.deepEqual(validatePlan(good), { ok: true, errors: [] });
  assert.equal(validatePlan(null).ok, false);
  assert.equal(validatePlan({}).ok, false);
  assert.equal(validatePlan({ goal: 'g', steps: [] }).ok, false);
  const dup = { goal: 'g', steps: [{ id: 's1', goal: 'a' }, { id: 's1', goal: 'b' }] };
  const r = validatePlan(dup);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('duplicate')));
  const badTool = { goal: 'g', steps: [{ id: 's1', goal: 'a', tool: 42 }] };
  assert.equal(validatePlan(badTool).ok, false);
});

test('classifyError maps messages to dimensions', () => {
  assert.equal(classifyError('SyntaxError: Unexpected token').dimension, 'syntax');
  assert.equal(classifyError({ message: 'TypeError: missing required argument' }).dimension, 'parameter');
  assert.equal(classifyError('AssertionError: expected 3 got 4').dimension, 'logic');
  assert.equal(classifyError('CSV parse error: bad delimiter').dimension, 'format');
  assert.equal(classifyError('').dimension, 'logic');
  assert.equal(classifyError('').confidence, 'low');
});

test('groupErrorsByDimension buckets errors', () => {
  const groups = groupErrorsByDimension([
    'SyntaxError: bad',
    'TypeError: bad arg',
    'AssertionError: nope',
    'JSON schema mismatch',
  ]);
  assert.equal(groups.syntax.length, 1);
  assert.equal(groups.parameter.length, 1);
  assert.equal(groups.logic.length, 1);
  assert.equal(groups.format.length, 1);
  assert.throws(() => groupErrorsByDimension('nope'), TypeError);
});

test('resource pool basic ops', () => {
  const p = createResourcePool({ a: 1 });
  assert.equal(p.get('a'), 1);
  p.set('b', 2);
  assert.deepEqual(p.keys().sort(), ['a', 'b']);
  assert.equal(p.delete('a'), true);
  assert.equal(p.has('a'), false);
  assert.throws(() => p.set('', 1), TypeError);
});

test('state machine transitions', () => {
  assert.equal(canTransition('planning', 'coding'), true);
  assert.equal(canTransition('planning', 'execution'), false);
  assert.equal(canTransition('coding', 'execution'), true);
  assert.equal(canTransition('execution', 'coding'), true);
  assert.equal(canTransition('succeeded', 'failed'), false);
  assert.equal(transition('planning', 'coding'), 'coding');
  assert.throws(() => transition('planning', 'succeeded'), Error);
  assert.throws(() => canTransition('bogus', 'coding'), RangeError);
});

test('orchestrator happy path', () => {
  const o = createOrchestrator({ maxRounds: 3 });
  const { runId } = o.startRun({ task: 'align reads', tools: ['BWA'] });
  const plan = { goal: 'align', steps: [{ id: 's1', goal: 'align', tool: 'BWA' }] };
  assert.equal(o.submitPlan(runId, plan).ok, true);
  assert.equal(o.submitCode(runId, 's1', { code: 'x', tests: 'y' }).ok, true);
  assert.equal(o.beginExecution(runId).ok, true);
  assert.equal(o.recordTestResult(runId, 's1', { passed: true, output: 'bam' }).ok, true);
  assert.equal(o.resources.get('step:s1:output'), 'bam');
  assert.deepEqual(o.finish(runId), { ok: true, state: 'succeeded' });
});

test('orchestrator repair loop and exhaustion', () => {
  const o = createOrchestrator({ maxRounds: 2 });
  const { runId } = o.startRun({ task: 't' });
  o.submitPlan(runId, { goal: 'g', steps: [{ id: 's1', goal: 'a' }] });
  o.submitCode(runId, 's1', { code: 'c', tests: 't' });
  o.beginExecution(runId);
  const r1 = o.recordTestResult(runId, 's1', { passed: false, errors: ['SyntaxError: x'] });
  assert.equal(r1.reason, 'repair-required');
  assert.equal(r1.state, 'coding');
  assert.equal(r1.remaining, 1);
  o.submitCode(runId, 's1', { code: 'c2', tests: 't2' });
  o.beginExecution(runId);
  // 第 maxRounds 轮修复仍允许；第 maxRounds + 1 次失败才 exhausted。
  const r2 = o.recordTestResult(runId, 's1', { passed: false, errors: ['AssertionError: y'] });
  assert.equal(r2.reason, 'repair-required');
  assert.equal(r2.state, 'coding');
  assert.equal(r2.remaining, 0);
  o.submitCode(runId, 's1', { code: 'c3', tests: 't3' });
  o.beginExecution(runId);
  const r3 = o.recordTestResult(runId, 's1', { passed: false, errors: ['AssertionError: z'] });
  assert.equal(r3.reason, 'coding-ie-exhausted');
  assert.equal(r3.state, 'failed');
  const desc = o.describe(runId);
  assert.equal(desc.state, 'failed');
  assert.equal(desc.budget.used.coding, 2);
  assert.equal(desc.budget.used.planning, 0);
  assert.equal(desc.ieLog.length, 3);
});

test('orchestrator rejects invalid plan and exhausts planning', () => {
  const o = createOrchestrator({ maxRounds: 1 });
  const { runId } = o.startRun({ task: 't' });
  const r1 = o.submitPlan(runId, { goal: '', steps: [] });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'plan-invalid');
  const r2 = o.submitPlan(runId, { goal: '', steps: [] });
  assert.equal(r2.reason, 'planning-ie-exhausted');
  assert.equal(r2.state, 'failed');
  const desc = o.describe(runId);
  assert.equal(desc.budget.used.planning, 1);
  assert.equal(desc.budget.used.coding, 0);
});

test('IE budget is scoped per run, not per orchestrator', () => {
  const o = createOrchestrator({ maxRounds: 1 });
  const spent = o.startRun({ task: 'spend planning' });
  assert.equal(o.submitPlan(spent.runId, { goal: '', steps: [] }).reason, 'plan-invalid');
  assert.equal(o.submitPlan(spent.runId, { goal: '', steps: [] }).reason, 'planning-ie-exhausted');
  assert.equal(o.describe(spent.runId).state, 'failed');

  const fresh = o.startRun({ task: 'fresh run' });
  assert.deepEqual(o.describe(fresh.runId).budget.used, { planning: 0, coding: 0 });
  assert.equal(o.describe(fresh.runId).budget.maxRounds, 1);
  const rejected = o.submitPlan(fresh.runId, { goal: '', steps: [] });
  assert.equal(rejected.reason, 'plan-invalid', 'a new run must not inherit an exhausted budget');
  assert.equal(o.submitPlan(fresh.runId, { goal: 'g', steps: [{ id: 's1', goal: 'a' }] }).ok, true);
  o.submitCode(fresh.runId, 's1', { code: 'c', tests: 't' });
  assert.equal(o.beginExecution(fresh.runId).ok, true);
  assert.equal(
    o.recordTestResult(fresh.runId, 's1', { passed: false, errors: ['TypeError: bad arg'] }).reason,
    'repair-required',
  );
  assert.equal(o.describe(fresh.runId).budget.used.coding, 1);
  // 编排器级策略不累计任何任务用量
  assert.equal(o.budget.remaining('planning'), 1);
  assert.deepEqual(o.budget.snapshot().used, { planning: 0, coding: 0 });
});

test('orchestrator rejects missing code before execution', () => {
  const o = createOrchestrator();
  const { runId } = o.startRun({ task: 't' });
  o.submitPlan(runId, { goal: 'g', steps: [{ id: 's1', goal: 'a' }] });
  const r = o.beginExecution(runId);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ['s1']);
});

test('apply registers service and prompt section', () => {
  const provided = {};
  const sections = [];
  const ctx = {
    provide(k, v) { provided[k] = v; },
    systemPrompt: { section(s) { sections.push(s); } },
  };
  const svc = apply(ctx, { maxRounds: 2 });
  assert.equal(provided[SERVICE_KEY], svc);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, PROMPT_SECTION);
  const text = sectionText(sections[0]);
  assert.ok(!text.includes('maxRounds'));
  assert.ok(text.includes('capped at 2'));
  assert.throws(() => apply(null), TypeError);
  assert.throws(() => apply({}, 'x'), TypeError);
});

// ---------- 真实 DSH Profile 运行时检查 ----------

/**
 * 对宿主已安装的真实实例做行为断言：不再次 apply 插件，也不读取插件导出对象冒充注册。
 * role/entryId 是宿主元信息，宿主原生契约调用可能不传，因此只在提供时校验 role。
 */
export async function runtimeCheck(ctx, assert, options = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'real host ctx required');
  if (options && options.role !== undefined) {
    assert.equal(options.role, 'orchestration', 'entry role must stay orchestration');
  }
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must exist on the real host');

  // 1. 服务必须经真实注册存储可取
  const svc = ctx.reflect.get(SERVICE_KEY);
  assert.ok(svc && typeof svc === 'object', `service "${SERVICE_KEY}" must be registered by the loaded plugin`);
  for (const method of ['startRun', 'submitPlan', 'submitCode', 'beginExecution', 'recordTestResult', 'finish', 'describe']) {
    assert.equal(typeof svc[method], 'function', `orchestrator service must expose ${method}()`);
  }
  assert.equal(typeof svc.resources?.get, 'function', 'shared pool must be readable');
  assert.equal(typeof svc.resources?.set, 'function', 'shared pool must be writable');
  assert.equal(typeof svc.budget?.remaining, 'function', 'budget policy must expose remaining(phase)');
  assert.equal(typeof svc.budget?.consume, 'function', 'budget policy must expose consume(phase)');
  const maxRounds = svc.budget.maxRounds;
  assert.ok(Number.isInteger(maxRounds) && maxRounds >= 1, 'budget policy must expose an integer maxRounds');

  // 2. 完整 planning -> coding -> execution 主线
  const tools = ['BWA', 'GATK'];
  const started = svc.startRun({ task: 'runtime-check variants', tools });
  assert.ok(typeof started.runId === 'string' && started.runId.length > 0, 'startRun must return a runId');
  tools.push('MutatedAfterStart');
  assert.equal(svc.describe(started.runId).toolCount, 2, 'startRun must snapshot the tool list');

  const rejected = svc.submitPlan(started.runId, { goal: '', steps: [] });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'plan-invalid');
  assert.ok(rejected.errors.length >= 2, 'every plan violation must be reported');
  assert.equal(svc.describe(started.runId).state, 'planning');

  // 资源池按编排器共享且跨 run 保留，因此本检查使用每次调用唯一的 step id。
  const tag = started.runId.slice(0, 8);
  const s1 = `align-${tag}`;
  const s2 = `call-${tag}`;
  const plan = {
    goal: 'call somatic variants',
    steps: [
      { id: s1, goal: 'align reads with BWA', tool: 'BWA' },
      { id: s2, goal: 'call variants with GATK', tool: 'GATK' },
    ],
  };
  const accepted = svc.submitPlan(started.runId, plan);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.stepCount, 2);
  assert.equal(svc.describe(started.runId).state, 'coding');

  svc.submitCode(started.runId, s1, { code: 'bwa mem ...', tests: 'test_align' });
  const blocked = svc.beginExecution(started.runId);
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.missing, [s2]);
  assert.throws(() => svc.finish(started.runId), Error, 'finish outside execution must be refused');

  svc.submitCode(started.runId, s2, { code: 'gatk Mutect2 ...', tests: 'test_call' });
  assert.equal(svc.beginExecution(started.runId).ok, true);

  assert.equal(svc.recordTestResult(started.runId, s1, { passed: true, output: 'align.bam' }).ok, true);
  assert.equal(svc.resources.get(`step:${s1}:output`), 'align.bam');
  assert.equal(svc.resources.has(`step:${s2}:output`), false);

  const failed = svc.recordTestResult(started.runId, s2, {
    passed: false,
    errors: [
      'SyntaxError: Unexpected token <',
      'TypeError: missing required argument bam',
      'AssertionError: expected 12 variants got 9',
      'JSON schema mismatch: column sample_id missing',
    ],
  });
  assert.equal(failed.reason, 'repair-required');
  assert.equal(svc.describe(started.runId).state, 'coding');
  for (const dimension of ERROR_DIMENSIONS) {
    assert.equal(failed.groups[dimension].length, 1, `each error must land in one ${dimension} bucket`);
  }
  assert.equal(failed.groups.syntax[0].index, 0);
  assert.equal(failed.groups.format[0].index, 3);

  const mixed = svc.describe(started.runId);
  assert.equal(mixed.budget.used.planning, 1);
  assert.equal(mixed.budget.used.coding, 1);
  assert.equal(mixed.budget.maxRounds, maxRounds);

  svc.submitCode(started.runId, s2, { code: 'gatk Mutect2 ... (fixed)', tests: 'test_call_v2' });
  assert.equal(svc.beginExecution(started.runId).ok, true);
  assert.equal(svc.recordTestResult(started.runId, s2, { passed: true, output: 'variants.vcf' }).ok, true);
  assert.equal(svc.resources.get(`step:${s2}:output`), 'variants.vcf');
  assert.equal(svc.finish(started.runId).ok, true);

  const done = svc.describe(started.runId);
  assert.equal(done.state, 'succeeded');
  assert.equal(done.stepCount, 2);
  assert.equal(done.codedSteps, 2);
  assert.equal(done.testedSteps, 2);
  assert.deepEqual(done.ieLog.map((e) => e.kind), ['plan-rejected', 'test-failed']);
  assert.equal(done.budget.used.coding, 1, 'a passing rerun must not add coding rounds');
  assert.throws(() => svc.submitPlan(started.runId, plan), Error, 'a terminal run must refuse planning');

  // 3. 轮次上限属于每个任务：一个任务耗尽后新任务仍有完整账目
  const spent = svc.startRun({ task: 'runtime-check exhausted planning' });
  for (let i = 0; i < maxRounds; i += 1) {
    assert.equal(svc.submitPlan(spent.runId, { goal: '', steps: [] }).reason, 'plan-invalid');
  }
  assert.equal(svc.submitPlan(spent.runId, { goal: '', steps: [] }).reason, 'planning-ie-exhausted');
  const spentDesc = svc.describe(spent.runId);
  assert.equal(spentDesc.state, 'failed');
  assert.equal(spentDesc.budget.used.planning, maxRounds);
  assert.equal(spentDesc.budget.used.coding, 0);

  const fresh = svc.startRun({ task: 'runtime-check fresh task' });
  assert.deepEqual(svc.describe(fresh.runId).budget.used, { planning: 0, coding: 0 });
  assert.equal(svc.submitPlan(fresh.runId, { goal: '', steps: [] }).reason, 'plan-invalid');
  assert.equal(svc.budget.remaining('execution'), 0, 'execution must have no IE budget');
  assert.throws(() => svc.budget.consume('execution'), RangeError);
  assert.throws(() => svc.budget.consume('bogus'), Error);

  // 4. 真实系统提示装配：策略段落恰好一份，且上界与真实配置一致
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real host must expose systemPrompt.assemble');
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const mine = sections.filter((s) => s && s.name === PROMPT_SECTION);
  assert.equal(mine.length, 1, `assembled prompt must contain exactly one "${PROMPT_SECTION}" section`);
  const text = sectionText(mine[0]);
  assert.ok(text.includes(POLICY_MARKER));
  for (const phase of PHASES) assert.ok(text.includes(phase), `policy text must name phase ${phase}`);
  for (const dimension of ERROR_DIMENSIONS) assert.ok(text.includes(dimension), `policy text must name ${dimension}`);
  assert.ok(text.includes(`capped at ${maxRounds}`), 'policy text must state the live cap');
  return svc;
}