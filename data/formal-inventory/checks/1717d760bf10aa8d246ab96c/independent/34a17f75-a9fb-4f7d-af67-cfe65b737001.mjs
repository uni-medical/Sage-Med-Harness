// LOCKED: false
/**
 * DeepEvidence 编排机制独立验收。
 *
 * 接入判断：本 Entry 声明的核心能力是“计划状态机 + 搜索预算账本 + 子智能体任务
 * 描述符 + 受限摘要 + 证据图”的编排逻辑，而不是完整的 SDK AgentFactory。旧稿
 * 同时 setFactory 并在 createAgent 内回调 agents.create（自递归），且以
 * {role:'system', content:string} 调用 agent.inject，不符合真实 DSH 消息契约。
 * 因此验收绑定“唯一命名服务 + 保留原生 agent-loop”的接入形式：
 *   - 服务名固定为 deepevidence.orchestration.service（ctx.provide 注册）；
 *   - 服务暴露纯逻辑 API，且 applyToAgent(agent, state) 用真实 DSH 消息把渲染后
 *     的编排提示注入原生 Agent，使编排状态确实进入模型可见上下文；
 *   - 不得覆盖原生 agent-loop 的 AgentFactory。
 * 修复者必须先读 review.json 的 accessDecision。
 */
import { randomUUID } from 'node:crypto'

const SERVICE_NAME = 'deepevidence.orchestration.service'

/** 只收集单个请求 messages[].content 中的文本块，不递归收集对象字符串。 */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  const parts = []
  for (const message of messages) {
    const blocks = Array.isArray(message?.content) ? message.content : []
    for (const block of blocks) {
      if (typeof block === 'string') parts.push(block)
      else if (block && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function occurrences(text, needle) {
  return text.split(needle).length - 1
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration', 'runtimeCheck 必须运行在 orchestration 角色')

  // 真实宿主反射读取插件注册的服务，不枚举 reflect.store。
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '宿主必须提供 ctx.reflect.get')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `插件必须通过 ctx.provide 注册服务 ${SERVICE_NAME}`)

  const required = [
    'createState',
    'createBudget',
    'markStep',
    'renderPrompt',
    'shouldStop',
    'remainingBudget',
    'buildTask',
    'describeTask',
    'formatSummary',
    'parseSummary',
    'recordSubagentRun',
    'addEvidence',
    'applyToAgent',
  ]
  const missing = required.filter((name) => typeof service[name] !== 'function')
  assert.deepEqual(missing, [], `服务缺少编排机制方法: ${missing.join(', ')}`)

  /* ---------------- 计划清单状态机：输入变化 -> 输出变化 + 反例 ---------------- */
  const threeSteps = ['Broad survey', 'Depth tracing', 'Synthesize answer']
  const state = service.createState({
    query: 'Which genes are therapeutic targets in ulcerative colitis?',
    steps: threeSteps,
  })
  assert.equal(state.plan.length, 3, '三个步骤必须产生三条计划')
  assert.deepEqual(
    state.plan.map((step) => step.status),
    ['pending', 'pending', 'pending'],
    '新计划的所有步骤必须为 pending',
  )
  assert.equal(state.budget.total, 24, '默认搜索预算总动作数必须为 24')

  const prompt = service.renderPrompt(state)
  assert.match(prompt, /1\. \[ \] Broad survey/, '渲染结果必须包含第 1 步待办标记')
  assert.match(prompt, /2\. \[ \] Depth tracing/, '渲染结果必须包含第 2 步待办标记')
  assert.match(prompt, /3\. \[ \] Synthesize answer/, '渲染结果必须包含第 3 步待办标记')
  assert.match(prompt, /Progress: 0\/3 done, 0 failed\./, '渲染结果必须包含真实进度计数')
  assert.match(prompt, /Search budget remaining: 24 actions/, '渲染结果必须包含真实预算余额')

  const oneStep = service.createState({ query: 'second query', steps: ['Only step'] })
  assert.equal(oneStep.plan.length, 1, '单步输入必须产生单条计划')
  const onePrompt = service.renderPrompt(oneStep)
  assert.match(onePrompt, /1\. \[ \] Only step/, '新输入必须改变渲染出来的计划')
  assert.doesNotMatch(onePrompt, /Broad survey/, '渲染结果不得残留上一输入的计划')

  const donePlan = service.markStep(state.plan, 0, 'done')
  assert.equal(donePlan[0].status, 'done', 'markStep(done) 必须推进状态')
  assert.equal(state.plan[0].status, 'pending', 'markStep 不得原地修改输入计划')
  const failedPlan = service.markStep(donePlan, 1, 'failed', 'timeout')
  assert.equal(failedPlan[1].status, 'failed', 'markStep(failed) 必须记录失败')
  assert.equal(failedPlan[1].note, 'timeout', '失败步骤必须保留原因')
  assert.match(
    service.renderPrompt({ ...state, plan: failedPlan }),
    /2\. \[x\] Depth tracing \(failed because timeout\)/,
    '失败步骤必须以 [x] 和原因渲染',
  )
  assert.throws(() => service.markStep(state.plan, 0, 'failed'), TypeError, '失败步骤缺少原因必须拒绝')
  assert.throws(() => service.markStep(state.plan, 5, 'done'), RangeError, '越界步骤索引必须拒绝')
  assert.throws(() => service.markStep(state.plan, 0, 'bogus'), TypeError, '非法状态必须拒绝')

  assert.deepEqual(service.shouldStop(state.plan, 0), { stop: true, reason: 'no-tool-call' })
  assert.deepEqual(service.shouldStop(state.plan, 1), { stop: false, reason: null })
  const completePlan = service.markStep(service.markStep(state.plan, 0, 'done'), 1, 'done')
  assert.deepEqual(service.shouldStop(completePlan, 0), { stop: true, reason: 'plan-complete' })
  assert.throws(() => service.shouldStop(state.plan, -1), TypeError, '负工具调用数必须拒绝')

  /* ---------------- 搜索预算账本：分配、扣减、超预算拒绝 ---------------- */
  const budget = service.createBudget({ total: 5, perAgent: { bfrs: 3, dfrs: 3 } })
  assert.equal(budget.used, 0, '新账本已用动作数必须为 0')
  assert.equal(service.remainingBudget(budget, 'bfrs'), 3, 'BFRS 初始余额等于其配额')

  const task = service.buildTask({
    mode: 'bfrs',
    entities: ['TNF'],
    identifiers: ['@GENE_TNF', 'C0021390', 'PMID:34702654'],
    knowledgeBases: ['PubTator', 'KEGG'],
    actionBudget: 2,
  })
  assert.equal(task.mode, 'bfrs', '任务模式必须保留')
  assert.deepEqual(task.entities, ['TNF'])
  assert.deepEqual(task.identifiers, ['@GENE_TNF', 'C0021390', 'PMID:34702654'])
  assert.deepEqual(task.knowledgeBases, ['PubTator', 'KEGG'])
  assert.equal(task.actionBudget, 2, '动作预算必须保留')

  assert.match(service.describeTask(task), /Breadth-First ReSearch/, 'BFRS 描述符必须标明广度检索')
  assert.match(service.describeTask(task), /action budget: 2/, '描述符必须包含动作预算')
  assert.match(
    service.describeTask(
      service.buildTask({ mode: 'dfrs', entities: ['EGFR'], knowledgeBases: ['PubMed'], actionBudget: 3 }),
    ),
    /Depth-First ReSearch/,
    'DFRS 描述符必须标明深度检索',
  )

  assert.throws(
    () => service.buildTask({ mode: 'bfs', entities: ['TNF'], knowledgeBases: ['KEGG'], actionBudget: 1 }),
    TypeError,
    '非法模式必须拒绝',
  )
  assert.throws(
    () => service.buildTask({ mode: 'bfrs', entities: [], knowledgeBases: ['KEGG'], actionBudget: 1 }),
    TypeError,
    '空实体必须拒绝',
  )
  assert.throws(
    () =>
      service.buildTask({
        mode: 'bfrs',
        entities: ['TNF'],
        identifiers: ['TNF'],
        knowledgeBases: ['KEGG'],
        actionBudget: 1,
      }),
    TypeError,
    '非标准标识符必须拒绝',
  )
  assert.throws(
    () => service.buildTask({ mode: 'bfrs', entities: ['TNF'], knowledgeBases: [], actionBudget: 1 }),
    TypeError,
    '空知识库必须拒绝',
  )
  assert.throws(
    () => service.buildTask({ mode: 'bfrs', entities: ['TNF'], knowledgeBases: ['KEGG'], actionBudget: 0 }),
    TypeError,
    '非正动作预算必须拒绝',
  )

  const summary = service.formatSummary({
    files: [{ path: '/workdir/tnf.csv', description: 'candidate entities' }],
    findings: ['TNF and IL6 dominate the inflammatory neighborhood.'],
  })
  const runState = service.createState({ query: 'targets', steps: ['Broad survey', 'Depth tracing'], budget })
  const recorded = service.recordSubagentRun(runState, task, summary)
  assert.equal(recorded.ok, true, '预算内的子智能体运行必须记录')
  assert.equal(recorded.state.budget.used, 2, '已用动作数必须等于本次动作预算')
  assert.equal(recorded.state.subagentRuns.length, 1, '必须登记一次子智能体运行')
  assert.equal(recorded.state.subagentRuns[0].mode, 'bfrs')
  assert.equal(service.remainingBudget(recorded.state.budget, 'bfrs'), 1, 'BFRS 剩余额度必须按扣减计算')
  assert.equal(service.remainingBudget(recorded.state.budget), 3, '总剩余额度必须按扣减计算')

  const blockedAgent = service.recordSubagentRun(
    recorded.state,
    { ...task, actionBudget: 2 },
    summary,
  )
  assert.equal(blockedAgent.ok, false, '超出子智能体配额必须拒绝')
  assert.equal(blockedAgent.reason, 'agent-exhausted')
  assert.equal(blockedAgent.state.budget.used, 2, '拒绝时不得扣减预算')
  assert.equal(blockedAgent.state.subagentRuns.length, 1, '拒绝时不得登记运行')

  const blockedTotal = service.recordSubagentRun(
    recorded.state,
    service.buildTask({ mode: 'dfrs', entities: ['EGFR'], knowledgeBases: ['PubMed'], actionBudget: 4 }),
    summary,
  )
  assert.equal(blockedTotal.ok, false, '超出总预算必须拒绝')
  assert.equal(blockedTotal.reason, 'total-exhausted', '总预算拒绝原因必须是 total-exhausted')
  assert.equal(service.remainingBudget(blockedTotal.state.budget, 'dfrs'), 3, '拒绝后余额必须不变')

  /* ---------------- 受限摘要：≤10 行边界与解析往返 ---------------- */
  assert.equal(summary.split('\n').length, 5, '1 文件 + 1 发现必须生成 5 行摘要')
  assert.deepEqual(service.parseSummary(summary).files, [
    { path: '/workdir/tnf.csv', description: 'candidate entities' },
  ])
  assert.deepEqual(service.parseSummary(summary).findings, ['TNF and IL6 dominate the inflammatory neighborhood.'])

  const tenLineSummary = service.formatSummary({
    files: Array.from({ length: 6 }, (_, index) => ({ path: `/workdir/f${index}.csv`, description: 'data' })),
    findings: ['one finding'],
  })
  assert.equal(tenLineSummary.split('\n').length, 10, '6 文件 + 1 发现必须恰好 10 行并可接受')

  assert.throws(
    () =>
      service.formatSummary({
        files: Array.from({ length: 7 }, (_, index) => ({ path: `/workdir/f${index}.csv`, description: 'data' })),
        findings: ['one finding'],
      }),
    RangeError,
    '超过 10 行的摘要必须拒绝',
  )
  assert.throws(
    () => service.formatSummary({ files: [], findings: [] }),
    TypeError,
    '缺少发现的摘要必须拒绝',
  )
  assert.throws(() => service.parseSummary('no headers here'), TypeError, '缺少必需标题的摘要必须拒绝')
  assert.throws(
    () => service.parseSummary(Array.from({ length: 11 }, () => 'x').join('\n')),
    RangeError,
    '解析超过 10 行的摘要必须拒绝',
  )

  /* ---------------- 证据图：去重 + 悬空边拒绝 ---------------- */
  const withEvidence = service.addEvidence(runState, {
    nodes: [{ id: 'GENE:TNF' }, { id: 'GENE:TNF' }, { id: 'DISEASE:UC' }],
    edges: [{ from: 'GENE:TNF', to: 'DISEASE:UC', relation: 'ASSOCIATED_WITH' }],
  })
  assert.equal(withEvidence.evidence.nodes.length, 2, '相同节点 ID 必须去重')
  assert.equal(withEvidence.evidence.edges.length, 1, '合法边必须记录')
  assert.equal(runState.evidence.nodes.length, 0, 'addEvidence 不得原地修改输入状态')
  assert.throws(
    () => service.addEvidence(withEvidence, { edges: [{ from: 'GENE:TNF', to: 'GENE:IL6', relation: 'ASSOCIATED_WITH' }] }),
    TypeError,
    '引用未知节点的边必须拒绝',
  )

  /* ---------------- 保留原生 Agent：公共 agents.create 必须可用并返回完整驱动接口 ---------------- */
  assert.equal(typeof ctx.agents?.create, 'function', '宿主必须提供公共 ctx.agents.create')
  assert.equal(typeof ctx.agents?.resume, 'function', '宿主必须提供公共 ctx.agents.resume')

  const sessionId = randomUUID()
  let handle
  try {
    handle = await ctx.agents.create({ sessionId, meta: { cwd: process.cwd() } })
  } catch (error) {
    assert.fail(`保留原生 agent-loop 时 ctx.agents.create 必须成功: ${error && error.message}`)
  }
  assert.ok(handle && handle.agent, '公共 agents.create 必须返回 {agent, dispose}')
  try {
    for (const method of ['send', 'followup', 'steer', 'inject', 'cancel', 'whenIdle', 'runMaintenance']) {
      assert.equal(typeof handle.agent[method], 'function', `原生 Agent 缺少驱动方法 ${method}`)
    }
    assert.equal(handle.agent.session?.id, sessionId, '原生 Agent 必须持有真实会话')
    assert.equal(typeof handle.agent.session?.header?.cwd, 'string', '真实会话必须带工作目录')
  } finally {
    await handle.dispose()
  }
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration', 'integrationCheck 必须运行在 orchestration 角色')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `插件必须注册服务 ${SERVICE_NAME}`)
  assert.equal(typeof service.createState, 'function', '集成阶段需要真实 createState 服务')
  assert.equal(typeof service.applyToAgent, 'function', '集成阶段需要 applyToAgent(agent, state) 注入真实原生 Agent')

  const steps = ['广度检索知识库', '深度追踪证据', '筛选并汇总候选试验']
  let state
  const result = await runTask({
    prompt: '更新溃疡性结肠炎系统综述，识别应新增的随机对照试验。',
    responses: ['已按计划完成检索与证据汇总。'],
    before: async (agent) => {
      assert.ok(agent && agent.session, 'before 必须收到真实原生 Agent')
      state = service.createState({
        query: '更新溃疡性结肠炎系统综述并识别新增 RCT',
        steps,
      })
      assert.equal(state.plan.length, 3, '任务输入必须生成三步计划')
      assert.deepEqual(
        state.plan.map((step) => step.status),
        ['pending', 'pending', 'pending'],
        '任务开始时计划必须全部待办',
      )
      assert.equal(state.budget.total, 24, '任务账本必须从默认预算开始')
      await service.applyToAgent(agent, state)
    },
    after: (agent, { requests, events } = {}) => {
      assert.ok(Array.isArray(requests) && requests.length > 0, '必须产生真实模型请求')
      assert.ok(Array.isArray(events) && events.length > 0, '必须产生真实会话事件')
      assert.equal(typeof agent.session?.header?.cwd, 'string', '原生会话必须保留真实工作目录')
      for (const method of ['send', 'followup', 'steer', 'inject', 'cancel', 'whenIdle', 'runMaintenance']) {
        assert.equal(typeof agent[method], 'function', `任务中的原生 Agent 缺少驱动方法 ${method}`)
      }

      const text = requestText(requests[0])
      for (const step of steps) {
        assert.equal(
          occurrences(text, step),
          1,
          `applyToAgent 注入的计划步骤“${step}”必须在首个请求正文中恰好出现一次`,
        )
      }
      assert.match(text, /1\. \[ \] 广度检索知识库/, '首个请求必须包含第 1 步待办标记')
      assert.match(text, /2\. \[ \] 深度追踪证据/, '首个请求必须包含第 2 步待办标记')
      assert.match(text, /3\. \[ \] 筛选并汇总候选试验/, '首个请求必须包含第 3 步待办标记')
      assert.match(text, /Progress: 0\/3 done, 0 failed\./, '首个请求必须包含编排进度')
      assert.equal(
        (text.match(/Search budget remaining: \d+ actions/g) || []).length,
        1,
        '预算行在单个请求正文中只能出现一次（不得重复注入）',
      )
    },
  })

  assert.ok(state, 'before 阶段必须实际创建编排状态')
  assert.equal(state.plan.length, 3, '集成阶段状态必须保留三步计划')
  assert.ok(result.requests.length >= 1, 'runTask 必须返回真实请求记录')
}