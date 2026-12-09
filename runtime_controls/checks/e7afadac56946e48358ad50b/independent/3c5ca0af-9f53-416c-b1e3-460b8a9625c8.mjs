// LOCKED: false
/**
 * 独立验收：evaluationFeedback —— scBaseCount（bioRxiv 2025.02.27.640494）的离线评估与反馈层。
 *
 * 论文依据：SRAgent/scBaseCount 的抽取与注释产出必须与独立外部基准核对（tissue/disease 标签
 * 对照 CELLxGENE、PanglaoDB 标记基因回收、技术因素 vs 生物因素的 silhouette、留出集探针的
 * AUROC/AUPRC），据此决定是否接受或回退处理参数。该角色不决定下一次模型/工具调用，也不替换
 * ReAct：它是扩展原生 Agent 的评估服务，检查只验证此项声明，不冒充编排替换。
 *
 * 验收接口约定（供后续修复者，检查本身不可更改）：
 *  - 服务名 evalFeedbackBenchmarkService，经 ctx.provide 在真实宿主注册，ctx.reflect.get 读取；
 *  - 方法：compareToBenchmark / markerRecovery / silhouetteScore / auroc / auprc /
 *    buildFeedback(metrics, thresholds?) / record(entry) / list() / summary()；
 *  - 反馈摘要必须由真实会话事件驱动，写入真实会话日志中的 `plugin:` 命名空间 ignorable
 *    扩展记录（appendPluginRecord 契约）。session.append('eval/record', ...) 不是 SessionEventMap
 *    成员，会抛错并破坏重放，不能作为机制入口；
 *  - 指标为纯函数、确定性；期望值由本文件独立推导，不导入插件自测。
 */
const SERVICE = 'evalFeedbackBenchmarkService'

const near = (a, b, tol = 1e-9) => typeof a === 'number' && Math.abs(a - b) <= tol

/** 只取单个模型请求里 messages[].content 的文本块，不递归收集整个对象字符串。 */
function requestText(request) {
  const out = []
  const messages = (request && request.messages) || []
  for (const message of messages) {
    const content = message && message.content
    if (typeof content === 'string') out.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
      }
    }
  }
  return out.join('\n')
}

function pluginRecords(events) {
  return (events || []).filter((e) => e && typeof e.type === 'string' && e.type.startsWith('plugin:'))
}

function sessionIdOf(agent) {
  const session = agent && agent.session
  if (session && typeof session.id === 'string') return session.id
  if (session && session.header && typeof session.header.id === 'string') return session.header.id
  if (agent && typeof agent.sessionId === 'string') return agent.sessionId
  return undefined
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '需要真实宿主 ctx.reflect.get')
  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', `${SERVICE} 必须由插件在真实宿主中注册（${String(entryId)}）`)
  for (const method of ['compareToBenchmark', 'markerRecovery', 'silhouetteScore', 'auroc', 'auprc', 'buildFeedback', 'record', 'list', 'summary']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE}.${method} 必须是可调用的真实服务方法`)
  }

  // ---- (1) 基准比对准确率：key 级一致率、混淆计数、分歧样本 ----
  // 期望独立推导：4 个基准 key，预测命中 SRX1/SRX3 = 2，accuracy 2/4。
  const truth = { SRX1: 'human', SRX2: 'human', SRX3: 'mouse', SRX4: 'zebrafish' }
  const predicted = { SRX1: 'human', SRX2: 'mouse', SRX3: 'mouse' }
  const cmp = svc.compareToBenchmark(predicted, truth)
  assert.equal(cmp.total, 4)
  assert.equal(cmp.agree, 2)
  assert.equal(cmp.accuracy, 0.5)
  assert.equal(cmp.disagreements.length, 2)
  assert.equal(cmp.disagreements.map((d) => d.key).sort().join(','), 'SRX2,SRX4')
  const missing = cmp.disagreements.find((d) => d.key === 'SRX4')
  assert.ok(missing && missing.predicted == null, '缺失预测必须记为 null/undefined')
  assert.equal(missing.truth, 'zebrafish')
  const confusionCounts = Object.values(cmp.confusion)
  assert.ok(confusionCounts.length > 0 && confusionCounts.every((n) => typeof n === 'number'))
  assert.equal(confusionCounts.reduce((a, b) => a + b, 0), 4, '混淆计数总和必须等于基准 key 数')
  assert.equal(Object.keys(cmp.confusion).length, 4, '4 个不同的 (truth,predicted) 组合不能被合并')
  const perfect = svc.compareToBenchmark({ SRX1: 'human' }, { SRX1: 'human' })
  assert.equal(perfect.accuracy, 1)
  assert.equal(perfect.disagreements.length, 0)
  const noneAgree = svc.compareToBenchmark({}, truth)
  assert.equal(noneAgree.accuracy, 0)
  assert.equal(noneAgree.disagreements.length, 4)
  assert.equal(JSON.stringify(svc.compareToBenchmark(predicted, truth)), JSON.stringify(cmp), '同一输入必须确定性复现')

  // ---- (2) 独立标记集验证：top-N 回收率 = |top∩markers|/|markers|，Jaccard = |∩|/|∪| ----
  // 独立推导：top4=[GAPDH,CD3D,MS4A1,LYZ] → 回收 {CD3D,MS4A1}=2，coverage 2/4，Jaccard 2/6。
  const topGenes = ['GAPDH', 'CD3D', 'MS4A1', 'LYZ', 'NKG7', 'CD79A']
  const markers = ['CD3D', 'MS4A1', 'CD79A', 'PTPRC']
  const r4 = svc.markerRecovery(topGenes, markers, 4)
  assert.equal(r4.topN, 4)
  assert.equal(r4.recovered, 2)
  assert.ok(near(r4.coverage, 0.5), `coverage 应为 0.5，实际 ${r4.coverage}`)
  assert.ok(near(r4.jaccard, 2 / 6), `jaccard 应为 2/6，实际 ${r4.jaccard}`)
  const r2 = svc.markerRecovery(topGenes, markers, 2)
  assert.equal(r2.topN, 2)
  assert.equal(r2.recovered, 1)
  assert.ok(near(r2.coverage, 0.25), `topN=2 coverage 应为 0.25，实际 ${r2.coverage}`)
  assert.ok(near(r2.jaccard, 1 / 5), `topN=2 jaccard 应为 0.2，实际 ${r2.jaccard}`)
  const rAll = svc.markerRecovery(topGenes, markers, 200)
  assert.equal(rAll.topN, 6, 'topN 超过列表长度时必须截断到实际长度')
  assert.ok(near(rAll.coverage, 0.75))
  assert.ok(near(rAll.jaccard, 3 / 7))
  const unrecovered = svc.markerRecovery(['PTPRC-AS1'], markers, 5)
  assert.equal(unrecovered.recovered, 0)
  assert.equal(unrecovered.coverage, 0)
  assert.equal(unrecovered.jaccard, 0)
  assert.throws(() => svc.markerRecovery(topGenes, [], 4), '空标记集必须被拒绝')

  // ---- (3) 技术混杂量化：silhouette 分数范围与相对贡献 ----
  // 独立推导（欧氏距离）：生物分组 a,a,b,b 在 [[0,0],[0,1],[10,10],[10,11]] 上均值 0.9292895；
  // 同一嵌入按技术分组 c1,c2,c1,c2 时为负值 -0.4640185。
  const points = [[0, 0], [0, 1], [10, 10], [10, 11]]
  const biological = svc.silhouetteScore(points, ['tissue-a', 'tissue-a', 'tissue-b', 'tissue-b'])
  assert.equal(biological.perPoint.length, 4)
  assert.ok(biological.perPoint.every((s) => s >= -1 && s <= 1), 'silhouette 单点分数必须在 [-1,1]')
  assert.ok(near(biological.mean, 0.9292895427, 1e-6), `生物分组 silhouette 应约 0.9293，实际 ${biological.mean}`)
  const technical = svc.silhouetteScore(points, ['chem-3p', 'chem-5p', 'chem-3p', 'chem-5p'])
  assert.ok(technical.mean < 0, `技术分组与嵌入交叉时 silhouette 应为负，实际 ${technical.mean}`)
  assert.ok(technical.mean < biological.mean, '技术因素的 silhouette 必须低于生物因素，才能比较相对贡献')
  const overlapping = svc.silhouetteScore([[0, 0], [1, 0], [0, 1], [1, 1]], ['a', 'b', 'b', 'a'])
  assert.ok(near(overlapping.mean, -0.2928932188, 1e-6), `重叠标签均值应约 -0.29289，实际 ${overlapping.mean}`)
  assert.throws(() => svc.silhouetteScore(points, ['only', 'only', 'only', 'only']), '单一分组必须被拒绝')

  // ---- (4) 留出集探针：AUROC / AUPRC ----
  assert.equal(svc.auroc([0.9, 0.8, 0.2, 0.1], [1, 1, 0, 0]), 1)
  assert.equal(svc.auroc([0.1, 0.2, 0.8, 0.9], [1, 1, 0, 0]), 0)
  assert.equal(svc.auroc([0.5, 0.5], [1, 0]), 0.5, '平分必须按 0.5 计')
  assert.equal(svc.auroc([0.95, 0.9, 0.1], [0, 1, 1]), 0)
  // 独立推导平均精度：0.9(TP) → 0.5*1；0.5(FP) → 0；0.4(TP) → 0.5*(2/3) = 0.8333333。
  assert.ok(near(svc.auprc([0.9, 0.5, 0.4], [1, 0, 1]), 0.8333333333, 1e-9), `good AP 应为 0.8333，实际 ${svc.auprc([0.9, 0.5, 0.4], [1, 0, 1])}`)
  // 劣化排序：[0.95(FP), 0.9(TP), 0.1(TP)] → 0.5*0.5 + 0.5*(2/3) = 0.5833333。
  assert.ok(near(svc.auprc([0.95, 0.9, 0.1], [0, 1, 1]), 0.5833333333, 1e-9))
  assert.ok(svc.auprc([0.95, 0.9, 0.1], [0, 1, 1]) < svc.auprc([0.9, 0.5, 0.4], [1, 0, 1]), '排序劣化必须降低 AUPRC')
  assert.throws(() => svc.auroc([0.5, 0.5], [1, 1]), '单一类别必须被拒绝')
  assert.throws(() => svc.auprc([0.9, 0.1], [1, 0, 1]), '长度不一致必须被拒绝')

  // ---- (5) 反馈闭环：阈值比较 + 通过/未通过 + 触发规则 + 建议动作 ----
  const boundary = svc.buildFeedback({ accuracy: 0.9, markerCoverage: 0.5, technicalSilhouette: 0.2, auroc: 0.7 })
  assert.equal(boundary.passed, true, '指标恰好等于阈值时不触发规则')
  assert.equal(boundary.rules.length, 0)
  const failing = svc.buildFeedback({ accuracy: 0.5, markerCoverage: 0.1, technicalSilhouette: 0.5, auroc: 0.3 })
  assert.equal(failing.passed, false)
  assert.equal(failing.rules.length, 4, '四个越界指标必须各触发一条规则')
  const ruleIds = failing.rules.map((r) => String(r.rule))
  for (const pattern of [/accura/i, /marker/i, /silhouette/i, /auroc/i]) {
    assert.ok(ruleIds.some((id) => pattern.test(id)), `缺少 ${String(pattern)} 对应的触发规则：${ruleIds.join(',')}`)
  }
  for (const rule of failing.rules) {
    assert.equal(typeof rule.value, 'number')
    assert.equal(typeof rule.threshold, 'number')
    assert.ok(typeof rule.action === 'string' && rule.action.length > 0, '每条规则必须带可执行建议动作')
  }
  const relaxed = svc.buildFeedback({ accuracy: 0.5 }, { minAccuracy: 0.4 })
  assert.equal(relaxed.passed, true, '按调用覆盖阈值后应通过')
  const strict = svc.buildFeedback({ accuracy: 0.5 }, { minAccuracy: 0.99 })
  assert.equal(strict.passed, false, '收紧阈值后必须触发规则')
  assert.throws(() => svc.buildFeedback(null), '非法 metrics 必须被拒绝')

  // 可读取服务：记录、列表、汇总三者一致，且通过记录不增加失败数
  const before = svc.summary()
  const recorded = svc.record({ task: 'bench-organism-labels', metrics: { accuracy: 0.5, auroc: 0.4 } })
  assert.equal(recorded.task, 'bench-organism-labels')
  assert.equal(recorded.feedback.passed, false)
  assert.ok(recorded.feedback.rules.some((r) => /accura/i.test(String(r.rule))))
  const afterFail = svc.summary()
  assert.equal(afterFail.total, before.total + 1)
  assert.equal(afterFail.failed, before.failed + 1)
  assert.equal(afterFail.passed + afterFail.failed, afterFail.total)
  assert.ok(svc.list().some((r) => r.task === 'bench-organism-labels' && r.feedback.passed === false))
  svc.record({ task: 'marker-recovery-pass', metrics: { accuracy: 1, markerCoverage: 0.9, technicalSilhouette: 0.05, auroc: 0.95 } })
  const afterPass = svc.summary()
  assert.equal(afterPass.passed, afterFail.passed + 1)
  assert.equal(afterPass.failed, afterFail.failed)
  assert.throws(() => svc.record(null), '非法记录必须被拒绝且不污染状态')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback')
  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc.record === 'function', `${SERVICE} 必须在本真实 Profile 中可用（${String(entryId)}）`)

  // 真实服务调用：留出集探针未达标 → 结构化未通过反馈，且只触发 auroc 规则。
  const probe = svc.record({ task: 'heldout-probe-auroc', metrics: { auroc: 0.55 } })
  assert.equal(probe.feedback.passed, false)
  assert.ok(probe.feedback.rules.some((r) => /auroc/i.test(String(r.rule))))
  assert.ok(!probe.feedback.rules.some((r) => /marker/i.test(String(r.rule))), '未提供的指标不应触发规则')

  const prompt = '核对评估服务写回的反馈摘要，并复述触发的规则类别。'
  let agentSeen
  let startedAt = 0
  const result = await runTask({
    prompt,
    responses: ['已核对评估反馈：AUROC 探针未达标，建议复查表示质量。'],
    before(agent) {
      agentSeen = agent
      startedAt = Date.now()
      // 真实服务调用设定任务输入：标记基因回收不足。
      svc.record({ task: 'marker-recovery-blood', metrics: { markerCoverage: 0.2 } })
    },
    after(agent, { requests }) {
      agentSeen = agent
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合必须产生模型请求')
      const text = requestText(requests[0])
      assert.ok(text.includes('核对评估服务写回的反馈摘要'), '模型请求正文必须包含本轮任务提示')
    },
  })

  assert.ok(agentSeen && typeof agentSeen === 'object', 'runTask 必须提供真实 Agent 句柄')
  const sessionId = sessionIdOf(agentSeen)
  assert.ok(typeof sessionId === 'string' && sessionId.length > 0, '必须能读取真实会话 id')
  assert.ok(Array.isArray(result.events) && result.events.length > 0, '真实回合必须产生会话事件')
  assert.equal(result.events.some((e) => e && e.type === 'eval/record'), false, '不得使用未注册的自定义必需事件类型')

  // 第三层：用原生 sessionQuery.readSession 读回真实模型会话日志。
  let log
  try {
    log = await ctx.sessionQuery.readSession(sessionId)
  } catch (error) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    log = await ctx.sessionQuery.readSession(sessionId)
  }
  assert.ok(log && log.session && log.session.id === sessionId, 'readSession 必须读回同一真实会话')
  assert.ok(Array.isArray(log.events) && log.events.length > 0, '读回的日志必须含真实事件')

  const records = pluginRecords(log.events)
  assert.ok(records.length > 0, '反馈摘要必须写入真实会话日志的 plugin: 扩展记录（appendPluginRecord 契约）')
  const matched = records.filter((e) => {
    const payload = JSON.stringify(e.data || {})
    return /marker-recovery-blood|heldout-probe-auroc|feedback|passed|failed/i.test(payload)
  })
  assert.ok(matched.length > 0, `plugin: 记录必须携带反馈摘要内容，实际 ${JSON.stringify(records.map((e) => e.type))}`)
  assert.ok(matched.every((e) => e.ignorable === true), '反馈摘要记录必须是 ignorable 扩展记录，不能破坏会话重放')
  assert.ok(matched.some((e) => typeof e.time === 'number' && e.time >= startedAt), '摘要必须由本回合的真实会话事件驱动写入')

  // 机制输入变化 → 反馈状态变化（真实服务状态，非预先写入的分支）。
  const listed = svc.list()
  const aurocRecord = listed.find((r) => r.task === 'heldout-probe-auroc')
  const markerRecord = listed.find((r) => r.task === 'marker-recovery-blood')
  assert.ok(aurocRecord && markerRecord, '两条真实记录都必须可读回')
  assert.equal(markerRecord.feedback.passed, false)
  assert.ok(markerRecord.feedback.rules.some((r) => /marker/i.test(String(r.rule))))
  const summary = svc.summary()
  assert.ok(summary.total >= 2)
  assert.equal(summary.passed + summary.failed, summary.total)
  assert.ok(summary.failed >= 2, '两条未达标记录都必须计入失败数')
}