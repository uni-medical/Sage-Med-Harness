// LOCKED: false
/**
 * 独立验收：真实安装的 hetmedOrchestrator 扩展。
 * 论文依据：HetMedAgent Algorithm 1（L(C)/D(C) -> φ -> 并行专家 -> 证据装配 -> 推理；
 * 有界历史 H(C)）。本文件不导入旧源码纯函数，不复制自测，只通过当前 DSH ctx 的真实服务驱动。
 * 关键控制流要求：编排不能只是可手工调用的服务；真实 Agent 回合必须由宿主执行激活/派发/
 * 证据装配，并把结果送入模型实际请求。若实现改为替换 AgentFactory，也必须满足本文件的真实回合断言。
 */

const normalize = (value) => (Array.isArray(value) ? value : [])
  .filter((item) => typeof item === 'string' && item.trim() !== '')
  .map((item) => item.trim().toLowerCase())

/** 论文 φ 的独立判定：模态有交集，且专家无任务绑定或任务有交集。 */
const activeFor = (registry, modalities, tasks) => {
  const mods = new Set(normalize(modalities))
  const wanted = new Set(normalize(tasks))
  return registry
    .filter((specialist) => specialist.modalities.some((modality) => mods.has(modality)))
    .filter((specialist) => specialist.tasks.length === 0 || specialist.tasks.some((task) => wanted.has(task)))
    .map((specialist) => specialist.id)
    .sort()
}

/** 只读取单个请求的文本块，避免递归 JSON 搜索把元数据误判为模型可见上下文。 */
const requestText = (request) => (request && Array.isArray(request.messages) ? request.messages : [])
  .flatMap((message) => {
    if (typeof message.content === 'string') return [message.content]
    if (!Array.isArray(message.content)) return []
    return message.content.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text)
  })
  .join('\n')

const promptContext = async (ctx, assert, expectedNames) => {
  const assembled = await ctx.systemPrompt.assemble({})
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : []
  const entry = contexts.find((item) => item.name === 'hetmedOrchestrator.state')
  assert.ok(entry, '真实 prompt 组装中缺少 hetmedOrchestrator.state；实际 context: ' + contexts.map((item) => item.name).join(', '))
  const text = typeof entry.text === 'function' ? entry.text() : String(entry.text ?? '')
  for (const name of expectedNames) assert.ok(text.includes(name), '编排上下文没有反映服务状态：缺少 ' + name)
  return text
}

export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'orchestration', '本 Entry 必须以 orchestration 角色安装')

  const service = ctx.reflect.get('hetmedOrchestrator')
  assert.ok(service && typeof service === 'object', '真实 Profile 中没有 hetmedOrchestrator 服务')
  for (const method of ['selectActiveSpecialists', 'buildDispatchPlan', 'assembleEvidenceInput', 'orchestrate', 'getState']) {
    assert.equal(typeof service[method], 'function', 'hetmedOrchestrator 缺少真实方法 ' + method)
  }
  assert.ok(service.history && typeof service.history.list === 'function' && typeof service.history.size === 'function', 'hetmedOrchestrator 缺少有界历史 H(C)')

  const registry = service.specialists
  assert.ok(Array.isArray(registry) && registry.length >= 2,
    '安装默认配置暴露了 ' + (Array.isArray(registry) ? registry.length : '非数组') + ' 个专家；入口没有 install 配置，因此插件必须以论文 L(C) 为基础自带可用注册表，否则 φ/派发/证据全部为空')
  for (const specialist of registry) {
    assert.equal(typeof specialist.id, 'string', '专家 id 必须是字符串')
    assert.ok(Array.isArray(specialist.modalities) && specialist.modalities.length > 0, '专家 ' + specialist.id + ' 缺少模态')
    assert.ok(Array.isArray(specialist.tasks), '专家 ' + specialist.id + ' 缺少任务数组')
    assert.ok(specialist.modalities.every((modality) => typeof modality === 'string' && modality === modality.toLowerCase() && modality === modality.trim()),
      '专家 ' + specialist.id + ' 的模态必须已规范化')
  }
  assert.equal(new Set(registry.map((specialist) => specialist.id)).size, registry.length, '专家 id 不能重复')

  const modalities = [...new Set(registry.flatMap((specialist) => specialist.modalities))].sort()
  assert.ok(modalities.length >= 2, '论文 L(C) 至少需要两个可区分模态；当前: ' + modalities.join(', '))
  const taskBound = registry.find((specialist) => specialist.tasks.length > 0)
  assert.ok(taskBound, '默认注册表没有任务绑定专家，D(C) 的任务关键词/显式任务绑定无法被真实服务验证')
  const tasks = [...new Set(registry.flatMap((specialist) => specialist.tasks))].sort()

  // 1) φ：模态与任务双条件，输入变化必须改变激活集合。
  const allActive = activeFor(registry, modalities, tasks)
  assert.deepEqual(service.selectActiveSpecialists(modalities, tasks), allActive, 'φ 未按论文规则激活专家')
  assert.deepEqual(service.selectActiveSpecialists(modalities, []), registry.filter((specialist) => specialist.tasks.length === 0).map((specialist) => specialist.id).sort(),
    '空任务集不应激活有任务绑定的专家')
  assert.deepEqual(service.selectActiveSpecialists([], tasks), [], '无可用模态时不能激活专家')
  assert.deepEqual(service.selectActiveSpecialists(['__unknown_modality__'], tasks), [], '未知模态不能激活专家')
  assert.deepEqual(service.selectActiveSpecialists(taskBound.modalities, [taskBound.tasks[0]]), activeFor(registry, taskBound.modalities, [taskBound.tasks[0]]),
    '任务绑定的正向情形不符合 φ')
  assert.ok(activeFor(registry, taskBound.modalities, [taskBound.tasks[0]]).includes(taskBound.id), '任务匹配时任务绑定专家必须激活')
  assert.ok(!activeFor(registry, taskBound.modalities, ['__different_task__']).includes(taskBound.id), '任务不匹配时任务绑定专家必须不激活')
  assert.deepEqual(service.selectActiveSpecialists([modalities[0].toUpperCase() + '  '], tasks), service.selectActiveSpecialists([modalities[0]], tasks),
    '模态规范化后同一输入必须得到同一激活集合')

  let modalitySensitive = null
  for (const modality of modalities) {
    const single = activeFor(registry, [modality], tasks)
    if (JSON.stringify(single) !== JSON.stringify(allActive)) { modalitySensitive = {modality, active: single}; break }
  }
  assert.ok(modalitySensitive, '注册表无法体现模态敏感激活：每个专家覆盖全部模态，φ 的 L(C) 维度不可核验')
  assert.deepEqual(service.selectActiveSpecialists([modalitySensitive.modality], tasks), modalitySensitive.active, '单一模态激活集合不符合论文 φ')

  // 2) 真实 prompt 上下文：初始状态可见，且由服务状态驱动。
  const initialText = await promptContext(ctx, assert, ['## HetMedAgent Orchestration State', 'Registered specialists:', 'Last activated specialists: (none)'])
  for (const specialist of registry) assert.ok(initialText.includes(specialist.id), '初始编排上下文缺少注册专家 ' + specialist.id)

  // 3) 结构化派发输入包与确定性计划。
  const patientContext = '62-year-old man with exertional chest pain; LVEF 35%.'
  const modalityData = Object.fromEntries(modalities.map((modality, index) => [modality, modality + ': report ' + (index + 1)]))
  const plan = service.buildDispatchPlan({availableModalities: modalities, tasks, patientContext, modalityData})
  assert.deepEqual(plan.map((item) => item.agent), allActive, '派发计划的专家集合必须等于 φ 激活集合')
  for (const item of plan) {
    const specialist = registry.find((entry) => entry.id === item.agent)
    assert.equal(item.patientContext, patientContext, '每个激活专家都必须收到患者上下文')
    assert.deepEqual(item.tasks, specialist.tasks.length ? tasks.filter((task) => specialist.tasks.includes(task)) : tasks,
      '专家输入包的任务子集不正确: ' + item.agent)
    assert.deepEqual(item.modalities, specialist.modalities.filter((modality) => modalities.includes(modality)), '专家输入包的模态引用不正确: ' + item.agent)
    for (const reference of item.modalityRefs) {
      assert.equal(reference.reference, modalityData[reference.modality], '模态数据引用没有携带实际数据: ' + item.agent + '/' + reference.modality)
    }
  }
  assert.deepEqual(service.buildDispatchPlan({availableModalities: modalities, tasks, patientContext, modalityData}), plan, '同一输入的派发计划必须确定')
  assert.deepEqual(service.buildDispatchPlan({availableModalities: [], tasks, patientContext, modalityData: {}}), [], '无可用模态时派发计划必须为空')

  // 4) 真实并行派发：并发重叠、默认重试、失败降级。
  assert.ok(allActive.length >= 2, '至少需要两个激活专家才能验证并行派发；当前 ' + allActive.length)
  const retryAgent = allActive[0]
  const failAgent = allActive[1]
  const attempts = new Map()
  let inFlight = 0
  let maxInFlight = 0
  const runner = async (item) => {
    const attempt = (attempts.get(item.agent) || 0) + 1
    attempts.set(item.agent, attempt)
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      await new Promise((resolve) => setTimeout(resolve, 15))
      if (item.agent === retryAgent && attempt === 1) throw new Error('transient specialist transport error')
      if (item.agent === failAgent) throw new Error('specialist endpoint unavailable')
      return {findings: 'finding from ' + item.agent, confidence: 0.8, weight: 0.3}
    } finally {
      inFlight -= 1
    }
  }
  const first = await service.orchestrate({availableModalities: modalities, tasks, patientContext, modalityData, runner})
  assert.deepEqual(first.plan.map((item) => item.agent), allActive, 'orchestrate 的 plan 必须由同一 φ 激活集合生成')
  assert.ok(maxInFlight >= 2, '专家没有并行派发：最大并发 ' + maxInFlight)
  assert.equal(attempts.get(retryAgent), 2, '默认重试策略下瞬时失败专家必须被重试一次')
  assert.equal(attempts.get(failAgent), 2, '最终失败专家必须按默认重试策略尝试两次')
  assert.deepEqual(first.results.map((result) => result.agent), allActive.filter((agent) => agent !== failAgent), '成功结果必须保持计划顺序且排除降级专家')
  const failure = first.errors.find((error) => error.agent === failAgent)
  assert.ok(failure && /unavailable/.test(failure.error), '失败专家必须留下真实降级记录')
  assert.match(first.evidence, /## Specialist Evidence/, '证据装配缺少论文推理输入段')
  assert.ok(first.evidence.includes('agent: ' + retryAgent), '证据装配缺少重试成功的专家')
  assert.match(first.evidence, new RegExp('agent: ' + retryAgent + ' \\| confidence: 0\\.8 \\| weight: 0\\.3 \\| findings: finding from ' + retryAgent))
  assert.ok(!first.evidence.includes('agent: ' + failAgent), '降级专家不能进入证据输入')

  const state = service.getState()
  assert.deepEqual(state.lastPlan, first.plan, '服务状态必须记录真实激活计划')
  assert.deepEqual(state.lastErrors.map((error) => error.agent), [failAgent], '服务状态必须记录降级专家')
  assert.equal(state.lastEvidence, first.evidence, '服务状态必须与真实证据一致')
  const history = service.history.list()
  assert.ok(history.length >= 2, '历史 H(C) 必须记录 plan 与 collect')
  assert.deepEqual(history[history.length - 2].agents, allActive, '历史 plan 记录不正确')
  assert.deepEqual(history[history.length - 1].failed, [failAgent], '历史 collect 失败记录不正确')
  assert.ok(history[history.length - 1].ok.includes(retryAgent), '历史 collect 成功记录不正确')

  // 5) 证据装配的确定性。
  const stableRunner = async (item) => ({findings: 'stable ' + item.agent, confidence: 0.5, weight: 0.1})
  const cleanOne = await service.orchestrate({availableModalities: modalities, tasks, patientContext, modalityData, runner: stableRunner})
  const cleanTwo = await service.orchestrate({availableModalities: modalities, tasks, patientContext, modalityData, runner: stableRunner})
  assert.deepEqual(cleanOne.plan, cleanTwo.plan, '同一输入的派发计划必须稳定')
  assert.equal(cleanOne.evidence, cleanTwo.evidence, '同一专家输出的证据装配必须字节级确定')
  assert.ok(cleanOne.evidence.includes('agent: ' + allActive[0]), '证据装配缺少稳定专家输出')

  // 6) 空激活边界：不能调用专家 runner，证据必须说明无专家证据。
  let emptyRunnerCalls = 0
  const empty = await service.orchestrate({availableModalities: ['__unknown_modality__'], tasks, patientContext, modalityData: {}, runner: async () => { emptyRunnerCalls += 1; return {findings: 'should not run'} }})
  assert.deepEqual(empty.plan, [], '未知模态必须产生空计划')
  assert.equal(emptyRunnerCalls, 0, '空激活时不得调用专家 runner')
  assert.match(empty.evidence, /\(no specialist evidence available\)/, '空激活证据必须明确降级')

  // 7) 无 runner 的非法调用必须拒绝，而不是静默成功。
  await assert.rejects(() => service.orchestrate({availableModalities: modalities, tasks, patientContext, modalityData}), /runner/i, '缺少真实专家 runner 时必须拒绝')

  // 8) 有界历史 H(C)：超过窗口必须淘汰旧条目。
  const limit = service.history.limit
  assert.ok(Number.isInteger(limit) && limit > 0 && limit <= 100, '交互历史必须是小的有界窗口，实际 limit=' + limit)
  const runs = Math.ceil(limit / 2) + 2
  for (let index = 0; index < runs; index += 1) {
    await service.orchestrate({availableModalities: [modalities[0]], tasks: [], patientContext, modalityData: {[modalities[0]]: 'history'}, runner: async () => ({findings: 'history', confidence: 0.5})})
  }
  assert.equal(service.history.size(), limit, '历史窗口未被限制在 ' + limit + '，实际 ' + service.history.size())
  assert.equal(service.history.list().length, limit, '历史 list 长度必须等于窗口上限')

  // 9) prompt 上下文必须随真实服务状态变化。
  const lastActivated = service.getState().lastPlan.map((item) => item.agent).join(', ') || '(none)'
  const finalText = await promptContext(ctx, assert, ['Last activated specialists: ' + lastActivated, 'Interaction history entries: ' + limit])
  assert.notEqual(finalText, initialText, '编排状态变化后真实 prompt 上下文必须变化')
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'orchestration', '集成阶段必须以 orchestration 角色运行')
  const service = ctx.reflect.get('hetmedOrchestrator')
  assert.ok(service && Array.isArray(service.specialists) && service.specialists.length >= 2, '真实 Profile 中没有可用专家注册表')

  const registry = service.specialists
  const modalities = [...new Set(registry.flatMap((specialist) => specialist.modalities))].sort()
  const tasks = [...new Set(registry.flatMap((specialist) => specialist.tasks))].sort()
  const task = tasks[0]
  assert.ok(task, '集成任务需要至少一个显式任务绑定')
  const expectedA = activeFor(registry, modalities, tasks)
  assert.ok(expectedA.length >= 2, '集成任务需要至少两个激活专家，实际 ' + expectedA.length)

  // 选择一个与全量情形不同的输入，验证真实回合成败取决于病例输入而非静态状态。
  let caseB = null
  for (const modality of modalities) {
    for (const candidate of tasks) {
      const expected = activeFor(registry, [modality], [candidate])
      if (JSON.stringify(expected) !== JSON.stringify(expectedA)) { caseB = {modality, task: candidate, expected}; break }
    }
    if (caseB) break
  }
  assert.ok(caseB, '注册表无法展示输入敏感的激活差异，集成验收不能只跑单一静态病例')

  const patientContext = '62-year-old man with exertional chest pain and reduced ejection fraction.'
  const dataFor = (list) => Object.fromEntries(list.map((modality, index) => [modality, modality + ': EF 35%, ST depression V4-V6, index ' + index]))
  const promptFor = (list, wantedTasks) => [
    'Cardiology consultation for risk stratification.',
    'AVAILABLE_MODALITIES: ' + list.join(', '),
    'TASKS: ' + wantedTasks.join(', '),
    'PATIENT_CONTEXT: ' + patientContext,
    ...list.map((modality) => 'MODALITY_DATA ' + modality + ': ' + dataFor(list)[modality]),
  ].join('\n')
  const responsesFor = (tag) => Array.from({length: 16}, (_, index) => tag + ' specialist finding ' + (index + 1) + ': ' + patientContext + ' observation ' + (index + 1))

  // 阶段 A：全量模态 + 全部任务。检查不调用 service.orchestrate，宿主必须在真实回合内完成编排。
  const beforeA = service.history.size()
  const promptA = promptFor(modalities, tasks)
  const resultA = await runTask({prompt: promptA, responses: responsesFor('case-A')})
  const planA = service.getState().lastPlan
  assert.ok(Array.isArray(planA) && planA.length > 0,
    '真实 Agent 回合没有执行编排：lastPlan 为空。编排必须是宿主执行入口，不能只靠检查侧手工调用服务；病例：' + promptA)
  assert.deepEqual(planA.map((item) => item.agent), expectedA, '真实回合的 φ 激活集合与输入病例不一致')
  assert.ok(service.history.size() >= beforeA + 2, '真实回合没有写入历史 H(C)（plan/collect），说明机制未在宿主内执行')
  assert.ok(resultA.requests.length >= expectedA.length + 1,
    '实际模型请求数 ' + resultA.requests.length + ' 不足以覆盖 ' + expectedA.length + ' 个激活专家加推理请求；专家必须作为真实模型驱动的 Agent 执行，不能是空壳服务')
  const finalTextA = requestText(resultA.requests[resultA.requests.length - 1])
  assert.ok(finalTextA.includes('## Specialist Evidence'), '模型最终请求中没有装配后的专家证据；实际最后请求长度 ' + finalTextA.length)
  for (const agent of expectedA) {
    assert.ok(finalTextA.includes('agent: ' + agent), '最终模型请求缺少激活专家证据: ' + agent)
    const line = finalTextA.split('\n').find((item) => item.includes('agent: ' + agent) && item.includes('findings:'))
    assert.ok(line, '专家证据行缺少 findings: ' + agent)
    assert.match(line, /findings: .*case-A specialist finding \d+/, '专家证据没有携带真实模型产生的 findings: ' + agent)
  }
  const caseHitsA = resultA.requests.slice(0, -1).map(requestText).filter((text) => text.includes('exertional chest pain')).length
  assert.ok(caseHitsA >= expectedA.length, '只有 ' + caseHitsA + ' 个真实模型请求携带患者上下文；每个激活专家都必须收到患者上下文子集')

  // 阶段 B：不同模态/任务输入必须改变真实激活与证据，而不是复用阶段 A 的状态。
  const beforeB = service.history.size()
  const promptB = promptFor([caseB.modality], [caseB.task])
  const resultB = await runTask({prompt: promptB, responses: responsesFor('case-B')})
  const planB = service.getState().lastPlan
  assert.deepEqual(planB.map((item) => item.agent), caseB.expected, '第二个真实病例的 φ 激活集合不正确')
  assert.notDeepEqual(planB.map((item) => item.agent), planA.map((item) => item.agent), '不同病例得到了相同激活集合，机制对输入不敏感')
  assert.ok(service.history.size() >= beforeB + 2, '第二个真实回合没有写入历史 H(C)')
  assert.ok(resultB.requests.length >= caseB.expected.length + 1, '第二个病例的专家没有被真实模型驱动执行')
  const finalTextB = requestText(resultB.requests[resultB.requests.length - 1])
  for (const agent of caseB.expected) assert.ok(finalTextB.includes('agent: ' + agent), '第二个病例的模型请求缺少专家证据: ' + agent)
  for (const agent of expectedA.filter((item) => !caseB.expected.includes(item))) {
    assert.ok(!finalTextB.includes('agent: ' + agent), '第二个病例复用了前一阶段的专家证据: ' + agent)
  }
}