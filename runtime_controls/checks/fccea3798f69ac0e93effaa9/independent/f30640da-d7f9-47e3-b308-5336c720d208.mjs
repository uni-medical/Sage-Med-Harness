// Independent acceptance for the multi-round ICD candidate orchestration Entry.
// It exercises the installed plugin through the real DSH host context and the real
// deterministic Agent task driver; it never imports the Entry's source or self-tests.

const SERVICE_KEY = 'icdagentOrchestrator'
const NOTE = 'Patient has type 2 diabetes mellitus, diet controlled.'

/** Only look at model-visible text blocks; request metadata is not prompt content. */
function messageText(message) {
  if (typeof message?.content === 'string') return message.content
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
    .join('\n')
}

function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_KEY)
  assert.ok(service && typeof service === 'object', 'installed Entry must expose the ' + SERVICE_KEY + ' service')
  assert.equal(service.name, SERVICE_KEY)
  assert.equal(typeof service.run, 'function', 'orchestrator must expose run()')
  assert.equal(typeof service.defaultVerifier, 'function', 'orchestrator must expose the two-step verifier')
  assert.equal(typeof service.mergeAccepted, 'function', 'orchestrator must expose stable accepted-code merging')
  return service
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration')
  const service = requireService(ctx, assert)
  assert.equal(service.defaultRounds, 2, 'paper default is two verification rounds')
  assert.equal(typeof entryId, 'string')

  const descriptions = {
    'E11.9': 'Type 2 diabetes mellitus without complications',
    'Z99.9': 'Encounter for unspecified reason',
  }
  const generated = []
  const verified = []
  const result = await service.run({
    sourceText: NOTE,
    rounds: 2,
    generate({ round, retryCodes }) {
      generated.push({ round, retry: retryCodes.map((item) => item.code) })
      if (round === 1) {
        return (
          '|E11.9| E11.9 is supported because the note documents type 2 diabetes mellitus, diet controlled.\n\n' +
          '|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.'
        )
      }
      assert.deepEqual(retryCodes.map((item) => item.code), ['Z99.9'])
      assert.equal(retryCodes[0].description, descriptions['Z99.9'])
      return (
        '|Z99.9| Z99.9 is supported because the note documents type 2 diabetes mellitus, diet controlled, ' +
        'and the encounter is documented.'
      )
    },
    describe: (code) => descriptions[code],
    verify(args) {
      verified.push({ code: args.code, round: args.round, description: args.description })
      if (args.round === 1 && args.code === 'Z99.9') {
        return { accepted: false, reason: 'rationale has no evidence in the source note' }
      }
      return service.defaultVerifier(args)
    },
  })

  // The rejected candidate is the only reason a second generation round exists.
  assert.deepEqual(generated, [
    { round: 1, retry: [] },
    { round: 2, retry: ['Z99.9'] },
  ])
  assert.deepEqual(verified, [
    { code: 'E11.9', round: 1, description: descriptions['E11.9'] },
    { code: 'Z99.9', round: 1, description: descriptions['Z99.9'] },
    { code: 'Z99.9', round: 2, description: descriptions['Z99.9'] },
  ])
  assert.deepEqual(result.history, [
    { round: 1, produced: 2, accepted: ['E11.9'], rejected: ['Z99.9'] },
    { round: 2, produced: 1, accepted: ['Z99.9'], rejected: [] },
  ])
  assert.deepEqual(result.accepted.map((item) => item.code), ['E11.9', 'Z99.9'])
  assert.deepEqual(result.rejected.map((item) => item.code), ['Z99.9'])
  assert.equal(result.rejected[0].reason, 'rationale has no evidence in the source note')
  assert.equal(result.rounds, 2)

  // No rejected candidate means immediate termination, even when more rounds are allowed.
  let calls = 0
  const single = await service.run({
    sourceText: NOTE,
    generate() {
      calls += 1
      return (
        '|E11.9| The note documents type 2 diabetes mellitus, diet controlled, consistent with E11.9.\n\n' +
        'Conclusion: the note documents diabetes mellitus type 2.'
      )
    },
  })
  assert.equal(calls, 1, 'the workflow must stop when the first round rejects nothing')
  assert.equal(single.history.length, 1)
  assert.deepEqual(single.accepted.map((item) => item.code), ['E11.9'])
  assert.equal(single.rejected.length, 0)
  assert.equal(single.rounds, 2)

  // The default verifier checks both evidence existence and support for the candidate.
  const noEvidence = await service.run({
    sourceText: NOTE,
    rounds: 1,
    generate: () => '|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.',
  })
  assert.equal(noEvidence.accepted.length, 0)
  assert.equal(noEvidence.rejected.length, 1)
  assert.match(noEvidence.rejected[0].reason, /source/i)

  const noSupport = await service.run({
    sourceText: NOTE,
    rounds: 1,
    describe: () => 'Unspecified encounter',
    generate: () => '|Z99.9| The note documents type 2 diabetes mellitus, diet controlled.',
  })
  assert.equal(noSupport.accepted.length, 0)
  assert.equal(noSupport.rejected.length, 1)
  assert.match(noSupport.rejected[0].reason, /candidate|description/i)

  // Stable final merge, boundary validation and malformed callback handling.
  assert.deepEqual(
    service.mergeAccepted([
      { code: 'E11.9', rationale: 'first' },
      { code: 'E11.9', rationale: 'duplicate' },
      { code: 'Z99.9', rationale: 'second' },
    ]).map((item) => item.code),
    ['E11.9', 'Z99.9'],
  )
  assert.throws(() => service.mergeAccepted([{ code: '' }]), /code/i)
  await assert.rejects(service.run({ sourceText: NOTE, rounds: 0, generate: () => '' }), /rounds/i)
  await assert.rejects(service.run({ sourceText: NOTE, rounds: 9, generate: () => '' }), /rounds/i)
  await assert.rejects(service.run({ sourceText: '', generate: () => '' }), /sourceText/i)
  await assert.rejects(service.run({ sourceText: NOTE, generate: () => 42 }), /string/i)
  await assert.rejects(
    service.run({ sourceText: NOTE, rounds: 1, generate: () => '|E11.9| E11.9 is supported.', verify: () => null }),
    /object/i,
  )
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration')
  const service = requireService(ctx, assert)
  assert.equal(typeof entryId, 'string')
  assert.equal(typeof runTask, 'function')

  // A real service call in this fresh integration Profile, before any Agent task.
  const direct = await service.run({
    sourceText: NOTE,
    rounds: 1,
    generate: () => '|E11.9| The note documents type 2 diabetes mellitus, diet controlled, consistent with E11.9.',
  })
  assert.deepEqual(direct.accepted.map((item) => item.code), ['E11.9'])

  const prompt =
    'Apply the ICD multi-round coding workflow to this clinical note: "Patient has type 2 diabetes mellitus, diet controlled." ' +
    'For every candidate code, require a rationale grounded in the note and verify that the rationale supports the code. ' +
    'Write one candidate per paragraph with its code in pipe delimiters, for example |E11.9|. Do not add a summary paragraph.'

  // Round 1 accepts E11.9 and rejects Z99.9; round 2 only has to repair Z99.9.
  const first = await runTask({
    prompt,
    responses: [
      '|E11.9| E11.9 is supported because the note documents type 2 diabetes mellitus, diet controlled.\n\n' +
        '|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.',
      '|Z99.9| Z99.9 is supported because the note documents type 2 diabetes mellitus, diet controlled, and the encounter is documented.',
      '|Z99.9| Z99.9 is supported because the note documents type 2 diabetes mellitus, diet controlled, and the encounter is documented.',
    ],
  })
  assert.ok(first.requests.length >= 2, 'a rejected candidate must cause a second real model request, not just a service return value')
  const firstRequest = first.requests[0]
  const retryRequest = first.requests[1]
  assert.ok(
    retryRequest.messages.some((message) => messageText(message).includes('Patient has type 2 diabetes mellitus')),
    'the regeneration request must keep the clinical note in context',
  )

  const firstUserTexts = new Set(
    firstRequest.messages.filter((message) => message.role === 'user').map(messageText),
  )
  const addedUserTexts = retryRequest.messages
    .filter((message) => message.role === 'user')
    .map(messageText)
    .filter((text) => !firstUserTexts.has(text))
  const retryText = addedUserTexts.find((text) => text.includes('Z99.9'))
  assert.ok(retryText, 'the second model request must add a user turn carrying the rejected code back to the generator')
  assert.match(retryText, /regenerat|rewrit|revis|retry|重写|重新生成|再生成|修正/i)
  assert.equal(first.requests.length, 2, 'the workflow must stop after the second round accepts all candidates')

  // A clean first round must not produce a gratuitous second round.
  const clean = await runTask({
    prompt,
    responses: [
      '|E11.9| E11.9 is supported because the note documents type 2 diabetes mellitus, diet controlled.',
      '|Z99.9| Z99.9 is supported because the note documents type 2 diabetes mellitus, diet controlled, and the encounter is documented.',
    ],
  })
  assert.equal(clean.requests.length, 1, 'a first round with no rejection must finish without an extra model request')
}