// LOCKED: false
// LOCKED: false
// 机制：把论文的 CLARITY 确定性状态机作为原生 Agent 回合的扩展（agent/pre-step）安装到 DSH。
// 它只消费真实用户消息、执行 δ/λ 内循环并把最终动作输出作为一条模型可见上下文消息注入；
// 不替换 AgentFactory，不自行调用模型，也不改变工具与权限语义。
import { randomUUID } from 'node:crypto'

export const name = 'clarity-fsm-orchestrator'
export const inject = ['agents']

const SOURCE_KIND = 'clarity-fsm'

/** 数据：错误通道；算法：统一加命名空间前缀，便于在真实宿主日志中定位机制问题。 */
function fail(message) {
  throw new Error(`[${name}] ${message}`)
}

/** 数据：任意值；算法：只接受非数组的普通对象，拒绝把数组或 null 当作定义。 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 数据：用户输入；算法：优先读取 text 字段，其次序列化，作为字符串条件的匹配文本。 */
function inputText(input) {
  if (typeof input === 'string') return input
  if (input && typeof input.text === 'string') return input.text
  try {
    return JSON.stringify(input) ?? ''
  } catch {
    return String(input)
  }
}

/** 数据：函数条件；算法：用对象身份生成稳定可比标记，使同一函数可视为同一条件。 */
const functionTokens = new WeakMap()
function functionToken(fn) {
  let token = functionTokens.get(fn)
  if (token === undefined) {
    token = 'fn:' + randomUUID()
    functionTokens.set(fn, token)
  }
  return token
}

/** 数据：一条条件声明；算法：归一为 {canonical, test}，同时支持字符串、纯函数与描述符。 */
function normalizeCondition(condition, index) {
  if (typeof condition === 'function') {
    return { canonical: functionToken(condition), test: (input) => Boolean(condition(input)) }
  }
  if (typeof condition === 'string') {
    if (!condition) fail(`condition ${index} must not be an empty string`)
    return { canonical: 'includes:' + condition, test: (input) => inputText(input).includes(condition) }
  }
  if (!isPlainObject(condition)) fail(`condition ${index} must be a string, function or descriptor`)
  const key = condition.key
  if (typeof key !== 'string' || !key) fail(`condition ${index} must declare a non-empty key`)
  const ops = []
  const parts = []
  if ('includes' in condition) {
    if (typeof condition.includes !== 'string' || !condition.includes) fail(`condition ${index}.includes must be a non-empty string`)
    parts.push(['includes', condition.includes])
    ops.push((value) => typeof value === 'string' ? value.includes(condition.includes) : Array.isArray(value) && value.includes(condition.includes))
  }
  if ('equals' in condition) {
    parts.push(['equals', condition.equals])
    ops.push((value) => Object.is(value, condition.equals))
  }
  if ('test' in condition) {
    if (typeof condition.test !== 'function') fail(`condition ${index}.test must be a function`)
    parts.push(['test', functionToken(condition.test)])
    ops.push((value, input) => Boolean(condition.test(value, input)))
  }
  if ('truthy' in condition) {
    parts.push(['truthy', Boolean(condition.truthy)])
    ops.push((value) => Boolean(value) === Boolean(condition.truthy))
  }
  if ('exists' in condition) {
    parts.push(['exists', Boolean(condition.exists)])
    ops.push((value) => (value !== undefined) === Boolean(condition.exists))
  }
  if (!ops.length) {
    parts.push(['truthy', true])
    ops.push((value) => Boolean(value))
  }
  parts.sort(([left], [right]) => left.localeCompare(right))
  const canonical = 'key:' + key + '|' + parts.map(([op, value]) => op + '=' + JSON.stringify(value)).join('&')
  return { canonical, test: (input) => ops.every((op) => op(input?.[key], input)) }
}

/** 数据：条件数组；算法：逐条归一，缺失视为无条件，非数组立即失败。 */
function normalizeConditions(conditions) {
  if (conditions === undefined || conditions === null) return []
  if (!Array.isArray(conditions)) fail('conditions must be an array')
  return conditions.map((condition, index) => normalizeCondition(condition, index))
}

/** 数据：归一条件组；算法：排序后拼接，使条件集比较与书写顺序无关。 */
function conditionKey(normalized) {
  if (!normalized.length) return '*'
  return normalized.map((condition) => condition.canonical).sort().join('&&')
}

/** 数据：状态图定义；算法：完整校验后编译成含状态集、转移与终止信息的不可变快照。 */
function compileDefinition(definition) {
  if (!isPlainObject(definition)) fail('definition must be an object')
  if (!Array.isArray(definition.states) || definition.states.length === 0) {
    fail('states must be a non-empty array')
  }
  const statesList = definition.states.map((state) => {
    if (typeof state !== 'string' || !state) fail('state names must be non-empty strings')
    return state
  })
  if (new Set(statesList).size !== statesList.length) fail('duplicate states are not allowed')
  const states = new Set(statesList)

  if (definition.initial !== undefined) {
    if (typeof definition.initial !== 'string' || !states.has(definition.initial)) {
      fail(`initial must be a declared state; unknown: ${String(definition.initial)}`)
    }
  }
  const initial = definition.initial ?? statesList[0]
  const defaultState = definition.defaultState ?? initial
  if (!states.has(defaultState)) fail(`defaultState must be a declared state; unknown: ${String(defaultState)}`)
  if (definition.correctState !== undefined && !states.has(definition.correctState)) {
    fail(`correctState must be a declared state; unknown: ${String(definition.correctState)}`)
  }
  const finalStates = definition.finalStates ?? (definition.correctState === undefined ? [] : [definition.correctState])
  if (!Array.isArray(finalStates)) fail('finalStates must be an array')
  for (const state of finalStates) {
    if (!states.has(state)) fail(`finalStates must be declared states; unknown: ${String(state)}`)
  }
  const maxAttempts = definition.maxAttempts ?? 8
  if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) fail('maxAttempts must be a positive integer')

  const transitions = definition.transitions ?? []
  if (!Array.isArray(transitions)) fail('transitions must be an array')
  const compiledTransitions = transitions.map((transition, index) => {
    if (!isPlainObject(transition)) fail(`transition ${index} must be an object`)
    if (typeof transition.from !== 'string' || !states.has(transition.from)) {
      fail(`transition source must be a declared state; unknown: ${String(transition.from)}`)
    }
    if (typeof transition.to !== 'string' || !states.has(transition.to)) {
      fail(`transition target must be a declared state; unknown: ${String(transition.to)}`)
    }
    const normalized = normalizeConditions(transition.conditions)
    return {
      id: typeof transition.id === 'string' && transition.id ? transition.id : `t${index + 1}`,
      from: transition.from,
      to: transition.to,
      normalized,
      canonical: conditionKey(normalized),
    }
  })

  return Object.freeze({
    source: definition,
    states,
    statesList: Object.freeze([...statesList]),
    initial,
    defaultState,
    correctState: definition.correctState,
    finalStates: Object.freeze([...finalStates]),
    maxAttempts,
    transitions: Object.freeze(compiledTransitions),
  })
}

/** 数据：定义；算法：公开校验入口，非法图抛出带原因的错误而不是静默接受。 */
export function validateDefinition(definition) {
  compileDefinition(definition)
  return definition
}

/** 数据：编译图与当前状态；算法：按声明顺序取首个条件全满足的转移，否则回退默认态。 */
function nextState(compiled, state, input) {
  if (typeof state !== 'string' || !compiled.states.has(state)) fail(`unknown state: ${String(state)}`)
  for (const transition of compiled.transitions) {
    if (transition.from !== state) continue
    if (transition.normalized.every((condition) => condition.test(input))) return transition.to
  }
  return compiled.defaultState
}

/** 数据：定义、状态、输入；算法：公开 δ，供调用方在不持有句柄时推导下一状态。 */
export function delta(definition, state, input) {
  return nextState(compileDefinition(definition), state, input)
}

/** 数据：条件数组与输入；算法：公开条件合取判断，空条件视为恒真。 */
export function transitionTriggered(conditions, input) {
  return normalizeConditions(conditions).every((condition) => condition.test(input))
}

/** 数据：编译图；算法：从初始态做可达性遍历，按状态声明顺序报告不可达态。 */
function unreachableStates(compiled) {
  const reachable = new Set([compiled.initial])
  const queue = [compiled.initial]
  while (queue.length) {
    const state = queue.shift()
    for (const transition of compiled.transitions) {
      if (transition.from !== state || reachable.has(transition.to)) continue
      reachable.add(transition.to)
      queue.push(transition.to)
    }
  }
  return compiled.statesList.filter((state) => !reachable.has(state))
}

/** 数据：编译图；算法：深度优先找回边，返回含节点的环，按节点集合去重。 */
function graphCycles(compiled) {
  const adjacency = new Map(compiled.statesList.map((state) => [state, []]))
  for (const transition of compiled.transitions) adjacency.get(transition.from).push(transition.to)
  const color = new Map()
  const stack = []
  const cycles = []
  const seen = new Set()
  const visit = (state) => {
    color.set(state, 1)
    stack.push(state)
    for (const next of adjacency.get(state) ?? []) {
      if (color.get(next) === 1) {
        const cycle = stack.slice(stack.lastIndexOf(next))
        const signature = [...cycle].sort().join('>')
        if (!seen.has(signature)) {
          seen.add(signature)
          cycles.push(cycle)
        }
      } else if (!color.get(next)) {
        visit(next)
      }
    }
    stack.pop()
    color.set(state, 2)
  }
  for (const state of compiled.statesList) if (!color.get(state)) visit(state)
  return cycles
}

/** 数据：编译图；算法：同一源态上条件集等价而目标不同的转移各报告一次冲突。 */
function graphConflicts(compiled) {
  const bySource = new Map()
  for (const transition of compiled.transitions) {
    const list = bySource.get(transition.from) ?? []
    list.push(transition)
    bySource.set(transition.from, list)
  }
  const conflicts = []
  for (const [from, list] of bySource) {
    for (let left = 0; left < list.length; left++) {
      for (let right = left + 1; right < list.length; right++) {
        if (list[left].canonical !== list[right].canonical) continue
        if (list[left].to === list[right].to) continue
        conflicts.push({
          from,
          condition: list[left].canonical,
          targets: [list[left].to, list[right].to],
          transitions: [list[left].id, list[right].id],
        })
      }
    }
  }
  return conflicts
}

/** 数据：定义；算法：公开图分析入口，返回不可达态、环与条件集等价冲突。 */
export function analyzeGraph(definition) {
  const compiled = compileDefinition(definition)
  return {
    unreachable: unreachableStates(compiled),
    cycles: graphCycles(compiled),
    conflicts: graphConflicts(compiled),
    states: [...compiled.statesList],
    transitions: compiled.transitions.map((transition) => ({ id: transition.id, from: transition.from, to: transition.to })),
  }
}

/** 数据：编译图、动作表、输入；算法：反复 δ→λ 直到终态或 maxAttempts，记录每步 (from,to,response)。 */
function runLoop(compiled, actions, input, options = {}) {
  const start = options.startState ?? compiled.initial
  if (typeof start !== 'string' || !compiled.states.has(start)) fail(`unknown start state: ${String(start)}`)
  const trace = []
  let state = start
  let response
  if (compiled.finalStates.includes(state)) return { state, terminated: true, response: '', trace, steps: 0 }
  while (trace.length < compiled.maxAttempts) {
    const target = nextState(compiled, state, input)
    const action = actions.get(target)
    const output = typeof action === 'function' ? action(input, { from: state, to: target }) : ''
    trace.push({ from: state, to: target, response: output })
    state = target
    response = output
    if (compiled.finalStates.includes(state)) break
  }
  return { state, terminated: compiled.finalStates.includes(state), response, trace, steps: trace.length }
}

/** 数据：定义与可选动作表；算法：兼容旧入口，直接执行一次内循环。 */
export function runInnerLoop(definition, input, options = {}) {
  const actions = new Map(Object.entries(options.actions ?? {}))
  return runLoop(compileDefinition(definition), actions, input, options)
}

/** 数据：编译图与服务；算法：构造可独立执行的句柄，动作与局部图按句柄隔离。 */
function createHandle(compiled, service) {
  const actions = new Map()
  const localGraphs = new Map()
  const handle = {
    definition: compiled.source,
    step(state, input) {
      return nextState(compiled, state, input)
    },
    run(input, options = {}) {
      return runLoop(compiled, actions, input, options)
    },
    analyze() {
      const analysis = analyzeGraph(compiled.source)
      return analysis
    },
    registerAction(state, action) {
      if (typeof state !== 'string' || !compiled.states.has(state)) fail(`unknown state for action: ${String(state)}`)
      if (typeof action !== 'function') fail('action must be a function')
      actions.set(state, action)
      return handle
    },
    registerLocalGraph(id, definition) {
      if (typeof id !== 'string' || !id) fail('local graph id must be a non-empty string')
      if (localGraphs.has(id)) fail(`duplicate local graph id: ${id}`)
      const local = createHandle(compileDefinition(definition), service)
      localGraphs.set(id, local)
      return local
    },
    listLocalGraphs() {
      return [...localGraphs.keys()]
    },
    localGraph(id) {
      const local = localGraphs.get(id)
      if (!local) fail(`unknown local graph: ${String(id)}`)
      return local
    },
    getLocalGraph(id) {
      return handle.localGraph(id)
    },
    resolveLocalGraph(id) {
      return handle.localGraph(id)
    },
    runLocal(id, input, options = {}) {
      return handle.localGraph(id).run(input, options)
    },
    runLocalGraph(id, input, options = {}) {
      return handle.runLocal(id, input, options)
    },
    bind(agent) {
      if (!service) fail('this FSM handle is not attached to a service')
      return service.bind(agent, handle)
    },
    attach(agent) {
      return handle.bind(agent)
    },
  }
  return handle
}

/** 数据：CLARITY 默认定义；算法：提供合法可运行的初始图，使无配置 apply 不再崩溃。 */
export const DEFAULT_DEFINITION = Object.freeze({
  states: ['initialization', 'information_collection', 'routing', 'moderation', 'emergency', 'free_dialogue'],
  initial: 'initialization',
  defaultState: 'free_dialogue',
  correctState: 'routing',
  finalStates: ['routing', 'emergency'],
  maxAttempts: 6,
  transitions: [
    { id: 'cough', from: 'initialization', to: 'information_collection', conditions: [{ key: 'text', includes: '咳嗽' }] },
    { id: 'fever', from: 'initialization', to: 'information_collection', conditions: [{ key: 'text', includes: '发热' }] },
    { id: 'emergency_chest', from: 'initialization', to: 'emergency', conditions: [{ key: 'text', includes: '胸痛' }] },
    { id: 'emergency_self_harm', from: 'initialization', to: 'emergency', conditions: [{ key: 'text', includes: '自杀' }] },
    { id: 'collect_ready', from: 'information_collection', to: 'routing', conditions: [{ key: 'ready', equals: true }] },
    { id: 'collect_medication', from: 'information_collection', to: 'moderation', conditions: [{ key: 'text', includes: '药' }] },
    { id: 'moderation_ready', from: 'moderation', to: 'routing', conditions: [{ key: 'ready', equals: true }] },
    { id: 'moderation_emergency', from: 'moderation', to: 'emergency', conditions: [{ key: 'text', includes: '胸痛' }] },
    { id: 'need_more', from: 'moderation', to: 'information_collection', conditions: [{ key: 'text', includes: '补充' }] },
  ],
})

/** 数据：真实用户文本；算法：只拼接 source.kind === 'user' 的文本块，排除运行时上下文与注入消息。 */
function latestUserText(messages) {
  let text = ''
  for (const message of messages ?? []) {
    if (!message || message.role !== 'user') continue
    if (message.source?.kind !== 'user') continue
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text) continue
      text += (text ? '\n' : '') + block.text
    }
  }
  return text.trim()
}

/** 数据：动作输出；算法：构造一条来源可审计的用户上下文消息，只承载最终 λ 输出。 */
function contextMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: SOURCE_KIND, text }] },
  }
}

/** 数据：真实 DSH ctx 与配置；算法：构造服务、安装真实回合监听并提供 define/bind/局部图入口。 */
export function createService(ctx, config = {}) {
  const bindings = new Map()
  const service = {
    name,
    defaultDefinition: config.definition ?? DEFAULT_DEFINITION,
    lastError: undefined,
    define(definition) {
      return createHandle(compileDefinition(definition), service)
    },
    create(definition) {
      return service.define(definition)
    },
    build(definition) {
      return service.define(definition)
    },
    createOrchestrator(definition) {
      return service.define(definition)
    },
    fromDefinition(definition) {
      return service.define(definition)
    },
    bind(agent, model) {
      if (!agent || typeof agent.id !== 'string' || !agent.id) fail('bind requires a real Agent with a session id')
      if (!model || typeof model.run !== 'function' || typeof model.step !== 'function') fail('bind requires an executable FSM handle')
      const binding = { agent, model, lastTurn: null }
      bindings.set(agent.id, binding)
      return () => {
        if (bindings.get(agent.id) === binding) bindings.delete(agent.id)
      }
    },
    bindAgent(agent, model) {
      return service.bind(agent, model)
    },
    listBindings() {
      return [...bindings.keys()]
    },
    analyzeGraph,
    validateDefinition,
    delta,
    transitionTriggered,
  }
  service.defaultModel = service.define(service.defaultDefinition)

  if (ctx && typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async (event, next) => {
      const binding = bindings.get(event?.agent?.id)
      const decision = await next()
      if (!binding || decision?.kind === 'reject' || event?.signal?.aborted) return decision
      if (event.step !== 1 || binding.lastTurn === event.turn) return decision
      const userText = latestUserText(decision.messages)
      if (!userText) return decision
      binding.lastTurn = event.turn
      try {
        const result = binding.model.run({ text: userText })
        const output = result?.response
        if (typeof output !== 'string' || !output.trim()) return decision
        return { ...decision, messages: [...decision.messages, contextMessage(output)] }
      } catch (error) {
        service.lastError = error
        throw error
      }
    }, { prepend: true })
  }
  return service
}

/** 数据：真实宿主 ctx；算法：注册 clarityFsm 服务；配置缺省时使用内置 CLARITY 定义。 */
export function apply(ctx, config = {}) {
  const service = createService(ctx, config)
  ctx.provide('clarityFsm', service)
  return service
}

/** 数据：定义；算法：兼容旧导出名，返回可执行句柄。 */
export function createOrchestrator(definition, service) {
  return createHandle(compileDefinition(definition), service)
}