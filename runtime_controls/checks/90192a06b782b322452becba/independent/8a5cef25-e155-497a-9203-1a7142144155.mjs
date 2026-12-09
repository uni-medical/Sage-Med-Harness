// LOCKED: false
/**
 * Independent acceptance for the MedAgents versioned shared working memory Entry.
 *
 * Paper basis (MedAgents, ACL 2024 Findings, Algorithm 1): the collaborative
 * consultation keeps R_cur (current report), Mods (modification opinions of the
 * current round), ntry (round counter) and nocon_flag (consensus flag), revises
 * R_cur from the modification opinions, and replays the *latest* report each
 * round until consensus or the attempt bound t. This Entry is the context-memory
 * half of that state machine, declared as a DSH system-prompt extension: it must
 * expose those transitions and make the current report version visible to every
 * real prompt assembly for the owning Agent (DSH passes `{agent, scope}` to
 * SystemPrompt.assemble; `assembleContext.session` is not a DSH field).
 *
 * The checks below use only the real host services obtained through ctx. No
 * plugin internals are imported, no fake ctx is built, and no model is called.
 */
const SERVICE_KEY = 'medagentsVersionedReportMemoryService'

function textOfMessages(messages) {
  const parts = []
  for (const message of messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

function textOfAssembly(assembly) {
  const parts = []
  for (const section of assembly?.sections ?? []) parts.push(String(section?.text ?? ''))
  for (const context of assembly?.contexts ?? []) parts.push(String(context?.text ?? ''))
  return parts.join('\n')
}

function countOf(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) return count
    count += 1
    from = at + needle.length
  }
}

function throws(fn) {
  try {
    fn()
    return null
  } catch (error) {
    return error
  }
}



function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_KEY)
  assert.ok(service && typeof service === 'object', `plugin must provide the declared service "${SERVICE_KEY}" through ctx.reflect`)
  for (const name of ['create', 'get', 'recordRound', 'applyRevision', 'shouldContinue', 'finalReport', 'reportAtVersion', 'clear']) {
    assert.equal(typeof service[name], 'function', `service.${name} must be callable`)
  }
  return service
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory')
  const service = requireService(ctx, assert)
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'real SystemPrompt service is required')

  // 真实原生 Agent 是 DSH 提示装配的真实主体：preStep 以 {agent, scope: agent} 装配。
  const handle = await ctx.agents.create({ sessionId: globalThis.crypto.randomUUID(), meta: { cwd: process.cwd() } })
  const agent = handle.agent
  let otherHandle
  try {
    assert.ok(agent?.session?.id, 'native Agent must own a real session')
    const session = agent.session
    const assemble = async () => textOfAssembly(await ctx.systemPrompt.assemble({ agent, scope: agent }))

    const beforeAnyState = await assemble()
    assert.equal(countOf(beforeAnyState, 'R0-初始报告-儿科-VSD'), 0, 'no consultation state must inject no report')

    // ---- R0 / ntry=0 / nocon_flag=false ----
    const created = service.create(session, 'R0-初始报告-儿科-VSD-考虑室间隔缺损')
    assert.equal(created.version, 0, 'initial report is v0')
    assert.equal(created.attempt, 0, 'initial report has no consultation round')
    assert.equal(created.consensus, false, 'initial report is not unanimous')
    assert.equal(service.shouldContinue(session), true, 'consultation must continue after initialisation')

    const atV0 = await assemble()
    assert.equal(countOf(atV0, 'R0-初始报告-儿科-VSD'), 1, 'real Agent prompt must contain the current report exactly once, not zero or twice')

    // ---- first round: one "no" keeps nocon_flag false and records Mods ----
    const round1 = service.recordRound(session, [
      { expert: 'cardiology', vote: 'yes' },
      { expert: 'pulmonology', vote: 'no', modification: 'MOD-第一轮-补充肺动脉高压风险' },
    ])
    assert.equal(round1.attempt, 1, 'ntry increments once per round')
    assert.equal(round1.consensus, false, 'a single no vote keeps nocon_flag false')
    assert.equal(round1.stopped, false, 'consultation stays open below the attempt bound')
    assert.equal(service.shouldContinue(session), true, 'shouldContinue must follow nocon_flag and ntry < t')

    const atRound1 = await assemble()
    assert.equal(countOf(atRound1, 'MOD-第一轮-补充肺动脉高压风险'), 1, 'pending modification opinions must be visible in the round context exactly once')
    assert.ok(atRound1.includes('R0-初始报告-儿科-VSD'), 'current report must still be injected while a round is pending')

    // ---- revision becomes the new R_cur ----
    const revised = service.applyRevision(session, 'R1-修订报告-儿科-VSD-补充肺动脉高压风险与随访')
    assert.equal(revised.version, 1, 'revision increments the report version')
    assert.equal(revised.currentReport, 'R1-修订报告-儿科-VSD-补充肺动脉高压风险与随访')
    assert.equal(service.reportAtVersion(session, 0), 'R0-初始报告-儿科-VSD-考虑室间隔缺损', 'v0 must remain retrievable')
    assert.equal(service.reportAtVersion(session, 1), 'R1-修订报告-儿科-VSD-补充肺动脉高压风险与随访')

    const atV1 = await assemble()
    assert.equal(countOf(atV1, 'R1-修订报告-儿科-VSD'), 1, 'revised report must replace the old one in the next assembly exactly once')
    assert.equal(countOf(atV1, 'R0-初始报告-儿科-VSD'), 0, 'stale report must not remain in the prompt')

    // ---- unanimous round stops the consultation ----
    const round2 = service.recordRound(session, [
      { expert: 'cardiology', vote: 'yes' },
      { expert: 'pulmonology', vote: 'yes' },
    ])
    assert.equal(round2.attempt, 2)
    assert.equal(round2.consensus, true, 'all-yes round sets nocon_flag to consensus')
    assert.equal(round2.stopped, true, 'consensus stops the consultation')
    assert.equal(round2.stopReason, 'consensus')
    assert.equal(service.shouldContinue(session), false, 'shouldContinue must be false after consensus')
    const final = service.finalReport(session)
    assert.equal(final.report, 'R1-修订报告-儿科-VSD-补充肺动脉高压风险与随访')
    assert.equal(final.version, 1)
    assert.equal(final.attempts, 2)
    assert.equal(final.consensus, true)

    // ---- negative / boundary paths ----
    const stoppedAgain = throws(() => service.recordRound(session, [{ expert: 'cardiology', vote: 'no' }]))
    assert.ok(stoppedAgain, 'recording a further round after consensus must fail')
    const reviseStopped = throws(() => service.applyRevision(session, 'R2-不应写入'))
    assert.ok(reviseStopped, 'revising a stopped consultation must fail')
    const unbound = throws(() => service.recordRound({ id: 'session-without-state' }, [{ expert: 'x', vote: 'yes' }]))
    assert.ok(unbound, 'recording against a session without state must fail')
    const needVoteSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
    service.create(needVoteSession, 'R0-边界')
    const needVote = throws(() => service.applyRevision(needVoteSession, 'R1-不应写入'))
    assert.ok(needVote, 'revision without a preceding vote round must fail')
    const emptyReport = throws(() => service.create(ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } }), ''))
    assert.ok(emptyReport, 'an empty initial report must be rejected')

    // ---- attempt bound t: a non-consensus round at t stops with max-attempts ----
    const boundedSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
    service.create(boundedSession, 'R0-上限边界', { maxAttempts: 1 })
    const bounded = service.recordRound(boundedSession, [{ expert: 'surgery', vote: 'no', modification: 'MOD-上限' }])
    assert.equal(bounded.attempt, 1)
    assert.equal(bounded.stopped, true, 'a no vote at the attempt bound must stop the loop')
    assert.equal(bounded.stopReason, 'max-attempts')
    assert.equal(service.shouldContinue(boundedSession), false, 'shouldContinue must be false at the attempt bound')

    // ---- session isolation: another real Agent and another session never see this state ----
    otherHandle = await ctx.agents.create({ sessionId: globalThis.crypto.randomUUID(), meta: { cwd: process.cwd() } })
    const otherText = textOfAssembly(await ctx.systemPrompt.assemble({ agent: otherHandle.agent, scope: otherHandle.agent }))
    assert.equal(countOf(otherText, 'R1-修订报告-儿科-VSD'), 0, 'consultation state must be scoped to its own Agent session')

    const otherState = service.create(ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } }), 'R0-其他会话')
    assert.ok(otherState.id)
    assert.equal(countOf(await assemble(), 'R0-其他会话'), 0, 'a different session state must not leak into this Agent prompt')

    // ---- clear removes the injected memory ----
    assert.equal(service.clear(session), true, 'clear must report the removed binding')
    const clearedText = await assemble()
    assert.equal(countOf(clearedText, 'R1-修订报告-儿科-VSD'), 0, 'cleared consultation memory must disappear from the prompt')
  } finally {
    if (otherHandle) await otherHandle.dispose()
    await handle.dispose()
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory')
  const service = requireService(ctx, assert)

  const R0 = 'R0-集成-初始报告-三月龄室间隔缺损'
  const R1 = 'R1-集成-修订报告-三月龄室间隔缺损-补充随访'
  const MOD = 'MOD-集成-心内科意见-补充肺动脉高压风险'
  const ask = '读取当前共享咨询记忆：若存在当前报告，请逐字引用其版本标记；若不存在，回答 NO-SHARED-REPORT。'

  // Phase A — real Agent turn with no consultation state: no phantom report.
  const baseline = await runTask({
    prompt: ask,
    responses: ['NO-SHARED-REPORT'],
    before(agent) {
      assert.equal(service.get(agent.session), null, 'a fresh real Agent session must start without consultation state')
      assert.equal(service.shouldContinue(agent.session), false, 'no state means no pending consultation round')
    },
    after(agent, { requests }) {
      assert.ok(requests.length > 0, 'real Agent turn must issue a model request')
      const visible = textOfMessages(requests[0].messages)
      assert.equal(countOf(visible, 'R0-集成'), 0, 'without state the plugin must not inject any report')
      assert.equal(service.get(agent.session), null, 'the negative turn must not fabricate consultation state')
    },
  })
  assert.ok(baseline.requests.length >= 1, 'real Agent turn must issue a model request')

  // Phase B — initial report plus a pending modification round is what the model sees.
  const v0 = await runTask({
    prompt: ask,
    responses: ['当前报告版本标记为 R0-集成-初始报告-三月龄室间隔缺损。'],
    before(agent) {
      const state = service.create(agent.session, R0)
      assert.equal(state.version, 0, 'task state starts at v0')
      assert.equal(state.consensus, false, 'task state starts without consensus')
      const round = service.recordRound(agent.session, [
        { expert: 'cardiology', vote: 'no', modification: MOD },
      ])
      assert.equal(round.attempt, 1, 'one real consultation round is recorded')
      assert.equal(round.consensus, false, 'the no vote keeps the consultation open')
    },
    after(agent) {
      const state = service.get(agent.session)
      assert.equal(state?.version, 0, 'pending round keeps the report at v0')
      assert.equal(state?.attempt, 1, 'recorded round is visible in real host state')
      assert.equal(service.shouldContinue(agent.session), true, 'the consultation is still open')
    },
  })
  assert.ok(v0.requests.length >= 1, 'real Agent turn must issue a model request')
  const body0 = textOfMessages(v0.requests[0].messages)
  assert.equal(countOf(body0, R0), 1, 'model-visible request must carry the current report exactly once (single request body, not history or metadata)')
  assert.equal(countOf(body0, MOD), 1, 'model-visible request must carry the current modification opinions exactly once')

  // Phase C — after the revision the same mechanism must show R1 and drop R0.
  const v1 = await runTask({
    prompt: ask,
    responses: ['当前报告版本标记为 R1-集成-修订报告-三月龄室间隔缺损-补充随访。'],
    before(agent) {
      service.create(agent.session, R0)
      service.recordRound(agent.session, [{ expert: 'cardiology', vote: 'no', modification: MOD }])
      const revised = service.applyRevision(agent.session, R1)
      assert.equal(revised.version, 1, 'revision advances the shared memory version')
      assert.equal(service.reportAtVersion(agent.session, 0), R0, 'previous version stays addressable')
      assert.equal(service.finalReport(agent.session).report, R1, 'final report is the revised report')
    },
    after(agent, { requests, events }) {
      assert.ok(events.some(event => event.type === 'turn/start') && events.some(event => event.type === 'turn/end'), 'the task must be a complete real Agent turn')
      const visible = textOfMessages(requests[0].messages)
      assert.equal(countOf(visible, R1), 1, 'model-visible request must carry the revised report exactly once')
      assert.equal(countOf(visible, R0), 0, 'the stale report must be replaced in the next round')
      assert.equal(service.get(agent.session)?.version, 1, 'host state keeps the revised version after the turn')
    },
  })
  assert.ok(v1.requests.length >= 1, 'real Agent turn must issue a model request')
}