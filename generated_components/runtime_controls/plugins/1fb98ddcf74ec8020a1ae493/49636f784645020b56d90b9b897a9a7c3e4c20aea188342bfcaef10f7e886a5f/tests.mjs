// LOCKED: false
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyDraft, stepVerification } from './index.mjs'
test('positive', () => {
  const draft = { text: 'Posts report 42 [T1].' }
  const toolRows = [{ tag: 'T1', value: 41 }]
  const sourceSentences = []
  const first = verifyDraft({ draft, toolRows, sourceSentences })
  assert.equal(first.ok, false)
  assert.deepEqual(first.issues.map(item => item.code), ['number-mismatch'])
  const a = stepVerification({ draft, toolRows, sourceSentences })
  assert.equal(a.status, 'revision-required')
  assert.equal(a.revisionsUsed, 1)
  assert.equal(a.delivery, null)
  assert.equal(a.verified, false)
  assert.equal(a.unverified, false)
  const b = stepVerification({ draft, toolRows, sourceSentences, state: a.state })
  assert.equal(b.status, 'revision-required')
  assert.equal(b.revisionsUsed, 2)
  assert.equal(b.delivery, null)
  const c = stepVerification({ draft, toolRows, sourceSentences, state: b.state })
  assert.equal(c.status, 'unverified')
  assert.equal(c.revisionsUsed, 2)
  assert.equal(c.verified, false)
  assert.equal(c.unverified, true)
  assert.equal(c.state.done, true)
  assert.equal(c.delivery.unverified, true)
  assert.equal(c.delivery.marker, '[unverified]')
  assert.equal(c.delivery.content, '[unverified]\nPosts report 42 [T1].')
})
test('negative', () => {
  const draft = { text: 'Posts report 42 [T1].' }
  const toolRows = [{ tag: 'T1', value: 42 }]
  const sourceSentences = []
  const check = verifyDraft({ draft, toolRows, sourceSentences })
  assert.equal(check.ok, true)
  assert.deepEqual(check.issues, [])
  const result = stepVerification({ draft, toolRows, sourceSentences })
  assert.equal(result.status, 'verified')
  assert.equal(result.verified, true)
  assert.equal(result.unverified, false)
  assert.equal(result.revisionsUsed, 0)
  assert.equal(result.issues.length, 0)
  assert.equal(result.delivery.content, draft.text)
  assert.equal(result.delivery.unverified, false)
  assert.equal(result.delivery.marker, null)
  assert.equal(result.delivery.content.includes('[unverified]'), false)
})
test('tagged-numbers', () => {
  const toolRows = [{ tag: 'T1', value: 42 }, { tag: 'T2', value: 7.5 }]
  const sourceSentences = []
  const ok = verifyDraft({ draft: { text: 'Posts report 42 [T1] and 7.5 [T2].' }, toolRows, sourceSentences })
  assert.equal(ok.ok, true)
  const unknown = verifyDraft({ draft: { text: 'Posts report 42 [T9].' }, toolRows, sourceSentences })
  assert.deepEqual(unknown.issues.map(item => item.code), ['unknown-tag'])
  const wrong = verifyDraft({ draft: { text: 'Posts report 41 [T1].' }, toolRows, sourceSentences })
  assert.deepEqual(wrong.issues.map(item => item.code), ['number-mismatch'])
  assert.deepEqual(wrong.issues[0].detail, { number: 41, tag: 'T1', expected: 42 })
  const untagged = verifyDraft({ draft: { text: 'Posts report 42 [T1] among 3 groups.' }, toolRows, sourceSentences })
  assert.deepEqual(untagged.issues.map(item => item.code), ['untagged-number'])
})
test('quotes', () => {
  const toolRows = [{ tag: 'T1', value: 42, text: 'Posts include nausea was common in this group.' }]
  const sourceSentences = ['Original narrative says nausea was common after the dose.']
  const ok = verifyDraft({ draft: { text: 'They wrote "nausea was common" and 42 [T1].' }, toolRows, sourceSentences })
  assert.equal(ok.ok, true)
  const missing = verifyDraft({ draft: { text: 'They wrote "this was never said" and 42 [T1].' }, toolRows, sourceSentences })
  assert.deepEqual(missing.issues.map(item => item.code), ['quote-not-found'])
  const fromTool = verifyDraft({ draft: { text: 'They wrote "nausea was common in this group" and 42 [T1].' }, toolRows, sourceSentences: [] })
  assert.equal(fromTool.ok, true)
})
test('terms', () => {
  const toolRows = [{ tag: 'T1', value: 42, terms: ['Nausea'] }]
  const sourceSentences = ['Posts describe VOMITING after use.']
  const ok = verifyDraft({ draft: { text: '42 [T1].', terms: ['nausea', 'vomiting'] }, toolRows, sourceSentences })
  assert.equal(ok.ok, true)
  const missing = verifyDraft({ draft: { text: '42 [T1].', terms: ['nausea', 'rare rash'] }, toolRows, sourceSentences })
  assert.deepEqual(missing.issues.map(item => item.code), ['term-not-found'])
  assert.deepEqual(missing.issues[0].detail, { term: 'rare rash' })
})
test('comparisons', () => {
  const toolRows = [
    { tag: 'A', value: 50, n: 20, interval: [0.4, 0.6] },
    { tag: 'B', value: 30, n: 20, interval: [0.2, 0.35] },
    { tag: 'C', value: 45, n: 20, interval: [0.35, 0.55] },
    { tag: 'S', value: 50, n: 9, interval: [0.8, 0.9] },
    { tag: 'D', value: 10, n: 20 },
    { tag: 'E', value: 10 }
  ]
  const sourceSentences = []
  const check = (left, right, claim) => verifyDraft({ draft: { text: 'Comparison.', comparisons: [{ left, right, claim }] }, toolRows, sourceSentences })
  assert.equal(check('A', 'B', 'difference').ok, true)
  assert.equal(check('A', 'C', 'no-difference').ok, true)
  assert.deepEqual(check('A', 'C', 'difference').issues.map(item => item.code), ['difference-unsupported'])
  assert.deepEqual(check('A', 'B', 'no-difference').issues.map(item => item.code), ['no-difference-contradicted'])
  assert.deepEqual(check('A', 'S', 'difference').issues.map(item => item.code), ['too-few-posts'])
  assert.deepEqual(check('D', 'A', 'difference').issues.map(item => item.code), ['missing-interval'])
  assert.deepEqual(check('E', 'A', 'difference').issues.map(item => item.code), ['missing-post-count'])
  assert.deepEqual(check('X', 'A', 'difference').issues.map(item => item.code), ['comparison-unknown-tag'])
  assert.deepEqual(check('A', 'B', 'maybe').issues.map(item => item.code), ['invalid-comparison-claim'])
})
test('revision-then-verified', () => {
  const toolRows = [{ tag: 'T1', value: 41 }]
  const bad = { text: 'Posts report 42 [T1].' }
  const good = { text: 'Posts report 41 [T1].' }
  const first = stepVerification({ draft: bad, toolRows, sourceSentences: [] })
  assert.equal(first.status, 'revision-required')
  const second = stepVerification({ draft: good, toolRows, sourceSentences: [], state: first.state })
  assert.equal(second.status, 'verified')
  assert.equal(second.verified, true)
  assert.equal(second.unverified, false)
  assert.equal(second.revisionsUsed, 1)
  assert.equal(second.delivery.content, good.text)
  assert.equal(second.delivery.unverified, false)
})
test('revision-two-rounds-then-verified', () => {
  const toolRows = [{ tag: 'T1', value: 41 }]
  const bad = { text: 'Posts report 42 [T1].' }
  const good = { text: 'Posts report 41 [T1].' }
  const first = stepVerification({ draft: bad, toolRows, sourceSentences: [] })
  const second = stepVerification({ draft: bad, toolRows, sourceSentences: [], state: first.state })
  assert.equal(second.status, 'revision-required')
  assert.equal(second.revisionsUsed, 2)
  const third = stepVerification({ draft: good, toolRows, sourceSentences: [], state: second.state })
  assert.equal(third.status, 'verified')
  assert.equal(third.unverified, false)
  assert.equal(third.revisionsUsed, 2)
  assert.equal(third.delivery.content, good.text)
})
test('disabled-passthrough', () => {
  const draft = { text: 'Posts report 42 [T1].' }
  const toolRows = [{ tag: 'T1', value: 41 }]
  const result = stepVerification({ draft, toolRows, sourceSentences: [], enabled: false })
  assert.equal(result.status, 'passthrough')
  assert.equal(result.verified, false)
  assert.equal(result.unverified, false)
  assert.equal(result.revisionsUsed, 0)
  assert.deepEqual(result.issues, [])
  assert.equal(result.delivery.content, draft.text)
  assert.equal(result.delivery.unverified, false)
  assert.equal(result.delivery.marker, null)
  assert.equal(result.state.done, true)
})
test('invalid-input', () => {
  assert.throws(() => verifyDraft(null), TypeError)
  assert.throws(() => verifyDraft({ draft: null, toolRows: [], sourceSentences: [] }), TypeError)
  assert.throws(() => verifyDraft({ draft: { text: 'x' }, toolRows: 'no', sourceSentences: [] }), TypeError)
  assert.throws(() => verifyDraft({ draft: { text: 'x', terms: 'no' }, toolRows: [], sourceSentences: [] }), TypeError)
  assert.throws(() => verifyDraft({ draft: { text: 'x' }, toolRows: [{ tag: 'T1', value: '42' }], sourceSentences: [] }), TypeError)
  assert.throws(() => verifyDraft({ draft: { text: 'x' }, toolRows: [{ tag: 'T1', value: 1, interval: [0.1] }], sourceSentences: [] }), TypeError)
  assert.throws(() => stepVerification(null), TypeError)
  assert.throws(() => stepVerification({ draft: { text: 'x' }, toolRows: [], sourceSentences: [], enabled: 'yes' }), TypeError)
  assert.throws(() => stepVerification({ draft: { text: 'x' }, toolRows: [], sourceSentences: [], state: { revisionsUsed: 3 } }), TypeError)
})
export async function runtimeCheck(ctx, assert) {
  const defs = await ctx.tools.definitions()
  assert.ok(Array.isArray(defs), 'tool definitions must be an array')
  const names = defs.map(item => item.name)
  assert.ok(names.includes('preDisplayVerificationVerify'), 'verify tool must be registered')
  assert.ok(names.includes('preDisplayVerificationGate'), 'gate tool must be registered')
  const callTool = async (name, args) => {
    const callId = globalThis.crypto.randomUUID()
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }], signal: new AbortController().signal })
    const hit = batch.results.find(item => item.callId === callId)
    assert.ok(hit, 'missing tool result')
    const toolResult = hit.result
    assert.equal(toolResult.isError, false, toolResult.error?.message)
    return toolResult.value
  }
  const wrongDraftId = globalThis.crypto.randomUUID()
  const wrongDraft = { text: 'Posts report 42 [T1].' }
  const wrongRows = [{ tag: 'T1', value: 41 }]
  const wrongSources = []
  const first = await callTool('preDisplayVerificationVerify', { draftId: wrongDraftId, draft: wrongDraft, toolRows: wrongRows, sourceSentences: wrongSources })
  assert.equal(first.status, 'revision-required')
  assert.equal(first.revisionsUsed, 1)
  assert.equal(first.delivery, null)
  const blocked = await callTool('preDisplayVerificationGate', { draftId: wrongDraftId })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.status, 'revision-required')
  const second = await callTool('preDisplayVerificationVerify', { draftId: wrongDraftId, draft: wrongDraft, toolRows: wrongRows, sourceSentences: wrongSources })
  assert.equal(second.status, 'revision-required')
  assert.equal(second.revisionsUsed, 2)
  const third = await callTool('preDisplayVerificationVerify', { draftId: wrongDraftId, draft: wrongDraft, toolRows: wrongRows, sourceSentences: wrongSources })
  assert.equal(third.status, 'unverified')
  assert.equal(third.unverified, true)
  assert.equal(third.revisionsUsed, 2)
  assert.ok(third.delivery !== null)
  assert.ok(third.delivery.content.startsWith('[unverified]\n'))
  const gated = await callTool('preDisplayVerificationGate', { draftId: wrongDraftId })
  assert.equal(gated.allowed, true)
  assert.equal(gated.status, 'unverified')
  assert.equal(gated.delivery.content, third.delivery.content)
  const goodDraftId = globalThis.crypto.randomUUID()
  const goodDraft = { text: 'Posts report 42 [T1] and say "nausea was common".' }
  const goodRows = [{ tag: 'T1', value: 42, n: 20, interval: [0.4, 0.6] }]
  const goodSources = ['The narrative says nausea was common after use.']
  const verified = await callTool('preDisplayVerificationVerify', { draftId: goodDraftId, draft: goodDraft, toolRows: goodRows, sourceSentences: goodSources })
  assert.equal(verified.status, 'verified')
  assert.equal(verified.verified, true)
  assert.equal(verified.unverified, false)
  assert.equal(verified.revisionsUsed, 0)
  assert.equal(verified.delivery.content, goodDraft.text)
  const passed = await callTool('preDisplayVerificationGate', { draftId: goodDraftId })
  assert.equal(passed.allowed, true)
  assert.equal(passed.status, 'verified')
  assert.equal(passed.delivery.content, goodDraft.text)
  assert.equal(passed.delivery.content.includes('[unverified]'), false)
}