// LOCKED: false
/**
 * Independent host-behavior acceptance check for the MedClaw external skill
 * library (Entry role: contextMemory).
 *
 * The check drives only real DSH surfaces:
 *   - a live native Agent created through ctx.agents.create(...);
 *   - real user/message events committed with the mandatory surfaceOp marker;
 *   - the real systemPrompt.assemble({ agent, scope: agent }) pipeline;
 *   - real Agent turns through the runTask runner.
 *
 * No DSH service is faked, no generated self-test is imported, and no model is
 * called directly. The previous failed check omitted the mandatory surfaceOp
 * marker on the surface-eligible user/message event; every append below uses
 * { surfaceOp: "append" } and the real Message data shape. Model-visible text
 * is read only from messages[].content text blocks, never by stringifying a
 * whole request object (which would count metadata as duplicates).
 */

const CAPACITY = 5
const SEED_CAP = 8
const SERVICE_NAMES = ['medclawSkillLibrary', 'medclaw-skill-library', 'medclawSkills', 'skillLibrary']

function bindMethod(target, names) {
  for (const name of names) {
    if (target && typeof target[name] === 'function') return target[name].bind(target)
  }
  return undefined
}

function canonicalService(raw) {
  if (!raw || (typeof raw !== 'object' && typeof raw !== 'function')) return null
  const upsert = bindMethod(raw, ['upsert', 'add', 'register'])
  const remove = bindMethod(raw, ['remove', 'delete'])
  const match = bindMethod(raw, ['match', 'select', 'findMatches'])
  const listRaw = bindMethod(raw, ['list', 'entries', 'all'])
  if (!upsert || !remove || !match || !listRaw) return null
  return {
    raw,
    upsert,
    remove,
    match,
    list() {
      const value = listRaw()
      if (Array.isArray(value)) return value
      if (value && Array.isArray(value.skills)) return value.skills
      if (value && typeof value[Symbol.iterator] === 'function') return [...value]
      return []
    },
  }
}

function resolveService(ctx, assert) {
  for (const name of SERVICE_NAMES) {
    let raw
    try { raw = ctx.get(name, false) } catch { /* not registered under this name */ }
    if (raw === undefined) {
      try { raw = ctx.get(name) } catch { /* not registered under this name */ }
    }
    if (raw === undefined) {
      try { raw = ctx[name] } catch { /* not exposed as a property */ }
    }
    const service = canonicalService(raw)
    if (service) return service
  }
  for (const key of Object.getOwnPropertyNames(ctx)) {
    let raw
    try { raw = ctx[key] } catch { continue }
    const service = canonicalService(raw)
    if (service) return service
  }
  assert.fail('the Entry must provide a real in-memory skill-library service exposing upsert/remove/match/list')
}

function listSkills(lib) {
  const value = lib.list()
  return Array.isArray(value) ? value : []
}

function ids(lib) {
  return listSkills(lib).map((skill) => String(skill && skill.id))
}

function appendUser(session, text, sourceKind = 'user') {
  const message = {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: sourceKind },
  }
  // "user/message" is surface-eligible in real DSH: without surfaceOp the
  // session rejects the append before any plugin behavior can run.
  session.append('user/message', message, { surfaceOp: 'append' })
  return message.id
}

async function createLiveAgent(ctx, assert) {
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function',
    'the fresh review profile must expose the native Agent factory through ctx.agents.create')
  const handle = await ctx.agents.create({
    sessionId: globalThis.crypto.randomUUID(),
    meta: { cwd: process.cwd() },
  })
  assert.ok(handle && handle.agent && handle.agent.session &&
    typeof handle.agent.session.append === 'function',
  'ctx.agents.create must return a live Agent handle with a real session')
  return handle
}

function contextText(assembled, assert) {
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : []
  const textOf = (entry) => String((entry && entry.text) || '')
  const named = contexts.filter((entry) => /medclaw|skill/i.test(String((entry && entry.name) || '')))
  const fallback = contexts.filter((entry) =>
    /Matched external skills|No external skill matched|(?:^|\n)SKILL /i.test(textOf(entry)))
  const chosen = named.length ? named : fallback
  assert.ok(chosen.length > 0,
    'the Entry must register a dynamic systemPrompt context that carries the matched skill rules and tool plan')
  return chosen.map(textOf).join('\n')
}

function countLiteral(text, literal) {
  return String(text).split(literal).length - 1
}

/** Extract only model-visible text: messages[].content text blocks. */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  const parts = []
  for (const message of messages) {
    if (!message) continue
    const content = message.content
    if (typeof content === 'string') {
      parts.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function planText(skill) {
  try {
    return JSON.stringify(Array.isArray(skill && skill.plan) ? skill.plan : [])
  } catch {
    return ''
  }
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory', 'this Entry is reviewed as a runtime dynamic-context mechanism')
  assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'),
    'the check must run against a real Entry id, got ' + String(entryId))

  const lib = resolveService(ctx, assert)
  const initial = listSkills(lib)
  const initialIds = ids(lib)
  assert.ok(initial.length >= 1 && initial.length <= CAPACITY,
    'the bounded in-memory library must start with 1..' + CAPACITY + ' skills, got ' + initial.length)

  const relook = initial.find((skill) =>
    /adjacent|re-?look|preced|following window/i.test(String((skill && skill.rule) || '')) &&
    /crop_video/.test(planText(skill)))
  assert.ok(relook,
    'the default library must seed the paper directed re-look skill (adjacent-window rule + crop_video tool plan)')
  const relookRule = String(relook.rule)
  const beforeQuestion = 'What was done right before the coagulated vessel was cut?'
  assert.ok(lib.match(beforeQuestion).some((skill) => skill && skill.id === relook.id),
    'the seeded directed re-look skill must match a temporal-before question through the real service')

  const handle = await createLiveAgent(ctx, assert)
  const agent = handle.agent
  try {
    // 1. Each real systemPrompt assembly injects the matched rule and plan.
    appendUser(agent.session, beforeQuestion)
    const first = await ctx.systemPrompt.assemble({ agent, scope: agent })
    assert.ok(Array.isArray(first.contexts), 'systemPrompt.assemble must return dynamic contexts')
    const firstText = contextText(first, assert)
    assert.match(firstText, /crop_video/, 'the matched skill tool plan must be in the runtime context')
    assert.match(firstText, /adjacent|re-?look|preced/i, 'the matched skill rule must be in the runtime context')
    assert.match(firstText, /Matched external skills/i,
      'a hit must be announced as matched external skills, not silently rendered')
    assert.ok(countLiteral(firstText, 'SKILL ') >= 1,
      'the dynamic context must name the matched skill')

    // 2. Runtime-context snapshots are not user questions: the latest real
    //    user question must still drive matching.
    appendUser(agent.session, 'ACCEPTANCE OMEGA: what is the capital of France?', 'runtime-context')
    const afterInjected = await ctx.systemPrompt.assemble({ agent, scope: agent })
    const injectedText = contextText(afterInjected, assert)
    assert.match(injectedText, /crop_video/,
      'a runtime-context snapshot must not replace the latest real user question')
    assert.doesNotMatch(injectedText, /No external skill matched/i,
      'the runtime-context snapshot itself must never be treated as the question to match')
    assert.equal(lib.match('ACCEPTANCE OMEGA: what is the capital of France?').length, 0,
      'the snapshot text contains no trigger, so the real service must not match it')

    // 3. A real service upsert changes the next assembly, including plan args.
    const alphaId = 'acceptance:alpha'
    const alphaRule = 'ACCEPTANCE-RULE-ALPHA: crop the preceding adjacent window and re-read the instrument.'
    lib.upsert({
      id: alphaId,
      rule: alphaRule,
      trigger: { keywords: ['medclaw probe alpha'] },
      plan: [{ tool: 'crop_video', args: { from: 'adj-start', to: 'adj-end' } }],
      priority: 99,
    })
    assert.ok(ids(lib).includes(alphaId), 'upsert must expose the new skill through list()')
    assert.ok(listSkills(lib).length <= CAPACITY, 'upsert must respect the capacity bound')

    appendUser(agent.session, 'MEDCLAW PROBE ALPHA: what happened before the vessel cut?')
    const alphaText = contextText(await ctx.systemPrompt.assemble({ agent, scope: agent }), assert)
    assert.match(alphaText, /ACCEPTANCE-RULE-ALPHA/, 'a newly upserted skill rule must reach the next assembly')
    assert.match(alphaText, /adj-start/, 'the skill tool plan arguments must reach the next assembly')
    assert.equal(countLiteral(alphaText, 'ACCEPTANCE-RULE-ALPHA'), 1,
      'a matched skill must be injected exactly once in one assembled prompt')

    // 4. Same trigger + same tool plan sharpens the existing entry instead of
    //    creating a near-duplicate; the stale rule disappears from assembly.
    const beforeSharpen = listSkills(lib).length
    const sharpenedRule = 'ACCEPTANCE-RULE-BETA: sharpen to the immediately preceding adjacent window.'
    const sharpened = lib.upsert({
      id: 'acceptance:alpha-sharper',
      rule: sharpenedRule,
      trigger: { keywords: ['medclaw probe alpha'] },
      plan: [{ tool: 'crop_video', args: { from: 'adj-start', to: 'adj-end' } }],
      priority: 99,
    })
    assert.equal(sharpened && sharpened.action, 'updated',
      'the same trigger and tool plan must update the existing skill, got ' + JSON.stringify(sharpened))
    assert.equal(listSkills(lib).length, beforeSharpen, 'sharpening must not grow the bounded library')
    assert.ok(!listSkills(lib).some((skill) => String(skill.rule) === alphaRule),
      'the superseded rule must not remain in the library')

    appendUser(agent.session, 'MEDCLAW PROBE ALPHA again: what was done before the cut?')
    const sharpenedText = contextText(await ctx.systemPrompt.assemble({ agent, scope: agent }), assert)
    assert.match(sharpenedText, /ACCEPTANCE-RULE-BETA/, 'the sharpened rule must be the one injected')
    assert.doesNotMatch(sharpenedText, /ACCEPTANCE-RULE-ALPHA/, 'the stale rule must not be injected')
    assert.equal(countLiteral(sharpenedText, 'ACCEPTANCE-RULE-BETA'), 1,
      'the sharpened skill must not be duplicated')

    // 5. No match: an explicit marker, and no stale skill plan.
    appendUser(agent.session, 'What is the capital of France?')
    const unmatchedText = contextText(await ctx.systemPrompt.assemble({ agent, scope: agent }), assert)
    // The explicit no-match marker itself says "do not invent an external tool
    // plan" (lower case), so match the rendered plan marker only as "TOOL PLAN:".
    assert.doesNotMatch(unmatchedText, /Matched external skills|TOOL PLAN:|ACCEPTANCE-RULE|crop_video/i,
      'an unmatched question must not carry a stale skill rule or tool plan')
    assert.match(unmatchedText, /no[^.]{0,80}skill[^.]{0,80}match/i,
      'an unmatched question must produce an explicit no-match marker')

    // 6. Regex trigger.
    const regexId = 'acceptance:regex'
    const regexRule = 'ACCEPTANCE-REGEX-RULE-OMEGA: zoom the next window over the coagulating structure.'
    lib.upsert({
      id: regexId,
      rule: regexRule,
      trigger: { regex: 'coagulat\\w*' },
      plan: [{ tool: 'zoom', args: { level: 2 } }],
      priority: 60,
    })
    const coagQuestion = 'The bipolar device coagulates the vessel.'
    assert.ok(lib.match(coagQuestion).some((skill) => skill && skill.id === regexId),
      'a regex-triggered skill must match through the real service')
    appendUser(agent.session, coagQuestion)
    const regexText = contextText(await ctx.systemPrompt.assemble({ agent, scope: agent }), assert)
    assert.match(regexText, /ACCEPTANCE-REGEX-RULE-OMEGA/, 'a regex-triggered rule must reach assembly')
    assert.match(regexText, /zoom/, 'a regex-triggered tool plan must reach assembly')
    assert.equal(countLiteral(regexText, 'ACCEPTANCE-REGEX-RULE-OMEGA'), 1,
      'a regex-triggered skill must be injected exactly once')
    lib.remove(regexId)

    // 7. Question-type trigger, including a real counterexample.
    const typeId = 'acceptance:type'
    const typeRule = 'ACCEPTANCE-TYPE-RULE-SIGMA: seek the event that follows the current one.'
    lib.upsert({
      id: typeId,
      rule: typeRule,
      trigger: { questionTypes: ['temporal-after'] },
      plan: [{ tool: 'seek', args: { to: 'after-event' } }],
      priority: 50,
    })
    const afterQuestion = 'What follows the dural opening?'
    assert.ok(lib.match(afterQuestion, 'temporal-after').some((skill) => skill && skill.id === typeId),
      'a temporal-after skill must match a temporal-after question')
    assert.ok(!lib.match(afterQuestion, 'temporal-before').some((skill) => skill && skill.id === typeId),
      'a temporal-after skill must not match a temporal-before question')
    appendUser(agent.session, afterQuestion)
    const typedText = contextText(await ctx.systemPrompt.assemble({ agent, scope: agent }), assert)
    assert.match(typedText, /ACCEPTANCE-TYPE-RULE-SIGMA/, 'a type-triggered rule must reach assembly')
    assert.match(typedText, /seek/, 'a type-triggered tool plan must reach assembly')
    assert.equal(countLiteral(typedText, 'ACCEPTANCE-TYPE-RULE-SIGMA'), 1,
      'a type-triggered skill must be injected exactly once')
    lib.remove(typeId)

    // 8. Capacity is measured on the real service, not trusted from the
    //    declared constant. Fillers use a very low priority so the measured
    //    overflow eviction is predictable and observable.
    lib.remove(alphaId)
    lib.remove('acceptance:alpha-sharper')
    const fillerIds = []
    let measured
    for (let index = 0; index < SEED_CAP && measured === undefined; index += 1) {
      const fillerId = 'acceptance:cap-' + index
      const beforeSize = listSkills(lib).length
      lib.upsert({
        id: fillerId,
        rule: 'ACCEPTANCE-FILLER-' + index,
        trigger: { keywords: ['acceptance cap filler ' + index] },
        plan: [{ tool: 'zoom', args: { level: 1 } }],
        priority: -1000,
      })
      assert.ok(ids(lib).includes(fillerId), 'a filler upsert must be retained until the bound is reached')
      fillerIds.push(fillerId)
      if (listSkills(lib).length === beforeSize) measured = listSkills(lib).length
    }
    assert.equal(measured, CAPACITY,
      'independently measured capacity must be ' + CAPACITY + ', got ' + String(measured))

    const overflowId = 'acceptance:overflow'
    const beforeOverflow = ids(lib)
    lib.upsert({
      id: overflowId,
      rule: 'ACCEPTANCE-OVERFLOW-RULE-9: inspect the next window after the overflow.',
      trigger: { keywords: ['acceptance capacity overflow'] },
      plan: [{ tool: 'zoom', args: { level: 9 } }],
      priority: 999,
    })
    const afterOverflow = ids(lib)
    assert.equal(afterOverflow.length, CAPACITY, 'an overflow upsert must not exceed the bound')
    assert.ok(afterOverflow.includes(overflowId), 'the high-priority overflow skill must be retained')
    const evicted = beforeOverflow.filter((id) => !afterOverflow.includes(id))
    assert.equal(evicted.length, 1, 'exactly one low-priority skill must be evicted, got ' + JSON.stringify(evicted))
    assert.ok(fillerIds.includes(evicted[0]),
      'the evicted entry must be the low-priority filler, not the seeded skill: ' + evicted[0])

    appendUser(agent.session, 'ACCEPTANCE CAPACITY OVERFLOW: show the next window.')
    const overflowText = contextText(await ctx.systemPrompt.assemble({ agent, scope: agent }), assert)
    assert.match(overflowText, /ACCEPTANCE-OVERFLOW-RULE-9/, 'the retained overflow skill must be usable')
    assert.match(overflowText, /"level":9/, 'the retained overflow plan must be usable')

    // 9. Known-defect / boundary cases: invalid input is rejected, and cleanup
    //    restores the original library state.
    assert.throws(() => lib.upsert({ rule: 'missing id' }), /id|non-empty/i,
      'a skill without an id must be rejected')
    assert.throws(() => lib.upsert({
      id: 'acceptance:bad-regex',
      rule: 'bad regex skill',
      trigger: { regex: '(' },
      plan: [{ tool: 'zoom', args: { level: 1 } }],
    }), /Invalid|regular expression|Unterminated/i, 'an invalid trigger regex must be rejected')

    lib.remove(overflowId)
    for (const fillerId of fillerIds) lib.remove(fillerId)
    for (const staleId of ['acceptance:alpha', 'acceptance:alpha-sharper', 'acceptance:regex', 'acceptance:type']) {
      lib.remove(staleId)
    }
    // Restore any seeded skill that a full-library probe might have evicted.
    for (const skill of initial) {
      if (!ids(lib).includes(String(skill.id))) {
        lib.upsert({
          id: skill.id,
          rule: skill.rule,
          trigger: skill.trigger,
          plan: skill.plan,
          priority: skill.priority,
        })
      }
    }
    assert.deepEqual(ids(lib).sort(), initialIds.slice().sort(),
      'the check must leave the real skill library in its initial id set')
  } finally {
    if (typeof handle.dispose === 'function') await handle.dispose()
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', 'this Entry is reviewed as a runtime dynamic-context mechanism')
  assert.equal(typeof runTask, 'function', 'the integration stage requires the real runTask runner')

  const lib = resolveService(ctx, assert)
  const initial = listSkills(lib)
  assert.ok(initial.length >= 1 && initial.length <= CAPACITY,
    'the fresh integration profile must start with a bounded seeded library')

  // A. The real Agent turn must contain the matched rule and tool plan, and the
  //    dynamic context must appear exactly once in that one request.
  const temporalPrompt = 'What was done right before the coagulated vessel was cut?'
  const temporal = await runTask({
    prompt: temporalPrompt,
    responses: ['ACCEPTANCE-ANSWER-A: re-read the adjacent earlier window.'],
  })
  assert.equal(temporal.requests.length, 1,
    'one deterministic text response must produce exactly one model request')
  const temporalText = requestText(temporal.requests[0])
  assert.match(temporalText, /Matched external skills/i, 'the real turn must carry the matched-skill runtime context')
  assert.match(temporalText, /crop_video/, 'the real turn must carry the matched tool plan')
  assert.match(temporalText, /adjacent|re-?look|preced/i, 'the real turn must carry the matched skill rule')
  assert.equal(countLiteral(temporalText, 'Matched external skills'), 1,
    'the dynamic runtime context must be injected exactly once into one request')

  // B. Unrelated question: explicit no-match marker, no stale plan.
  const unrelatedPrompt = 'What is the capital of France?'
  const unrelated = await runTask({
    prompt: unrelatedPrompt,
    responses: ['ACCEPTANCE-ANSWER-B: Paris.'],
  })
  assert.equal(unrelated.requests.length, 1)
  const unrelatedText = requestText(unrelated.requests[0])
  assert.doesNotMatch(unrelatedText, /Matched external skills|TOOL PLAN:|crop_video/,
    'an unrelated turn must not receive a stale external skill plan')
  assert.match(unrelatedText, /no[^.]{0,80}skill[^.]{0,80}match/i,
    'an unrelated turn must receive the explicit no-match marker')
  assert.equal(lib.match(unrelatedPrompt).length, 0,
    'the real service must confirm the unrelated question has no match')

  // C. A before-hook upsert must change the model-visible context of that turn.
  const probeRule = 'ACCEPTANCE-RULE-C7: crop the following adjacent window before answering.'
  const probeId = 'acceptance:integration-c7'
  const probePrompt = 'ACCEPTANCE PROBE C7: which instrument is visible on screen?'
  const sizeBeforeC = listSkills(lib).length
  const customTurn = await runTask({
    prompt: probePrompt,
    responses: ['ACCEPTANCE-ANSWER-C: forceps.'],
    before: async (agent) => {
      assert.ok(agent && agent.session, 'the before hook must receive the live Agent')
      const result = lib.upsert({
        id: probeId,
        rule: probeRule,
        trigger: { keywords: ['acceptance probe c7'] },
        plan: [{ tool: 'crop_video', args: { from: 'ctx-c-from', to: 'ctx-c-to' } }],
        priority: 99,
      })
      assert.ok(result && (result.action === 'added' || result.action === 'evicted'),
        'the before hook must really add the probe skill, got ' + JSON.stringify(result))
      assert.ok(ids(lib).includes(probeId), 'the probe skill must exist before the turn starts')
      assert.ok(listSkills(lib).length <= CAPACITY, 'the probe must not break the capacity bound')
    },
    after: async (agent, { requests, events }) => {
      assert.ok(agent && agent.session, 'the after hook must receive the live Agent')
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the after hook must receive the real model requests')
      assert.ok(Array.isArray(events) && events.length > 0, 'the after hook must receive the real session events')
      assert.equal(lib.remove(probeId), true, 'the probe skill must be removable after the turn')
      assert.ok(!ids(lib).includes(probeId), 'the probe skill must be gone after cleanup')
      assert.ok(listSkills(lib).length <= sizeBeforeC,
        'cleanup must restore the bounded size after the probe turn')
    },
  })
  assert.equal(customTurn.requests.length, 1)
  const customText = requestText(customTurn.requests[0])
  assert.doesNotMatch(temporalText, /ACCEPTANCE-RULE-C7/,
    'the custom rule must not appear in the earlier default turn (proves the before hook changed this turn)')
  assert.match(customText, /ACCEPTANCE-RULE-C7/, 'the before-hook skill rule must be model-visible in this turn')
  assert.match(customText, /ctx-c-from/, 'the before-hook tool plan arguments must be model-visible')
  assert.equal(countLiteral(customText, 'ACCEPTANCE-RULE-C7'), 1,
    'the before-hook skill must be injected exactly once in the single request')

  // D. Same trigger + tool plan: sharpened skill injected, stale rule absent,
  //    one skill entry, no duplicate block.
  const firstRule = 'ACCEPTANCE-RULE-D8A: inspect the screen.'
  const sharpRule = 'ACCEPTANCE-RULE-D8B: sharpen the inspection to the adjacent window.'
  const dedupeId = 'acceptance:integration-d8'
  const dedupePrompt = 'ACCEPTANCE PROBE D8: identify the instrument on screen.'
  let sizeAfterFirst = 0
  const dedupeTurn = await runTask({
    prompt: dedupePrompt,
    responses: ['ACCEPTANCE-ANSWER-D: scalpel.'],
    before: async () => {
      lib.upsert({
        id: dedupeId,
        rule: firstRule,
        trigger: { keywords: ['acceptance probe d8'] },
        plan: [{ tool: 'crop_video', args: { from: 'ctx-d-from', to: 'ctx-d-to' } }],
        priority: 98,
      })
      sizeAfterFirst = listSkills(lib).length
      const updated = lib.upsert({
        id: 'acceptance:integration-d8-sharper',
        rule: sharpRule,
        trigger: { keywords: ['acceptance probe d8'] },
        plan: [{ tool: 'crop_video', args: { from: 'ctx-d-from', to: 'ctx-d-to' } }],
        priority: 98,
      })
      assert.equal(updated && updated.action, 'updated',
        'the same trigger and tool plan must update the existing skill in the real profile')
      assert.equal(listSkills(lib).length, sizeAfterFirst,
        'sharpening in the real profile must not create a near-duplicate')
      assert.ok(!listSkills(lib).some((skill) => String(skill.rule) === firstRule),
        'the superseded rule must not remain in the real profile library')
    },
    after: async () => {
      lib.remove(dedupeId)
      lib.remove('acceptance:integration-d8-sharper')
      assert.ok(!ids(lib).includes(dedupeId), 'the dedupe probe must be removed after the turn')
      assert.ok(listSkills(lib).length <= sizeAfterFirst,
        'the dedupe probe must not leave the library larger than before')
    },
  })
  assert.equal(dedupeTurn.requests.length, 1)
  const dedupeText = requestText(dedupeTurn.requests[0])
  assert.match(dedupeText, /ACCEPTANCE-RULE-D8B/, 'the sharpened rule must be model-visible in this turn')
  assert.doesNotMatch(dedupeText, /ACCEPTANCE-RULE-D8A/, 'the stale rule must not be model-visible')
  assert.equal(countLiteral(dedupeText, 'ACCEPTANCE-RULE-D8B'), 1,
    'the sharpened skill must be injected exactly once in the single request')
  assert.equal(countLiteral(dedupeText, 'ctx-d-from'), 1,
    'the shared tool plan arguments must be injected exactly once')

  // E. Regex and question-type triggers in one real turn.
  const regexRule = 'ACCEPTANCE-REGEX-RULE-E9: zoom the coagulating structure.'
  const typeRule = 'ACCEPTANCE-TYPE-RULE-F0: seek the event that follows.'
  const regexId = 'acceptance:integration-e9'
  const typeId = 'acceptance:integration-f0'
  const triggerPrompt = 'The bipolar device coagulates the vessel; what follows in the field?'
  const sizeBeforeE = listSkills(lib).length
  const triggerTurn = await runTask({
    prompt: triggerPrompt,
    responses: ['ACCEPTANCE-ANSWER-E: inspect the following event.'],
    before: async () => {
      lib.upsert({
        id: regexId,
        rule: regexRule,
        trigger: { regex: 'coagulat\\w*' },
        plan: [{ tool: 'zoom', args: { level: 3 } }],
        priority: 60,
      })
      lib.upsert({
        id: typeId,
        rule: typeRule,
        trigger: { questionTypes: ['temporal-after'] },
        plan: [{ tool: 'seek', args: { to: 'after-event' } }],
        priority: 60,
      })
      assert.ok(ids(lib).includes(regexId) && ids(lib).includes(typeId),
        'both trigger probes must exist before the turn starts')
    },
    after: async () => {
      lib.remove(regexId)
      lib.remove(typeId)
      assert.ok(!ids(lib).includes(regexId) && !ids(lib).includes(typeId),
        'both trigger probes must be removed after the turn')
      assert.ok(listSkills(lib).length <= sizeBeforeE,
        'the trigger probes must not leave the library larger than before')
    },
  })
  assert.equal(triggerTurn.requests.length, 1)
  const triggerText = requestText(triggerTurn.requests[0])
  assert.match(triggerText, /ACCEPTANCE-REGEX-RULE-E9/, 'the regex-triggered rule must be model-visible')
  assert.match(triggerText, /ACCEPTANCE-TYPE-RULE-F0/, 'the type-triggered rule must be model-visible')
  assert.match(triggerText, /zoom/, 'the regex-triggered tool plan must be model-visible')
  assert.match(triggerText, /seek/, 'the type-triggered tool plan must be model-visible')
  assert.equal(countLiteral(triggerText, 'ACCEPTANCE-REGEX-RULE-E9'), 1,
    'the regex-triggered skill must be injected exactly once')
  assert.equal(countLiteral(triggerText, 'ACCEPTANCE-TYPE-RULE-F0'), 1,
    'the type-triggered skill must be injected exactly once')
  assert.equal(countLiteral(triggerText, 'Matched external skills'), 1,
    'the dynamic runtime context block must still appear exactly once')
}