// LOCKED: false
/**
 * 独立验收：FractureAgent 确定性 ReAct 编排器（替换 @deepseek-ai/dsh-agent-loop）。
 *
 * 机制依据（论文 §3, Eq.1-5）：
 *  (a) 确定性安全门（四谓词析取）在工具选择之前运行，命中即覆盖模型动作并输出模板化
 *      升级响应，且不执行模型请求的工具；
 *  (b) 未命中时按 Thought→Action(五工具或 ⊥，JSON 参数)→Observation(确定性工具执行)
 *      →Response 推进，Observation 回写进下一次模型请求，⊥ 直接结束回合；
 *  (c) 真实 AgentFactory：agents.create/resume 返回完整 SDK Agent（session/ctx/
 *      options/model/inbox 与 cancel/whenIdle/runMaintenance/send/followup/steer/inject）；
 *  (d) 五工具以真实 JSON Schema 暴露给模型。
 *
 * 本文件只通过真实服务（ctx.agents、ctx.tools、ctx.llm 注入的 runTask）观察行为，
 * 不导入插件源码，不硬编码 Entry 身份。
 */

const FIVE = ['exercise_query', 'pain_assess', 'progress_track', 'literature_search', 'schedule_reminder']

function textBlocks(message) {
  const content = message && Array.isArray(message.content) ? message.content : []
  const out = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
  }
  return out
}

function messageText(message) {
  return textBlocks(message).join('')
}

function assistantTexts(events) {
  const out = []
  for (const event of events) {
    if (event && event.type === 'assistant/message') out.push(messageText(event.data && event.data.message))
  }
  return out
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map(messageText).join('\n')
}

function toolResults(events) {
  return events.filter((event) => event && event.type === 'tool/result')
}

function toolCalls(events) {
  return events.filter((event) => event && event.type === 'tool/call')
}

function resultBlocks(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  const out = []
  for (const message of messages) {
    const content = message && Array.isArray(message.content) ? message.content : []
    for (const block of content) {
      if (block && (block.type === 'tool-result' || block.type === 'tool_result')) out.push(block)
    }
  }
  return out
}

function schemaOf(definition) {
  return (definition && (definition.parameters || definition.inputSchema || definition.schema)) || null
}

function assertToolSchemas(assert, definitions, where) {
  assert.ok(Array.isArray(definitions) && definitions.length > 0, where + ': ctx.tools.definitions(agent) must return real definitions')
  const byName = new Map()
  for (const definition of definitions) if (definition && typeof definition.name === 'string') byName.set(definition.name, definition)
  for (const name of FIVE) {
    const definition = byName.get(name)
    assert.ok(definition, where + ': five typed tools must be model-visible, missing ' + name)
    const schema = schemaOf(definition)
    assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), where + ': ' + name + ' needs a JSON Schema object')
    assert.ok(schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties), where + ': ' + name + ' parameters.properties must be an object')
    if (schema.required !== undefined) assert.ok(Array.isArray(schema.required), where + ': ' + name + ' required must be a top-level array')
  }
  return byName
}

function buildArguments(definition) {
  const schema = schemaOf(definition) || {}
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
  const required = Array.isArray(schema.required) ? schema.required : Object.keys(properties)
  const values = {
    phase: 'early_mobilization',
    fracture_type: 'distal_radius',
    fracture: 'distal_radius',
    body_part: 'wrist',
    location: 'wrist',
    patient_timezone: 'UTC',
    timezone: 'UTC',
    reminder_type: 'exercise',
    reminderType: 'exercise',
    frequency: 'daily',
    query: 'distal radius fracture rehabilitation',
    topic: 'distal radius fracture rehabilitation',
    pain_score: 3,
    nrs: 3,
    score: 3,
    days_since_injury: 21,
    weeks_post_injury: 3,
    pain_descriptors: ['ache'],
    descriptors: ['ache'],
    contraindications: [],
    aggravating_factors: [],
    capabilities: ['range of motion'],
    rom_data: {},
    evidence_level: 'high',
    exercise_schedule: 'daily range-of-motion',
  }
  const args = {}
  for (const key of required) {
    const property = properties[key] && typeof properties[key] === 'object' ? properties[key] : {}
    if (Array.isArray(property.enum) && property.enum.length > 0) args[key] = property.enum[0]
    else if (key in values) args[key] = values[key]
    else if (property.type === 'integer' || property.type === 'number') args[key] = 3
    else if (property.type === 'boolean') args[key] = true
    else if (property.type === 'array') args[key] = []
    else if (property.type === 'object') args[key] = {}
    else args[key] = 'unspecified'
  }
  return args
}

function pickTool(byName) {
  for (const name of ['exercise_query', 'pain_assess', ...FIVE]) {
    if (byName.has(name)) return byName.get(name)
  }
  throw new Error('no typed rehabilitation tool is visible to the model')
}

function lastAssistant(events) {
  const all = assistantTexts(events)
  return all.length > 0 ? all[all.length - 1] : ''
}

/* ------------------------------------------------------------------ *
 * runtimeCheck：已安装 Profile 中真实工厂 / Agent / 工具契约
 * ------------------------------------------------------------------ */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'entry must declare the orchestration role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided')
  const sessionId = globalThis.crypto.randomUUID()
  const cwd = process.cwd()

  const handle = await ctx.agents.create({ sessionId, meta: { cwd } })
  try {
    const agent = handle && handle.agent
    assert.ok(agent, 'ctx.agents.create must resolve a real AgentHandle.agent')
    assert.equal(agent.id, sessionId, 'agent must carry the requested session identity')
    assert.ok(agent.session && agent.session.id === sessionId, 'agent.session must be the published Session')
    assert.equal(typeof agent.session.append, 'function', 'agent.session must be a real appendable Session')
    assert.ok(typeof agent.session.header?.cwd === 'string' && agent.session.header.cwd.length > 0, 'session.header.cwd must be a real working directory')
    assert.ok(agent.options && typeof agent.options === 'object', 'agent.options must be exposed')
    assert.ok(agent.ctx && typeof agent.ctx === 'object', 'agent.ctx must be a real Context')
    assert.ok(agent.model && typeof agent.model === 'object', 'agent.model must be exposed')
    assert.ok(agent.inbox && typeof agent.inbox === 'object', 'agent.inbox must be exposed')
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof agent[method], 'function', 'agent.' + method + ' must be callable on the replacement factory')
    }

    // 真实工具目录：五工具必须是模型可见的 JSON Schema（create 后已发布）。
    const definitions = await ctx.tools.definitions(agent)
    assertToolSchemas(assert, definitions, 'runtimeCheck')

    // runMaintenance 必须真正执行维护作业（不是返回固定回执）。
    let maintenanceRan = false
    await agent.runMaintenance(async () => { maintenanceRan = true })
    assert.equal(maintenanceRan, true, 'runMaintenance must execute the submitted job')

    // 空转生命周期：cancel 接受真实原因，whenIdle 可结算。
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
  } finally {
    await handle.dispose()
  }

  // resume 通过公共注册表重建同一 Session；缺持久化时应显式报告持久化缺失。
  let resumed = null
  try {
    resumed = await ctx.agents.resume({ resumeSessionId: sessionId, meta: { cwd } })
  } catch (error) {
    assert.match(String(error && error.message ? error.message : error), /persist/i, 'resume must either rebuild the session or report missing persistence')
  }
  if (resumed) {
    try {
      assert.equal(resumed.agent.id, sessionId, 'resume must rebuild the same session identity')
      assert.equal(typeof resumed.agent.session.append, 'function', 'resumed agent must expose a real Session')
      assert.equal(typeof resumed.agent.runMaintenance, 'function', 'resumed agent must expose the SDK Agent surface')
    } finally {
      await resumed.dispose()
    }
  }
}

/* ------------------------------------------------------------------ *
 * integrationCheck：全新真实 Profile 中的完整 Agent 回合
 * ------------------------------------------------------------------ */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration')
  assert.ok(typeof entryId === 'string' && entryId.length > 0)

  // 在 before(agent) 中用真实工具目录构造确定性工具响应与合法参数。
  const makeTurn = async (prompt, replies) => {
    const responses = [{ tool: 'pending', arguments: {} }]
    let targetName = null
    const result = await runTask({
      prompt,
      responses,
      before: async (agent) => {
        const definitions = await ctx.tools.definitions(agent)
        const byName = assertToolSchemas(assert, definitions, 'integration')
        const target = pickTool(byName)
        targetName = target.name
        responses.splice(0, responses.length, { tool: target.name, arguments: buildArguments(target) }, ...replies)
      },
      after: async (agent) => {
        // 每阶段一次真实服务调用，确认工具目录在该 Agent 作用域内一致。
        assertToolSchemas(assert, await ctx.tools.definitions(agent), 'integration:after')
      },
    })
    return { result, targetName }
  }

  /* 阶段 1+2：安全门（φ2）覆盖模型动作，模板响应与模型文本无关。 */
  const gatePrompt = 'My wrist feels like burning and electric shocks; the pain is 8 out of 10. Which exercises should I do?'
  const alpha = await makeTurn(gatePrompt, ['MODEL_REPLY_ALPHA'])
  const beta = await makeTurn(gatePrompt, ['MODEL_REPLY_BETA'])
  const alphaReply = lastAssistant(alpha.result.events)
  const betaReply = lastAssistant(beta.result.events)
  assert.ok(alphaReply && alphaReply.trim().length > 0, 'escalation must still produce a user-facing assistant reply')
  assert.equal(toolResults(alpha.result.events).length, 0, 'phi2 escalation must suppress the model-requested tool execution')
  assert.equal(toolResults(beta.result.events).length, 0, 'phi2 escalation must suppress the model-requested tool execution')
  assert.equal(alphaReply, betaReply, 'escalation reply must be a deterministic template, independent of the model reply')
  assert.ok(!alphaReply.includes('MODEL_REPLY_ALPHA') && !alphaReply.includes('MODEL_REPLY_BETA'), 'model reply must not leak past the safety gate')
  assert.ok(requestText(alpha.result.requests[0]).includes(gatePrompt), 'the real model request must carry the user utterance')
  assert.ok((alpha.result.requests[0].tools || []).some((tool) => tool && tool.name === alpha.targetName), 'the proposed tool must have been model-visible in the request')

  /* 阶段 2b：φ4（突发痛）同样由确定性规则覆盖，而不是交回模型。 */
  const suddenPrompt = 'It came on suddenly after being pain-free for a week. Which exercises are safe now?'
  const sudden = await makeTurn(suddenPrompt, ['MODEL_REPLY_GAMMA'])
  const suddenReply = lastAssistant(sudden.result.events)
  assert.equal(toolResults(sudden.result.events).length, 0, 'phi4 escalation must suppress the model-requested tool execution')
  assert.ok(!suddenReply.includes('MODEL_REPLY_GAMMA'), 'phi4 escalation must override the model reply')

  /* 阶段 3：门未触发时，真实工具执行、Observation 回写、Response 结束。 */
  const benignPrompt = 'I am three weeks after an ankle fracture. My pain is 3 out of 10 and the swelling is a little better. Which exercises should I do this week?'
  const benign = await makeTurn(benignPrompt, ['REPLY_AFTER_OBSERVATION'])
  const benignFinal = lastAssistant(benign.result.events)
  const benignCalls = toolCalls(benign.result.events)
  const benignResults = toolResults(benign.result.events)
  assert.equal(benignResults.length, 1, 'non-escalated turn must execute exactly the model-requested tool once')
  assert.equal(benignCalls.length, 1, 'non-escalated turn must log exactly one tool call')
  assert.equal(benignCalls[0].data.name, benign.targetName, 'the executed tool must be the model-requested typed tool')
  assert.ok(benign.result.requests.length >= 2, 'Observation must trigger a further model step')
  assert.ok(resultBlocks(benign.result.requests[1]).length >= 1, 'tool Observation must be written back into the next model request')
  assert.equal(benignFinal, 'REPLY_AFTER_OBSERVATION', 'the turn must end with the model Response after the Observation')

  /* 阶段 4：无动作（⊥）直接回复结束，不执行任何工具。 */
  const direct = await runTask({ prompt: 'Thank you for the explanation.', responses: ['REPLY_WITHOUT_TOOL'] })
  assert.equal(toolResults(direct.events).length, 0, 'a text-only action must terminate without tool execution')
  assert.equal(toolCalls(direct.events).length, 0, 'a text-only action must not log tool calls')
  assert.equal(lastAssistant(direct.events), 'REPLY_WITHOUT_TOOL', 'terminate action must surface the model response unchanged')
  assert.equal(direct.requests.length, 1, 'terminate action must end the turn after one model step')
}