// Independent, real-host acceptance for the evaluationFeedback plugin.
// This file is frozen for the repairer. It deliberately does not read the old
// entry hash, scan the inventory, or import the plugin's pure functions.
//
// Contract corrections relative to the earlier checker:
//   * runTask text responses are plain strings. `{text: ...}` is not a valid
//     assistant chunk and makes the host reject the turn with
//     "Assistant stream chunk must be losslessly JSON-serializable".
//   * Native bash reports a non-zero exit inside the result body as
//     "[exit code: N]" with message.isError === false. Only an infrastructure
//     failure is a tool error. The checker asserts the real reported form and
//     does not ask the host/plugin to manufacture isError === true.
//   * At the first family-selection point there are two eligible families
//     (gnn and krr), not one. The assertion is the numeric UCB basis, not an
//     "only family" claim.

const SERVICE_NAME = 'drugsageEvalFeedback'

const OBSERVED_EVENTS = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'tool/call',
  'tool/result',
])

function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(
    service && typeof service === 'object',
    `plugin must expose its evaluation service as "${SERVICE_NAME}" through ctx.provide/ctx.reflect.get`,
  )
  for (const method of [
    'recordCandidate',
    'scoreCandidates',
    'selectParent',
    'selectFamily',
    'registerSignature',
    'suggestFix',
    'snapshot',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a callable host service method`)
  }
  return service
}

function indexById(rows) {
  return new Map(rows.map((row) => [row.id, row]))
}

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x))
}

function probabilityMap(selection) {
  const map = new Map()
  selection.ids.forEach((id, index) => map.set(id, selection.weights[index]))
  return map
}

function textOf(message) {
  if (!message || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function messagesText(messages) {
  return (Array.isArray(messages) ? messages : []).map(textOf).filter(Boolean).join('\n')
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'check runner must supply the loaded entry id')

  const service = requireService(ctx, assert)

  // ---------------------------------------------------------------------
  // 1. Direction-aware robust standardization.
  //    Three completed candidates with 0.4 / 0.65 / 0.9, where 0.65 is the
  //    median. The middle candidate must map to 0 and the order must reverse
  //    when the metric direction is lower-is-better.
  // ---------------------------------------------------------------------
  service.recordCandidate({ id: 'rt-high', family: 'gnn', score: 0.9, status: 'completed' })
  service.recordCandidate({ id: 'rt-mid', family: 'gnn', score: 0.65, status: 'completed' })
  service.recordCandidate({ id: 'rt-low', family: 'krr', score: 0.4, status: 'completed' })

  const higher = indexById(service.scoreCandidates({ direction: 'higher' }))
  assert.equal(higher.size, 3, 'all three completed candidates must be scored')
  for (const row of higher.values()) {
    assert.ok(Number.isFinite(row.robustZ), `robustZ for ${row.id} must be finite`)
    assert.ok(row.robustZ >= -1 && row.robustZ <= 1, `robustZ for ${row.id} must stay in [-1, 1], got ${row.robustZ}`)
  }
  assert.ok(Math.abs(higher.get('rt-mid').robustZ) < 1e-12, 'the median score must map to robustZ 0')
  assert.ok(higher.get('rt-high').robustZ > higher.get('rt-mid').robustZ + 0.2, 'higher-is-better: 0.9 must be clearly above the median')
  assert.ok(higher.get('rt-low').robustZ < higher.get('rt-mid').robustZ - 0.2, 'higher-is-better: 0.4 must be clearly below the median')

  // With values 0.4 / 0.65 / 0.9, MAD = 0.25 and the z-scores are exactly
  // +/-1. The bounded transform 2*sigmoid(z)-1 therefore has a known value.
  const unit = 2 * sigmoid(1) - 1
  assert.ok(Math.abs(higher.get('rt-high').robustZ - unit) < 1e-12, `0.9 must standardize to +${unit}, got ${higher.get('rt-high').robustZ}`)
  assert.ok(Math.abs(higher.get('rt-low').robustZ + unit) < 1e-12, `0.4 must standardize to -${unit}, got ${higher.get('rt-low').robustZ}`)

  const lower = indexById(service.scoreCandidates({ direction: 'lower' }))
  assert.equal(lower.size, 3, 'direction must not change which completed candidates are scored')
  assert.ok(lower.get('rt-low').robustZ > lower.get('rt-mid').robustZ + 0.2, 'lower-is-better: 0.4 must be above the median after alignment')
  assert.ok(lower.get('rt-high').robustZ < lower.get('rt-mid').robustZ - 0.2, 'lower-is-better: 0.9 must be below the median after alignment')
  assert.ok(higher.get('rt-high').robustZ > 0 && lower.get('rt-high').robustZ < 0, 'the same raw score must change sign with the metric direction')

  assert.throws(() => service.scoreCandidates({ direction: 'maximize' }), /direction/i, 'an unknown metric direction must be rejected, not silently treated as higher')

  // ---------------------------------------------------------------------
  // 2. Parent sampling: performance, breadth and transfer.
  //    The weight is sigmoid(beta * robustZ) / (1 + children) * (1 + lambda
  //    * transfer). Recompute the expected probabilities from the robustZ
  //    values the service itself reported; this checks the whole weighting
  //    path rather than only monotonicity.
  // ---------------------------------------------------------------------
  const parentHigh = service.selectParent({ direction: 'higher' })
  assert.ok(parentHigh && parentHigh.id === 'rt-high', 'higher-is-better parent selection must pick the best completed candidate')
  assert.equal(parentHigh.weights.length, 3)
  const weightSum = parentHigh.weights.reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(weightSum - 1) < 1e-12, `parent weights must be normalized, sum=${weightSum}`)
  assert.ok(parentHigh.weights.every((w) => w >= 0 && w <= 1), 'normalized parent weights must all be in [0, 1]')

  const expectedWeights = new Map()
  for (const id of ['rt-high', 'rt-mid', 'rt-low']) {
    expectedWeights.set(id, sigmoid(higher.get(id).robustZ))
  }
  const expectedTotal = [...expectedWeights.values()].reduce((a, b) => a + b, 0)
  const highProbs = probabilityMap(parentHigh)
  for (const id of ['rt-high', 'rt-mid', 'rt-low']) {
    assert.ok(
      Math.abs(highProbs.get(id) - expectedWeights.get(id) / expectedTotal) < 1e-12,
      `parent probability for ${id} must equal sigmoid(robustZ) normalized over eligible candidates`,
    )
  }
  assert.ok(parentHigh.probability > 1 / 3, `best candidate probability must exceed uniform 1/3, got ${parentHigh.probability}`)

  const parentLow = service.selectParent({ direction: 'lower' })
  assert.ok(parentLow && parentLow.id === 'rt-low', 'lower-is-better parent selection must pick the smallest raw score')
  const lowProbs = probabilityMap(parentLow)
  const lowTotal = ['rt-high', 'rt-mid', 'rt-low'].reduce((sum, id) => sum + sigmoid(lower.get(id).robustZ), 0)
  for (const id of ['rt-high', 'rt-mid', 'rt-low']) {
    assert.ok(
      Math.abs(lowProbs.get(id) - sigmoid(lower.get(id).robustZ) / lowTotal) < 1e-12,
      `lower-is-better parent probability for ${id} must use the aligned robustZ`,
    )
  }

  const withTransfer = service.selectParent({
    direction: 'higher',
    transferOf: (id) => (id === 'rt-high' ? 1 : 0),
  })
  assert.ok(withTransfer && withTransfer.id === 'rt-high', 'a positive historical-transfer term must reinforce the strong candidate')
  assert.ok(withTransfer.probability > parentHigh.probability, 'positive transfer must increase the selected parent probability')
  const transferTotal = expectedWeights.get('rt-high') * 2 + expectedWeights.get('rt-mid') + expectedWeights.get('rt-low')
  assert.ok(
    Math.abs(withTransfer.probability - (expectedWeights.get('rt-high') * 2) / transferTotal) < 1e-12,
    'transfer must multiply the selected candidate weight by 1 + lambda*transfer',
  )

  // Expansion breadth must punish the already-expanded parent. The middle
  // candidate is marked failed so only 0.9 and 0.4 remain eligible; after six
  // children, the unexpanded 0.4 candidate must outrank 0.9.
  service.recordCandidate({ id: 'rt-high', family: 'gnn', score: 0.9, status: 'completed', children: 6 })
  service.recordCandidate({ id: 'rt-mid', family: 'gnn', score: 0.65, status: 'failed' })
  const breadthSnapshot = indexById(service.snapshot().candidates)
  assert.equal(breadthSnapshot.get('rt-high').children, 6, 'recordCandidate must retain the child count used by the breadth penalty')
  const parentBreadth = service.selectParent({ direction: 'higher' })
  assert.ok(parentBreadth && parentBreadth.id === 'rt-low', 'the breadth penalty 1/(1+children) must make the unexpanded 0.4 candidate win over the expanded 0.9 candidate')
  assert.deepEqual([...parentBreadth.ids].sort(), ['rt-high', 'rt-low'], 'a failed candidate must leave the eligible parent set')
  const breadthScores = indexById(service.scoreCandidates({ direction: 'higher' }))
  const breadthHigh = sigmoid(breadthScores.get('rt-high').robustZ) / 7
  const breadthLow = sigmoid(breadthScores.get('rt-low').robustZ)
  const breadthProbs = probabilityMap(parentBreadth)
  assert.ok(
    Math.abs(breadthProbs.get('rt-low') - breadthLow / (breadthHigh + breadthLow)) < 1e-12,
    'the breadth-penalized probability must equal the normalized 1/(1+children) weight',
  )
  assert.ok(parentBreadth.probability > 0.7, `breadth-penalized parent must have a clear majority, got ${parentBreadth.probability}`)

  // ---------------------------------------------------------------------
  // 3. Verified failure-signature -> immediate fix mapping.
  // ---------------------------------------------------------------------
  const fix = 'refresh the verified access token'
  service.registerSignature({ pattern: 'E_ACCEPT_401', fix, verified: false })
  const unverified = service.suggestFix('request failed: e_accept_401 with status 401')
  assert.equal(unverified.matched, false, 'an unverified signature must never yield a fix')
  assert.equal(unverified.fix, null, 'an unverified match must not leak a fix payload')

  service.registerSignature({ pattern: 'E_ACCEPT_401', fix, verified: true })
  const verified = service.suggestFix('request failed: e_accept_401 with status 401')
  assert.equal(verified.matched, true, 'a verified signature must match case-insensitively')
  assert.equal(verified.pattern, 'E_ACCEPT_401', 'the matched signature must identify its pattern')
  assert.equal(verified.fix, fix, 'the matched fix payload must be returned')
  assert.equal(verified.verified, true, 'a matched fix must be marked verified')

  assert.equal(service.suggestFix('no known failure here').matched, false, 'non-matching failure text must return no fix')
  assert.equal(service.suggestFix('').matched, false, 'empty failure text must return no fix')

  // ---------------------------------------------------------------------
  // 4. Family-level UCB: exploit + exploration + transfer.
  //    There are two eligible families here (gnn from rt-high/fam-gnn-0 and krr
  //    from rt-low). The assertion is that the numeric index picks gnn, not a
  //    claim that only one family exists.
  // ---------------------------------------------------------------------
  service.recordCandidate({ id: 'fam-gnn-0', family: 'gnn', score: 0.9, status: 'completed' })

  const ucbIndex = (snapshot, name, transfer = 0) => {
    const family = snapshot.families.find((entry) => entry.name === name)
    assert.ok(family, `expected the recorded family "${name}" in the real service snapshot`)
    const t = snapshot.families.reduce((sum, entry) => sum + entry.visits, 0)
    return family.best + Math.sqrt(Math.log(t + 1) / (family.visits + snapshot.families.length)) + transfer
  }

  const earlyFamily = service.selectFamily()
  const earlySnapshot = service.snapshot()
  assert.ok(earlyFamily && earlyFamily.name === 'gnn', 'with the current visited families, the numeric UCB index must select gnn')
  assert.equal(earlyFamily.eligibleCount, 2, 'both completed families must be eligible for family selection')
  assert.equal(earlyFamily.visits, 2, 'gnn must be represented by both completed outcomes (rt-high and fam-gnn-0)')
  assert.equal(earlyFamily.exploit, 0.9, 'the UCB exploit term must be the family best aligned score')
  assert.ok(
    Math.abs(earlyFamily.index - ucbIndex(earlySnapshot, 'gnn')) < 1e-12,
    `early family index must be the UCB formula, got ${earlyFamily.index}`,
  )
  assert.ok(
    ucbIndex(earlySnapshot, 'gnn') > ucbIndex(earlySnapshot, 'krr'),
    'the early gnn index must exceed the less-visited krr index (this is the numeric selection basis, not family count)',
  )

  for (let i = 1; i < 20; i += 1) {
    service.recordCandidate({ id: `fam-gnn-${i}`, family: 'gnn', score: i % 2 === 0 ? 0.9 : 0.88, status: 'completed' })
  }
  service.recordCandidate({ id: 'fam-krr-0', family: 'krr', score: 0.85, status: 'completed' })

  const exploration = service.selectFamily()
  const explorationSnapshot = service.snapshot()
  assert.ok(exploration && exploration.name === 'krr', 'UCB exploration term must select the barely-visited 0.85 family over a 20-visit 0.9 family')
  assert.equal(exploration.visits, 2, 'krr must have exactly the two completed outcomes recorded so far')
  assert.equal(exploration.exploit, 0.85, 'the barely-visited krr family must expose its aligned best score')
  assert.ok(
    Math.abs(exploration.index - ucbIndex(explorationSnapshot, 'krr')) < 1e-12,
    `exploration index must be the UCB formula, got ${exploration.index}`,
  )
  assert.ok(
    ucbIndex(explorationSnapshot, 'krr') > ucbIndex(explorationSnapshot, 'gnn'),
    'the exploration bonus must overcome the 0.05 exploit gap at this visit ratio',
  )

  // Now give krr many low-value visits. Its exploit stays at 0.85 while gnn
  // stays at 0.9, so UCB must exploit the better family again once both are
  // well explored.
  for (let i = 1; i <= 30; i += 1) {
    service.recordCandidate({ id: `fam-krr-${i}`, family: 'krr', score: 0.1, status: 'completed' })
  }

  const exploitation = service.selectFamily()
  const exploitationSnapshot = service.snapshot()
  assert.ok(exploitation && exploitation.name === 'gnn', 'UCB must exploit the higher-best family once the weaker family is no longer under-visited')
  assert.equal(exploitation.visits, 21, 'gnn must retain its 21 completed outcomes after the krr exploration batch')
  assert.equal(exploitation.exploit, 0.9, 'the gnn exploit term must stay at its best aligned score')
  assert.ok(
    Math.abs(exploitation.index - ucbIndex(exploitationSnapshot, 'gnn')) < 1e-12,
    `exploitation index must be the UCB formula, got ${exploitation.index}`,
  )
  assert.ok(
    ucbIndex(exploitationSnapshot, 'gnn') > ucbIndex(exploitationSnapshot, 'krr'),
    'the higher exploit term must win after both families are well visited',
  )

  const familyTransfer = service.selectFamily({ transferOf: (name) => (name === 'krr' ? 5 : 0) })
  assert.ok(familyTransfer && familyTransfer.name === 'krr', 'a positive family transfer term must be added to the UCB decision')
  assert.ok(
    Math.abs(familyTransfer.index - ucbIndex(exploitationSnapshot, 'krr', 5)) < 1e-12,
    'family transfer must add lambda*transfer to the selected family index',
  )
  assert.ok(familyTransfer.index > exploitation.index + 4, 'the transferred krr index must clearly overtake the gnn exploitation index')

  // ---------------------------------------------------------------------
  // 5. Real session events -> merged candidate record. Only valid native
  //    events are appended; no session.emit or synthetic payloads.
  // ---------------------------------------------------------------------
  const beforeEvents = service.snapshot()
  const beforeIds = new Set(beforeEvents.candidates.map((candidate) => candidate.id))
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  session.append('step/start', { turn: 0, step: 0 })
  session.append('step/end', { turn: 0, step: 0 })
  await new Promise((resolve) => setTimeout(resolve, 20))

  const afterEvents = service.snapshot()
  assert.equal(afterEvents.eventCount, beforeEvents.eventCount + 2, 'the plugin listener must observe both native step events exactly once')
  const added = afterEvents.candidates.filter((candidate) => !beforeIds.has(candidate.id))
  assert.equal(added.length, 1, 'a completed native step must merge into exactly one new candidate record')
  const stepCandidate = added[0]
  assert.ok(typeof stepCandidate.id === 'string' && stepCandidate.id.length > 0, 'the merged candidate must have a non-empty id')
  assert.equal(stepCandidate.source, 'step', 'a native step candidate must be attributed to the step event, not a recorded score')
  assert.equal(stepCandidate.status, 'completed', 'step/end must complete the step candidate')
  assert.equal(stepCandidate.turn, 0, 'the step candidate must retain its real turn coordinate')
  assert.equal(stepCandidate.step, 0, 'the step candidate must retain its real step coordinate')
  assert.ok(stepCandidate.score === null || stepCandidate.score === undefined, 'a step without a validation metric must not invent a score')

  service.recordCandidate({
    id: stepCandidate.id,
    family: 'gnn',
    score: 0.5,
    status: 'completed',
    children: 1,
  })
  const mergedSnapshot = service.snapshot()
  const merged = mergedSnapshot.candidates.find((candidate) => candidate.id === stepCandidate.id)
  assert.ok(merged, 'recordCandidate must merge into the event-derived candidate by id')
  assert.equal(mergedSnapshot.candidates.length, afterEvents.candidates.length, 'merging must not duplicate the event-derived candidate')
  assert.equal(merged.family, 'gnn')
  assert.equal(merged.score, 0.5)
  assert.equal(merged.status, 'completed')
  assert.equal(merged.children, 1)
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'check runner must supply the loaded entry id')

  const service = requireService(ctx, assert)
  const marker = `DSH_EVAL_ACCEPT_${globalThis.crypto.randomUUID().replace(/-/g, '')}`
  const fix = 'apply the verified repair for the observed failure'
  const prompt = 'Run one bash command to probe the environment, then report whether it failed.'
  const command = `printf '%s\\n' '${marker}'; printf '%s\\n' '${marker}' >&2; exit 7`
  const exitPattern = /\[exit code:\s*7\]/i

  let baseline = null

  await runTask({
    prompt,
    // A text response must be a plain string. A `{text: ...}` object is not a
    // valid assistant stream chunk and fails before the tool cycle completes.
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'emit a deterministic acceptance failure',
          command,
        },
      },
      'The probe command failed with exit code 7; no retry is needed for this acceptance run.',
    ],
    before(agent) {
      // Real host service call: seed the verified execution-memory entry.
      const registered = service.registerSignature({ pattern: marker, fix, verified: true })
      assert.ok(registered >= 1, 'the real evaluation service must register the verified signature')

      // Real host tool-contract call: bash must exist in this agent scope and
      // both description and command must be required arguments.
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real host tool registry must expose definitions to the task scope')
      const bashDefinition = definitions.find((definition) => definition.name === 'bash')
      assert.ok(bashDefinition, 'the deterministic task requires the native bash tool')
      const required = bashDefinition.parameters && bashDefinition.parameters.required
      assert.ok(
        Array.isArray(required) && required.includes('description') && required.includes('command'),
        'native bash must require both description and command',
      )

      baseline = service.snapshot().eventCount
      assert.ok(Number.isInteger(baseline) && baseline >= 0, 'the real service must expose a numeric observed-event baseline')
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length === 2, 'one real tool-using turn must make exactly two model requests (tool call + final answer)')
      assert.ok(Array.isArray(events) && events.length > 0, 'the real turn must append session events')

      const firstRequestText = messagesText(requests[0].messages)
      assert.ok(firstRequestText.includes(prompt), 'the model-visible user prompt must actually enter the first request')

      const bashCalls = events.filter((event) => event.type === 'tool/call' && event.data && event.data.name === 'bash')
      assert.equal(bashCalls.length, 1, 'the real Agent turn must append exactly one bash tool/call event')
      const toolCall = bashCalls[0]
      const callId = toolCall.data.callId
      assert.ok(typeof callId === 'string' && callId.length > 0, 'the bash tool/call event must carry a real non-empty callId')
      assert.ok(typeof toolCall.data.arguments === 'string', 'the tool/call arguments must be the host-recorded JSON string')
      let callArguments = null
      try {
        callArguments = JSON.parse(toolCall.data.arguments)
      } catch {
        callArguments = null
      }
      assert.ok(callArguments && typeof callArguments === 'object', 'the recorded bash arguments must parse as a JSON object')
      assert.equal(callArguments.description, 'emit a deterministic acceptance failure', 'the description argument must reach the real bash tool intact')
      assert.equal(callArguments.command, command, 'the command argument must reach the real bash tool intact')

      const toolResults = events.filter(
        (event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === callId,
      )
      assert.equal(toolResults.length, 1, 'the bash call must produce exactly one matching tool/result event')
      const toolResult = toolResults[0]
      assert.equal(
        toolResult.data.message.isError,
        false,
        'native bash reports a non-zero exit in the result body, not as an infrastructure tool error',
      )
      assert.ok(
        toolResult.data.error === undefined || toolResult.data.error === null,
        'the acceptance failure must not be reported as a host/tool infrastructure error',
      )
      const resultText = textOf(toolResult.data.message)
      assert.ok(resultText.includes(marker), 'the real tool result text must contain the failure signature; an argument or environment error is not an acceptable substitute')
      assert.ok(exitPattern.test(resultText), 'the real tool result body must report the native non-zero exit as "[exit code: 7]"')

      // Independently count the observed session events and compare with the
      // service's own event ledger and per-type statistics.
      const observed = events.filter((event) => OBSERVED_EVENTS.has(event.type))
      const observedCount = observed.length
      const countType = (type) => observed.filter((event) => event.type === type).length
      for (const type of ['turn/start', 'step/start', 'tool/call', 'tool/result', 'step/end', 'turn/end']) {
        assert.ok(countType(type) >= 1, `the real turn must contain at least one ${type} event`)
      }

      const snapshot = service.snapshot()
      assert.ok(Number.isInteger(snapshot.eventCount) && snapshot.eventCount > baseline, 'the service must observe the real turn events')
      assert.equal(snapshot.eventCount - baseline, observedCount, 'the service event ledger must advance by exactly the observed session events')
      assert.equal(snapshot.stats.toolCalls, countType('tool/call'), 'the service tool-call counter must match the real event stream')
      assert.equal(snapshot.stats.steps, countType('step/start'), 'the service step counter must match the real event stream')
      assert.equal(snapshot.stats.toolFailures, 1, 'the service must classify the native exit-code failure exactly once')
      for (const type of ['turn/start', 'step/start', 'tool/call', 'tool/result', 'step/end', 'turn/end']) {
        assert.ok(snapshot.stats.observedTypes.includes(type), `the service must expose ${type} in its observed event types`)
      }

      // The real failure must be turned into a failed candidate keyed by the
      // real callId, and the verified signature must supply the fix.
      const failedCandidates = snapshot.candidates.filter((candidate) => candidate && candidate.callId === callId)
      assert.equal(failedCandidates.length, 1, 'the real failed tool call must merge into exactly one candidate record')
      const failedCandidate = failedCandidates[0]
      assert.ok(failedCandidate.id.includes(callId), 'the failed candidate id must retain the real callId')
      assert.equal(failedCandidate.status, 'failed', 'a failed tool result must produce a failed candidate, not a pending/completed one')
      assert.equal(failedCandidate.source, 'tool', 'the failed candidate must be attributed to the tool event stream')
      assert.equal(failedCandidate.tool, 'bash', 'the failed candidate must retain the real tool name')
      assert.equal(failedCandidate.score, null, 'a native failure must not invent a validation score')
      assert.ok(typeof failedCandidate.error === 'string' && failedCandidate.error.includes(marker), 'the candidate error must retain the real failure text')
      assert.ok(exitPattern.test(failedCandidate.error), 'the candidate error must retain the reported native exit code')
      assert.equal(failedCandidate.fix, fix, 'the verified signature must write its fix onto the failed candidate')
      assert.equal(failedCandidate.repairVerified, true, 'the applied fix must be marked verified on the failed candidate')

      // Real host service read: the failure text observed in the real turn
      // must retrieve the verified fix seeded by the real service.
      const suggestion = service.suggestFix(resultText)
      assert.equal(suggestion.matched, true, 'the observed real failure must match the verified signature seeded in before()')
      assert.equal(suggestion.fix, fix)
      assert.equal(suggestion.verified, true, 'a live repair suggestion must be marked verified')

      assert.ok(
        snapshot.signatures.some((signature) => signature.pattern === marker && signature.verified === true && signature.fix === fix),
        'the verified signature must remain in the service state across the real turn',
      )

      // The native failure body must also be visible to the model in the next
      // round, independently of the service's in-memory fix suggestion.
      const secondText = messagesText(requests[1].messages)
      assert.ok(secondText.includes(marker), 'the next model request must contain the real failure signature')
      assert.ok(exitPattern.test(secondText), 'the next model request must contain the real native exit code')
      const feedbackMessage = requests[1].messages.find(
        (message) => message && message.role === 'tool' && message.toolCallId === callId,
      )
      assert.ok(feedbackMessage, 'the next request must include the tool message carrying the real callId')
      const feedbackText = textOf(feedbackMessage)
      assert.ok(feedbackText.includes(marker), 'the tool message must carry the real failure output to the model')
      assert.ok(exitPattern.test(feedbackText), 'the tool message must carry the native exit code to the model')
    },
  })
}