// LOCKED: false
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeAutoLoad, validateAutoLoadInputs } from './index.mjs'

function makeSkills() {
  return [
    { id: 'alpha', name: 'Alpha module', description: 'triage prioritization', content: { mark: 'SKILL-MARK-ALPHA-NODE', steps: ['passage', 'orders'] } },
    { id: 'beta', name: 'Beta module', description: 'billing documentation', content: { mark: 'SKILL-MARK-BETA-NODE', checklist: ['billing'] } },
  ]
}

function substringMatcher({ description, context }) {
  return context.includes(description)
}

test('positive', () => {
  const inputs = { autoLoad: true, context: 'synthetic encounter: triage prioritization for an abstract task', skills: makeSkills() }
  const snapshot = JSON.stringify(inputs)
  const result = computeAutoLoad(inputs, substringMatcher)
  assert.equal(result.status, 'loaded')
  assert.deepEqual(result.matchedIndices, [0])
  assert.equal(result.sectionText.includes('SKILL-MARK-ALPHA-NODE'), true)
  assert.equal(result.sectionText.includes('SKILL-MARK-BETA-NODE'), false)
  assert.equal(result.sectionText.includes('reference'), true)
  assert.equal(result.sectionText.includes('steps'), true)
  assert.equal(JSON.stringify(inputs), snapshot)
})

test('negative', () => {
  const noHit = { autoLoad: true, context: 'routine administrative update', skills: makeSkills() }
  const r0 = computeAutoLoad(noHit, substringMatcher)
  assert.equal(r0.status, 'no-match')
  assert.deepEqual(r0.matchedIndices, [])
  assert.equal(r0.sectionText, '')
  let calls = 0
  const matcher = (args) => {
    calls += 1
    return substringMatcher(args)
  }
  const off = { autoLoad: false, context: 'synthetic encounter: triage prioritization for an abstract task', skills: makeSkills() }
  const r1 = computeAutoLoad(off, matcher)
  assert.equal(r1.status, 'disabled')
  assert.deepEqual(r1.matchedIndices, [])
  assert.equal(r1.sectionText, '')
  assert.equal(calls, 0)
})

test('description-change-is-boundary', () => {
  const skills = makeSkills()
  const base = { autoLoad: true, context: 'synthetic encounter: triage prioritization for an abstract task', skills }
  const first = computeAutoLoad(base, substringMatcher)
  const changed = { autoLoad: true, context: base.context, skills: [{ ...skills[0], description: 'billing documentation' }, skills[1]] }
  const second = computeAutoLoad(changed, substringMatcher)
  assert.equal(first.status, 'loaded')
  assert.equal(first.sectionText.includes('SKILL-MARK-ALPHA-NODE'), true)
  assert.equal(second.status, 'no-match')
  assert.equal(second.sectionText, '')
})

test('host-policy-and-input-requirements', () => {
  const valid = { autoLoad: true, context: 'triage prioritization', skills: makeSkills() }
  const noPolicy = computeAutoLoad(valid, null)
  assert.equal(noPolicy.status, 'blocked')
  assert.deepEqual(noPolicy.missing, ['matcher'])
  assert.equal(noPolicy.sectionText, '')
  const noSwitch = computeAutoLoad({ context: 'triage prioritization', skills: [] }, () => true)
  assert.equal(noSwitch.status, 'blocked')
  assert.deepEqual(noSwitch.missing, ['autoLoad'])
  const invalid = validateAutoLoadInputs({ autoLoad: true, context: 5, skills: [{ description: 'triage prioritization' }] })
  assert.equal(invalid.ok, false)
  assert.deepEqual(invalid.missing, ['context', 'skills[0].content'])
  const disabledNoPolicy = computeAutoLoad({ autoLoad: false, context: '', skills: [] }, null)
  assert.equal(disabledNoPolicy.status, 'disabled')
  const nonBoolean = computeAutoLoad(valid, () => 'yes')
  assert.equal(nonBoolean.status, 'blocked')
  assert.deepEqual(nonBoolean.missing, ['matcher'])
  const throwing = computeAutoLoad(valid, () => { throw Error('policy failed') })
  assert.equal(throwing.status, 'blocked')
  assert.equal(throwing.sectionText, '')
})

test('match-uses-description-not-name-or-order', () => {
  const skills = makeSkills()
  const reordered = [
    { ...skills[1], id: 'renamed-beta', name: 'Renamed beta' },
    { ...skills[0], id: 'renamed-alpha', name: 'Renamed alpha' },
  ]
  const seen = []
  const matcher = (args) => {
    seen.push(args)
    return args.context.includes(args.description)
  }
  const result = computeAutoLoad({ autoLoad: true, context: 'synthetic encounter: triage prioritization for an abstract task', skills: reordered }, matcher)
  assert.equal(result.status, 'loaded')
  assert.deepEqual(result.matchedIndices, [1])
  assert.equal(result.sectionText.includes('SKILL-MARK-ALPHA-NODE'), true)
  assert.equal(result.sectionText.includes('SKILL-MARK-BETA-NODE'), false)
  assert.equal(seen.length, 2)
  assert.deepEqual(Object.keys(seen[0]).sort(), ['context', 'description'])
})

let rcCounter = 0
function uniqueRunTag() {
  rcCounter += 1
  if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `rc-${Date.now()}-${rcCounter}`
}

function collectStrings(value, parts, seen, depth) {
  if (depth > 12 || value === null || value === undefined) return
  if (typeof value === 'string') { parts.push(value); return }
  if (typeof value !== 'object') return
  if (seen.includes(value)) return
  seen.push(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) collectStrings(value[i], parts, seen, depth + 1)
    return
  }
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i += 1) collectStrings(value[keys[i]], parts, seen, depth + 1)
}

function assembledText(assembled) {
  const parts = []
  if (assembled && typeof assembled === 'object') {
    collectStrings(assembled.sections, parts, [], 0)
    if (parts.length === 0) collectStrings(assembled, parts, [], 0)
  }
  return parts.join('\n')
}

export async function runtimeCheck(ctx, assert) {
  let svc
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') svc = ctx.reflect.get('medAutoLoadSkills')
  } catch (error) {
    svc = undefined
  }
  if (!svc && ctx.medAutoLoadSkills) svc = ctx.medAutoLoadSkills
  assert.ok(svc && typeof svc.setInputs === 'function' && typeof svc.setMatcher === 'function', 'medAutoLoadSkills service must be mounted')
  const tag = uniqueRunTag()
  const alphaMark = `ALPHA-${tag}`
  const betaMark = `BETA-${tag}`
  const matchDescription = `triage prioritization ${tag}`
  const otherDescription = `billing documentation ${tag}`
  const context = `synthetic state ${tag}: ${matchDescription}; treatment completion`
  const skills = [
    { id: 'alpha', name: 'Alpha module', description: matchDescription, content: { mark: alphaMark, actions: ['complete ordered actions', 'verify disposition'] } },
    { id: 'beta', name: 'Beta module', description: otherDescription, content: { mark: betaMark, actions: ['billing only'] } },
  ]
  const skillsSnapshot = JSON.stringify(skills)
  let matcherCalls = 0
  const matcher = ({ description, context: currentContext }) => {
    matcherCalls += 1
    return currentContext.includes(description)
  }
  try {
    const matcherSet = svc.setMatcher(matcher)
    assert.equal(matcherSet.ok, true, 'host matcher must be accepted')
    const firstSet = svc.setInputs({ autoLoad: true, context, skills })
    assert.equal(firstSet.ok, true, 'synthetic inputs must be accepted')
    const assemblyOne = await ctx.systemPrompt.assemble({})
    const textOne = assembledText(assemblyOne)
    assert.equal(textOne.includes(alphaMark), true, 'matching module reference must appear in assembled system prompt')
    assert.equal(textOne.includes(betaMark), false, 'non-matching module reference must not appear')
    assert.equal(textOne.includes('complete ordered actions'), true, 'structured reference content must be preserved')
    const changedSkills = [{ ...skills[0], description: otherDescription }, skills[1]]
    const secondSet = svc.setInputs({ autoLoad: true, context, skills: changedSkills })
    assert.equal(secondSet.ok, true)
    const assemblyTwo = await ctx.systemPrompt.assemble({})
    const textTwo = assembledText(assemblyTwo)
    assert.equal(textTwo.includes(alphaMark), false, 'changing only the module description must remove the appended reference')
    const thirdSet = svc.setInputs({ autoLoad: true, context, skills })
    assert.equal(thirdSet.ok, true)
    const assemblyThree = await ctx.systemPrompt.assemble({})
    const textThree = assembledText(assemblyThree)
    assert.equal(textThree.includes(alphaMark), true, 'restoring the matching description must restore the reference')
    const callsBeforeDisabled = matcherCalls
    const offSet = svc.setInputs({ autoLoad: false, context, skills })
    assert.equal(offSet.ok, true)
    const assemblyFour = await ctx.systemPrompt.assemble({})
    const textFour = assembledText(assemblyFour)
    assert.equal(textFour.includes(alphaMark), false, 'disabling auto-load must remove the reference')
    assert.equal(matcherCalls, callsBeforeDisabled, 'disabling auto-load must skip matcher invocation')
    assert.equal(JSON.stringify(skills), skillsSnapshot, 'the control must not mutate the skill library')
  } finally {
    svc.reset()
  }
}