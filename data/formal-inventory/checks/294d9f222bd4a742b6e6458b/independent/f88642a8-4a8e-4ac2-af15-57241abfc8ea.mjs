// LOCKED: false
/**
 * Independent acceptance check for the AutoZyme orchestration entry.
 *
 * Paper mechanism under test (zyme CLI, Methods "Optimization"/"Validation"/
 * "Auditor"): a deterministic state machine drives setup -> benchmark-init ->
 * audit -> optimize (bounded propose/run/accept/reject/rollback) -> audit ->
 * validate (bounded repair) -> package-preflight -> attest; gates and baseline
 * metadata are frozen before optimization; every round records hypothesis,
 * dataset tier, threads, runtime, peak memory and gate metrics; thread-count
 * increases require a prior serial-path improvement (Amdahl-first).
 *
 * This file intentionally uses only the real installed context: the service the
 * entry registers under `autozymeOrchestratorService`, the real host prompt
 * registry, the real tool registry and real Agent turns. It never imports the
 * entry source, never reads user-inventory, and never hard-codes a version hash.
 */

const SERVICE_NAME = 'autozymeOrchestratorService'

function evidence(overrides = {}) {
  return {
    hypothesis: 'batch the per-cluster loop',
    datasetTier: 'small',
    threads: 1,
    runtimeMs: 900,
    peakMemoryMb: 500,
    gateMetrics: { spearman: 0.995 },
    ...overrides,
  }
}

function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(
    service && typeof service === 'object',
    `entry must register its orchestrator service as ctx.reflect.get('${SERVICE_NAME}')`,
  )
  for (const method of [
    'init',
    'baseline',
    'profile',
    'freezeGates',
    'completeAudit',
    'proposePatch',
    'runCandidate',
    'acceptCandidate',
    'rejectCandidate',
    'rollback',
    'finishOptimization',
    'recordValidationResult',
    'repairValidation',
    'finishValidation',
    'preflight',
    'attest',
    'describe',
  ]) {
    assert.equal(typeof service[method], 'function', `orchestrator service must expose ${method}()`)
  }
  return service
}

function assembleText(assembly) {
  const parts = []
  for (const section of assembly?.sections ?? []) {
    if (section && typeof section.text === 'string') parts.push(section.text)
  }
  for (const context of assembly?.contexts ?? []) {
    if (context && typeof context.text === 'string') parts.push(context.text)
  }
  return parts.join('\n')
}

/** Read only model-visible text blocks from messages[].content (no recursive string scraping). */
function messageText(messages) {
  const parts = []
  for (const message of messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') {
      parts.push(content)
      continue
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

function parseToolSchema(parameters) {
  if (!parameters) return null
  if (typeof parameters === 'string') {
    try {
      return JSON.parse(parameters)
    } catch {
      return null
    }
  }
  return parameters
}

/**
 * Runtime behaviour of the installed service. Drives the real state machine
 * through the optimize/validate control flow and checks every declared
 * mechanism, including negative and boundary cases.
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'this entry declares the orchestration role')
  const service = requireService(ctx, assert)

  // 1. Phase machine starts at setup and is command driven.
  const initial = service.describe()
  assert.equal(initial.phase, 'setup', 'orchestrator must start in setup phase')
  assert.equal(initial.frozen, false, 'no gates may be frozen before setup completes')
  assert.throws(
    () => service.baseline(evidence()),
    /requires phase|setup/i,
    'baseline before init must be rejected by the phase machine',
  )
  const capOptimize = initial.maxOptimizeRounds
  const capRepair = initial.maxValidationRepairRounds
  assert.ok(Number.isInteger(capOptimize) && capOptimize >= 1, 'maxOptimizeRounds must be a positive integer')
  assert.ok(Number.isInteger(capRepair) && capRepair >= 1, 'maxValidationRepairRounds must be a positive integer')

  const started = service.init({ taskId: 'review-runtime-task' })
  assert.equal(started.phase, 'benchmark-init', 'init must advance setup -> benchmark-init')

  // 2. A baseline is required before gates may be frozen.
  assert.throws(
    () => service.freezeGates({ spearman: 0.99 }),
    /baseline/i,
    'freezeGates must require a recorded baseline',
  )
  service.baseline(evidence({ hypothesis: 'baseline', runtimeMs: 1000, gateMetrics: { spearman: 0.999 } }))
  const profiled = service.profile({ hotspots: ['per-cluster loop', 'sparse subsetting', 'ranking'] })
  assert.deepEqual(profiled.hotspots, ['per-cluster loop', 'sparse subsetting', 'ranking'])

  // 3. Frozen gates and benchmark metadata become immutable.
  const frozen = service.freezeGates({ spearman: 0.99 })
  assert.equal(frozen.phase, 'audit-pre', 'freezeGates must advance benchmark-init -> audit-pre')
  assert.equal(service.describe().frozen, true, 'gates must be reported frozen')
  assert.throws(
    () => service.baseline(evidence({ runtimeMs: 1 })),
    /frozen/i,
    'frozen baseline mutation must be rejected by the frozen-gate guard',
  )
  assert.throws(
    () => service.profile({ hotspots: ['x'] }),
    /frozen/i,
    'benchmark metadata must be immutable once gates are frozen',
  )
  assert.throws(
    () => service.freezeGates({ spearman: 0.5 }),
    /frozen/i,
    'frozen gates must not be re-frozen/replaced',
  )
  assert.equal(service.describe().phase, 'audit-pre', 'rejected frozen mutations must not advance the phase')

  service.completeAudit()
  assert.equal(service.describe().phase, 'optimize', 'audit completion must advance to optimize')

  // 4. Accept path: gate pass, improvement > noise, memory within tolerance,
  //    and per-round evidence retained on the accepted patch.
  service.proposePatch({ patchId: 'rv-1', description: 'batch Wilcoxon across clusters', threads: 1, serialImproved: true })
  service.runCandidate(evidence({ runtimeMs: 900, peakMemoryMb: 500, gateMetrics: { spearman: 0.995 } }))
  const accepted1 = service.acceptCandidate({ noiseMs: 50 })
  assert.equal(accepted1.optimizeRounds, 1, 'accepted round must consume one optimize round')
  assert.equal(accepted1.accepted.evidence.runtimeMs, 900)
  assert.equal(accepted1.accepted.evidence.datasetTier, 'small')
  assert.equal(accepted1.accepted.evidence.threads, 1)
  assert.equal(accepted1.accepted.evidence.peakMemoryMb, 500)
  assert.equal(accepted1.accepted.evidence.gateMetrics.spearman, 0.995)
  assert.equal(service.describe().acceptedCount, 1, 'accepted patch must be recorded')

  // 5. Gate rejection (metric below the frozen threshold), then rollback of the
  //    rejected candidate must clear it so the next proposal is possible.
  service.proposePatch({ patchId: 'rv-2', description: 'unsafe gate change', threads: 1, serialImproved: true })
  service.runCandidate(evidence({ runtimeMs: 100, gateMetrics: { spearman: 0.98 } }))
  assert.throws(
    () => service.acceptCandidate({ noiseMs: 0 }),
    /gate|concordance/i,
    'candidate below a frozen concordance gate must not be accepted',
  )
  const rejectedGate = service.rejectCandidate('frozen gate regression')
  assert.equal(rejectedGate.rejected.reason, 'frozen gate regression')
  assert.equal(rejectedGate.consecutiveRejections, 1)
  assert.equal(service.describe().rejectedCount, 1)
  assert.equal(service.describe().acceptedCount, 1, 'a rejected candidate must not change current best')

  // 6. Noise boundary: improvement must be strictly greater than noise.
  service.proposePatch({ patchId: 'rv-3', description: 'borderline timing', threads: 1, serialImproved: true })
  service.runCandidate(evidence({ runtimeMs: 850, peakMemoryMb: 500 })) // 900 - 850 === 50 === noise
  assert.throws(
    () => service.acceptCandidate({ noiseMs: 50 }),
    /noise/i,
    'improvement exactly equal to noise must not be accepted',
  )
  service.rejectCandidate('within measurement noise')

  // 7. Memory boundary: <= currentBest * (1 + tolerance) passes, above fails.
  service.proposePatch({ patchId: 'rv-4', description: 'memory blowup', threads: 1, serialImproved: true })
  service.runCandidate(evidence({ runtimeMs: 800, peakMemoryMb: 576 })) // 500 * 1.15 = 575
  assert.throws(
    () => service.acceptCandidate({ noiseMs: 10, memoryToleranceRatio: 0.15 }),
    /memory/i,
    'peak memory above current best * 1.15 must not be accepted',
  )
  service.rejectCandidate('memory above tolerance')

  service.proposePatch({ patchId: 'rv-5', description: 'in-place buffer reuse', threads: 1, serialImproved: true })
  service.runCandidate(evidence({ runtimeMs: 800, peakMemoryMb: 575, gateMetrics: { spearman: 0.99 } })) // exact gate + memory boundary
  const accepted2 = service.acceptCandidate({ noiseMs: 10, memoryToleranceRatio: 0.15 })
  assert.equal(accepted2.optimizeRounds <= capOptimize, true, 'rounds must stay within the budget')
  assert.equal(accepted2.accepted.evidence.gateMetrics.spearman, 0.99, 'metric at the gate threshold must pass')

  // 8. Amdahl-first discipline: adding threads needs a serial-path improvement.
  assert.throws(
    () => service.proposePatch({ patchId: 'rv-6', description: 'add threads', threads: 4, serialImproved: false }),
    /Amdahl/i,
    'thread increase without serial improvement must be rejected',
  )
  const parallel = service.proposePatch({ patchId: 'rv-6', description: 'add threads', threads: 4, serialImproved: true })
  assert.equal(parallel.candidate.threads, 4)
  assert.throws(() => service.rollback(), /pending/i, 'rollback with a pending candidate must be rejected')
  service.rejectCandidate('parallel proposal not evaluated')

  // 9. Rollback restores the previous best and, at zero accepted patches, the
  //    recorded baseline (including thread/runtime evidence needed to continue).
  const rolledBack5 = service.rollback()
  assert.equal(rolledBack5.rolledBack, 'rv-5')
  assert.equal(rolledBack5.acceptedCount, 1)
  const rolledBack1 = service.rollback()
  assert.equal(rolledBack1.rolledBack, 'rv-1')
  assert.equal(rolledBack1.acceptedCount, 0)
  assert.throws(() => service.rollback(), /no accepted/i, 'rollback with no accepted patch must be rejected')
  service.proposePatch({ patchId: 'rv-7', description: 'serial improvement after rollback', threads: 1, serialImproved: true })
  service.runCandidate(evidence({ runtimeMs: 850, peakMemoryMb: 500, gateMetrics: { spearman: 0.995 } }))
  const accepted3 = service.acceptCandidate({ noiseMs: 50 })
  assert.equal(accepted3.accepted.evidence.runtimeMs, 850, 'post-rollback baseline comparison must use the restored baseline')

  // 10. Optimize round cap is enforced, not merely advertised.
  let bestRuntime = 850
  let guard = 0
  while (service.describe().optimizeRounds < capOptimize) {
    guard += 1
    assert.ok(guard <= 500, 'optimize round budget is not advancing')
    bestRuntime -= 1
    assert.ok(bestRuntime > 0, 'test runtime must stay positive')
    service.proposePatch({ patchId: `rv-cap-${guard}`, description: 'bounded round', threads: 1, serialImproved: true })
    service.runCandidate(evidence({ runtimeMs: bestRuntime, peakMemoryMb: 500, gateMetrics: { spearman: 0.995 } }))
    service.acceptCandidate({ noiseMs: 0 })
  }
  assert.equal(service.describe().optimizeRounds, capOptimize, 'optimize rounds must stop at the configured cap')
  assert.throws(
    () => service.proposePatch({ patchId: 'rv-over-cap', description: 'over budget', threads: 1, serialImproved: true }),
    /exhaust/i,
    'proposal after the optimize round cap must be rejected',
  )
  assert.equal(service.describe().stopped, false, 'round-cap exhaustion alone must not stop the orchestrator')

  // 11. Audits are real phases; a low finding is recorded and non-blocking.
  service.finishOptimization()
  assert.equal(service.describe().phase, 'audit-post', 'finishOptimization must advance to audit-post')
  service.recordAudit({ severity: 'low', mechanism: 'benchmark-integrity' })
  service.completeAudit()
  assert.equal(service.describe().phase, 'validate', 'post-optimization audit must advance to validate')

  // 12. Validation failures block completion and open the bounded repair loop.
  service.recordValidationResult({ datasetTier: 'ood-large', threads: 1, passed: false, reason: 'OOD speedup lost' })
  assert.throws(() => service.finishValidation(), /unresolved/i, 'validation must not finish with failures')
  for (let round = 0; round < capRepair; round += 1) {
    service.recordValidationResult({ datasetTier: 'ood-large', threads: 4, passed: false, reason: 'thread scaling' })
    const repaired = service.repairValidation()
    assert.equal(repaired.repairRound, round + 1, 'repair rounds must increment deterministically')
  }
  assert.equal(service.describe().validationRepairRounds, capRepair)
  service.recordValidationResult({ datasetTier: 'ood-large', threads: 1, passed: false, reason: 'still failing' })
  assert.throws(() => service.repairValidation(), /exhaust/i, 'repair budget exhaustion must be enforced')
  const terminal = service.describe()
  assert.equal(terminal.stopped, true, 'repair budget exhaustion must stop the orchestrator')
  assert.match(String(terminal.stopReason ?? ''), /budget|exhaust/i)

  return {
    ok: true,
    entryId,
    role,
    coverage: {
      phases: true,
      frozenGates: true,
      acceptRejectRollback: true,
      evidence: true,
      amdahl: true,
      optimizeCap: true,
      repairCap: true,
    },
  }
}

/**
 * Integration behaviour in a fresh real DSH Profile.
 *
 * Required integration surface (recorded in review.json): the deterministic
 * control flow is published to the native Agent loop through
 *   (a) a dynamic system-prompt context/section derived from the live phase,
 *   (b) a model-visible command tool whose calls mutate the real state machine.
 * The test performs a real Agent turn with a deterministic model response that
 * calls that tool, then checks that the real service advanced and that the next
 * model request carries the new phase (tool feedback + refreshed context).
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration')
  const service = requireService(ctx, assert)
  assert.equal(service.describe().phase, 'setup', 'fresh profile must start in setup')

  // The live phase must already be visible in model context before any tool call.
  const before = await ctx.systemPrompt.assemble({})
  const beforeText = assembleText(before)
  assert.match(beforeText, /autozyme|zyme/i, 'plugin must publish the orchestration state to the prompt')
  assert.match(beforeText, /\bsetup\b/, 'published phase context must contain the live phase (setup)')

  // A model-visible deterministic command tool must drive the state machine.
  const definitions = ctx.tools.definitions()
  const orchestratorTool = definitions.find((definition) =>
    /autozyme|zyme|orchestrat/i.test(`${definition?.name ?? ''} ${definition?.description ?? ''}`),
  )
  assert.ok(
    orchestratorTool,
    'entry must expose a model-visible orchestrator command tool (name/description mentioning autozyme/zyme/orchestrator)',
  )
  const schema = parseToolSchema(orchestratorTool.parameters)
  assert.ok(schema && schema.properties, 'orchestrator tool must declare a JSON-Schema parameters object')
  assert.ok(schema.properties.command, 'orchestrator tool parameters must expose a `command` property')
  assert.ok(
    schema.properties.payload || schema.properties.args,
    'orchestrator tool parameters must accept a payload object for command arguments',
  )

  let captured = { requests: [], events: [], agentVisible: false }
  await runTask({
    prompt: 'Initialize AutoZyme optimization task "acceptance-task" through the orchestrator command tool, then report the resulting phase.',
    responses: [
      { tool: orchestratorTool.name, arguments: { command: 'init', payload: { taskId: 'acceptance-task' } } },
      'Orchestration initialized.',
    ],
    after(agent, { requests, events }) {
      captured = {
        requests,
        events,
        agentVisible: ctx.tools.definitions(agent).some((definition) => definition.name === orchestratorTool.name),
      }
    },
  })

  assert.equal(captured.agentVisible, true, 'orchestrator tool must be visible to the real Agent turn')
  assert.equal(
    service.describe().phase,
    'benchmark-init',
    'the model-visible init command must actually advance the real orchestrator state',
  )

  const after = await ctx.systemPrompt.assemble({})
  const afterText = assembleText(after)
  assert.match(afterText, /benchmark-init/, 'prompt context must refresh from the mutated orchestrator state')

  assert.ok(captured.requests.length >= 2, `need at least 2 real model requests, got ${captured.requests.length}`)
  const firstText = messageText(captured.requests[0].messages)
  assert.match(firstText, /autozyme|zyme/i, 'first request must contain the orchestration context')
  assert.match(firstText, /\bsetup\b/, 'first request must show the pre-command phase')
  const lastText = messageText(captured.requests[captured.requests.length - 1].messages)
  assert.match(lastText, /benchmark-init/, 'tool result fed back to the model must report the new phase')
  assert.match(lastText, /autozyme|zyme/i, 'refreshed orchestration context must reach the next request')

  return {
    ok: true,
    entryId,
    role,
    integration: {
      tool: orchestratorTool.name,
      phase: service.describe().phase,
      requests: captured.requests.length,
      events: captured.events.length,
    },
  }
}