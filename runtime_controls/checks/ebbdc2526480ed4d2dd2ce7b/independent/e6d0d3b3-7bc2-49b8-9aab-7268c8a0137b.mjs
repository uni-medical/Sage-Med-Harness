// LOCKED: false
/**
 * 独立验收检查：PathAgent 显式解析状态（contextMemory）外部记忆。
 *
 * 契约来源：Entry dsh-plugin:user/added/b78687384377923334b6ee46（role contextMemory）
 * 的 paper §3 状态 S_t / Algorithm 1 Merge(S_1..S_t) 与 manifest capabilities：
 *   - 记忆条目按 (magnification, x, y) 去重，incoming 覆盖旧 description；
 *   - 每轮追加 action/finding 记录，渲染结果同时给出条目与轮次轨迹；
 *   - 在已累积状态上继续合并时，动作/发现不得重复计数（旧 Entry 的真实失败点）；
 *   - 容量裁剪保留最新轮次，但保留完整 action/finding 轨迹索引；
 *   - 每个真实会话独立一份记忆，不得跨会话泄漏；
 *   - 记忆经系统提示（section/context）注入，而不是只存在于插件内部。
 *
 * 本文件只用真实 DSH 主机对象（ctx.agents / ctx.systemPrompt.assemble / runTask），
 * 不含 mock ctx、不复制 tests.mjs、不调用外部模型服务。
 * 公开服务名与调用约定（修复方必须满足）：
 *   ctx.pathagentStateMemory = { appendRound(session, action, entries), getState(session),
 *                                setState(session, state), render(session), clear(session) }
 *   session 为真实 Agent 的 session 句柄（或 session.id 字符串）。
 *   记忆注入方式二选一：agent 作用域注册（agent.ctx.systemPrompt.*），
 *   或全局注册并读取 assemble context 的真实 agent 会话；两者都必须按会话隔离。
 */

const CAP_ROUNDS = 40
const FILLER = 'z'.repeat(1000)

function promptParts(assembly) {
  const parts = []
  for (const item of [...(assembly?.sections ?? []), ...(assembly?.contexts ?? [])]) {
    parts.push({name: String(item?.name ?? ''), text: typeof item?.text === 'string' ? item.text : ''})
  }
  return parts
}

function promptText(assembly) {
  return promptParts(assembly)
    .map(part => part.text)
    .join('\n')
}

function lineWith(text, marker) {
  return text.split('\n').find(line => line.includes(marker)) ?? ''
}

function countOccurrences(text, pattern) {
  return (text.match(pattern) ?? []).length
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(block => (typeof block?.text === 'string' ? block.text : '')).join('\n')
  return ''
}

function expectThrow(assert, fn, label) {
  let threw = false
  try {
    fn()
  } catch {
    threw = true
  }
  assert.ok(threw, label)
}

function memoryService(ctx, assert) {
  const service = ctx?.pathagentStateMemory
  assert.ok(service && typeof service === 'object', 'contextMemory 插件必须通过真实 ctx.provide 暴露 pathagentStateMemory 服务')
  for (const method of ['appendRound', 'getState', 'render']) {
    assert.equal(typeof service[method], 'function', `pathagentStateMemory.${method} 必须是可调用函数`)
  }
  return service
}

function scopedService(agent, fallback) {
  const service = agent?.ctx?.pathagentStateMemory
  return service && typeof service.appendRound === 'function' ? service : fallback
}

function stateOf(service, session) {
  return service.getState(session)
}

function renderOf(service, session) {
  return service.render(session)
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory', '本检查只适用于 contextMemory 角色')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定真实 Entry')
  assert.equal(typeof ctx?.agents?.create, 'function', '需要真实 agents.create 才能建立会话级记忆')
  assert.equal(typeof ctx?.systemPrompt?.assemble, 'function', '需要真实 systemPrompt.assemble 才能验证提示注入')

  const service = memoryService(ctx, assert)
  const tag = globalThis.crypto.randomUUID().slice(0, 8).toUpperCase()
  const denseMarker = `ZZTOPDENSE${tag}`
  const nucleiMarker = `ZZNUCLEI${tag}`
  const otherMarker = `ZZOTHER${tag}`
  const exploreAction = `explore-${tag}`
  const zoomAction = `zoom-${tag}`

  const handles = []
  const createAgent = async () => {
    const handle = await ctx.agents.create({sessionId: globalThis.crypto.randomUUID(), meta: {cwd: process.cwd()}})
    handles.push(handle)
    assert.ok(handle?.agent?.session?.id, 'agents.create 必须返回真实 Agent 会话句柄')
    return handle
  }

  try {
    const first = await createAgent()
    const second = await createAgent()
    const svcA = scopedService(first.agent, service)
    const svcB = scopedService(second.agent, service)
    const sessionA = first.agent.session
    const sessionB = second.agent.session

    // 1) 逐轮状态：5x 与 40x 同坐标是不同条目；同放大倍数同坐标的重复观测覆盖 description 而不是新增条目。
    svcA.appendRound(sessionA, exploreAction, [
      {magnification: 5, location: {x: 123456, y: 654321}, description: `${denseMarker} dense tumor cell nests`},
    ])
    svcA.appendRound(sessionA, zoomAction, [
      {magnification: 40, location: {x: 123456, y: 654321}, description: `${nucleiMarker} hyperchromatic nuclei`},
      {magnification: 5, location: {x: 123456, y: 654321}, description: `${denseMarker} dense tumor cell nests (round 2 revisit)`},
    ])
    const merged = stateOf(svcA, sessionA)
    assert.equal(merged.entries.length, 2, '同一 (magnification,x,y) 的跨轮观测必须去重，5x 与 40x 各保留一条')
    assert.equal(merged.round, 2, 'appendRound 必须按轮次推进状态')
    assert.equal(merged.actions.length, 2, '每轮必须追加一条 action 记录，且不得重复')
    assert.equal(merged.findings.length, 2, '每轮必须追加一条 finding 记录，且不得重复')

    const rendered = renderOf(svcA, sessionA)
    assert.match(rendered, new RegExp(denseMarker), '渲染必须包含去重后保留的条目')
    assert.match(rendered, new RegExp(nucleiMarker), '渲染必须包含第二个放大倍数的条目')
    assert.equal(countOccurrences(rendered, new RegExp(denseMarker, 'g')), 1, '同一 (magnification,x,y) 在渲染结果中只应出现一次')
    assert.equal(countOccurrences(rendered, new RegExp(exploreAction, 'g')), 1, '动作轨迹 explore 应出现且只出现一次')
    assert.equal(countOccurrences(rendered, new RegExp(zoomAction, 'g')), 1, '动作轨迹 zoom 应出现且只出现一次')

    // 2) 在已累积状态上继续合并（论文 Merge(S_1..S_t)）：动作/发现不得重复计数。
    const cumulative = {
      entries: [{magnification: 5, location: {x: 11, y: 22}, description: `${denseMarker} cumulative round 1`}],
      actions: [{round: 1, action: `${exploreAction}-cumulative`}, {round: 2, action: `${zoomAction}-cumulative`}],
      findings: [{round: 1, keys: ['5|11|22']}, {round: 2, keys: ['5|11|22']}],
      round: 2,
    }
    svcB.setState(sessionB, cumulative)
    const restored = stateOf(svcB, sessionB)
    assert.equal(restored.actions.length, 2, 'setState 后读回的动作记录必须保持 2 条，不得重复')
    assert.equal(restored.findings.length, 2, 'setState 后读回的发现记录必须保持 2 条，不得重复')
    svcB.appendRound(sessionB, `${exploreAction}-round3`, [
      {magnification: 5, location: {x: 11, y: 22}, description: `${nucleiMarker} cumulative round 3`},
    ])
    const extended = stateOf(svcB, sessionB)
    assert.equal(extended.actions.length, 3, '在累积状态上追加一轮只应新增一条动作（旧实现会重复计数）')
    assert.equal(extended.findings.length, 3, '在累积状态上追加一轮只应新增一条发现')
    assert.equal(extended.round, 3, '累积状态继续追加后 round 必须推进到 3')
    assert.equal(extended.entries.length, 1, '同 (magnification,x,y) 的累积条目必须保持去重')

    // 3) 会话隔离：第二个真实会话看不到第一个会话的记忆，反向亦然。
    svcB.clear(sessionB)
    assert.equal(stateOf(svcB, sessionB).entries.length, 0, 'clear 后会话记忆必须为空')
    const secondText = promptText(await ctx.systemPrompt.assemble({agent: second.agent, scope: second.agent}))
    assert.doesNotMatch(secondText, new RegExp([denseMarker, nucleiMarker].join('|')), '会话 B 的组装提示不得包含会话 A 的记忆')

    svcA.appendRound(sessionA, `${exploreAction}-round3`, [
      {magnification: 5, location: {x: 999, y: 888}, description: `${otherMarker} only in session A`},
    ])
    const firstText = promptText(await ctx.systemPrompt.assemble({agent: first.agent, scope: first.agent}))
    assert.match(firstText, new RegExp(otherMarker), '会话 A 的组装提示必须包含它自己的记忆')
    const secondTextAfter = promptText(await ctx.systemPrompt.assemble({agent: second.agent, scope: second.agent}))
    assert.doesNotMatch(secondTextAfter, new RegExp(otherMarker), '写入会话 A 后，会话 B 的组装提示仍不得包含会话 A 的记忆')
    assert.doesNotMatch(secondTextAfter, new RegExp([denseMarker, nucleiMarker].join('|')), '会话 B 的组装提示不得包含任何来自会话 A 的条目')

    // 4) 提示注入必须按条目字段与轮次轨迹可见，而不是只暴露"有条目"。
    const renderedText = promptText(await ctx.systemPrompt.assemble({agent: first.agent, scope: first.agent}))
    assert.equal(countOccurrences(renderedText, /123456/g), 1, '同一坐标去重后只应在组装提示中渲染一次')
    assert.ok(lineWith(renderedText, nucleiMarker).includes('40'), '40x 条目行必须保留放大倍数')
    assert.ok(lineWith(renderedText, denseMarker).includes('5'), '5x 条目行必须保留放大倍数')
    assert.ok(lineWith(renderedText, nucleiMarker).includes('654321'), '条目行必须保留坐标 y')
    assert.equal(countOccurrences(renderedText, new RegExp(exploreAction, 'g')), 2, '会话 A 的两轮 explore 动作都必须在组装提示中可见')

    // 5) 非法条目被拒绝，且拒绝后状态不被污染。
    const before = stateOf(svcA, sessionA)
    expectThrow(assert, () => svcA.appendRound(sessionA, zoomAction, [{magnification: 0, location: {x: 1, y: 1}, description: 'bad magnification'}]), '放大倍数为 0 的条目必须被拒绝')
    expectThrow(assert, () => svcA.appendRound(sessionA, zoomAction, [{magnification: 5, location: {x: 1}, description: 'missing y'}]), '缺少坐标的条目必须被拒绝')
    const after = stateOf(svcA, sessionA)
    assert.equal(after.entries.length, before.entries.length, '被拒绝的条目不得进入状态')
    assert.equal(after.round, before.round, '被拒绝的追加不得推进轮次')
    assert.equal(after.actions.length, before.actions.length, '被拒绝的追加不得追加动作记录')

    // 6) 容量上限：保留最新轮次，但保留完整 action/finding 轨迹（论文 S_t 的压缩语义）。
    for (let index = 1; index <= CAP_ROUNDS; index++) {
      const marker = `CAP${tag}${String(index).padStart(2, '0')}`
      svcB.appendRound(sessionB, `capture-${tag}-${index}`, [
        {magnification: 5, location: {x: index, y: 0}, description: `${marker} ${FILLER}`},
      ])
    }
    const capped = renderOf(svcB, sessionB)
    const newest = `CAP${tag}${String(CAP_ROUNDS).padStart(2, '0')}`
    const oldest = `CAP${tag}01`
    assert.ok(capped.includes(newest), '容量裁剪必须保留最新轮次条目')
    assert.ok(!capped.includes(oldest), '容量裁剪必须丢弃最旧轮次条目（默认 maxChars/maxEntries 生效）')
    assert.equal(countOccurrences(capped, new RegExp(`capture-${tag}-1\\b`, 'g')), 1, '容量裁剪后必须保留动作轨迹索引，且不重复')
  } finally {
    for (const handle of handles) {
      try {
        handle?.agent?.cancel?.({kind: 'user'})
      } catch {}
      try {
        await handle?.dispose?.()
      } catch {}
    }
  }
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory', '本检查只适用于 contextMemory 角色')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定真实 Entry')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask（真实 Agent 回合 + 确定性模型）')

  const tag = globalThis.crypto.randomUUID().slice(0, 8).toUpperCase()
  const markerA = `ZZINTA${tag}`
  const markerB = `ZZINTB${tag}`
  const prompt = 'pathagent 状态记忆集成检查：只回复 OK'
  const service = memoryService(ctx, assert)

  const control = await runTask({prompt, responses: ['OK']})
  const viewA = await runTask({
    prompt,
    responses: ['OK'],
    before: agent => {
      const svc = scopedService(agent, service)
      svc.appendRound(agent.session, `explore-${tag}`, [
        {magnification: 5, location: {x: 777001, y: 888001}, description: `${markerA} session A 5x finding`},
      ])
      svc.appendRound(agent.session, `zoom-${tag}`, [
        {magnification: 40, location: {x: 777001, y: 888001}, description: `${markerA} session A 40x nuclei`},
      ])
    },
  })
  const viewB = await runTask({
    prompt,
    responses: ['OK'],
    before: agent => {
      scopedService(agent, service).appendRound(agent.session, `explore-${tag}`, [
        {magnification: 20, location: {x: 990002, y: 990003}, description: `${markerB} session B finding`},
      ])
    },
  })

  const systemText = result => {
    const messages = result?.requests?.[0]?.messages
    assert.ok(Array.isArray(messages) && messages.length > 0, '真实模型请求必须包含消息列表')
    const system = messages.filter(message => message?.role === 'system')
    assert.ok(system.length > 0, '真实模型请求必须包含系统提示消息')
    return system.map(messageText).join('\n')
  }

  const controlText = systemText(control)
  assert.ok(!controlText.includes(markerA) && !controlText.includes(markerB), '无记忆的会话系统提示不得包含任何记忆标记')

  const textA = systemText(viewA)
  assert.ok(textA.includes(markerA), '会话 A 的真实系统提示必须包含它刚写入的记忆')
  assert.ok(!textA.includes(markerB), '会话 A 的系统提示不得包含会话 B 的记忆')
  assert.ok(textA.includes('777001') && textA.includes('888001'), '会话 A 的系统提示必须带条目坐标')

  const textB = systemText(viewB)
  assert.ok(textB.includes(markerB), '会话 B 的真实系统提示必须包含它自己的记忆')
  assert.ok(!textB.includes(markerA), '会话 B 的系统提示不得包含会话 A 的记忆')

  for (const [label, result] of [['control', control], ['A', viewA], ['B', viewB]]) {
    assert.ok(result.events.some(event => event.type === 'turn/end'), `${label} 任务必须完成真实 Agent 回合`)
  }
}