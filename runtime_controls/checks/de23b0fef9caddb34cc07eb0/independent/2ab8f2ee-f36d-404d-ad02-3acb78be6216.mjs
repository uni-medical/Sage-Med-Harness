// LOCKED: false
/**
 * Independent host-behavior acceptance for the `evaluationFeedback` entry.
 *
 * Paper basis (Biomni, Methods "Implementing the Biomni Environment",
 * "Wetlab Benchmark Development and Evaluation"; benchmark section
 * "scRNA-seq annotation benchmark"):
 *   - every admitted tool carries a named test case that passes and a
 *     research-log output contract (an admission checklist);
 *   - findings are tied to the trajectory evidence that supports them, and
 *     unsupported claims are flagged for human verification;
 *   - open-ended annotation output is scored by semantic matching that
 *     tolerates naming variants and hierarchy relations, with a human
 *     spot-check queue;
 *   - protocols are scored on two blinded criteria (accuracy, completeness)
 *     on a 1-5 scale.
 *
 * Control flow is an *extension*: the plugin never selects the next model or
 * tool call. Its only real driving entries are the live `session/event`
 * observation (tool results become citable evidence) and the assembled prompt
 * section/context that carries pending obligations into the next request.
 * These checks therefore target those two entries plus the four scoring
 * mechanisms, using only the installed service and real DSH sessions.
 */

function getService(ctx) {
  try {
    const service = ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get('biomniEvalService')
      : undefined
    if (service) return service
  } catch {}
  return undefined
}

/** Read only block text of the selected request, never the whole request object. */
function messageText(messages) {
  const parts = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = message && message.content
    if (typeof content === 'string') {
      parts.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (typeof block === 'string') parts.push(block)
      else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function sectionText(assembled) {
  const section = ((assembled && assembled.sections) || []).find((s) => s.name === 'biomniEval.obligations')
  return section && typeof section.text === 'string' ? section.text : ''
}

function observedEventCount(assembled) {
  const context = ((assembled && assembled.contexts) || []).find((c) => c.name === 'biomniEval.status')
  const match = context && /observed session events:\s*(\d+)/.exec(context.text || '')
  return match ? Number(match[1]) : NaN
}

function recorder(assert) {
  const failures = []
  return {
    failures,
    check(label, fn) {
      try {
        fn()
      } catch (error) {
        failures.push(label + ': ' + (error && error.message ? error.message : String(error)))
      }
    },
    async checkAsync(label, fn) {
      try {
        await fn()
      } catch (error) {
        failures.push(label + ': ' + (error && error.message ? error.message : String(error)))
      }
    },
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Phase 1: the four scoring mechanisms plus live prompt/observation wiring,
 * exercised against the installed service in a real profile.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  const rec = recorder(assert)
  assert.equal(role, 'evaluationFeedback')
  const svc = getService(ctx)
  assert.ok(svc, 'the installed entry must provide the biomniEvalService service (ctx.reflect.get)')
  const base = 'independent_' + Math.random().toString(36).slice(2, 8)

  /* ---- (1) tool-admission checklist -------------------------------- */
  const admissionBefore = svc.summary().admittedTools

  rec.check('admission rejects a record without a named test case and research-log output', () => {
    const verdict = svc.registerTool({ toolName: base + '_no_case', description: 'probe', outputIsResearchLog: false })
    assert.equal(verdict.admitted, false)
    assert.equal(verdict.problems.length, 2)
    assert.ok(verdict.problems.some((p) => /testCase/.test(p)), 'missing test case must be reported: ' + verdict.problems.join('; '))
    assert.ok(verdict.problems.some((p) => /research log/.test(p)), 'research-log contract must be reported: ' + verdict.problems.join('; '))
  })

  rec.check('admission rejects a named test case that did not pass', () => {
    const verdict = svc.registerTool({
      toolName: base + '_failing',
      description: 'probe',
      testCase: { name: 'toy-analysis', input: { n: 1 }, expected: { n: 2 }, passed: false },
      outputIsResearchLog: true,
    })
    assert.equal(verdict.admitted, false)
    assert.equal(verdict.problems.length, 1)
    assert.match(verdict.problems[0], /passed/)
  })

  rec.check('admission rejects a non-boolean test-case verdict', () => {
    const verdict = svc.registerTool({
      toolName: base + '_string_verdict',
      description: 'probe',
      testCase: { name: 'toy-analysis', input: 1, expected: 1, passed: 'true' },
      outputIsResearchLog: true,
    })
    assert.equal(verdict.admitted, false)
    assert.equal(verdict.problems.length, 1)
  })

  rec.check('a complete record is admitted and exactly one tool joins the admitted set', () => {
    const verdict = svc.registerTool({
      toolName: base + '_admitted',
      description: 'probe',
      testCase: { name: 'toy-analysis', input: { n: 1 }, expected: { n: 1 }, passed: true },
      outputIsResearchLog: true,
    })
    assert.equal(verdict.admitted, true)
    assert.equal(verdict.problems.length, 0)
    assert.equal(svc.summary().admittedTools, admissionBefore + 1)
    assert.ok(svc.listTools().some((tool) => tool.toolName === base + '_admitted'))
    assert.equal(svc.listTools().some((tool) => tool.toolName === base + '_no_case'), false)
  })

  /* ---- (2) evidence audit and human-verification queue ------------- */
  const evidenceId = base + '_evidence'
  svc.recordEvidence(evidenceId, 'code')
  const claimsBefore = svc.summary().claims

  rec.check('a finding citing recorded trajectory evidence is supported while the others are queued for human verification', () => {
    svc.addClaim({ text: 'postprandial temperature rose 2.19 C on average', evidenceIds: [evidenceId] })
    svc.addClaim({ text: 'AUTS2 is a novel skeletal regulator', evidenceIds: [base + '_missing'] })
    svc.addClaim({ text: 'sleep efficiency peaks mid-week' })
    const queueBefore = svc.pendingHumanVerification().length
    assert.equal(svc.summary().claims, claimsBefore + 3)
    const audit = svc.audit()
    assert.equal(audit.requiresHumanVerification, true)

    const supported = audit.supported.find((entry) => entry.claim === 'postprandial temperature rose 2.19 C on average')
    assert.ok(supported, 'claim citing recorded evidence must be supported: ' + JSON.stringify(audit.supported))
    assert.deepEqual(supported.evidenceIds, [evidenceId])

    const missing = audit.unsupported.find((entry) => entry.claim === 'AUTS2 is a novel skeletal regulator')
    assert.ok(missing, 'claim citing an unknown evidence id must be unsupported')
    assert.equal(missing.reason, 'cited evidence not found in trajectory')
    const noEvidence = audit.unsupported.find((entry) => entry.claim === 'sleep efficiency peaks mid-week')
    assert.ok(noEvidence, 'claim citing no evidence must be unsupported')
    assert.equal(noEvidence.reason, 'no evidence cited')

    const added = svc.pendingHumanVerification().slice(queueBefore)
    assert.equal(added.length, 2)
    assert.ok(added.every((item) => item.kind === 'claim'))
    assert.ok(Math.abs(audit.supportRate - 1 / (claimsBefore + 3)) < 1e-9)
  })

  /* ---- live prompt section + dynamic context ----------------------- */
  await rec.checkAsync('the prompt section and status context reflect the live evaluation state', async () => {
    const state = svc.summary()
    const assembled = await ctx.systemPrompt.assemble({})
    const text = sectionText(assembled)
    assert.ok(text, 'biomniEval.obligations section must be registered in the real prompt assembly')
    assert.ok(text.includes('admitted tools: ' + state.admittedTools), 'admitted-tool count must be live: ' + text)
    assert.ok(text.includes('claims awaiting evidence audit: ' + state.claims), 'claim count must be live: ' + text)
    assert.ok(text.includes('pending human verification items: ' + state.pendingHumanVerification), 'pending count must be live: ' + text)
    assert.match(text, /cite the trajectory\/tool-result evidence id/)

    const status = (assembled.contexts || []).find((c) => c.name === 'biomniEval.status')
    assert.ok(status, 'biomniEval.status context must be registered')
    assert.ok(status.text.includes('"admittedTools":' + state.admittedTools), 'status context must carry the live service state: ' + status.text)
  })

  /* ---- (3) semantic matching with naming variants and hierarchy ---- */
  const runsBefore = svc.summary().annotationRuns
  const spotCheckBefore = svc.pendingHumanVerification().length

  rec.check('semantic matching tolerates case/name variants and hierarchy but not unrelated labels', () => {
    const result = svc.scoreAnnotations(['Fibroblast', 'CD8+ T cells', 'neuron'], ['fibroblast', 'T cells', 'hepatocyte'])
    assert.equal(result.matched, 2)
    assert.equal(result.total, 3)
    assert.ok(Math.abs(result.accuracy - 2 / 3) < 1e-9, 'accuracy must be 2/3, got ' + result.accuracy)
    const byPrediction = {}
    for (const detail of result.details) byPrediction[detail.predicted] = detail
    assert.equal(byPrediction['Fibroblast'].score, 1)
    assert.equal(byPrediction['CD8+ T cells'].score, 0.9)
    assert.equal(byPrediction['CD8+ T cells'].reference, 'T cells')
    assert.equal(byPrediction['neuron'].matched, false)
    assert.equal(byPrediction['neuron'].score, 0)
  })

  rec.check('hierarchy credit is exactly 0.9 and respects the configured threshold', () => {
    const atBoundary = svc.scoreAnnotations(['CD8+ T cells'], ['T cells'], 0.9)
    assert.equal(atBoundary.matched, 1)
    const above = svc.scoreAnnotations(['CD8+ T cells'], ['T cells'], 0.91)
    assert.equal(above.matched, 0)
    assert.equal(above.accuracy, 0)
  })

  rec.check('matching is one-to-one: two predictions cannot consume one reference label', () => {
    const result = svc.scoreAnnotations(['Fibroblast', 'fibroblast'], ['fibroblast'], 0.8)
    assert.equal(result.matched, 1)
    assert.equal(result.total, 2)
    assert.equal(result.accuracy, 0.5)
  })

  rec.check('annotation scoring rejects out-of-range thresholds and non-array input', () => {
    assert.throws(() => svc.scoreAnnotations([], [], 1.5), RangeError)
    assert.throws(() => svc.scoreAnnotations('Fibroblast', []), TypeError)
  })

  rec.check('each scoring run is recorded and enqueued for human spot-check with its run index', () => {
    assert.equal(svc.summary().annotationRuns, runsBefore + 4)
    const added = svc.pendingHumanVerification().slice(spotCheckBefore)
    assert.equal(added.length, 4)
    assert.deepEqual(added.map((item) => item.runIndex), [runsBefore, runsBefore + 1, runsBefore + 2, runsBefore + 3])
    assert.ok(added.every((item) => item.kind === 'annotation-spot-check'))
  })

  /* ---- (4) blinded two-criterion protocol scoring ------------------ */
  const reviewsBefore = svc.summary().protocolReviews

  rec.check('blinded protocol scoring averages two independent 1-5 criteria', () => {
    assert.equal(svc.scoreProtocol({ accuracy: 2, completeness: 4, blinded: true }).mean, 3)
    assert.equal(svc.scoreProtocol({ accuracy: 1, completeness: 5, blinded: true }).mean, 3)
    assert.equal(svc.scoreProtocol({ accuracy: 5, completeness: 5, blinded: true }).mean, 5)
    assert.equal(svc.summary().protocolReviews, reviewsBefore + 3)
  })

  rec.check('protocol scoring rejects out-of-range scores and unblinded reviews', () => {
    assert.throws(() => svc.scoreProtocol({ accuracy: 6, completeness: 3, blinded: true }), RangeError)
    assert.throws(() => svc.scoreProtocol({ accuracy: 3, completeness: 3 }), Error)
    assert.throws(() => svc.scoreProtocol({ accuracy: '3', completeness: 3, blinded: true }), TypeError)
    assert.equal(svc.summary().protocolReviews, reviewsBefore + 3)
  })

  /* ---- real session/event observation ------------------------------ */
  await rec.checkAsync('a real DSH session event is observed through ctx.on(session/event)', async () => {
    const before = observedEventCount(await ctx.systemPrompt.assemble({}))
    assert.ok(Number.isFinite(before), 'biomniEval.status must report an observed session-event count')
    const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
    session.append('step/start', { turn: 0, step: 0 })
    session.append('step/end', { turn: 0, step: 0 })
    let after = before
    for (let i = 0; i < 100 && !(after >= before + 2); i += 1) {
      await sleep(10)
      after = observedEventCount(await ctx.systemPrompt.assemble({}))
    }
    assert.ok(Number.isFinite(after), 'observed session-event count must stay readable')
    assert.ok(after >= before + 2, 'two appended real events must be observed (before ' + before + ', after ' + after + ')')
  })

  assert.equal(rec.failures.length, 0, 'independent runtime acceptance failed: ' + rec.failures.join(' || '))
  return { entryId, summary: svc.summary() }
}

/**
 * Phase 2 (fresh real profile): a real Agent turn calls a real tool; the
 * observed trajectory result must become citable evidence, and pending
 * verification obligations must reach the next real model request.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  const rec = recorder(assert)
  assert.equal(role, 'evaluationFeedback')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the harness runTask')
  const svc = getService(ctx)
  assert.ok(svc, 'the installed entry must provide the biomniEvalService service (ctx.reflect.get)')

  const base = 'integration_' + Math.random().toString(36).slice(2, 8)
  const admittedName = base + '_admitted'
  const rejectedName = base + '_rejected'
  let admittedCount = 0
  let pendingBeforeSecond = 0
  const evidenceCandidates = []
  let toolResultIdentity = ''

  const first = await runTask({
    prompt: 'Run a shell command that prints biomni-eval-probe, then report its output in one sentence.',
    responses: [
      { tool: 'bash', arguments: { command: 'echo biomni-eval-probe' } },
      'The shell printed biomni-eval-probe.',
    ],
    before: () => {
      svc.registerTool({
        toolName: admittedName,
        description: 'integration probe tool',
        testCase: { name: 'probe-case', input: { n: 1 }, expected: { n: 1 }, passed: true },
        outputIsResearchLog: true,
      })
      svc.registerTool({ toolName: rejectedName, description: 'integration probe without a test case', outputIsResearchLog: true })
      admittedCount = svc.summary().admittedTools
    },
    after: (agent, { requests, events }) => {
      rec.check('the obligation section reaches the real model request and counts only admitted tools', () => {
        assert.ok(requests.length > 0, 'a real Agent turn must produce at least one model request')
        const text = messageText(requests[0].messages)
        assert.ok(text.includes('Evaluation obligations (biomniEval):'), 'the assembled system prompt must carry the obligations section')
        assert.match(text, new RegExp('admitted tools: ' + admittedCount + '(?!\\d)'))
        assert.equal(text.includes('admitted tools: ' + (admittedCount + 1)), false, 'a rejected tool must not be counted as admitted')
      })

      rec.check('the rejected tool never enters the admitted set while the accepted probe does', () => {
        assert.equal(svc.listTools().some((tool) => tool.toolName === admittedName), true)
        assert.equal(svc.listTools().some((tool) => tool.toolName === rejectedName), false)
      })

      rec.check('the real tool turn produced a tool/result trajectory event', () => {
        const results = events.filter((event) => event.type === 'tool/result')
        assert.ok(results.length >= 1, 'the deterministic model requested bash, so the host must log a tool/result event')
        const message = results[0].data && results[0].data.message
        assert.equal(message && message.role, 'tool')
        assert.ok(message.toolCallId, 'the tool-result message must carry its tool call id')
        toolResultIdentity = String(message.toolCallId)
        for (const identity of [toolResultIdentity, String(results[0].seq), String(message.id)]) {
          if (identity && identity !== 'undefined' && !evidenceCandidates.includes(identity)) evidenceCandidates.push(identity)
        }
      })
    },
  })

  await rec.checkAsync('real trajectory tool results become citable evidence for findings', async () => {
    assert.ok(evidenceCandidates.length > 0, 'no real trajectory identity was available to cite')
    const supportedClaims = evidenceCandidates.map((identity, index) => ({
      text: 'finding backed by real trajectory result ' + index,
      evidenceIds: [identity],
    }))
    const invented = { text: 'finding backed by an invented evidence id', evidenceIds: ['no-such-trajectory-id'] }
    for (const claim of supportedClaims) svc.addClaim(claim)
    svc.addClaim(invented)
    const queueBefore = svc.pendingHumanVerification().length
    const audit = svc.audit()
    const supported = audit.supported.filter((entry) => /^finding backed by real trajectory result /.test(entry.claim))
    assert.ok(
      supported.length >= 1,
      'tool/result events observed by the plugin must be usable as evidence; none of the real identities [' +
        evidenceCandidates.join(', ') + '] was recorded (supported: ' + JSON.stringify(audit.supported.map((s) => s.evidenceIds)) + ')',
    )
    const unsupportedInvented = audit.unsupported.find((entry) => entry.claim === invented.text)
    assert.ok(unsupportedInvented, 'a finding citing a nonexistent trajectory id must be unsupported')
    assert.equal(unsupportedInvented.reason, 'cited evidence not found in trajectory')
    const added = svc.pendingHumanVerification().slice(queueBefore)
    assert.equal(added.filter((item) => item.claim === invented.text).length, 1)
    assert.ok(added.every((item) => item.kind === 'claim'))
  })

  const second = await runTask({
    prompt: 'Before answering, summarize which evaluation obligations are still pending.',
    responses: ['One claim still needs human verification because its cited evidence was not found in the trajectory.'],
    before: () => {
      svc.addClaim({ text: 'finding with no evidence at all', evidenceIds: [] })
      svc.audit()
      pendingBeforeSecond = svc.pendingHumanVerification().length
      assert.ok(pendingBeforeSecond >= 2, 'prior unsupported findings must still be pending before the second turn')
    },
    after: (agent, { requests }) => {
      rec.check('pending verification obligations reach the next real model request', () => {
        assert.ok(requests.length > 0, 'the second real Agent turn must produce a model request')
        const text = messageText(requests[0].messages)
        assert.match(text, new RegExp('pending human verification items: ' + pendingBeforeSecond + '(?!\\d)'))
        assert.match(text, /Before reporting a finding, cite the trajectory\/tool-result evidence id/)
      })
    },
  })

  assert.ok(first.requests.length > 0 && second.requests.length > 0, 'both phases must produce real model requests')
  assert.equal(rec.failures.length, 0, 'independent integration acceptance failed: ' + rec.failures.join(' || '))
  return { entryId, summary: svc.summary(), requests: first.requests.length + second.requests.length }
}