// Independent acceptance for the evaluationFeedback plugin: real DSH service + real Agent turn.
// No fake ctx, no imports from the plugin source, no external model calls.

function service(ctx) {
  return ctx.reflect.get('sparkEval')
}

/** Model-visible text: only messages[].content blocks of the chosen real request. */
function requestText(request) {
  const parts = []
  for (const message of request && Array.isArray(request.messages) ? request.messages : []) {
    const blocks = Array.isArray(message.content) ? message.content : []
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (typeof block.text === 'string') parts.push(block.text)
      if (block.type === 'tool-result' && block.content) {
        for (const inner of Array.isArray(block.content) ? block.content : [block.content]) {
          if (inner && typeof inner.text === 'string') parts.push(inner.text)
        }
      }
    }
  }
  return parts.join('\n')
}

/** Runtime profile: the installed plugin's service must be readable and deterministic. */
export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'evaluationFeedback', 'this Entry must be checked in its declared role')
  const svc = service(ctx)
  assert.ok(svc && typeof svc === 'object', 'sparkEval service is missing from the real registry')
  for (const method of ['snapshot', 'listSessions', 'verifyParametersNonAgent', 'applyAgentReview', 'decorrelateByPearson', 'decorrelateByJaccard', 'benjaminiHochberg', 'benjaminiHochbergByEndpoint', 'detectBatchEffects', 'temporalFilters', 'chainAggressiveness', 'codeFeedbackDecision']) {
    assert.equal(typeof svc[method], 'function', 'sparkEval.' + method + ' must be callable')
  }

  // Existing public state surface: an unseen session has no fabricated record.
  assert.equal(svc.snapshot('session-that-never-existed'), null, 'unknown session must not have a fabricated snapshot')

  // Non-agent verification boundary through the live service: the paper excludes >80% zero/NA,
  // so exactly 0.80 must stay verified while 0.81 must be excluded.
  const boundary = svc.verifyParametersNonAgent({
    exact: [0, 0, 0, 0, 1],
    na: [null, null, undefined, '', 1],
    over: [0, 0, 0, 0, 1, 0],
    clean: [1, 2, 3, 4, 5],
  })
  assert.ok(boundary.verified.includes('exact'), 'exactly 80% zero/NA must not be excluded (rule is >80%)')
  assert.ok(boundary.verified.includes('na'), 'exactly 80% NA must not be excluded')
  assert.ok(boundary.excluded.some(e => e.parameter === 'over'), 'more than 80% zero/NA must be excluded')
  assert.deepEqual(boundary.verified.slice().sort(), ['clean', 'exact', 'na'])

  // Agent review merges as structured records, and bad input is rejected rather than ignored.
  const merged = svc.applyAgentReview(boundary, [{parameter: 'clean', reason: 'non-normalized'}])
  assert.ok(merged.excluded.some(e => e.parameter === 'clean' && e.reason === 'non-normalized'))
  assert.ok(!merged.verified.includes('clean'))
  assert.throws(() => svc.verifyParametersNonAgent(null), TypeError)

  // Determinism: identical input yields identical output.
  assert.deepEqual(svc.verifyParametersNonAgent({a: [1, 0, 2]}), svc.verifyParametersNonAgent({a: [1, 0, 2]}))
}

/** Fresh real Profile: one deterministic Agent turn must produce readable event-derived feedback. */
export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'evaluationFeedback')
  const svc = service(ctx)
  assert.ok(svc && typeof svc.snapshot === 'function', 'sparkEval service must be loaded in the integration profile')

  const failed = {tool: 'bash', arguments: {command: 'exit 7', description: 'deliberately failing command'}}
  const distinct = {tool: 'bash', arguments: {command: 'printf ok-distinct', description: 'a different command'}}

  const result = await runTask({
    prompt: 'Run the two diagnostics, then stop.',
    responses: [failed, {...failed}, distinct, '完成：已记录失败与重复调用。'],
    before(agent) {
      // Orientation on the real tool contract before fixing responses.
      const raw = ctx.tools.definitions(agent)
      const defs = Array.isArray(raw) ? raw : Object.values(raw || {})
      const bash = defs.find(d => d && (d.name === 'bash' || (d.function && d.function.name === 'bash')))
      assert.ok(bash, 'real tool catalogue must expose bash')
      const params = bash.parameters || bash.inputSchema || (bash.function && bash.function.parameters)
      assert.ok(params && Array.isArray(params.required), 'bash definition must declare required parameters')
      assert.ok(params.required.includes('command') && params.required.includes('description'), 'native bash requires both command and description')

      // The feedback surface starts empty for this brand-new real session.
      const before = svc.snapshot(agent.id)
      assert.ok(before === null || before.events === 0, 'new session must not start with fabricated evaluation state')
    },
    after(agent, {requests, events}) {
      const snap = svc.snapshot(agent.id)
      assert.ok(snap, 'session must be observable through the real sparkEval service')
      assert.ok(svc.listSessions().includes(agent.id), 'session id must be listable from the service')

      // Independent count from the real event stream.
      const calls = events.filter(e => e.type === 'tool/call')
      assert.equal(calls.length, 3, 'the turn must really issue three tool calls')
      assert.equal(snap.events, events.length, 'the service must observe every committed session event')
      assert.equal(snap.toolCalls, 3, 'tool calls must be counted from real events')

      // Exactly one repetition: the identical pair; the third call differs only by arguments.
      assert.equal(snap.repeatedToolCalls, 1, 'only the identical (name+arguments) repeat may be counted')

      // Two failing commands (nonzero exit) must be recognised as tool failures.
      assert.equal(snap.toolFailures, 2, 'both nonzero-exit commands must be accumulated as failures')

      // The failing result is genuinely model-visible and uses the native "[exit code: N]" contract.
      const failResults = events.filter(e => e.type === 'tool/result' && /exit code[:\s]+7/i.test(JSON.stringify(e.data && e.data.message && e.data.message.content)))
      assert.equal(failResults.length, 2, 'two real tool results must carry [exit code: 7]')
      const lastText = requestText(requests[requests.length - 1])
      assert.match(lastText, /exit code[:\s]+7/i, 'the failure output must reach the next real model request verbatim')
      assert.match(lastText, /ok-distinct/, 'the successful command output must also reach the model')

      // The declared feedback surface is readable and derived from this session only.
      assert.ok(Array.isArray(snap.feedback), 'feedback records must be exposed as a readable list')
      assert.equal(snap.turnStarts, 1, 'one real turn must be observed')
      assert.equal(snap.turnEnds, 1, 'the turn end must be observed')
    },
  })

  assert.ok(result.requests.length >= 2, 'tool results must drive further real model requests')
}