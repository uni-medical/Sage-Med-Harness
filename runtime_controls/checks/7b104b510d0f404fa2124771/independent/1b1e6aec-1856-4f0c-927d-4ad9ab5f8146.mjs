// LOCKED: false
// 独立宿主行为验收：反馈驱动的条件化技能演化机制（evaluationFeedback）。
// 数据来源：论文 Fig.1 / Algorithm 1-2 与 Entry 能力说明；不导入插件源码或自带测试。
// 算法：在真实 DSH ctx 上调用已注册服务，并用真实 Session 事件与真实 Agent 回合驱动机制。

const SERVICE = 'drugharnessSkillEvolution'

function modelVisibleText(request) {
  // 只读取所选请求 messages[].content 中的文本块，避免把来源元数据当成注入内容。
  const messages = Array.isArray(request?.messages) ? request.messages : []
  return messages
    .map(message => (Array.isArray(message?.content) ? message.content : []))
    .flat()
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function countOccurrences(text, needle) {
  if (!needle) return 0
  let count = 0
  let index = text.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = text.indexOf(needle, index + needle.length)
  }
  return count
}

function getService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', '插件必须通过 ctx.provide 注册 ' + SERVICE)
  for (const method of [
    'recordExperience',
    'setBatchSize',
    'runInduction',
    'recordFeedback',
    'snapshot',
    'getActiveVersion',
    'getExperiences',
    'getHistory',
    'getInsights',
    'getVersions',
  ]) {
    assert.equal(typeof service[method], 'function', '服务必须暴露 ' + method)
  }
  return service
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(entryId, 'runtimeCheck 需要真实 entryId')
  assert.equal(role, 'evaluationFeedback', '此 Entry 声明 evaluationFeedback 角色')
  assert.equal(typeof ctx.sessions?.create, 'function', '真实 ctx 必须提供 ctx.sessions.create')

  const service = getService(ctx, assert)
  const snap0 = service.snapshot()
  const beforeExperiences = snap0.experiences.length

  // --- 真实 Session 事件必须自动累积为经验（事件计数按实际事件核对） ---
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, '必须创建真实 Session')
  const appended = session.append([
    ['turn/start', {turn: 0}],
    ['step/start', {turn: 0, step: 0}],
    ['step/end', {turn: 0, step: 0}],
    ['step/start', {turn: 0, step: 1}],
    ['step/end', {turn: 0, step: 1}],
    ['turn/end', {turn: 0, reason: {kind: 'completed'}}],
  ])
  assert.equal(appended.length, 6, '六条原生事件必须全部写入真实 Session')

  const experiences = service.getExperiences()
  assert.equal(experiences.length, beforeExperiences + 1, '一个真实 turn 必须恰好生成一条经验记录')
  const recorded = experiences[experiences.length - 1]
  assert.equal(recorded.taskId, session.id, '经验必须绑定真实 Session id')
  const rememberedStepEnds = appended.filter(event => event.type === 'step/end')
  assert.equal(rememberedStepEnds.length, 2, '用例自身必须包含两个 step/end 事件')
  assert.equal(recorded.steps.length, rememberedStepEnds.length, '经验步数必须等于真实 step/end 事件数')
  assert.deepEqual(recorded.steps[0].observation, {turn: 0, step: 0}, '第一步必须保存真实 step/end 负载')
  assert.deepEqual(recorded.steps[1].observation, {turn: 0, step: 1}, '第二步必须保存真实 step/end 负载')
  const endEvent = appended[appended.length - 1]
  assert.deepEqual(recorded.deliverable, endEvent.data, '交付物必须来自真实 turn/end 事件')

  // --- 边界：非法批次大小与非法反馈必须被拒绝 ---
  assert.throws(() => service.setBatchSize(0), /batchSize/, 'batchSize=0 必须被拒绝')
  assert.throws(() => service.setBatchSize(1.5), /batchSize/, '非整数 batchSize 必须被拒绝')
  assert.throws(() => service.recordFeedback(null), /feedback/, '空反馈必须被拒绝')
  assert.throws(() => service.recordFeedback({taskId: ''}), /taskId/, '缺少 taskId 的反馈必须被拒绝')

  // --- 归纳：必须按批次取样并产出条件化假设 ---
  service.setBatchSize(4)
  assert.equal(service.snapshot().batchSize, 4, 'batchSize 配置必须生效')
  service.recordExperience({taskId: 't1', objective: 'screening', steps: [{action: 'validate', observation: 'ok'}]})
  service.recordExperience({taskId: 't2', objective: 'screening', steps: [{action: 'validate', observation: 'ok'}]})

  const deferredOnce = service.runInduction({knownSources: ['unrelated-source']})
  assert.ok(deferredOnce.hypothesis, '复现动作必须归纳出条件化假设')
  assert.equal(deferredOnce.hypothesis.recommendedAction, 'validate', '假设必须指向复现的推荐动作')
  assert.ok(deferredOnce.hypothesis.condition.trim().length > 0, '假设必须带可观察条件')
  assert.notEqual(deferredOnce.hypothesis.currentAction, deferredOnce.hypothesis.recommendedAction, '假设必须包含真实动作差异')
  assert.ok(deferredOnce.hypothesis.sources.includes('t1') && deferredOnce.hypothesis.sources.includes('t2'), '假设来源必须引用批次任务')
  assert.ok(Array.isArray(deferredOnce.hypothesis.unknowns), '假设必须保留未解决问题字段')
  assert.equal(deferredOnce.review.decision, 'defer', '来源未核实时必须 defer')
  assert.equal(service.getActiveVersion(), null, 'defer 不得登记活动版本')
  assert.equal(service.getVersions().length, 0, 'defer 不得产生可绑定版本')

  const snapDeferred = service.snapshot()
  assert.equal(snapDeferred.counters.deferredCount, 1, 'defer 计数必须为 1')
  assert.equal(snapDeferred.counters.admittedCount, 0, '尚未 admit')
  const deferredHistory = service.getHistory().at(-1)
  assert.equal(deferredHistory.decision, 'defer', 'defer 评审记录必须写入历史')
  const sourceCheck = deferredHistory.checks.find(check => check.name === 'source-verification')
  assert.ok(sourceCheck && sourceCheck.ok === false, 'defer 证据必须记录来源核查失败')
  assert.ok(Array.isArray(deferredHistory.unresolved), '评审记录必须保留未解决问题列表')
  assert.ok(
    service.getInsights().some(insight => insight.action === 'validate' && insight.decision === 'defer'),
    'defer 决策必须写回洞察',
  )

  const admitted = service.runInduction({knownSources: [session.id, 't1', 't2']})
  assert.ok(admitted.hypothesis, '已核实来源仍应给出候选')
  assert.equal(admitted.review.decision, 'admit', '全部来源可核实且条件可观察时必须 admit')
  for (const name of ['source-verification', 'condition-observable', 'action-executable']) {
    const check = admitted.review.checks.find(item => item.name === name)
    assert.ok(check, '评审必须执行 ' + name + ' 检查')
    assert.equal(check.ok, true, name + ' 检查必须通过')
  }
  assert.equal(admitted.candidate.version, 1, '首个候选版本必须为 1')
  assert.equal(admitted.candidate.parentId, null, '首版没有父版本')
  assert.equal(admitted.candidate.admitted, true, 'admit 后候选必须标记为准入')
  assert.match(admitted.candidate.intendedChange, /validate/, '候选必须保留预期动作差异')
  assert.deepEqual(admitted.candidate.sources, ['t1', 't2'], '支持来源必须只含贡献该复现动作的任务，不得把无关事件任务算作支持')
  const active = service.getActiveVersion()
  assert.ok(active && active.id === admitted.candidate.id, 'admit 必须把候选登记为活动版本')
  assert.equal(service.getVersions().length, 1, 'admit 必须恰好登记一个可绑定版本')
  assert.equal(service.snapshot().counters.admittedCount, 1, 'admit 计数必须为 1')

  const covered = service.runInduction({knownSources: [session.id, 't1', 't2']})
  assert.equal(covered.hypothesis, null, '已被准入技能覆盖的动作不得重复产出候选')
  assert.equal(service.getVersions().length, 1, '覆盖检查不得新增版本')

  // --- 定向试验是确定性断言：失败必须 defer 且保留原活动版本 ---
  service.recordExperience({taskId: 't3', objective: 'screening', steps: [{action: 'screen', observation: 'evidence-ready'}]})
  service.recordExperience({taskId: 't4', objective: 'screening', steps: [{action: 'screen', observation: 'evidence-ready'}]})
  const trialDeferred = service.runInduction({
    knownSources: [session.id, 't1', 't2', 't3', 't4'],
    trial: {run: () => ({ok: false, detail: 'deterministic assertion failed'})},
  })
  assert.ok(trialDeferred.hypothesis, '未覆盖动作必须继续产出候选')
  assert.equal(trialDeferred.hypothesis.recommendedAction, 'screen', '批次末尾复现动作必须被选中')
  assert.equal(trialDeferred.review.decision, 'defer', '定向试验失败必须 defer')
  const trialCheck = trialDeferred.review.checks.find(check => check.name === 'targeted-trial')
  assert.ok(trialCheck && trialCheck.ok === false, '评审证据必须记录试验失败')
  assert.equal(service.getActiveVersion().id, active.id, 'defer 必须保留原活动版本')
  assert.equal(service.getVersions().length, 1, 'defer 不得新增可绑定版本')
  assert.equal(service.snapshot().counters.deferredCount, 2, 'defer 计数必须为 2')

  // --- 批次取样必须只取最近 batchSize 条经验 ---
  service.setBatchSize(2)
  service.recordExperience({taskId: 't5', objective: 'noise', steps: [{action: 'noise-a', observation: 'n'}]})
  service.recordExperience({taskId: 't6', objective: 'noise', steps: [{action: 'noise-a', observation: 'n'}]})
  service.recordExperience({taskId: 't7', objective: 'sample', steps: [{action: 'sample-a', observation: 's'}]})
  service.recordExperience({taskId: 't8', objective: 'sample', steps: [{action: 'sample-a', observation: 's'}]})
  // 只有 t7/t8 被取样时来源才恰好可核实；若错误地取到 t5/t6，来源会含 t5/t6，从而无法通过来源核实。
  const sampled = service.runInduction({knownSources: ['t7', 't8']})
  assert.ok(sampled.hypothesis, '最近两条经验必须支撑候选')
  assert.equal(sampled.hypothesis.recommendedAction, 'sample-a', '批次取样必须只使用最近 batchSize 条经验')
  assert.deepEqual(sampled.hypothesis.sources, ['t7', 't8'], '取样来源必须只含最近两个贡献任务')
  assert.equal(sampled.review.decision, 'admit', '最近两条经验来源可核实时必须 admit')
  const sampledVersion = service.getActiveVersion()
  assert.equal(sampledVersion.id, sampled.candidate.id, '取样轮 admit 必须登记新版本')
  assert.equal(sampledVersion.version, 2, '第二版版本号必须递增')
  assert.equal(sampledVersion.parentId, active.id, '第二版必须保留父版本链接')
  assert.equal(service.getVersions().length, 2, '取样轮必须恰好新增一个可绑定版本')
  assert.equal(service.snapshot().counters.admittedCount, 2, '第二轮 admit 计数必须为 2')

  // --- 后续任务反馈必须写回洞察、历史与经验库 ---
  service.recordExperience({taskId: 'feedback-1', objective: 'feedback target', steps: [{action: 'deliver', observation: 'done'}]})
  const feedback = service.recordFeedback({taskId: 'feedback-1', outcome: {accepted: false}, note: 'readback mismatch'})
  assert.equal(feedback.taskId, 'feedback-1', 'recordFeedback 必须返回归属任务的反馈记录')
  assert.ok(
    service.getInsights().some(insight => insight.action === 'outcome-feedback'),
    '后续反馈必须写回洞察',
  )
  const feedbackExperience = service.getExperiences().find(
    experience => experience.taskId === 'feedback-1' && experience.feedback !== null && experience.feedback !== undefined,
  )
  assert.ok(feedbackExperience, '后续反馈必须写回对应任务的经验记录，供下一轮归纳取样')
  const recordedOutcome = feedbackExperience.feedback.outcome ?? feedbackExperience.feedback
  assert.equal(recordedOutcome.accepted, false, '经验记录必须保留反馈结果')
  assert.ok(
    service.getHistory().some(item => item.taskId === 'feedback-1' || item.feedback?.taskId === 'feedback-1'),
    '后续反馈必须写回历史',
  )

  return {
    entryId,
    experiencesAfterEvents: experiences.length,
    activeVersionId: service.getActiveVersion().id,
    decisions: service.snapshot().counters,
  }
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(entryId, 'integrationCheck 需要真实 entryId')
  assert.equal(role, 'evaluationFeedback', '此 Entry 声明 evaluationFeedback 角色')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask')

  const service = getService(ctx, assert)
  const beforeCount = service.getExperiences().length
  const sessionIds = []

  // 阶段 1：真实 Agent 回合的事件必须进入经验库，且任务正文不被重复注入。
  const first = await runTask({
    prompt: '读取参考分子的亲和力记录，并说明所用证据来源。',
    responses: ['已读取参考记录并标注来源。'],
    after: (agent, {events}) => {
      const stepEnds = events.filter(event => event.type === 'step/end')
      const turnEnd = events.findLast(event => event.type === 'turn/end')
      assert.ok(stepEnds.length >= 1, '真实回合必须产生 step/end 事件')
      assert.ok(turnEnd, '真实回合必须产生 turn/end 事件')
      const records = service.getExperiences().filter(experience => experience.taskId === agent.id)
      assert.equal(records.length, 1, '一个真实 Agent 回合必须恰好写入一条经验')
      assert.equal(records[0].steps.length, stepEnds.length, '经验步数必须等于真实 step/end 事件数')
      assert.deepEqual(records[0].deliverable, turnEnd.data, '经验交付物必须来自真实 turn/end')
      sessionIds.push(agent.id)
    },
  })
  const firstText = modelVisibleText(first.requests[0])
  assert.equal(
    countOccurrences(firstText, '读取参考分子的亲和力记录，并说明所用证据来源。'),
    1,
    '首个真实请求的正文必须恰好包含一次任务输入',
  )

  // 阶段 2：第二个真实回合累积经验，归纳必须把真实轨迹转成可准入版本。
  const second = await runTask({
    prompt: '复核结构匹配结果并给出一句结论。',
    responses: ['结构匹配复核完成。'],
    after: (agent, {events}) => {
      assert.ok(events.some(event => event.type === 'turn/start') && events.some(event => event.type === 'turn/end'), '必须完成真实回合')
      const records = service.getExperiences().filter(experience => experience.taskId === agent.id)
      assert.equal(records.length, 1, '第二个真实回合必须恰好写入一条经验')
      sessionIds.push(agent.id)
    },
  })
  assert.equal(service.getExperiences().length, beforeCount + 2, '两个真实回合必须新增两条经验')
  assert.equal(new Set(sessionIds).size, 2, '两个回合必须来自不同真实 Session')
  const secondText = modelVisibleText(second.requests[0])
  assert.equal(
    countOccurrences(secondText, '复核结构匹配结果并给出一句结论。'),
    1,
    '第二个真实请求的正文必须恰好包含一次任务输入',
  )

  const knownSources = service.getExperiences().map(experience => experience.taskId)
  const induction = service.runInduction({
    knownSources,
    trial: {
      run: candidate => ({
        ok: candidate.recommendedAction !== candidate.currentAction
          && candidate.sources.length >= 2
          && candidate.sources.every(source => knownSources.includes(source)),
        detail: '候选动作必须与当前动作不同，且来源必须全部可核实',
      }),
    },
  })
  assert.ok(induction.hypothesis, '真实回合经验必须能归纳出条件化假设')
  assert.ok(induction.hypothesis.condition.trim().length > 0, '真实归纳必须给出可观察条件')
  assert.notEqual(induction.hypothesis.currentAction, induction.hypothesis.recommendedAction, '真实归纳必须给出动作差异')
  assert.ok(induction.hypothesis.sources.length >= 2, '真实归纳必须引用至少两个任务来源')
  assert.equal(induction.review.decision, 'admit', '来源可核实且试验通过时必须 admit')
  const bound = service.getActiveVersion()
  assert.ok(bound && bound.admitted === true, '准入后必须存在可绑定的技能版本')
  assert.ok(bound.sources.length >= 2, '准入版本必须保留支持来源')
  assert.match(bound.intendedChange, /->/, '准入版本必须保留预期动作差异')

  // 阶段 3：后续任务绑定已准入版本，回合结束后版本不变、反馈继续累积。
  const boundId = bound.id
  const third = await runTask({
    prompt: '依据已准入的技能版本，整理本轮验证结论。',
    responses: ['已按准入版本整理结论。'],
    before: () => {
      service.setBatchSize(4)
      assert.equal(service.getActiveVersion()?.id, boundId, '任务开始前必须可读取绑定的版本')
    },
    after: (agent, {events}) => {
      assert.ok(events.some(event => event.type === 'turn/end'), '后续回合必须真实结束')
      assert.equal(service.getActiveVersion()?.id, boundId, '任务执行期间绑定的版本必须保持不变')
      assert.equal(service.snapshot().batchSize, 4, '任务输入的批次配置必须对该回合生效')
      const records = service.getExperiences().filter(experience => experience.taskId === agent.id)
      assert.equal(records.length, 1, '后续回合必须继续写入经验库')
    },
  })
  const thirdText = modelVisibleText(third.requests[0])
  assert.equal(
    countOccurrences(thirdText, '依据已准入的技能版本，整理本轮验证结论。'),
    1,
    '后续任务正文必须恰好包含一次任务输入',
  )
  assert.equal(service.getVersions().length, 1, '后续任务不得自动改写已准入版本')

  return {
    entryId,
    sessions: sessionIds.length,
    experiences: service.getExperiences().length,
    boundVersion: boundId,
    review: induction.review.decision,
  }
}