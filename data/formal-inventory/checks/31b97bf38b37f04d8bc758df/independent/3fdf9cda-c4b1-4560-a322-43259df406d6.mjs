// LOCKED: false
// Independent acceptance checks for the MADDIE orchestration capability.
//
// Architecture under test (see review.json): the component is an orchestration
// extension service that keeps the native DSH Agent loop. It must not replace
// the AgentFactory. The service is registered under the unique name
// "maddieOrchestrator" and exposes the deterministic campaign planner plus a
// per-Agent prompt section that reports live campaign state.
//
// This module imports nothing. The DSH probe injects the real context, a
// counting assert, and (for the integration phase) the host runTask helper.

const ENTRY_PREFIX = 'dsh-plugin:'
const ROLE = 'orchestration'
const SERVICE_NAME = 'maddieOrchestrator'
const SECTION_NAME = 'maddie-orchestrator'
const SECTION_MARKER = 'MADDIE-ORCHESTRATOR'
const WORKERS = ['HitIdentifier', 'LeadOptimizer', 'Synthesizer', 'Evaluator']

const textOf = (content) => (Array.isArray(content) ? content : [])
  .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
  .map((block) => block.text)
  .join('\n')

const assertBinding = (assert, entryId, role) => {
  assert.equal(typeof entryId, 'string', 'the probe must supply the real Entry id')
  assert.ok(entryId.startsWith(ENTRY_PREFIX), 'unexpected Entry id: ' + String(entryId))
  assert.equal(role, ROLE, 'these checks accept only the orchestration role')
}

const serviceOf = (ctx, assert) => {
  assert.ok(ctx && typeof ctx === 'object', 'the real DSH context is required')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'the Profile must expose the "' + SERVICE_NAME + '" orchestration service')
  for (const method of [
    'createCampaign',
    'attach',
    'inspect',
    'planNextAction',
    'recordAction',
    'applyReport',
    'selectOptimizationTargets',
    'describeOptimizationTargets',
    'profiles',
  ]) {
    assert.equal(typeof service[method], 'function', SERVICE_NAME + '.' + method + ' must be a real service method')
  }
  return service
}

const view = (service, campaign) => {
  const snapshot = service.inspect(campaign)
  if (!snapshot || typeof snapshot !== 'object') throw new Error('inspect must return a campaign snapshot')
  return snapshot
}

const expectThrow = (assert, fn, label) => {
  assert.throws(fn, /./, label)
}

const nativeAgentCheck = async (ctx, assert) => {
  // The native loop must still own Agent creation. A replaced factory that
  // returns a hand-written pseudo-Agent fails this contract.
  const sessionId = globalThis.crypto.randomUUID()
  const handle = await ctx.agents.create({sessionId, meta: {cwd: process.cwd()}})
  try {
    assert.ok(handle && handle.agent, 'the native factory must return an AgentHandle')
    const agent = handle.agent
    assert.equal(agent.session.id, sessionId, 'the Agent must own the requested real Session')
    assert.ok(['idle', 'running'].includes(agent.status), 'the Agent must expose a real SDK lifecycle status')
    assert.equal(typeof agent.followup, 'function', 'Agent.followup is part of the SDK contract')
    assert.equal(typeof agent.whenIdle, 'function', 'Agent.whenIdle is part of the SDK contract')
    assert.equal(typeof agent.runMaintenance, 'function', 'Agent.runMaintenance is part of the SDK contract')
    assert.equal(typeof agent.send, 'function', 'Agent.send is part of the SDK contract')
    assert.equal(typeof agent.steer, 'function', 'Agent.steer is part of the SDK contract')
    assert.equal(typeof agent.inject, 'function', 'Agent.inject is part of the SDK contract')
    assert.equal(typeof agent.cancel, 'function', 'Agent.cancel is part of the SDK contract')
    assert.equal(typeof agent.model.current, 'function', 'Agent.model must be the real model facade')
    assert.equal(typeof agent.inbox.append, 'function', 'Agent.inbox must be the real inbox facade')
    assert.ok(agent.ctx && typeof agent.ctx === 'object', 'Agent.ctx must be the real scoped DSH context')
    assert.ok(agent.options && typeof agent.options === 'object', 'Agent.options must carry the real SDK options')
    assert.equal(typeof handle.dispose, 'function', 'AgentHandle.dispose is part of the SDK contract')
  } finally {
    await handle.dispose()
  }
  assert.equal(ctx.agents.get(sessionId), undefined, 'disposing the handle must remove the Agent from the host registry')
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assertBinding(assert, entryId, role)

  // 1. The paper mechanism is exposed through the real service, not through a
  //    fake AgentFactory and not through the plugin's historical test helpers.
  const service = serviceOf(ctx, assert)

  const profiles = service.profiles()
  assert.ok(Array.isArray(profiles), 'profiles() must return an array')
  assert.deepEqual(profiles.map((profile) => profile.id), WORKERS, 'the four MADDIE worker profiles must be present')
  const byId = new Map(profiles.map((profile) => [profile.id, profile]))
  assert.equal(byId.get('HitIdentifier').requiresArtifacts, false, 'HitIdentifier generates candidates and needs no prior artifacts')
  assert.equal(byId.get('Synthesizer').requiresArtifacts, true, 'Synthesizer must receive candidate artifacts')
  assert.ok(byId.get('LeadOptimizer').optimizes.includes('hERG'), 'LeadOptimizer must be able to optimize hERG')
  assert.ok(byId.get('LeadOptimizer').optimizes.includes('QED'), 'LeadOptimizer must be able to optimize QED')

  // 2. Defaults and configuration boundaries come from the paper, not from the
  //    old implementation's arbitrary parameter names.
  const defaults = service.createCampaign()
  let snap = view(service, defaults)
  assert.equal(snap.remainingActions, 100, 'the default action budget is 100')
  assert.equal(snap.reservePhase, false, 'the default campaign is not in the reserve phase')
  assert.deepEqual(snap.p, [], 'a new campaign has no P candidates')
  assert.deepEqual(snap.s, [], 'a new campaign has no S candidates')
  assert.equal(snap.stopped, false, 'a new campaign is not stopped')

  expectThrow(assert, () => service.createCampaign({actionBudget: 5, reserveActions: 5}), 'reserve must be smaller than the budget')
  expectThrow(assert, () => service.createCampaign({actionBudget: 0}), 'the budget must be a positive integer')
  expectThrow(assert, () => service.createCampaign({actionBudget: 5, reserveActions: -1}), 'reserve must be non-negative')
  expectThrow(assert, () => service.createCampaign({maxOptimizeProperties: 4}), 'the paper allows at most three optimization properties')
  const noReserve = service.createCampaign({actionBudget: 1, reserveActions: 0})
  assert.equal(view(service, noReserve).reservePhase, false, 'reserveActions=0 disables the reserve phase')

  // 3. Delegate/process loop: the initial action generates candidates, the next
  //    action processes the just-invoked worker's artifacts, and failed actions
  //    neither consume budget nor corrupt the last-worker state.
  const loop = service.createCampaign({actionBudget: 10, reserveActions: 2, targetCount: 9})
  const first = service.planNextAction(loop)
  assert.equal(first.kind, 'delegate', 'a fresh campaign must start with a delegation')
  assert.equal(first.worker, 'HitIdentifier', 'P is empty, so HitIdentifier generates candidates')
  assert.ok(typeof first.task === 'string' && first.task.trim().length > 0, 'a delegation must carry a task')
  service.recordAction(loop, first)
  snap = view(service, loop)
  assert.equal(snap.actionsUsed, 1, 'recording a delegation consumes exactly one action')
  assert.equal(snap.remainingActions, 9, 'remainingActions must reflect the consumed action')

  const second = service.planNextAction(loop)
  assert.equal(second.kind, 'process', 'after a delegation the orchestrator processes that worker')
  assert.equal(second.worker, 'HitIdentifier', 'a process action must read the most recently invoked worker')
  assert.ok(Array.isArray(second.artifactRefs) && second.artifactRefs.length > 0, 'a process action needs artifact references')

  expectThrow(
    assert,
    () => service.recordAction(loop, {kind: 'process', worker: 'Evaluator', artifactRefs: ['candidate:x']}),
    'a process action for a different worker must be rejected',
  )
  assert.equal(view(service, loop).actionsUsed, 1, 'a rejected action must not consume budget')
  expectThrow(
    assert,
    () => service.recordAction(loop, {kind: 'delegate', worker: 'Synthesizer', task: 'verify'}),
    'delegating to a worker that needs artifacts without references must be rejected',
  )
  assert.equal(view(service, loop).actionsUsed, 1, 'a rejected action must not consume budget')
  service.recordAction(loop, second)
  assert.equal(view(service, loop).actionsUsed, 2, 'a valid process action consumes one action')

  // 4. P/S bookkeeping: P is the evaluated-property set, S is the
  //    synthesizable subset of P. Reports are the only way the sets change.
  const repo = service.createCampaign({actionBudget: 20, reserveActions: 3, targetCount: 10})
  service.applyReport(repo, {
    worker: 'HitIdentifier',
    candidates: [
      {id: 'a', satisfiesProperties: true},
      {id: 'b', satisfiesProperties: true},
      {id: 'c', satisfiesProperties: false},
    ],
    routes: [],
  })
  snap = view(service, repo)
  assert.deepEqual([...snap.p].sort(), ['a', 'b'], 'only candidates passing every evaluated property enter P')
  assert.deepEqual(snap.s, [], 'no candidate is synthesizable before a route report')

  service.applyReport(repo, {
    worker: 'Synthesizer',
    candidates: [],
    routes: [
      {id: 'a', synthesizable: true},
      {id: 'b', synthesizable: false},
      {id: 'c', synthesizable: true},
    ],
  })
  snap = view(service, repo)
  assert.deepEqual([...snap.p].sort(), ['a', 'b'], 'route reports do not change P')
  assert.deepEqual(snap.s, ['a'], 'S contains exactly the P candidates with a synthesizable route')

  service.applyReport(repo, {worker: 'Evaluator', candidates: [{id: 'a', satisfiesProperties: false}], routes: []})
  snap = view(service, repo)
  assert.deepEqual(snap.p, ['b'], 'a failed property evaluation removes the candidate from P')
  assert.deepEqual(snap.s, [], 'removing a candidate from P also removes it from S')

  // 5. Stop conditions: S reaching the target or the budget running out stops
  //    the campaign, and a stopped campaign has no next action.
  const reached = service.createCampaign({actionBudget: 20, reserveActions: 2, targetCount: 1})
  service.applyReport(reached, {worker: 'HitIdentifier', candidates: [{id: 'x', satisfiesProperties: true}], routes: []})
  service.applyReport(reached, {worker: 'Synthesizer', routes: [{id: 'x', synthesizable: true}]})
  snap = view(service, reached)
  assert.equal(snap.s.length, 1, 'the synthesizable candidate must be in S')
  assert.equal(snap.targetReached, true, 'S reaching the target count must mark the target as reached')
  assert.equal(snap.stopped, true, 'the campaign must stop once S reaches the target')
  assert.equal(service.planNextAction(reached), null, 'a stopped campaign must have no next action')
  expectThrow(assert, () => service.recordAction(reached, {kind: 'delegate', worker: 'HitIdentifier', task: 'more'}), 'a stopped campaign must reject new actions')

  const exhausted = service.createCampaign({actionBudget: 2, reserveActions: 1, targetCount: 9})
  let action = service.planNextAction(exhausted)
  service.recordAction(exhausted, action)
  action = service.planNextAction(exhausted)
  service.recordAction(exhausted, action)
  snap = view(service, exhausted)
  assert.equal(snap.remainingActions, 0, 'the budget must reach zero after the declared actions')
  assert.equal(snap.stopped, true, 'an exhausted budget must stop the campaign')
  assert.equal(snap.finishReason, 'budget-exhausted', 'the stop reason must distinguish budget exhaustion')
  assert.equal(service.planNextAction(exhausted), null, 'an exhausted campaign must have no next action')

  // 6. Reserve phase: once fewer than the reserve number of actions remain, P is
  //    bulk-forwarded to the Synthesizer in paper-capped batches.
  const reserve = service.createCampaign({actionBudget: 10, reserveActions: 3, targetCount: 50, maxLeadForward: 2})
  service.applyReport(reserve, {
    worker: 'HitIdentifier',
    candidates: Array.from({length: 5}, (_, index) => ({id: 'p' + index, satisfiesProperties: true})),
    routes: [],
  })
  for (let index = 0; index < 8; index += 1) {
    const next = service.planNextAction(reserve)
    assert.ok(next, 'the campaign must still have an action before the reserve phase')
    service.recordAction(reserve, next)
  }
  snap = view(service, reserve)
  assert.equal(snap.remainingActions, 2, 'two actions remain before the reserve boundary')
  assert.equal(snap.reservePhase, true, 'remaining < reserveActions must enter the reserve phase')
  const forwarded = service.planNextAction(reserve)
  assert.equal(forwarded.kind, 'delegate', 'the reserve phase must delegate rather than process')
  assert.equal(forwarded.worker, 'Synthesizer', 'the reserve phase bulk-forwards P to the Synthesizer')
  assert.equal(forwarded.artifactRefs.length, 2, 'the reserve batch must respect maxLeadForward')
  assert.ok(forwarded.artifactRefs.every((ref) => ref.startsWith('candidate:')), 'reserve references must point at candidates')

  const large = service.createCampaign({actionBudget: 100, reserveActions: 8, targetCount: 100})
  service.applyReport(large, {
    worker: 'HitIdentifier',
    candidates: Array.from({length: 50}, (_, index) => ({id: 'c' + String(index).padStart(2, '0'), satisfiesProperties: true})),
    routes: [],
  })
  const capped = service.planNextAction(large)
  assert.equal(capped.worker, 'Synthesizer', 'the large P set must be forwarded to the Synthesizer')
  assert.equal(capped.artifactRefs.length, 40, 'the paper caps one forwarded batch at 40 candidates')

  // 7. Optimization-target selection: at most three optimizable properties,
  //    ordered by failure count, and directional instructions for the optimizer.
  const targets = service.selectOptimizationTargets({hERG: 5, QED: 3, DILI: 1, notOptimizable: 99, ClinTox: 0})
  assert.deepEqual(targets, ['hERG', 'QED', 'DILI'], 'targets must be the top optimizable failure counts')
  assert.deepEqual(service.selectOptimizationTargets({hERG: 5, QED: 3, DILI: 1}, 1), ['hERG'], 'maxProperties must limit the selection')
  expectThrow(assert, () => service.selectOptimizationTargets({hERG: 1}, 4), 'maxProperties above the paper limit must be rejected')
  expectThrow(assert, () => service.selectOptimizationTargets({hERG: -1}), 'negative failure counts must be rejected')
  assert.deepEqual(
    service.describeOptimizationTargets(['hERG', 'QED', 'LogP', 'SAScore']),
    ['decrease hERG', 'increase QED', 'increase LogP', 'decrease SAScore'],
    'known properties must get their paper direction',
  )
  expectThrow(assert, () => service.describeOptimizationTargets(['unknown']), 'unknown properties must not get invented directions')

  // 8. Native Agent loop preserved: the service may extend orchestration but may
  //    not register a replacement AgentFactory.
  await nativeAgentCheck(ctx, assert)
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assertBinding(assert, entryId, role)
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  const service = serviceOf(ctx, assert)

  let campaign
  let planned
  const result = await runTask({
    prompt: 'MADDIE integration task: continue the campaign and report the next orchestration action.',
    responses: ['Campaign acknowledged.'],
    before: (agent) => {
      campaign = service.createCampaign({actionBudget: 6, reserveActions: 2, targetCount: 2})
      service.attach(agent, campaign)
      planned = service.planNextAction(campaign)
      assert.equal(planned.kind, 'delegate', 'the attached campaign must start with a delegation')
      assert.equal(planned.worker, 'HitIdentifier', 'the first delegation must go to HitIdentifier')
      service.recordAction(campaign, planned)
      assert.equal(view(service, campaign).remainingActions, 5, 'attaching and recording must advance the real campaign')
    },
    after: async (agent, {requests, events}) => {
      assert.equal(requests.length, 1, 'the deterministic task must make exactly one model request')
      const systemText = requests[0].messages
        .filter((message) => message.role === 'system')
        .map((message) => textOf(message.content))
        .join('\n')
      assert.ok(systemText.includes(SECTION_MARKER), 'the orchestration service must inject its real system-prompt section')
      assert.match(systemText, /remaining actions:\s*5/i, 'the injected section must report the live remaining budget')
      assert.match(systemText, /next action:\s*process\s+HitIdentifier/i, 'the injected section must report the planned next action')

      assert.ok(events.some((event) => event.type === 'turn/start'), 'the real Agent turn must start')
      assert.ok(events.some((event) => event.type === 'turn/end'), 'the real Agent turn must end')
      const assistant = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(assistant, 'the real Agent turn must record an assistant message')
      assert.equal(textOf(assistant.data.message.content), 'Campaign acknowledged.', 'the deterministic model response must survive the native loop')

      // The service must accept the worker report and the prompt section must
      // reflect the updated S set, not a stale snapshot.
      service.applyReport(campaign, {
        worker: 'HitIdentifier',
        candidates: [{id: 'candidate-1', satisfiesProperties: true}],
        routes: [],
      })
      service.applyReport(campaign, {worker: 'Synthesizer', routes: [{id: 'candidate-1', synthesizable: true}]})
      const snap = view(service, campaign)
      assert.deepEqual(snap.p, ['candidate-1'], 'the service must update P from the worker report')
      assert.deepEqual(snap.s, ['candidate-1'], 'the service must update S from the route report')
      assert.equal(snap.actionsUsed, 1, 'the report must not change the consumed action count')

      const assembled = await agent.ctx.systemPrompt.assemble({})
      const section = assembled.sections.find((candidate) => candidate.name === SECTION_NAME)
      assert.ok(section, 'the attached Agent scope must own the "' + SECTION_NAME + '" section')
      assert.ok(section.text.includes(SECTION_MARKER), 'the attached section must keep its stable marker')
      assert.match(section.text, /S:\s*1/, 'the attached section must show the updated S count')
    },
  })

  assert.equal(result.requests.length, 1, 'runTask must return the real model requests')
  assert.ok(result.events.length > 0, 'runTask must return real Session events')
}