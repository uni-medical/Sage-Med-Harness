// LOCKED: false
/**
 * Independent acceptance for the MedKGent temporal evidence-memory context plugin.
 *
 * Paper basis (MedKGent, npj Digital Medicine 2026):
 *  - Extractor Agent: sampling-based self-consistency confidence = occurrence
 *    frequency over N stochastic runs, floored to the nearest lower multiple of
 *    0.05; candidates below 0.6 are discarded.
 *  - Constructor Agent: recurrent evidence reinforces confidence with
 *    s = 1 - (1 - s)(1 - s0), appends PubMed provenance (dedupe, insertion order)
 *    and keeps the latest publication timestamp.
 *  - Relation conflicts on one entity pair are held with both sides' confidence
 *    and timestamp for adjudication; the adjudicator may keep the existing
 *    relation or select the incoming one, after which exactly one relation
 *    remains and provenance of the pair is preserved.
 *  - The plugin is a context-memory component: it registers one dynamic
 *    runtime-context contribution (not a static system section) whose text is
 *    re-derived from live memory on every assembly, so state changes reach the
 *    real model request and the host persists a real runtime-context snapshot.
 *
 * This file is an independent repair of the repair-20 frozen check. Corrections
 * (each justified in review.json):
 *  (1) The shared conflict helper required the literal "0.985" in every phase.
 *      The integration scenario seeds 0.7 then 0.9, so Equation (1) gives
 *      1-(1-0.7)(1-0.9)=0.97 (rendered "0.970"), and the check itself asserts
 *      existing.confidence===0.97. 0.985 exists only in the runtime scenario that
 *      additionally observes 0.5 on top of 0.97. The expectation is now derived
 *      from each scenario's own seeds by an independent accumulation formula.
 *  (2) The persisted snapshot expectation hard-coded "1 relation"; it is now
 *      bound to the live edge count observed for this profile.
 *  (3) Persisted-snapshot assertions read only the newest runtime-context message.
 *      The host keeps earlier snapshots in conversation history and marks the new
 *      one as replacing them, so scanning the whole request for negative claims
 *      would misread retained history as current injection.
 *
 * No plugin source, old Entry hash, self-test, or user-inventory scan is used.
 */

const SERVICE = 'medkgentEvidenceMemory'
const CONTEXT_NAME = 'medkgentEvidenceMemory.evidence'
const ISO_1999 = new Date('1999-12-31T00:00:00.000Z').toISOString()
const ISO_2000 = new Date('2000-01-01T00:00:00.000Z').toISOString()
const ISO_2001 = new Date('2001-01-01T00:00:00.000Z').toISOString()

/** Independent MedKGent Equation (1) reinforcement, rounded like a 1e-6 store. */
function accumulate(confidence, observed) {
  return Math.min(1, Math.round((1 - (1 - confidence) * (1 - observed)) * 1e6) / 1e6)
}

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function requestMessages(request) {
  return Array.isArray(request && request.messages) ? request.messages : []
}

/** Model-visible text of one request: messages[].content text blocks only. */
function requestText(request) {
  return requestMessages(request).map((message) => textFromContent(message && message.content)).join('\n')
}

/** The plugin's dynamic context from a real assembly, located by its registered name. */
function evidenceContext(assembled) {
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : []
  return contexts.find((entry) => entry && entry.name === CONTEXT_NAME) || null
}

/** The newest runtime-context message carried by a real model request. */
function latestSnapshotMessage(request) {
  const messages = requestMessages(request)
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message && message.source && message.source.kind === 'runtime-context') return message
  }
  // The host records source metadata on requests; fall back to the newest message
  // that carries the live summary if a transport strips metadata.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = textFromContent(messages[index] && messages[index].content)
    if (text.includes('Evidence memory')) return messages[index]
  }
  return null
}

/** The newest persisted runtime-context snapshot event of a real session. */
function latestRuntimeContextEvent(events) {
  const list = Array.isArray(events) ? events : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index]
    if (event && event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context') {
      return {
        text: textFromContent(event.data.content),
        source: event.data.source,
      }
    }
  }
  return null
}

/** Resolve the plugin service from a real agent scope, falling back to the host root scope. */
function evidenceService(ctx, agent) {
  try {
    const scoped = agent && agent.ctx && agent.ctx.reflect ? agent.ctx.reflect.get(SERVICE) : undefined
    if (scoped) return scoped
  } catch {
    // fall through to the root scope
  }
  return ctx.reflect.get(SERVICE)
}

function bodyOf(service, assert) {
  assert.ok(service && typeof service === 'object', 'plugin service ' + SERVICE + ' must be registered in the real host')
  for (const name of ['observe', 'estimateConfidence', 'resolveConflict', 'stats', 'renderSummary']) {
    assert.equal(typeof service[name], 'function', 'service.' + name + ' must be callable')
  }
  assert.ok(service.memory && typeof service.memory === 'object', 'service.memory must expose the live evidence store')
  return service
}

function edgeCountOf(text) {
  const match = /Evidence memory: (\d+) relation edges/.exec(text)
  return match === null ? null : Number(match[1])
}

function provenanceCountOf(text) {
  const match = /edges with PubMed provenance: (\d+)/.exec(text)
  return match === null ? null : Number(match[1])
}

function assertEdgeCount(assert, text, count, label) {
  assert.equal(edgeCountOf(text), count, label + ' must render the live edge count ' + count)
}

function assertProvenanceCount(assert, text, count, label) {
  assert.equal(provenanceCountOf(text), count, label + ' must render the provenance count ' + count)
}

/**
 * Both sides of a pending conflict must be rendered with the confidence and
 * timestamp of THIS scenario's evidence, not a literal borrowed from elsewhere.
 */
function assertBothConflictSides(assert, text, sides, label) {
  const fragments = [
    sides.head,
    sides.tail,
    sides.existing.relation,
    sides.incoming.relation,
    `s=${sides.existing.confidence.toFixed(3)}`,
    `s=${sides.incoming.confidence.toFixed(3)}`,
    `t=${sides.existing.timestamp}`,
    `t=${sides.incoming.timestamp}`,
    '[incoming]',
  ]
  for (const fragment of fragments) {
    assert.ok(text.includes(fragment), label + ' must contain conflict evidence ' + JSON.stringify(fragment))
  }
}

function assertRuntimeSnapshotMaterialized(assert, snapshot, expectedEdges, label) {
  assert.ok(snapshot, label + ' must persist a real runtime-context snapshot')
  assert.equal(snapshot.source.form, 'snapshot', label + ' must use the real runtime-context snapshot form')
  assert.ok(Array.isArray(snapshot.source.sections), label + ' must record the materialized context sections')
  const section = snapshot.source.sections.find((entry) => entry && entry.name === CONTEXT_NAME)
  assert.ok(section, label + ' must attribute the plugin dynamic context ' + CONTEXT_NAME)
  assert.equal(typeof section.text, 'string')
  assertEdgeCount(assert, section.text, expectedEdges, label + ' plugin section')
  assertEdgeCount(assert, snapshot.text, expectedEdges, label + ' message text')
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory')
  assert.ok(entryId, 'entryId is required')
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real host systemPrompt.assemble is required')

  const service = bodyOf(ctx.reflect.get(SERVICE), assert)
  const tag = 'MEDKG-' + Date.now() + '-' + Math.floor(Math.random() * 1e6)
  const head = 'NPPA-' + tag
  const tail = 'Water-' + tag

  // Baseline: the plugin's dynamic context is already in the assembled prompt and
  // reports the real current store size (normally 0 in a fresh profile).
  const base = service.stats()
  const baselineAssembly = await ctx.systemPrompt.assemble({})
  const baselineContext = evidenceContext(baselineAssembly)
  assert.ok(baselineContext, 'the plugin must register the dynamic context ' + CONTEXT_NAME)
  assert.equal(
    (baselineAssembly.sections || []).some((section) => section && section.name === CONTEXT_NAME),
    false,
    'the evidence memory must be a dynamic runtime context, not a static system section',
  )
  assertEdgeCount(assert, baselineContext.text, base.edges, 'baseline assembled context')
  assertProvenanceCount(assert, baselineContext.text, base.edgesWithProvenance, 'baseline assembled context')

  // (1) Sampling-based self-consistency confidence, floored to 0.05.
  const majority = { head: 'TrialDrug-' + tag, relation: 'Treat', tail: 'Condition-' + tag }
  const runs13 = Array.from({ length: 20 }, (_, index) => (index < 13 ? [majority] : []))
  const estimate = service.estimateConfidence(runs13)
  assert.equal(estimate.kept.length, 1, 'a 13/20 majority triple must be kept')
  assert.equal(estimate.dropped.length, 0)
  assert.equal(estimate.kept[0].confidence, 0.65, '13/20 = 0.65 must be floored to the 0.05 grid')
  assert.equal(estimate.kept[0].count, 13)

  const runs11 = Array.from({ length: 20 }, (_, index) => (index < 11 ? [majority] : []))
  const lowEstimate = service.estimateConfidence(runs11)
  assert.equal(lowEstimate.kept.length, 0, '11/20 = 0.55 is below the default 0.6 threshold')
  assert.equal(lowEstimate.dropped.length, 1)
  assert.equal(lowEstimate.dropped[0].confidence, 0.55)

  // Threshold boundary is inclusive at 0.6 (12/20) and configurable.
  const runs12 = Array.from({ length: 20 }, (_, index) => (index < 12 ? [majority] : []))
  const boundary = service.estimateConfidence(runs12)
  assert.equal(boundary.kept.length, 1, '12/20 = 0.60 must be retained at the default threshold')
  assert.equal(boundary.kept[0].confidence, 0.6)
  const strict = service.estimateConfidence(runs13, { minConfidence: 0.7 })
  assert.equal(strict.kept.length, 0, 'a configured 0.7 threshold must drop a 0.65 triple')
  assert.equal(strict.dropped[0].confidence, 0.65)

  // One run must not count the same triple twice.
  const duplicated = service.estimateConfidence([[majority, majority], [majority], []])
  assert.equal(duplicated.kept.length, 1)
  assert.equal(duplicated.kept[0].count, 2, 'duplicates inside one inference run count once')
  assert.equal(duplicated.kept[0].confidence, 0.65)
  assert.deepEqual(service.estimateConfidence([]), { kept: [], dropped: [] })

  // (2) Evidence accumulation: s = 1 - (1 - s)(1 - s0), provenance order, latest time.
  const reinforced = accumulate(0.7, 0.9)
  const monotonic = accumulate(reinforced, 0.5)
  assert.equal(reinforced, 0.97, 'independent Equation (1) recomputation for 0.7 and 0.9')
  assert.equal(monotonic, 0.985, 'independent Equation (1) recomputation for 0.97 and 0.5')
  const first = service.observe({ head, relation: 'Negative_Correlate', tail, confidence: 0.7, pmid: '10691132', timestamp: '1999-12-31' })
  assert.equal(first.status, 'inserted')
  const second = service.observe({ head, relation: 'Negative_Correlate', tail, confidence: 0.9, pmid: '10494624', timestamp: '2000-01-01' })
  assert.equal(second.status, 'reinforced')
  assert.equal(second.confidence, reinforced, 'paper example 0.7 + 0.9 must reinforce to 0.97')
  const third = service.observe({ head, relation: 'Negative_Correlate', tail, confidence: 0.5, pmid: 10494624, timestamp: '1998-06-01' })
  assert.equal(third.status, 'reinforced')
  assert.equal(third.confidence, monotonic, 'reinforcement is monotonic: 0.97 + 0.5 -> 0.985')
  const edge = service.memory.get(head, 'Negative_Correlate', tail)
  assert.ok(edge, 'reinforced edge must exist')
  assert.deepEqual(edge.pmids, ['10691132', '10494624'], 'PubMed IDs are deduplicated and keep insertion order')
  assert.equal(edge.timestamp, ISO_2000, 'an older observation must not move the timestamp backwards')
  assert.equal(edge.observations, 3)

  // Confidence threshold applies to observations: exactly 0.6 is kept, 0.55 discarded.
  const thresholdPair = { head: 'Threshold-' + tag, relation: 'Prevent', tail: 'Event-' + tag }
  const atThreshold = service.observe({ ...thresholdPair, confidence: 0.6, pmid: '30000001', timestamp: '2021-01-01' })
  assert.equal(atThreshold.status, 'inserted', 'confidence 0.6 is at the inclusive threshold')
  const below = service.observe({ head: 'Below-' + tag, relation: 'Inhibit', tail: 'Event-' + tag, confidence: 0.55 })
  assert.equal(below.status, 'discarded', 'confidence below 0.6 must be discarded')
  assert.equal(service.memory.size(), base.edges + 2)
  const raised = service.stats()
  assert.equal(raised.observations, base.observations + 5)
  assert.equal(raised.reinforcements, base.reinforcements + 2)
  assert.equal(raised.discarded, base.discarded + 1)
  assert.equal(raised.edgesWithProvenance, base.edgesWithProvenance + 2)

  // The registered dynamic context re-renders the new state (no restart, no manual call).
  const afterStateContext = evidenceContext(await ctx.systemPrompt.assemble({}))
  assert.ok(afterStateContext, 'dynamic context must stay registered after updates')
  assertEdgeCount(assert, afterStateContext.text, base.edges + 2, 'assembled context after reinforcement')
  assertProvenanceCount(assert, afterStateContext.text, base.edgesWithProvenance + 2, 'assembled context after reinforcement')

  // (3a) Conflict where the adjudicator keeps the existing relation: no change.
  const keepHead = 'Ace-' + tag
  const keepTail = 'Edema-' + tag
  const keepObservation = service.observe({ head: keepHead, relation: 'Treat', tail: keepTail, confidence: 0.8, timestamp: '2002-01-01' })
  assert.equal(keepObservation.status, 'inserted')
  const keepConflict = service.observe({ head: keepHead, relation: 'Associate', tail: keepTail, confidence: 0.9, timestamp: '2003-01-01' })
  assert.equal(keepConflict.status, 'conflict', 'a different relation on the same entity pair must be marked for adjudication')
  assert.equal(keepConflict.conflict.existing.length, 1)
  assert.equal(keepConflict.conflict.existing[0].relation, 'Treat')
  assert.equal(keepConflict.conflict.existing[0].confidence, 0.8)
  assert.equal(keepConflict.conflict.incoming.relation, 'Associate')
  assert.equal(keepConflict.conflict.incoming.confidence, 0.9)
  assert.equal(keepConflict.conflict.incoming.timestamp, new Date('2003-01-01T00:00:00.000Z').toISOString())
  assert.equal(service.stats().pendingConflicts, base.pendingConflicts + 1, 'the conflict must count as pending')
  assert.equal(service.memory.get(keepHead, 'Associate', keepTail), null, 'an unresolved conflicting relation must not be committed')
  const keptExisting = service.resolveConflict(keepHead, keepTail, 'Treat')
  assert.equal(keptExisting.kept.relation, 'Treat')
  assert.equal(service.memory.get(keepHead, 'Treat', keepTail).confidence, 0.8, 'keeping the existing relation must not change its confidence')
  assert.equal(service.memory.get(keepHead, 'Associate', keepTail), null)
  assert.equal(service.stats().pendingConflicts, base.pendingConflicts, 'adjudication must clear the pending conflict')

  // (3b) Conflict where the adjudicator selects the incoming relation: replace.
  const conflictResult = service.observe({ head, relation: 'Associate', tail, confidence: 0.8, timestamp: '2001-01-01' })
  assert.equal(conflictResult.status, 'conflict', 'a different relation on the same entity pair must be marked for adjudication')
  assert.ok(conflictResult.conflict, 'conflict must carry both sides')
  assert.equal(conflictResult.conflict.incoming.confidence, 0.8)
  assert.equal(conflictResult.conflict.incoming.timestamp, ISO_2001)
  assert.equal(conflictResult.conflict.existing.length, 1)
  assert.equal(conflictResult.conflict.existing[0].relation, 'Negative_Correlate')
  assert.equal(conflictResult.conflict.existing[0].confidence, monotonic, 'the reinforced side keeps the independently derived 0.985')
  assert.equal(conflictResult.conflict.existing[0].timestamp, ISO_2000)
  assert.deepEqual(conflictResult.conflict.existing[0].pmids, ['10691132', '10494624'])
  assert.equal(service.memory.size(), base.edges + 3, 'a conflicting observation must not be inserted as a second edge')
  assert.equal(service.stats().pendingConflicts, base.pendingConflicts + 1)

  const conflictContext = evidenceContext(await ctx.systemPrompt.assemble({}))
  assert.ok(conflictContext, 'dynamic context must exist while a conflict is pending')
  assertBothConflictSides(assert, conflictContext.text, {
    head,
    tail,
    existing: { relation: 'Negative_Correlate', confidence: monotonic, timestamp: ISO_2000 },
    incoming: { relation: 'Associate', confidence: 0.8, timestamp: ISO_2001 },
  }, 'assembled context with a pending conflict')

  const resolved = service.resolveConflict(head, tail, 'Associate')
  assert.equal(resolved.kept.relation, 'Associate', 'the adjudicator must be able to select the incoming relation')
  const replacement = service.memory.get(head, 'Associate', tail)
  assert.ok(replacement, 'selecting the incoming relation must commit it')
  assert.ok(replacement.confidence >= 0.8, 'the committed incoming relation keeps the incoming evidence level')
  assert.equal(replacement.timestamp, ISO_2001)
  assert.equal(service.memory.get(head, 'Negative_Correlate', tail), null, 'selecting the incoming relation must remove the old one')
  assert.equal(service.stats().pendingConflicts, base.pendingConflicts)
  assert.equal(service.memory.size(), base.edges + 3, 'exactly one relation per entity pair remains')

  const resolvedContext = evidenceContext(await ctx.systemPrompt.assemble({}))
  assert.ok(resolvedContext, 'dynamic context must exist after adjudication')
  assertEdgeCount(assert, resolvedContext.text, base.edges + 3, 'assembled context after adjudication')
  assertProvenanceCount(assert, resolvedContext.text, base.edgesWithProvenance + 2, 'assembled context after adjudication')
  assert.ok(!(resolvedContext.text.includes(head) && resolvedContext.text.includes('Negative_Correlate')), 'the losing relation must disappear from the pending-conflict rendering')
  if (base.pendingConflicts === 0) {
    assert.ok(!/pending relation conflicts/i.test(resolvedContext.text), 'a fully resolved store must not report pending conflicts')
  }

  // Negative cases: invalid observations and unknown adjudications are rejected.
  assert.throws(() => service.observe({ head, relation: 'Treat', tail, confidence: 5 }), RangeError)
  assert.throws(() => service.observe({ head, relation: 'Treat', tail, confidence: 0.5, timestamp: 'not-a-date' }), TypeError)
  assert.throws(() => service.resolveConflict('NoHead-' + tag, 'NoTail-' + tag, 'Treat'), /no conflict recorded/)
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory')
  assert.ok(entryId, 'entryId is required')
  assert.equal(typeof runTask, 'function', 'runTask is required for the real Agent turn')

  const rootService = bodyOf(evidenceService(ctx), assert)
  const tag = 'INT-' + Date.now() + '-' + Math.floor(Math.random() * 1e6)
  const head = 'NPPA-' + tag
  const tail = 'Water-' + tag
  const base = rootService.stats()
  const state = {}

  // Turn 1: real service state (reinforcement + pending conflict) must shape the
  // actual model request and be persisted as a real runtime-context message.
  await runTask({
    prompt: 'Summarize the current evidence memory, including any pending relation conflicts.',
    responses: ['The evidence memory holds a reinforced relation and one pending conflict.'],
    before: (agent) => {
      const service = bodyOf(evidenceService(ctx, agent), assert)
      const first = service.observe({ head, relation: 'Negative_Correlate', tail, confidence: 0.7, pmid: '10691132', timestamp: '1999-12-31' })
      assert.equal(first.status, 'inserted')
      const second = service.observe({ head, relation: 'Negative_Correlate', tail, confidence: 0.9, pmid: '10494624', timestamp: '2000-01-01' })
      assert.equal(second.status, 'reinforced')
      const existingConfidence = accumulate(0.7, 0.9)
      assert.equal(existingConfidence, 0.97, 'independent Equation (1) recomputation for this scenario')
      assert.equal(second.confidence, existingConfidence)
      const edge = service.memory.get(head, 'Negative_Correlate', tail)
      assert.deepEqual(edge.pmids, ['10691132', '10494624'])
      assert.equal(edge.timestamp, ISO_2000)
      const conflict = service.observe({ head, relation: 'Associate', tail, confidence: 0.8, timestamp: '2001-01-01' })
      assert.equal(conflict.status, 'conflict')
      assert.equal(conflict.conflict.existing[0].confidence, existingConfidence)
      const stats = service.stats()
      assert.equal(stats.pendingConflicts, base.pendingConflicts + 1)
      assert.equal(stats.edges, base.edges + 1)
      state.edges = stats.edges
      state.provenance = stats.edgesWithProvenance
      state.pending = stats.pendingConflicts
      state.existingConfidence = existingConfidence
    },
    after: (agent, { requests, events }) => {
      assert.ok(requests.length >= 1, 'the real Agent turn must issue a model request')
      const request = requests[requests.length - 1]
      const promptText = requestText(request)
      assertEdgeCount(assert, promptText, state.edges, 'model-visible request')
      assertProvenanceCount(assert, promptText, state.provenance, 'model-visible request')

      const snapshotMessage = latestSnapshotMessage(request)
      assert.ok(snapshotMessage, 'the model request must carry the runtime-context snapshot')
      const snapshotText = textFromContent(snapshotMessage.content)
      assertBothConflictSides(assert, snapshotText, {
        head,
        tail,
        existing: { relation: 'Negative_Correlate', confidence: state.existingConfidence, timestamp: ISO_2000 },
        incoming: { relation: 'Associate', confidence: 0.8, timestamp: ISO_2001 },
      }, 'model-visible runtime-context snapshot')
      assert.ok(snapshotText.includes('pmids=10691132,10494624'), 'the snapshot must carry both PubMed provenance identifiers')
      assert.match(snapshotText, /Pending relation conflicts:\s*1/, 'the snapshot must announce the pending conflict')

      const persisted = latestRuntimeContextEvent(events)
      assertRuntimeSnapshotMaterialized(assert, persisted, state.edges, 'persisted runtime-context snapshot')

      const service = bodyOf(evidenceService(ctx, agent), assert)
      assert.equal(service.stats().pendingConflicts, state.pending, 'host-visible state must match the injected snapshot')
      assert.equal(service.stats().edges, state.edges)
    },
  })

  // Turn 2: adjudication + new evidence must change the next real request,
  // proving the context is dynamic rather than a static injected string.
  await runTask({
    prompt: 'Report the updated evidence memory after adjudication.',
    responses: ['The conflict is resolved and the new evidence is recorded.'],
    before: (agent) => {
      const service = bodyOf(evidenceService(ctx, agent), assert)
      const resolved = service.resolveConflict(head, tail, 'Associate')
      assert.equal(resolved.kept.relation, 'Associate', 'the adjudicator selects the incoming relation')
      const committed = service.memory.get(head, 'Associate', tail)
      assert.ok(committed, 'the selected incoming relation must be committed')
      assert.equal(committed.confidence, 0.8, 'the selected incoming relation keeps its evidence level')
      assert.deepEqual(committed.pmids, ['10691132', '10494624'], 'provenance of the replaced relation is preserved')
      assert.equal(service.memory.get(head, 'Negative_Correlate', tail), null)
      const added = service.observe({ head, relation: 'Treat', tail: 'Edema-' + tag, confidence: 0.65, pmid: '20000001', timestamp: '2024-01-01' })
      assert.equal(added.status, 'inserted')
      const stats = service.stats()
      state.afterEdges = stats.edges
      state.afterProvenance = stats.edgesWithProvenance
      assert.equal(stats.pendingConflicts, base.pendingConflicts)
      assert.equal(stats.edges, state.edges + 1)
      assert.equal(stats.edgesWithProvenance, state.provenance + 1)
    },
    after: (agent, { requests, events }) => {
      assert.ok(requests.length >= 1, 'the second real Agent turn must issue a model request')
      const request = requests[requests.length - 1]
      const snapshotMessage = latestSnapshotMessage(request)
      assert.ok(snapshotMessage, 'the second model request must carry a runtime-context snapshot')
      const snapshotText = textFromContent(snapshotMessage.content)
      assertEdgeCount(assert, snapshotText, state.afterEdges, 'second model-visible runtime-context snapshot')
      assertProvenanceCount(assert, snapshotText, state.afterProvenance, 'second model-visible runtime-context snapshot')

      const resolvedLine = snapshotText
        .split(/\r?\n/)
        .find((line) => line.startsWith('- ' + head + ' |') && line.includes(tail))
      assert.ok(resolvedLine, 'the adjudicated relation must be rendered in the refreshed snapshot')
      assert.ok(resolvedLine.includes('Associate'), 'the adjudicated relation must be the incoming relation')
      assert.ok(!resolvedLine.includes('Negative_Correlate'), 'the resolved losing relation must no longer be injected')
      assert.ok(resolvedLine.includes('pmids=10691132,10494624'), 'the refreshed snapshot must keep the pair provenance')
      assert.ok(!/pending relation conflicts/i.test(snapshotText), 'no pending conflict may remain in the refreshed snapshot')

      const persisted = latestRuntimeContextEvent(events)
      assertRuntimeSnapshotMaterialized(assert, persisted, state.afterEdges, 'refreshed runtime-context snapshot')
      assert.ok(!/pending relation conflicts/i.test(persisted.text), 'the persisted refreshed snapshot must not report pending conflicts')
      assert.ok(!(persisted.text.includes(head) && persisted.text.includes('Negative_Correlate')), 'the persisted refreshed snapshot must drop the losing relation')

      const service = bodyOf(evidenceService(ctx, agent), assert)
      assert.equal(service.stats().edges, state.afterEdges)
      assert.equal(service.stats().pendingConflicts, base.pendingConflicts)
    },
  })
}