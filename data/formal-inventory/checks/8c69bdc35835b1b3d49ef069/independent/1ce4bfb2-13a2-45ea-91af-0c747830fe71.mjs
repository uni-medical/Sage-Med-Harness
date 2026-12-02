// LOCKED: false
/**
 * 独立验收：CASSIA 选择性记忆上下文（contextMemory）。
 * 只通过当前真实 DSH 服务（ctx.reflect.get 的插件服务、ctx.systemPrompt.assemble）
 * 与真实 Agent 回合（runTask）验证机制；不导入插件纯函数、不构造 fake ctx、不复制自测。
 */

const SERVICE_NAME = 'cassia-selective-memory:memory'
const CONTEXT_NAME = 'cassia-selective-memory:selective-view'
// 只要求机制必需的服务面：写入、读取、渲染与清空。辅助接口（snapshot/unitIds/renderMultiUnit 等）
// 属于实现细节，不作为准入条件。
const SERVICE_METHODS = ['append', 'view', 'text', 'clear']
const HEADER = 'Selective memory view for'

/** 只读取真实消息 content 中的文本块，不递归整个对象。 */
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((message) => contentText(message && message.content)).join('\n')
}

function countOccurrences(text, needle) {
  let count = 0
  let from = 0
  while (from <= text.length) {
    const at = text.indexOf(needle, from)
    if (at === -1) break
    count += 1
    from = at + needle.length
  }
  return count
}

async function readContext(ctx) {
  const assembly = await ctx.systemPrompt.assemble({})
  const contexts = assembly && Array.isArray(assembly.contexts) ? assembly.contexts : []
  return contexts.find((context) => context && context.name === CONTEXT_NAME)
}

function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `declared service ${SERVICE_NAME} must be registered by the loaded plugin; ctx.reflect.get returned ${String(service)}`)
  for (const method of SERVICE_METHODS) assert.equal(typeof service[method], 'function', `service ${SERVICE_NAME}.${method} must be callable`)
  return service
}

/**
 * 通过真实服务与真实 prompt 组装发现“被注入 prompt 的单元”。
 * 一次只应有一个候选单元驱动该 context，这也验证了单元隔离。
 */
async function discoverPromptUnit(ctx, assert, service, entryId) {
  const candidates = ['default', 'primary', 'unit-1', 'cluster-1', `unit:${entryId}`, entryId]
  const markers = new Map()
  candidates.forEach((unit, index) => {
    const marker = `selective-memory-probe-${index}-${String(unit).replace(/[^a-zA-Z0-9]/g, '')}`
    markers.set(unit, marker)
    service.append(unit, {role: 'annotator', text: marker})
  })
  let context
  try {
    context = await readContext(ctx)
  } finally {
    for (const unit of candidates) service.clear(unit)
  }
  assert.ok(context, `registered prompt context ${CONTEXT_NAME} must exist in real assembly`)
  const matched = candidates.filter((unit) => context.text.includes(markers.get(unit)))
  assert.equal(matched.length, 1, `exactly one analysis unit must drive the prompt context, got ${JSON.stringify(matched)}; observed context: ${String(context.text).slice(0, 300)}`)
  return matched[0]
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory')
  assert.ok(ctx && typeof ctx === 'object', 'real DSH ctx required')
  const service = requireService(ctx, assert)
  assert.ok(await readContext(ctx), `context ${CONTEXT_NAME} must be registered in real systemPrompt assembly`)
  const promptUnit = await discoverPromptUnit(ctx, assert, service, entryId)

  // 同一单元内按角色投影：annotator/validator/scoring/reporter 全历史，formatting 依验证状态。
  const unit = 'review-selective-unit'
  const A1 = {role: 'annotator', text: 'markers: CD3D, CD3E, CD8A'}
  const VFAIL = {role: 'validator', text: 'marker mismatch: CD19 present', status: 'failed'}
  const A2 = {role: 'annotator', text: 'revised: CD8 T cell'}
  const VOK = {role: 'validator', text: 'markers consistent with CD8 T cell', status: 'ok'}
  service.append(unit, A1)
  service.append(unit, VFAIL)
  assert.equal(service.view(unit, 'annotator').length, 2, 'annotator must share the full conversation history')
  assert.equal(service.view(unit, 'validator').length, 2, 'validator must share the full conversation history')
  assert.equal(service.view(unit, 'scoring').length, 2, 'scoring must read the full record')
  assert.equal(service.view(unit, 'reporter').length, 2, 'reporter must read the full record')
  const failureView = service.view(unit, 'formatting')
  assert.equal(failureView.length, 2, 'failed validation must give formatting the full history')
  assert.equal(failureView[0].text, A1.text, 'failed formatting view must keep the original annotator output')
  assert.equal(failureView[1].status, 'failed', 'failed formatting view must keep the failed validator verdict')

  service.append(unit, A2)
  service.append(unit, VOK)
  const successView = service.view(unit, 'formatting')
  assert.equal(successView.length, 2, 'passed validation must give formatting only the final exchange')
  assert.equal(successView[0].text, A2.text, 'formatting success view must start with the last annotator output')
  assert.equal(successView[1].text, VOK.text, 'formatting success view must end with the last validator verdict')
  assert.equal(service.view(unit, 'annotator').length, 4, 'annotator keeps the whole iterated history')
  assert.equal(service.view(unit, 'validator').length, 4, 'validator keeps the whole iterated history')
  assert.equal(service.view(unit, 'scoring').length, 4, 'scoring keeps the whole iterated history')
  assert.equal(service.view(unit, 'reporter').length, 4, 'reporter keeps the whole iterated history')

  const formattingText = service.text(unit, 'formatting')
  assert.ok(formattingText.includes(`${HEADER} formatting`), 'rendered projection must name the consumer role')
  assert.ok(formattingText.includes('[annotator]'), 'rendered projection must label entry roles')
  assert.ok(formattingText.includes(A2.text), 'rendered projection must carry the projected entry text')

  // 最新 validator 判定必须驱动 formatting 视图切换。
  service.append(unit, {role: 'validator', text: 'recheck failed: ambiguous', status: 'failed'})
  assert.equal(service.view(unit, 'formatting').length, 5, 'a later failed verdict must restore the full history for formatting')
  service.append(unit, {role: 'validator', text: 'recheck consistent', status: 'ok'})
  const recheck = service.view(unit, 'formatting')
  assert.equal(recheck.length, 2, 'a later passing verdict must collapse formatting back to the final exchange')
  assert.equal(recheck[0].text, A2.text, 'collapsed view must still start with the last annotator output')
  assert.equal(recheck[1].text, 'recheck consistent', 'collapsed view must end with the latest validator verdict')

  // 单元隔离：跨单元读取返回空视图。
  assert.equal(service.view('review-other-unit', 'scoring').length, 0, 'cross-unit reads must be empty')
  assert.equal(service.text('review-other-unit', 'reporter'), '', 'cross-unit text must be empty')

  // 真实 prompt 组装：动态 text 必须反映最新记录，且只包含所配置的单元。
  service.append(promptUnit, A1)
  service.append(promptUnit, VFAIL)
  const failedContext = await readContext(ctx)
  assert.ok(failedContext.text.includes(A1.text), 'appended annotator entry must reach real prompt assembly')
  assert.ok(failedContext.text.includes('validator/failed'), 'failed validator label must reach real prompt assembly')
  service.append(promptUnit, A2)
  const latestContext = await readContext(ctx)
  assert.ok(latestContext.text.includes(A2.text), 'each assemble must reflect the latest appended record')
  service.append('review-other-unit', {role: 'annotator', text: 'other-unit-secret-marker'})
  const isolatedContext = await readContext(ctx)
  assert.ok(!isolatedContext.text.includes('other-unit-secret-marker'), 'other analysis units must not leak into the configured prompt unit')
  assert.equal(service.view('review-other-unit', 'annotator').length, 1, 'the other unit still keeps its own record')
  service.clear(promptUnit)
  const clearedContext = await readContext(ctx)
  assert.ok(clearedContext, 'prompt context must stay registered after clearing the unit')
  assert.equal(clearedContext.text, '', 'a cleared unit must render an empty prompt context')

  // 反例/边界：未知角色与空文本必须被拒绝。
  let rejectedRole = false
  try {
    service.view(unit, 'bogus-role')
  } catch (error) {
    rejectedRole = error instanceof TypeError
  }
  assert.ok(rejectedRole, 'unknown consumer role must be rejected with TypeError')
  let rejectedText = false
  try {
    service.append(unit, {role: 'annotator', text: '   '})
  } catch (error) {
    rejectedText = error instanceof TypeError
  }
  assert.ok(rejectedText, 'empty entry text must be rejected with TypeError')
  let rejectedStatus = false
  try {
    service.append(unit, {role: 'validator', text: 'x', status: 'unknown'})
  } catch (error) {
    rejectedStatus = error instanceof TypeError
  }
  assert.ok(rejectedStatus, 'invalid entry status must be rejected with TypeError')
}

/** 真实 Agent 回合：先空记忆，再写入本单元记录，验证模型可见上下文随真实服务状态变化。 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires runTask')
  const service = requireService(ctx, assert)
  assert.ok(await readContext(ctx), `context ${CONTEXT_NAME} must be registered in the integration profile`)
  const promptUnit = await discoverPromptUnit(ctx, assert, service, entryId)

  const annotatorEntry = 'markers: CD3D, CD3E, CD8A (T cell)'
  const failedEntry = 'validation failed: CD19 present, marker mismatch'

  // 阶段 1：空记忆不得向模型注入选择性记忆文本。
  await runTask({
    prompt: '汇总当前分析单元已有的记录。',
    responses: ['当前分析单元暂无记录可汇总。'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && typeof agent.followup === 'function', 'before must receive a real Agent handle')
      const context = await readContext(ctx)
      assert.ok(context, 'prompt context must exist before the turn')
      assert.equal(context.text, '', 'an empty analysis unit must not inject selective memory context')
      assert.equal(service.text(promptUnit, 'annotator'), '', 'real service must report an empty view for the empty unit')
    },
    after: (agent, result) => {
      assert.ok(result.requests.length >= 1, 'baseline turn must produce a real model request')
      const text = requestText(result.requests[result.requests.length - 1])
      assert.ok(text.length > 0, 'baseline request must carry real messages')
      assert.equal(countOccurrences(text, HEADER), 0, 'empty memory must not appear in model-visible messages')
      assert.equal(service.view(promptUnit, 'scoring').length, 0, 'real service state stays empty after the baseline turn')
    }
  })

  // 阶段 2：真实服务写入失败验证记录后，模型请求必须携带该单元的投影视图。
  await runTask({
    prompt: '根据上下文汇总本单元的分析记录。',
    responses: ['已根据选择性记忆视图汇总 annotator 与 validator 的记录。'],
    before: (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && typeof agent.followup === 'function', 'before must receive a real Agent handle')
      service.append(promptUnit, {role: 'annotator', text: annotatorEntry})
      service.append(promptUnit, {role: 'validator', text: failedEntry, status: 'failed'})
      assert.equal(service.view(promptUnit, 'formatting').length, 2, 'failed validation must keep the full history for formatting')
    },
    after: (agent, result) => {
      const request = result.requests[result.requests.length - 1]
      const text = requestText(request)
      assert.ok(text.includes(HEADER), 'selective memory projection must appear in the model-visible context')
      assert.equal(countOccurrences(text, HEADER), 1, 'the projection must appear exactly once in one real request')
      assert.ok(text.includes(annotatorEntry), 'the annotator entry must reach the model request')
      assert.ok(text.includes(failedEntry), 'the failed validator entry must reach the model request')
      assert.ok(text.includes('[validator/failed]'), 'failed validation must be labeled in the model-visible view')

      const header = new RegExp(`${HEADER} ([a-z]+) \\((\\d+) entr(?:y|ies)\\)`).exec(text)
      assert.ok(header, 'model-visible projection must carry its consumer role and entry count')
      const projectedRole = header[1]
      const projectedCount = Number(header[2])
      assert.equal(service.view(promptUnit, projectedRole).length, projectedCount, 'model-visible projection must match the real service projection for that role')
      assert.equal(service.view(promptUnit, 'formatting').length, 2, 'post-turn service state must still reflect the failed validation path')
      assert.equal(service.view(promptUnit, 'annotator').length, 2, 'post-turn annotator view must hold both entries')
    }
  })
}