// LOCKED: false
/**
 * Independent acceptance for the GenoMAS permission-governance Entry (role: permissions).
 *
 * Paper basis:
 *  - Appendix C.3: directed agent topology; Domain Expert cannot address the Statistician,
 *    Statistician cannot address the Domain Expert, Code Reviewer cannot address the Domain Expert;
 *    every programming agent may address itself (self-planning), so 6/4/4/3/4/3 out-edges.
 *  - Appendix C.4: FIFO queue; the environment validates receivers against the topology and only
 *    authorized messages are delivered.
 *  - Appendix C.6: agent-level and global timeout; on expiry the queue is cleared and the partial
 *    results accumulated so far are returned.
 *  - Appendix E.3: predefined fallback action sequence when planning output cannot be parsed.
 *
 * These checks only use services published by the real, installed plugin in the running host.
 * No source-directory import, no copied self-test, no fake context.
 */

const SERVICE_NAME = 'genoMAS-permissions:router'

/** Read the model-visible text blocks of one request without walking the whole object. */
function requestTexts(request) {
  const out = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') {
      out.push(content)
      continue
    }
    for (const block of Array.isArray(content) ? content : []) {
      if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
    }
  }
  return out
}

/** Text blocks of the first assistant/message event (body lives in data.message.content). */
function assistantTexts(events) {
  const out = []
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue
    for (const block of event?.data?.message?.content ?? []) {
      if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
    }
  }
  return out
}

function userTexts(events) {
  const out = []
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    for (const block of event?.data?.content ?? []) {
      if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
    }
  }
  return out
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'runtimeCheck needs a real DSH context')
  assert.equal(role, 'permissions', 'entry must be accepted under the permissions role')
  assert.ok(entryId === undefined || typeof entryId === 'string')

  const router = ctx.reflect.get(SERVICE_NAME)
  assert.ok(
    router && typeof router === 'object',
    `real host did not publish service ${SERVICE_NAME}; the installed plugin did not load or did not register its namespaced router`,
  )
  for (const method of ['canCommunicate', 'validateMessage', 'enqueue', 'startAgent', 'checkTimeouts', 'drain', 'selectFallback', 'snapshot', 'getTopology']) {
    assert.equal(typeof router[method], 'function', `router must expose ${method}()`)
  }

  // ---- 1. Declared topology (paper Appendix C.3), read from the live instance ----
  const topology = router.getTopology()
  const expectedEdges = {
    'PI Agent': 6,
    'GEO Agent': 4,
    'TCGA Agent': 4,
    'Statistician Agent': 3,
    'Code Reviewer': 4,
    'Domain Expert': 3,
  }
  const roles = Object.keys(topology)
  assert.equal(roles.length, 6, `topology must declare the six paper roles, got ${JSON.stringify(roles)}`)
  for (const [roleName, edgeCount] of Object.entries(expectedEdges)) {
    assert.ok(Array.isArray(topology[roleName]), `topology must declare out-edges for ${roleName}`)
    const unique = new Set(topology[roleName])
    assert.equal(unique.size, topology[roleName].length, `${roleName} out-edges must not repeat a target`)
    assert.equal(unique.size, edgeCount, `${roleName} must declare ${edgeCount} out-edges, got ${unique.size}`)
  }

  // Authorized and forbidden edges of the paper's asymmetric advisory topologies.
  const allowedPairs = [
    ['PI Agent', 'Statistician Agent'],
    ['PI Agent', 'Domain Expert'],
    ['GEO Agent', 'Domain Expert'],
    ['GEO Agent', 'Code Reviewer'],
    ['Domain Expert', 'GEO Agent'],
    ['Code Reviewer', 'Statistician Agent'],
    ['Statistician Agent', 'Code Reviewer'],
  ]
  const forbiddenPairs = [
    ['Domain Expert', 'Statistician Agent'],
    ['Statistician Agent', 'Domain Expert'],
    ['Domain Expert', 'Code Reviewer'],
    ['Code Reviewer', 'Domain Expert'],
  ]
  for (const [sender, receiver] of allowedPairs) {
    assert.equal(router.canCommunicate(sender, receiver), true, `paper topology permits ${sender} -> ${receiver}`)
    const verdict = router.validateMessage({ sender, receiver, type: 'TASK_REQUEST', content: 'x' })
    assert.equal(verdict.ok, true, `validateMessage must accept the authorized edge ${sender} -> ${receiver}`)
  }
  for (const [sender, receiver] of forbiddenPairs) {
    assert.equal(router.canCommunicate(sender, receiver), false, `paper topology forbids ${sender} -> ${receiver}`)
    const verdict = router.validateMessage({ sender, receiver, type: 'TASK_REQUEST', content: 'x' })
    assert.equal(verdict.ok, false, `validateMessage must reject the unauthorized edge ${sender} -> ${receiver}`)
    assert.match(String(verdict.reason), /forbid/i, `rejection of ${sender} -> ${receiver} must name the topology violation, got ${verdict.reason}`)
  }

  // Self-messages back the self-planning pattern (C.5); unknown roles are refused.
  for (const selfRole of ['GEO Agent', 'TCGA Agent', 'Statistician Agent', 'PI Agent']) {
    assert.equal(router.canCommunicate(selfRole, selfRole), true, `${selfRole} must be able to address itself for self-planning`)
    assert.equal(router.validateMessage({ sender: selfRole, receiver: selfRole, type: 'PLANNING_REQUEST', content: 'next' }).ok, true)
  }
  assert.equal(router.canCommunicate('Ghost Agent', 'PI Agent'), false, 'unknown sender must be refused')
  assert.equal(router.canCommunicate('PI Agent', 'Ghost Agent'), false, 'unknown receiver must be refused')
  const missingType = router.validateMessage({ sender: 'PI Agent', receiver: 'GEO Agent' })
  assert.equal(missingType.ok, false, 'a message without type must be refused')
  assert.equal(router.validateMessage(null).ok, false, 'a non-object message must be refused')

  // ---- 2. Dispatch: authorized messages queue FIFO, forbidden ones never enter ----
  const acceptedFirst = router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST', content: 'preprocess GSE77627' })
  assert.equal(acceptedFirst.accepted, true, 'authorized outbound message must be accepted')
  assert.equal(acceptedFirst.pending, 1, 'pending count must reflect exactly one accepted message')
  const acceptedSecond = router.enqueue({ sender: 'GEO Agent', receiver: 'Code Reviewer', type: 'CODE_REVIEW_REQUEST', content: 'review snippet' })
  assert.equal(acceptedSecond.accepted, true, 'authorized review request must be accepted')
  assert.equal(acceptedSecond.pending, 2, 'pending count must reflect exactly two accepted messages')
  const refused = router.enqueue({ sender: 'Domain Expert', receiver: 'Statistician Agent', type: 'CODE_WRITING_REQUEST', content: 'regression' })
  assert.equal(refused.accepted, false, 'unauthorized message must never be queued')
  assert.equal(router.snapshot().pending, 2, 'a refused message must not change the queue')

  const drained = router.drain(Date.now())
  assert.equal(drained.timedOut, false, 'no budget may elapse during an immediate drain')
  assert.equal(drained.delivered.length, 2, 'drain must deliver exactly the two queued messages')
  assert.deepEqual(
    drained.delivered.map(m => `${m.sender}->${m.receiver}:${m.type}`),
    ['PI Agent->GEO Agent:TASK_REQUEST', 'GEO Agent->Code Reviewer:CODE_REVIEW_REQUEST'],
    'drain must preserve FIFO order',
  )
  assert.equal(drained.results.length, 2, 'each delivered message must be recorded once')
  assert.equal(router.snapshot().pending, 0, 'queue must be empty after drain')
  const secondDrain = router.drain(Date.now())
  assert.equal(secondDrain.delivered.length, 0, 'an emptied queue must deliver nothing')
  assert.equal(secondDrain.results.length, 2, 'recorded results must not be duplicated by a second drain')

  // ---- 3. Deterministic fallback when planning output cannot be parsed (E.3) ----
  const fallbackA = router.selectFallback(undefined)
  const fallbackB = router.selectFallback('%%% not a parseable action %%%')
  assert.equal(typeof fallbackA, 'string', 'fallback must resolve to an action name')
  assert.ok(fallbackA.length > 0, 'fallback action must not be empty')
  assert.equal(fallbackA, fallbackB, 'unparseable planning output must always resolve to the same deterministic action')
  assert.equal(router.selectFallback(fallbackA), fallbackA, 'a selected fallback action must be a real member of its own sequence')

  // ---- 4. Two-level timeout: live budget, queue cleared, partial results preserved (C.6) ----
  // Deliberately last: an expired router refuses further enqueue.
  const startedAt = Date.now()
  router.startAgent('GEO Agent', startedAt)
  const queuedBeforeTimeout = router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST', content: 'late task' })
  assert.equal(queuedBeforeTimeout.accepted, true, 'a message queued before expiry must be accepted')
  const pendingBeforeTimeout = router.snapshot().pending
  assert.equal(pendingBeforeTimeout, 1, 'exactly one message may be pending before expiry')

  const expiry = router.checkTimeouts(startedAt + 10 * 24 * 60 * 60 * 1000)
  assert.equal(
    expiry.timedOut,
    true,
    'the declared two-level timeout budget must be enforceable in the installed configuration; a checkpoint ten days after startAgent still reported timedOut=false, so the budget is inert',
  )
  assert.equal(typeof expiry.reason, 'string', 'an expiry must report which budget was exceeded')
  assert.ok(expiry.reason.length > 0, 'an expiry must name a reason')
  assert.equal(router.snapshot().pending, 0, 'expiry must clear the pending queue')
  assert.ok(expiry.results.length >= 1, 'expiry must return the partial results accumulated so far (two messages were drained earlier)')
  const afterTimeout = router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST', content: 'after expiry' })
  assert.equal(afterTimeout.accepted, false, 'a router past its budget must refuse new messages')
  assert.match(String(afterTimeout.reason), /time/i, `refusal after expiry must mention the timeout, got ${afterTimeout.reason}`)
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'integrationCheck needs a real DSH context')
  assert.equal(role, 'permissions', 'entry must be accepted under the permissions role')
  assert.ok(entryId === undefined || typeof entryId === 'string')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask driver')

  const router = ctx.reflect.get(SERVICE_NAME)
  assert.ok(router && typeof router.enqueue === 'function', `real host did not publish service ${SERVICE_NAME}; no routing decision can drive a real Agent turn`)
  const topology = router.getTopology()
  assert.ok(topology && typeof topology === 'object' && Object.keys(topology).length > 0, 'live topology must be readable')

  // ---- Phase 1: an unauthorized edge must not reach the real session; the authorized one must ----
  const prompt = '请把 GSE77627 的预处理任务派发给 GEO Agent，并等待其返回。'
  const response = '已投递预处理请求（PI Agent -> GEO Agent）。'
  const phase1 = {}
  const result1 = await runTask({
    prompt,
    responses: [response],
    before(agent) {
      assert.ok(agent, 'runTask must supply a real Agent handle')
      phase1.deniedVerdict = router.validateMessage({ sender: 'Domain Expert', receiver: 'Statistician Agent', type: 'TASK_REQUEST', content: '做回归' })
      phase1.deniedEnqueue = router.enqueue({ sender: 'Domain Expert', receiver: 'Statistician Agent', type: 'TASK_REQUEST', content: '做回归' })
      phase1.allowedEnqueue = router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST', content: prompt })
      phase1.pendingAfterEnqueue = router.snapshot().pending
    },
    after(agent, { events }) {
      phase1.userEvents = userTexts(events)
      phase1.assistantEvents = assistantTexts(events)
    },
  })

  assert.equal(phase1.deniedVerdict?.ok, false, 'Domain Expert -> Statistician Agent must be denied inside a real Agent turn')
  assert.equal(phase1.deniedEnqueue?.accepted, false, 'the denied edge must never be queued during the real turn')
  assert.equal(phase1.allowedEnqueue?.accepted, true, 'the authorized PI Agent -> GEO Agent edge must be queued during the real turn')
  assert.equal(phase1.pendingAfterEnqueue, 1, 'exactly one authorized message may be pending after the denied attempt')

  // The mechanism must decide the recipient set of the dispatched task, cross-checked against
  // the live topology rather than against a hard-coded expectation.
  const dispatched = router.drain(Date.now())
  assert.equal(dispatched.delivered.length, phase1.pendingAfterEnqueue, 'delivered count must equal the independently counted pending count')
  assert.equal(dispatched.delivered[0]?.receiver, 'GEO Agent', 'the authorized dispatch must reach the declared receiver')
  assert.ok(topology[dispatched.delivered[0].sender].includes(dispatched.delivered[0].receiver), 'delivered edge must belong to the live topology')
  assert.equal(dispatched.results.length, 1, 'exactly one delivery may be recorded for one accepted message')

  // The real turn must have consumed the authorized task: the request body carries it and the
  // persisted user message is the routed task, not a fabricated event.
  assert.ok(result1.requests.length >= 1, 'a real model request must be made')
  assert.ok(
    requestTexts(result1.requests[0]).some(text => text.includes('GEO Agent')),
    'the routed task must be visible in the first real model request',
  )
  assert.ok(phase1.userEvents.some(text => text.includes('GEO Agent')), 'the real session must persist the routed task as a user/message')
  assert.ok(phase1.assistantEvents.some(text => text.includes('PI Agent')), 'the real assistant reply must be persisted')

  // ---- Phase 2: expiry of the budget must terminate delivery of the real turn's follow-up ----
  const followUpPrompt = '预处理已排期，请继续统计步骤。'
  const phase2 = {}
  const startedAt = Date.now()
  const result2 = await runTask({
    prompt: followUpPrompt,
    responses: ['下一步：PLANNING_REQUEST（Statistician Agent -> Statistician Agent）。'],
    before(agent) {
      assert.ok(agent, 'runTask must supply a real Agent handle')
      router.startAgent('GEO Agent', startedAt)
      const queued = router.enqueue({ sender: 'PI Agent', receiver: 'GEO Agent', type: 'TASK_REQUEST', content: followUpPrompt })
      assert.equal(queued.accepted, true, 'a task queued before expiry must be accepted')
      phase2.pendingBeforeExpiry = router.snapshot().pending
      phase2.resultsBeforeExpiry = router.snapshot().results.length
      phase2.expiry = router.checkTimeouts(startedAt + 10 * 24 * 60 * 60 * 1000)
    },
    after(agent, { events }) {
      // The follow-up the model produced may only be delivered if the permission layer still
      // allows it; after expiry the router must refuse it.
      const produced = assistantTexts(events)
      phase2.followUpEnqueue = router.enqueue({
        sender: 'Statistician Agent',
        receiver: 'Statistician Agent',
        type: 'PLANNING_REQUEST',
        content: produced.join('\n').slice(0, 80),
      })
    },
  })

  assert.ok(result2.requests.length >= 1, 'the follow-up turn must make a real model request')
  assert.ok(phase2.followUpEnqueue !== undefined, 'the follow-up turn must complete so its produced message can be offered for delivery')
  assert.ok(requestTexts(result2.requests[0]).some(text => text.includes('统计步骤')), 'the follow-up prompt must be visible to the model')
  assert.equal(phase2.expiry?.timedOut, true, 'the timeout budget must expire for the running agent and end message delivery')
  assert.equal(router.snapshot().pending, 0, 'expiry must clear the queue during the real turn')
  assert.ok(phase2.resultsBeforeExpiry >= 1, 'partial results must exist before expiry')
  assert.equal(phase2.expiry.results.length, phase2.resultsBeforeExpiry, 'expiry must return exactly the partial results accumulated so far')
  assert.equal(phase2.followUpEnqueue?.accepted, false, 'after expiry the real turn\'s follow-up must be refused rather than delivered')
  assert.match(String(phase2.followUpEnqueue?.reason), /time/i, 'the refusal must attribute the termination to the expired budget')
}