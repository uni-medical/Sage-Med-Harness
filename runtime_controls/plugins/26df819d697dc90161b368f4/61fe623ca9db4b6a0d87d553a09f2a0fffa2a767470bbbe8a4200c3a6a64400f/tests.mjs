// LOCKED: false
// LOCKED: false
// 测试：确定性单元测试覆盖 δ/λ、内循环、图分析与局部图；runtimeCheck 在真实 DSH ctx 上验证已安装服务。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_DEFINITION,
  analyzeGraph,
  createOrchestrator,
  delta,
  runInnerLoop,
  transitionTriggered,
  validateDefinition,
} from './index.mjs'

const GRAPH = {
  states: ['intake', 'collect', 'route', 'done', 'parked', 'orphan'],
  initial: 'intake',
  defaultState: 'parked',
  correctState: 'done',
  finalStates: ['done'],
  maxAttempts: 4,
  transitions: [
    { id: 't_intake', from: 'intake', to: 'collect', conditions: [{ key: 'text', includes: '咳嗽' }, { key: 'fever', equals: true }] },
    { id: 't_collect', from: 'collect', to: 'route', conditions: [{ key: 'ready', equals: true }] },
    { id: 't_route', from: 'route', to: 'done', conditions: [{ key: 'routed', equals: true }] },
    { id: 't_loop', from: 'route', to: 'collect', conditions: [{ key: 'retry', equals: true }] },
    { id: 't_stuck', from: 'collect', to: 'parked', conditions: [{ key: 'stuck', equals: true }] },
    { id: 't_conf_a', from: 'parked', to: 'collect', conditions: [{ key: 'flag', equals: 1 }] },
    { id: 't_conf_b', from: 'parked', to: 'route', conditions: [{ key: 'flag', equals: 1 }] },
  ],
}

test('validateDefinition rejects illegal graphs with precise reasons', () => {
  assert.throws(() => validateDefinition({ ...GRAPH, states: [] }), /states|non-empty|状态/)
  assert.throws(() => validateDefinition({ ...GRAPH, initial: 'ghost' }), /initial|状态/)
  assert.throws(() => validateDefinition({ ...GRAPH, states: ['a', 'a'] }), /duplicate|重复/)
  assert.throws(() => validateDefinition({ ...GRAPH, transitions: [{ from: 'intake', to: 'ghost', conditions: [] }] }), /target|ghost|状态/)
  assert.throws(() => validateDefinition({ ...GRAPH, transitions: [{ from: 'ghost', to: 'intake', conditions: [] }] }), /source|ghost|状态/)
  assert.throws(() => validateDefinition({ ...GRAPH, maxAttempts: 0 }), /maxAttempts|attempt/)
  assert.throws(() => validateDefinition({ ...GRAPH, defaultState: 'ghost' }), /defaultState|状态/)
  assert.throws(() => validateDefinition({ ...GRAPH, finalStates: ['ghost'] }), /finalStates|状态/)
  assert.equal(validateDefinition(GRAPH), GRAPH)
  assert.equal(validateDefinition(DEFAULT_DEFINITION), DEFAULT_DEFINITION)
})

test('delta follows declaration order, AND conditions and the default fallback', () => {
  assert.equal(delta(GRAPH, 'intake', { text: '持续咳嗽', fever: true }), 'collect')
  assert.equal(delta(GRAPH, 'intake', { text: '持续咳嗽', fever: false }), 'parked')
  assert.equal(delta(GRAPH, 'intake', { text: '无关描述' }), 'parked')
  assert.equal(delta(GRAPH, 'route', { routed: true, retry: true }), 'done')
  assert.equal(delta(GRAPH, 'parked', { flag: 1 }), 'collect')
  assert.equal(delta(GRAPH, 'parked', { flag: 0 }), 'parked')
  assert.throws(() => delta(GRAPH, 'ghost', {}), /ghost|unknown|状态/)
  assert.equal(transitionTriggered([], {}), true)
  assert.equal(transitionTriggered([{ key: 'x', truthy: true }], { x: 1 }), true)
  assert.equal(transitionTriggered(['咳嗽'], { text: '我咳嗽三天了' }), true)
})

test('run executes λ per reached state and terminates at the correct or final state', () => {
  const calls = []
  const model = createOrchestrator(GRAPH)
  const action = (tag) => (w, info) => {
    calls.push({ tag, from: info.from, to: info.to, text: w.text })
    return 'ACTION_' + tag.toUpperCase()
  }
  model.registerAction('collect', action('collect'))
  model.registerAction('route', action('route'))
  model.registerAction('done', action('finish'))
  model.registerAction('parked', action('parked'))
  assert.throws(() => model.registerAction('ghost', () => ''), /ghost|unknown|状态/)
  assert.throws(() => model.registerAction('collect', 'not-a-function'), /function/)

  const matched = model.run({ text: '持续咳嗽', fever: true, ready: true, routed: true })
  assert.equal(matched.state, 'done')
  assert.equal(matched.terminated, true)
  assert.equal(matched.response, 'ACTION_FINISH')
  assert.equal(matched.trace.length, 3)
  assert.deepEqual(matched.trace.map((step) => [step.from, step.to]), [['intake', 'collect'], ['collect', 'route'], ['route', 'done']])
  assert.deepEqual(calls.map((call) => call.to), ['collect', 'route', 'done'])
  assert.ok(calls.every((call) => call.text === '持续咳嗽'))

  calls.length = 0
  const unmatched = model.run({ text: '无关描述' })
  assert.equal(unmatched.state, 'parked')
  assert.equal(unmatched.terminated, false)
  assert.equal(unmatched.trace.length, GRAPH.maxAttempts)
  assert.deepEqual(calls.map((call) => call.to), ['parked', 'parked', 'parked', 'parked'])
  assert.equal(unmatched.response, 'ACTION_PARKED')

  calls.length = 0
  const resumed = model.run({ routed: true }, { startState: 'route' })
  assert.equal(resumed.state, 'done')
  assert.equal(resumed.trace.length, 1)
  assert.throws(() => model.run({}, { startState: 'ghost' }), /ghost|unknown|状态/)
})

test('runInnerLoop keeps the same contract without a handle', () => {
  const result = runInnerLoop(GRAPH, { routed: true }, { startState: 'route', actions: { done: () => 'DONE' } })
  assert.equal(result.state, 'done')
  assert.equal(result.response, 'DONE')
  assert.equal(result.trace.length, 1)
})

test('analyzeGraph reports unreachable states, cycles and equivalent-condition conflicts', () => {
  const analysis = analyzeGraph(GRAPH)
  assert.deepEqual(analysis.unreachable, ['orphan'])
  assert.ok(analysis.cycles.length >= 1)
  assert.ok(analysis.cycles.some((cycle) => cycle.includes('collect') && cycle.includes('route')))
  assert.equal(analysis.conflicts.length, 1)
  assert.equal(analysis.conflicts[0].from, 'parked')
  assert.deepEqual([...analysis.conflicts[0].targets].sort(), ['collect', 'route'])
})

test('local graphs validate, list, deduplicate and execute under the same contract', () => {
  const local = {
    states: ['cardio_q1', 'cardio_q2'],
    initial: 'cardio_q1',
    defaultState: 'cardio_q2',
    correctState: 'cardio_q2',
    finalStates: ['cardio_q2'],
    maxAttempts: 2,
    transitions: [{ id: 'l1', from: 'cardio_q1', to: 'cardio_q2', conditions: [] }],
  }
  const model = createOrchestrator(GRAPH)
  model.registerLocalGraph('cardio', local)
  assert.deepEqual(model.listLocalGraphs(), ['cardio'])
  assert.throws(() => model.registerLocalGraph('cardio', local), /duplicate|重复/)
  assert.throws(() => model.registerLocalGraph('bad', { ...local, initial: 'ghost' }), /initial|状态/)
  const handle = model.localGraph('cardio')
  handle.registerAction('cardio_q2', () => 'CARDIO_DONE')
  const result = handle.run({})
  assert.equal(result.state, 'cardio_q2')
  assert.equal(result.terminated, true)
  assert.equal(result.response, 'CARDIO_DONE')
  assert.equal(model.getLocalGraph('cardio'), handle)
  assert.equal(model.runLocal('cardio', {}).state, 'cardio_q2')
})

/** 数据：真实 DSH ctx 与断言器；算法：只通过已安装服务与真实宿主接口验证机制，不使用伪 ctx。 */
export async function runtimeCheck(ctx, check) {
  check.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'runtimeCheck 必须收到真实 DSH ctx')
  const service = ctx.reflect.get('clarityFsm')
  check.ok(service, '插件必须注册 clarityFsm 服务')
  check.equal(typeof service.define, 'function', '服务必须提供运行时声明式定义入口 define')
  check.ok(service.defaultModel && typeof service.defaultModel.run === 'function', '无配置加载后必须持有可运行的内置 CLARITY 模型')

  const assembled = await ctx.systemPrompt.assemble({})
  check.ok(Array.isArray(assembled.sections), '真实 systemPrompt.assemble 必须返回 sections 数组')

  const model = service.define(GRAPH)
  check.equal(model.step('intake', { text: '持续咳嗽', fever: true }), 'collect')
  check.equal(model.step('intake', { text: '无关描述' }), 'parked')
  check.throws(() => model.step('ghost', {}), /ghost|unknown|状态/)

  model.registerAction('collect', (w) => 'COLLECT:' + w.text)
  model.registerAction('route', () => 'ROUTE')
  model.registerAction('done', () => 'DONE')
  model.registerAction('parked', () => 'PARKED')
  const matched = model.run({ text: '持续咳嗽', fever: true, ready: true, routed: true })
  check.equal(matched.state, 'done')
  check.equal(matched.terminated, true)
  check.equal(matched.response, 'DONE')
  check.deepEqual(matched.trace.map((step) => step.to), ['collect', 'route', 'done'])
  const unmatched = model.run({ text: '无关描述' })
  check.equal(unmatched.state, 'parked')
  check.equal(unmatched.terminated, false)
  check.equal(unmatched.trace.length, GRAPH.maxAttempts)

  const analysis = model.analyze()
  check.deepEqual(analysis.unreachable, ['orphan'])
  check.ok(analysis.cycles.some((cycle) => cycle.includes('collect') && cycle.includes('route')))
  check.equal(analysis.conflicts.length, 1)

  model.registerLocalGraph('cardio', {
    states: ['cardio_q1', 'cardio_q2'],
    initial: 'cardio_q1',
    correctState: 'cardio_q2',
    finalStates: ['cardio_q2'],
    maxAttempts: 2,
    transitions: [{ from: 'cardio_q1', to: 'cardio_q2', conditions: [] }],
  })
  check.deepEqual(model.listLocalGraphs(), ['cardio'])
  const local = model.localGraph('cardio')
  local.registerAction('cardio_q2', () => 'CARDIO_DONE')
  check.equal(local.run({}).state, 'cardio_q2')

  check.equal(typeof model.bind, 'function', 'FSM 句柄必须能把状态机绑定到真实 Agent 回合')
  check.equal(typeof service.bind, 'function', '服务必须提供 model.bind(agent) 的绑定路径')
  check.equal(typeof service.defaultModel.analyze, 'function', '内置 CLARITY 模型必须可分析')
}