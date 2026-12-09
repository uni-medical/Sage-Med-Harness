// LOCKED: false
/**
 * Independent acceptance for the AMD evidence-context extension (role: contextMemory).
 *
 * Paper basis: AMDagent retrieves graph facts (<=2 hops, <=6 facts), decomposes the
 * query with those facts, runs dense retrieval (top 40 per sub-query), deduplicates
 * candidates, reranks with a cross-encoder-style scorer, and keeps the top 8 cited
 * passages as evidence context for the reasoning model. Cleaning/chunking is
 * deterministic (300 chars, 40 overlap) with document/page/source/chunk provenance.
 *
 * Control flow: this entry is a CONTEXT PROVIDER, not a ReAct replacement. Its
 * decision effect is "which evidence text reaches the model prompt". The acceptance
 * therefore asserts (a) the pipeline state changes with real input changes, and
 * (b) the produced cited evidence is present in the real model request of a real
 * Agent turn and changes/clears when the host changes the registered state.
 *
 * The check uses only the installed plugin's real service and the real host:
 * ctx.reflect.get('amdEvidenceContext'), ctx.systemPrompt.assemble and runTask.
 * No fake ctx, no imported pure functions, no network/model access.
 */

const SECTION_PREFIX = 'amdEvidenceContext'
const DECLARED_DEFAULTS = {
  chunkSize: 300,
  chunkOverlap: 40,
  maxGraphHops: 2,
  maxGraphFacts: 6,
  denseTopK: 40,
  finalTopK: 8,
  maxSubQueries: 6,
}

function effectiveCap(service, key) {
  const configured = service && service.config ? service.config[key] : undefined
  return Number.isInteger(configured) && configured > 0 ? configured : DECLARED_DEFAULTS[key]
}

/** Model-visible text of one request: text blocks of messages[].content only. */
function requestText(request) {
  const parts = []
  for (const message of request.messages || []) {
    const content = message.content
    if (typeof content === 'string') {
      parts.push(content)
      continue
    }
    for (const block of Array.isArray(content) ? content : []) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function occurrences(haystack, needle) {
  let count = 0
  let at = haystack.indexOf(needle)
  while (at !== -1) {
    count += 1
    at = haystack.indexOf(needle, at + needle.length)
  }
  return count
}

async function assembleEvidenceText(ctx, assert) {
  const assembled = await ctx.systemPrompt.assemble({})
  const contributions = [
    ...(Array.isArray(assembled.sections) ? assembled.sections : []),
    ...(Array.isArray(assembled.contexts) ? assembled.contexts : []),
  ].filter((entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(SECTION_PREFIX))
  assert.ok(contributions.length > 0, 'assemble() must expose a dynamic prompt contribution named with the ' + SECTION_PREFIX + ' prefix')
  return contributions.map((entry) => String(entry.text ?? '')).join('\n')
}

function assertNoEvidence(service, assert, label) {
  let result
  try { result = service.retrieve() } catch (error) { assert.match(String(error && error.message), /question/i); return }
  assert.ok(result && Array.isArray(result.citations), label + ': retrieve() must return citations or reject a missing question')
  assert.equal(result.citations.length, 0, label + ': retrieve() without a registered question must not reuse stale evidence')
}

function requireService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'checks need the real DSH context')
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'the real host must expose systemPrompt.assemble')
  const service = ctx.reflect.get('amdEvidenceContext')
  assert.ok(service && typeof service === 'object', 'installed plugin must register the declared amdEvidenceContext service')
  for (const method of ['setQuestion', 'registerDocuments', 'addOnlineChunks', 'setGraph', 'retrieve', 'lastResult']) {
    assert.equal(typeof service[method], 'function', 'amdEvidenceContext service must expose ' + method + '()')
  }
  return service
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory')
  const service = requireService(ctx, assert)
  const chunkSize = effectiveCap(service, 'chunkSize')
  const overlap = effectiveCap(service, 'chunkOverlap')
  const finalTopK = effectiveCap(service, 'finalTopK')
  const maxGraphHops = effectiveCap(service, 'maxGraphHops')
  const maxGraphFacts = effectiveCap(service, 'maxGraphFacts')
  const maxSubQueries = effectiveCap(service, 'maxSubQueries')
  assert.ok(overlap < chunkSize, 'effective chunk overlap must be smaller than chunk size: ' + JSON.stringify(service.config ?? null))

  // 1. Deterministic cleaning + recursive chunking with provenance and overlap.
  const marker = 'MARKERQ'
  // '|' keeps the marker a separate token without introducing chunk-text whitespace.
  const longText = 'A'.repeat(chunkSize - 20) + '|' + marker + '|' + 'B'.repeat(chunkSize * 2)
  const registered = service.registerDocuments([{id: 'longdoc', page: 12, source: 'local-guideline', text: longText}])
  assert.ok(registered >= 3, 'a ' + longText.length + '-char document must be split into several chunks, got ' + registered)
  assert.ok(registered <= Math.ceil(longText.length / (chunkSize - overlap)) + 1, 'chunk count must match the configured size/overlap, got ' + registered)
  service.setQuestion(marker)
  const first = service.retrieve()
  assert.ok(first && Array.isArray(first.citations) && Array.isArray(first.passages), 'retrieve() must return citations and passages')
  assert.ok(first.citations.length >= 1, 'a matching query must yield cited passages')
  const longChunks = []
  for (let index = 0; index < first.citations.length; index++) {
    const citation = first.citations[index]
    const passage = first.passages[index]
    assert.equal(citation.docId, passage.docId, 'citation and passage must stay aligned')
    assert.equal(citation.page, 12, 'chunk must keep its page provenance')
    assert.equal(citation.source, 'local-guideline', 'chunk must keep its source provenance')
    assert.ok(typeof citation.ref === 'string' && citation.ref.length > 0, 'every citation needs a reference label')
    assert.ok(typeof passage.text === 'string' && passage.text.length <= chunkSize, 'chunk text must respect the configured chunk size')
    longChunks.push(passage.text)
  }
  assert.ok(longChunks.some((text) => text.includes(marker)), 'the queried content must be retrieved from the split document')
  assert.equal(new Set(first.citations.map((citation) => citation.ref)).size, first.citations.length, 'citation references must be unique')
  const sawOverlap = longChunks.some((left) => longChunks.some((right) => left !== right && right.length >= overlap && left.slice(-overlap) === right.slice(0, overlap)))
  assert.ok(sawOverlap, 'adjacent chunks must share the configured ' + overlap + '-character overlap')
  const repeated = service.retrieve()
  assert.deepEqual(repeated.citations, first.citations, 'retrieval must be deterministic for unchanged state')
  assert.deepEqual(service.lastResult().citations, first.citations, 'lastResult() must expose the actual retrieval trace')

  // 2. Dense candidates are deduplicated by content fingerprint, then capped by finalTopK.
  //    Online chunks go through the same path and keep their own provenance.
  const duplicated = 'intraretinal fluid recurrence requires shortening the anti-VEGF interval'
  service.registerDocuments([
    {id: 'dup-a', page: 3, source: 'dup-source', text: duplicated},
    {id: 'dup-b', page: 5, source: 'dup-source', text: duplicated},
  ])
  service.addOnlineChunks([
    {id: 'online-dup', page: 1, source: 'online:pubmed', text: duplicated},
    {id: 'online-only', page: 2, source: 'online:pubmed', text: 'online update: new anti-VEGF agent guidance for recurrence monitoring'},
  ])
  service.setQuestion('intraretinal fluid recurrence requires shortening the anti-VEGF interval')
  const deduped = service.retrieve()
  const duplicateCopies = deduped.passages.filter((passage) => passage.text.includes(duplicated)).length
  assert.equal(duplicateCopies, 1, 'identical content from local and online sources must be deduplicated to one passage, got ' + duplicateCopies)
  assert.equal(new Set(deduped.passages.map((passage) => passage.text)).size, deduped.passages.length, 'no two cited passages may share the same text')
  service.setQuestion('online update new anti-VEGF agent guidance monitoring')
  const online = service.retrieve()
  assert.ok(online.citations.some((citation) => citation.docId === 'online-only' && citation.source === 'online:pubmed'), 'online evidence must be retrievable with its own source provenance')

  const cappedDocs = Array.from({length: finalTopK + 4}, (_, index) => ({
    id: 'cap-' + index,
    page: index + 1,
    source: 'cap-source',
    text: 'treat and extend interval criteria stable disease variant ' + index + ' no intraretinal fluid',
  }))
  service.registerDocuments(cappedDocs)
  service.addOnlineChunks([])
  service.setQuestion('treat and extend interval criteria')
  const capped = service.retrieve()
  assert.equal(capped.citations.length, Math.min(finalTopK, cappedDocs.length), 'final evidence context must keep the configured top ' + finalTopK + ' passages, got ' + capped.citations.length)
  assert.equal(new Set(capped.citations.map((citation) => citation.ref)).size, capped.citations.length, 'capped citations must keep unique references')
  const scores = capped.citations.map((citation) => citation.score)
  assert.ok(scores.every((score) => typeof score === 'number'), 'reranked citations must expose numeric scores')
  for (let index = 1; index < scores.length; index++) {
    assert.ok(scores[index - 1] >= scores[index], 'reranked citations must be ordered by descending score: ' + JSON.stringify(scores))
  }

  // 3. Graph retrieval obeys the hop cap and the fact cap; facts drive query decomposition.
  const chain = {nodes: ['a', 'b', 'c', 'd', 'e'].map((id) => ({id, label: 'node-' + id})), edges: [
    {from: 'a', to: 'b', relation: 'rel-1'},
    {from: 'b', to: 'c', relation: 'rel-2'},
    {from: 'c', to: 'd', relation: 'rel-3'},
    {from: 'd', to: 'e', relation: 'rel-4'},
  ]}
  service.setGraph(chain, ['a'])
  const chainResult = service.retrieve()
  assert.equal(chainResult.facts.length, Math.min(maxGraphHops, 4, maxGraphFacts), 'graph facts must respect the configured hop cap ' + maxGraphHops + ' and fact cap ' + maxGraphFacts + ', got ' + chainResult.facts.length)
  assert.ok(chainResult.facts.every((fact) => fact.hop <= maxGraphHops), 'no graph fact may exceed the configured hop cap: ' + JSON.stringify(chainResult.facts))
  const star = {
    nodes: [{id: 'hub', label: 'neovascular AMD'}, ...Array.from({length: 10}, (_, index) => ({id: 'leaf-' + index, label: 'anti-VEGF agent ' + index}))],
    edges: Array.from({length: 10}, (_, index) => ({from: 'hub', to: 'leaf-' + index, relation: 'treated_by'})),
  }
  service.setGraph(star, ['hub'])
  service.setQuestion('interval extension criteria')
  const starResult = service.retrieve()
  assert.equal(starResult.facts.length, Math.min(maxGraphFacts, 10), 'graph facts must be capped at ' + maxGraphFacts + ', got ' + starResult.facts.length)
  assert.equal(starResult.subQueries.length, Math.min(maxSubQueries, 1 + starResult.facts.length), 'query decomposition must cap sub-queries at ' + maxSubQueries + ' while adding graph hints, got ' + starResult.subQueries.length)
  assert.equal(starResult.subQueries[0], 'interval extension criteria', 'the first sub-query must be the original question')
  assert.ok(starResult.subQueries.some((subQuery) => subQuery.includes('neovascular AMD treated_by')), 'graph facts must be used as decomposition hints: ' + JSON.stringify(starResult.subQueries))

  // 4. The dynamic prompt contribution carries the current cited evidence; changing
  //    or clearing the registered question changes it, and no stale evidence survives.
  service.registerDocuments([{id: 'prompt-doc', page: 121, source: 'AAO-PPP', text: 'extend the treatment interval when OCT shows no intraretinal fluid'}])
  service.setGraph({nodes: [{id: 'amd', label: 'neovascular AMD'}, {id: 'vegf', label: 'anti-VEGF'}], edges: [{from: 'amd', to: 'vegf', relation: 'treated_by'}]}, ['amd'])
  service.setQuestion('extend the treatment interval no intraretinal fluid')
  const promptResult = service.retrieve()
  const filledText = await assembleEvidenceText(ctx, assert)
  assert.ok(filledText.includes('prompt-doc'), 'assembled prompt must cite the registered document id')
  assert.ok(filledText.includes('AAO-PPP'), 'assembled prompt must cite the document source')
  assert.ok(filledText.includes(promptResult.citations[0].ref), 'assembled prompt must carry the citation reference')
  assert.ok(filledText.includes('extend the treatment interval when OCT shows no intraretinal fluid'), 'assembled prompt must carry the cited passage text')
  assert.ok(filledText.includes('treated_by'), 'assembled prompt must carry the graph fact used for decomposition')
  assert.match(filledText, /(?:^|\D)121(?:\D|$)/)

  service.setQuestion('')
  const emptyText = await assembleEvidenceText(ctx, assert)
  assert.ok(emptyText.trim().length > 0, 'the evidence contribution must stay registered with an explicit empty-state text')
  assert.ok(emptyText !== filledText, 'assembling after clearing the question must produce different evidence text')
  assert.ok(!emptyText.includes('prompt-doc') && !emptyText.includes('AAO-PPP'), 'cleared state must not keep stale evidence in the prompt')
  assertNoEvidence(service, assert, 'runtimeCheck')

  // 5. Input validation boundaries on the real service.
  assert.throws(() => service.registerDocuments('not-an-array'), TypeError)
  assert.throws(() => service.setQuestion(42), TypeError)
  assert.throws(() => service.setGraph({nodes: {}, edges: []}, []), TypeError)
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof runTask, 'function')
  const service = requireService(ctx, assert)

  const passage = 'extend the anti-VEGF interval only when OCT shows no intraretinal fluid at two consecutive visits'
  const promptA = 'Review the evidence context and state whether the anti-VEGF interval should be extended.'
  let traceA
  let traceB

  await runTask({
    prompt: promptA,
    responses: ['The cited evidence supports extending the interval.'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string', 'before() must receive a real Agent handle')
      service.registerDocuments([
        {id: 'aao-ppp', page: 121, source: 'AAO-PPP', text: passage},
        {id: 'euretina-3', page: 9, source: 'EURETINA', text: 'recurrence of fluid requires shortening the interval'},
      ])
      service.addOnlineChunks([])
      service.setGraph({
        nodes: [{id: 'amd', label: 'neovascular AMD'}, {id: 'vegf', label: 'anti-VEGF'}, {id: 'oct', label: 'OCT'}],
        edges: [{from: 'amd', to: 'vegf', relation: 'treated_by'}, {from: 'vegf', to: 'oct', relation: 'monitored_by'}],
      }, ['amd'])
      service.setQuestion('extend anti-VEGF interval when OCT shows no intraretinal fluid')
      traceA = service.retrieve()
      assert.ok(traceA.citations.length >= 1, 'the registered state must produce cited evidence before the turn')
    },
    async after(agent, {requests, events}) {
      assert.ok(agent && typeof agent.id === 'string', 'after() must receive a real Agent handle')
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the Agent turn must make a real model request')
      const assembled = await assembleEvidenceText(ctx, assert)
      assert.ok(assembled.includes(passage), 'the live systemPrompt assembly must expose the cited evidence while the turn runs')
      const body = requestText(requests[0])
      assert.ok(body.includes(promptA), 'the model request must carry the task prompt')
      assert.ok(body.includes(passage), 'the retrieved passage must be injected into the real model request')
      assert.equal(occurrences(body, passage), 1, 'the passage must be injected exactly once in one request')
      assert.ok(body.includes('aao-ppp'), 'the injected evidence must keep the document id')
      assert.ok(body.includes('AAO-PPP'), 'the injected evidence must keep the document source')
      assert.ok(body.includes(traceA.citations[0].ref), 'the injected evidence must keep the citation reference')
      assert.match(body, /(?:^|\D)121(?:\D|$)/)
      assert.ok(body.includes('treated_by'), 'graph facts used for query decomposition must reach the model context')
      assert.ok(events.some((event) => event.type === 'system/message' || event.type === 'user/message'), 'the turn must persist the injected context as a real session event')
      const assistant = events.filter((event) => event.type === 'assistant/message').at(-1)
      assert.ok(assistant, 'the Agent turn must persist an assistant message')
      const assistantText = (assistant.data && assistant.data.message && Array.isArray(assistant.data.message.content) ? assistant.data.message.content : [])
        .filter((block) => block && block.type === 'text').map((block) => block.text).join('')
      assert.ok(assistantText.includes('The cited evidence supports extending the interval.'), 'the deterministic model answer must be the persisted assistant text: ' + JSON.stringify(assistantText))
    },
  })

  // Changing the registered state must change what the model sees; replaced and
  // cleared graph state must not leak stale evidence.
  await runTask({
    prompt: 'Review the updated evidence context for recurrence and answer.',
    responses: ['Shorten the interval.'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string', 'before() must receive a real Agent handle')
      service.registerDocuments([
        {id: 'recur-2024', page: 33, source: 'PubMed-review', text: 'recurrence of intraretinal fluid after extension requires shortening the interval'},
      ])
      service.addOnlineChunks([
        {id: 'online-guideline', page: 2, source: 'online:EURETINA', text: 'online update: recurrence requires shortening the interval'},
      ])
      service.setGraph(null, [])
      service.setQuestion('recurrence of intraretinal fluid requires shortening the interval')
      traceB = service.retrieve()
      assert.ok(traceB.citations.length >= 1, 'the updated state must produce cited evidence')
      assert.ok(traceB.citations.some((citation) => citation.docId === 'recur-2024'), 'local evidence must be cited')
      assert.ok(traceB.citations.some((citation) => citation.docId === 'online-guideline' && citation.source === 'online:EURETINA'), 'online evidence must go through the same citation path')
    },
    after(agent, {requests}) {
      assert.ok(agent && typeof agent.id === 'string', 'after() must receive a real Agent handle')
      const body = requestText(requests[0])
      assert.ok(!body.includes(passage), 'evidence from the replaced document set must not appear')
      assert.ok(!body.includes('aao-ppp'), 'the previous document state must not leak into the new turn')
      assert.ok(body.includes('recur-2024'), 'the new local evidence must reach the model request')
      assert.ok(body.includes('online-guideline'), 'the new online evidence must reach the model request')
      assert.ok(!body.includes('treated_by'), 'cleared graph facts must not keep injecting hints')
    },
  })

  // Cleared input must not fabricate or replay citations.
  await runTask({
    prompt: 'Answer using the evidence context.',
    responses: ['Insufficient evidence.'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string', 'before() must receive a real Agent handle')
      service.setQuestion('')
      assertNoEvidence(service, assert, 'cleared state')
    },
    after(agent, {requests}) {
      assert.ok(agent && typeof agent.id === 'string', 'after() must receive a real Agent handle')
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the cleared state still runs a real Agent turn')
      const body = requestText(requests[0])
      assert.ok(!body.includes('recur-2024') && !body.includes('online-guideline'), 'cleared evidence state must not be replayed to the model')
    },
  })
}