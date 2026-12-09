// LOCKED: false
/**
 * 独立验收：PathAgent 自反思证据充分性评价器（harness role: evaluationFeedback）。
 *
 * 论文依据（PathAgent, Algorithm 1 / §3.2–3.5）：
 *  - Executor 每一步输出预测与结构化反思，反思只允许 Yes/No；
 *  - No 时给出缺失信息、是否放大、放大倍数与位置；
 *  - 评价器据反思决定 conclude / zoom / explore，并驱动下一轮；
 *  - 证据充分（Yes）即结束，连续不足达到上限 T（论文 5）结束。
 *
 * 真实接入（本检查的验收契约）：
 *  - 反思是模型输出的一部分，在 DSH 里由真实 assistant/message 事件承载（source.kind=model），
 *    评价器必须从真实模型输出中解析反思，而不是依赖宿主不认识的必需自定义事件；
 *  - 评价器通过原生 agent.followup 把缺失信息与放大证据交回同一 Agent，驱动真实第二次模型请求；
 *  - 如插件额外持久化审计记录，必须使用 SDK 支持的 plugin: 命名 + ignorable:true，
 *    从而可被原生 sessionQuery.readSession 读回（旧 pathagent/reflect 非 ignorable 写法已被本检查拒绝）；
 *  - 检查不硬锁旧事件名、不导入被测源码、不伪造 ctx/模型请求。
 *
 * 说明：runtimeCheck 用真实 ctx 服务验证评价决策语义与真实 Session 追加；
 * integrationCheck 用 runTask 的真实 Agent 回合、确定性模型响应和原生 sessionQuery.readSession
 * 验证“反思 → 续轮/终止”确实驱动 DSH 执行。
 */

export const FIXTURE = Object.freeze({
  maxRounds: 5,
  initialPrompt:
    '请按 PathAgent 流程分析该 WSI：先给出当前预测与证据充分性判断（仅输出 JSON）；证据不足时依据反馈继续。',
  currentMagnification: '5x',
  zoomTo: '20x',
  location: [16016, 7240],
  missingInfo: 'Carcinoma',
  prediction: 'Grade II/III',
  finalPrediction: 'Grade III/III',
  boundaryZoomTo: '10x',
  boundaryLocation: [8, 16],
  sameMagnification: '5x',
  invalidLocation: [1],
  capTargets: ['10x', '20x', '40x', '80x', '160x'],
  capLocations: [[100, 200], [200, 400], [300, 600], [400, 800], [500, 1000]],
  runtimeMissingInfo: Object.freeze([
    Object.freeze({missing_info: 'Carcinoma', zoom_recommendation: 'Yes', 'zoom to': '20x', location: Object.freeze([16016, 7240])}),
    Object.freeze({missing_info: 'Tumor extent', zoom_recommendation: 'No'}),
  ]),
  overLimitRecords: 7,
})

/** 论文式 Executor 反思输出：证据不足 + 缺失信息 + 放大建议。 */
export function noReflection(fixture = FIXTURE) {
  return JSON.stringify({
    sufficient: 'No',
    prediction: fixture.prediction,
    currentMagnification: fixture.currentMagnification,
    missing_info: [
      {
        missing_info: fixture.missingInfo,
        zoom_recommendation: 'Yes',
        'zoom to': fixture.zoomTo,
        location: fixture.location,
      },
    ],
  })
}

/** 论文式 Executor 反思输出：证据充分。 */
export function yesReflection(fixture = FIXTURE) {
  return JSON.stringify({sufficient: 'Yes', prediction: fixture.finalPrediction})
}

/** 上限任务：T 轮连续不足，且每轮放大建议都严格高于上一轮当前倍数。 */
export function capReflections(fixture = FIXTURE) {
  return fixture.capTargets.map((zoomTo, index) =>
    JSON.stringify({
      sufficient: 'No',
      prediction: fixture.prediction,
      currentMagnification: index === 0 ? fixture.currentMagnification : fixture.capTargets[index - 1],
      missing_info: [
        {missing_info: fixture.missingInfo, zoom_recommendation: 'Yes', 'zoom to': zoomTo, location: fixture.capLocations[index]},
      ],
    })
  )
}

const SERVICE_CANDIDATES = [
  'pathagentSelfReflect',
  'pathagentEvaluator',
  'pathagentReflect',
  'pathagentReflection',
  'pathagentFeedback',
]

/** 只用源码声明的服务名读取真实服务；不枚举 reflect 存储。 */
function locateService(ctx, assert) {
  for (const key of SERVICE_CANDIDATES) {
    let value
    try {
      value = ctx.reflect.get(key)
    } catch {
      value = undefined
    }
    if (value && typeof value.record === 'function' && typeof value.snapshot === 'function' && typeof value.reset === 'function') {
      return {key, service: value}
    }
  }
  assert.fail(
    'PathAgent 自反思服务未注册：ctx.reflect.get 未返回带 record/snapshot/reset 的服务（候选：' +
      SERVICE_CANDIDATES.join(', ') +
      '）'
  )
}

function textOf(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function messagesOf(request) {
  return Array.isArray(request?.messages) ? request.messages : []
}

function requestText(request) {
  return messagesOf(request).map(textOf).join('\n')
}

function hasEvidence(text, fixture) {
  const value = String(text)
  return (
    value.includes(fixture.missingInfo) &&
    value.includes(fixture.zoomTo) &&
    value.includes(String(fixture.location[0])) &&
    value.includes(String(fixture.location[1]))
  )
}

/** 运行时段：真实服务 + 真实 Session，验证评价决策的语义、边界与终止后不再累计。 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'evaluationFeedback', 'entry role must be evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided')
  const {key, service} = locateService(ctx, assert)
  assert.match(key, /pathagent/i, 'service key must expose the PathAgent evaluator')
  const fixture = FIXTURE

  service.reset()
  let snap = service.snapshot()
  assert.deepEqual(snap.rounds, [], '初始不得有评价轮次')
  assert.equal(snap.terminated, false, '初始不得终止')
  assert.equal(snap.stopReason, null, '初始不得有终止原因')
  assert.equal(snap.maxRounds, 5, '论文循环上限必须为 T=5')

  // 真实 Session：非反思事件不得计入评价轮次；事件必须按 seq 单调追加。
  const cwd = process.cwd()
  const session = await ctx.sessions.create(undefined, {meta: {cwd}})
  assert.equal(typeof session.id, 'string', '真实会话必须有 id')
  assert.equal(session.header.cwd, cwd, '真实会话必须记录创建 cwd')
  const seqBefore = session.seq
  session.append(
    'user/message',
    {
      id: 'runtime-probe-' + Date.now(),
      role: 'user',
      content: [{type: 'text', text: '非反思输入：请继续检索，但这不是充分性判断'}],
      source: {kind: 'user'},
    },
    {surfaceOp: 'append'}
  )
  assert.equal(session.seq, seqBefore + 1, '真实会话事件必须按 seq 单调追加')
  assert.equal(service.snapshot().rounds.length, 0, '非反思会话事件不得计入评价轮次')

  // 1) 证据不足 + 有效放大：动作必须是 zoom，且缺失信息/倍数/位置被保留。
  const round1 = service.record({
    reflection: JSON.stringify({sufficient: 'No'}),
    prediction: fixture.prediction,
    currentMagnification: fixture.currentMagnification,
    missingInfo: JSON.stringify(fixture.runtimeMissingInfo),
  })
  assert.equal(round1.accepted, true, '证据不足反思必须被接受')
  assert.equal(round1.terminated, false, '单轮不足不得终止')
  snap = service.snapshot()
  assert.equal(snap.rounds.length, 1)
  assert.equal(snap.rounds[0].sufficient, 'No')
  assert.equal(snap.rounds[0].action, 'zoom', '有效放大建议必须驱动 zoom 动作')
  assert.equal(snap.rounds[0].prediction, fixture.prediction)
  assert.equal(snap.rounds[0].missingInfo.length, 2, '缺失信息必须全部保留')
  assert.equal(snap.rounds[0].missingInfo[0].missingInfo, fixture.missingInfo)
  assert.equal(snap.rounds[0].missingInfo[0].wantsZoom, true)
  assert.equal(snap.rounds[0].missingInfo[0].zoomTo, fixture.zoomTo)
  assert.deepEqual(snap.rounds[0].missingInfo[0].location, fixture.location)
  assert.equal(snap.rounds[0].missingInfo[1].wantsZoom, false)
  assert.equal(snap.terminated, false)

  // 2) 充分（带 JSON 围栏）：以 conclude 终止；第一轮放大证据仍保留。
  const round2 = service.record({reflection: '```json\n{"sufficient":"Yes"}\n```', prediction: fixture.finalPrediction})
  assert.equal(round2.accepted, true)
  assert.equal(round2.terminated, true, '证据充分必须终止循环')
  snap = service.snapshot()
  assert.equal(snap.rounds.length, 2)
  assert.equal(snap.rounds[1].action, 'conclude')
  assert.equal(snap.rounds[1].sufficient, 'Yes')
  assert.equal(snap.terminated, true)
  assert.match(String(snap.stopReason), /suffic/i, '终止原因必须表达证据充分')
  assert.deepEqual(snap.rounds[0].missingInfo[0].location, fixture.location, '终止后放大证据必须保留')
  assert.equal(snap.rounds[0].missingInfo[0].zoomTo, fixture.zoomTo)

  // 3) 终止后事件不得重启循环、不得追加轮次。
  const afterTermination = service.record({
    reflection: JSON.stringify({sufficient: 'No'}),
    currentMagnification: fixture.currentMagnification,
    missingInfo: JSON.stringify(fixture.runtimeMissingInfo),
  })
  assert.equal(afterTermination.accepted, false, '终止后不得再接受反思')
  assert.equal(service.snapshot().rounds.length, 2, '终止后不得追加轮次')
  assert.match(String(service.snapshot().stopReason), /suffic/i)

  // 4) 上限 T=5：连续 7 次不足只记录 5 轮并以轮次上限终止。
  service.reset()
  for (let index = 0; index < fixture.overLimitRecords; index++) {
    const result = service.record({
      reflection: JSON.stringify({sufficient: 'No'}),
      currentMagnification: fixture.currentMagnification,
      missingInfo: JSON.stringify([{missing_info: fixture.missingInfo, zoom_recommendation: 'Yes', 'zoom to': fixture.boundaryZoomTo, location: fixture.boundaryLocation}]),
    })
    if (index < fixture.maxRounds) {
      assert.equal(result.accepted, true, '上限内反思必须被接受: ' + (index + 1))
    } else {
      assert.equal(result.accepted, false, '达到 T=5 后第 ' + (index + 1) + ' 次不足不得再被接受')
      assert.match(String(result.reason), /terminat/i, '超限拒绝原因必须表达已终止')
    }
  }
  snap = service.snapshot()
  assert.equal(snap.rounds.length, 5, '连续不足必须在上限 T=5 处停止')
  assert.equal(snap.terminated, true)
  assert.match(String(snap.stopReason), /max|round|limit|cap/i, '终止原因必须表达轮次上限')

  // 5) 反例：非 JSON 反思不得判为充分或终止。
  service.reset()
  let negative = service.record({reflection: 'sufficient: yes', prediction: fixture.prediction})
  assert.equal(negative.accepted, true)
  assert.equal(negative.record.sufficient, null, '非 JSON 反思不得产生 Yes/No 结论')
  assert.equal(negative.record.action, 'explore', '无法解析的反思必须退化为 explore')
  assert.equal(service.snapshot().terminated, false)
  assert.equal(service.snapshot().stopReason, null)

  // 6) 反例：放大倍数不严格更高 -> 不得 zoom，不得终止。
  service.reset()
  negative = service.record({
    reflection: JSON.stringify({sufficient: 'No'}),
    currentMagnification: fixture.sameMagnification,
    missingInfo: JSON.stringify([{missing_info: fixture.missingInfo, zoom_recommendation: 'Yes', 'zoom to': fixture.sameMagnification, location: fixture.location}]),
  })
  assert.equal(negative.record.action, 'explore', '不更高的放大建议不得产生 zoom')
  assert.equal(negative.record.missingInfo.length, 0)
  assert.ok(negative.record.missingInfoReason, '非法放大必须给出原因')
  assert.equal(service.snapshot().terminated, false)

  // 7) 反例：位置不是二维有限数 -> 不得 zoom。
  service.reset()
  negative = service.record({
    reflection: JSON.stringify({sufficient: 'No'}),
    currentMagnification: fixture.currentMagnification,
    missingInfo: JSON.stringify([{missing_info: fixture.missingInfo, zoom_recommendation: 'Yes', 'zoom to': fixture.zoomTo, location: fixture.invalidLocation}]),
  })
  assert.equal(negative.record.action, 'explore', '非法位置不得产生 zoom')
  assert.equal(negative.record.missingInfo.length, 0)

  // 8) 边界：严格更高的放大仍必须成功（5x -> 10x）。
  service.reset()
  negative = service.record({
    reflection: JSON.stringify({sufficient: 'No'}),
    currentMagnification: fixture.currentMagnification,
    missingInfo: JSON.stringify([{missing_info: fixture.missingInfo, zoom_recommendation: 'Yes', 'zoom to': fixture.boundaryZoomTo, location: fixture.boundaryLocation}]),
  })
  assert.equal(negative.record.action, 'zoom', '严格更高的放大是合法边界')
  assert.equal(negative.record.missingInfo[0].zoomTo, fixture.boundaryZoomTo)
  assert.deepEqual(negative.record.missingInfo[0].location, fixture.boundaryLocation)

  // 9) 互斥：充分反思即使携带放大建议也必须 conclude，而不是 zoom。
  service.reset()
  const exclusive = service.record({
    reflection: JSON.stringify({sufficient: 'Yes'}),
    currentMagnification: fixture.currentMagnification,
    missingInfo: JSON.stringify([{missing_info: fixture.missingInfo, zoom_recommendation: 'Yes', 'zoom to': fixture.zoomTo, location: fixture.location}]),
  })
  assert.equal(exclusive.record.action, 'conclude', 'Yes 必须优先 conclude')
  assert.equal(exclusive.record.missingInfo.length, 0, '充分时不得把放大建议当作缺失信息')
  assert.equal(service.snapshot().terminated, true)

  service.reset()
}

/** 集成段：真实 Agent 回合 + 真实模型请求 + 原生会话读回。 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'evaluationFeedback', 'entry role must be evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0)
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask helper')
  const {service} = locateService(ctx, assert)
  const fixture = FIXTURE

  // 任务 1：不足 -> 原生 followup 驱动第二次真实模型请求；充分 -> 终止。
  await runTask({
    prompt: fixture.initialPrompt,
    responses: [noReflection(fixture), yesReflection(fixture)],
    before: (agent) => {
      service.reset()
      const clean = service.snapshot()
      assert.deepEqual(clean.rounds, [], '新任务开始前评价器必须为空')
      assert.equal(clean.terminated, false)
      assert.equal(clean.maxRounds, fixture.maxRounds)
      assert.ok(agent && typeof agent.id === 'string' && agent.id, 'runTask 必须提供真实 Agent')
    },
    after: async (agent, {requests, events}) => {
      // 1) 证据不足一轮后必须恰好多一次真实模型请求；Yes 后不得再请求。
      assert.equal(
        requests.length,
        2,
        '证据不足必须触发第二次真实模型请求，证据充分后必须停止（实际请求数 ' + requests.length + '）'
      )
      assert.equal(requestText(requests[0]).includes(fixture.missingInfo), false, '初始请求不得预置缺失信息')

      const secondMessages = messagesOf(requests[1])
      const feedbackMessages = secondMessages.filter((message) => message?.role === 'user' && hasEvidence(textOf(message), fixture))
      assert.equal(feedbackMessages.length, 1, '第二轮请求必须且只能携带一次评价器生成的放大反馈')
      const lastMessage = secondMessages.at(-1)
      assert.equal(lastMessage?.role, 'user', '放大反馈必须作为用户消息进入下一轮')
      assert.ok(hasEvidence(textOf(lastMessage), fixture), '反馈必须包含缺失信息、放大倍数与位置证据')

      // 2) 评价器状态：No -> zoom（保留放大证据）；Yes -> conclude 终止。
      const snap = service.snapshot()
      assert.equal(snap.rounds.length, 2, '两轮真实反思必须各记录一次，不得把反馈提示本身当作反思')
      assert.equal(snap.rounds[0].sufficient, 'No')
      assert.equal(snap.rounds[0].action, 'zoom', '真实模型给出有效放大建议时必须驱动 zoom')
      assert.equal(snap.rounds[0].missingInfo?.[0]?.zoomTo, fixture.zoomTo)
      assert.deepEqual(snap.rounds[0].missingInfo?.[0]?.location, fixture.location)
      assert.equal(snap.rounds[1].action, 'conclude')
      assert.equal(snap.terminated, true, '证据充分必须终止')
      assert.match(String(snap.stopReason), /suffic/i)

      // 3) 会话事件：两轮 assistant/message 必须来自真实模型（source.kind=model）。
      const assistantEvents = events.filter((event) => event.type === 'assistant/message')
      assert.equal(assistantEvents.length, 2, '两轮真实模型输出必须进入原生会话')
      for (const event of assistantEvents) {
        const message = event.data?.message
        assert.equal(message?.role, 'assistant')
        assert.equal(message?.source?.kind, 'model', 'assistant 消息必须来自真实模型，不得手工伪造')
        assert.equal(typeof message?.source?.provider, 'string')
        assert.equal(message?.source?.model, 'deterministic-integration')
        assert.ok(textOf(message).length > 0)
      }
      const firstAssistantText = textOf(assistantEvents[0].data?.message)
      assert.ok(firstAssistantText.includes(fixture.missingInfo), '真实模型反思输出必须原样进入会话')

      // 4) 原生读回：readSession 必须成功；审计记录必须 ignorable + plugin: 命名。
      const stored = (await ctx.sessionQuery.readSession(agent.id)).events
      assert.ok(Array.isArray(stored) && stored.length > 0, '原生 sessionQuery.readSession 必须能读回会话')
      assert.ok(stored.some((event) => event.type === 'request/header'), '会话必须包含真实模型请求头')
      assert.equal(stored.filter((event) => event.type === 'assistant/message').length, 2)
      for (const event of stored) {
        const type = String(event?.type ?? '')
        if (type.startsWith('plugin:')) {
          assert.equal(event.ignorable, true, '插件审计记录必须 ignorable:true，否则原生会话拒绝读回')
          assert.match(type, /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/, '插件审计记录必须符合 SDK 命名契约')
        } else if (/reflect|pathagent|evaluat/i.test(type)) {
          assert.fail('反思审计记录必须使用 SDK 支持的 plugin: 命名 + ignorable:true，实际事件 ' + type)
        }
      }
      const userEvents = stored.filter((event) => event.type === 'user/message')
      const feedbackEvents = userEvents.filter((event) => hasEvidence(textOf(event.data), fixture))
      assert.equal(feedbackEvents.length, 1, '评价器反馈必须作为一条真实用户消息写入会话，且只写一次')
      assert.equal(feedbackEvents[0].data?.source?.kind, 'user')
    },
  })

  // 任务 2：论文上限 T=5 —— 连续不足必须停止发起第 6 次模型请求。
  await runTask({
    prompt: fixture.initialPrompt,
    responses: capReflections(fixture),
    before: (agent) => {
      service.reset()
      assert.equal(service.snapshot().rounds.length, 0, '上限任务开始前评价器必须为空')
      assert.ok(agent && typeof agent.followup === 'function', 'runTask 必须提供真实 Agent')
    },
    after: (agent, {requests, events}) => {
      assert.equal(requests.length, fixture.maxRounds, '连续不足达到 T=5 后必须终止，不得发起第 6 次真实模型请求')
      const snap = service.snapshot()
      assert.equal(snap.rounds.length, fixture.maxRounds, '上限任务必须记录 T 轮')
      assert.equal(snap.terminated, true, '达到上限必须终止')
      assert.match(String(snap.stopReason), /max|round|limit|cap/i, '终止原因必须表达轮次上限')
      assert.equal(events.filter((event) => event.type === 'assistant/message').length, fixture.maxRounds)
    },
  })
}