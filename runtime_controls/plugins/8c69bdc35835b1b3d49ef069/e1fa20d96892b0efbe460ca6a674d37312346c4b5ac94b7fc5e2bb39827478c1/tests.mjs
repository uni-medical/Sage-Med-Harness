// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  name,
  inject,
  apply,
  projectView,
  renderView,
  isValidationPassed,
  renderMultiUnit,
  createMemoryStore
} from './index.mjs'

const A = { role: 'annotator', text: 'cluster markers: CD3D, CD3E, CD8A' }
const V_OK = { role: 'validator', text: 'markers consistent with T cell', status: 'ok' }
const V_FAIL = { role: 'validator', text: 'marker mismatch: CD19 present', status: 'failed' }
const S = { role: 'scoring', text: 'score 88' }

const SERVICE_NAME = 'cassia-selective-memory:memory'
const CONTEXT_NAME = 'cassia-selective-memory:selective-view'
const SERVICE_METHODS = ['append', 'view', 'text', 'clear']

function makeFakeCtx() {
  const contexts = []
  const sections = []
  const provided = new Map()
  return {
    contexts,
    sections,
    provided,
    systemPrompt: {
      context(spec) { contexts.push(spec) },
      section(spec) { sections.push(spec) },
      assemble() {
        return {
          sections: sections.map((s) => ({ name: s.name, text: typeof s.text === 'function' ? s.text() : s.text })),
          contexts: contexts.map((c) => ({ name: c.name, text: typeof c.text === 'function' ? c.text() : c.text })),
          variables: {},
          tools: []
        }
      }
    },
    provide(key, value) { provided.set(key, value) }
  }
}

test('exports name and inject', () => {
  assert.equal(name, 'cassia-selective-memory')
  assert.deepEqual(inject, ['systemPrompt'])
})

test('projectView: annotator and validator see full history', () => {
  const entries = [A, V_FAIL, A, V_OK]
  assert.equal(projectView(entries, 'annotator').length, 4)
  assert.equal(projectView(entries, 'validator').length, 4)
})

test('projectView: scoring sees full history', () => {
  const entries = [A, V_OK, S]
  assert.equal(projectView(entries, 'scoring').length, 3)
  assert.equal(projectView([...entries, { role: 'formatting', text: 'formatted: CD8 T cell' }], 'scoring').length, 4)
})

test('projectView: formatting success path keeps only final annotator and validator', () => {
  const entries = [A, V_FAIL, { role: 'annotator', text: 'revised' }, V_OK]
  const view = projectView(entries, 'formatting', { validationPassed: true })
  assert.equal(view.length, 2)
  assert.equal(view[0].text, 'revised')
  assert.equal(view[1].text, V_OK.text)
})

test('projectView: formatting failure path keeps full history', () => {
  const entries = [A, V_FAIL]
  const view = projectView(entries, 'formatting', { validationPassed: false })
  assert.equal(view.length, 2)
})

test('projectView: formatting success path with no validator returns only annotator', () => {
  const view = projectView([A], 'formatting', { validationPassed: true })
  assert.equal(view.length, 1)
  assert.equal(view[0].role, 'annotator')
})

test('projectView: empty entries yields empty view', () => {
  assert.deepEqual(projectView([], 'scoring'), [])
})

test('projectView: rejects unknown role', () => {
  assert.throws(() => projectView([], 'nope'), TypeError)
})

test('projectView: rejects non-array entries', () => {
  assert.throws(() => projectView('x', 'scoring'), TypeError)
})

test('projectView: rejects entry with empty text', () => {
  assert.throws(() => projectView([{ role: 'annotator', text: '   ' }], 'scoring'), TypeError)
})

test('projectView: rejects invalid status', () => {
  assert.throws(() => projectView([{ role: 'annotator', text: 'x', status: 'weird' }], 'scoring'), TypeError)
})

test('projectView: does not mutate input', () => {
  const entries = [A, V_OK]
  const copy = JSON.parse(JSON.stringify(entries))
  projectView(entries, 'formatting', { validationPassed: true })
  assert.deepEqual(entries, copy)
})

test('renderView: empty view renders empty string', () => {
  assert.equal(renderView([], 'scoring'), '')
})

test('renderView: includes role labels and count', () => {
  const text = renderView([A, V_FAIL], 'formatting')
  assert.match(text, /formatting/)
  assert.match(text, /2 entries/)
  assert.match(text, /\[validator\/failed\]/)
})

test('renderView: singular entry wording', () => {
  const text = renderView([A], 'annotator')
  assert.match(text, /1 entry/)
})

test('isValidationPassed: true only when last validator is ok', () => {
  assert.equal(isValidationPassed([A, V_OK]), true)
  assert.equal(isValidationPassed([A, V_OK, V_FAIL]), false)
  assert.equal(isValidationPassed([A]), false)
  assert.equal(isValidationPassed([]), false)
})

test('renderMultiUnit: labels units and skips empty views', () => {
  const text = renderMultiUnit([
    { unitId: 'u1', consumerRole: 'scoring', view: [A] },
    { unitId: 'u2', consumerRole: 'scoring', view: [] }
  ])
  assert.match(text, /## unit u1/)
  assert.doesNotMatch(text, /## unit u2/)
})

test('renderMultiUnit: rejects missing unitId', () => {
  assert.throws(() => renderMultiUnit([{ consumerRole: 'scoring', view: [] }]), TypeError)
})

test('store: units are isolated', () => {
  const store = createMemoryStore()
  store.append('u1', A)
  store.append('u2', { role: 'annotator', text: 'other unit' })
  assert.equal(store.size('u1'), 1)
  assert.equal(store.size('u2'), 1)
  assert.equal(store.view('u1', 'scoring')[0].text, A.text)
  assert.equal(store.view('u2', 'scoring')[0].text, 'other unit')
  assert.deepEqual(store.view('missing', 'scoring'), [])
})

test('store: validationPassed tracks last validator status', () => {
  const store = createMemoryStore()
  store.append('u1', A)
  store.append('u1', V_FAIL)
  assert.equal(store.snapshot('u1').validationPassed, false)
  store.append('u1', V_OK)
  assert.equal(store.snapshot('u1').validationPassed, true)
})

test('store: formatting view follows validation state', () => {
  const store = createMemoryStore()
  store.append('u1', A)
  store.append('u1', V_FAIL)
  assert.equal(store.view('u1', 'formatting').length, 2)
  store.append('u1', { role: 'annotator', text: 'revised' })
  store.append('u1', V_OK)
  assert.equal(store.view('u1', 'formatting').length, 2)
  assert.equal(store.view('u1', 'formatting')[0].text, 'revised')
})

test('store: clear removes unit', () => {
  const store = createMemoryStore()
  store.append('u1', A)
  assert.equal(store.clear('u1'), true)
  assert.equal(store.size('u1'), 0)
  assert.equal(store.clear('u1'), false)
})

test('store: rejects empty unitId', () => {
  const store = createMemoryStore()
  assert.throws(() => store.append('', A), TypeError)
})

test('apply: registers prefixed context and section, exposes service', () => {
  const ctx = makeFakeCtx()
  const service = apply(ctx, { defaultUnitId: 'cluster-1', consumerRole: 'scoring' })
  assert.ok(ctx.provided.has('cassia-selective-memory:memory'))
  assert.equal(ctx.contexts.length, 1)
  assert.equal(ctx.contexts[0].name, 'cassia-selective-memory:selective-view')
  assert.equal(ctx.sections.length, 1)
  assert.equal(ctx.sections[0].name, 'cassia-selective-memory:policy')
  assert.equal(typeof service.append, 'function')
})

test('apply: assembled context reflects appended entries immediately', () => {
  const ctx = makeFakeCtx()
  const service = apply(ctx, { defaultUnitId: 'cluster-1', consumerRole: 'scoring' })
  const before = ctx.systemPrompt.assemble()
  assert.equal(before.contexts[0].text, '')
  service.append('cluster-1', A)
  const after = ctx.systemPrompt.assemble()
  assert.match(after.contexts[0].text, /CD3D/)
  assert.equal(typeof after.contexts[0].text, 'string')
})

test('apply: rejects ctx without systemPrompt.context', () => {
  assert.throws(() => apply({}, {}), TypeError)
})

test('apply: rejects invalid consumerRole config', () => {
  assert.throws(() => apply(makeFakeCtx(), { consumerRole: 'bogus' }), TypeError)
})

/** 读取真实 systemPrompt 组装中已注册的选择性记忆 context（宿主 assemble 是异步的）。 */
async function assembleContext(ctx) {
  const assembly = await ctx.systemPrompt.assemble({})
  const contexts = assembly && Array.isArray(assembly.contexts) ? assembly.contexts : []
  return contexts.find((context) => context && context.name === CONTEXT_NAME)
}

function requireInstalledService(ctx, check) {
  check.ok(ctx && typeof ctx.reflect === 'object' && typeof ctx.reflect.get === 'function',
    'real ctx.reflect.get is required to read the already-installed plugin service')
  const service = ctx.reflect.get(SERVICE_NAME)
  check.ok(service && typeof service === 'object',
    `installed service ${SERVICE_NAME} must be registered; ctx.reflect.get returned ${String(service)}`)
  for (const method of SERVICE_METHODS) {
    check.equal(typeof service[method], 'function', `installed service ${SERVICE_NAME}.${method} must be callable`)
  }
  return service
}

/**
 * 行为式发现被注入 prompt 的单元：向候选单元写唯一标记，真实 assemble 中恰好命中一个。
 * 不重新 apply 插件，不使用硬编码配置。
 */
async function discoverPromptUnit(ctx, check, service, entryId) {
  const candidates = ['default', 'primary', 'unit-1', 'cluster-1']
  if (typeof entryId === 'string' && entryId.length > 0) candidates.push(`unit:${entryId}`, entryId)
  const markers = new Map()
  candidates.forEach((unit, index) => {
    const marker = `runtime-probe-${index}-${unit.replace(/[^a-zA-Z0-9]/g, '')}`
    markers.set(unit, marker)
    service.append(unit, { role: 'annotator', text: marker })
  })
  let context
  try {
    context = await assembleContext(ctx)
  } finally {
    for (const unit of candidates) service.clear(unit)
  }
  check.ok(context, `registered prompt context ${CONTEXT_NAME} must exist in real assembly`)
  const matched = candidates.filter((unit) => context.text.includes(markers.get(unit)))
  check.equal(matched.length, 1,
    `exactly one analysis unit must drive the prompt context, got ${JSON.stringify(matched)}; observed: ${String(context.text).slice(0, 300)}`)
  return matched[0]
}

/**
 * 数据：宿主已安装的真实插件服务与真实 systemPrompt 组装。
 * 算法：只用 ctx.reflect.get 取得的服务写入/读取状态，核对真实 assemble 的投影，
 * 不再次 apply 同一插件，也不构造 fake ctx。
 */
export async function runtimeCheck(ctx, assertFn, meta = {}) {
  const check = assertFn || assert
  check.ok(ctx && typeof ctx === 'object', 'runtime ctx required')
  check.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt.assemble required')
  const entryId = meta && typeof meta.entryId === 'string' ? meta.entryId : ''

  const service = requireInstalledService(ctx, check)
  const registered = await assembleContext(ctx)
  check.ok(registered, `context ${CONTEXT_NAME} must be registered in real assemble`)
  check.equal(typeof registered.text, 'string', 'context text must be a string after assemble')

  const promptUnit = await discoverPromptUnit(ctx, check, service, entryId)
  const emptyContext = await assembleContext(ctx)
  check.equal(emptyContext.text, '', 'a cleared analysis unit must render an empty prompt context')

  const unit = `runtime-${randomUUID()}`
  const A1 = { role: 'annotator', text: 'markers: CD3D, CD3E, CD8A' }
  const VFAIL = { role: 'validator', text: 'marker mismatch: CD19 present', status: 'failed' }
  const A2 = { role: 'annotator', text: 'revised: CD8 T cell' }
  const VOK = { role: 'validator', text: 'markers consistent with CD8 T cell', status: 'ok' }

  try {
    service.append(unit, A1)
    service.append(unit, VFAIL)
    check.equal(service.view(unit, 'annotator').length, 2, 'annotator must share the full conversation history')
    check.equal(service.view(unit, 'validator').length, 2, 'validator must share the full conversation history')
    check.equal(service.view(unit, 'scoring').length, 2, 'scoring must read the full record')
    check.equal(service.view(unit, 'reporter').length, 2, 'reporter must read the full record')
    const failureView = service.view(unit, 'formatting')
    check.equal(failureView.length, 2, 'failed validation must give formatting the full history')
    check.equal(failureView[0].text, A1.text, 'failed formatting view must keep the original annotator output')
    check.equal(failureView[1].status, 'failed', 'failed formatting view must keep the failed validator verdict')

    service.append(unit, A2)
    service.append(unit, VOK)
    const successView = service.view(unit, 'formatting')
    check.equal(successView.length, 2, 'passed validation must give formatting only the final exchange')
    check.equal(successView[0].text, A2.text, 'formatting success view must start with the last annotator output')
    check.equal(successView[1].text, VOK.text, 'formatting success view must end with the last validator verdict')
    check.equal(service.view(unit, 'scoring').length, 4, 'scoring keeps the whole iterated history')

    // 最新判定双向驱动 formatting 投影。
    service.append(unit, { role: 'validator', text: 'recheck failed: ambiguous', status: 'failed' })
    check.equal(service.view(unit, 'formatting').length, 5, 'a later failed verdict must restore the full history')
    service.append(unit, { role: 'validator', text: 'recheck consistent', status: 'ok' })
    const recheck = service.view(unit, 'formatting')
    check.equal(recheck.length, 2, 'a later passing verdict must collapse formatting back to the final exchange')
    check.equal(recheck[1].text, 'recheck consistent', 'collapsed view must end with the latest validator verdict')

    // 真实 prompt 组装：动态 text 反映最新记录，且只包含配置的单元。
    service.append(promptUnit, A1)
    service.append(promptUnit, VFAIL)
    const failedContext = await assembleContext(ctx)
    check.ok(failedContext.text.includes(A1.text), 'appended annotator entry must reach real prompt assembly')
    check.ok(failedContext.text.includes('validator/failed'), 'failed validator label must reach real prompt assembly')
    service.append(promptUnit, A2)
    const latestContext = await assembleContext(ctx)
    check.ok(latestContext.text.includes(A2.text), 'each assemble must reflect the latest appended record')
    check.ok(!latestContext.text.includes('recheck consistent'), 'other analysis units must not leak into the prompt unit')

    service.append('runtime-other-unit', { role: 'annotator', text: 'other-unit-secret-marker' })
    const isolatedContext = await assembleContext(ctx)
    check.ok(!isolatedContext.text.includes('other-unit-secret-marker'), 'other units must not leak into the configured prompt unit')
    check.equal(service.view('runtime-other-unit', 'scoring').length, 1, 'the other unit still keeps its own record')
    check.deepEqual(service.view(`runtime-${randomUUID()}`, 'scoring'), [], 'unknown units read as empty')

    // 反例/边界：未知角色、空文本与非法状态必须被拒绝。
    let rejectedRole = false
    try {
      service.view(unit, 'bogus-role')
    } catch (error) {
      rejectedRole = error instanceof TypeError
    }
    check.ok(rejectedRole, 'unknown consumer role must be rejected with TypeError')

    let rejectedText = false
    try {
      service.append(unit, { role: 'annotator', text: '   ' })
    } catch (error) {
      rejectedText = error instanceof TypeError
    }
    check.ok(rejectedText, 'empty entry text must be rejected with TypeError')

    let rejectedStatus = false
    try {
      service.append(unit, { role: 'validator', text: 'x', status: 'unknown' })
    } catch (error) {
      rejectedStatus = error instanceof TypeError
    }
    check.ok(rejectedStatus, 'invalid entry status must be rejected with TypeError')
  } finally {
    service.clear(unit)
    service.clear('runtime-other-unit')
    service.clear(promptUnit)
  }

  const clearedAgain = await assembleContext(ctx)
  check.ok(clearedAgain, 'prompt context must stay registered after clearing the unit')
  check.equal(clearedAgain.text, '', 'a cleared unit must render an empty prompt context')
}
