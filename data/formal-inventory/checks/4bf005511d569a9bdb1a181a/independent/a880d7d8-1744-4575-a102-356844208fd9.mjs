// Independent acceptance checks for the MADDIE evaluation/feedback gate Entry.
//
// Everything here is authored outside the plugin: no helper of the plugin's own
// self-tests is imported and no fake host context is constructed. `runtimeCheck`
// drives the service the plugin really registers in a fresh profile; the expected
// values are re-derived from the service's own requirement set (direction
// semantics, failure aggregation, synthesis trigger, termination) instead of
// copying constants out of the implementation.
//
// Paper basis (MADDIE):
//  - requirement semantics are one-sided: a "max" property passes at value <=
//    threshold, a "min" property at value >= threshold, a boolean filter only on
//    exactly true;
//  - failed requirements are aggregated into ranked failure modes and turned into
//    explicit directional objectives (max -> "decrease", min -> "increase");
//    boolean filters are hard constraints and cannot be numerically optimized;
//  - molecules that pass docking but miss a property go to the optimizer, while
//    molecules that miss many requirements go back to generation of new scaffolds
//    and must never be handed to the optimizer;
//  - only molecules satisfying every requirement enter P; the completed set S is
//    fed by synthesizability verdicts (a YES admits, a NO queues at most five
//    analogs that must be evaluated again before they can reach S);
//  - the campaign terminates when S reaches the target count or the action budget
//    is exhausted, and the final report is the S pool.
//
// Role limitation: this Entry exposes an advisory evaluation/feedback service. It
// registers no tool and replaces no AgentFactory, so it cannot drive the model
// loop; its only host coupling is the `session/event` subscription. The checks
// therefore verify (a) the gate's own decision semantics on the real registered
// service and (b) that the plugin really observes a real Agent turn.

const SERVICE_NAME = 'maddieEvalFeedbackService'

function epsilon(threshold) {
  return Math.max(Math.abs(threshold) * 0.01, 1e-3)
}

/**
 * Build a molecule record from the installed requirement set. At threshold the
 * value is exactly on the accepted edge (must pass); a failing key is moved just
 * past that edge in the direction the requirement forbids.
 */
function valuesFor(requirements, { fail = [], missing = [] } = {}) {
  const values = {}
  for (const req of requirements) {
    if (missing.includes(req.key)) continue
    if (req.kind === 'filter') {
      values[req.key] = fail.includes(req.key) ? false : true
      continue
    }
    if (!fail.includes(req.key)) {
      values[req.key] = req.threshold
      continue
    }
    values[req.key] = req.direction === 'max'
      ? req.threshold + epsilon(req.threshold)
      : req.threshold - epsilon(req.threshold)
  }
  return values
}

function molecule(id, requirements, options) {
  return { id, values: valuesFor(requirements, options) }
}

function expectedFailureModes(evaluations) {
  const counts = new Map()
  for (const ev of evaluations) {
    for (const failure of ev.failures) counts.set(failure.key, (counts.get(failure.key) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => (b.count - a.count) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

function expectedObjectives(failureModes, requirements) {
  const byKey = new Map(requirements.map((req) => [req.key, req]))
  const objectives = []
  for (const mode of failureModes) {
    if (objectives.length >= 3) break
    const req = byKey.get(mode.key)
    if (!req || req.kind === 'filter') continue
    objectives.push({
      key: req.key,
      verb: req.direction === 'max' ? 'decrease' : 'increase',
      target: req.threshold,
      direction: req.direction,
    })
  }
  return objectives
}

/** Model-visible text of one recorded model request: text blocks only. */
function requestText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') {
      parts.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function countOf(haystack, needle) {
  return haystack.split(needle).length - 1
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(
    service,
    `[${role}] ${entryId}: the fresh profile registers no "${SERVICE_NAME}". The Entry is installed without configuration and apply(ctx, {}) calls createEvaluationService({}) -> normalizeRequirements(undefined), which rejects a missing requirement list, so the plugin cannot load as installed. It must initialise the declared MADDIE requirement set (or accept install-time configuration) so the evaluation service exists.`,
  )

  for (const method of ['submitBatch', 'submitSynthesisVerdicts', 'finalReport']) {
    assert.equal(typeof service[method], 'function', `[${role}] the evaluation service must expose ${method}()`)
  }
  assert.ok(Array.isArray(service.poolP) && Array.isArray(service.poolS), `[${role}] the service must expose readable P and S pools`)
  assert.equal(service.finished, false, `[${role}] a fresh campaign must not already be finished`)

  const reqs = service.requirements
  assert.ok(Array.isArray(reqs) && reqs.length >= 3, `[${role}] the installed requirement set must carry at least three requirements (docking + property + filter), got ${Array.isArray(reqs) ? reqs.length : typeof reqs}`)
  assert.ok(reqs.every((r) => r && typeof r.key === 'string' && r.key.trim() !== ''), `[${role}] every requirement needs a non-empty key`)
  const properties = reqs.filter((r) => r.kind === 'property')
  const filters = reqs.filter((r) => r.kind === 'filter')
  assert.ok(properties.length >= 2, `[${role}] the requirement set must contain at least two numeric properties, got ${properties.length}`)
  assert.ok(properties.every((r) => (r.direction === 'max' || r.direction === 'min') && Number.isFinite(r.threshold)), `[${role}] every numeric property needs direction 'max'|'min' and a finite threshold`)
  assert.ok(filters.length >= 1, `[${role}] the declared requirement set includes a boolean filter (Lilly), needed to verify that filters are constraints and not optimizable objectives`)
  assert.ok(Number.isInteger(service.targetCount) && service.targetCount >= 1, `[${role}] targetCount must be a positive integer, got ${service.targetCount}`)
  assert.ok(
    Number.isInteger(service.maxActions) && service.maxActions >= 20,
    `[${role}] the campaign budget must afford an evaluation/synthesis cycle (expected the paper's 100-action budget, got ${service.maxActions})`,
  )

  // --- invalid input must not be charged against the campaign budget ---------
  const baseRemaining = service.actionsRemaining
  assert.equal(baseRemaining, service.maxActions, `[${role}] a fresh campaign must start with its full action budget`)
  assert.throws(() => service.submitBatch([]), /non-empty/i, `[${role}] an empty batch must be rejected`)
  assert.equal(service.actionsRemaining, baseRemaining, `[${role}] a rejected empty batch must not consume campaign budget`)
  assert.throws(() => service.submitSynthesisVerdicts('not-a-list'), /array/i, `[${role}] a non-list verdict payload must be rejected`)
  assert.equal(service.actionsRemaining, baseRemaining, `[${role}] a rejected verdict payload must not consume campaign budget`)

  // --- one failing property each: the exact threshold must pass, one epsilon
  //     past it must fail, and the failures must become ranked modes/objectives
  const probes = properties.map((req) => ({ req, id: `nm-${req.key}`, record: molecule(`nm-${req.key}`, reqs, { fail: [req.key] }) }))
  const batch1 = service.submitBatch(probes.map((p) => p.record))
  assert.equal(batch1.actionsRemaining, baseRemaining - 1, `[${role}] one submitted batch must consume exactly one action`)
  assert.equal(batch1.evaluations.length, probes.length, `[${role}] every submitted molecule must be evaluated`)
  for (const probe of probes) {
    const evaluation = batch1.evaluations.find((ev) => ev.id === probe.id)
    assert.equal(evaluation.passes, false, `[${role}] ${probe.id} moves ${probe.req.key} past its ${probe.req.direction} threshold and must fail`)
    assert.equal(evaluation.failures.length, 1, `[${role}] ${probe.id} only changes ${probe.req.key}, so exactly one requirement may fail`)
    assert.equal(evaluation.failures[0].key, probe.req.key, `[${role}] ${probe.id} must fail ${probe.req.key}`)
  }
  assert.deepEqual(batch1.failureModes, expectedFailureModes(batch1.evaluations), `[${role}] failure modes must aggregate per-key failure counts ranked by count desc then key asc`)
  assert.deepEqual(batch1.objectives, expectedObjectives(batch1.failureModes, reqs), `[${role}] objectives must be directional (max -> decrease, min -> increase) with the threshold as target, at most three, and must not include boolean filters`)
  assert.ok(batch1.objectives.length >= 1, `[${role}] failing numeric properties must produce at least one optimization objective`)
  assert.equal(batch1.buckets.passed.length, 0, `[${role}] no probe molecule passes, so no molecule may count as passed`)
  assert.ok(batch1.buckets.nearMiss.length >= 1, `[${role}] a molecule failing a single non-anchor requirement is a near miss, not a many-failure`)
  const nearMissIds = new Set(batch1.buckets.nearMiss)
  assert.ok(batch1.optimizationCandidates.length >= 1, `[${role}] near misses must be offered to the optimizer`)
  assert.ok(
    batch1.optimizationCandidates.every((id) => nearMissIds.has(id)),
    `[${role}] the optimizer may only receive near misses (docking-pass but property-fail); got candidates outside the near-miss bucket: ${JSON.stringify(batch1.optimizationCandidates)}`,
  )
  const evalById = new Map(batch1.evaluations.map((ev) => [ev.id, ev]))
  for (const id of batch1.optimizationCandidates) {
    const evaluation = evalById.get(id)
    assert.ok(evaluation.failures.some((failure) => failure.kind === 'property'), `[${role}] optimizer candidate ${id} fails no optimizable property requirement; boolean filters cannot be optimized`)
  }
  assert.equal(batch1.decision.action, 'optimize', `[${role}] with P empty and candidates present the next action must be optimize, got ${JSON.stringify(batch1.decision)}`)
  assert.deepEqual(batch1.decision.candidates, batch1.optimizationCandidates, `[${role}] the optimize decision must carry the selected candidates`)

  // --- every requirement failing in one molecule: many-failure, not near miss,
  //     and it must go back to generation instead of the optimizer
  const poolBeforeMany = service.poolP.length
  const allFail = molecule('many-all', reqs, { fail: reqs.map((req) => req.key) })
  const batch2 = service.submitBatch([allFail])
  assert.equal(batch2.evaluations[0].passes, false, `[${role}] a molecule with no valid values must fail`)
  assert.equal(batch2.evaluations[0].failures.length, reqs.length, `[${role}] a molecule with no valid values must fail every requirement, got ${JSON.stringify(batch2.evaluations[0].failures.map((f) => f.key))}`)
  assert.ok(batch2.buckets.manyFailures.includes('many-all'), `[${role}] a molecule failing every requirement is a many-failure, got buckets ${JSON.stringify(batch2.buckets)}`)
  assert.deepEqual(batch2.optimizationCandidates, [], `[${role}] a many-failure molecule must not be handed to the optimizer (paper routes it back to generation)`)
  assert.equal(batch2.decision.action, 'generate', `[${role}] with no near misses the next action must be generate (explore new scaffolds), got ${JSON.stringify(batch2.decision)}`)
  assert.equal(service.poolP.length, poolBeforeMany, `[${role}] failing molecules must not be promoted to the P pool`)

  // --- boundary pass: every requirement exactly on the accepted edge passes,
  //     a boolean filter that is not exactly true fails without producing an
  //     optimizable objective
  const passRecord = molecule('p-pass', reqs, {})
  const filterOnly = molecule('flt-only', reqs, { fail: filters.map((req) => req.key) })
  const batch3 = service.submitBatch([passRecord, filterOnly])
  assert.equal(batch3.evaluations[0].passes, true, `[${role}] a molecule exactly on every accepted threshold must pass (max: <=, min: >=)`)
  assert.equal(batch3.evaluations[0].failures.length, 0, `[${role}] a passing molecule must report no failures`)
  assert.deepEqual(service.poolP, ['p-pass'], `[${role}] a batch meeting every requirement must be promoted to P, got ${JSON.stringify(service.poolP)}`)
  assert.equal(batch3.evaluations[1].passes, false, `[${role}] a molecule that is not exactly true for the boolean filter must fail`)
  assert.deepEqual(batch3.objectives, [], `[${role}] filter-only failures must not produce optimization objectives`)
  assert.ok(!batch3.optimizationCandidates.includes('flt-only'), `[${role}] a molecule failing only a boolean filter has no optimizable property and must not be routed to the optimizer`)

  const beforeDuplicate = service.actionsRemaining
  const batch4 = service.submitBatch([passRecord])
  assert.deepEqual(service.poolP, ['p-pass'], `[${role}] re-submitting an already admitted molecule must not duplicate it in P`)
  assert.equal(batch4.actionsRemaining, beforeDuplicate - 1, `[${role}] a re-submitted batch still consumes one action`)

  // --- synthesis verdicts: NO keeps the molecule out of S and queues at most
  //     five analogs; those analogs must be evaluated before they can enter S
  const analogs = ['a-1', 'a-2', 'a-3', 'a-4', 'a-5', 'a-6']
  const verdict1 = service.submitSynthesisVerdicts([
    { id: 'p-pass', decision: 'no', analogs },
    { id: 'ghost', decision: 'yes' },
  ])
  assert.deepEqual(verdict1.rejected, ['ghost'], `[${role}] a verdict for an id outside P must be rejected`)
  assert.deepEqual(verdict1.admitted, [], `[${role}] a NO verdict must not admit the molecule into S`)
  assert.deepEqual(verdict1.poolS, [], `[${role}] S must stay empty while every verdict so far is NO or rejected`)
  assert.deepEqual(verdict1.analogsToEvaluate, analogs.slice(0, 5), `[${role}] a NO verdict may queue at most five analogs, got ${JSON.stringify(verdict1.analogsToEvaluate)}`)

  const analogBatch = service.submitBatch(verdict1.analogsToEvaluate.map((id) => molecule(id, reqs, {})))
  assert.ok(analogBatch.evaluations.every((ev) => ev.passes), `[${role}] the queued analogs must be re-evaluated as a fresh batch`)
  assert.ok(verdict1.analogsToEvaluate.every((id) => service.poolP.includes(id)), `[${role}] analogs must re-enter the campaign through P after passing`)
  assert.deepEqual(service.poolS, [], `[${role}] no molecule may reach S before a YES verdict`)

  const verdict2 = service.submitSynthesisVerdicts([{ id: 'a-1', decision: 'yes' }])
  assert.deepEqual(verdict2.admitted, ['a-1'], `[${role}] a YES verdict must admit the evaluated analog into S`)
  assert.deepEqual(service.poolS, ['a-1'], `[${role}] S must contain the admitted analog only, got ${JSON.stringify(service.poolS)}`)
  assert.ok(!service.poolS.includes('p-pass'), `[${role}] a molecule rejected as unsynthesizable must stay out of S`)

  // --- synthesis trigger: a P pool that already covers the target gap must make
  //     the next decision synthesis, carrying exactly the unsynthesized P members
  const need = Math.max(0, service.targetCount + 1 - service.poolP.length)
  if (need > 0) {
    const fillers = Array.from({ length: need }, (_, index) => molecule(`fill-${index}`, reqs, {}))
    const fillBatch = service.submitBatch(fillers)
    assert.ok(fillBatch.evaluations.every((ev) => ev.passes), `[${role}] the fillers must satisfy every requirement`)
    assert.equal(fillBatch.decision.action, 'synthesize', `[${role}] once unsynthesized P covers the target gap the next action must be synthesis, got ${JSON.stringify(fillBatch.decision)}`)
    assert.deepEqual(fillBatch.decision.candidates, fillBatch.poolP.filter((id) => !fillBatch.poolS.includes(id)), `[${role}] the synthesis decision must carry exactly the unsynthesized P members`)
    assert.equal(fillBatch.decision.gap, service.targetCount - fillBatch.poolS.length, `[${role}] the synthesis decision must report the remaining gap`)
  }
  const gapNow = service.targetCount - service.poolS.length
  const unsynthesizedNow = service.poolP.filter((id) => !service.poolS.includes(id))
  assert.ok(unsynthesizedNow.length >= gapNow, `[${role}] precondition: P must hold enough verified molecules to reach the target, P=${JSON.stringify(service.poolP)} S=${JSON.stringify(service.poolS)}`)
  const triggerProbe = service.submitBatch([molecule('trigger-probe', reqs, { fail: [properties[0].key] })])
  assert.equal(triggerProbe.decision.action, 'synthesize', `[${role}] unsynthesized P already covers the gap, so the next action must be synthesis, got ${JSON.stringify(triggerProbe.decision)}`)
  assert.deepEqual(triggerProbe.decision.candidates, triggerProbe.poolP.filter((id) => !triggerProbe.poolS.includes(id)), `[${role}] the synthesis decision must list the unsynthesized P members`)
  assert.equal(triggerProbe.decision.gap, gapNow, `[${role}] the synthesis decision must report targetCount - |S| as the gap`)

  // --- termination: S reaching the target count finishes the campaign, the final
  //     report is the S pool, and a finished campaign rejects further work
  const yesVerdicts = unsynthesizedNow
    .filter((id) => id !== 'p-pass')
    .map((id) => ({ id, decision: 'yes' }))
  assert.ok(yesVerdicts.length >= 1, `[${role}] precondition: at least one verified molecule must remain to be admitted`)
  const finalVerdict = service.submitSynthesisVerdicts(yesVerdicts)
  assert.equal(service.finished, true, `[${role}] the campaign must terminate once S reaches the target count`)
  assert.equal(finalVerdict.decision.action, 'finish', `[${role}] the terminal decision must be finish, got ${JSON.stringify(finalVerdict.decision)}`)
  assert.equal(finalVerdict.decision.reason, 'satisfied-pool-reached-target', `[${role}] the terminal reason must report that S reached the target, got ${finalVerdict.decision.reason}`)
  const report = service.finalReport()
  assert.equal(report.finished, true, `[${role}] the final report must be marked finished`)
  assert.equal(report.finishReason, 'satisfied-pool-reached-target', `[${role}] the final report must keep the terminal reason`)
  assert.ok(report.poolS.length >= service.targetCount, `[${role}] the final report must hold at least the target count in S, got ${report.poolS.length} < ${service.targetCount}`)
  assert.ok(report.poolS.every((id) => report.poolP.includes(id)), `[${role}] every S member must also be a P member`)
  assert.ok(!report.poolS.includes('p-pass'), `[${role}] the molecule rejected as unsynthesizable must not appear in the final S report`)
  assert.ok(report.poolS.includes('a-1'), `[${role}] the admitted analog must appear in the final S report`)
  assert.equal(report.actionsUsed, service.maxActions - report.actionsRemaining, `[${role}] actionsUsed must equal the budget consumed, got ${report.actionsUsed} vs ${service.maxActions - report.actionsRemaining}`)
  assert.equal(report.history.length, report.actionsUsed, `[${role}] the campaign must record one history entry per consumed action, got ${report.history.length} vs ${report.actionsUsed}`)
  assert.throws(() => service.submitBatch([molecule('late', reqs, {})]), /finished/i, `[${role}] a finished campaign must reject further batches`)
  assert.throws(() => service.submitSynthesisVerdicts([{ id: 'a-1', decision: 'yes' }]), /finished/i, `[${role}] a finished campaign must reject further verdicts`)
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(typeof runTask, 'function', `[${role}] the host must provide runTask for the integration check`)
  const marker = `gate-turn-${String(role)}-${Date.now().toString(36)}`
  let service

  const result = await runTask({
    prompt: `Report the current evaluation-gate state. Keep this token verbatim in your reply: ${marker}`,
    responses: [`acknowledged ${marker}`],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, `[${role}] the integration task must run a real Agent session`)
      service = ctx.reflect.get(SERVICE_NAME)
    },
    after(agent, observed) {
      assert.ok(
        service,
        `[${role}] ${entryId}: the real DSH profile registers no "${SERVICE_NAME}" while an Agent turn runs, so the evaluation gate does not exist as a host service. The Entry installs without configuration and apply(ctx, {}) rejects a missing requirement list; it must initialise the declared requirement set (or accept install-time configuration).`,
      )
      assert.ok(Array.isArray(observed.requests) && observed.requests.length >= 1, `[${role}] the integration turn must make at least one model request`)
      const visible = observed.requests.map(requestText)
      assert.equal(countOf(visible[0], marker), 1, `[${role}] the task input must reach the model exactly once; the model-visible prompt did not carry the token verbatim`)
      assert.equal(countOf(visible.join('\n'), marker), 1, `[${role}] the evaluation gate must not duplicate or inject text into the model context`)
      const turnEnds = observed.events.filter((event) => event.type === 'turn/end')
      assert.equal(turnEnds.length, 1, `[${role}] the integration task must contain exactly one real turn end, got ${turnEnds.length}`)
      assert.equal(turnEnds[0].data?.reason?.kind, 'completed', `[${role}] the integration turn must complete normally, got ${JSON.stringify(turnEnds[0].data)}`)
      const observedEvent = observed.events.filter((event) => event.type === 'step/end' || event.type === 'turn/end').at(-1)
      assert.ok(observedEvent, `[${role}] the real turn must contain step/turn end events`)
      const lastEvent = service.__lastEvent
      assert.ok(lastEvent && typeof lastEvent === 'object', `[${role}] the gate recorded no session event for the real Agent turn, so it does not observe host session events`)
      assert.equal(lastEvent.sessionId, agent.id, `[${role}] the gate must observe the running Agent session, got ${String(lastEvent.sessionId)} instead of ${agent.id}`)
      assert.equal(lastEvent.type, observedEvent.type, `[${role}] the gate must record the last real step/turn end event, got ${lastEvent.type} while the host emitted ${observedEvent.type}`)
      assert.equal(lastEvent.seq, observedEvent.seq, `[${role}] the gate must record the sequence of the observed event, got ${String(lastEvent.seq)} instead of ${String(observedEvent.seq)}`)
    },
  })
  assert.ok(result && Array.isArray(result.events) && result.events.length > 0, `[${role}] the integration task must return the real session events`)

  // --- budget exhaustion on this profile's own service instance: the campaign
  //     must terminate when the action budget runs out, with an empty S report
  const targetCount = service.targetCount
  assert.ok(Number.isInteger(targetCount) && targetCount >= 1, `[${role}] targetCount must be a positive integer, got ${targetCount}`)
  assert.ok(Number.isInteger(service.maxActions) && service.maxActions >= 1, `[${role}] the campaign must declare a positive action budget, got ${service.maxActions}`)
  assert.equal(service.finished, false, `[${role}] the Agent turn must not finish the campaign by itself`)
  let submissions = 0
  let lastBatch
  while (!service.finished && submissions <= service.maxActions + 2) {
    lastBatch = service.submitBatch([{ id: `budget-${submissions}`, values: {} }])
    submissions += 1
  }
  assert.equal(service.finished, true, `[${role}] the campaign must terminate when its action budget is exhausted (submitted ${submissions} batches)`)
  assert.equal(submissions, service.maxActions, `[${role}] the campaign must consume exactly maxActions actions before terminating, got ${submissions} of ${service.maxActions}`)
  assert.equal(lastBatch.decision.action, 'finish', `[${role}] the terminal decision must be finish, got ${JSON.stringify(lastBatch.decision)}`)
  assert.equal(lastBatch.decision.reason, 'budget-exhausted', `[${role}] an exhausted budget must finish with reason budget-exhausted, got ${lastBatch.decision.reason}`)
  const report = service.finalReport()
  assert.equal(report.finishReason, 'budget-exhausted', `[${role}] the final report must keep the budget-exhausted reason`)
  assert.equal(report.actionsRemaining, 0, `[${role}] no action may remain after budget exhaustion, got ${report.actionsRemaining}`)
  assert.equal(report.history.length, report.actionsUsed, `[${role}] the campaign must record one history entry per consumed action`)
  assert.deepEqual(report.poolS, [], `[${role}] no molecule reached S, so the final S report must be empty`)
  assert.ok(report.poolP.every((id) => report.poolS.includes(id)), `[${role}] S must be a subset of P`)
  assert.throws(() => service.submitBatch([{ id: 'after-finish', values: {} }]), /finished|remaining/i, `[${role}] a finished campaign must reject further batches`)
  assert.throws(() => service.submitSynthesisVerdicts([{ id: 'budget-0', decision: 'yes' }]), /finished|remaining/i, `[${role}] a finished campaign must reject further verdicts`)
}