// LOCKED: false
/**
 * 独立验收：CellVoyager Algorithm 1 外层循环（reflect -> code -> execute -> (fix xF) -> replan -> report）
 * 被抽象为“唯一命名的编排服务”，宿主保留原生 Agent。
 *
 * 依据：
 * - 论文 Algorithm 1（第 3 节 / A.1）：轨迹 = hypothesis + 分步 plan；每步先自评（reflect），
 *   生成代码（code），执行（execute）；执行失败最多修复 F 次；修复耗尽或执行成功后必须重规划
 *   （replan，用新计划替换剩余步骤）；T 步后写报告（report）。
 * - Address 声明（manifest.description）：createTrajectory/nextAction/recordReflection/
 *   recordExecution/recordFix/recordReplan/recordReport/summarize；纯函数式状态转移；
 *   唯一命名服务，不替换 AgentFactory。
 *
 * 本检查只通过真实 host ctx（ctx.get 取服务、ctx.systemPrompt.assemble、runTask 真实 Agent 回合）
 * 与真实服务驱动，不导入生成测试、不伪造 ctx、不请求外部模型。
 */

const ROLE = 'orchestration'
// 服务名契约：唯一命名、避免与宿主服务冲突，且由 ctx.provide 注册后可用 ctx.get 取回。
const SERVICE_NAMES = [
  'cellvoyagerLoopService',
  'cellvoyagerService',
  'cellvoyagerOrchestrationService',
  'cellvoyagerOrchestrationLoopService',
  'cellvoyagerLoop',
]

const CORE_METHODS = [
  'createTrajectory',
  'nextAction',
  'recordReflection',
  'recordExecution',
  'recordFix',
  'recordReplan',
  'recordReport',
  'summarize',
]

function resolveService(ctx, assert) {
  for (const name of SERVICE_NAMES) {
    let value
    try {
      value = ctx.get(name)
    } catch {
      value = undefined
    }
    if (value && typeof value.createTrajectory === 'function' && typeof value.nextAction === 'function') return value
  }
  assert.fail(
    'orchestration service not found on the real host context: expected ctx.provide("cellvoyagerLoopService", {...}) exposing ' +
      CORE_METHODS.join(', '),
  )
}

/** 从 code 相位推进到 execute：Algorithm 1 第 5-6 行。接口名自由，行为必须存在。 */
function recordCodeStep(svc, state) {
  const reserved = new Set([...CORE_METHODS, 'actions'])
  const payloads = ['print(adata.shape)', {code: 'print(adata.shape)', description: 'inspect metadata'}]
  for (const name of Object.keys(svc)) {
    if (typeof svc[name] !== 'function' || reserved.has(name)) continue
    for (const payload of payloads) {
      let next
      try {
        next = svc[name](state, payload)
      } catch {
        continue
      }
      try {
        if (next && svc.nextAction(next).action === 'execute') return next
      } catch {
        /* 不是代码转移，继续探测 */
      }
    }
  }
  return null
}

function driveToExecute(svc, assert, state) {
  const next = recordCodeStep(svc, state)
  assert.ok(
    next,
    'nextAction returned "code" but no service transition records the generated code and advances to "execute" ' +
      '(Algorithm 1 line 5-6; the host must not hand-edit the phase)',
  )
  return next
}

function budgetsOf(svc, state) {
  return svc.summarize(state)
}

/** 所有 transitions 必须是纯函数：输入状态不得被改写。 */
function assertPure(svc, assert, state, act, label) {
  const snapshot = JSON.stringify({sum: svc.summarize(state), action: svc.nextAction(state)})
  act()
  const after = JSON.stringify({sum: svc.summarize(state), action: svc.nextAction(state)})
  assert.equal(after, snapshot, label + ' must not mutate its input trajectory')
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, ROLE)

  const svc = resolveService(ctx, assert)
  for (const method of CORE_METHODS) assert.equal(typeof svc[method], 'function', 'service must expose ' + method)

  // 1. 真实提示上下文：插件必须向宿主注入编排指引（机制对 Agent 的唯一全局作用面）。
  const assembled = await ctx.systemPrompt.assemble({})
  const guidance = (assembled.sections || []).filter((s) => /cellvoyager/i.test(String(s.name || '') + ' ' + String(s.text || '')))
  assert.ok(guidance.length >= 1, 'plugin must register a CellVoyager orchestration guidance section in the real system prompt')
  assert.ok(guidance.some((s) => typeof s.text === 'string' && s.text.trim().length > 0), 'guidance section must carry text')
  const names = (assembled.sections || []).map((s) => s.name)
  assert.equal(new Set(names).size, names.length, 'prompt section names must stay unique (no host section collision)')

  // 2. 初始轨迹：blueprint = hypothesis + 分步 plan；首个动作必须是自评（Algorithm 1 第 3-4 行）。
  let s = svc.createTrajectory({
    hypothesis: 'transcriptional noise increases with age in astrocyte-qNSC',
    plan: ['inspect metadata', 'score noise per cluster', 'compare young vs old'],
    maxSteps: 2,
    maxFixAttempts: 1,
  })
  let a = svc.nextAction(s)
  assert.equal(a.action, 'reflect', 'a fresh blueprint starts with self-critique')
  assert.equal(a.stepIndex, 0)
  assert.equal(a.step, 'inspect metadata', 'nextAction must name the current plan step')
  assert.equal(a.remainingSteps, 2, 'T budget starts at maxSteps')

  // 3. 自评反馈合并：reflect -> code，且反馈被记账。
  let s1
  assertPure(svc, assert, s, () => {
    s1 = svc.recordReflection(s, 'add per-cluster noise and young/old split')
  }, 'recordReflection')
  assert.equal(svc.nextAction(s1).action, 'code', 'after self-critique the host must generate code')
  assert.equal(budgetsOf(svc, s1).reflections, 1, 'reflection feedback must be recorded')
  assert.equal(svc.nextAction(s).action, 'reflect', 'transition must return a new state')

  // 4. code -> execute（旧实现缺少该转移，测试只能手工改 phase，属于真实缺陷）。
  const s2 = driveToExecute(svc, assert, s1)
  assert.equal(svc.nextAction(s2).action, 'execute')
  assert.equal(svc.nextAction(s2).step, 'inspect metadata', 'execution keeps the same plan step')

  // 5. 执行成功 -> 必须重规划，且 replan 用新计划替换剩余步骤（Algorithm 1 第 17 行）。
  const s3 = svc.recordExecution(s2, { ok: true, output: 'shape (100, 20)' })
  assert.equal(svc.nextAction(s3).action, 'replan', 'successful execution must lead to replanning')
  assert.ok(svc.nextAction(s3).lastError == null, 'successful execution clears the last error')
  assert.throws(() => svc.recordReplan(s3, []), undefined, 'empty replan must be rejected')
  assert.throws(() => svc.recordReplan(s3, ['score noise', 'score noise']), undefined, 'duplicate step in replan must be rejected')
  assert.throws(() => svc.recordReplan(s3, ['score noise', '  ']), undefined, 'blank step in replan must be rejected')
  const s4 = svc.recordReplan(s3, ['score noise per cluster', 'compare young vs old'])
  a = svc.nextAction(s4)
  assert.equal(a.action, 'reflect', 'a replanned step restarts at self-critique')
  assert.equal(a.stepIndex, 1, 'one plan step consumed')
  assert.equal(a.step, 'score noise per cluster', 'replan must replace the remaining plan, not append')
  assert.equal(a.remainingSteps, 1, 'remaining T budget = maxSteps - consumed')
  assert.equal(a.fixAttemptsLeft, 1, 'fix budget resets for the new step')
  assert.equal(budgetsOf(svc, s4).replans, 1)

  // 6. T 步上限：第 2 步走完后只能是 report，不能再返回业务步骤。
  let s5 = svc.recordReflection(s4, 'compare young vs old per cluster')
  s5 = driveToExecute(svc, assert, s5)
  s5 = svc.recordExecution(s5, { ok: true, output: 'p<0.001 for young vs old' })
  assert.equal(svc.nextAction(s5).action, 'replan')
  const s6 = svc.recordReplan(s5, ['summarize findings'])
  a = svc.nextAction(s6)
  assert.equal(a.action, 'report', 'T steps reached => report, never a further step')
  assert.equal(a.remainingSteps, 0)
  assert.ok(a.step == null, 'no plan step may be offered past the T budget')
  assert.equal(svc.nextAction(s6).action, 'report', 'report action is stable (no oscillation)')
  const s7 = svc.recordReport(s6, 'noise rises with age in astrocyte-qNSC subclusters')
  assert.equal(svc.nextAction(s7).action, 'done')
  assert.equal(budgetsOf(svc, s7).hasReport, true)
  assert.equal(budgetsOf(svc, s7).finished, true)
  assert.equal(budgetsOf(svc, s7).executions, 2)

  // 7. F 次修复上限：失败 -> fix，F 用尽后必须重规划。反例：透支修复必须被拒绝。
  let f = svc.createTrajectory({ hypothesis: 'pyroptosis in CD8 T cells', plan: ['load adata'], maxSteps: 1, maxFixAttempts: 2 })
  f = svc.recordReflection(f, 'verify cell counts first')
  f = driveToExecute(svc, assert, f)
  let fe = svc.recordExecution(f, { ok: false, error: 'KeyError: adata' })
  a = svc.nextAction(fe)
  assert.equal(a.action, 'fix')
  assert.equal(a.lastError, 'KeyError: adata', 'fix must see the execution error')
  assert.equal(a.fixAttemptsLeft, 2)
  f = svc.recordFix(fe, { code: 'adata = load_h5ad()' })
  assert.equal(svc.nextAction(f).action, 'execute', 'after a fix, re-execute')
  assert.equal(svc.nextAction(f).fixAttemptsLeft, 1)
  fe = svc.recordExecution(f, { ok: false, error: 'ValueError: no age column' })
  assert.equal(svc.nextAction(fe).action, 'fix', 'second fix still within F=2')
  f = svc.recordFix(fe, { code: 'adata.obs["age"] = parse_age(adata)' })
  fe = svc.recordExecution(f, { ok: false, error: 'NameError: parse_age' })
  a = svc.nextAction(fe)
  assert.equal(a.action, 'replan', 'fix budget exhausted => must replan instead of fixing again')
  assert.equal(a.fixAttemptsLeft, 0)
  assert.equal(a.lastError, 'NameError: parse_age', 'replan still sees the failure')
  assert.throws(() => svc.recordFix(fe, { code: 'again()' }), undefined, 'fixing past F must be rejected')
  const sum = svc.summarize(fe)
  assert.equal(sum.executions, 3, 'three executions recorded')
  assert.equal(sum.failedExecutions, 3)
  assert.equal(sum.fixes, 2, 'exactly F=2 fixes consumed')

  // 8. F=0：一次失败即重规划。
  let z = svc.createTrajectory({ hypothesis: 'h', plan: ['a'], maxSteps: 1, maxFixAttempts: 0 })
  z = svc.recordReflection(z, 'ok')
  z = driveToExecute(svc, assert, z)
  z = svc.recordExecution(z, { ok: false, error: 'boom' })
  assert.equal(svc.nextAction(z).action, 'replan', 'F=0 leaves no fix attempt')

  // 9. 输入校验与相位守卫：不合法 blueprint 与乱序转移都必须拒绝。
  assert.throws(() => svc.createTrajectory({ hypothesis: 'h', plan: [] }), undefined, 'empty plan rejected')
  assert.throws(() => svc.createTrajectory({ hypothesis: 'h', plan: ['a', 'a'] }), undefined, 'duplicate plan step rejected')
  assert.throws(() => svc.createTrajectory({ hypothesis: '', plan: ['a'] }), undefined, 'empty hypothesis rejected')
  assert.throws(() => svc.createTrajectory({ hypothesis: 'h', plan: ['a'], maxSteps: 0 }), undefined, 'maxSteps must be positive')
  assert.throws(() => svc.createTrajectory({ hypothesis: 'h', plan: ['a'], maxFixAttempts: -1 }), undefined, 'maxFixAttempts must be non-negative')
  assert.throws(() => svc.recordExecution(s, { ok: true }), undefined, 'execute recorded out of phase must throw')
  assert.throws(() => svc.recordFix(s, { code: 'x' }), undefined, 'fix recorded out of phase must throw')
  assert.throws(() => svc.recordReplan(s, ['b']), undefined, 'replan recorded out of phase must throw')
  assert.throws(() => svc.recordReport(s, 'r'), undefined, 'report before budget end must throw')
  assert.throws(() => svc.recordExecution(s2, { ok: false }), undefined, 'failure without error message must throw')
  assert.throws(() => svc.recordReflection(s1, '   '), undefined, 'blank self-critique must throw')
  assert.throws(() => svc.recordReport(s6, '  '), undefined, 'blank report must throw')
}

const CRITIQUE = 'Self-critique: add per-cluster noise and compare young versus old cells before scoring.'
const FINAL_REPORT = 'Report: transcriptional noise rises with age in the astrocyte-qNSC subventricular zone cluster.'

function lastAssistantText(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    const content = event?.data?.message?.content ?? event?.data?.content
    if (!Array.isArray(content)) continue
    const text = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join(' ')
      .trim()
    if (text) return text
  }
  return ''
}

function mentionsGuidance(requests) {
  return requests.some((request) => /cellvoyager/i.test(JSON.stringify(request?.messages ?? [])))
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, ROLE)
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask driver')

  const svc = resolveService(ctx, assert)
  let traj = null

  // 阶段一：真实 Agent 回合中，插件注入的编排指引必须进入模型上下文；
  // 回合产出的自评被真实服务吸收为改进行动（reflect -> code）。
  await runTask({
    prompt:
      'You are driving a CellVoyager-style exploration blueprint for a subventricular-zone scRNA-seq dataset. ' +
      'State your self-critique of the plan, then name the first code step.',
    responses: [CRITIQUE],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string', 'runTask must hand over a real Agent handle')
      traj = svc.createTrajectory({
        hypothesis: 'transcriptional noise increases with age in astrocyte-qNSC',
        plan: ['inspect metadata', 'score noise per cluster'],
        maxSteps: 2,
        maxFixAttempts: 1,
      })
      assert.equal(svc.nextAction(traj).action, 'reflect', 'trajectory starts with self-critique')
    },
    after: async (agent, { requests, events }) => {
      assert.ok(requests.length >= 1, 'real model request expected')
      assert.ok(mentionsGuidance(requests), 'the plugin guidance must be present in the real model request, not only in the service')
      assert.ok(events.some((e) => e.type === 'turn/start') && events.some((e) => e.type === 'turn/end'), 'a complete real turn is required')
      assert.ok(JSON.stringify(requests[0].messages).includes('CellVoyager-style exploration blueprint'), 'the task input must reach the real model request')
      const feedback = lastAssistantText(events) || CRITIQUE
      assert.ok(feedback.length > 0)
      traj = svc.recordReflection(traj, feedback)
      assert.equal(svc.nextAction(traj).action, 'code', 'the agent self-critique is merged into the trajectory')
      assert.equal(svc.summarize(traj).reflections, 1)
    },
  })

  // 阶段二：同一服务跨回合保持轨迹；修复预算 F 在真实 Agent 回合内被消耗，
  // 修复耗尽后服务返回 replan，T 步用尽后只允许 report。
  await runTask({
    prompt: 'Continue the blueprint to the end and give the final report for the trajectory.',
    responses: [FINAL_REPORT],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string')
      let s = driveToExecute(svc, assert, traj)
      s = svc.recordExecution(s, { ok: true, output: 'metadata inspected; noise per cluster computed' })
      assert.equal(svc.nextAction(s).action, 'replan')
      s = svc.recordReplan(s, ['compare young versus old cells'])
      assert.equal(svc.nextAction(s).stepIndex, 1, 'first step consumed')
      assert.equal(svc.nextAction(s).action, 'reflect')
      assert.equal(svc.nextAction(s).fixAttemptsLeft, 1)
      s = svc.recordReflection(s, 'focus on oligodendrocytes and microglia')
      s = driveToExecute(svc, assert, s)
      s = svc.recordExecution(s, { ok: false, error: 'KeyError: age' })
      assert.equal(svc.nextAction(s).action, 'fix', 'real failure consumes the fix budget')
      s = svc.recordFix(s, { code: 'adata.obs["age"] = parse_age(adata)' })
      s = svc.recordExecution(s, { ok: true, output: 'young vs old noise per cell type' })
      assert.equal(svc.nextAction(s).action, 'replan')
      s = svc.recordReplan(s, ['summarize findings'])
      assert.equal(svc.nextAction(s).action, 'report', 'T=2 reached inside the real task')
      traj = s
    },
    after: async (agent, { requests, events }) => {
      assert.ok(mentionsGuidance(requests), 'guidance must still reach the model on the continuation turn')
      assert.ok(events.some((e) => e.type === 'turn/end'), 'second real turn must complete')
      assert.equal(svc.nextAction(traj).action, 'report', 'budget state persists across real Agent sessions')
      traj = svc.recordReport(traj, lastAssistantText(events) || FINAL_REPORT)
      assert.equal(svc.nextAction(traj).action, 'done')
      const sum = svc.summarize(traj)
      assert.equal(sum.finished, true)
      assert.equal(sum.hasReport, true)
      assert.equal(sum.executions, 3, 'step-1 success + fix + retry recorded')
      assert.equal(sum.fixes, 1)
      assert.equal(sum.replans, 2)
      assert.equal(sum.reflections, 2)
    },
  })
}