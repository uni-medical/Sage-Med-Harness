// LOCKED: false
/**
 * 独立验收：contextMemory 插件（病例锚定上下文 / 工具观察有界缓冲 / 预算与压力测试模式的状态暴露）。
 * 只在真实安装后的 Profile 上通过 ctx 服务与真实 Agent 回合取证；不导入插件源码，不创建假 ctx，
 * 不按旧 Entry ID 或旧源码目录定位实现。
 */

const SERVICE = 'ctxmemory-case-anchor'
const ANCHOR = SERVICE + ':case-anchor'
const OBSERVATION = SERVICE + ':tool-observations'
const GROUNDING = /do not introduce symptoms, findings, diagnoses or treatments/i
const NO_FIELDS = /no case (fields|material)/i

/** 只读取消息 content 中的文本块，避免把 source/元数据里的同文本误当注入。 */
function messageText(messages) {
  const parts = []
  for (const message of messages ?? []) {
    const content = message && message.content
    if (typeof content === 'string') { parts.push(content); continue }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function occurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let at = haystack.indexOf(needle)
  while (at !== -1) { count += 1; at = haystack.indexOf(needle, at + needle.length) }
  return count
}

function contextText(assembled, name) {
  const entry = (assembled.contexts ?? []).find((candidate) => candidate && candidate.name === name)
  return entry && typeof entry.text === 'string' ? entry.text : undefined
}

function trimmedHeader(text) {
  return /(\d+) retained, (\d+) older observation\(s\) trimmed/.exec(text)
}

/** 真实 Profile：服务注册、提示装配、观察追加与裁剪均经真实宿主接口验证。 */
export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'systemPrompt.assemble must exist in the real host')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, 'the installed entry must publish its read-only state service under its declared name')
  for (const method of ['getCaseAnchor', 'getObservations', 'recordObservation', 'getBudgetMode', 'isUngrounded']) {
    assert.equal(typeof service[method], 'function', 'state service must expose ' + method + '()')
  }

  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(assembled.contexts) && assembled.contexts.length > 0, 'real assembly must resolve registered contexts')
  const anchor = contextText(assembled, ANCHOR)
  const digest = contextText(assembled, OBSERVATION)
  assert.equal(typeof anchor, 'string', 'case anchor context must be registered under the plugin prefix')
  assert.equal(typeof digest, 'string', 'observation digest context must be registered under the plugin prefix')
  assert.match(anchor, GROUNDING, 'anchor must carry the grounding constraint against unsupported content')
  assert.match(digest, /no tool observations/i, 'empty observation digest must state that no observation exists yet')
  const names = assembled.contexts.map((entry) => entry.name)
  assert.equal(new Set(names).size, names.length, 'registered context names must be unique, no duplicate injection')
  assert.equal(names.filter((name) => name === ANCHOR).length, 1)

  // 病例锚定：缺省未提供病例字段时不得臆造字段；装配结果必须确定且可重复。
  const anchorState = service.getCaseAnchor()
  assert.equal(anchorState.text, anchor, 'service view must equal the assembled context text')
  assert.equal(contextText(await ctx.systemPrompt.assemble({}), ANCHOR), anchor, 'anchor assembly must be deterministic')
  const fieldLines = anchor.split('\n').filter((line) => /^(chief complaint|history summary|pre-admission medications)\s*:/i.test(line))
  if (fieldLines.length === 0) {
    assert.match(anchor, NO_FIELDS, 'without supplied case fields the anchor must mark the case material unavailable')
  }
  for (const line of fieldLines) {
    assert.equal(occurrences(anchor, line), 1, 'each supplied case field must appear exactly once: ' + line.slice(0, 40))
  }

  // 工具观察：状态初值为空，空/空白输入被拒绝且不改变状态。
  const initial = service.getObservations()
  assert.deepEqual(initial, { entries: [], dropped: 0 }, 'observation state must start empty')
  assert.equal(service.recordObservation('   ').accepted, false, 'blank observations must be rejected')
  assert.equal(service.recordObservation('').accepted, false)
  assert.deepEqual(service.getObservations(), { entries: [], dropped: 0 })

  const first = service.recordObservation('Radiology report (CT, abdomen): hyperemic distended appendix')
  assert.equal(first.accepted, true)
  assert.equal(first.count, 1)
  const oneAssembled = await ctx.systemPrompt.assemble({})
  const oneDigest = contextText(oneAssembled, OBSERVATION)
  assert.ok(oneDigest.includes('hyperemic distended appendix'), 'recorded observation must appear in the next real assembly')
  assert.notEqual(oneDigest, digest, 'observation state change must change the assembled context')
  assert.ok(!digest.includes('hyperemic distended appendix'))

  // 条数预算：大量追加后有界保留最近观察，并记录被裁剪条数。
  for (let index = 0; index < 500; index += 1) service.recordObservation('observation-' + index)
  const bounded = service.getObservations()
  const appended = 501
  assert.ok(bounded.entries.length >= 1 && bounded.entries.length < appended, 'observation buffer must be count-bounded')
  assert.equal(bounded.dropped, appended - bounded.entries.length, 'reported trim count must equal removed observations')
  assert.ok(bounded.entries[bounded.entries.length - 1].includes('observation-499'), 'newest observation must be retained')
  assert.ok(!bounded.entries.some((entry) => entry.includes('hyperemic distended appendix')), 'oldest observation must be trimmed first')
  assert.ok(!bounded.entries.some((entry) => entry.includes('observation-0')), 'earliest bulk observation must be trimmed')
  const trimmedAssembled = await ctx.systemPrompt.assemble({})
  const trimmedDigest = contextText(trimmedAssembled, OBSERVATION)
  const header = trimmedHeader(trimmedDigest)
  assert.ok(header, 'digest must report retained and trimmed counts after trimming')
  assert.equal(Number(header[1]), bounded.entries.length, 'digest retained count must match real state')
  assert.equal(Number(header[2]), bounded.dropped, 'digest trimmed count must match real state')
  assert.ok(trimmedDigest.includes('observation-499'))
  assert.ok(!trimmedDigest.includes('hyperemic distended appendix'))

  // 字符预算：继续追加长观察后，保留正文总量有界，最近观察仍在。
  for (let index = 0; index < 40; index += 1) service.recordObservation('char-' + index + ':' + 'c'.repeat(3000))
  const charState = service.getObservations()
  const retainedChars = charState.entries.reduce((sum, entry) => sum + entry.length, 0)
  assert.ok(retainedChars < 40 * 3000, 'observation buffer must bound retained characters')
  assert.ok(charState.dropped >= bounded.dropped, 'trim count must not decrease')
  assert.ok(charState.entries[charState.entries.length - 1].startsWith('char-39:'), 'newest long observation must be retained')
  const charDigest = contextText(await ctx.systemPrompt.assemble({}), OBSERVATION)
  assert.ok(charDigest.includes('char-39:'), 'latest long observation must be visible in the assembled context')

  // 只读暴露：调用方修改返回数组不得改变插件内部状态。
  const snapshot = service.getObservations()
  snapshot.entries.push('tampered-value')
  assert.equal(service.getObservations().entries.length, charState.entries.length, 'observation query must return a defensive copy')

  // 预算与压力测试模式的状态可查询（模式本身由配置在装配期决定）。
  assert.equal(service.getBudgetMode(), 'full', 'default budget mode must be the full prompt')
  assert.equal(service.isUngrounded(), false, 'default case anchoring must stay grounded')
}

/** 真实 Agent 回合：观察追加与裁剪必须改变模型实际收到的上下文，而不仅是服务状态。 */
export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'contextMemory')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, 'installed entry must publish its state service in the integration profile')
  const assembled = await ctx.systemPrompt.assemble({})
  const anchor = contextText(assembled, ANCHOR)
  assert.equal(typeof anchor, 'string', 'case anchor context must be registered')
  assert.match(anchor, GROUNDING)
  const anchorLines = anchor.split('\n').filter((line) => line.trim().length > 0)

  let firstHeader = null
  const first = await runTask({
    prompt: 'Summarize what case material and tool observations are available for this encounter.',
    responses: ['Case material and observations summarized.'],
    before: () => {
      const result = service.recordObservation('Blood test: WBC 12.5 K/uL (reference 4.0-10.0)')
      assert.equal(result.accepted, true, 'recording one observation must succeed before the turn')
    },
    after: (agent, result) => {
      assert.equal(result.requests.length, 1, 'one deterministic text response must produce exactly one model request')
      const body = messageText(result.requests[0].messages)
      assert.ok(body.includes('Summarize what case material'), 'model request must carry the real user prompt')
      for (const line of anchorLines) {
        assert.ok(body.includes(line), 'model request must contain the assembled case anchor line: ' + line.slice(0, 60))
      }
      assert.ok(body.includes('WBC 12.5 K/uL'), 'recorded observation must reach the real model context')
      assert.match(body, /recorded tool observations/i)
      const state = service.getObservations()
      assert.equal(state.entries.length, 1, 'service state must reflect the appended observation')
      firstHeader = state
      const runtimeContexts = result.events.filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context')
      if (runtimeContexts.length > 0) {
        const appended = runtimeContexts.map((event) => messageText([event.data])).join('\n')
        assert.ok(appended.includes('WBC 12.5 K/uL'), 'runtime-context session message must carry the observation digest')
      }
    },
  })
  assert.ok(firstHeader, 'first turn must observe real plugin state')

  let secondState = null
  await runTask({
    prompt: 'Summarize the observations you can see now.',
    responses: ['Only the most recent observations remain available.'],
    before: () => {
      for (let index = 0; index < 500; index += 1) service.recordObservation('bulk-observation-' + index)
    },
    after: (agent, result) => {
      assert.equal(result.requests.length, 1)
      const body = messageText(result.requests[0].messages)
      for (const line of anchorLines) {
        assert.ok(body.includes(line), 'grounding anchor must still be assembled after state changes')
      }
      assert.ok(body.includes('bulk-observation-499'), 'newest observation must be visible to the model')
      assert.ok(!body.includes('WBC 12.5 K/uL'), 'trimmed older observation must no longer reach the model context')
      const state = service.getObservations()
      secondState = state
      assert.ok(state.dropped > firstHeader.dropped, 'real service must report additional trimming')
      const header = trimmedHeader(body)
      assert.ok(header, 'model context must state how many older observations were trimmed')
      assert.equal(Number(header[1]), state.entries.length, 'prompt retained count must match real service state')
      assert.equal(Number(header[2]), state.dropped, 'prompt trim count must match real service state')
      assert.equal(occurrences(body, anchorLines[anchorLines.length - 1]), 1, 'anchor must be injected once in a single request body')
    },
  })
  assert.ok(secondState, 'second turn must observe trimmed plugin state')
  assert.equal(service.getBudgetMode(), 'full')
  assert.equal(service.isUngrounded(), false)
}