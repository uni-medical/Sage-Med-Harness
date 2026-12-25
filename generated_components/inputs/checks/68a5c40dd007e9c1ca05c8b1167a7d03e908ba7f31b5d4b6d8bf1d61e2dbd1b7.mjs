function uniqueTag() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID()
    }
  } catch (error) {
  }
  return Date.now() + '-' + Math.random()
}

function collectStrings(value, parts, seen, depth) {
  if (depth > 20 || value === null || value === undefined) return
  if (typeof value === 'string') {
    parts.push(value)
    return
  }
  if (typeof value !== 'object') return
  if (seen.includes(value)) return
  seen.push(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectStrings(value[i], parts, seen, depth + 1)
    }
    return
  }
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i += 1) {
    collectStrings(value[keys[i]], parts, seen, depth + 1)
  }
}

function assembledText(assembled) {
  const parts = []
  collectStrings(assembled, parts, [], 0)
  return parts.join('\n')
}

function requestText(requests) {
  const parts = []
  collectStrings(requests, parts, [], 0)
  return parts.join('\n')
}

function getService(ctx) {
  let svc
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      svc = ctx.reflect.get('medAutoLoadSkills')
    }
  } catch (error) {
    svc = undefined
  }
  if (!svc && ctx && ctx.medAutoLoadSkills) svc = ctx.medAutoLoadSkills
  return svc
}

function agentSessionId(agent) {
  if (agent && typeof agent === 'object') {
    if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) return agent.sessionId
    if (agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) return agent.session.id
    if (agent.session && typeof agent.session.sessionId === 'string' && agent.session.sessionId.length > 0) return agent.session.sessionId
    if (agent.agent && typeof agent.agent === 'object') {
      const inner = agentSessionId(agent.agent)
      if (inner !== 'default') return inner
    }
  }
  return 'default'
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role)
  }
  const svc = getService(ctx)
  assert.ok(svc && typeof svc.setInputs === 'function' && typeof svc.setMatcher === 'function' && typeof svc.reset === 'function' && typeof svc.clearSession === 'function', 'medAutoLoadSkills service must be mounted with public methods')

  const tag = uniqueTag()
  const alphaMark = 'ALPHA-' + tag
  const betaMark = 'BETA-' + tag
  const matchDescription = 'triage prioritization ' + tag
  const otherDescription = 'billing documentation ' + tag
  const context = 'synthetic state ' + tag + ': ' + matchDescription + '; treatment completion'
  const skills = [
    { id: 'alpha', name: 'Alpha module', description: matchDescription, content: { mark: alphaMark, actions: ['complete ordered actions', 'verify disposition'] } },
    { id: 'beta', name: 'Beta module', description: otherDescription, content: { mark: betaMark, actions: ['billing only'] } },
  ]
  const skillsSnapshot = JSON.stringify(skills)
  let matcherCalls = 0
  let matcherArgShapeOk = true
  const matcher = (args) => {
    matcherCalls += 1
    const keys = args && typeof args === 'object' ? Object.keys(args).sort() : []
    if (keys.length !== 2 || keys[0] !== 'context' || keys[1] !== 'description') matcherArgShapeOk = false
    if (!args || typeof args.description !== 'string' || typeof args.context !== 'string') return false
    return args.context.includes(args.description)
  }

  try {
    svc.reset()

    const badMatcher = svc.setMatcher(null)
    assert.equal(badMatcher.ok, false, 'setMatcher must reject a non-function')
    assert.deepEqual(badMatcher.missing, ['matcher'])

    const noMatcher = svc.setInputs({ autoLoad: true, context, skills })
    assert.equal(noMatcher.ok, true)
    assert.equal(noMatcher.blocked, true, 'enabled auto-load without a host matcher must be reported as blocked')
    assert.deepEqual(noMatcher.missing, ['matcher'])
    const textNoMatcher = assembledText(await ctx.systemPrompt.assemble({}))
    assert.equal(textNoMatcher.includes(alphaMark), false, 'missing matcher must not inject any skill')

    const invalidInputs = svc.setInputs({ autoLoad: true, context: 7, skills: [{ description: 'triage prioritization' }] })
    assert.equal(invalidInputs.ok, false, 'invalid inputs must be rejected')
    assert.deepEqual(invalidInputs.missing, ['context', 'skills[0].content'])

    const noSwitch = svc.setInputs({ context, skills })
    assert.equal(noSwitch.ok, false, 'autoLoad must be explicit')
    assert.deepEqual(noSwitch.missing, ['autoLoad'])

    const setM = svc.setMatcher(matcher)
    assert.equal(setM.ok, true, 'host matcher must be accepted')

    const on = svc.setInputs({ autoLoad: true, context, skills })
    assert.equal(on.ok, true)
    const textOn = assembledText(await ctx.systemPrompt.assemble({}))
    assert.equal(textOn.includes(alphaMark), true, 'matching module reference must appear in assembled system prompt')
    assert.equal(textOn.includes('complete ordered actions'), true, 'structured reference content must be preserved')
    assert.equal(textOn.includes(betaMark), false, 'non-matching module reference must not appear')
    assert.equal(textOn.includes('medAutoLoadSkills-references'), true, 'reference block must carry the plugin section envelope')
    assert.equal(matcherArgShapeOk, true, 'matcher must receive only description and context')
    assert.ok(matcherCalls >= 2, 'matcher must be invoked for each skill module')

    const reordered = [
      { ...skills[1], id: 'renamed-beta', name: 'Renamed beta' },
      { ...skills[0], id: 'renamed-alpha', name: 'Renamed alpha' },
    ]
    const reorderedSet = svc.setInputs({ autoLoad: true, context, skills: reordered })
    assert.equal(reorderedSet.ok, true)
    const textReordered = assembledText(await ctx.systemPrompt.assemble({}))
    assert.equal(textReordered.includes(alphaMark), true, 'matching must use module description rather than name or order')
    assert.equal(textReordered.includes(betaMark), false, 'non-matching module must remain excluded after reordering')

    const changedSkills = [{ ...skills[0], description: otherDescription }, skills[1]]
    const changed = svc.setInputs({ autoLoad: true, context, skills: changedSkills })
    assert.equal(changed.ok, true)
    const textChanged = assembledText(await ctx.systemPrompt.assemble({}))
    assert.equal(textChanged.includes(alphaMark), false, 'changing only the module description must remove the appended reference')

    const restored = svc.setInputs({ autoLoad: true, context, skills })
    assert.equal(restored.ok, true)
    const textRestored = assembledText(await ctx.systemPrompt.assemble({}))
    assert.equal(textRestored.includes(alphaMark), true, 'restoring the matching description must restore the reference')

    const callsBeforeDisabled = matcherCalls
    const off = svc.setInputs({ autoLoad: false, context, skills })
    assert.equal(off.ok, true)
    const textOff = assembledText(await ctx.systemPrompt.assemble({}))
    assert.equal(textOff.includes(alphaMark), false, 'disabling auto-load must suppress the appended reference')
    assert.equal(matcherCalls, callsBeforeDisabled, 'disabling auto-load must skip matcher invocation')

    const nonBoolContext = context + '; ' + otherDescription
    let nonBoolMatcherCalls = 0
    const nonBoolMatcher = ({ description, context: currentContext }) => {
      nonBoolMatcherCalls += 1
      if (!currentContext.includes(description)) return false
      return description === matchDescription ? 'yes' : true
    }
    const nonBoolSetMatcher = svc.setMatcher(nonBoolMatcher)
    assert.equal(nonBoolSetMatcher.ok, true, 'host matcher function must be accepted')
    const nonBoolSetInputs = svc.setInputs({ autoLoad: true, context: nonBoolContext, skills })
    assert.equal(nonBoolSetInputs.ok, true)
    const textNonBool = assembledText(await ctx.systemPrompt.assemble({}))
    assert.ok(nonBoolMatcherCalls >= 1, 'non-boolean matcher decision must be actually evaluated')
    assert.equal(textNonBool.includes(alphaMark), false, 'non-boolean matcher decision must block injection')
    assert.equal(textNonBool.includes(betaMark), false, 'non-boolean matcher decision must block injection of every module')

    svc.setMatcher(matcher)
    svc.setInputs({ autoLoad: true, context, skills })
    const textBeforeClear = assembledText(await ctx.systemPrompt.assemble({}))
    assert.equal(textBeforeClear.includes(alphaMark), true, 'matching reference must be present before clearSession')
    const cleared = svc.clearSession()
    assert.equal(cleared.ok, true)
    const textCleared = assembledText(await ctx.systemPrompt.assemble({}))
    assert.equal(textCleared.includes(alphaMark), false, 'clearSession must remove the session inputs')

    assert.equal(JSON.stringify(skills), skillsSnapshot, 'the control must not mutate the skill library')
  } finally {
    try { svc.reset() } catch (error) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role)
  }
  const svc = getService(ctx)
  assert.ok(svc && typeof svc.setInputs === 'function' && typeof svc.setMatcher === 'function' && typeof svc.reset === 'function', 'medAutoLoadSkills service must be mounted with public methods')

  const tag = uniqueTag()
  const alphaMark = 'ALPHA-' + tag
  const betaMark = 'BETA-' + tag
  const matchDescription = 'triage prioritization ' + tag
  const otherDescription = 'billing documentation ' + tag
  const context = 'synthetic state ' + tag + ': ' + matchDescription + '; treatment completion'
  const skills = [
    { id: 'alpha', name: 'Alpha module', description: matchDescription, content: { mark: alphaMark, actions: ['complete ordered actions', 'verify disposition'] } },
    { id: 'beta', name: 'Beta module', description: otherDescription, content: { mark: betaMark, actions: ['billing only'] } },
  ]
  const skillsSnapshot = JSON.stringify(skills)
  let matcherCalls = 0
  let matcherArgShapeOk = true
  const matcher = (args) => {
    matcherCalls += 1
    const keys = args && typeof args === 'object' ? Object.keys(args).sort() : []
    if (keys.length !== 2 || keys[0] !== 'context' || keys[1] !== 'description') matcherArgShapeOk = false
    if (!args || typeof args.description !== 'string' || typeof args.context !== 'string') return false
    return args.context.includes(args.description)
  }

  try {
    svc.reset()
    assert.equal(svc.setMatcher(matcher).ok, true, 'host matcher must be accepted')
    assert.equal(svc.setInputs({ autoLoad: true, context, skills }).ok, true, 'synthetic inputs must be accepted')

    let firstHookCalls = 0
    let firstHookOk = true
    const first = await runTask({
      prompt: 'Proceed with the synthetic abstract task using the available working context and report completion.',
      responses: ['Synthetic completion acknowledgment.'],
      before: (agent) => {
        firstHookCalls += 1
        const sid = agentSessionId(agent)
        const res = svc.setInputs({ sessionId: sid, autoLoad: true, context, skills })
        if (!res || res.ok !== true) firstHookOk = false
      },
    })
    assert.ok(first && Array.isArray(first.requests) && first.requests.length >= 1, 'real turn must produce at least one request')
    if (firstHookCalls > 0) assert.equal(firstHookOk, true, 'before hook must configure the session inputs')
    const firstText = requestText(first.requests)
    assert.equal(firstText.includes(alphaMark), true, 'matching reference must be injected into real turn requests')
    assert.equal(firstText.includes('complete ordered actions'), true, 'structured reference must reach real turn requests')
    assert.equal(firstText.includes(betaMark), false, 'non-matching module must not reach real turn requests')
    assert.equal(matcherArgShapeOk, true, 'matcher must receive only description and context during real turn')

    const callsBeforeDisabled = matcherCalls
    assert.equal(svc.setInputs({ autoLoad: false, context, skills }).ok, true, 'disabled inputs must be accepted')
    let secondHookCalls = 0
    let secondHookOk = true
    const second = await runTask({
      prompt: 'Proceed with another synthetic abstract turn and report completion.',
      responses: ['Synthetic completion acknowledgment.'],
      before: (agent) => {
        secondHookCalls += 1
        const sid = agentSessionId(agent)
        const res = svc.setInputs({ sessionId: sid, autoLoad: false, context, skills })
        if (!res || res.ok !== true) secondHookOk = false
      },
    })
    assert.ok(second && Array.isArray(second.requests) && second.requests.length >= 1, 'second real turn must produce at least one request')
    if (secondHookCalls > 0) assert.equal(secondHookOk, true, 'before hook must configure disabled session inputs')
    const secondText = requestText(second.requests)
    assert.equal(secondText.includes(alphaMark), false, 'disabled auto-load must not inject reference into real turn requests')
    assert.equal(matcherCalls, callsBeforeDisabled, 'disabled auto-load must not invoke matcher during real turn')

    assert.equal(JSON.stringify(skills), skillsSnapshot, 'the control must not mutate the skill library')
  } finally {
    try { svc.reset() } catch (error) {}
  }
}
