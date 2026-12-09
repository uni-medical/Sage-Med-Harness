// LOCKED: false
/**
 * 独立验收：AutoDNA 编排扩展（角色 orchestration，声明为扩展而非 AgentFactory 替换）。
 *
 * 论文依据：EPA 生成候选流程并经 LRA（文献）与 RMA（试剂/仪器库存）筛选；PDA 把抽象步骤
 * 编译为原子服务调用；HEVA 依据实时仪器占用调度并在冲突时改派功能等价仪器；执行反馈回到
 * EPA 判定继续优化/停止，未达标时由 HPA 依据缓冲液、表面活性剂、浓度、时间等维度提出假设。
 * 本 Entry 把这些决策做成确定性纯函数服务，并通过带前缀的 systemPrompt 运行时上下文把
 * 当前计划状态接入真实 prompt 组装 —— 因此真实驱动入口是：真实服务状态 → 组装上下文 →
 * 真实模型请求与会话事件。
 *
 * runtimeCheck 使用当前 Profile 已安装插件的真实服务（不导入旧源码、不创建假 ctx）；
 * integrationCheck 在一个全新真实 DSH Profile 中完成真实 Agent 回合。
 */

const SERVICE_NAME = 'autodnaOrchestratorService';
const CONTEXT_NAME = 'autodnaOrchestratorState';
// 迭代推进入口允许的命名（实现可自选其一）；缺失则闭环无法在真实服务上推进。
const ADVANCE_CANDIDATES = [
  'advance',
  'advanceIteration',
  'nextIteration',
  'beginIteration',
  'markIteration',
  'iterate',
  'incrementIteration',
  'tick',
];

function textBlocks(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** 只读取所选请求 messages[].content 中的文本块，不递归收集元数据副本。 */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.map(textBlocks).join('\n');
}

function occurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

function getService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'host ctx must expose reflect.get()');
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, `installed plugin must provide the prefixed service ${SERVICE_NAME}`);
  return svc;
}

async function contextEntryText(ctx, assert) {
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && Array.isArray(assembled.contexts), 'systemPrompt.assemble() must resolve contexts asynchronously');
  const entry = assembled.contexts.find((c) => c && c.name === CONTEXT_NAME);
  assert.ok(entry, `assembled prompt must contain the prefixed runtime context ${CONTEXT_NAME}`);
  assert.equal(typeof entry.text, 'string');
  return entry.text;
}

const STAGE_SERVICES = {
  plan: { service: 'instrument.planSynthesis' },
  retrieve: { service: 'literature.search' },
  checkResources: { service: 'reagent.checkInventory' },
  generateCode: { service: 'device.generateCode' },
  execute: { service: 'device.execute' },
  validate: { service: 'assay.validate' },
};

// 宿主在自测路径上实测未传 options（旧 tests.mjs 第 158 行因此崩溃），
// 因此 role 只在实际提供时交叉核对，不作为行为前提。
function assertRole(assert, role) {
  if (role !== undefined) assert.equal(role, 'orchestration');
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assertRole(assert, role);
  const svc = getService(ctx, assert);
  for (const method of ['plan', 'screen', 'compile', 'schedule', 'evaluate', 'hypotheses', 'snapshot']) {
    assert.equal(typeof svc[method], 'function', `orchestration service must expose ${method}()`);
  }

  // A) 上下文已注册，且状态变化会改变注入文本（动态而非静态段落）。
  const baseline = await contextEntryText(ctx, assert);
  const initial = svc.snapshot();
  assert.ok(initial && typeof initial === 'object');
  if (!initial.plan) {
    // 反例：没有计划时不能伪造结论（抛错或明确拒绝都算，只有自洽的 satisfied 才算伪造）。
    let guard;
    try {
      guard = svc.evaluate({ yield: 1 });
    } catch (err) {
      guard = { rejected: err instanceof Error };
    }
    assert.ok(guard === undefined || guard.rejected === true || (guard && guard.decision !== 'satisfied'), 'evaluate() without a plan must not fabricate a satisfied decision');
  }

  const GOAL = 'enzymatic de novo DNA synthesis of 3-GTGTGTGT-5';
  const plan = svc.plan(
    { text: GOAL },
    {
      objectives: [
        { metric: 'yield', direction: 'max', target: 0.98, priority: 0 },
        { metric: 'time', direction: 'min', target: 120, priority: 1 },
      ],
      requiredResources: ['pipette', 'thermalCycler'],
    },
  );
  const kinds = plan.steps.map((s) => s.kind);
  const at = (kind) => kinds.indexOf(kind);
  assert.equal(kinds[0], 'plan', 'candidate procedure generation must be the first stage');
  assert.ok(at('retrieve') > at('plan'), 'literature retrieval must follow planning');
  assert.ok(at('checkResources') > at('retrieve'), 'reagent/instrument screening must follow retrieval');
  assert.ok(at('generateCode') > at('checkResources'), 'atomic-service code generation must follow screening');
  assert.ok(at('execute') > at('generateCode'), 'execution must follow code generation');
  assert.ok(at('validate') > at('execute'), 'validation must follow execution');
  assert.equal(plan.iteration, 0);
  assert.equal(plan.objectives.length, 2);
  const planText = await contextEntryText(ctx, assert);
  assert.ok(planText.includes(GOAL), 'the real plan goal must be materialized into prompt assembly');
  assert.ok(planText !== baseline, 'prompt context must change with the real orchestrator state');

  // B) 资源库存筛选（RMA）：缺失仪器拒绝 + 库存充足时保留 + 无证据时降级而不静默丢弃。
  const evidence = [{ id: 'lit-1', supports: ['retrieve', 'generateCode', 'execute'], confidence: 0.8 }];
  const blocked = svc.screen(evidence, { pipette: 2 });
  assert.equal(blocked.rejected.length, 1);
  assert.ok(blocked.rejected[0].missing.includes('thermalCycler'));
  assert.ok(!blocked.kept.some((s) => s.kind === 'checkResources'), 'rejected screening step must not stay in the kept plan');
  const allowed = svc.screen(evidence, { pipette: 2, thermalCycler: 1 });
  assert.equal(allowed.rejected.length, 0);
  assert.ok(allowed.kept.some((s) => s.kind === 'checkResources'));
  const degraded = svc.screen([], { pipette: 2, thermalCycler: 1 });
  const retrieveStep = degraded.kept.find((s) => s.kind === 'retrieve');
  assert.ok(retrieveStep && retrieveStep.degraded === true, 'missing literature evidence must degrade retrieval, not drop it silently');

  // C) 编译为原子服务调用（PDA）。
  const compiled = svc.compile(STAGE_SERVICES);
  assert.equal(compiled.errors.length, 0);
  assert.equal(compiled.calls.length, plan.steps.length);
  assert.equal(compiled.calls[0].service, 'instrument.planSynthesis');
  assert.ok(String(compiled.calls[0].args && compiled.calls[0].args.goal).includes('enzymatic de novo DNA synthesis'));
  const partial = svc.compile({ plan: { service: 'instrument.planSynthesis' }, execute: {} });
  assert.equal(partial.calls.length, 1);
  assert.ok(partial.errors.some((e) => e.kind === 'execute' && e.reason === 'invalid-service-name'));
  assert.ok(partial.errors.some((e) => e.kind === 'validate' && e.reason === 'no-service-mapping'));

  // D) 实时占用调度（HEVA）：串行、并行、未知资源冲突。
  const serial = svc.schedule(
    [
      { stepId: 'a', kind: 'execute', args: { required: ['thermalCycler'] } },
      { stepId: 'b', kind: 'execute', args: { required: ['thermalCycler'] } },
    ],
    { resources: { thermalCycler: { capacity: 1 } } },
    { execute: 100 },
  );
  const serialA = serial.schedule.find((s) => s.stepId === 'a');
  const serialB = serial.schedule.find((s) => s.stepId === 'b');
  assert.equal(serialA.start, 0);
  assert.equal(serialB.start, 100);
  assert.equal(serial.makespan, 200);

  const parallel = svc.schedule(
    [
      { stepId: 'a', kind: 'execute', args: { required: ['thermalCycler'] } },
      { stepId: 'b', kind: 'execute', args: { required: ['thermalCycler'] } },
    ],
    { resources: { thermalCycler: { capacity: 2 } } },
    { execute: 100 },
  );
  const parallelA = parallel.schedule.find((s) => s.stepId === 'a');
  const parallelB = parallel.schedule.find((s) => s.stepId === 'b');
  assert.equal(parallelA.start, 0);
  assert.equal(parallelB.start, 0);
  assert.equal(parallel.makespan, 100);

  const ghost = svc.schedule(
    [{ stepId: 'g', kind: 'execute', args: { required: ['ghost'] } }],
    { resources: {} },
    { execute: 100 },
  );
  assert.ok(ghost.conflicts.some((c) => c.stepId === 'g' && c.reason === 'unknown-resource'));

  // 竞争时按功能等价性改派（论文 Fig.4b：heater 被占用 → thermal cycler），且不再串行等待。
  const reroute = svc.schedule(
    [
      { stepId: 'a', kind: 'execute', args: { required: ['heater'] } },
      { stepId: 'b', kind: 'execute', args: { required: ['heater'] } },
    ],
    {
      resources: {
        heater: { capacity: 1, equivalent: ['thermalCycler'] },
        thermalCycler: { capacity: 1 },
      },
    },
    { execute: 100 },
  );
  const second = reroute.schedule.find((s) => s.stepId === 'b');
  const onAlternative = Array.isArray(second.resources)
    && second.resources.includes('thermalCycler')
    && !second.resources.includes('heater');
  const substitutions = Array.isArray(reroute.substitutions)
    && reroute.substitutions.some((s) => s && s.stepId === 'b');
  assert.ok(onAlternative || substitutions, 'a contended instrument must be rerouted to a free functionally equivalent one');
  assert.equal(reroute.makespan, 100, 'rerouting to an equivalent instrument must let both steps run concurrently');

  const queued = svc.schedule(
    [
      { stepId: 'a', kind: 'execute', args: { required: ['heater'] } },
      { stepId: 'b', kind: 'execute', args: { required: ['heater'] } },
    ],
    { resources: { heater: { capacity: 1 } } },
    { execute: 100 },
  );
  const queuedB = queued.schedule.find((s) => s.stepId === 'b');
  assert.equal(queuedB.start, 100, 'without an equivalent instrument the conflicting step must queue');
  assert.equal(queued.makespan, 200);

  // E) 判定（EPA）：包含边界、方向、缺失结果与未达标计数。
  const met = svc.evaluate({ yield: 0.98, time: 120 });
  assert.equal(met.decision, 'satisfied');
  assert.equal(met.unmet.length, 0);
  const unmet = svc.evaluate({ yield: 0.5, time: 300 });
  assert.equal(unmet.decision, 'continue');
  assert.equal(unmet.unmet.map((u) => u.metric).sort().join(','), 'time,yield');
  const missing = svc.evaluate({ yield: 0.5 });
  assert.ok(missing.unmet.some((u) => u.metric === 'time' && u.reason === 'missing-result'));

  // F) 假设（HPA）：未达标指标映射到论文中的可调维度。
  const hyps = svc.hypotheses();
  const yieldHyps = hyps.filter((h) => h.metric === 'yield');
  assert.ok(new Set(yieldHyps.map((h) => h.dimension)).size >= 3, 'unmet yield must yield at least three adjustable dimensions');
  const yieldText = yieldHyps.map((h) => `${h.dimension} ${h.rationale}`).join(' ').toLowerCase();
  assert.match(yieldText, /buffer/);
  assert.match(yieldText, /surfactant|tween/);
  assert.match(yieldText, /concentration/);
  const timeText = hyps.filter((h) => h.metric === 'time').map((h) => `${h.dimension} ${h.rationale}`).join(' ').toLowerCase();
  assert.match(timeText, /time|incubat/);

  // G) 迭代闭环：真实服务必须能推进迭代，从而使 stop-budget 可达。
  svc.plan(
    { text: 'iterative synthesis optimization' },
    { objectives: [{ metric: 'yield', direction: 'max', target: 0.99, priority: 0 }], limits: { maxIterations: 1 } },
  );
  const firstDecision = svc.evaluate({ yield: 0.4 });
  assert.equal(firstDecision.decision, 'continue');
  let advancedByName = false;
  for (const name of ADVANCE_CANDIDATES) {
    if (typeof svc[name] === 'function') {
      await svc[name]();
      advancedByName = true;
      break;
    }
  }
  if (!advancedByName) svc.evaluate({ yield: 0.4 });
  const loopSnapshot = svc.snapshot();
  assert.ok(loopSnapshot.plan && loopSnapshot.plan.iteration >= 1, 'iteration must be advanceable through the service API; snapshot().plan.iteration=' + String(loopSnapshot.plan && loopSnapshot.plan.iteration));
  const stopped = svc.evaluate({ yield: 0.4 });
  assert.equal(stopped.decision, 'stop-budget');
  assert.equal(stopped.maxIterations, 1);

  const loopText = await contextEntryText(ctx, assert);
  assert.ok(loopText !== planText, 'iteration/decision changes must change the assembled context');
  assert.ok(loopText.includes('iterative synthesis optimization'));
  assert.match(loopText, /stop-budget|stop/i);
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assertRole(assert, role);
  assert.equal(typeof runTask, 'function');
  const svc = getService(ctx, assert);

  const GOAL = 'Enzymatic deoxyribonucleotide synthesis prioritized for yield';
  const evidence = [{ id: 'lit-1', supports: ['retrieve', 'generateCode', 'execute'], confidence: 0.9 }];
  let beforeText;
  let planText;

  const result = await runTask({
    prompt: 'Summarize the current orchestration plan and its last decision in one sentence.',
    responses: ['The current plan targets yield 0.98 with the previous decision to continue optimization.'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.whenIdle === 'function' && typeof agent.send === 'function', 'before() must receive the real native Agent');
      beforeText = await contextEntryText(ctx, assert);
      const plan = svc.plan(
        { text: GOAL },
        {
          objectives: [
            { metric: 'yield', direction: 'max', target: 0.98, priority: 0 },
            { metric: 'time', direction: 'min', target: 120, priority: 1 },
          ],
          requiredResources: ['pipette', 'thermalCycler'],
        },
      );
      assert.ok(plan.steps.length >= 5);

      const screened = svc.screen(evidence, { pipette: 2 });
      assert.equal(screened.rejected.length, 1);
      assert.ok(screened.rejected[0].missing.includes('thermalCycler'));

      const compiled = svc.compile(STAGE_SERVICES);
      assert.equal(compiled.errors.length, 0);
      assert.equal(compiled.calls.length, plan.steps.length);

      const scheduled = svc.schedule(
        [
          { stepId: 'mix', kind: 'execute', args: { required: ['thermalCycler'] } },
          { stepId: 'incubate', kind: 'execute', args: { required: ['thermalCycler'] } },
        ],
        { resources: { thermalCycler: { capacity: 1 } } },
        { execute: 100 },
      );
      assert.equal(scheduled.makespan, 200);

      const evaluation = svc.evaluate({ yield: 0.5, time: 300 });
      assert.equal(evaluation.decision, 'continue');

      planText = await contextEntryText(ctx, assert);
      assert.ok(planText.includes(GOAL), 'service state set in before() must be visible to prompt assembly');
      assert.ok(!beforeText.includes(GOAL), 'the pre-plan context must not already contain the task goal');
      assert.ok(planText !== beforeText);
    },
    after: async (agent, turn) => {
      assert.ok(agent && typeof agent.whenIdle === 'function' && typeof agent.send === 'function', 'after() must expose the real native Agent');
      assert.ok(turn && Array.isArray(turn.requests) && Array.isArray(turn.events));
      assert.ok(turn.requests.length >= 1);

      const lastRequest = turn.requests[turn.requests.length - 1];
      const text = requestText(lastRequest);
      assert.ok(text.includes(GOAL), 'the real model request must carry the orchestration goal context');
      assert.equal(occurrences(text, GOAL), 1, 'the same orchestration context must appear exactly once in one request body');

      const live = svc.snapshot();
      assert.ok(live && live.plan && live.plan.goal === GOAL);
      assert.ok(live.evaluation && live.evaluation.decision === 'continue');
      assert.ok(text.toLowerCase().includes(String(live.evaluation.decision).toLowerCase()), 'the request must carry the live decision');
      const unmetMetrics = (live.evaluation.unmet || []).map((u) => u.metric);
      assert.ok(unmetMetrics.includes('time') && unmetMetrics.includes('yield'));
      for (const metric of unmetMetrics) {
        assert.ok(text.includes(metric), `the request must carry the unmet metric ${metric}`);
      }
      for (const step of live.plan.steps) {
        assert.ok(text.includes(step.kind), `the request must carry the planned stage ${step.kind}`);
      }

      // 宿主物化：真实 user/message 事件区分任务输入与 runtime-context 快照。
      const userEvents = turn.events.filter((e) => e && e.type === 'user/message');
      const realUsers = userEvents.filter((e) => e.data && e.data.source && e.data.source.kind === 'user');
      const runtimeSnapshots = userEvents.filter((e) => e.data && e.data.source && e.data.source.kind === 'runtime-context');
      assert.ok(realUsers.length >= 1, 'the real user task message must be present');
      assert.ok(runtimeSnapshots.length >= 1, 'the host must materialize the dynamic context as a runtime-context user message');
      const snapshotMessage = runtimeSnapshots[runtimeSnapshots.length - 1].data;
      assert.equal(snapshotMessage.source.form, 'snapshot');
      assert.ok(Array.isArray(snapshotMessage.source.sections));
      const section = snapshotMessage.source.sections.find((s) => s && s.name === CONTEXT_NAME);
      assert.ok(section, `the snapshot must name the orchestration section ${CONTEXT_NAME}`);
      assert.ok(section.text.includes(GOAL));
      assert.ok(textBlocks(snapshotMessage).includes(GOAL));

      // 反馈回写：服务仍持有真实调度/评估状态，假设由未达标指标生成。
      assert.ok(live.schedule && Array.isArray(live.schedule.schedule));
      assert.equal(live.schedule.makespan, 200);
      const hyps = svc.hypotheses();
      const hypText = hyps.map((h) => `${h.metric} ${h.dimension} ${h.rationale}`).join(' ').toLowerCase();
      assert.match(hypText, /yield/);
      assert.match(hypText, /buffer|surfactant|concentration|reagent/);

      // 不同真实状态 → 不同注入上下文（达标后停止优化）。
      const continueText = await contextEntryText(ctx, assert);
      svc.evaluate({ yield: 0.99, time: 60 });
      const satisfiedText = await contextEntryText(ctx, assert);
      assert.ok(satisfiedText !== continueText, 'a satisfied evaluation must change the injected context');
      assert.match(satisfiedText, /satisfied|no longer|stop/i);
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events));
}