// LOCKED: false
/**
 * 独立验收检查：Virtual Lab 会议编排（orchestration）。
 *
 * 论文依据（Supplementary Note 6）：团队会议由 lead 开场、成员按列表顺序逐一发言、每轮 lead 综合、
 * N 轮后 lead 按固定五节输出总结；个人会议为 agent 回答与 critic 批评交替 N 轮；并行会议按
 * "保留最佳组件"的规则合并。
 *
 * 宿主契约（本检查冻结的公共接口，实现方必须满足）：
 *   - 真实上下文提供 `virtualLabMeetingOrchestrator` 服务，含 createTeamMeeting / createIndividualMeeting /
 *     advance / summarize / mergeParallel / validateSummary / list。
 *   - 插件注册一个模型可见工具 `virtualLabMeeting`，参数 `action` 至少含 start / advance / merge；
 *     start 返回 `{protocol:"virtualLabMeeting",meetingId,kind,cursor:0,step:null,next:{round,speaker,kind}}`，
 *     advance 返回 `{protocol,meetingId,done,cursor,step:{round,speaker,kind},next:{...}|null}`；
 *     advance 携带显式 meetingId 时必须在没有 agent 的直接派发下也可工作；
 *     不合规调用（空内容、总结缺节、会议完成后继续推进、未知会议）返回 isError 且不改变状态。
 *
 * 该工具是论文机制真正决定"下一位发言者/是否结束"的唯一入口：没有它，服务只是未被执行的静态调度表。
 */

const SERVICE = 'virtualLabMeetingOrchestrator'
const TOOL = 'virtualLabMeeting'
const PROTOCOL = 'virtualLabMeeting'
const SECTIONS = ['Agenda', 'Team Member Input', 'Recommendation', 'Answers', 'Next Steps']

function summaryText() {
  return [
    '### Agenda', 'Restate the project specification agenda.',
    '### Team Member Input', 'A favours modification; B passed.',
    '### Recommendation', 'Modify existing nanobodies.',
    '### Answers', 'Answer: modify existing nanobodies.',
    '### Next Steps', 'Select five to ten tools.',
  ].join('\n')
}

function blocksText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (typeof block.text === 'string') parts.push(block.text)
    else if (Array.isArray(block.content)) parts.push(blocksText(block.content))
  }
  return parts.join('\n')
}

function messageText(message) {
  return blocksText(message && message.content)
}

function payloadOfText(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const value = JSON.parse(trimmed)
    return value && typeof value === 'object' && value.protocol === PROTOCOL ? value : null
  } catch {
    return null
  }
}

function payloadOf(result) {
  if (!result) return null
  for (const block of Array.isArray(result.content) ? result.content : []) {
    const payload = payloadOfText(block && block.type === 'text' ? block.text : '')
    if (payload) return payload
  }
  const value = result.value
  if (value && typeof value === 'object' && value.protocol === PROTOCOL) return value
  return null
}

function describeResult(result) {
  if (!result) return 'missing tool result'
  const text = blocksText(result.content)
  return (text || JSON.stringify(result)).slice(0, 400)
}

function nameOf(step) {
  return step ? `${step.round}:${step.speaker}:${step.kind}` : 'null'
}

function assertStep(assert, actual, expected, label) {
  assert.ok(actual && typeof actual === 'object', `${label}: expected a step object, got ${JSON.stringify(actual)}`)
  assert.equal(actual.round, expected.round, `${label}: wrong round (${JSON.stringify(actual)})`)
  assert.equal(actual.speaker, expected.speaker, `${label}: wrong speaker (${JSON.stringify(actual)})`)
  assert.equal(actual.kind, expected.kind, `${label}: wrong step kind (${JSON.stringify(actual)})`)
}

function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', `installed plugin must provide ${SERVICE} on the real context`)
  for (const method of ['createTeamMeeting', 'createIndividualMeeting', 'advance', 'summarize', 'mergeParallel', 'validateSummary', 'list']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be callable on the real context`)
  }
  return service
}

function meetingState(service, id) {
  const rows = service.list()
  return Array.isArray(rows) ? rows.find(row => row && row.id === id) : undefined
}

function requirePayload(assert, result, label) {
  const payload = payloadOf(result)
  assert.ok(payload, `${label}: tool must return one JSON object with protocol "${PROTOCOL}"; got: ${describeResult(result)}`)
  return payload
}

function requireTool(ctx, assert, name) {
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'host must expose ctx.tools.definitions')
  const definition = ctx.tools.definitions().find(item => item && item.name === name)
  assert.ok(definition, `installed plugin must register the model-visible tool ${name}; the meeting protocol must actually drive Agent turns, not only expose a passive service`)
  assert.match(String(definition.description || ''), /meeting|会议/i, `${name} description must state that it drives the meeting protocol`)
  const schema = JSON.stringify(definition.parameters || {})
  for (const action of ['start', 'advance', 'merge']) {
    assert.ok(schema.includes(`"${action}"`), `${name}.parameters must declare action "${action}": ${schema.slice(0, 300)}`)
  }
  assert.ok(schema.includes('"required"'), `${name}.parameters must declare required fields`)
  assert.ok(schema.includes('"meetingId"'), `${name}.parameters must accept an explicit meetingId so the real state machine can be driven deterministically`)
  return definition
}

function makeDispatcher(ctx) {
  let seq = 0
  return async args => {
    seq += 1
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: `review-${process.pid}-${seq}`,
        name: TOOL,
        arguments: JSON.stringify(args),
      }],
      signal: new AbortController().signal,
    })
    return Array.isArray(batch && batch.results) ? batch.results[0] && batch.results[0].result : undefined
  }
}

export async function runtimeCheck(ctx, assert, flags) {
  const role = flags && flags.role
  assert.equal(role, 'orchestration', 'this entry declares harness.role = orchestration')
  const service = requireService(ctx, assert)
  // 决定性缺口优先报告：没有模型可见的驱动工具，服务只是未被执行的静态调度表。
  requireTool(ctx, assert, TOOL)

  // --- 1. 论文调度的确定性与完整性（团队会议） ---
  const created = service.createTeamMeeting({ teamLead: 'PI', members: ['A', 'B'], rounds: 2, agenda: 'choose a design approach' })
  assert.ok(created && typeof created.id === 'string' && Array.isArray(created.schedule), 'createTeamMeeting must return {id, schedule}')
  assert.deepEqual(created.schedule.map(nameOf), [
    '0:PI:lead-open',
    '1:A:member-response',
    '1:B:member-response',
    '1:PI:lead-synthesis',
    '2:A:member-response',
    '2:B:member-response',
    '2:PI:lead-synthesis',
    '2:PI:lead-summary',
  ], 'team schedule must be: lead opens, members speak in listed order each round, lead synthesises each round, lead summary last')

  const repeated = service.createTeamMeeting({ teamLead: 'PI', members: ['A', 'B'], rounds: 2, agenda: 'choose a design approach' })
  assert.deepEqual(repeated.schedule, created.schedule, 'identical inputs must produce an identical deterministic schedule')

  // --- 2. 边界：轮次与成员约束（错误输入不得进入调度） ---
  assert.throws(() => service.createTeamMeeting({ teamLead: 'PI', members: ['PI'], rounds: 1, agenda: 'x' }), undefined, 'lead must not also be listed as a member')
  assert.throws(() => service.createTeamMeeting({ teamLead: 'PI', members: ['A', 'A'], rounds: 1, agenda: 'x' }), undefined, 'duplicate members must be rejected')
  assert.throws(() => service.createTeamMeeting({ teamLead: 'PI', members: [], rounds: 1, agenda: 'x' }), undefined, 'an empty member list must be rejected')
  assert.throws(() => service.createTeamMeeting({ teamLead: 'PI', members: ['A'], rounds: 0, agenda: 'x' }), undefined, 'rounds must be positive')
  assert.throws(() => service.createTeamMeeting({ teamLead: 'PI', members: ['A'], rounds: 1000, agenda: 'x' }), undefined, 'rounds must be capped')
  assert.throws(() => service.createTeamMeeting({ teamLead: 'PI', members: ['A'], rounds: 1, agenda: '' }), undefined, 'an empty agenda must be rejected')

  // --- 3. 个人会议：回答与批评交替 ---
  const individual = service.createIndividualMeeting({ agent: 'ML', critic: 'Critic', rounds: 2, agenda: 'write ESM code' })
  assert.deepEqual(individual.schedule.map(nameOf), [
    '1:ML:agent-response',
    '1:Critic:critic-response',
    '2:ML:agent-response',
    '2:Critic:critic-response',
  ], 'individual meeting must alternate agent answer and critic critique for exactly N rounds')
  service.advance(individual.id, 'draft answer')
  service.advance(individual.id, 'critique')
  service.advance(individual.id, 'revised answer')
  const individualSummary = service.summarize(individual.id)
  assert.equal(individualSummary.done, false, 'individual meeting must not be done before the final critique')
  service.advance(individual.id, 'second critique')
  const individualDone = service.summarize(individual.id)
  assert.equal(individualDone.done, true, 'individual meeting must finish after N rounds')
  assert.equal(individualDone.steps, 4, 'individual meeting must record all 4 turns')
  assert.throws(
    () => { const step = service.advance(individual.id, 'after the end'); if (step !== null) throw new Error(`unexpected extra step: ${JSON.stringify(step)}`) },
    undefined,
    'advancing a finished meeting must not record another turn',
  )
  assert.equal(service.summarize(individual.id).steps, 4, 'a finished meeting must keep exactly its four recorded turns')
  assert.throws(() => service.createIndividualMeeting({ agent: 'X', critic: 'X', rounds: 1, agenda: 'x' }), undefined, 'agent and critic must be distinct')
  assert.throws(() => service.createIndividualMeeting({ agent: 'ML', critic: 'Critic', rounds: 0, agenda: 'x' }), undefined, 'rounds must be positive')

  // --- 4. 五节总结格式校验（论文固定结构） ---
  const valid = service.validateSummary(summaryText())
  assert.equal(valid.ok, true, `fixed five-section summary must validate: ${JSON.stringify(valid)}`)
  const missing = service.validateSummary('### Agenda\nonly the agenda')
  assert.equal(missing.ok, false, 'summary missing four sections must not validate')
  assert.deepEqual(missing.missing, SECTIONS.slice(1), 'missing sections must be reported')
  const unordered = service.validateSummary('### Recommendation\nx\n### Agenda\ny')
  assert.equal(unordered.ok, false, 'out-of-order sections must not validate')
  assert.equal(unordered.order, false, 'out-of-order summary must report order=false')
  assert.equal(service.validateSummary('Agenda\nTeam Member Input\nRecommendation\nAnswers\nNext Steps').ok, false, 'bare section names without headings must not validate')

  // --- 5. 并行会议合并：多数优先，平票列出候选 ---
  const majority = service.mergeParallel([{ choice: 'modify' }, { choice: 'modify' }, { choice: 'de novo' }])
  assert.equal(majority.choice, 'modify', 'merge must prefer the majority choice')
  assert.equal(majority.tie, false, 'clear majority must not be reported as a tie')
  assert.equal(majority.counts && majority.counts.modify, 2, 'merge must report vote counts')
  const tie = service.mergeParallel([{ choice: 'b' }, { choice: 'a' }])
  assert.equal(tie.tie, true, 'equal votes must be reported as a tie')
  assert.deepEqual([...tie.winners].sort(), ['a', 'b'], 'tie must list all winning choices')
  assert.throws(() => service.mergeParallel([]), undefined, 'merging an empty parallel set must be rejected')

  // --- 6. 会议相互独立：推进一个不得改变另一个 ---
  const first = service.createTeamMeeting({ teamLead: 'PI', members: ['A'], rounds: 1, agenda: 'first meeting' })
  const second = service.createTeamMeeting({ teamLead: 'PI', members: ['A'], rounds: 1, agenda: 'second meeting' })
  service.advance(first.id, 'opening')
  const firstState = meetingState(service, first.id)
  const secondState = meetingState(service, second.id)
  assert.ok(firstState && secondState, 'service.list must report active meetings')
  assert.equal(firstState.cursor, 1, 'advancing one meeting must move only that meeting')
  assert.equal(secondState.cursor, 0, 'unrelated meeting must keep its own cursor')

  // --- 7. 模型可见工具：真实入口与真实状态机 ---
  requireTool(ctx, assert, TOOL)
  const call = makeDispatcher(ctx)

  const startResult = await call({ action: 'start', kind: 'team', teamLead: 'PI', members: ['A', 'B'], rounds: 1, agenda: 'choose a design approach' })
  assert.equal(startResult && startResult.isError, false, `tool start must succeed: ${describeResult(startResult)}`)
  const started = requirePayload(assert, startResult, 'start')
  assert.equal(started.kind, 'team', 'start must report the meeting kind')
  assert.equal(started.cursor, 0, 'start must not consume a turn')
  assert.equal(started.step, null, 'start must not report a consumed turn')
  assertStep(assert, started.next, { round: 0, speaker: 'PI', kind: 'lead-open' }, 'start.next')
  assert.equal(typeof started.meetingId, 'string', 'start must return a meetingId usable by later calls')

  const meetingId = started.meetingId
  assert.equal(meetingState(service, meetingId) && meetingState(service, meetingId).done, false, 'started meeting must be registered in the real service')

  const advance = async content => call({ action: 'advance', meetingId, content })

  let result = await advance('opening remarks')
  assert.equal(result && result.isError, false, `advance(lead-open) must succeed: ${describeResult(result)}`)
  let payload = requirePayload(assert, result, 'advance(lead-open)')
  assertStep(assert, payload.step, { round: 0, speaker: 'PI', kind: 'lead-open' }, 'advance(lead-open).step')
  assert.equal(payload.cursor, 1, 'advance must advance the real cursor')
  assertStep(assert, payload.next, { round: 1, speaker: 'A', kind: 'member-response' }, 'advance(lead-open).next')

  result = await advance('   ')
  assert.equal(result && result.isError, true, `empty member input must be rejected: ${describeResult(result)}`)
  assert.ok(describeResult(result).length > 0, 'empty input rejection must explain the required content')
  assert.equal(meetingState(service, meetingId).cursor, 1, 'a rejected advance must not move the cursor')

  result = await advance('pass')
  payload = requirePayload(assert, result, 'advance(A=pass)')
  assertStep(assert, payload.step, { round: 1, speaker: 'A', kind: 'member-response' }, 'advance(A).step')
  assertStep(assert, payload.next, { round: 1, speaker: 'B', kind: 'member-response' }, 'advance(A).next')

  result = await advance('member B input')
  payload = requirePayload(assert, result, 'advance(B)')
  assertStep(assert, payload.step, { round: 1, speaker: 'B', kind: 'member-response' }, 'advance(B).step')
  assertStep(assert, payload.next, { round: 1, speaker: 'PI', kind: 'lead-synthesis' }, 'advance(B).next')

  result = await advance('round 1 synthesis')
  payload = requirePayload(assert, result, 'advance(lead-synthesis)')
  assertStep(assert, payload.step, { round: 1, speaker: 'PI', kind: 'lead-synthesis' }, 'advance(lead-synthesis).step')
  assertStep(assert, payload.next, { round: 1, speaker: 'PI', kind: 'lead-summary' }, 'advance(lead-synthesis).next')

  result = await advance('### Agenda\nonly the agenda')
  assert.equal(result && result.isError, true, `invalid five-section summary must be rejected: ${describeResult(result)}`)
  assert.ok(describeResult(result).length > 20, 'summary rejection must explain the required sections')
  const blocked = meetingState(service, meetingId)
  assert.equal(blocked.cursor, 4, 'a rejected summary must not finish the meeting')
  assert.equal(blocked.done, false, 'a rejected summary must not mark the meeting done')

  result = await advance(summaryText())
  payload = requirePayload(assert, result, 'advance(valid summary)')
  assert.equal(payload.done, true, 'a valid five-section summary must finish the meeting')
  assert.equal(payload.cursor, 5, 'all five scheduled turns must be consumed')
  assert.equal(payload.step && payload.step.kind, 'lead-summary', 'finishing turn must be the lead summary')
  assert.equal(payload.next, null, 'a finished meeting must not schedule another speaker')

  result = await advance('anything after the end')
  assert.equal(result && result.isError, true, `advancing a finished meeting must be rejected: ${describeResult(result)}`)
  assert.equal(meetingState(service, meetingId).cursor, 5, 'rejected post-completion advance must not change state')

  const summary = service.summarize(meetingId)
  assert.equal(summary.done, true, 'service.summarize must reflect the finished meeting')
  assert.equal(summary.steps, 5, 'service.summarize must count the five consumed turns')
  assert.equal(summary.passes, 1, 'a member answering pass must be recorded as one pass')
  assert.equal(summary.summaryFormat && summary.summaryFormat.ok, true, 'accepted summary must pass the fixed five-section format check')
  assert.deepEqual(Object.keys(summary.perSpeaker || {}).sort(), ['A', 'B', 'PI'], 'service summary must account for every speaker')

  // --- 8. 工具层的并行合并与未知会议拒绝 ---
  result = await call({ action: 'merge', summaries: [{ choice: 'modify' }, { choice: 'modify' }, { choice: 'de novo' }] })
  assert.equal(result && result.isError, false, `tool merge must succeed: ${describeResult(result)}`)
  const merged = requirePayload(assert, result, 'merge')
  assert.equal(merged.choice, 'modify', 'tool merge must follow the same majority rule as the service')
  assert.equal(merged.tie, false, 'tool merge must not report a tie for a clear majority')
  assert.equal(merged.counts && merged.counts.modify, 2, 'tool merge must report the same counts as the service')

  result = await call({ action: 'merge', summaries: [{ choice: 'a' }, { choice: 'b' }] })
  const tied = requirePayload(assert, result, 'merge tie')
  assert.equal(tied.tie, true, 'tool merge must surface a tie')

  result = await advance('') // meeting is done; any further call must be rejected, not silently accepted
  assert.equal(result && result.isError, true, 'tool must keep rejecting calls after completion')
  result = await call({ action: 'advance', meetingId: 'no-such-meeting', content: 'x' })
  assert.equal(result && result.isError, true, `unknown meeting must be rejected: ${describeResult(result)}`)
  assert.ok(describeResult(result).length > 0, 'unknown meeting rejection must be explanatory')

  return undefined
}

export async function integrationCheck(ctx, assert, flags) {
  const role = flags && flags.role
  const runTask = flags && flags.runTask
  assert.equal(role, 'orchestration', 'this entry declares harness.role = orchestration')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask helper')
  const service = requireService(ctx, assert)
  requireTool(ctx, assert, TOOL)

  // ================= 阶段 1：团队会议必须由插件的工具在真实 Agent 回合中驱动 =================
  const team = await runTask({
    prompt: 'Run the project specification team meeting using the meeting protocol tool. Only use the tool; report the outcome at the end.',
    responses: [
      { tool: TOOL, arguments: { action: 'start', kind: 'team', teamLead: 'PI', members: ['A', 'B'], rounds: 1, agenda: 'choose a design approach' } },
      { tool: TOOL, arguments: { action: 'advance', content: 'opening remarks' } },
      { tool: TOOL, arguments: { action: 'advance', content: 'member A input' } },
      { tool: TOOL, arguments: { action: 'advance', content: 'pass' } },
      { tool: TOOL, arguments: { action: 'advance', content: 'round 1 synthesis' } },
      { tool: TOOL, arguments: { action: 'advance', content: '### Agenda\nonly the agenda' } },
      { tool: TOOL, arguments: { action: 'advance', content: summaryText() } },
      { tool: TOOL, arguments: { action: 'advance', content: 'anything after the end' } },
      'Team meeting finished.',
    ],
    before: agent => {
      const definition = ctx.tools.definitions(agent).find(item => item && item.name === TOOL)
      assert.ok(definition, `${TOOL} must be visible to the real Agent of this turn`)
      assert.ok(definition.parameters && typeof definition.parameters === 'object', `${TOOL} parameters must be an object schema`)
    },
    after: (agent, { requests, events }) => {
      const calls = events.filter(event => event && event.type === 'tool/call')
      const outcomes = events.filter(event => event && event.type === 'tool/result').map(event => ({
        isError: (event.data && event.data.message && event.data.message.isError === true) || Boolean(event.data && event.data.error),
        text: blocksText(event.data && event.data.message && event.data.message.content),
      }))
      assert.equal(calls.length, 8, 'the real turn must dispatch exactly the eight scripted protocol calls')
      assert.equal(outcomes.length, 8, 'every scripted protocol call must produce a real tool result')
      const expectedTeamErrors = [false, false, false, false, false, true, false, true]
outcomes.forEach((outcome, index) => assert.equal(outcome.isError, expectedTeamErrors[index], `team protocol call #${index + 1} must ${expectedTeamErrors[index] ? '' : 'not '}be rejected; tool returned: ${outcome.text.slice(0, 240)}`))

      const successes = outcomes.filter(outcome => !outcome.isError)
      assert.equal(successes.length, 6, `six team protocol calls must succeed; got: ${outcomes.map(o => o.text.slice(0, 120)).join(' | ')}`)
      const payloads = successes.map(outcome => payloadOfText(outcome.text))
      assert.ok(payloads.every(Boolean), `every successful team call must return a protocol JSON payload; got: ${successes.map(o => o.text.slice(0, 120)).join(' | ')}`)
      const [start, opening, memberA, memberB, synthesis, summary] = payloads
      assert.equal(start.cursor, 0, 'start must not consume a turn')
      assertStep(assert, start.next, { round: 0, speaker: 'PI', kind: 'lead-open' }, 'start.next')
      assertStep(assert, opening.step, { round: 0, speaker: 'PI', kind: 'lead-open' }, 'opening.step')
      assertStep(assert, memberA.step, { round: 1, speaker: 'A', kind: 'member-response' }, 'memberA.step')
      assertStep(assert, memberB.step, { round: 1, speaker: 'B', kind: 'member-response' }, 'memberB.step')
      assertStep(assert, synthesis.step, { round: 1, speaker: 'PI', kind: 'lead-synthesis' }, 'synthesis.step')
      assert.equal(summary.done, true, 'the accepted five-section summary must finish the meeting')
      assert.equal(summary.next, null, 'a finished meeting must not return another speaker')
      assert.equal(summary.cursor, 5, 'the accepted protocol must consume all five scheduled turns')

      const meetingId = start.meetingId
      assert.equal(typeof meetingId, 'string', 'the tool must return a meeting id')
      const state = meetingState(service, meetingId)
      assert.ok(state, 'the real service must hold the meeting created through the tool')
      assert.equal(state.done, true, 'the real service must be done after the agent protocol run')
      assert.equal(state.cursor, 5, 'the real service cursor must match the protocol run')
      const report = service.summarize(meetingId)
      assert.equal(report.done, true, 'real service summary must confirm completion')
      assert.equal(report.steps, 5, 'real service must record five turns')
      assert.equal(report.passes, 1, 'the pass answer must be recorded by the real service')
      assert.equal(report.summaryFormat && report.summaryFormat.ok, true, 'real service must validate the accepted summary format')

      // 模型可见性：插件决定的下一位发言者必须进入真实请求上下文，而不是只存在服务内存里。
      assert.ok(requests.length >= 9, `expected at least nine real model requests, got ${requests.length}`)
      const visible = requests.map(request => (request.messages || []).map(messageText).join('\n'))
      assert.match(visible[1] || '', /"protocol"\s*:\s*"virtualLabMeeting"/, 'the second real request must contain the protocol payload')
      assert.match(visible[1] || '', /"speaker"\s*:\s*"A"/, 'the plugin decision (next speaker A) must be visible to the model in the following request')
      assert.match(visible[3] || '', /"speaker"\s*:\s*"B"/, 'the next-speaker decision B must be visible to the model in the following request')
      const lastVisible = visible[visible.length - 1] || ''
    },
  })

  // ================= 阶段 2：个人会议（agent 回答 / critic 批评交替） =================
  const individual = await runTask({
    prompt: 'Run one individual Virtual Lab meeting using the meeting protocol tool.',
    responses: [
      { tool: TOOL, arguments: { action: 'start', kind: 'individual', agent: 'ML', critic: 'Critic', rounds: 2, agenda: 'write ESM code' } },
      { tool: TOOL, arguments: { action: 'advance', content: 'draft answer' } },
      { tool: TOOL, arguments: { action: 'advance', content: 'critique' } },
      { tool: TOOL, arguments: { action: 'advance', content: 'revised answer' } },
      { tool: TOOL, arguments: { action: 'advance', content: 'second critique' } },
      { tool: TOOL, arguments: { action: 'advance', content: 'anything after the end' } },
      'Individual meeting finished.',
    ],
    before: agent => {
      assert.ok(ctx.tools.definitions(agent).some(item => item && item.name === TOOL), `${TOOL} must be visible to the real Agent of this turn`)
    },
    after: (agent, { requests, events }) => {
      const outcomes = events.filter(event => event && event.type === 'tool/result').map(event => ({
        isError: (event.data && event.data.message && event.data.message.isError === true) || Boolean(event.data && event.data.error),
        text: blocksText(event.data && event.data.message && event.data.message.content),
      }))
      assert.equal(outcomes.length, 6, 'the individual meeting must dispatch six protocol calls')
      const expectedIndividualErrors = [false, false, false, false, false, true]
outcomes.forEach((outcome, index) => assert.equal(outcome.isError, expectedIndividualErrors[index], `individual protocol call #${index + 1} must ${expectedIndividualErrors[index] ? '' : 'not '}be rejected; tool returned: ${outcome.text.slice(0, 240)}`))
      const successes = outcomes.filter(outcome => !outcome.isError)
      assert.equal(successes.length, 5, `five individual protocol calls must succeed; got: ${outcomes.map(o => o.text.slice(0, 120)).join(' | ')}`)
      const payloads = successes.map(outcome => payloadOfText(outcome.text))
      assert.ok(payloads.every(Boolean), `every successful individual call must return a protocol JSON payload; got: ${successes.map(o => o.text.slice(0, 120)).join(' | ')}`)
      assertStep(assert, payloads[0].next, { round: 1, speaker: 'ML', kind: 'agent-response' }, 'individual.start.next')
      assertStep(assert, payloads[1].step, { round: 1, speaker: 'ML', kind: 'agent-response' }, 'individual.answer.step')
      assertStep(assert, payloads[1].next, { round: 1, speaker: 'Critic', kind: 'critic-response' }, 'individual.answer.next')
      assertStep(assert, payloads[2].step, { round: 1, speaker: 'Critic', kind: 'critic-response' }, 'individual.critique.step')
      assertStep(assert, payloads[2].next, { round: 2, speaker: 'ML', kind: 'agent-response' }, 'individual.critique.next')
      assertStep(assert, payloads[3].step, { round: 2, speaker: 'ML', kind: 'agent-response' }, 'individual.round2.step')
      assertStep(assert, payloads[4].step, { round: 2, speaker: 'Critic', kind: 'critic-response' }, 'individual.round2.critique.step')
      assert.equal(payloads[4].done, true, 'individual meeting must finish after the final critique')

      const meetingId = payloads[0].meetingId
      const state = meetingState(service, meetingId)
      assert.ok(state, 'the real service must hold the individual meeting')
      assert.equal(state.done, true, 'the real service must be done after the individual protocol run')
      assert.equal(state.cursor, 4, 'the real service must record four alternating turns')
      const report = service.summarize(meetingId)
      assert.equal(report.steps, 4, 'real service summary must count four turns')
      assert.equal(report.perSpeaker && report.perSpeaker.ML > 0 && report.perSpeaker.Critic > 0, true, 'both agent and critic contributions must be recorded')

      const visible = requests.map(request => (request.messages || []).map(messageText).join('\n'))
      assert.match(visible[2] || '', /"speaker"\s*:\s*"Critic"/, 'the plugin decision (next speaker Critic) must be visible to the model in the following request')
    },
  })

  // ================= 阶段 3：并行会议合并 =================
  const merged = await runTask({
    prompt: 'Merge the parallel Virtual Lab meeting recommendations using the meeting protocol tool.',
    responses: [
      { tool: TOOL, arguments: { action: 'merge', summaries: [{ choice: 'modify' }, { choice: 'modify' }, { choice: 'de novo' }] } },
      { tool: TOOL, arguments: { action: 'merge', summaries: [{ choice: 'a' }, { choice: 'b' }] } },
      'Parallel meetings merged.',
    ],
    before: agent => {
      assert.ok(ctx.tools.definitions(agent).some(item => item && item.name === TOOL), `${TOOL} must be visible to the real Agent of this turn`)
    },
    after: (agent, { requests, events }) => {
      const outcomes = events.filter(event => event && event.type === 'tool/result').map(event => ({
        isError: (event.data && event.data.message && event.data.message.isError === true) || Boolean(event.data && event.data.error),
        text: blocksText(event.data && event.data.message && event.data.message.content),
      }))
      assert.equal(outcomes.length, 2, 'the merge phase must dispatch two protocol calls')
      assert.deepEqual(outcomes.map(outcome => outcome.isError), [false, false], 'both merges are valid protocol calls')
      const payloads = outcomes.map(outcome => payloadOfText(outcome.text))
      assert.ok(payloads[0] && payloads[1], 'both merges must return protocol payloads')

      const expectedMajority = service.mergeParallel([{ choice: 'modify' }, { choice: 'modify' }, { choice: 'de novo' }])
      assert.equal(payloads[0].choice, expectedMajority.choice, 'tool merge must agree with the real service on the winning choice')
      assert.deepEqual(payloads[0].counts, expectedMajority.counts, 'tool merge must agree with the real service on vote counts')
      assert.equal(payloads[0].tie, false, 'tool merge must agree that a clear majority is not a tie')

      const expectedTie = service.mergeParallel([{ choice: 'a' }, { choice: 'b' }])
      assert.equal(payloads[1].tie, true, 'tool merge must report a tie for equal votes')
      assert.deepEqual([...payloads[1].winners].sort(), [...expectedTie.winners].sort(), 'tool merge must list the same tied choices as the real service')

      const visible = requests.map(request => (request.messages || []).map(messageText).join('\n'))
      assert.match(visible[2] || '', /"tie"\s*:\s*true/, 'the merge decision must be visible to the model in the following request')
    },
  })

  assert.ok(team && individual && merged, 'all three real Agent tasks must complete')
  return undefined
}