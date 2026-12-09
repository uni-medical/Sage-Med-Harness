// LOCKED: false
// 独立验收：只通过当前 Profile 中已安装的真实 clarityFsm 服务与真实 Agent 回合验证行为。
// 不导入插件源码、不枚举 reflect.store、不接受伪 ctx、不硬编码 Entry 版本。

/** 数据：候选方法名与对象；算法：返回第一个真实存在的函数绑定，不猜测内部私有形状。 */
function firstMethod(owner, names) {
  for (const name of names) {
    const value = owner && owner[name]
    if (typeof value === 'function') return {name, call: (...args) => value.apply(owner, args)}
  }
  return undefined
}

/** 数据：服务；算法：解析安装后服务暴露的运行时定义入口，旧接口不是必须保留的名字。 */
function defineModel(service, definition, assert) {
  const factory = firstMethod(service, ['define', 'create', 'build', 'createOrchestrator', 'fromDefinition'])
  assert.ok(factory, 'clarityFsm 必须提供运行时声明式定义入口（define(definition) 等），否则无法在安装后执行论文的 FSM')
  const model = factory.call(definition)
  assert.ok(model && typeof model.step === 'function', `clarityFsm.${factory.name} 必须返回可执行句柄（至少含 step）`)
  assert.equal(typeof model.run, 'function', 'FSM 句柄必须提供内循环执行 run(input, {startState})')
  assert.equal(typeof model.analyze, 'function', 'FSM 句柄必须提供图分析 analyze()')
  assert.equal(typeof model.registerAction, 'function', 'FSM 句柄必须提供每状态动作注册 registerAction(state, fn)')
  assert.equal(typeof model.registerLocalGraph, 'function', 'FSM 句柄必须提供局部图注册 registerLocalGraph(id, definition)')
  assert.equal(typeof model.listLocalGraphs, 'function', 'FSM 句柄必须能列出已注册局部图')
  return model
}

/** 数据：三个验收定义；算法：独立推导每条转移是否触发（AND 条件）与默认态回退。 */
const RUNTIME_DEF = {
  states: ['intake', 'collect', 'route', 'done', 'parked', 'orphan'],
  initial: 'intake',
  defaultState: 'parked',
  correctState: 'done',
  finalStates: ['done'],
  maxAttempts: 4,
  transitions: [
    {id: 't_intake', from: 'intake', to: 'collect', conditions: [{key: 'text', includes: '咳嗽'}, {key: 'fever', equals: true}]},
    {id: 't_collect', from: 'collect', to: 'route', conditions: [{key: 'ready', equals: true}]},
    {id: 't_route', from: 'route', to: 'done', conditions: [{key: 'routed', equals: true}]},
    {id: 't_loop', from: 'route', to: 'collect', conditions: [{key: 'retry', equals: true}]},
    {id: 't_stuck', from: 'collect', to: 'parked', conditions: [{key: 'stuck', equals: true}]},
    {id: 't_conf_a', from: 'parked', to: 'collect', conditions: [{key: 'flag', equals: 1}]},
    {id: 't_conf_b', from: 'parked', to: 'route', conditions: [{key: 'flag', equals: 1}]},
  ],
}

const LOCAL_DEF = {
  states: ['cardio_q1', 'cardio_q2'],
  initial: 'cardio_q1',
  defaultState: 'cardio_q2',
  correctState: 'cardio_q2',
  finalStates: ['cardio_q2'],
  maxAttempts: 2,
  transitions: [{id: 'l1', from: 'cardio_q1', to: 'cardio_q2', conditions: []}],
}

// 集成定义：匹配输入走 intake -> collect -> finish（2 步），不匹配落入 parked 自环直到 maxAttempts=3。
const INTEGRATION_DEF = {
  states: ['intake', 'collect', 'finish', 'parked'],
  initial: 'intake',
  defaultState: 'parked',
  correctState: 'finish',
  finalStates: ['finish'],
  maxAttempts: 3,
  transitions: [
    {id: 'i1', from: 'intake', to: 'collect', conditions: [{key: 'text', includes: '咳嗽'}]},
    {id: 'i2', from: 'collect', to: 'finish', conditions: [{key: 'text', includes: '咳嗽'}]},
  ],
}

/** 数据：真实 DSH ctx；算法：验证 δ/λ、内循环终止、图分析与局部图分层，全部经已安装服务执行。 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration', '本 Entry 的角色必须是 orchestration')
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '必须使用真实 DSH ctx.reflect')
  const service = ctx.reflect.get('clarityFsm')
  assert.ok(service, '已安装插件必须注册 clarityFsm 服务（按源码声明的服务名读取，不枚举 Symbol 键）')
  assert.equal(typeof service.define, 'function', '插件的运行时声明式定义入口必须是公共方法')

  // 真实宿主服务调用：系统提示组装是异步接口，必须 await 后再读结构。
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(assembled.sections), '真实 systemPrompt.assemble 必须返回 sections 数组')

  // 1. 声明式定义校验：非法图必须被拒绝，而不是静默接受。
  assert.throws(() => defineModel(service, {...RUNTIME_DEF, states: []}, assert), /states|non-empty|状态/, '空状态集必须被拒绝')
  assert.throws(() => defineModel(service, {...RUNTIME_DEF, initial: 'ghost'}, assert), /initial|状态/, '未声明的初始态必须被拒绝')
  assert.throws(() => defineModel(service, {...RUNTIME_DEF, states: ['a', 'a']}, assert), /duplicate|重复/, '重复状态必须被拒绝')
  assert.throws(() => defineModel(service, {...RUNTIME_DEF, transitions: [{from: 'intake', to: 'ghost', conditions: []}]}, assert), /target|ghost|状态/, '未知转移目标必须被拒绝')
  assert.throws(() => defineModel(service, {...RUNTIME_DEF, maxAttempts: 0}, assert), /maxAttempts|attempt/, 'maxAttempts 必须为正整数')
  assert.throws(() => defineModel(service, {...RUNTIME_DEF, transitions: [{from: 'ghost', to: 'intake', conditions: []}]}, assert), /source|ghost|状态/, '未知转移源必须被拒绝')

  const model = defineModel(service, RUNTIME_DEF, assert)

  // 2. δ(q,w)：条件集全部满足才跳转，否则落入默认态；未知状态被拒绝。
  assert.equal(model.step('intake', {text: '持续咳嗽', fever: true}), 'collect', 'AND 条件全满足时必须跳转到目标态')
  assert.equal(model.step('intake', {text: '持续咳嗽', fever: false}), 'parked', '任一条件不满足时必须落到默认态')
  assert.equal(model.step('intake', {text: '无关描述', fever: true}), 'parked', '无满足转移时必须落到默认态')
  assert.equal(model.step('route', {routed: true, retry: false}), 'done', 'δ 必须按声明顺序选择首个满足条件的转移')
  assert.throws(() => model.step('ghost', {}), /ghost|unknown|状态/, '未知状态必须被拒绝')

  // 3. λ 与内循环：每步执行目标态动作；到正确/终态提前停止并返回 (response, state) 轨迹。
  const calls = []
  const action = (tag) => (w, info) => {
    calls.push({tag, from: info?.from, to: info?.to, text: typeof w === 'string' ? w : w?.text})
    return 'ACTION_' + tag.toUpperCase()
  }
  model.registerAction('collect', action('collect'))
  model.registerAction('route', action('route'))
  model.registerAction('done', action('finish'))
  model.registerAction('parked', action('parked'))
  assert.throws(() => model.registerAction('ghost', () => ''), /ghost|unknown|状态/, '未声明状态不能注册动作')
  assert.throws(() => model.registerAction('collect', 'not-a-function'), /function/, '动作必须是纯函数')

  calls.length = 0
  const matched = model.run({text: '持续咳嗽', fever: true, ready: true, routed: true})
  assert.equal(matched.state, 'done', '匹配输入应经 collect->route->done 到达正确态')
  assert.equal(matched.terminated, true, '到达正确/终态必须终止内循环')
  assert.equal(matched.response, 'ACTION_FINISH', '返回的 response 必须是最后一个到达态的动作输出')
  assert.equal(calls.length, 3, '内循环必须对每个到达态各执行一次 λ')
  assert.deepEqual(calls.map(c => c.to), ['collect', 'route', 'done'], 'λ 执行顺序必须与轨迹一致')
  assert.ok(Array.isArray(matched.trace) && matched.trace.length === 3, '内循环必须返回逐步轨迹')
  assert.deepEqual(matched.trace.map(t => [t.from, t.to]), [['intake', 'collect'], ['collect', 'route'], ['route', 'done']], '轨迹必须记录 (from,to) 转移')
  assert.equal(matched.trace[2].response, 'ACTION_FINISH', '轨迹必须保存每步响应')

  // 提前终止：3 步 < maxAttempts=4，仍必须停在正确态。
  assert.ok(3 < RUNTIME_DEF.maxAttempts, '夹具自洽：正确态应在 maxAttempts 之前到达')

  // 4. N_ATTEMPTS 边界：无匹配输入在默认态自环，恰好 maxAttempts 步后返回。
  calls.length = 0
  const unmatched = model.run({text: '无关描述'})
  assert.equal(unmatched.state, 'parked', '无匹配输入应停在默认态')
  assert.equal(unmatched.terminated, false, '未到终态时 terminated 必须为 false')
  assert.equal(calls.length, RUNTIME_DEF.maxAttempts, '内循环必须恰好执行 maxAttempts 步')
  assert.equal(unmatched.trace.length, RUNTIME_DEF.maxAttempts, '轨迹长度必须等于 maxAttempts')
  assert.equal(unmatched.response, 'ACTION_PARKED', '达到 N_ATTEMPTS 时返回最后动作输出')

  // 5. startState：从中间态继续执行；未知起点被拒绝。
  calls.length = 0
  const resumed = model.run({routed: true}, {startState: 'route'})
  assert.equal(resumed.state, 'done', 'run(startState) 必须从指定态继续')
  assert.equal(resumed.trace.length, 1, '从 route 出发到 done 只需一步')
  assert.throws(() => model.run({}, {startState: 'ghost'}), /ghost|unknown|状态/, '未知起点必须被拒绝')

  // 6. 图结构分析：不可达态、环、条件集等价但目标不同的冲突转移。
  const analysis = model.analyze()
  assert.deepEqual([...analysis.unreachable], ['orphan'], '必须检出唯一不可达态 orphan')
  assert.ok(analysis.cycles.length >= 1, '必须检出 collect<->route 环')
  assert.ok(analysis.cycles.some(cycle => cycle.includes('collect') && cycle.includes('route')), '环必须包含 collect 与 route')
  assert.equal(analysis.conflicts.length, 1, '同一源态上条件集等价而目标不同的两条转移必须报告一次冲突')
  const conflictText = JSON.stringify(analysis.conflicts[0])
  assert.ok(conflictText.includes('parked') && conflictText.includes('collect') && conflictText.includes('route'), '冲突必须指向 parked 源态及两个不同目标')

  // 7. 分层组合：局部图可注册、校验、列出并以同一契约执行。
  model.registerLocalGraph('cardio', LOCAL_DEF)
  assert.deepEqual([...model.listLocalGraphs()], ['cardio'], '局部图必须可按 id 列出')
  assert.throws(() => model.registerLocalGraph('cardio', LOCAL_DEF), /duplicate|重复/, '重复局部图 id 必须被拒绝')
  assert.throws(() => model.registerLocalGraph('bad', {...LOCAL_DEF, initial: 'ghost'}), /initial|状态/, '非法局部图必须被拒绝')
  const localAccess = firstMethod(model, ['localGraph', 'getLocalGraph', 'resolveLocalGraph'])
  if (localAccess) {
    const local = localAccess.call('cardio')
    assert.ok(local && typeof local.run === 'function', '局部图句柄必须可执行')
    local.registerAction('cardio_q2', () => 'CARDIO_DONE')
    const localRun = local.run({})
    assert.equal(localRun.state, 'cardio_q2', '局部图必须从自身初始态进入正确态')
  } else {
    const runLocal = firstMethod(model, ['runLocal', 'runLocalGraph'])
    assert.ok(runLocal, '局部图必须能按 id 执行，或以 localGraph(id) 返回可执行句柄')
    const localRun = runLocal.call('cardio', {})
    assert.equal(localRun.state, 'cardio_q2', '局部图执行必须到达其正确态')
  }
}

/** 数据：真实 Agent 回合；算法：把检查自己的声明式 FSM 绑定到会话，核对动作实际执行次数与模型可见指令。 */
export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'orchestration', '本 Entry 的角色必须是 orchestration')
  const service = ctx.reflect.get('clarityFsm')
  assert.ok(service, '全新真实 Profile 中必须安装并注册 clarityFsm 服务')
  assert.equal(typeof runTask, 'function', '集成阶段必须由宿主提供真实 runTask')

  // 模型可见文本只读取所选请求 messages[].content 中的 text 块，不递归收集元数据。
  const requestText = (request) => {
    const parts = []
    for (const message of request?.messages ?? []) {
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
    return parts.join('\n')
  }
  const allText = (requests) => (requests ?? []).map(requestText).join('\n')

  // 解析绑定入口：FSM 句柄或服务均可，名字可变，但必须存在真实绑定。
  const bindModel = (model, agent) => {
    const onModel = firstMethod(model, ['bind', 'attach', 'bindAgent', 'attachAgent'])
    if (onModel) return onModel.call(agent)
    const onService = firstMethod(service, ['bind', 'attach', 'bindModel'])
    assert.ok(onService, '插件必须提供把声明式 FSM 绑定到真实 Agent 会话的入口（model.bind(agent) 或 service.bind(agent, model)）')
    return onService.call(agent, model)
  }

  const matchedCalls = []
  const matchedModel = defineModel(service, INTEGRATION_DEF, assert)
  matchedModel.registerAction('collect', (w) => {
    matchedCalls.push(['collect', w])
    return 'ACTION_COLLECT:请描述咳嗽的持续时间与伴随症状'
  })
  matchedModel.registerAction('finish', (w) => {
    matchedCalls.push(['finish', w])
    return 'ACTION_FINISH:建议到呼吸内科就诊'
  })
  matchedModel.registerAction('parked', (w) => {
    matchedCalls.push(['parked', w])
    return 'ACTION_PARKED:请补充主要症状'
  })

  const matchedPrompt = '我咳嗽三天了，还有发热。'
  const matched = await runTask({
    prompt: matchedPrompt,
    responses: ['MODEL_REPLY_ONE', 'MODEL_REPLY_TWO', 'MODEL_REPLY_THREE'],
    before: (agent) => bindModel(matchedModel, agent),
  })

  // 内循环在真实回合内执行：intake->collect->finish 两步后到达正确态停止，动作带真实用户输入。
  assert.equal(matchedCalls.length, 2, '真实回合内 FSM 必须恰好执行两步动作（collect、finish）后终止，实际 ' + matchedCalls.length)
  assert.deepEqual(matchedCalls.map(c => c[0]), ['collect', 'finish'], '动作执行顺序必须由 δ 决定')
  for (const [, w] of matchedCalls) {
    assert.ok(String(typeof w === 'string' ? w : JSON.stringify(w)).includes('咳嗽'), 'λ 必须接收真实用户消息作为 w')
  }

  const matchedText = allText(matched.requests)
  assert.ok(matchedText.includes('ACTION_FINISH'), '到达终态的动作输出必须进入真实模型可见请求')
  assert.ok(!matchedText.includes('ACTION_PARKED'), '未选中的默认态动作不得出现在请求中（排除静态提示枚举）')
  assert.ok(matched.requests.length >= 1, '真实回合必须产生模型请求')
  assert.ok(matched.events.some(e => e.type === 'turn/end' && e.data?.reason?.kind === 'completed'), '真实回合必须成功结束')

  // 反例/边界：不匹配输入落入默认态自环，恰好 maxAttempts=3 步，且指令与匹配分支不同。
  const parkedCalls = []
  const parkedModel = defineModel(service, INTEGRATION_DEF, assert)
  parkedModel.registerAction('collect', (w) => {
    parkedCalls.push(['collect', w])
    return 'ACTION_COLLECT:请描述咳嗽的持续时间与伴随症状'
  })
  parkedModel.registerAction('finish', (w) => {
    parkedCalls.push(['finish', w])
    return 'ACTION_FINISH:建议到呼吸内科就诊'
  })
  parkedModel.registerAction('parked', (w) => {
    parkedCalls.push(['parked', w])
    return 'ACTION_PARKED:请补充主要症状'
  })

  const unmatched = await runTask({
    prompt: '今天天气不错，随便聊聊。',
    responses: ['MODEL_REPLY_A', 'MODEL_REPLY_B', 'MODEL_REPLY_C'],
    before: (agent) => bindModel(parkedModel, agent),
  })
  assert.equal(parkedCalls.length, INTEGRATION_DEF.maxAttempts, '不匹配输入必须在默认态执行恰好 N_ATTEMPTS 步后停止')
  assert.deepEqual(parkedCalls.map(c => c[0]), ['parked', 'parked', 'parked'], '默认态自环必须由 δ 决定')
  const unmatchedText = allText(unmatched.requests)
  assert.ok(unmatchedText.includes('ACTION_PARKED'), '默认态动作输出必须进入真实模型可见请求')
  assert.ok(!unmatchedText.includes('ACTION_FINISH') && !unmatchedText.includes('ACTION_COLLECT'), '默认态分支不得出现匹配分支的动作（证明状态驱动的指令选择）')
  assert.notEqual(unmatchedText, matchedText, '不同 FSM 状态必须产生不同的模型可见指令')
}