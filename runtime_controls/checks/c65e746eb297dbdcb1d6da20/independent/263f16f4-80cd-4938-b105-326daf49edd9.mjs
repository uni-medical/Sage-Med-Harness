// LOCKED: false
/**
 * 独立验收：SkeMex 三分支技能记忆（harness.role = contextMemory）。
 *
 * 只使用真实 DSH Profile：真实 ctx 服务、真实 Agent、真实 prompt 装配、真实 Agent 回合。
 * 不 mock ctx，不导入插件自测（tests.mjs），不发起外部模型/网络调用。
 *
 * 期望值按论文机制独立计算，不调用插件内部纯函数：
 *   检索 score = 0.4·sim + 0.4·categoryUtility + 0.2·memoryStrength，mature 额外 +0.1；
 *   topK = 6，minSimilarity = 0.2，每分支上限 ceil(topK/3) = 2；
 *   效用：advantage = reward − 类别基线（α=0.2，默认 0.5），
 *   λ+ = 1.0，λ− = 0.1，λharm = 0.5，ρ = 0.05·u，
 *   学习率 warmup 0.05→0.20（5 个样本），clip 到 [0,1]；
 *   治理周期 = 2 个窗口；循环打断阈值 = 3 次重复动作；钉住 = 第 5 步后；裁剪预算 = 6000 字符。
 *
 * 覆盖声明与未覆盖项见 review.json。
 */

const SERVICE = 'skemexSkillMemoryService'
const QUERY = 'medication reconciliation patient safety review'
const CATEGORY = 'medication_reconciliation'

// 四个候选技能（不同分支），词面与 QUERY 的余弦相似度均 > 0.2，同分支两两 < 0.8（可通过新颖性门）。
const CANDIDATES = {
  A: {key: 'medication reconciliation checklist', content: 'verify allergy list and renal dose before prescribing', branch: 'general'},
  T: {key: 'structured handover workflow', content: 'reconcile medication and patient safety lists before sign-off, record unresolved interactions', branch: 'task_level'},
  X: {key: 'patient safety medication cross-check lookup', content: 'query every newly prescribed drug interaction and record the source', branch: 'action_level'},
  B: {key: 'patient safety review protocol', content: 'confirm identity and document unresolved issues at handover', branch: 'general'},
}

/** 单次真实请求中模型可见的文本（只看 messages[].content 的文本块）。 */
function messagesText(messages) {
  if (!Array.isArray(messages)) return ''
  return messages
    .map((message) => {
      const content = message && message.content
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content
        .map((block) => {
          if (typeof block === 'string') return block
          if (block && typeof block === 'object' && typeof block.text === 'string') return block.text
          return ''
        })
        .join('\n')
    })
    .join('\n')
}

/** 真实 prompt 装配结果的全部文本（sections + contexts）。 */
function assemblyText(assembly) {
  const entries = [...((assembly && assembly.sections) || []), ...((assembly && assembly.contexts) || [])]
  return entries.map((entry) => (entry && typeof entry.text === 'string' ? entry.text : '')).join('\n')
}

/** 真实 Profile 必须通过 ctx.reflect.get 暴露声明过的服务名。 */
function serviceOf(ctx, assert) {
  let service
  try {
    service = ctx.reflect.get(SERVICE)
  } catch {
    service = undefined
  }
  assert.ok(
    service && typeof service === 'object',
    '真实 Profile 必须通过 ctx.reflect.get("' + SERVICE + '") 暴露技能记忆服务；插件可能加载失败或未注册服务',
  )
  for (const method of ['beginEpisode', 'recordStep', 'endEpisode', 'closeWindow', 'renderFor', 'getSkills']) {
    assert.equal(typeof service[method], 'function', '技能记忆服务必须提供 ' + method + '()')
  }
  return service
}

function skillByKey(service, key) {
  return service.getSkills().find((skill) => skill.key === key)
}

/** 论文学习率：warmup 0.05→0.20 用 5 个样本，之后 20 个样本线性衰减回 0.05。 */
function learningRate(samples) {
  if (samples < 5) return 0.05 + (0.2 - 0.05) * (samples / 5)
  return Math.max(0.05, 0.2 - (0.2 - 0.05) * Math.min(1, (samples - 5) / 20))
}

/** 一条非平凡（3 步、非机械重复）的真实格式轨迹。 */
function stepsFor(tag) {
  return [
    {tool: 'chart_read', input: {section: tag + '-medications'}, observation: '用药清单已读取：二甲双胍 500mg 每日两次'},
    {tool: 'allergy_read', input: {section: tag + '-allergies'}, observation: '过敏史已读取：青霉素（皮疹）'},
    {tool: 'interaction_check', input: {drug: tag}, observation: '相互作用检查完成：未发现禁忌'},
  ]
}

/** 开始一个 episode、记录 3 步、endEpisode，再显式执行窗口结束（真实服务调用）。 */
function windowWith(service, assert, {sessionId, query, category, reward, candidateSkill, adoption}) {
  service.beginEpisode(sessionId, query, category)
  for (const step of stepsFor(sessionId)) service.recordStep(sessionId, step)
  const ended = service.endEpisode(sessionId, {reward, adoption: adoption || {}, candidateSkill})
  assert.ok(ended && typeof ended === 'object', 'endEpisode 必须返回门控/结局结果')
  return service.closeWindow()
}

export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'contextMemory', '本 Entry 声明 harness.role=contextMemory')
  const service = serviceOf(ctx, assert)

  // 1) 空库起步：没有技能、没有 episode 的会话不渲染任何内容。
  assert.deepEqual(service.getSkills(), [], '全新 Profile 的技能库必须为空')
  assert.equal(service.renderFor('acceptance-unknown-session'), '', '没有 episode 的会话不得渲染技能块')

  // 2) 空库首个窗口：新颖、非平凡、成功的轨迹必须在窗口结束时蒸馏出第一个技能（CREATE 引导）。
  const w1 = windowWith(service, assert, {sessionId: 'acceptance-bootstrap', query: QUERY, category: CATEGORY, reward: 0.9, candidateSkill: CANDIDATES.A})
  assert.equal(w1.windowClosed, true, '窗口结束时必须关闭窗口并执行蒸馏')
  assert.equal(w1.created.length, 1, '空库首窗必须蒸馏出第一个技能；当前实现要求注入技能被正向采纳才 CREATE，空库永远无法产生第一个技能')
  assert.equal(w1.governed, false, '第 1 个窗口不触发治理（治理周期为 2）')
  assert.equal(service.getWindow(), 1, '窗口计数必须推进')
  const A = skillByKey(service, CANDIDATES.A.key)
  assert.ok(A, '首窗蒸馏的技能必须以候选 key 入库')

  // 3) 正向采纳：advantage = 0.9 − 0.5 = 0.4，LR(0)=0.05，utility = 0.5 + 0.05·(1.0·0.4) = 0.52。
  const expectedPositive = 0.5 + learningRate(0) * 0.4
  const w2 = windowWith(service, assert, {sessionId: 'acceptance-positive', query: QUERY, category: 'cardiology', reward: 0.9, adoption: {[A.id]: 'ADOPTED_POSITIVE'}})
  assert.equal(w2.governed, true, '第 2 个窗口必须触发治理')
  const afterPositive = skillByKey(service, CANDIDATES.A.key).utility
  assert.ok(Math.abs(afterPositive - expectedPositive) < 1e-9, '正向采纳必须按 λ+=1.0、LR=0.05 更新效用：期望 ' + expectedPositive + '，实际 ' + afterPositive)

  // 4) 未采纳（IGNORED）不得改变效用。
  windowWith(service, assert, {sessionId: 'acceptance-ignored', query: QUERY, category: CATEGORY, reward: 0.5})
  const afterIgnored = skillByKey(service, CANDIDATES.A.key).utility
  assert.ok(Math.abs(afterIgnored - expectedPositive) < 1e-9, 'IGNORED 采纳不得改变效用')

  // 5) 负向采纳：advantage = 0.2 − 0.5 = −0.3（radiology 基线仍为 0.5），
  //    contribution = −(0.1 + 0.5·0.3) − 0.05·0.52 = −0.276，LR(2)=0.11。
  const samples = 2
  const expectedNegative = expectedPositive + learningRate(samples) * (-(0.1 + 0.5 * 0.3) - 0.05 * expectedPositive)
  windowWith(service, assert, {sessionId: 'acceptance-negative', query: QUERY, category: 'radiology', reward: 0.2, adoption: {[A.id]: 'ADOPTED_NEGATIVE'}})
  const afterNegative = skillByKey(service, CANDIDATES.A.key).utility
  assert.ok(Math.abs(afterNegative - expectedNegative) < 1e-9, '负向采纳必须按 λ−=0.1、λharm=0.5、ρ=0.05·u 与 warmup 学习率更新效用：期望 ' + expectedNegative + '，实际 ' + afterNegative)

  // 6) 另外三个分支各蒸馏一个技能（候选内容由调用方给出，插件负责门控/入库）。
  const w5 = windowWith(service, assert, {sessionId: 'acceptance-task', query: QUERY, category: CATEGORY, reward: 0.5, candidateSkill: CANDIDATES.T})
  const w6 = windowWith(service, assert, {sessionId: 'acceptance-action', query: QUERY, category: CATEGORY, reward: 0.5, candidateSkill: CANDIDATES.X})
  const w7 = windowWith(service, assert, {sessionId: 'acceptance-general-2', query: QUERY, category: CATEGORY, reward: 0.5, candidateSkill: CANDIDATES.B})
  assert.equal(w5.created.length, 1, 'task_level 候选技能必须入库')
  assert.equal(w6.created.length, 1, 'action_level 候选技能必须入库')
  assert.equal(w7.created.length, 1, '第二个 general 候选技能（与已有 general 技能相似度 < 0.8）必须入库')
  assert.equal(w6.governed, true, '第 6 个窗口必须再次触发治理')
  const all = service.getSkills()
  assert.equal(all.length, 4, '四个窗口应累计 4 个技能（治理不得误删效用 ≥ 0.3 的技能）')
  const T = skillByKey(service, CANDIDATES.T.key)
  const X = skillByKey(service, CANDIDATES.X.key)
  const B = skillByKey(service, CANDIDATES.B.key)

  // 7) 检索：分支均衡 + topK 上限 + 相似度阈值。
  const retrieved = service.beginEpisode('acceptance-query', QUERY, CATEGORY)
  assert.ok(retrieved.length <= 6, '检索数量不得超过 topK=6，实际 ' + retrieved.length)
  const branches = new Set(retrieved.map((id) => (all.find((skill) => skill.id === id) || {}).branch))
  assert.equal(branches.size, 3, '三分支均有过阈值候选时，检索必须覆盖 general/task_level/action_level')
  const expectedIds = [A.id, T.id, X.id, B.id].sort()
  assert.deepEqual([...retrieved].sort(), expectedIds, '检索必须命中全部 4 个过阈技能（每分支上限 2），实际 ' + JSON.stringify(retrieved))

  // 8) episode 内检索冻结：记录步骤不得重新检索。
  const renderedKeys = (text) => [A, T, X, B].filter((skill) => text.includes(skill.key)).map((skill) => skill.key)
  const beforeStep = renderedKeys(service.renderFor('acceptance-query'))
  service.recordStep('acceptance-query', {tool: 'chart_read', input: {section: 'late'}, observation: '补充读取'})
  const afterStep = renderedKeys(service.renderFor('acceptance-query'))
  assert.deepEqual(afterStep, beforeStep, 'episode 内检索结果必须在若干步骤后保持冻结（不得重新检索）')
  assert.equal(beforeStep.length, 4, 'episode 起始渲染必须包含全部 4 个检索到的技能')

  // 9) 循环打断：连续 3 次相同动作必须被识别并进入模型可见上下文。
  service.beginEpisode('acceptance-loop', QUERY, CATEGORY)
  const repeated = {tool: 'interaction_lookup', input: {drug: 'metformin'}, observation: '未发现相互作用'}
  service.recordStep('acceptance-loop', repeated)
  service.recordStep('acceptance-loop', repeated)
  const third = service.recordStep('acceptance-loop', repeated)
  assert.ok(third.loopWarning, '连续 3 次相同动作必须产生循环警告')
  assert.ok(service.renderFor('acceptance-loop').includes('Loop warning'), '循环警告必须渲染进当前会话的上下文')

  // 10) 确认发现钉住 + 预算裁剪：5 步、每步 1500 字符观察。
  service.beginEpisode('acceptance-guard', QUERY, CATEGORY)
  let guarded
  for (let index = 0; index < 5; index += 1) {
    guarded = service.recordStep('acceptance-guard', {
      tool: 'guard_tool_' + index,
      input: {index},
      observation: 'confirmed-' + index + '-' + 'x'.repeat(1500),
    })
  }
  const guardView = service.renderFor('acceptance-guard')
  assert.ok(guarded.pinned >= 5, '第 5 步后必须钉住已确认发现，实际 ' + guarded.pinned)
  assert.ok(guarded.trimmed, '超过 6000 字符预算时必须裁剪较早观察')
  assert.ok(guardView.includes('Pinned Confirmed Findings'), '钉住发现必须进入模型可见上下文')
  assert.ok(guardView.includes('confirmed-0-' + 'x'.repeat(191)), '钉住的确认发现必须保留最近观察的摘要内容')
  assert.ok(guardView.includes('Context trim notice'), '裁剪必须产生模型可见的裁剪提示')
  assert.ok(!guardView.includes('Loop warning'), '5 次不同动作不得误报循环')

  // 11) 真实 Agent 的真实 prompt 装配：按会话隔离注入，不跨会话泄漏。
  const handles = []
  try {
    const handleA = await ctx.agents.create({sessionId: globalThis.crypto.randomUUID(), meta: {cwd: process.cwd()}})
    handles.push(handleA)
    service.beginEpisode(handleA.agent.id, QUERY, CATEGORY)
    const serviceText = service.renderFor(handleA.agent.id)
    assert.ok(serviceText.includes(A.key), '服务层必须为真实 Agent 会话渲染检索到的技能')
    const assemblyA = await ctx.systemPrompt.assemble({agent: handleA.agent, scope: handleA.agent})
    const textA = assemblyText(assemblyA)
    assert.ok(
      textA.includes(A.key),
      '真实 prompt 装配必须包含当前会话的技能块；会话身份必须取自真实 assembleContext（宿主传入 agent），当前实现读取 assembleContext.session 导致渲染恒为空',
    )
    assert.ok(textA.includes(serviceText), '真实 prompt 中的技能块必须与当前 episode 的服务层渲染一致')

    const handleB = await ctx.agents.create({sessionId: globalThis.crypto.randomUUID(), meta: {cwd: process.cwd()}})
    handles.push(handleB)
    assert.equal(service.renderFor(handleB.agent.id), '', '未开始 episode 的会话不得有渲染内容')
    const assemblyB = await ctx.systemPrompt.assemble({agent: handleB.agent, scope: handleB.agent})
    assert.ok(!assemblyText(assemblyB).includes(A.key), '技能块不得跨会话泄漏')
  } finally {
    for (const handle of handles) {
      try {
        handle.agent.cancel({kind: 'user'})
      } catch {}
      await handle.dispose()
    }
  }
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'contextMemory', '本 Entry 声明 harness.role=contextMemory')
  const service = serviceOf(ctx, assert)
  assert.deepEqual(service.getSkills(), [], '集成检查在全新 Profile 中执行，技能库必须为空')

  const marker = 'SKEMEX-ACCEPT-7741'
  const skillSpec = {
    key: 'medication reconciliation safety checklist',
    content: 'Before prescribing, reconcile the medication list against the allergy record, flag unresolved safety issues and record the source. Marker ' + marker + '.',
    branch: 'general',
  }
  const seeded = windowWith(service, assert, {sessionId: 'acceptance-integration-seed', query: QUERY, category: CATEGORY, reward: 0.9, candidateSkill: skillSpec})
  assert.equal(seeded.created.length, 1, '集成前置：空库首窗必须蒸馏出可注入技能，否则真实回合没有可验证的上下文贡献')
  assert.equal(service.getSkills().length, 1, '集成前置：技能库应恰好有一个技能')
  const skill = service.getSkills()[0]

  let injected = []
  const first = await runTask({
    prompt: 'Reconcile this patient medication list against the allergy record and report unresolved safety issues.',
    responses: ['已完成用药核对：未发现新的相互作用，过敏史记录在案。'],
    before(agent) {
      injected = service.beginEpisode(agent.id, QUERY, CATEGORY)
      assert.ok(injected.length === 1 && injected[0] === skill.id, '真实 Agent 会话开始时必须检索到已蒸馏技能，实际 ' + JSON.stringify(injected))
    },
    after(agent, {requests}) {
      assert.equal(requests.length, 1, '单条确定性文本响应应恰好产生一个真实模型请求')
      const text = messagesText(requests[0].messages)
      assert.ok(text.includes(marker), '真实模型请求必须包含检索到的技能内容（contextMemory 动态注入生效）')
      assert.ok(text.includes(skillSpec.key), '真实模型请求必须包含技能 key')
      assert.equal(text.split(marker).length - 1, 1, '同一请求内技能块只能出现一次，不得重复注入')
      assert.equal(service.getSkills().length, 1, '单步短会话不得虚假蒸馏出新技能（≤2 步成功轨迹必须被门控丢弃）')
    },
  })
  assert.ok(first && Array.isArray(first.events) && first.events.length > 0, '真实回合必须返回事件流')

  await runTask({
    prompt: 'Write a short poem about autumn leaves and rain.',
    responses: ['Autumn leaves fall on the wet street.'],
    before(agent) {
      service.beginEpisode(agent.id, 'write an autumn poem about leaves and rain', 'general')
    },
    after(agent, {requests}) {
      const text = messagesText(requests[0].messages)
      assert.ok(!text.includes(marker), '与技能无关的任务不得注入该技能（minSimilarity=0.2 过滤生效）')
      assert.equal(service.getSkills().length, 1, '无关任务不得新增或修改技能')
    },
  })
}