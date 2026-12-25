// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyInteraction,
  cosinSimilarity,
  countWords,
  createMemoryState,
  createPolicy,
  evaluateWriteback,
  normalizeVector,
  renderMemoryPrompt,
  retrieveMemory
} from './index.mjs'

const NL = String.fromCharCode(10)

test('positive', () => {
  const state = createMemoryState()
  const policy = createPolicy({ topK: 10, tau: 0.9, minWords: 2, keywords: ['finding'] })
  const result = applyInteraction(state, 'pos-subject', {
    embedding: [1, 0, 0],
    query: 'first query',
    label: 'first label',
    response: 'a relevant finding observed',
    outCome: 'positive outcome'
  }, policy)
  assert.equal(result.written, true)
  assert.equal(result.decision.novel, true)
  assert.equal(result.decision.lengthOk, true)
  assert.equal(result.decision.keywordOk, true)
  const retrieved = retrieveMemory(state, 'pos-subject', [1, 0, 0], policy.topK)
  assert.equal(retrieved.epesodic.length, 1)
  assert.equal(retrieved.epesodic[0].text, 'a relevant finding observed')
  assert.equal(retrieved.visual.length, 1)
  assert.equal(retrieved.visual[0].label, 'first label')
  assert.ok(retrieved.semantic !== null && retrieved.semantic.turns === 1)
  const prompt = renderMemoryPrompt(retrieved, 'next query')
  assert.ok(prompt.includes('] a relevant finding observed'))
  assert.ok(prompt.includes('] first label'))
  assert.ok(prompt.includes('next query'))
})

test('negative', () => {
  const state = createMemoryState()
  const policy = createPolicy({ topK: 10, tau: 0.9, minWords: 3, keywords: ['finding'] })
  const result = applyInteraction(state, 'neg-subject', {
    embedding: [1, 0, 0],
    query: 'short query',
    label: 'short label',
    response: 'a finding',
    outCome: 'short outcome'
  }, policy)
  assert.equal(result.written, false)
  assert.equal(result.decision.novel, true)
  assert.equal(result.decision.lengthOk, false)
  assert.equal(result.decision.keywordOk, true)
  assert.equal(result.semanticUpdated, true)
  const retrieved = retrieveMemory(state, 'neg-subject', [1, 0, 0], policy.topK)
  assert.equal(retrieved.epesodic.length, 0)
  assert.equal(retrieved.visual.length, 0)
  assert.ok(retrieved.semantic !== null && retrieved.semantic.turns === 1)
  const activePrompt = renderMemoryPrompt(retrieved, 'next query')
  assert.ok(!activePrompt.includes('] a finding'))
  const closed = createMemoryState()
  const baselineRetrieved = retrieveMemory(closed, 'neg-subject', [1, 0, 0], policy.topK)
  const baselinePrompt = renderMemoryPrompt(baselineRetrieved, 'next query')
  assert.equal(baselinePrompt, '')
  assert.ok(activePrompt !== baselinePrompt)
})

test('novelty threshold is strict', () => {
  const state = createMemoryState()
  const seedPolicy = createPolicy({ tau: 0.9, minWords: 1, keywords: [] })
  const seed = applyInteraction(state, 'boundary-subject', {
    embedding: [1, 0, 0],
    response: 'seed text'
  }, seedPolicy)
  assert.equal(seed.written, true)
  const memory = state.subjects.get('boundary-subject')
  const exactPolicy = createPolicy({ tau: 1, minWords: 1, keywords: [] })
  const exact = evaluateWriteback(memory, [1, 0, 0], 'another text', exactPolicy)
  assert.equal(exact.novel, false)
  assert.equal(exact.written, false)
  const belowPolicy = createPolicy({ tau: 0.9, minWords: 1, keywords: [] })
  const belowVector = [0.89, Math.sqrt(1 - 0.89 * 0.89), 0]
  const below = evaluateWriteback(memory, belowVector, 'another text', belowPolicy)
  assert.ok(below.maxSim !== null && Math.abs(below.maxSim - 0.89) < 1e-9)
  assert.equal(below.novel, true)
  assert.equal(below.written, true)
})

test('word and keyword gates are independent', () => {
  const policy = createPolicy({ tau: 0.9, minWords: 2, keywords: ['finding', 'impression'] })
  const tooShort = applyInteraction(createMemoryState(), 'short-subject', {
    embedding: [1, 0, 0],
    response: 'finding'
  }, policy)
  assert.equal(tooShort.written, false)
  assert.equal(tooShort.decision.lengthOk, false)
  assert.equal(tooShort.decision.keywordOk, true)
  const noKeyword = applyInteraction(createMemoryState(), 'nokey-subject', {
    embedding: [1, 0, 0],
    response: 'a long response without target'
  }, policy)
  assert.equal(noKeyword.written, false)
  assert.equal(noKeyword.decision.lengthOk, true)
  assert.equal(noKeyword.decision.keywordOk, false)
  const pass = applyInteraction(createMemoryState(), 'pass-subject', {
    embedding: [1, 0, 0],
    response: 'A FINDING appears here'
  }, policy)
  assert.equal(pass.written, true)
  assert.equal(pass.decision.keywordOk, true)
  const openPolicy = createPolicy({ tau: 0.9, minWords: 1, keywords: [] })
  const open = evaluateWriteback(null, [1, 0, 0], 'any text', openPolicy)
  assert.equal(open.keywordOk, true)
  assert.equal(open.written, true)
})

test('semantic updates every interaction while episodic writeback is selective', () => {
  const state = createMemoryState()
  const policy = createPolicy({ tau: 0.9, minWords: 2, keywords: ['finding'] })
  const first = applyInteraction(state, 'sem-subject', {
    embedding: [1, 0, 0],
    response: 'first finding text'
  }, policy)
  assert.equal(first.written, true)
  const second = applyInteraction(state, 'sem-subject', {
    embedding: [1, 0, 0],
    response: 'second finding text'
  }, policy)
  assert.equal(second.written, false)
  assert.equal(second.decision.novel, false)
  assert.equal(second.semanticUpdated, true)
  const memory = state.subjects.get('sem-subject')
  assert.equal(memory.epesodic.length, 1)
  assert.equal(memory.visual.length, 1)
  assert.equal(memory.semantic.turns, 2)
  assert.ok(memory.semantic.lines[1].includes('second finding text'))
  const retrieved = retrieveMemory(state, 'sem-subject', [1, 0, 0], 10)
  assert.equal(retrieved.epesodic.length, 1)
  assert.equal(retrieved.epesodic[0].text, 'first finding text')
  assert.equal(retrieved.semantic.turns, 2)
})

test('retrieval ranks by cosine similarity and respects topK', () => {
  const state = createMemoryState()
  const policy = createPolicy({ tau: 0.9, minWords: 1, keywords: [] })
  const secondEmbed = [0.5, Math.sqrt(0.75), 0]
  applyInteraction(state, 'rank-subject', {
    embedding: [1, 0, 0],
    response: 'first stored'
  }, policy)
  applyInteraction(state, 'rank-subject', {
    embedding: secondEmbed,
    response: 'second stored'
  }, policy)
  const query = [0.6, 0.8, 0]
  const topOne = retrieveMemory(state, 'rank-subject', query, 1)
  assert.equal(topOne.epesodic.length, 1)
  assert.equal(topOne.epesodic[0].text, 'second stored')
  const topTwo = retrieveMemory(state, 'rank-subject', query, 2)
  assert.equal(topTwo.epesodic.length, 2)
  assert.equal(topTwo.epesodic[0].text, 'second stored')
  assert.equal(topTwo.epesodic[1].text, 'first stored')
})

test('invalid embed and empty store do not writeback', () => {
  const state = createMemoryState()
  const policy = createPolicy()
  assert.equal(normalizeVector([0, 0]), null)
  assert.equal(cosinSimilarity([1, 0], [0, 1]), 0)
  const invalid = applyInteraction(state, 'invalid-subject', {
    embedding: [0, 0],
    response: 'long enough finding'
  }, policy)
  assert.equal(invalid.written, false)
  assert.equal(invalid.decision.reason, 'invalid_embedding')
  const empty = retrieveMemory(state, 'missing-subject', [1, 0, 0], policy.topK)
  assert.equal(empty.epesodic.length, 0)
  assert.equal(empty.visual.length, 0)
  assert.equal(empty.semantic, null)
  assert.equal(renderMemoryPrompt(empty, 'no memory'), '')
  assert.equal(countWords('  one   two  '), 2)
})

function collectText(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const chunks = []
    for (const item of value) {
      const text = collectText(item, depth + 1)
      if (text) chunks.push(text)
    }
    return chunks.join(NL)
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    const chunks = []
    for (const key of Object.keys(value)) {
      const text = collectText(value[key], depth + 1)
      if (text) chunks.push(text)
    }
    return chunks.join(NL)
  }
  return ''
}

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('msmMemCtx')
  assert.ok(service && typeof service.setObservation === 'function', 'msmMemCtx service registered')
  const uid = globalThis.crypto.randomUUID()
  const subject = 'msmMemProbe:' + uid
  const fresh = 'msmMemFresh:' + uid
  const embed = [1, 0, 0]
  const policy = typeof service.getPolicy === 'function' ? service.getPolicy() : {}
  const minWords = Number.isFinite(Number(policy.minWords)) ? Math.floor(Number(policy.minWords)) : 1
  const keywords = Array.isArray(policy.keywords) ? policy.keywords : []
  const keyword = keywords.length > 0 ? keywords[0] : ''
  const responseParts = ['probe', 'response', uid]
  if (keyword) responseParts.push(keyword)
  while (responseParts.length < minWords) responseParts.push('word')
  const response = responseParts.join(' ')
  const rejectedParts = ['rejected', 'response', uid]
  if (keyword) rejectedParts.push(keyword)
  while (rejectedParts.length < minWords) rejectedParts.push('word')
  const rejected = rejectedParts.join(' ')
  try {
    service.setObservation({ subjectId: subject, query: 'query-' + uid, embedding: embed, label: 'label-' + uid })
    const write = service.recordInteraction({
      subjectId: subject,
      response,
      embedding: embed,
      query: 'query-' + uid,
      label: 'label-' + uid,
      outCome: 'outcome-ok'
    })
    assert.equal(write.written, true, JSON.stringify(write))
    assert.equal(write.semanticUpdated, true)
    service.setObservation({ subjectId: subject, query: 'next-' + uid, embedding: embed })
    const positiveText = collectText(await ctx.systemPrompt.assemble({}))
    assert.ok(positiveText.includes('] ' + response), 'next-turn context includes retrieved episodic memory')
    const rejectWrite = service.recordInteraction({
      subjectId: subject,
      response: rejected,
      embedding: embed,
      query: 'next-' + uid
    })
    assert.equal(rejectWrite.written, false, JSON.stringify(rejectWrite))
    assert.equal(rejectWrite.decision.novel, false)
    service.setObservation({ subjectId: subject, query: 'after-reject-' + uid, embedding: embed })
    const negativeText = collectText(await ctx.systemPrompt.assemble({}))
    assert.ok(negativeText.includes('] ' + response))
    assert.ok(!negativeText.includes('] ' + rejected), 'rejected response is not in episodic/visual retrieval')
    service.setObservation({ subjectId: fresh, query: 'fresh-' + uid, embedding: [0, 1, 0] })
    const baselineText = collectText(await ctx.systemPrompt.assemble({}))
    assert.ok(!baselineText.includes('msmMem context'), 'no memory section when mechanism has no retained memory')
    assert.ok(!baselineText.includes(response))
  } finally {
    service.clearSubject({ subjectId: subject })
    service.clearSubject({ subjectId: fresh })
  }
}