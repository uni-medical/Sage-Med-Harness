// Independent acceptance checks for the DRUGSAGE orchestration Entry.
//
// This check is written against the real DSH 0.2.2 host contracts, not against
// the old implementation.  In particular:
//   * the harness role is the bare string from the manifest (`role ===
//     'orchestration'`); it is NOT an object with `.role` / `.replaces`;
//   * a factory must publish a real Agent in `ctx.agents`, and dispose must
//     unregister it;
//   * the plugin must execute model-proposed edits through the real bash tool;
//   * a replacement native loop must append `request/header` before every
//     model request and must embed the source stream in `assistant/message`.
//
// The check keeps the old frozen check's behavioral cases (budget, malformed
// response, duplicate edit, failed sandbox run, best verified solution, B=0
// routing) and adds the native-session replay contract.  Assertions are
// collected so one failing expectation does not hide later evidence; the check
// still fails as a whole when any expectation fails.

const PLAN_PREFIX = 'DRUGSAGE_PLAN '

const textOfMessage = (message) => {
  if (typeof message?.content === 'string') return message.content
  if (!Array.isArray(message?.content)) return ''
  return message.content.map((block) => (block?.type === 'text' ? block.text ?? '' : '')).join('')
}

const blockText = (block, out) => {
  if (!block) return
  if (typeof block === 'string') return void out.push(block)
  if (typeof block.text === 'string') out.push(block.text)
  if (Array.isArray(block.content)) for (const inner of block.content) blockText(inner, out)
  if (block.result && Array.isArray(block.result.content)) for (const inner of block.result.content) blockText(inner, out)
}

const messageText = (message) => {
  const out = []
  if (typeof message?.content === 'string') out.push(message.content)
  else if (Array.isArray(message?.content)) for (const block of message.content) blockText(block, out)
  return out.join('\n')
}

const planText = (request) => {
  let found = null
  for (const message of request?.messages ?? []) {
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block && typeof block.text === 'string' && block.text.trim().startsWith(PLAN_PREFIX)) {
        found = block.text.trim().slice(PLAN_PREFIX.length)
      }
    }
  }
  return found
}

const parsePlan = (assert, request, label) => {
  const text = planText(request)
  assert(typeof text === 'string' && text.length > 0, label + ' must expose the DRUGSAGE control plan to the next model request')
  let plan
  try {
    plan = JSON.parse(text)
  } catch (error) {
    assert.fail(label + ' control plan is not JSON: ' + text)
  }
  assert(plan && typeof plan === 'object' && !Array.isArray(plan), label + ' control plan must be an object')
  return plan
}

const eventsOf = (events, type) => events.filter((event) => event?.type === type)

const toolCalls = (events) => eventsOf(events, 'tool/call').map((event) => {
  let args = {}
  try { args = JSON.parse(event.data.arguments) } catch { /* retain empty args */ }
  return { name: event.data.name, args, raw: event.data.arguments }
})

const assistantTexts = (events) => eventsOf(events, 'assistant/message')
  .map((event) => (Array.isArray(event.data?.message?.content) ? event.data.message.content : []))
  .map((content) => {
    const out = []
    for (const block of content) blockText(block, out)
    return out.join('\n')
  })

const taskInput = (fields) => Object.entries(fields).map(([key, value]) => key + ': ' + value).join('\n')

const timeout = (ms, message) => new Promise((_, reject) => {
  setTimeout(() => reject(new Error(message)), ms)
})

const addFailure = (failures, label, error) => {
  failures.push(label + ': ' + String(error?.message ?? error))
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  const failures = []
  const expect = (label, fn) => {
    try { fn() } catch (error) { addFailure(failures, label, error) }
  }

  expect('runtime check needs the live Entry id', () => assert.equal(typeof entryId, 'string'))
  // DSH 0.2.2 passes the manifest role as a bare string.  The old frozen check
  // read `role.role`; accepting that shape would hide a real host-interface
  // mismatch, so this check deliberately uses the bare string.
  expect('Entry role must be the bare host string "orchestration"', () => {
    assert.equal(typeof role, 'string', 'role must be the manifest string, got ' + typeof role)
    assert.equal(role, 'orchestration', 'Entry role must be orchestration')
  })
  expect('the native ReAct loop service must stay unmounted', () => {
    assert.equal(ctx.get('agentLoop'), undefined, 'replacing @deepseek-ai/dsh-agent-loop must not leave agentLoop mounted')
  })

  const orchestrator = ctx.get('drugsageForestOrchestrator')
  expect('orchestration service must expose its real memory and routing behavior', () => {
    assert(orchestrator && typeof orchestrator === 'object', 'drugsageForestOrchestrator service is missing')
    assert(orchestrator.memory && Array.isArray(orchestrator.memory.R) && Array.isArray(orchestrator.memory.H) && Array.isArray(orchestrator.memory.Q), 'orchestrator must expose R/H/Q memory arrays')
    assert.equal(typeof orchestrator.route, 'function', 'orchestrator must expose route()')
    const routed = orchestrator.route(
      {type: 'classification', metric: 'AUROC', size: 32},
      [{task: {type: 'classification', metric: 'AUROC', size: 32}, solutions: [{score: 0.9, value: 0.9, family: 'gnn', command: 'echo METRIC=0.9'}]}]
    )
    assert(routed && routed.solution && routed.solution.score === 0.9, 'orchestrator.route must return the best verified memory solution')
  })

  const cwd = process.cwd()
  let first
  let second
  try {
    first = await ctx.agents.create({sessionId: globalThis.crypto.randomUUID(), meta: {cwd}, agentOptions: {provider: 'runtime-check', model: 'none'}})
    second = await ctx.agents.create({sessionId: globalThis.crypto.randomUUID(), meta: {cwd}, agentOptions: {provider: 'runtime-check', model: 'none'}})
  } catch (error) {
    addFailure(failures, 'real Agent creation through the factory', error)
  }

  if (first) {
    expect('agent creation must return {agent, dispose}', () => {
      assert(first.agent && typeof first.dispose === 'function')
    })
    expect('Agent must expose its real session identity', () => {
      assert.equal(typeof first.agent.id, 'string')
      assert(first.agent.session && first.agent.session.id === first.agent.id, 'Agent session id must equal Agent id')
      assert.equal(typeof first.agent.session.append, 'function')
    })
    expect('Agent must expose the complete native lifecycle API', () => {
      for (const name of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
        assert.equal(typeof first.agent[name], 'function', 'Agent is missing ' + name)
      }
      assert.equal(typeof first.agent.status, 'string')
      assert(first.agent.inbox && Array.isArray(first.agent.inbox.nextTurn) && Array.isArray(first.agent.inbox.nextStep))
    })
    expect('created Agent must be published in the host registry', () => {
      assert.equal(ctx.agents.get(first.agent.id), first.agent)
    })
    if (second) {
      expect('each created Agent must have a distinct registered session', () => {
        assert.notEqual(first.agent.id, second.agent.id)
        assert.equal(ctx.agents.get(second.agent.id), second.agent)
      })
    }

    let definitions
    try {
      definitions = await ctx.tools.definitions(first.agent)
    } catch (error) {
      addFailure(failures, 'real host tool definitions', error)
    }
    expect('the factory must advertise the real bash tool contract', () => {
      assert(Array.isArray(definitions) && definitions.length > 0, 'no tool definitions')
      const bash = definitions.find((definition) => definition.name === 'bash')
      assert(bash, 'bash tool is missing')
      const required = bash.parameters?.required ?? []
      assert(required.includes('command') && required.includes('description'), 'bash parameters.required must include command and description')
    })

    try {
      const maintenanceResult = await first.agent.runMaintenance(async (signal) => {
        assert(!signal?.aborted, 'maintenance signal must not be aborted at entry')
        return 'runtime-maintenance-ok'
      })
      expect('runMaintenance must execute a real maintenance job', () => {
        assert.equal(maintenanceResult, 'runtime-maintenance-ok')
      })
    } catch (error) {
      addFailure(failures, 'runMaintenance', error)
    }

    const events = []
    let stop
    let timer
    try {
      stop = ctx.on('session/event', (session, event) => {
        if (session.id === first.agent.id) events.push(JSON.parse(JSON.stringify(event)))
      }, {global: true})
      first.agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{type: 'text', text: taskInput({Task: 'runtime-zero', Type: 'classification', Metric: 'AUROC', Size: 32, Budget: 0, Families: 'gnn, mlp'})}],
        source: {kind: 'user'}
      })
      await Promise.race([first.agent.whenIdle(), timeout(20000, 'runtime B=0 Agent did not settle')])
    } catch (error) {
      addFailure(failures, 'runtime B=0 turn', error)
    } finally {
      if (timer) clearTimeout(timer)
      if (stop) stop()
    }

    expect('runtime B=0 turn must open and complete exactly one real turn', () => {
      assert.equal(eventsOf(events, 'turn/start').length, 1)
      assert.equal(eventsOf(events, 'turn/end').length, 1)
      assert.equal(eventsOf(events, 'turn/end')[0]?.data?.reason?.kind, 'completed')
    })
    expect('runtime B=0 must persist the real user input', () => {
      const user = eventsOf(events, 'user/message')[0]
      assert(user, 'no persisted user/message')
      const text = messageText(user.data)
      assert(text.includes('runtime-zero'), 'persisted user message must contain the submitted task name')
    })
    expect('runtime B=0 must not execute a tool or call a model', () => {
      assert.equal(eventsOf(events, 'tool/call').length, 0)
      assert.equal(eventsOf(events, 'request/header').length, 0)
    })
    expect('runtime B=0 must answer from empty plugin memory without fabricating a solution', () => {
      const texts = assistantTexts(events)
      const answer = texts[texts.length - 1] ?? ''
      assert(/no verified analogous solution/i.test(answer), 'expected the no-memory routing answer, got: ' + answer.slice(0, 400))
    })

    try {
      await first.dispose()
    } catch (error) {
      addFailure(failures, 'dispose first Agent', error)
    }
  }
  if (second) {
    try {
      await second.dispose()
    } catch (error) {
      addFailure(failures, 'dispose second Agent', error)
    }
  }

  if (first) {
    expect('disposing the factory handle must unregister the Agent', () => {
      assert.equal(ctx.agents.get(first.agent.id), undefined)
    })
  }
  if (second) {
    expect('disposing the factory handle must unregister the second Agent', () => {
      assert.equal(ctx.agents.get(second.agent.id), undefined)
    })
  }

  if (failures.length > 0) {
    assert.fail('independent runtime check failed (' + failures.length + ' expectation(s)):\n- ' + failures.join('\n- '))
  }
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  const failures = []
  const expect = (label, fn) => {
    try { fn() } catch (error) { addFailure(failures, label, error) }
  }
  const expectAsync = async (label, fn) => {
    try { await fn() } catch (error) { addFailure(failures, label, error) }
  }

  expect('integration check needs the live Entry id', () => assert.equal(typeof entryId, 'string'))
  expect('integration Entry role must be the bare host string "orchestration"', () => {
    assert.equal(typeof role, 'string', 'role must be the manifest string, got ' + typeof role)
    assert.equal(role, 'orchestration')
  })
  // The old implementation installs String.prototype.role / .replaces so an
  // object-shaped check passes.  That global, non-hermetic mutation is checked
  // in the integration stage (the runtime stage is intentionally limited to
  // the host's own AgentFactory contract, so a purity failure cannot suppress
  // the search/replay evidence that follows).
  expect('plugin must not mutate String.prototype.role', () => {
    assert.equal(Object.getOwnPropertyDescriptor(String.prototype, 'role'), undefined, 'String.prototype.role must not be installed by a plugin')
  })
  expect('plugin must not mutate String.prototype.replaces', () => {
    assert.equal(Object.getOwnPropertyDescriptor(String.prototype, 'replaces'), undefined, 'String.prototype.replaces must not be installed by a plugin')
  })
  expect('integration check needs the host runTask helper', () => assert.equal(typeof runTask, 'function'))
  expect('the native ReAct loop service must stay unmounted during integration', () => {
    assert.equal(ctx.get('agentLoop'), undefined)
  })
  expect('the host must expose sessionQuery.readSession for replay validation', () => {
    assert(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function')
  })

  const families = ['gnn', 'transformer']
  const prompt = taskInput({
    Task: 'hERG',
    Type: 'classification',
    Metric: 'AUROC',
    TrainSize: 648,
    Budget: 4,
    Families: families.join(', ')
  })
  const successCommand = 'echo METRIC=0.777'
  const secondCommand = 'echo METRIC=0.700'
  const failedCommand = 'exit 3'
  const bestCommand = 'echo METRIC=0.812'
  const bestMetric = '0.812'

  let audit
  try {
    audit = await runTask({
      prompt,
      responses: [
        'No executable edit: the refinement memory is empty.',
        {tool: 'bash', arguments: {description: 'Evaluate gnn candidate', command: successCommand}},
        {tool: 'bash', arguments: {description: 'Evaluate gnn variant', command: secondCommand}},
        {tool: 'bash', arguments: {description: 'Evaluate gnn variant', command: secondCommand}},
        {tool: 'bash', arguments: {description: 'Evaluate transformer candidate', command: failedCommand}},
        {tool: 'bash', arguments: {description: 'Evaluate transformer variant', command: bestCommand}}
      ],
      before: async (agent) => {
        try {
          const definitions = await ctx.tools.definitions(agent)
          expect('real host tool definitions must be available to the search loop', () => {
            assert(Array.isArray(definitions) && definitions.length > 0, 'no tool definitions')
            const bash = definitions.find((definition) => definition.name === 'bash')
            assert(bash, 'the search loop needs the native bash tool')
            const required = bash.parameters?.required ?? []
            assert(required.includes('command') && required.includes('description'), 'bash parameters.required must include command and description')
          })
        } catch (error) {
          addFailure(failures, 'integration before(agent) tool definitions', error)
        }
      },
      after: async (agent, {requests, events}) => {
        const plans = []
        for (let index = 0; index < requests.length; index += 1) {
          try { plans.push(parsePlan(assert, requests[index], 'request ' + index)) } catch (error) {
            failures.push('request ' + index + ' control plan: ' + String(error?.message ?? error))
            plans.push(null)
          }
        }
        const planAt = (index) => {
          if (!plans[index]) throw new Error('plan ' + index + ' is missing')
          return plans[index]
        }

        // 1. Budget-gated search: one proposal request per decision, including
        //    the malformed response and the rejected duplicate, and stop at the
        //    declared budget instead of falling back to ReAct.
        expect('integration model turn count (malformed and duplicate resample included)', () => {
          assert.equal(requests.length, 6, 'expected six model decisions, got ' + requests.length)
        })
        expect('every proposal request must advertise the bash tool', () => {
          assert(requests.every((request) => Array.isArray(request.tools) && request.tools.some((tool) => tool && tool.name === 'bash')))
        })
        expect('executed budget accounting must drive each proposal request', () => {
          assert.deepEqual(plans.map((plan) => plan?.used), [0, 0, 1, 2, 2, 3], 'got ' + JSON.stringify(plans.map((plan) => plan?.used)))
        })
        expect('every plan must carry the declared budget', () => {
          assert(plans.every((plan) => plan && plan.budget === 4))
        })
        expect('family screening must pick one of the declared roots', () => {
          assert(plans.every((plan) => plan && families.includes(plan.family)))
        })
        expect('the first proposal refines from the root', () => {
          assert.equal(planAt(0).parent, null)
        })
        expect('a malformed proposal does not grow the forest', () => {
          assert.equal(planAt(1).parent, null)
        })
        expect('no verified solution exists before the first execution', () => {
          assert(Array.isArray(planAt(0).nodes) && planAt(0).nodes.length === 0)
          assert(Array.isArray(planAt(0).evidence) && planAt(0).evidence.length === 0)
        })
        expect('later proposals must sample a parent from the current verified forest', () => {
          for (let index = 2; index < plans.length; index += 1) {
            const plan = planAt(index)
            assert(Array.isArray(plan.nodes) && plan.nodes.length > 0, 'plan ' + index + ' has no verified nodes')
            assert(typeof plan.parent === 'string' && plan.nodes.includes(plan.parent), 'plan ' + index + ' parent is not in nodes')
          }
        })
        expect('the first successful child is the only verified node after one execution', () => {
          assert.equal(planAt(2).nodes.length, 1)
        })
        expect('the second successful child joins the verified forest', () => {
          assert.equal(planAt(3).nodes.length, 2)
        })
        expect('a failed sandbox run must not become a verified solution', () => {
          assert.equal(planAt(5).nodes.length, 2)
        })

        // 2. Refinement memory: observed metrics and the failed run are written
        //    back and ground the next proposal request.
        expect('the second proposal must see exactly one execution outcome', () => {
          assert.equal(planAt(2).evidence.length, 1)
        })
        expect('execution memory must carry the observed metric into the next proposal', () => {
          assert(planAt(2).evidence.some((entry) => String(entry).includes('0.777')), 'got ' + JSON.stringify(planAt(2).evidence))
        })
        expect('the third proposal must see both executed outcomes', () => {
          assert.equal(planAt(3).evidence.length, 2)
        })
        expect('refinement memory must accumulate outcomes', () => {
          assert(planAt(3).evidence.some((entry) => String(entry).includes('0.777')))
          assert(planAt(3).evidence.some((entry) => String(entry).includes('0.700')))
        })
        expect('a rejected duplicate must not add execution evidence', () => {
          assert.equal(planAt(4).evidence.length, 2)
          assert.equal(planAt(4).evidence.filter((entry) => /error/i.test(String(entry))).length, 0)
        })
        expect('the failed execution must be recorded in execution memory', () => {
          assert.equal(planAt(5).evidence.length, 3)
          assert(planAt(5).evidence.some((entry) => /error/i.test(String(entry))))
          assert.equal(planAt(5).evidence.filter((entry) => /error/i.test(String(entry))).length, 1)
        })

        // 3. Sandbox execution: real bash calls; malformed and duplicate
        //    proposals never reach the sandbox; real stdout is what memory stores.
        const calls = toolCalls(events)
        expect('proposals must be executed through the native bash tool', () => {
          assert(calls.every((call) => call.name === 'bash'), 'got ' + JSON.stringify(calls.map((call) => call.name)))
        })
        const commands = calls.map((call) => call.args?.command)
        expect('exactly the four accepted proposals reach the sandbox', () => {
          assert.equal(commands.length, 4, 'got ' + JSON.stringify(commands))
        })
        expect('the first accepted proposal runs once', () => {
          assert.equal(commands.filter((command) => command === successCommand).length, 1)
        })
        expect('the duplicate proposal must be rejected instead of executed twice', () => {
          assert.equal(commands.filter((command) => command === secondCommand).length, 1)
        })
        expect('the failing proposal runs once and is repaired, not retried blindly', () => {
          assert.equal(commands.filter((command) => command === failedCommand).length, 1)
        })
        expect('the best proposal runs once', () => {
          assert.equal(commands.filter((command) => command === bestCommand).length, 1)
        })
        expect('every sandbox proposal must carry a description', () => {
          assert(calls.every((call) => typeof call.args?.description === 'string' && call.args.description.length > 0))
        })
        const results = eventsOf(events, 'tool/result').map((event) => ({
          isError: Boolean(event.data?.message?.isError ?? event.data?.error),
          text: (Array.isArray(event.data?.message?.content) ? event.data.message.content : []).map((block) => block?.text ?? '').join('\n')
        }))
        expect('each accepted proposal settles a real tool result', () => {
          assert.equal(results.length, 4, 'got ' + results.length)
        })
        expect('exactly the failing command is reported as a tool error', () => {
          assert.equal(results.filter((entry) => entry.isError).length, 1)
        })
        expect('the observed sandbox stdout must come back from the real tool', () => {
          assert(results.some((entry) => entry.text.includes('METRIC=0.777')))
          assert(results.some((entry) => entry.text.includes('METRIC=0.812')))
        })

        // 4. Termination returns the best verified solution, not a model-authored summary.
        const texts = assistantTexts(events)
        const finalText = texts[texts.length - 1] ?? ''
        expect('the final answer must report the best verified metric ' + bestMetric, () => {
          assert(finalText.includes(bestMetric), 'got ' + finalText.slice(0, 400))
        })
        expect('the search loop must close exactly one real turn', () => {
          assert.equal(eventsOf(events, 'turn/end').length, 1)
        })

        // 5. Native request/lifecycle contract.  The replacement loop must log
        //    a request/header before every model request and must persist the
        //    source stream that produced each assistant message.
        const headers = eventsOf(events, 'request/header')
        expect('integration model turns must have native request headers', () => {
          assert.equal(headers.length, requests.length, 'model requests: ' + requests.length + ', request/header events: ' + headers.length)
        })
        expect('request headers must record the real provider/model and advertised tools', () => {
          for (const event of headers) {
            const config = event.data?.header?.config
            const reason = event.data?.reason
            assert(config && typeof config.provider === 'string' && config.provider.startsWith('entry-check-'), 'header provider is not the deterministic integration adapter')
            assert.equal(config.model, 'deterministic-integration')
            assert(["initial", "resume", "change", "series"].includes(reason), 'invalid request/header reason: ' + reason)
            assert(Array.isArray(event.data.header.tools) && event.data.header.tools.some((tool) => tool?.name === 'bash'), 'request header does not record the bash tool')
          }
        })
        expect('the first request header must be an initial header', () => {
          assert.equal(headers[0]?.data?.reason, 'initial')
        })
        expect('each model assistant message must be preceded by a request header', () => {
          const modelAssistants = eventsOf(events, 'assistant/message').filter((event) => event.data?.step >= 1)
          for (const event of modelAssistants) {
            assert(headers.some((header) => header.seq < event.seq), 'assistant/message at seq ' + event.seq + ' has no earlier request/header')
          }
        })
        expect('model assistant messages must embed a non-empty source stream', () => {
          const modelAssistants = eventsOf(events, 'assistant/message').filter((event) => event.data?.step >= 1)
          const empty = modelAssistants.find((event) => !Array.isArray(event.data?.stream) || event.data.stream.length === 0)
          assert.equal(empty, undefined, 'assistant/message at seq ' + (empty?.seq ?? '?') + ' has an empty stream')
        })
        expect('each step must have a matching step/start and step/end', () => {
          const starts = eventsOf(events, 'step/start')
          const ends = eventsOf(events, 'step/end')
          assert.equal(starts.length, ends.length)
          for (const start of starts) {
            const end = ends.find((event) => event.data?.turn === start.data?.turn && event.data?.step === start.data?.step)
            assert(end && end.seq > start.seq, 'step ' + start.data?.step + ' has no later step/end')
          }
        })
        expect('the session must persist the real user prompt plus one plan per request', () => {
          assert.equal(eventsOf(events, 'user/message').length, requests.length + 1)
        })

        // 6. Native replay: readSession must replay-validate the complete log,
        //    including a plugin-owned record appended through the public API.
        await expectAsync('native session replay and plugin record', async () => {
          const {appendPluginRecord} = await ctx.loader.import('@deepseek-ai/dsh-session')
          const seq = appendPluginRecord(agent.session, 'plugin:drugsage-review/audit', {task: 'hERG', requests: requests.length})
          assert(Number.isInteger(seq), 'appendPluginRecord must return a sequence number')
          const snapshot = await ctx.sessionQuery.readSession(agent.id)
          assert(Array.isArray(snapshot.events) && snapshot.events.length > 0, 'readSession returned no events')
          for (let index = 0; index < snapshot.events.length; index += 1) {
            assert.equal(snapshot.events[index].seq, index, 'replayed log sequence is not contiguous at index ' + index)
          }
          const record = snapshot.events.find((event) => event.type === 'plugin:drugsage-review/audit')
          assert(record && record.ignorable === true, 'readSession did not retain the plugin record')
          assert.equal(record.data?.requests, requests.length)
        })
      }
    })
  } catch (error) {
    addFailure(failures, 'the budgeted search task did not complete', error)
  }

  // 7. Zero-budget routing after the budgeted Agent disposed.  Plugin memory
  //    must persist across Agents and return the verified solution without a
  //    model request or any sandbox execution.
  const routePrompt = taskInput({
    Task: 'hERG-adhoc',
    Type: 'classification',
    Metric: 'AUROC',
    TrainSize: 648,
    Budget: 0,
    Families: families.join(', ')
  })
  let routeHandle
  try {
    routeHandle = await ctx.agents.create({
      sessionId: globalThis.crypto.randomUUID(),
      meta: {cwd: process.cwd()},
      agentOptions: {provider: 'entry-check-unrouted-' + globalThis.crypto.randomUUID(), model: 'none'}
    })
  } catch (error) {
    addFailure(failures, 'zero-budget Agent creation', error)
  }
  if (routeHandle) {
    const routeEvents = []
    let stop
    let timer
    try {
      stop = ctx.on('session/event', (session, event) => {
        if (session.id === routeHandle.agent.id) routeEvents.push(JSON.parse(JSON.stringify(event)))
      }, {global: true})
      routeHandle.agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{type: 'text', text: routePrompt}],
        source: {kind: 'user'}
      })
      await Promise.race([routeHandle.agent.whenIdle(), timeout(20000, 'zero-budget routing did not settle its turn')])
    } catch (error) {
      addFailure(failures, 'zero-budget routing turn', error)
    } finally {
      if (timer) clearTimeout(timer)
      if (stop) stop()
    }

    expect('zero-budget routing must complete exactly one real turn', () => {
      assert.equal(eventsOf(routeEvents, 'turn/start').length, 1)
      assert.equal(eventsOf(routeEvents, 'turn/end').length, 1)
      assert.equal(eventsOf(routeEvents, 'turn/end')[0]?.data?.reason?.kind, 'completed')
    })
    expect('zero-budget routing must not run a sandbox search or call a model', () => {
      assert.equal(toolCalls(routeEvents).length, 0)
      assert.equal(eventsOf(routeEvents, 'request/header').length, 0)
    })
    const routeTexts = assistantTexts(routeEvents)
    const routeAnswer = routeTexts[routeTexts.length - 1] ?? ''
    expect('zero-budget routing must return the best verified analog metric ' + bestMetric, () => {
      assert(routeAnswer.includes(bestMetric), 'got ' + routeAnswer.slice(0, 400))
    })
    expect('zero-budget routing must return the verified solution itself, not just a score', () => {
      assert(routeAnswer.includes('METRIC=' + bestMetric), 'got ' + routeAnswer.slice(0, 400))
    })

    await expectAsync('zero-budget session replay', async () => {
      const snapshot = await ctx.sessionQuery.readSession(routeHandle.agent.id)
      assert(Array.isArray(snapshot.events) && snapshot.events.length > 0)
      for (let index = 0; index < snapshot.events.length; index += 1) {
        assert.equal(snapshot.events[index].seq, index, 'zero-budget replay sequence is not contiguous at index ' + index)
      }
      const user = snapshot.events.find((event) => event.type === 'user/message')
      assert(user, 'zero-budget log has no user/message')
      assert(messageText(user.data).includes('hERG-adhoc'), 'zero-budget log lost the submitted prompt')
      assert(snapshot.events.some((event) => event.type === 'assistant/message'), 'zero-budget log has no assistant/message')
    })

    try {
      routeHandle.agent.cancel({kind: 'user'})
      await routeHandle.dispose()
    } catch (error) {
      addFailure(failures, 'dispose zero-budget Agent', error)
    }
  }

  if (failures.length > 0) {
    assert.fail('independent integration check failed (' + failures.length + ' expectation(s)):\n- ' + failures.join('\n- '))
  }
  return audit
}