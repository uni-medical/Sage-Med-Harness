/**
 * Independent acceptance check for the Polaris layered context-memory Entry.
 *
 * The check deliberately avoids importing the Entry source, copying its
 * self-tests, constructing a fake DSH context, or hard-coding the historical
 * Entry version.  It drives only the public host contracts:
 *   - the installed runtime service exposed as `polarisLayeredMemoryService`;
 *   - `ctx.systemPrompt.assemble({})` for section/context rendering;
 *   - `runTask()` for real agent-loop requests.
 *
 * Runtime assertions cover the declared mechanism (state St, sectioned
 * checklist, short-horizon TTL tasks, over-context compaction summary) and its
 * negative/boundary cases.  Integration assertions cover the same mechanisms
 * in a real model request produced by the DSH agent loop.
 */

const PREFIX = 'polarisLayeredMemory'
const SERVICE = `${PREFIX}Service`
const STATE_SECTION = `${PREFIX}:state`
const CHECKLIST_SECTION = `${PREFIX}:checklist`
const TASKS_SECTION = `${PREFIX}:tasks`
const SUMMARY_CONTEXT = `${PREFIX}:summary`

const STATE_MARK = 'dyspnea on exertion after climbing stairs'
const ID_TITLE = 'Verify patient identity'
const MED_TITLE = 'Review current medications'
const TASK_MARK = 'ask about ankle swelling tonight'
const SUMMARY_HEAD = 'Earlier conversation summary:'

// Fixture sizes are chosen to exceed the documented 6000-token default budget
// by a wide margin while still terminating early as soon as compaction occurs.
const HISTORY_TURNS = 200
const HISTORY_TEXT_CHARS = 400
const MAX_PROMPT_TOKENS = 6000
const TASK_TTL = 2

function textOfMessage(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out = []
  for (const block of content) {
    if (typeof block === 'string') out.push(block)
    else if (block && typeof block.text === 'string') out.push(block.text)
  }
  return out.join('\n')
}

function textBlocks(request) {
  const out = []
  const messages = Array.isArray(request?.messages) ? request.messages : []
  for (const message of messages) out.push(textOfMessage(message))
  return out.filter(Boolean).join('\n')
}

function countOf(text, needle) {
  if (!text || !needle) return 0
  let count = 0
  let from = 0
  while ((from = text.indexOf(needle, from)) !== -1) {
    count += 1
    from += needle.length
  }
  return count
}

function byName(list, name) {
  return (Array.isArray(list) ? list : []).find((item) => item && item.name === name)
}

function installedService(ctx) {
  try {
    if (ctx?.reflect && typeof ctx.reflect.get === 'function') {
      const service = ctx.reflect.get(SERVICE)
      if (service) return service
    }
  } catch {
    // Fall through to the context-level service lookup.
  }
  try {
    if (typeof ctx?.get === 'function') return ctx.get(SERVICE)
  } catch {
    // An absent service is reported by the caller with a useful message.
  }
  return undefined
}

async function assembled(ctx) {
  return await ctx.systemPrompt.assemble({})
}

function assistantText(events) {
  const out = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (typeof content === 'string') {
      out.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (typeof block === 'string') out.push(block)
      else if (block && typeof block.text === 'string') out.push(block.text)
    }
  }
  return out.join('\n')
}

function seedState(service) {
  service.updateState({ chiefComplaint: STATE_MARK, severity: 'moderate' })
  service.setChecklist([
    {
      id: 'identity',
      title: ID_TITLE,
      items: ['confirm full name', 'confirm date of birth'],
    },
    {
      id: 'meds',
      title: MED_TITLE,
      items: ['lasix 40mg twice daily'],
    },
  ])
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the host context')
  assert.equal(typeof entryId, 'string')
  assert.ok(entryId.length > 0, 'entryId must be supplied by the host')
  assert.equal(role, 'contextMemory')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble must exist')

  const service = installedService(ctx)
  assert.ok(service, `installed plugin service ${SERVICE} must be available`)
  for (const method of [
    'getState',
    'updateState',
    'setChecklist',
    'completeSection',
    'pendingSections',
    'addTask',
    'advanceTurn',
    'activeTasks',
    'appendTurn',
    'getSummary',
    'stats',
  ]) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be a method`)
  }

  let snapshot = await assembled(ctx)
  assert.ok(Array.isArray(snapshot.sections), 'assembly must expose sections')
  assert.ok(Array.isArray(snapshot.contexts), 'assembly must expose contexts')
  const prefixed = snapshot.sections.filter((section) => section.name.startsWith(`${PREFIX}:`))
  assert.ok(prefixed.length >= 3, 'the plugin must contribute at least three prefixed sections')
  for (const name of [STATE_SECTION, CHECKLIST_SECTION, TASKS_SECTION]) {
    assert.ok(byName(snapshot.sections, name), `assembly must contain section ${name}`)
  }
  assert.equal(byName(snapshot.sections, SUMMARY_CONTEXT), undefined, 'summary is a context, not a section')
  assert.ok(byName(snapshot.contexts, SUMMARY_CONTEXT), `assembly must contain context ${SUMMARY_CONTEXT}`)
  assert.equal(byName(snapshot.contexts, SUMMARY_CONTEXT).text, '', 'a fresh summary context must be empty')

  // ----- explicit state St -------------------------------------------------
  service.updateState({ chiefComplaint: STATE_MARK, severity: 'moderate' })
  assert.equal(service.getState().chiefComplaint, STATE_MARK)
  service.updateState({ severity: 'severe' })
  assert.equal(service.getState().chiefComplaint, STATE_MARK, 'state patches must merge')
  assert.equal(service.getState().severity, 'severe')
  assert.throws(() => service.updateState(null), TypeError)

  snapshot = await assembled(ctx)
  const stateText = byName(snapshot.sections, STATE_SECTION).text
  assert.ok(stateText.includes(STATE_MARK), 'state section must inject the current state')
  assert.ok(stateText.includes('severity: severe'), 'state section must reflect the merged value')
  assert.equal(countOf(stateText, STATE_MARK), 1, 'state value must appear once in its section')

  // ----- sectioned checklist ----------------------------------------------
  service.setChecklist([
    {
      id: 'identity',
      title: ID_TITLE,
      items: ['confirm full name', 'confirm date of birth'],
    },
    {
      id: 'meds',
      title: MED_TITLE,
      items: ['lasix 40mg twice daily'],
    },
  ])
  assert.deepEqual(
    service.pendingSections().map((section) => section.id),
    ['identity', 'meds'],
  )

  snapshot = await assembled(ctx)
  let checklistText = byName(snapshot.sections, CHECKLIST_SECTION).text
  assert.ok(checklistText.includes(ID_TITLE))
  assert.ok(checklistText.includes(MED_TITLE))
  assert.ok(checklistText.includes('confirm date of birth'))
  assert.ok(checklistText.includes('lasix 40mg twice daily'))

  service.completeSection('identity')
  assert.deepEqual(
    service.pendingSections().map((section) => section.id),
    ['meds'],
    'completing a section must pop it from the pending queue',
  )
  snapshot = await assembled(ctx)
  checklistText = byName(snapshot.sections, CHECKLIST_SECTION).text
  assert.equal(checklistText.includes(ID_TITLE), false, 'completed section must disappear')
  assert.equal(checklistText.includes('confirm date of birth'), false, 'completed section items must disappear')
  assert.ok(checklistText.includes(MED_TITLE), 'remaining section must stay visible')
  assert.ok(checklistText.includes('lasix 40mg twice daily'), 'remaining section items must stay visible')
  assert.throws(
    () => service.completeSection('does-not-exist'),
    /unknown checklist section/,
    'unknown checklist ids must be rejected rather than silently ignored',
  )

  // ----- short-horizon TTL tasks ------------------------------------------
  const turnAtAdd = service.stats().turn
  const tasksAfterAdd = service.addTask(TASK_MARK, TASK_TTL)
  const addedTask = tasksAfterAdd.find((task) => task.text === TASK_MARK)
  assert.ok(addedTask, 'addTask must return the new task')
  assert.equal(addedTask.createdTurn, turnAtAdd)
  assert.equal(addedTask.expiresTurn, turnAtAdd + TASK_TTL)

  snapshot = await assembled(ctx)
  let tasksText = byName(snapshot.sections, TASKS_SECTION).text
  assert.ok(tasksText.includes(TASK_MARK), 'active task must be injected')
  assert.equal(countOf(tasksText, TASK_MARK), 1, 'active task must appear once')

  assert.equal(service.advanceTurn(), turnAtAdd + 1)
  assert.equal(
    service.activeTasks().some((task) => task.text === TASK_MARK),
    true,
    'task must survive until its expiry turn',
  )
  snapshot = await assembled(ctx)
  assert.ok(byName(snapshot.sections, TASKS_SECTION).text.includes(TASK_MARK))

  assert.equal(service.advanceTurn(), turnAtAdd + TASK_TTL)
  assert.equal(
    service.activeTasks().some((task) => task.text === TASK_MARK),
    false,
    'task must expire when currentTurn reaches expiresTurn',
  )
  snapshot = await assembled(ctx)
  tasksText = byName(snapshot.sections, TASKS_SECTION).text
  assert.equal(tasksText.includes(TASK_MARK), false, 'expired task must disappear from the prompt')

  // ----- over-context compaction ------------------------------------------
  const compactionsBefore = service.stats().compactions
  const summaryBefore = service.getSummary()
  service.appendTurn('user', 'short note about the day')
  assert.equal(service.stats().compactions, compactionsBefore, 'a short history must not trigger compaction')
  assert.equal(service.getSummary(), summaryBefore, 'a short history must not replace the summary')

  let appended = 1
  for (let i = 0; i < HISTORY_TURNS && service.stats().compactions === compactionsBefore; i += 1) {
    service.appendTurn(
      i % 2 === 0 ? 'agent' : 'user',
      `${PREFIX}-history-${i} ${'x'.repeat(HISTORY_TEXT_CHARS)}`,
    )
    appended += 1
  }

  const statsAfter = service.stats()
  assert.ok(statsAfter.compactions > compactionsBefore, 'long history must trigger compaction')
  assert.ok(service.getSummary().length > 0, 'compaction must retain a non-empty summary')
  assert.ok(statsAfter.historyTurns < appended, 'compaction must remove older turns from history')
  assert.ok(statsAfter.historyTurns >= 1, 'compaction must keep recent turns')

  snapshot = await assembled(ctx)
  const summaryText = byName(snapshot.contexts, SUMMARY_CONTEXT).text
  assert.ok(summaryText.includes(SUMMARY_HEAD), 'summary context must carry its heading')
  assert.ok(summaryText.includes('user:'), 'summary must retain user turns')
  assert.ok(summaryText.includes('agent:'), 'summary must retain agent turns')

  const stateAfter = byName(snapshot.sections, STATE_SECTION).text
  assert.ok(stateAfter.includes(STATE_MARK), 'state must survive compaction')
  const checklistAfter = byName(snapshot.sections, CHECKLIST_SECTION).text
  assert.equal(checklistAfter.includes(ID_TITLE), false, 'completed section must stay popped after compaction')
  assert.ok(checklistAfter.includes(MED_TITLE), 'pending section must survive compaction')

  for (const section of snapshot.sections) {
    if (section.text.includes(STATE_MARK)) {
      assert.ok(
        section.name.startsWith(`${PREFIX}:`),
        `state content leaked outside a prefixed section: ${section.name}`,
      )
    }
    assert.equal(section.text.includes(SUMMARY_HEAD), false, 'summary must not be duplicated as a section')
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck requires the host context')
  assert.equal(typeof entryId, 'string')
  assert.ok(entryId.length > 0, 'entryId must be supplied by the host')
  assert.equal(role, 'contextMemory')
  assert.equal(typeof runTask, 'function', 'runTask must be supplied by the host')

  const prompt = '向患者说明当前已记录的情况与仍待完成的检查项，不要调用工具。'

  assert.ok(installedService(ctx), `installed plugin service ${SERVICE} must be available`)

  // Round A: a real agent request sees the seeded state, both checklist
  // sections, and the active short-horizon task.
  const resultA = await runTask({
    prompt,
    responses: ['我已记录您爬楼后气短的情况，先核对身份，再复核用药。'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before() must receive a real agent handle')
      assert.ok(agent.session, 'the real agent must expose its session')
      const service = installedService(ctx)
      assert.ok(service, `installed plugin service ${SERVICE} must be available in before()`)
      seedState(service)
      service.addTask(TASK_MARK, TASK_TTL)
      assert.equal(service.stats().pendingSections, 2)
      assert.equal(service.stats().activeTasks, 1)
      assert.equal(service.getState().chiefComplaint, STATE_MARK)
    },
    async after(agent, result) {
      assert.ok(agent && agent.session, 'after() must receive the same real agent')
      const requests = result.requests
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the agent must issue at least one request')
      const last = requests[requests.length - 1]
      const body = textBlocks(last)
      assert.ok(body.length > 0, 'the model request must contain text')
      assert.ok(body.includes(STATE_MARK), 'the model request must carry the explicit state')
      assert.ok(body.includes(ID_TITLE), 'the model request must carry the pending identity section')
      assert.ok(body.includes(MED_TITLE), 'the model request must carry the pending medication section')
      assert.ok(body.includes('confirm date of birth'), 'the model request must carry checklist items')
      assert.ok(body.includes(TASK_MARK), 'the model request must carry the active short-horizon task')
      assert.equal(countOf(body, STATE_MARK), 1, 'the state value must be injected once')

      const service = installedService(ctx)
      assert.ok(service, 'the service must remain installed during after()')
      assert.equal(service.getState().chiefComplaint, STATE_MARK, 'the before() mutation must reach the real host service')

      const snapshot = await assembled(ctx)
      const stateSection = byName(snapshot.sections, STATE_SECTION)
      assert.ok(stateSection && stateSection.text.includes(STATE_MARK), 'assembly must reflect the seeded state')
    },
  })
  const assistantA = assistantText(resultA.events)
  assert.ok(assistantA.includes('记录'), 'the deterministic response must be committed as an assistant message')

  // Round B: completing a section, expiring a task, and compacting a long
  // history must all be reflected by the next real request.
  let compactionsBeforeB = 0
  let summaryBeforeB = ''
  const resultB = await runTask({
    prompt,
    responses: ['身份已核验，接下来复核您当前的用药。'],
    before(agent) {
      assert.ok(agent && agent.session, 'before() must receive a real agent handle')
      const service = installedService(ctx)
      assert.ok(service, `installed plugin service ${SERVICE} must be available in before()`)

      // Clear any task left by earlier rounds so the expired-task assertion is
      // about this round's task, not a stale one.
      for (let i = 0; i < 8 && service.activeTasks().length > 0; i += 1) service.advanceTurn()
      assert.equal(service.activeTasks().length, 0, 'fixture: prior tasks must be expired before round B')

      seedState(service)
      service.completeSection('identity')
      assert.deepEqual(
        service.pendingSections().map((section) => section.id),
        ['meds'],
        'only the medication section must remain pending',
      )

      const turnAtAdd = service.stats().turn
      service.addTask(TASK_MARK, 1)
      assert.equal(service.advanceTurn(), turnAtAdd + 1)
      assert.equal(
        service.activeTasks().some((task) => task.text === TASK_MARK),
        false,
        'a one-turn task must expire at the next turn',
      )

      compactionsBeforeB = service.stats().compactions
      summaryBeforeB = service.getSummary()
      for (let i = 0; i < HISTORY_TURNS; i += 1) {
        service.appendTurn(
          i % 2 === 0 ? 'agent' : 'user',
          `round-b-history-${i} ${'y'.repeat(HISTORY_TEXT_CHARS)}`,
        )
      }
      assert.ok(
        service.stats().compactions > compactionsBeforeB,
        'round B long history must trigger compaction before the request',
      )
      assert.ok(service.getSummary().length > 0, 'round B compaction must retain a summary')
      assert.notEqual(service.getSummary(), summaryBeforeB, 'round B must replace the previous summary')
    },
    async after(agent, result) {
      assert.ok(agent && agent.session, 'after() must receive the same real agent')
      const requests = result.requests
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the agent must issue at least one request')
      const last = requests[requests.length - 1]
      const messages = Array.isArray(last.messages) ? last.messages : []
      const body = textBlocks(last)

      assert.ok(body.includes(MED_TITLE), 'the model request must keep the pending medication section')
      assert.equal(body.includes(ID_TITLE), false, 'the completed identity section must not reappear')
      assert.equal(body.includes(TASK_MARK), false, 'the expired task must not reappear')
      assert.ok(body.includes(SUMMARY_HEAD), 'the compacted summary must reach the model request')
      assert.equal(countOf(body, STATE_MARK), 1, 'the state value must be injected once after compaction')

      const summaryMessage = messages.find((message) => textOfMessage(message).includes(SUMMARY_HEAD))
      assert.ok(summaryMessage, 'the summary must be materialized as a user message')
      assert.equal(summaryMessage.source?.kind, 'runtime-context')
      assert.equal(summaryMessage.source?.form, 'snapshot')
      assert.ok(Array.isArray(summaryMessage.source.sections), 'snapshot messages must carry their sections')
      assert.ok(
        summaryMessage.source.sections.some((section) => section.name === SUMMARY_CONTEXT),
        `the snapshot must identify ${SUMMARY_CONTEXT}`,
      )

      const userMessage = messages.find(
        (message) => message.source?.kind === 'user' && textOfMessage(message).includes(prompt),
      )
      assert.ok(userMessage, 'the real user prompt must be present')
      // The host commits the runtime-context snapshot after the turn's claimed
      // user messages; it is still injected before generation.
      assert.ok(
        messages.indexOf(summaryMessage) > messages.indexOf(userMessage),
        'the runtime-context snapshot must follow the turn prompt in this host',
      )

      const service = installedService(ctx)
      assert.ok(service, 'the service must remain installed during after()')
      assert.equal(service.getState().chiefComplaint, STATE_MARK)
      assert.deepEqual(
        service.pendingSections().map((section) => section.id),
        ['meds'],
        'the completed section must stay popped in the service',
      )
      assert.equal(
        service.activeTasks().some((task) => task.text === TASK_MARK),
        false,
        'the expired task must stay expired in the service',
      )

      const snapshot = await assembled(ctx)
      const summaryContext = byName(snapshot.contexts, SUMMARY_CONTEXT)
      assert.ok(summaryContext, 'assembly must retain the summary context')
      assert.ok(summaryContext.text.includes(SUMMARY_HEAD), 'assembly summary must be non-empty')
      const checklistSection = byName(snapshot.sections, CHECKLIST_SECTION)
      assert.ok(checklistSection, 'assembly must retain the checklist section')
      assert.equal(checklistSection.text.includes(ID_TITLE), false)
      assert.ok(checklistSection.text.includes(MED_TITLE))
    },
  })
  const assistantB = assistantText(resultB.events)
  assert.ok(assistantB.length > 0, 'round B must commit an assistant message')
}