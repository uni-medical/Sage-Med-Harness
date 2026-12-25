function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text) } catch { return raw }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return raw }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content) } catch { return raw }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text) } catch { return raw }
  }
  return raw
}

async function invokeTool(ctx, assert, name, args) {
  const callId = globalThis.crypto.randomUUID()
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  })
  assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results')
  const hit = batch.results.find(item => item.callId === callId)
  assert.ok(hit, 'missing tool result for ' + name)
  return hit.result
}

function findToolCall(result, assert, name) {
  const calls = result.events.filter(event => event?.type === 'tool/call' && event?.data?.name === name)
  assert.equal(calls.length, 1, 'expected exactly one tool call for ' + name)
  const call = calls[0]
  assert.ok(typeof call?.data?.callId === 'string' && call.data.callId.length > 0, 'missing callId for ' + name)
  return call
}

function findToolResultPayload(result, assert, callId) {
  const message = result.events.find(event => event?.type === 'tool/result' && event?.data?.message?.toolCallId === callId)?.data?.message
  assert.ok(message, 'missing tool result for call ' + callId)
  assert.notEqual(message.isError, true, message.error?.message)
  return unwrap(message.content)
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role)
  }

  const defs = await ctx.tools.definitions()
  assert.ok(Array.isArray(defs), 'tool definitions must be an array')
  const names = defs.map(item => item.name)
  assert.ok(names.includes('preDisplayVerificationVerify'), 'verify tool must be registered')
  assert.ok(names.includes('preDisplayVerificationGate'), 'gate tool must be registered')

  const goodId = 'rc-good-' + globalThis.crypto.randomUUID()
  const goodDraft = {
    text: 'Patients report 42 [T1] and 30 [T2], and the narrative says "nausea was common".',
    terms: ['nausea'],
    comparisons: [{ left: 'T1', right: 'T2', claim: 'difference' }]
  }
  const goodRows = [
    { tag: 'T1', value: 42, n: 20, interval: [0.4, 0.6], text: 'Posts report nausea was common.', terms: ['Nausea'] },
    { tag: 'T2', value: 30, n: 20, interval: [0.2, 0.35], text: 'Other posts.', terms: ['Fatigue'] }
  ]
  const goodSources = ['The narrative says nausea was common after use.']

  const verifyGood = await invokeTool(ctx, assert, 'preDisplayVerificationVerify', {
    draftId: goodId,
    draft: goodDraft,
    toolRows: goodRows,
    sourceSentences: goodSources
  })
  assert.equal(verifyGood.isError, false, verifyGood.error?.message)
  const vg = verifyGood.value
  assert.equal(vg.status, 'verified')
  assert.equal(vg.verified, true)
  assert.equal(vg.unverified, false)
  assert.equal(vg.revisionsUsed, 0)
  assert.equal(vg.issues.length, 0)
  assert.equal(vg.delivery.content, goodDraft.text)
  assert.equal(vg.delivery.unverified, false)
  assert.equal(vg.delivery.marker, null)

  const gateGood = await invokeTool(ctx, assert, 'preDisplayVerificationGate', { draftId: goodId })
  assert.equal(gateGood.isError, false, gateGood.error?.message)
  const gg = gateGood.value
  assert.equal(gg.allowed, true)
  assert.equal(gg.status, 'verified')
  assert.equal(gg.verified, true)
  assert.equal(gg.unverified, false)
  assert.equal(gg.delivery.content, goodDraft.text)
  assert.equal(gg.delivery.content.includes('[unverified]'), false)

  const badId = 'rc-bad-' + globalThis.crypto.randomUUID()
  const badDraft = { text: 'Posts report 43 [T1].' }
  const badArgs = {
    draftId: badId,
    draft: badDraft,
    toolRows: [{ tag: 'T1', value: 42 }],
    sourceSentences: []
  }

  const bad1 = await invokeTool(ctx, assert, 'preDisplayVerificationVerify', badArgs)
  assert.equal(bad1.isError, false, bad1.error?.message)
  assert.equal(bad1.value.status, 'revision-required')
  assert.equal(bad1.value.verified, false)
  assert.equal(bad1.value.unverified, false)
  assert.equal(bad1.value.revisionsUsed, 1)
  assert.equal(bad1.value.delivery, null)
  assert.ok(bad1.value.issues.length > 0)

  const gateBad1 = await invokeTool(ctx, assert, 'preDisplayVerificationGate', { draftId: badId })
  assert.equal(gateBad1.isError, false, gateBad1.error?.message)
  assert.equal(gateBad1.value.allowed, false)
  assert.equal(gateBad1.value.status, 'revision-required')
  assert.equal(gateBad1.value.delivery, null)

  const bad2 = await invokeTool(ctx, assert, 'preDisplayVerificationVerify', badArgs)
  assert.equal(bad2.isError, false, bad2.error?.message)
  assert.equal(bad2.value.status, 'revision-required')
  assert.equal(bad2.value.revisionsUsed, 2)
  assert.equal(bad2.value.delivery, null)

  const bad3 = await invokeTool(ctx, assert, 'preDisplayVerificationVerify', badArgs)
  assert.equal(bad3.isError, false, bad3.error?.message)
  assert.equal(bad3.value.status, 'unverified')
  assert.equal(bad3.value.verified, false)
  assert.equal(bad3.value.unverified, true)
  assert.equal(bad3.value.revisionsUsed, 2)
  assert.ok(bad3.value.delivery !== null)
  assert.equal(bad3.value.delivery.unverified, true)
  assert.equal(bad3.value.delivery.marker, '[unverified]')
  assert.equal(bad3.value.delivery.content, '[unverified]\n' + badDraft.text)

  const gateBadFinal = await invokeTool(ctx, assert, 'preDisplayVerificationGate', { draftId: badId })
  assert.equal(gateBadFinal.isError, false, gateBadFinal.error?.message)
  assert.equal(gateBadFinal.value.allowed, true)
  assert.equal(gateBadFinal.value.status, 'unverified')
  assert.equal(gateBadFinal.value.unverified, true)
  assert.equal(gateBadFinal.value.delivery.content, '[unverified]\n' + badDraft.text)

  const ruleCases = [
    {
      name: 'untagged-number',
      draft: { text: 'Posts report 42 [T1] across 3 groups.' },
      rows: [{ tag: 'T1', value: 42 }],
      sources: []
    },
    {
      name: 'quote-not-found',
      draft: { text: 'They wrote "never in source" while 42 [T1].' },
      rows: [{ tag: 'T1', value: 42 }],
      sources: ['Different sentence entirely.']
    },
    {
      name: 'term-not-found',
      draft: { text: '42 [T1].', terms: ['rare rash'] },
      rows: [{ tag: 'T1', value: 42, terms: ['Nausea'] }],
      sources: ['Vomiting after use.']
    },
    {
      name: 'difference-unsupported',
      draft: { text: 'Comparison.', comparisons: [{ left: 'A', right: 'B', claim: 'difference' }] },
      rows: [
        { tag: 'A', value: 50, n: 20, interval: [0.4, 0.6] },
        { tag: 'B', value: 30, n: 20, interval: [0.35, 0.5] }
      ],
      sources: []
    },
    {
      name: 'too-few-posts',
      draft: { text: 'Comparison.', comparisons: [{ left: 'A', right: 'S', claim: 'difference' }] },
      rows: [
        { tag: 'A', value: 50, n: 20, interval: [0.4, 0.6] },
        { tag: 'S', value: 50, n: 9, interval: [0.8, 0.9] }
      ],
      sources: []
    }
  ]

  for (const ruleCase of ruleCases) {
    const ruleId = 'rc-' + ruleCase.name + '-' + globalThis.crypto.randomUUID()
    const ruleResult = await invokeTool(ctx, assert, 'preDisplayVerificationVerify', {
      draftId: ruleId,
      draft: ruleCase.draft,
      toolRows: ruleCase.rows,
      sourceSentences: ruleCase.sources
    })
    assert.equal(ruleResult.isError, false, ruleResult.error?.message)
    assert.equal(ruleResult.value.status, 'revision-required', ruleCase.name)
    assert.equal(ruleResult.value.revisionsUsed, 1, ruleCase.name)
    assert.equal(ruleResult.value.delivery, null, ruleCase.name)
    assert.ok(ruleResult.value.issues.length > 0, ruleCase.name)
  }

  const missingId = 'rc-missing-' + globalThis.crypto.randomUUID()
  const missingGate = await invokeTool(ctx, assert, 'preDisplayVerificationGate', { draftId: missingId })
  assert.equal(missingGate.isError, false, missingGate.error?.message)
  assert.equal(missingGate.value.allowed, false)
  assert.equal(missingGate.value.status, 'missing')
  assert.equal(missingGate.value.delivery, null)

  const invalidId = 'rc-invalid-' + globalThis.crypto.randomUUID()
  const invalidResult = await invokeTool(ctx, assert, 'preDisplayVerificationVerify', {
    draftId: invalidId,
    draft: {},
    toolRows: [],
    sourceSentences: []
  })
  assert.equal(invalidResult.isError, true)
  assert.ok(invalidResult.error)
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role)
  }

  const defs = await ctx.tools.definitions()
  assert.ok(Array.isArray(defs), 'tool definitions must be an array')
  const names = defs.map(item => item.name)
  assert.ok(names.includes('preDisplayVerificationVerify'), 'verify tool must be registered')
  assert.ok(names.includes('preDisplayVerificationGate'), 'gate tool must be registered')

  const goodId = 'it-good-' + globalThis.crypto.randomUUID()
  const goodDraft = {
    text: 'Patients report 42 [T1] and 30 [T2], and the narrative says "nausea was common".',
    terms: ['nausea'],
    comparisons: [{ left: 'T1', right: 'T2', claim: 'difference' }]
  }
  const goodArgs = {
    draftId: goodId,
    draft: goodDraft,
    toolRows: [
      { tag: 'T1', value: 42, n: 20, interval: [0.4, 0.6], text: 'Posts report nausea was common.', terms: ['Nausea'] },
      { tag: 'T2', value: 30, n: 20, interval: [0.2, 0.35], text: 'Other posts.', terms: ['Fatigue'] }
    ],
    sourceSentences: ['The narrative says nausea was common after use.']
  }

  const goodRun = await runTask({
    prompt: 'Verify the prepared draft before display, then check the display gate for that draft.',
    responses: [
      { tool: 'preDisplayVerificationVerify', arguments: goodArgs },
      { tool: 'preDisplayVerificationGate', arguments: { draftId: goodId } },
      'The verified draft is ready for display.'
    ]
  })
  assert.ok(Array.isArray(goodRun.requests), 'runTask requests must be an array')
  assert.ok(goodRun.requests.length >= 2, 'expected at least two model requests for tool use')
  assert.ok(Array.isArray(goodRun.events), 'runTask events must be an array')

  const goodVerifyCall = findToolCall(goodRun, assert, 'preDisplayVerificationVerify')
  const goodGateCall = findToolCall(goodRun, assert, 'preDisplayVerificationGate')

  const goodVerifyPayload = findToolResultPayload(goodRun, assert, goodVerifyCall.data.callId)
  assert.equal(goodVerifyPayload.status, 'verified')
  assert.equal(goodVerifyPayload.verified, true)
  assert.equal(goodVerifyPayload.unverified, false)
  assert.equal(goodVerifyPayload.revisionsUsed, 0)
  assert.equal(goodVerifyPayload.delivery.content, goodDraft.text)
  assert.equal(goodVerifyPayload.delivery.unverified, false)
  assert.equal(goodVerifyPayload.delivery.marker, null)

  const goodGatePayload = findToolResultPayload(goodRun, assert, goodGateCall.data.callId)
  assert.equal(goodGatePayload.allowed, true)
  assert.equal(goodGatePayload.status, 'verified')
  assert.equal(goodGatePayload.verified, true)
  assert.equal(goodGatePayload.unverified, false)
  assert.equal(goodGatePayload.delivery.content, goodDraft.text)

  const badId = 'it-bad-' + globalThis.crypto.randomUUID()
  const badDraft = { text: 'Posts report 43 [T1].' }
  const badArgs = {
    draftId: badId,
    draft: badDraft,
    toolRows: [{ tag: 'T1', value: 42 }],
    sourceSentences: []
  }

  const badRun = await runTask({
    prompt: 'Verify the prepared draft before display, then check the display gate for that draft.',
    responses: [
      { tool: 'preDisplayVerificationVerify', arguments: badArgs },
      { tool: 'preDisplayVerificationGate', arguments: { draftId: badId } },
      'The draft is blocked pending revision.'
    ]
  })
  assert.ok(Array.isArray(badRun.requests), 'runTask requests must be an array')
  assert.ok(badRun.requests.length >= 2, 'expected at least two model requests for tool use')
  assert.ok(Array.isArray(badRun.events), 'runTask events must be an array')

  const badVerifyCall = findToolCall(badRun, assert, 'preDisplayVerificationVerify')
  const badGateCall = findToolCall(badRun, assert, 'preDisplayVerificationGate')

  const badVerifyPayload = findToolResultPayload(badRun, assert, badVerifyCall.data.callId)
  assert.equal(badVerifyPayload.status, 'revision-required')
  assert.equal(badVerifyPayload.verified, false)
  assert.equal(badVerifyPayload.unverified, false)
  assert.equal(badVerifyPayload.revisionsUsed, 1)
  assert.equal(badVerifyPayload.delivery, null)
  assert.ok(badVerifyPayload.issues.length > 0)

  const badGatePayload = findToolResultPayload(badRun, assert, badGateCall.data.callId)
  assert.equal(badGatePayload.allowed, false)
  assert.equal(badGatePayload.status, 'revision-required')
  assert.equal(badGatePayload.delivery, null)
}
