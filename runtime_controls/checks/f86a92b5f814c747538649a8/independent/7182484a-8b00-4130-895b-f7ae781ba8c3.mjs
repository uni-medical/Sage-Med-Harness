// LOCKED: false
/**
 * 独立验收：BioMedAgent IE 编排扩展服务（编排扩展服务，非 AgentFactory 替换）。
 *
 * 只经由真实宿主动作：
 *  - runtimeCheck: ctx.reflect.get('biomedagent-ie-orchestrator') 取真实注册服务，
 *    驱动 planning→coding→execution、四维错误分类、每任务轮次预算、共享资源池、状态机，
 *    并用真实 systemPrompt.assemble({}) 校验策略段落与真实配置上界一致。
 *  - integrationCheck: 全新真实 DSH Profile 内用 runTask 跑真实 Agent 回合，
 *    验证策略段落真实进入模型正文（单请求内计数）、原生 agent-loop 未被替换，
 *    并在 before/after 阶段用真实服务改变/核对编排状态。
 *
 * 不导入插件源码或自测，不构造假 ctx，不请求外部模型。
 * 不依赖 entryId/role 元信息（宿主原生自检调用可能不传），只断言机制行为。
 */

export const SERVICE_NAME = 'biomedagent-ie-orchestrator';
export const PROMPT_SECTION = 'biomedagent-ie-orchestrator-policy';
const POLICY_MARKER = 'IE orchestration policy (biomedagent-ie-orchestrator)';
const DIMENSIONS = ['syntax', 'parameter', 'logic', 'format'];

function errorOf(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function resolveService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'real host ctx required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must exist on the real host');
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && typeof svc === 'object', `service "${SERVICE_NAME}" must be registered by the loaded plugin`);
  return svc;
}

function budgetLimit(svc, assert) {
  const direct = svc.budget && svc.budget.maxRounds;
  const snap = svc.budget && typeof svc.budget.snapshot === 'function' ? svc.budget.snapshot() : undefined;
  const max = Number.isInteger(direct) ? direct : snap && snap.maxRounds;
  assert.ok(Number.isInteger(max) && max >= 1, `orchestrator budget must expose an integer maxRounds, got ${String(max)}`);
  return max;
}

// 一次任务（run）自身的轮次账目；论文的 IE 上限是“每个任务、每个阶段”。
function runUsed(svc, runId) {
  const desc = svc.describe(runId);
  assert.ok(desc && desc.budget && desc.budget.used, 'describe() must report the run budget usage');
  return { used: desc.budget.used, maxRounds: desc.budget.maxRounds, desc };
}

function sectionText(entry) {
  if (!entry) return '';
  if (typeof entry.text === 'string') return entry.text;
  if (typeof entry.text === 'function') {
    try {
      return String(entry.text({}));
    } catch {
      return '';
    }
  }
  return '';
}

// 只读取所选请求 messages[].content 中的文本块。
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    if (!message) continue;
    const content = message.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert) {
  const svc = resolveService(ctx, assert);
  for (const method of ['startRun', 'submitPlan', 'submitCode', 'beginExecution', 'recordTestResult', 'finish', 'describe']) {
    assert.equal(typeof svc[method], 'function', `orchestrator service must expose ${method}()`);
  }
  assert.equal(typeof svc.resources?.get, 'function', 'shared resource pool must be readable');
  assert.equal(typeof svc.resources?.set, 'function', 'shared resource pool must be writable');
  assert.equal(typeof svc.budget?.remaining, 'function', 'round budget must expose remaining(phase)');
  assert.equal(typeof svc.budget?.consume, 'function', 'round budget must expose consume(phase)');

  const maxRounds = budgetLimit(svc, assert);

  // ---- 1. 完整主线 + 输入不变式 ----
  const toolList = ['BWA', 'GATK'];
  const started = svc.startRun({ task: 'call somatic variants', tools: toolList });
  assert.ok(typeof started.runId === 'string' && started.runId.length > 0, 'startRun must return a runId');
  assert.ok(started.state === undefined || started.state === 'planning', 'a new run must start in planning');
  toolList.push('MutatedAfterStart');
  const fresh = svc.describe(started.runId);
  assert.equal(fresh.toolCount, 2, 'startRun must snapshot the tool list instead of aliasing caller state');
  const freshBudget = runUsed(svc, started.runId);
  assert.equal(freshBudget.used.planning, 0, 'a new run must start with an untouched planning budget');
  assert.equal(freshBudget.used.coding, 0, 'a new run must start with an untouched coding budget');

  // 计划阶段：非法计划被拒绝并消耗 planning 轮次（不进入 coding）
  const rejected = svc.submitPlan(started.runId, { goal: '', steps: [] });
  assert.equal(rejected.ok, false, 'an empty-goal/empty-step plan must be rejected');
  assert.equal(rejected.reason, 'plan-invalid', 'a rejected plan must report plan-invalid');
  assert.ok(Array.isArray(rejected.errors) && rejected.errors.length >= 2, 'rejection must enumerate every violation (goal + steps)');
  assert.equal(svc.describe(started.runId).state, 'planning', 'a rejected plan must keep the run in planning');

  // 合法计划进入 coding
  const plan = {
    goal: 'call somatic variants',
    steps: [
      { id: 's1', goal: 'align reads with BWA', tool: 'BWA' },
      { id: 's2', goal: 'call variants with GATK', tool: 'GATK' },
    ],
  };
  const accepted = svc.submitPlan(started.runId, plan);
  assert.equal(accepted.ok, true, 'a well-formed plan must be accepted');
  assert.equal(svc.describe(started.runId).state, 'coding', 'an accepted plan must move the run to coding');
  assert.equal(accepted.stepCount, 2, 'accepted plan must report its real step count');

  // 编码阶段：缺代码不得进入执行
  svc.submitCode(started.runId, 's1', { code: 'bwa mem ...', tests: 'test_align' });
  const blocked = svc.beginExecution(started.runId);
  assert.equal(blocked.ok, false, 'execution must not begin while a step has no code');
  assert.deepEqual(blocked.missing, ['s2'], 'the blocked step must be named');
  assert.ok(errorOf(() => svc.finish(started.runId)) instanceof Error, 'finish() outside execution must be refused');

  svc.submitCode(started.runId, 's2', { code: 'gatk Mutect2 ...', tests: 'test_call' });
  const exec = svc.beginExecution(started.runId);
  assert.equal(exec.ok, true, 'execution must begin once every step is coded');
  assert.equal(svc.describe(started.runId).state, 'execution', 'beginExecution must move the run to execution');

  // 执行阶段：通过步骤写入共享资源池
  const pass1 = svc.recordTestResult(started.runId, 's1', { passed: true, output: 'align.bam' });
  assert.equal(pass1.ok, true, 'a passing test must be recorded');
  assert.equal(svc.resources.get('step:s1:output'), 'align.bam', 'passing step output must land in the shared pool');
  assert.equal(svc.resources.has('step:s2:output'), false, 'a step without a passing result must not populate the pool');

  // 执行阶段：失败测试必须按四维归因并把运行退回 coding
  const failed = svc.recordTestResult(started.runId, 's2', {
    passed: false,
    errors: [
      'SyntaxError: Unexpected token <',
      'TypeError: missing required argument bam',
      'AssertionError: expected 12 variants got 9',
      'JSON schema mismatch: column sample_id missing',
    ],
  });
  assert.equal(failed.passed, false);
  assert.equal(failed.reason, 'repair-required', 'a non-exhausted test failure must ask for repair');
  assert.equal(svc.describe(started.runId).state, 'coding', 'a repair request must return the run to coding');
  for (const dimension of DIMENSIONS) {
    assert.ok(Array.isArray(failed.groups?.[dimension]), `failure report must bucket dimension "${dimension}"`);
    assert.equal(failed.groups[dimension].length, 1, `each of the four errors must land in exactly one matching dimension (${dimension})`);
  }
  assert.equal(failed.groups.syntax[0].index, 0, 'dimension buckets must preserve the original error index');
  assert.equal(failed.groups.format[0].index, 3, 'dimension buckets must preserve the original error index');

  // 同一任务内 planning / coding 两本账目独立
  const mixed = runUsed(svc, started.runId);
  assert.equal(mixed.used.planning, 1, 'one rejected plan must count exactly one planning round on this task');
  assert.equal(mixed.used.coding, 1, 'one failed test must count exactly one coding round on this task');
  assert.equal(mixed.maxRounds, maxRounds, 'per-run budget must report the live configured cap');

  // 修订后重新执行并成功收口
  svc.submitCode(started.runId, 's2', { code: 'gatk Mutect2 ... (fixed)', tests: 'test_call_v2' });
  assert.equal(svc.beginExecution(started.runId).ok, true, 'a repaired step must be executable again');
  const pass2 = svc.recordTestResult(started.runId, 's2', { passed: true, output: 'variants.vcf' });
  assert.equal(pass2.ok, true, 'a repaired passing test must be recorded');
  assert.equal(svc.resources.get('step:s2:output'), 'variants.vcf', 'repaired step output must replace the pool entry');
  const done = svc.finish(started.runId);
  assert.equal(done.ok, true, 'a run whose every step passed must finish successfully');
  const desc = svc.describe(started.runId);
  assert.equal(desc.state, 'succeeded', 'a successful run must end in succeeded');
  assert.equal(desc.stepCount, 2, 'describe must report the accepted plan step count');
  assert.equal(desc.codedSteps, 2, 'describe must report coded steps');
  assert.equal(desc.testedSteps, 2, 'describe must report tested steps');
  assert.equal(desc.ieLog.length, 2, 'describe must log exactly the two IE events actually produced');
  assert.deepEqual(desc.ieLog.map((e) => e.kind), ['plan-rejected', 'test-failed'], 'IE log must record phase and kind in order');
  assert.equal(desc.budget.used.coding, 1, 'a passing rerun must not add coding rounds');

  // 终态不可再推进
  assert.ok(errorOf(() => svc.submitPlan(started.runId, plan)) instanceof Error, 'a terminal run must refuse further planning');

  // ---- 2. 未全部通过的 run 不得被判成功 ----
  const partial = svc.startRun({ task: 'partial coverage run' });
  svc.submitPlan(partial.runId, { goal: 'g', steps: [{ id: 'p1', goal: 'a' }, { id: 'p2', goal: 'b' }] });
  svc.submitCode(partial.runId, 'p1', { code: 'c1', tests: 't1' });
  svc.submitCode(partial.runId, 'p2', { code: 'c2', tests: 't2' });
  svc.beginExecution(partial.runId);
  svc.recordTestResult(partial.runId, 'p1', { passed: true, output: 'x' });
  const partialDone = svc.finish(partial.runId);
  assert.equal(partialDone.ok, false, 'a run with an untested step must not be reported successful');
  assert.equal(svc.describe(partial.runId).state, 'failed', 'a run with an untested step must end failed');

  // ---- 3. planning 轮次耗尽（coding 账目不受影响）----
  const planRun = svc.startRun({ task: 'planning exhaustion run' });
  const invalidVariants = [
    { plan: { goal: 'g', steps: [{ id: 'dup', goal: 'a' }, { id: 'dup', goal: 'b' }] }, expect: /duplicate/i },
    { plan: { goal: 'g', steps: [{ id: 's1', goal: 'a', tool: 42 }] }, expect: /tool/i },
    { plan: null, expect: /plan must be an object/i },
  ];
  let last = undefined;
  let rejections = 0;
  for (let guard = 0; guard <= maxRounds + 2; guard += 1) {
    const variant = invalidVariants[rejections % invalidVariants.length];
    last = svc.submitPlan(planRun.runId, variant.plan);
    if (last.reason === 'planning-ie-exhausted') break;
    assert.equal(last.reason, 'plan-invalid', `invalid plan variant ${rejections} must be rejected with plan-invalid`);
    assert.ok(last.errors.some((e) => variant.expect.test(e)), `invalid plan variant ${rejections} must explain the violation`);
    rejections += 1;
  }
  assert.equal(rejections, maxRounds, `planning must allow exactly maxRounds rejects before exhaustion (maxRounds=${maxRounds})`);
  assert.equal(last.reason, 'planning-ie-exhausted', 'one more reject past the planning cap must report planning-ie-exhausted');
  assert.equal(svc.describe(planRun.runId).state, 'failed', 'planning exhaustion must terminate the run');
  const planDesc = svc.describe(planRun.runId);
  assert.equal(planDesc.ieLog.length, rejections + 1, 'planning IE log must count every reject actually attempted on this task');
  assert.equal(planDesc.budget.used.planning, maxRounds, 'planning usage must stop exactly at the cap');
  assert.equal(planDesc.budget.used.coding, 0, 'planning exhaustion must not consume coding rounds');

  // ---- 4. coding 轮次耗尽（planning 账目不受影响）----
  const codeRun = svc.startRun({ task: 'coding exhaustion run' });
  assert.equal(svc.submitPlan(codeRun.runId, { goal: 'g', steps: [{ id: 's1', goal: 'a' }] }).ok, true);
  let codeLast = undefined;
  let codeFailures = 0;
  for (let guard = 0; guard <= maxRounds + 2; guard += 1) {
    svc.submitCode(codeRun.runId, 's1', { code: `attempt ${codeFailures + 1}`, tests: `test ${codeFailures + 1}` });
    assert.equal(svc.beginExecution(codeRun.runId).ok, true, 'each repair attempt must be executable');
    codeLast = svc.recordTestResult(codeRun.runId, 's1', { passed: false, errors: ['AssertionError: expected 5 got 3'] });
    if (codeLast.reason === 'coding-ie-exhausted') break;
    assert.equal(codeLast.reason, 'repair-required', 'below the cap a failing test must request repair');
    codeFailures += 1;
  }
  assert.equal(codeFailures, maxRounds, `coding must allow exactly maxRounds repair rounds before exhaustion (maxRounds=${maxRounds})`);
  assert.equal(codeLast.reason, 'coding-ie-exhausted', 'one more failure past the coding cap must report coding-ie-exhausted');
  assert.equal(svc.describe(codeRun.runId).state, 'failed', 'coding exhaustion must terminate the run');
  const codeDesc = svc.describe(codeRun.runId);
  assert.equal(codeDesc.budget.used.coding, maxRounds, 'coding usage must stop exactly at the cap');
  assert.equal(codeDesc.budget.used.planning, 0, 'coding exhaustion must not consume planning rounds');

  // ---- 5. 上限是“每任务”的：新任务不得继承已被耗尽的任务账目 ----
  const next = svc.startRun({ task: 'task after exhaustion' });
  const nextBudget = runUsed(svc, next.runId);
  assert.equal(nextBudget.used.planning, 0, 'a new task must start with a fresh planning budget after another task exhausted');
  assert.equal(nextBudget.used.coding, 0, 'a new task must start with a fresh coding budget after another task exhausted');
  const nextReject = svc.submitPlan(next.runId, { goal: '', steps: [] });
  assert.equal(nextReject.ok, false, 'a fresh task must still reject bad plans');
  assert.equal(nextReject.reason, 'plan-invalid', 'a fresh task must not be pre-exhausted by an earlier task');
  assert.equal(svc.submitPlan(next.runId, { goal: 'g', steps: [{ id: 'n1', goal: 'a' }] }).ok, true, 'a fresh task must still accept a valid plan');
  svc.submitCode(next.runId, 'n1', { code: 'c', tests: 't' });
  assert.equal(svc.beginExecution(next.runId).ok, true, 'a fresh task must still execute');
  const nextFail = svc.recordTestResult(next.runId, 'n1', { passed: false, errors: ['TypeError: bad arg'] });
  assert.equal(nextFail.reason, 'repair-required', 'a fresh task must still get its own repair round');

  // 边界：execution 没有 IE 预算，未知阶段被拒绝
  assert.equal(svc.budget.remaining('execution'), 0, 'execution must have no IE budget');
  assert.ok(errorOf(() => svc.budget.consume('execution')) instanceof RangeError, 'execution phase must have no consumable IE budget');
  assert.ok(errorOf(() => svc.budget.consume('bogus')) instanceof Error, 'unknown phase must be refused');

  // ---- 6. 真实提示装配必须包含策略段落，且上界与真实配置一致 ----
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real host must expose systemPrompt.assemble');
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const mine = sections.filter((s) => s && s.name === PROMPT_SECTION);
  assert.equal(mine.length, 1, `assembled prompt must contain exactly one "${PROMPT_SECTION}" section`);
  const text = sectionText(mine[0]);
  assert.ok(text.includes(POLICY_MARKER), 'policy section must carry the biomedagent-ie- prefixed marker');
  for (const phase of ['planning', 'coding', 'execution']) {
    assert.ok(text.includes(phase), `policy text must name phase "${phase}"`);
  }
  for (const dimension of DIMENSIONS) {
    assert.ok(text.includes(dimension), `policy text must name error dimension "${dimension}"`);
  }
  assert.ok(text.includes(`capped at ${maxRounds}`), `policy text must state the live cap (${maxRounds}), not a hardcoded one`);
  assert.equal(sections.filter((s) => s && s.name === PROMPT_SECTION).length, 1, 'policy section must not be injected twice');
}

export async function integrationCheck(ctx, assert, { runTask } = {}) {
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the harness');

  const svc = resolveService(ctx, assert);
  const maxRounds = budgetLimit(svc, assert);
  const state = { runId: undefined };

  const result = await runTask({
    prompt: '本任务要求用 BioMedAgent 的 IE 编排方式分析一份变异数据：请复述三阶段名称、每个阶段的 IE 轮次上限，并说明测试失败时错误会被归到哪四个维度。',
    responses: [
      '阶段为 planning、coding、execution；每阶段 IE 上限为配置值；失败错误按 syntax、parameter、logic、format 归因。',
    ],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'runTask must hand over a real agent handle');
      // 真实服务介入：先用非法计划消耗 1 轮 planning，再提交合法计划进入 coding。
      const started = svc.startRun({ task: 'agent-driven IE task', tools: ['BWA'] });
      assert.ok(typeof started.runId === 'string' && started.runId.length > 0, 'startRun must return a runId on the live host');
      const rejected = svc.submitPlan(started.runId, { goal: '', steps: [] });
      assert.equal(rejected.ok, false, 'an empty plan must be rejected on the live host');
      const accepted = svc.submitPlan(started.runId, {
        goal: 'agent-driven IE task',
        steps: [{ id: 'a1', goal: 'align reads', tool: 'BWA' }],
      });
      assert.equal(accepted.ok, true, 'a valid plan must move the live run to coding');
      svc.submitCode(started.runId, 'a1', { code: 'bwa mem ...', tests: 'test_align' });
      const seen = svc.describe(started.runId);
      assert.equal(seen.state, 'coding', 'live run must be in coding during the agent turn');
      assert.equal(seen.codedSteps, 1, 'submitCode must be reflected by describe before the turn');
      assert.equal(seen.budget.used.planning, 1, 'the rejected plan must be charged to planning before the turn');
      assert.equal(seen.budget.used.coding, 0, 'the rejected plan must not touch coding before the turn');
      state.runId = started.runId;
    },
    after(agent, { requests, events } = {}) {
      assert.ok(agent && typeof agent === 'object', 'after() must receive the same real agent handle');

      // 1) 机制确实改变了模型上下文：策略段落进入真实请求正文，且单请求内只注入一次。
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the real agent turn must produce at least one model request');
      const body = requestText(requests[0]);
      assert.ok(body.length > 0, 'the first model request must carry non-empty message text');
      assert.ok(body.includes(POLICY_MARKER), 'the IE policy section must be visible to the model in the real request');
      const occurrences = body.split(POLICY_MARKER).length - 1;
      assert.equal(occurrences, 1, `the IE policy marker must appear exactly once in one request body, saw ${occurrences}`);
      assert.ok(body.includes(`capped at ${maxRounds}`), `the model must see the live cap (${maxRounds}), not a stale one`);
      assert.ok(body.includes('You are an AI agent powered by DeepSeek Harness.'), 'the native agent loop prompt must still be present');

      // 2) 原生 agent-loop 未被替换：真实回合产生了会话事件。
      assert.ok(Array.isArray(events) && events.length > 0, 'a real agent turn must emit session events');

      // 3) 机制状态在任务前后连续，且两类预算独立、按任务计。
      assert.ok(typeof state.runId === 'string', 'before() must have created a live run');
      const now = svc.describe(state.runId);
      assert.equal(now.state, 'coding', 'the live run must still be in coding after the turn');
      assert.equal(now.stepCount, 1, 'the accepted plan must still be recorded after the turn');
      assert.equal(now.codedSteps, 1, 'the submitted code must still be recorded after the turn');
      assert.equal(now.ieLog.length, 1, 'exactly one planning IE event must be recorded');
      assert.equal(now.ieLog[0].kind, 'plan-rejected', 'the recorded IE event must be the rejected plan');
      assert.equal(now.budget.maxRounds, maxRounds, 'the live task budget must report the configured cap');
      assert.equal(now.budget.used.planning, 1, 'the rejected plan must consume exactly one planning round');
      assert.equal(now.budget.used.coding, 0, 'the rejected plan must not consume coding rounds');
      assert.equal(svc.budget.remaining('execution'), 0, 'execution must have no IE budget');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must return the real model requests');
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask must return the real session events');
  return result;
}