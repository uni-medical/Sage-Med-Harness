// Frozen independent acceptance for the STAM-style contextMemory Entry.
// Real DSH host only: no fake ctx, no mocks, no external model calls.
//
// Contract note for the fixer: the real assemble context is
// {agent, scope, signal, modelSelection, toolSet}; there is no `query` field.
// The current user prompt is already claimed (and present in the durable inbox
// splice log / agent/inbox/claimed event) when the prompt is assembled, but it
// is not yet on the session surface. Derive the query from that real host
// surface (or from the claimed message) instead of inventing assembleContext.query.

function visibleText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    if (typeof message?.content === 'string') {
      parts.push(message.content)
      continue
    }
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

function assemblyText(assembly) {
  const parts = []
  for (const section of assembly?.sections ?? []) {
    if (typeof section?.text === 'string') parts.push(section.text)
  }
  for (const context of assembly?.contexts ?? []) {
    if (typeof context?.text === 'string') parts.push(context.text)
  }
  return parts.join('\n')
}

function hitText(hit) {
  return hit && hit.m && typeof hit.m.text === 'string' ? hit.m.text : ''
}

function occurrences(text, needle) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let count = 0
  let index = text.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = text.indexOf(needle, index + needle.length)
  }
  return count
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory', 'the Entry must keep the contextMemory role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the harness must provide the current Entry id')

  const memory = ctx.stamStateMemory
  assert.ok(
    memory &&
      typeof memory.write === 'function' &&
      typeof memory.read === 'function' &&
      typeof memory.snapshot === 'function' &&
      typeof memory.runDeletionGate === 'function',
    'the mechanism service must expose write/read/snapshot/runDeletionGate',
  )

  const initial = memory.snapshot()
  assert.deepEqual(initial.active, [], 'a fresh profile must start with an empty ACTIVE store')
  assert.deepEqual(initial.history, [], 'a fresh profile must start with an empty HISTORY store')

  // Prompt injection must be generated from the live store, not cached.
  const emptyAssembly = await ctx.systemPrompt.assemble({})
  assert.ok(emptyAssembly && Array.isArray(emptyAssembly.sections), 'systemPrompt.assemble must return assembled sections')
  assert.ok(
    !assemblyText(emptyAssembly).includes('Lisinopril'),
    'an empty store must not inject future memory content',
  )

  // 1. Same-key new value supersedes the old value and records a successor.
  memory.write('Lisinopril dose is 10 mg')
  let snap = memory.snapshot()
  assert.equal(snap.active.length, 1, 'one new assertion must enter ACTIVE')
  assert.equal(snap.history.length, 0, 'a first assertion must not enter HISTORY')
  const dose10 = snap.active[0]
  assert.match(dose10.text, /10 mg/, 'the active assertion must preserve the entered value')

  memory.write('Lisinopril dose is 20 mg')
  snap = memory.snapshot()
  assert.equal(snap.active.length, 1, 'a same-key new value must replace the prior ACTIVE assertion')
  const dose20 = snap.active[0]
  assert.match(dose20.text, /20 mg/, 'the new value must become the current ACTIVE assertion')

  const archivedDose10 = snap.history.find((m) => /10 mg/.test(m.text))
  assert.ok(archivedDose10, 'the superseded value must move to HISTORY')
  assert.equal(archivedDose10.id, dose10.id, 'the archived assertion must be the prior memory, not a copy')
  assert.match(String(archivedDose10.transitionReason), /supersed/i, 'the archive reason must describe supersession')
  assert.equal(archivedDose10.successorId, dose20.id, 'the archived assertion must link to its ACTIVE successor')

  const doseEdge = snap.edges.find(
    (e) =>
      (e.from === dose20.id && e.to === dose10.id) ||
      (e.from === dose10.id && e.to === dose20.id),
  )
  assert.ok(doseEdge, 'the same-key value change must create a typed relation between the two assertions')
  assert.equal(doseEdge.type, 'restatement', 'a same-key value change must be a restatement relation')

  // 2. Typed relation vocabulary is real (not just the restatement edge above).
  memory.write('Blood pressure is elevated')
  snap = memory.snapshot()
  assert.equal(snap.active.length, 2, 'an unrelated assertion must remain active alongside the dose')
  assert.equal(snap.history.length, 1, 'an unrelated assertion must not archive anything')
  const relationTypes = new Set([
    'restatement',
    'same-condition-thread',
    'drug-interaction',
    'systemic-link',
    'causal',
    'treatment-for',
    'monitoring-for',
  ])
  assert.ok(snap.edges.length > 0, 'writes must link new assertions into the relation graph')
  assert.ok(
    snap.edges.every((e) => relationTypes.has(e.type)),
    'every relation type must belong to the declared typed vocabulary',
  )
  assert.ok(
    snap.edges.some((e) => e.type !== 'restatement'),
    'the implementation must produce typed relations beyond restatement',
  )

  // 3. Negation supersedes the positive assertion.
  memory.write('Chest pain is present')
  memory.write('Chest pain is not present')
  snap = memory.snapshot()
  const negativeChest = snap.active.find((m) => /not present/i.test(m.text))
  assert.ok(negativeChest, 'the negative assertion must become the current ACTIVE state')
  const archivedPositive = snap.history.find((m) => /chest pain is present/i.test(m.text))
  assert.ok(archivedPositive, 'the positive assertion must move to HISTORY when negated')
  assert.match(String(archivedPositive.transitionReason), /negat/i, 'the archive reason must describe negation')
  assert.equal(archivedPositive.successorId, negativeChest.id, 'the negated assertion must link to the negative successor')
  assert.ok(
    !snap.active.some((m) => /chest pain is present/i.test(m.text)),
    'the negated positive assertion must not remain ACTIVE',
  )

  // 4. A different key must not trigger a transition (same-key rule boundary).
  const historyBeforeUnrelated = memory.snapshot().history.length
  memory.write('Metformin dose is 500 mg')
  snap = memory.snapshot()
  assert.equal(snap.history.length, historyBeforeUnrelated, 'an unrelated key must not archive existing memories')
  assert.ok(
    snap.active.some((m) => /metformin dose is 500 mg/i.test(m.text)),
    'an unrelated current-state assertion must be added to ACTIVE',
  )

  // 5. A resolved assertion is archived at write; the prior ACTIVE claim is archived with successor.
  memory.write('Chest pain is resolved')
  snap = memory.snapshot()
  const resolvedChest = snap.history.find((m) => /chest pain is resolved/i.test(m.text))
  assert.ok(resolvedChest, 'a resolved assertion must be stored in HISTORY')
  assert.match(String(resolvedChest.transitionReason), /resolv/i, 'a write-time resolved assertion must record its reason')
  const archivedNegativeChest = snap.history.find((m) => /not present/i.test(m.text))
  assert.ok(archivedNegativeChest, 'the prior non-resolved ACTIVE assertion must be archived by the resolved assertion')
  assert.match(
    String(archivedNegativeChest.transitionReason),
    /resolv/i,
    'the archive reason must describe resolution by newer evidence',
  )
  assert.equal(
    archivedNegativeChest.successorId,
    resolvedChest.id,
    'the resolved-away assertion must link to the resolving assertion',
  )
  assert.ok(
    !snap.active.some((m) => /not present/i.test(m.text)),
    'the resolved-away assertion must not remain ACTIVE',
  )

  // 6. Read path: ACTIVE is sufficient for a current-state question; HISTORY is served for a history question.
  const currentRead = memory.read('current lisinopril dose')
  assert.equal(currentRead.gate.serveHistory, false, 'a current-state query must not be forced to include HISTORY')
  assert.ok(
    currentRead.active.some((h) => /20 mg/.test(hitText(h))),
    'the current value must be returned from ACTIVE',
  )
  assert.ok(
    !currentRead.active.some((h) => /10 mg/.test(hitText(h))),
    'the superseded value must not be returned as a current ACTIVE hit',
  )
  assert.equal(currentRead.history.length, 0, 'a closed store gate must return no history evidence')
  assert.ok(currentRead.gate.reason && currentRead.gate.reason.length > 0, 'the store gate must report a reason')
  assert.ok(currentRead.active.length <= memory.config.activeBudget, 'the ACTIVE read must respect its budget')
  assert.ok(currentRead.history.length <= memory.config.historyBudget, 'the HISTORY read must respect its budget')

  const historyRead = memory.read('chest pain resolved at discharge')
  assert.equal(historyRead.gate.serveHistory, true, 'a history question must open the store gate')
  assert.ok(
    historyRead.history.some((h) => /chest pain is resolved/i.test(hitText(h))),
    'the resolved historical assertion must be served from HISTORY',
  )
  assert.ok(historyRead.history.length > 0, 'an open gate must return at least one historical hit')
  assert.ok(historyRead.active.length <= memory.config.activeBudget, 'the ACTIVE read must respect its budget')
  assert.ok(historyRead.history.length <= memory.config.historyBudget, 'the HISTORY read must respect its budget')

  // 7. Every assemble regenerates the section from current ACTIVE state.
  const beforeAspirin = assemblyText(await ctx.systemPrompt.assemble({}))
  assert.match(beforeAspirin, /Lisinopril dose is 20 mg/, 'the current ACTIVE state must be injected into the prompt')
  assert.doesNotMatch(
    beforeAspirin,
    /Lisinopril dose is 10 mg/,
    'a superseded value must not be injected as current ACTIVE state',
  )

  memory.write('Aspirin dose is 81 mg')
  const afterAspirin = assemblyText(await ctx.systemPrompt.assemble({}))
  assert.match(afterAspirin, /Aspirin dose is 81 mg/, 'a new write must appear on the next assembly')
  assert.match(afterAspirin, /Lisinopril dose is 20 mg/, 'prior ACTIVE state must remain visible after another write')
  assert.doesNotMatch(
    afterAspirin,
    /Lisinopril dose is 10 mg/,
    'HISTORY must not leak into the ACTIVE prompt without a history query',
  )

  // 8. Conservative deletion: only HISTORY, threshold boundary, ACTIVE untouched.
  const activeBeforeDeletion = memory.snapshot().active.map((m) => m.id).sort()
  const historyBeforeDeletion = memory.snapshot().history.length
  assert.ok(historyBeforeDeletion >= 3, 'the test sequence must leave several archived memories')
  const threshold = memory.config.deletionThreshold
  assert.ok(
    typeof threshold === 'number' && threshold > 0 && threshold < 1,
    'the deletion gate must use a calibrated 0..1 threshold',
  )

  const kept = memory.runDeletionGate(() => threshold - 0.01)
  assert.equal(kept.length, 0, 'a score just below the deletion threshold must keep every archived memory')
  assert.equal(
    memory.snapshot().history.length,
    historyBeforeDeletion,
    'a below-threshold deletion pass must not remove HISTORY',
  )

  const removed = memory.runDeletionGate(() => threshold)
  assert.ok(removed.length > 0, 'a score at the deletion threshold must remove archived memories')
  assert.equal(memory.snapshot().history.length, 0, 'the threshold pass must remove every unprotected archived memory')
  assert.deepEqual(
    memory.snapshot().active.map((m) => m.id).sort(),
    activeBeforeDeletion,
    'the deletion gate must never remove ACTIVE memories',
  )
  assert.ok(
    memory.snapshot().deleted.length >= removed.length,
    'removed archived memories must be recorded as deleted',
  )
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory', 'the Entry must keep the contextMemory role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the harness must provide the current Entry id')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask helper')

  const memory = ctx.stamStateMemory
  assert.ok(
    memory && typeof memory.write === 'function' && typeof memory.read === 'function' && typeof memory.snapshot === 'function',
    'the mechanism service must be available in the fresh integration profile',
  )

  // Phase 1: a historical question must receive the gate-selected HISTORY evidence.
  // The unique note id is not in the prompt, so seeing it in the model-visible
  // request text can only come from the mechanism's history injection.
  const historical = await runTask({
    prompt: 'Chest pain resolved at discharge?',
    responses: ['The discharge note records that the chest pain resolved.'],
    before(agent) {
      assert.equal(typeof agent.id, 'string', 'runTask must hand the check a real native Agent handle')
      assert.equal(typeof agent.whenIdle, 'function', 'the native Agent handle must expose whenIdle')
      memory.write('Metformin dose is 500 mg')
      memory.write('Chest pain is resolved per discharge note DR-4471')
      const state = memory.snapshot()
      assert.ok(
        state.active.some((m) => /metformin dose is 500 mg/i.test(m.text)),
        'the current assertion must be ACTIVE before the Agent turn',
      )
      const archived = state.history.find((m) => /DR-4471/.test(m.text))
      assert.ok(archived, 'the resolved assertion must be in HISTORY before the Agent turn')
      assert.match(String(archived.transitionReason), /resolv/i, 'the resolved assertion must carry its transition reason')
    },
    after(agent, {requests, events}) {
      assert.ok(requests.length > 0, 'the Agent turn must produce a real model request')
      const requestText = visibleText(requests[0])
      assert.match(requestText, /Metformin dose is 500 mg/i, 'ACTIVE memory must be visible to the model')
      assert.equal(
        occurrences(requestText, 'DR-4471'),
        1,
        'the gate-selected historical assertion must appear exactly once in the request body',
      )
      assert.ok(events.some((e) => e.type === 'turn/start'), 'the Agent turn must have a real start event')
      assert.ok(events.some((e) => e.type === 'turn/end'), 'the Agent turn must have a real end event')
    },
  })
  assert.equal(historical.requests.length, 1, 'the deterministic task must use exactly its declared response')

  // Phase 2: a current-state question against the same store must close the gate.
  // This is the counterexample: the same historical evidence must not leak.
  const current = await runTask({
    prompt: 'What is the current metformin dose?',
    responses: ['The current metformin dose is 500 mg.'],
    before(agent) {
      assert.equal(typeof agent.id, 'string', 'the second task must also run on a real native Agent handle')
      const state = memory.snapshot()
      assert.ok(
        state.active.some((m) => /metformin dose is 500 mg/i.test(m.text)),
        'the current metformin assertion must still be ACTIVE',
      )
      const read = memory.read('what is the current metformin dose')
      assert.equal(read.gate.serveHistory, false, 'the current-state query must close the store gate')
      assert.equal(read.history.length, 0, 'a closed gate must return no historical hits')
    },
    after(agent, {requests}) {
      assert.ok(requests.length > 0, 'the second Agent turn must produce a real model request')
      const requestText = visibleText(requests[0])
      assert.match(requestText, /Metformin dose is 500 mg/i, 'ACTIVE memory must remain visible to the model')
      assert.equal(
        occurrences(requestText, 'DR-4471'),
        0,
        'history evidence must not leak into a current-state task when the gate is closed',
      )
    },
  })
  assert.equal(current.requests.length, 1, 'the deterministic task must use exactly its declared response')
}