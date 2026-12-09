// LOCKED: false
// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  name,
  inject,
  apply,
  estimateTokens,
  normalizeStatePatch,
  mergeState,
  createChecklist,
  completeChecklistSection,
  pendingChecklist,
  renderChecklist,
  addShortHorizonTask,
  expireTasks,
  renderTasks,
  shouldCompact,
  summarizeTurns,
  compactHistory,
  renderState,
} from './index.mjs'

const PREFIX = 'polarisLayeredMemory'
const SERVICE = `${PREFIX}Service`
const STATE_SECTION = `${PREFIX}:state`
const CHECKLIST_SECTION = `${PREFIX}:checklist`
const TASKS_SECTION = `${PREFIX}:tasks`
const SUMMARY_CONTEXT = `${PREFIX}:summary`
const SUMMARY_HEAD = 'Earlier conversation summary:'

test('name and inject are declared', () => {
  assert.equal(name, 'polaris-layered-context-memory')
  assert.deepEqual(inject, ['systemPrompt'])
})

test('estimateTokens rounds up by 4 chars', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('abcde'), 2)
  assert.equal(estimateTokens(null), 0)
})

test('normalizeStatePatch rejects non-objects', () => {
  assert.throws(() => normalizeStatePatch(null), TypeError)
  assert.throws(() => normalizeStatePatch([]), TypeError)
  assert.throws(() => normalizeStatePatch('x'), TypeError)
})

test('normalizeStatePatch stringifies nested values and drops undefined', () => {
  const out = normalizeStatePatch({ a: 1, b: undefined, c: { x: 1 }, d: ['p', 'q'] })
  assert.equal(out.a, 1)
  assert.equal('b' in out, false)
  assert.equal(out.c, '{"x":1}')
  assert.deepEqual(out.d, ['p', 'q'])
})

test('mergeState overlays patch', () => {
  const s = mergeState({ a: 1, b: 2 }, { b: 3, c: 4 })
  assert.deepEqual(s, { a: 1, b: 3, c: 4 })
})

test('createChecklist normalizes strings and objects', () => {
  const cl = createChecklist(['Intro', { id: 'meds', title: 'Meds', items: ['a', 'b'] }])
  assert.equal(cl.length, 2)
  assert.equal(cl[0].id, 'sec-0')
  assert.equal(cl[1].id, 'meds')
  assert.deepEqual(cl[1].items, ['a', 'b'])
  assert.equal(cl[1].done, false)
})

test('createChecklist rejects empty input', () => {
  assert.throws(() => createChecklist([]), TypeError)
  assert.throws(() => createChecklist(null), TypeError)
})

test('completeChecklistSection marks done and rejects unknown id', () => {
  const cl = createChecklist([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }])
  const next = completeChecklistSection(cl, 'a')
  assert.equal(next[0].done, true)
  assert.equal(next[1].done, false)
  assert.throws(() => completeChecklistSection(cl, 'zzz'), /unknown checklist section/)
})

test('pendingChecklist filters done sections', () => {
  const cl = createChecklist([{ id: 'a', title: 'A', done: true }, { id: 'b', title: 'B' }])
  const p = pendingChecklist(cl)
  assert.equal(p.length, 1)
  assert.equal(p[0].id, 'b')
})

test('renderChecklist returns empty when all done', () => {
  const cl = createChecklist([{ id: 'a', title: 'A', done: true }])
  assert.equal(renderChecklist(cl), '')
})

test('renderChecklist truncates long output', () => {
  const cl = createChecklist([{ id: 'a', title: 'A', items: ['x'.repeat(2000)] }])
  const out = renderChecklist(cl, 100)
  assert.ok(out.length <= 120)
  assert.ok(out.includes('truncated'))
})

test('addShortHorizonTask validates inputs', () => {
  assert.throws(() => addShortHorizonTask([], '', 0), TypeError)
  assert.throws(() => addShortHorizonTask([], 't', -1), TypeError)
  assert.throws(() => addShortHorizonTask([], 't', 0, -1), TypeError)
})

test('addShortHorizonTask sets expiry from ttl', () => {
  const tasks = addShortHorizonTask([], 'do x', 2, 3)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].createdTurn, 2)
  assert.equal(tasks[0].expiresTurn, 5)
})

test('expireTasks drops tasks at or past expiry', () => {
  const tasks = addShortHorizonTask([], 'do x', 0, 2)
  assert.equal(expireTasks(tasks, 1).length, 1)
  assert.equal(expireTasks(tasks, 2).length, 0)
  assert.equal(expireTasks(tasks, 3).length, 0)
})

test('renderTasks empty and truncation', () => {
  assert.equal(renderTasks([]), '')
  const tasks = addShortHorizonTask([], 'y'.repeat(2000), 0, 5)
  const out = renderTasks(tasks, 50)
  assert.ok(out.includes('truncated'))
})

test('shouldCompact compares estimated tokens', () => {
  assert.equal(shouldCompact('abcd', 1), false)
  assert.equal(shouldCompact('abcde', 1), true)
  assert.throws(() => shouldCompact('x', 0), TypeError)
})

test('summarizeTurns joins and truncates', () => {
  assert.equal(summarizeTurns([]), '')
  const s = summarizeTurns([{ role: 'user', text: 'hi' }, { role: 'agent', text: 'hello' }])
  assert.equal(s, 'user: hi | agent: hello')
  const long = summarizeTurns([{ role: 'user', text: 'z'.repeat(500) }], 20)
  assert.ok(long.length <= 22)
})

test('compactHistory keeps recent turns and summarizes older', () => {
  const history = []
  for (let i = 0; i < 30; i += 1) history.push({ role: 'user', text: 'x'.repeat(200) })
  const res = compactHistory(history, 100, 200)
  assert.equal(res.compacted, true)
  assert.ok(res.summary.length > 0)
  assert.ok(res.kept.length < history.length)
  assert.ok(res.kept.length >= 1)
})

test('compactHistory no-op when under budget', () => {
  const history = [{ role: 'user', text: 'hi' }]
  const res = compactHistory(history, 1000)
  assert.equal(res.compacted, false)
  assert.equal(res.summary, '')
  assert.equal(res.kept.length, 1)
})

test('renderState handles empty and truncation', () => {
  assert.equal(renderState({}), '')
  assert.equal(renderState(null), '')
  const out = renderState({ a: 'q'.repeat(2000) }, 50)
  assert.ok(out.includes('truncated'))
})

test('apply throws without systemPrompt', () => {
  assert.throws(() => apply({}, {}), /requires ctx.systemPrompt/)
})

// ---------- runtimeCheck ----------

/** Data: the host context; algorithm: read the service the host installed, never re-apply the Plugin. */
function installedService(ctx) {
  try {
    if (ctx?.reflect && typeof ctx.reflect.get === 'function') {
      const provided = ctx.reflect.get(SERVICE)
      if (provided) return provided
    }
  } catch {
    // Fall through to the proxied context accessor below.
  }
  try {
    if (typeof ctx?.get === 'function') return ctx.get(SERVICE)
  } catch {
    // A missing service is reported by the caller with a useful message.
  }
  return undefined
}

function entryByName(list, entryName) {
  return (Array.isArray(list) ? list : []).find((entry) => entry && entry.name === entryName)
}

function sectionText(ctxAssert, snapshot, entryName) {
  const entry = entryByName(snapshot.sections, entryName)
  ctxAssert.ok(entry, `assembly must contain section ${entryName}`)
  return String(entry.text ?? '')
}

function contextText(ctxAssert, snapshot, entryName) {
  const entry = entryByName(snapshot.contexts, entryName)
  ctxAssert.ok(entry, `assembly must contain context ${entryName}`)
  return String(entry.text ?? '')
}

function countOf(text, needle) {
  let count = 0
  let from = 0
  while (needle && (from = text.indexOf(needle, from)) !== -1) {
    count += 1
    from += needle.length
  }
  return count
}

/**
 * Data: the live DSH host context of the generated-Plugin probe.
 * Algorithm: exercise the already-installed mechanism through host assembly and
 * assert rendered prompt content plus the rejection paths.
 *
 * The native self-check probe supplies only `ctx` (no role and no entry id),
 * and the Plugin is already applied by the Profile patch, so this function must
 * not call `apply()` again: a second registration is rejected by the prompt
 * registry and would hide whether the installed instance really works. The
 * independent admission check asserts the declared role on its own.
 */
export async function runtimeCheck(ctx, assert, helpers = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the host context')
  assert.ok(
    ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'ctx.systemPrompt.assemble must exist',
  )
  if (helpers && helpers.role !== undefined) {
    assert.equal(helpers.role, 'contextMemory', 'this Plugin implements the contextMemory role')
  }

  const service = installedService(ctx)
  assert.ok(service, `the host Profile must install the ${SERVICE} service`)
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

  let snapshot = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(snapshot.sections), 'assembly must expose sections')
  assert.ok(Array.isArray(snapshot.contexts), 'assembly must expose contexts')
  for (const registered of [STATE_SECTION, CHECKLIST_SECTION, TASKS_SECTION]) {
    assert.ok(entryByName(snapshot.sections, registered), `section ${registered} must be registered`)
  }
  assert.equal(
    entryByName(snapshot.sections, SUMMARY_CONTEXT),
    undefined,
    'the summary must be a runtime context, not a prompt section',
  )
  assert.equal(
    contextText(assert, snapshot, SUMMARY_CONTEXT),
    '',
    'a fresh summary context must render empty',
  )

  // 1) explicit conversation state St reaches the assembled prompt
  const STATE_MARK = 'self-check dyspnea while walking uphill'
  service.updateState({ chiefComplaint: STATE_MARK })
  service.updateState({ severity: 'moderate' })
  assert.equal(service.getState().chiefComplaint, STATE_MARK, 'state patches must merge')
  assert.equal(service.getState().severity, 'moderate')
  assert.throws(() => service.updateState(null), TypeError)

  snapshot = await ctx.systemPrompt.assemble({})
  const stateText = sectionText(assert, snapshot, STATE_SECTION)
  assert.ok(stateText.includes(STATE_MARK), 'the state section must inject the current St')
  assert.equal(countOf(stateText, STATE_MARK), 1, 'the state value must appear once in its section')

  // 2) completing a checklist section pops it from the prompt
  const ID_TITLE = 'Verify patient identity'
  const MED_TITLE = 'Review current medications'
  service.setChecklist([
    { id: 'identity', title: ID_TITLE, items: ['confirm full name', 'confirm date of birth'] },
    { id: 'meds', title: MED_TITLE, items: ['lasix 40 mg twice daily'] },
  ])
  assert.deepEqual(
    service.pendingSections().map((section) => section.id),
    ['identity', 'meds'],
  )
  snapshot = await ctx.systemPrompt.assemble({})
  let checklistText = sectionText(assert, snapshot, CHECKLIST_SECTION)
  assert.ok(checklistText.includes(ID_TITLE))
  assert.ok(checklistText.includes(MED_TITLE))
  assert.ok(checklistText.includes('confirm date of birth'))

  service.completeSection('identity')
  assert.deepEqual(
    service.pendingSections().map((section) => section.id),
    ['meds'],
    'completing a section must pop it from the pending queue',
  )
  snapshot = await ctx.systemPrompt.assemble({})
  checklistText = sectionText(assert, snapshot, CHECKLIST_SECTION)
  assert.equal(checklistText.includes(ID_TITLE), false, 'completed section must disappear')
  assert.equal(checklistText.includes('confirm date of birth'), false, 'completed items must disappear')
  assert.ok(checklistText.includes(MED_TITLE), 'pending section must stay visible')
  assert.throws(() => service.completeSection('does-not-exist'), /unknown checklist section/)

  // 3) short-horizon tasks expire at the declared turn boundary
  const TASK_MARK = 'self-check ask about ankle swelling tonight'
  const turnAtAdd = service.stats().turn
  const tasksAfterAdd = service.addTask(TASK_MARK, 2)
  const addedTask = tasksAfterAdd.find((task) => task.text === TASK_MARK)
  assert.ok(addedTask, 'addTask must return the new task')
  assert.equal(addedTask.createdTurn, turnAtAdd)
  assert.equal(addedTask.expiresTurn, turnAtAdd + 2)
  assert.throws(() => service.addTask(''), TypeError)

  snapshot = await ctx.systemPrompt.assemble({})
  let tasksText = sectionText(assert, snapshot, TASKS_SECTION)
  assert.ok(tasksText.includes(TASK_MARK), 'an active task must be injected')
  assert.equal(countOf(tasksText, TASK_MARK), 1, 'an active task must appear once')

  assert.equal(service.advanceTurn(), turnAtAdd + 1)
  assert.equal(
    service.activeTasks().some((task) => task.text === TASK_MARK),
    true,
    'a task must survive until its expiry turn',
  )
  assert.equal(service.advanceTurn(), turnAtAdd + 2)
  assert.equal(
    service.activeTasks().some((task) => task.text === TASK_MARK),
    false,
    'a task must expire when the turn reaches its expiry',
  )
  snapshot = await ctx.systemPrompt.assemble({})
  tasksText = sectionText(assert, snapshot, TASKS_SECTION)
  assert.equal(tasksText.includes(TASK_MARK), false, 'an expired task must leave the prompt')

  // 4) over-context history is compacted into the summary context
  const compactionsBefore = service.stats().compactions
  service.appendTurn('user', 'self-check short note')
  assert.equal(
    service.stats().compactions,
    compactionsBefore,
    'a short history must not trigger compaction',
  )
  let appended = 1
  for (let i = 0; i < 240 && service.stats().compactions === compactionsBefore; i += 1) {
    service.appendTurn(i % 2 === 0 ? 'agent' : 'user', `self-check-history-${i} ${'x'.repeat(400)}`)
    appended += 1
  }
  const stats = service.stats()
  assert.ok(stats.compactions > compactionsBefore, 'a long history must trigger compaction')
  assert.ok(service.getSummary().length > 0, 'compaction must retain a summary')
  assert.ok(stats.historyTurns < appended, 'compaction must drop older turns')
  assert.ok(stats.historyTurns >= 1, 'compaction must keep recent turns')

  snapshot = await ctx.systemPrompt.assemble({})
  const summaryText = contextText(assert, snapshot, SUMMARY_CONTEXT)
  assert.ok(summaryText.includes(SUMMARY_HEAD), 'the summary context must carry its heading')
  assert.ok(summaryText.includes('user:'), 'the summary must retain user turns')
  assert.ok(summaryText.includes('agent:'), 'the summary must retain agent turns')
  assert.equal(summaryText.includes(STATE_MARK), false, 'the summary must not absorb the explicit state')
  assert.ok(
    sectionText(assert, snapshot, STATE_SECTION).includes(STATE_MARK),
    'the explicit state must survive compaction',
  )
  assert.equal(
    sectionText(assert, snapshot, CHECKLIST_SECTION).includes(ID_TITLE),
    false,
    'a completed section must stay popped after compaction',
  )
  assert.ok(
    sectionText(assert, snapshot, CHECKLIST_SECTION).includes(MED_TITLE),
    'a pending section must survive compaction',
  )
  for (const section of snapshot.sections) {
    assert.equal(
      String(section.text ?? '').includes(SUMMARY_HEAD),
      false,
      'the summary must not be duplicated as a prompt section',
    )
  }
}