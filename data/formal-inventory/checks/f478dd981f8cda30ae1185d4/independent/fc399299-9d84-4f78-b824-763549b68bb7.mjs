// LOCKED: false
/**
 * 独立行为验收：ToxMCP 上下文/记忆管理（contextMemory）。
 *
 * 只调用当前 Profile 中已安装真实插件通过 ctx 暴露的服务、真实 prompt 组装与
 * 真实 Agent 回合；不导入旧源码纯函数，不构造假 ctx/event。
 *
 * 论文依据（ToxMCP §2.3, §3.3, §5.6）：长任务以 job 标识异步推进并可轮询；
 * 大对象（群体结果 / read-across 证据矩阵 / 时间序列）服务端保存、模型侧只
 * 拿到摘要与引用 ID（claim-check）；时间序列按目标点数确定性降采样且保留首尾
 * 与极值；每步结构化输出登记为可复用缓存条目；这些观测必须进入真实 prompt
 * 组装并被真实模型请求看到。
 */

function blockText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map((m) => blockText(m && m.content)).join('\n\n')
}

function eventText(event) {
  const data = event && event.data
  if (!data) return ''
  if (typeof data.content === 'string') return data.content
  if (Array.isArray(data.content)) return blockText(data.content)
  if (typeof data.text === 'string') return data.text
  return ''
}

function eventSourceKind(event) {
  const data = event && event.data
  return (data && data.source && data.source.kind) || (event && event.source && event.source.kind) || ''
}

function allPromptText(assembled) {
  const sections = (assembled && assembled.sections) || []
  const contexts = (assembled && assembled.contexts) || []
  return [...sections.map((s) => s.text), ...contexts.map((c) => c.text)].join('\n')
}

function buildSeries() {
  const n = 240
  const x = Array.from({ length: n }, (_, i) => i * 0.25)
  const y = x.map((v) => Math.sin(v / 3))
  y[17] = -999
  y[231] = 999
  return { x, y }
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', 'Entry 应声明 contextMemory 角色')

  // 真实注册服务（源码声明 toxmcpCtxService），不是枚举 reflect.store。
  const svc = ctx.reflect.get('toxmcpCtxService')
  assert.ok(svc, '应能通过 ctx.reflect.get 取到已安装插件的 toxmcpCtxService')
  assert.equal(typeof svc.claimCheck, 'function', '服务应提供 claim-check 入口')
  assert.ok(svc.store && typeof svc.store.getArtifact === 'function', '服务应持有 artifact store')

  // 1) claim-check：模型侧只见摘要/ID，完整载荷留在服务端。
  const rawMatrix = {
    marker: 'RAW_MATRIX_SENTINEL_9f3c',
    rows: Array.from({ length: 40 }, (_, i) => [i, i * 2, i * 3]),
    note: 'read-across evidence matrix',
  }
  const summary = svc.claimCheck('readAcrossMatrix', rawMatrix, { source: 'independent-runtime-check' })
  assert.match(summary.artifactId, /^art_[0-9a-f-]+$/, 'claim-check 应返回 art_ 前缀的引用 ID')
  assert.equal(summary.kind, 'readAcrossMatrix')
  assert.equal(typeof summary.key, 'string')
  assert.ok(!('payload' in summary), '摘要不得包含 payload 字段')
  assert.equal(JSON.stringify(summary).includes('RAW_MATRIX_SENTINEL_9f3c'), false, '摘要不得回显大对象正文')
  assert.deepEqual(summary.fields, ['marker', 'note', 'rows'], '对象摘要应列出顶层字段名')
  const storedMatrix = svc.store.getArtifact(summary.artifactId)
  assert.deepEqual(storedMatrix.payload, rawMatrix, '服务端应保留全分辨率载荷')
  assert.equal(storedMatrix.kind, 'readAcrossMatrix')
  assert.throws(() => svc.store.getArtifact('art_missing_independent'), /unknown artifact/, '不存在的引用应显式失败')

  // 2) 时间序列确定性降采样：保留首尾与全局极值，且只暴露 shape 结果。
  const series = buildSeries()
  const shaped = svc.shapeTimeSeries(series, 12)
  assert.equal(shaped.originalLength, 240)
  assert.equal(shaped.downsampled, true, '240 点降到 12 目标点应标记为 downsampled')
  assert.ok(shaped.sampledLength <= 14, '降采样后点数应受目标点数约束（最多 +2 个极值点）')
  assert.equal(shaped.x[0], 0, '必须保留首点')
  assert.equal(shaped.x[shaped.x.length - 1], 239 * 0.25, '必须保留末点')
  assert.equal(shaped.extrema.min, -999, '极值统计应来自原始序列')
  assert.equal(shaped.extrema.max, 999)
  assert.ok(shaped.y.includes(-999) && shaped.y.includes(999), '采样必须包含全局最小/最大点')
  assert.equal(shaped.extrema.minIndex, 17)
  assert.equal(shaped.extrema.maxIndex, 231)

  // 反例：非法序列必须显式拒绝，而不是返回看似合理的采样。
  assert.throws(() => svc.shapeTimeSeries({ x: [1, 2, 3], y: [1, 2] }, 2), RangeError, '长度不一致应拒绝')
  assert.throws(() => svc.shapeTimeSeries({ x: [], y: [] }, 2), RangeError, '空序列应拒绝')
  assert.throws(() => svc.shapeTimeSeries({ x: [1, 2], y: [1, NaN] }, 2), TypeError, '非有限数值应拒绝')
  assert.throws(() => svc.shapeTimeSeries(series, 0), RangeError, '目标点数必须为正整数')

  // shapeAndStore：降采样摘要 + 全分辨率 artifact 同时成立。
  const shapedRef = svc.shapeAndStore('pbpkTimeSeries', series, { case: 'runtime' })
  assert.match(shapedRef.artifactId, /^art_[0-9a-f-]+$/)
  const fullSeries = svc.store.getArtifact(shapedRef.artifactId)
  assert.equal(fullSeries.payload.x.length, 240, 'artifact 必须保存全分辨率序列')
  assert.ok(shapedRef.shaped.sampledLength < 240, '返回给模型的部分应是降采样结果')

  // 3) jobId 长任务状态与轮询。
  const job = svc.store.createJob('pbpk-simulation')
  assert.equal(job.status, 'pending')
  const running = svc.store.updateJob(job.jobId, { status: 'running', progress: 0.4 })
  assert.equal(running.status, 'running')
  const polled = svc.store.getJob(job.jobId)
  assert.equal(polled.progress, 0.4, '轮询应返回最新进度')
  assert.throws(() => svc.store.getJob('job_missing_independent'), /unknown job/, '未知 job 应显式失败')
  assert.throws(() => svc.store.updateJob(job.jobId, { progress: 2 }), RangeError, '进度越界应拒绝')
  assert.throws(() => svc.store.updateJob(job.jobId, { status: 'bogus' }), RangeError, '非法状态应拒绝')

  // 4) 结构化输出缓存按引用复用。
  const httkRaw = { cssPerMgKgDay: 16.08, halfLife: 488, fuP: 0.0079 }
  const httkRef = svc.store.putArtifact('httk', httkRaw)
  const cached = svc.store.cachePut('httk', httkRaw, httkRef.id)
  assert.equal(cached.artifactRef, httkRef.id)
  const hit = svc.store.cacheGet('httk', httkRaw)
  assert.ok(hit, '相同输入应命中缓存')
  assert.equal(hit.artifactRef, httkRef.id, '缓存复用应指向既有 artifact，而非重复查询')
  assert.equal(svc.store.cacheGet('httk', { cssPerMgKgDay: 99 }), null, '不同输入不得命中缓存')

  // 5) 真实 prompt 组装：目录、job 状态与缓存计数随真实状态变化。
  const beforeStats = svc.store.stats()
  const assembled1 = await ctx.systemPrompt.assemble({})
  const text1 = allPromptText(assembled1)
  assert.match(text1, /Artifacts stored: \d+/, '组装结果应包含 artifact 目录段落')
  assert.match(text1, /Jobs tracked: \d+/, '组装结果应包含 job 统计')
  assert.match(text1, /cache entries: \d+/, '组装结果应包含缓存统计')
  assert.ok(text1.includes(summary.artifactId), '新 artifact id 应立即出现在组装结果中')
  assert.equal(text1.includes('RAW_MATRIX_SENTINEL_9f3c'), false, '组装结果不得包含大对象正文')
  assert.match(text1, /Cite artifact ids instead of restating full payloads/, '组装结果应包含 claim-check 使用策略')
  assert.match(text1, /downsampled for inspection/i, '组装结果应说明时间序列降采样策略')
  assert.match(text1, /jobId to poll/i, '组装结果应说明 jobId 轮询约定')

  const afterRef = svc.claimCheck('populationSimulation', { subjects: 3, age: [20, 40, 60] })
  const statsNow = svc.store.stats()
  assert.equal(statsNow.artifacts, beforeStats.artifacts + 1, '新增 artifact 应改变真实存储状态')
  const assembled2 = await ctx.systemPrompt.assemble({})
  const text2 = allPromptText(assembled2)
  assert.ok(text2.includes(afterRef.artifactId), '状态变化后新引用应出现在下一次组装结果')
  assert.ok(
    text2.includes(`Artifacts stored: ${statsNow.artifacts}`),
    '目录行数应与真实 store 状态一致',
  )
  assert.ok(
    text2.includes(`Jobs tracked: ${statsNow.jobs}; cache entries: ${statsNow.cache}`),
    'job/缓存统计应与真实 store 状态一致',
  )
  assert.equal(typeof entryId, 'string', '检查应收到当前 Entry ID 字符串（不用于限制触发）')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'Entry 应声明 contextMemory 角色')

  const svc = ctx.reflect.get('toxmcpCtxService')
  assert.ok(svc, '集成检查应取到已安装的真实 toxmcpCtxService')

  const marker = 'RAW_INTEGRATION_SENTINEL_4b71'
  const state = { artifactId: '', jobId: '', cacheRef: '' }

  const result = await runTask({
    prompt: '请汇总本次 read-across 证据矩阵，只引用 artifact id，不要重复展开大对象。',
    responses: ['已按 artifact 引用汇总，证据矩阵保留在服务端 artifact store，未重复展开原始表格。'],
    before(agent) {
      // 真实 Agent 断言：工具定义来自宿主，不是伪造 ctx。
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, '真实 Agent 应暴露宿主工具定义')
      assert.ok(
        definitions.every((d) => d && typeof d.name === 'string' && d.parameters && typeof d.parameters === 'object'),
        '工具定义应带名称与 JSON Schema parameters',
      )
      assert.ok(
        definitions.some((d) => d.parameters.properties && typeof d.parameters.properties === 'object'),
        '至少一个工具的参数结构应在 properties 中声明',
      )

      // 阶段一：真实服务调用——登记大对象、长任务与缓存条目。
      const matrix = {
        marker,
        rows: Array.from({ length: 60 }, (_, i) => ({ chemical: `C${i}`, value: i * 1.5 })),
        note: 'read-across evidence matrix',
      }
      const ref = svc.claimCheck('readAcrossMatrix', matrix, { source: 'integration-before' })
      assert.match(ref.artifactId, /^art_[0-9a-f-]+$/, 'claim-check 应返回真实引用 ID')
      state.artifactId = ref.artifactId
      state.cacheRef = svc.store.cachePut('readAcrossMatrix', matrix, ref.artifactId).artifactRef
      assert.equal(state.cacheRef, ref.artifactId, '缓存条目应指向已登记的 artifact')

      const job = svc.store.createJob('read-across')
      svc.store.updateJob(job.jobId, { status: 'running', progress: 0.5 })
      state.jobId = job.jobId
      assert.equal(svc.store.getJob(job.jobId).status, 'running', '长任务应处于 running 状态')
      return undefined
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合应产生模型请求')
      const firstText = requestText(requests[0])
      assert.ok(firstText.length > 0, '首个请求应包含模型可见文本')

      // 机制实际改变上下文：artifact 目录、claim-check 策略、job/缓存统计进入模型请求。
      assert.ok(firstText.includes(state.artifactId), '模型请求应看到本次 artifact id')
      assert.match(firstText, /Artifacts stored: \d+/, '模型请求应包含 artifact 目录')
      assert.match(firstText, /Jobs tracked: \d+; cache entries: \d+/, '模型请求应包含 job/缓存统计')
      assert.match(firstText, /Cite artifact ids instead of restating full payloads/, '模型请求应包含 claim-check 策略')
      assert.equal(firstText.includes(marker), false, '大对象正文不得进入模型请求')

      // 真实用户输入与宿主 runtime-context 分开统计。
      const runtimeContexts = []
      const humanMessages = []
      for (const event of events || []) {
        if (!event || event.type !== 'user/message') continue
        const kind = eventSourceKind(event)
        const text = eventText(event)
        if (kind === 'runtime-context') runtimeContexts.push(text)
        else humanMessages.push(text)
      }
      assert.ok(runtimeContexts.length >= 1, '应存在宿主追加的 source.kind=runtime-context 消息')
      assert.ok(
        runtimeContexts.some((text) => text.includes(state.artifactId)),
        'runtime-context 快照应携带本次 artifact id',
      )
      assert.equal(
        humanMessages.filter((text) => text.includes('只引用 artifact id')).length,
        1,
        '真实用户输入应只出现一次（不得把宿主上下文算作用户重复输入）',
      )

      // 阶段二：真实服务调用——确认模型只见摘要，全量仍可回取，任务状态仍可轮询。
      const full = svc.store.getArtifact(state.artifactId)
      assert.equal(full.payload.marker, marker, '完整载荷应保留在服务端')
      assert.equal(full.payload.rows.length, 60, '全分辨率行数应完好')
      assert.equal(svc.store.cacheGet('readAcrossMatrix', full.payload).artifactRef, state.artifactId)
      assert.equal(svc.store.getJob(state.jobId).progress, 0.5, 'job 状态应可从真实 store 轮询')
      return undefined
    },
  })

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 应返回 requests 与 events')
  assert.equal(typeof entryId, 'string', '集成检查应收到当前 Entry ID 字符串（不用于限制触发）')
}