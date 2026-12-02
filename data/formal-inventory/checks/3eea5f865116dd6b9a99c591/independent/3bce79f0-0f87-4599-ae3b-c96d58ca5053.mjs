// Independent acceptance check for dsh-plugin:user/added/9155f1e4bf93697f22075692.
//
// Contract source: AUTO SCIENTISTS (arXiv:2605.28655v2), App. A.6 noise-aware promotion gate
// (Delta = l(p') - l(p*); Delta > M*sigma promotes directly; 0 < Delta <= M*sigma reruns a second
// seed and promotes only if both seeds beat the champion, else records a near-miss; Delta <= 0 is
// discarded; sigma is pooled from duplicate-seed pairs, calibrated at n >= 3 and locked at n = 5)
// and App. A.7 analyst ranking (mu = mean(|Delta|), cold directions get an exploration bonus,
// mu < sigma is deprioritised, queue sorted by the resulting score).
//
// Control flow (why this Entry is an EXTENSION and not a loop replacement): the paper's gate and
// analyst queue are an evaluation/feedback layer that observes experiments produced by an already
// running scientist loop. The Entry therefore keeps the native Agent loop and native tools and
// only publishes `autoscientistsEvalGate` (a queryable service) plus one global `session/event`
// observer. The check drives it through three real entries: (1) the published service API, (2)
// supported, replayable `plugin:` extension records committed to a real store-owned Session, and
// (3) real Agent turns through `runTask` whose next instructions and tool calls are derived from
// the service's own verdict/queue.
//
// Replay contract (the defect this check is written against): the previous build consumed bespoke
// `autoscientists/champion` / `autoscientists/experiment` session events. Those types are not in
// `SessionEventMap` and were appended as REQUIRED events, so the host reader refused the stored log
// (`SessionFormatUnsupportedError`, seq 3). The acceptance interface is therefore:
//   - two ignorable extension records, `plugin:autoscientists-eval-gate/champion` (data `{value}`)
//     and `plugin:autoscientists-eval-gate/experiment`
//     (data `{candidate, axis, direction, confirmValue?}`);
//   - `publishChampion(session, value)` and `publishExperiment(session, input)` append exactly one
//     such record to the real Session through the host's `appendPluginRecord` contract, and the
//     gate state must advance exactly once per record (the global `session/event` listener must not
//     double-apply the record the publisher just committed);
//   - the stored Session must stay readable through `ctx.sessionQuery.readSession` and the records
//     must carry enough JSON to replay the decision.
// The check never appends a session event itself, so a failed run can never leave an unreadable log.
//
// This file is written from that contract only. It never imports the plugin's exported pure
// functions and never copies the plugin's own expectations: the promotion arithmetic is
// recomputed here from observed state, and the ranking is recomputed from the service's own
// experiment log. Sigma is null before three duplicate-seed pairs and equals the pooled estimate
// from three pairs on; the cold bonus and the low-effect penalty are separated with equal-mean
// twin fixtures.

const NUM_TOL = 1e-12

const RECORD_CHAMPION = 'plugin:autoscientists-eval-gate/champion'
const RECORD_EXPERIMENT = 'plugin:autoscientists-eval-gate/experiment'

const SERVICE_METHODS = [
  'setChampion',
  'submit',
  'snapshot',
  'rankedDirections',
  'recordPair',
  'publishChampion',
  'publishExperiment',
]

const near = (a, b, tol) => Math.abs(a - b) <= tol

// Paper formula: sigma = sqrt(sum((l1 - l2)^2) / (2n)) over duplicate-seed pairs.
function pooledNoise(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) return null
  let sum = 0
  for (const pair of pairs) {
    const [a, b] = pair
    sum += (a - b) * (a - b)
  }
  return Math.sqrt(sum / (2 * pairs.length))
}

// Message text is only ever read from content blocks, never from a raw event body.
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let index = 0
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1
    index += needle.length
  }
  return count
}

// A model request carries the task prompt plus whatever the host appends as runtime context.
// The prompt is identified by excluding host runtime-context user messages; their presence is
// allowed and counted separately, duplication inside one request is not.
function splitUserText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  const users = messages.filter(message => message && message.role === 'user')
  const fromHost = users.filter(message => message.source && message.source.kind === 'runtime-context')
  const authored = users.filter(message => !(message.source && message.source.kind === 'runtime-context'))
  return {
    authored: authored.map(message => textOf(message.content)).join('\n'),
    hostContext: fromHost.map(message => textOf(message.content)),
    userCount: users.length,
  }
}

function findToolCall(events, name) {
  return events.filter(event => event.type === 'tool/call' && event.data && event.data.name === name)
}

function resultFor(events, callId) {
  return events.find(event => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === callId)
}

function pluginRecords(events) {
  return (events || []).filter(event => event && typeof event.type === 'string' && event.type.startsWith('plugin:'))
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object' && typeof ctx.reflect?.get === 'function', 'runtimeCheck needs the real DSH host context, not a stub')
  assert.strictEqual(role, 'evaluationFeedback', 'this Entry serves the evaluationFeedback role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the checked Entry')
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'runtimeCheck needs the host SessionStore')
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', 'runtimeCheck needs the host session reader')

  // (0) The installed plugin must provide the declared service with a queryable empty state.
  const gate = ctx.reflect.get('autoscientistsEvalGate')
  assert.ok(gate, "the installed plugin must provide the declared service 'autoscientistsEvalGate'")
  for (const method of SERVICE_METHODS) {
    assert.strictEqual(typeof gate[method], 'function', `autoscientistsEvalGate.${method} must be callable by the host`)
  }
  let snap = gate.snapshot()
  assert.strictEqual(snap.champion, null, 'a fresh gate has no champion')
  assert.strictEqual(snap.sigma, null, 'a fresh gate has no calibrated noise floor')
  assert.strictEqual(snap.locked, false, 'a fresh gate has no locked sigma')
  assert.strictEqual(snap.pairs, 0, 'a fresh gate has no duplicate-seed pairs')
  assert.deepStrictEqual(snap.log, [], 'a fresh gate has an empty experiment log')
  assert.deepStrictEqual(snap.decisions, [], 'a fresh gate has an empty decision record')
  assert.deepStrictEqual(snap.nearMisses, [], 'a fresh gate has no near-misses')

  // Duplicate-seed pairs this check itself causes; sigma is recomputed from them, so the check
  // never trusts the plugin's calibration value.
  const pairs = []
  const assertSigma = label => {
    const current = gate.snapshot()
    if (pairs.length < 3) {
      // Paper: sigma cannot be estimated from fewer than three duplicate-seed pairs.
      assert.strictEqual(current.sigma, null, `${label}: sigma must stay uncalibrated before three pairs (pairs=${pairs.length})`)
      return
    }
    // From three pairs on, sigma is the pooled estimate of all pairs up to the lock; once five
    // pairs exist the first five pairs remain the frozen window.
    const expected = pooledNoise(pairs.slice(0, 5))
    assert.ok(typeof current.sigma === 'number' && Number.isFinite(current.sigma), `${label}: sigma must be numeric once three pairs exist, got ${current.sigma}`)
    assert.ok(near(current.sigma, expected, NUM_TOL), `${label}: sigma ${current.sigma} must equal the pooled duplicate-seed estimate ${expected}`)
  }

  // (1) Uncalibrated gate: conservative default band, exposed through the decision itself.
  gate.setChampion(1.0)
  assert.strictEqual(gate.snapshot().champion, 1.0, 'setChampion must publish the incumbent metric')

  const tiny = gate.submit({candidate: 1.0 + 1e-9, axis: 'baseline', direction: 'probe'})
  assert.strictEqual(tiny.decision, 'confirm', 'a tiny improvement inside the default band must ask for a second seed')
  assert.strictEqual(tiny.pending, true, 'a confirmation request without a second seed is pending')
  const defaultSigma = tiny.sigma
  assert.ok(typeof defaultSigma === 'number' && Number.isFinite(defaultSigma) && defaultSigma > 0, 'the uncalibrated gate must expose a positive default noise sigma')
  assert.ok(near(tiny.delta, 1e-9, 1e-15), `the reported delta must be candidate - champion, got ${tiny.delta}`)
  assert.strictEqual(gate.snapshot().champion, 1.0, 'a pending confirmation must not promote')
  assert.strictEqual(gate.snapshot().pairs, 0, 'no duplicate-seed pair exists until the second seed arrives')
  assert.strictEqual(gate.snapshot().log.length, 0, 'a pending confirmation is not a decided experiment')

  const band = 2 * defaultSigma // paper: M * sigma with M = 2
  const insideBand = gate.submit({candidate: 1.0 + band - 1e-9, axis: 'baseline', direction: 'probe'})
  assert.strictEqual(insideBand.decision, 'confirm', 'an improvement just inside M*sigma must require confirmation')
  const aboveBand = gate.submit({candidate: 1.0 + band + 1e-9, axis: 'baseline', direction: 'probe'})
  assert.strictEqual(aboveBand.decision, 'promote', 'an improvement just above M*sigma must promote directly')
  assert.ok(near(aboveBand.delta, band + 1e-9, NUM_TOL), `the promote delta must be the raw improvement, got ${aboveBand.delta}`)
  assert.strictEqual(gate.snapshot().champion, 1.0 + band + 1e-9, 'a direct promotion must move the champion')
  assert.strictEqual(gate.snapshot().locked, false, 'one direct promotion must not lock sigma')

  // (2) Three-branch gate with an explicit incumbent, plus the near-miss record.
  gate.setChampion(1.5)
  const direct = gate.submit({candidate: 1.5 + 3 * defaultSigma, axis: 'learning-rate', direction: 'up'})
  assert.strictEqual(direct.decision, 'promote', 'a clear improvement must promote')
  assert.ok(near(direct.delta, 3 * defaultSigma, NUM_TOL), `direct promotion delta must be ${3 * defaultSigma}, got ${direct.delta}`)
  const championA = gate.snapshot().champion
  assert.strictEqual(championA, 1.5 + 3 * defaultSigma, 'the champion must move to the promoted candidate')

  const logAfterDirect = gate.snapshot().log.length
  const pending = gate.submit({candidate: championA + defaultSigma, axis: 'learning-rate', direction: 'up'})
  assert.strictEqual(pending.decision, 'confirm', 'a within-band improvement must ask for a second seed')
  assert.strictEqual(pending.pending, true, 'a requested confirmation is pending')
  assert.strictEqual(gate.snapshot().champion, championA, 'a pending confirmation must keep the champion')
  assert.strictEqual(gate.snapshot().log.length, logAfterDirect, 'a pending confirmation is not a decided experiment in the log')
  assert.strictEqual(gate.snapshot().pairs, pairs.length, 'a pending confirmation must not record a duplicate-seed pair')

  // Second seed confirms: both seeds beat the champion, so the candidate is promoted.
  const confirmedCandidate = championA + defaultSigma
  const confirmedSecond = championA + 0.5 * defaultSigma
  const confirmed = gate.submit({candidate: confirmedCandidate, confirmValue: confirmedSecond, axis: 'learning-rate', direction: 'up'})
  pairs.push([confirmedCandidate, confirmedSecond])
  assert.strictEqual(confirmed.decision, 'promote', 'two improving seeds must promote')
  assert.strictEqual(confirmed.nearMiss, false, 'a confirmed promotion is not a near-miss')
  assert.strictEqual(gate.snapshot().champion, confirmedCandidate, 'the confirmed candidate becomes the champion')
  assert.strictEqual(gate.snapshot().pairs, pairs.length, 'the confirmation must record exactly one duplicate-seed pair')
  assertSigma('after the first pair')
  assert.strictEqual(gate.snapshot().locked, false, 'one pair must not lock sigma')

  // Second seed fails to beat the champion: near-miss, no promotion.
  const championB = gate.snapshot().champion
  const nearMissCandidate = championB + defaultSigma
  const nearMissSecond = championB - 0.5 * defaultSigma
  const nearMiss = gate.submit({candidate: nearMissCandidate, confirmValue: nearMissSecond, axis: 'learning-rate', direction: 'up'})
  pairs.push([nearMissCandidate, nearMissSecond])
  assert.strictEqual(nearMiss.decision, 'discard', 'a failed confirmation must not promote')
  assert.strictEqual(nearMiss.nearMiss, true, 'a failed confirmation must be recorded as a near-miss')
  assert.strictEqual(gate.snapshot().champion, championB, 'a near-miss must keep the champion')
  assert.strictEqual(gate.snapshot().nearMisses.length, 1, 'the near-miss must be stored')
  assert.strictEqual(gate.snapshot().nearMisses[0].candidate, nearMissCandidate, 'the stored near-miss must carry the candidate')
  assert.strictEqual(gate.snapshot().nearMisses[0].second, nearMissSecond, 'the stored near-miss must carry the failed second seed')
  assert.strictEqual(gate.snapshot().pairs, pairs.length, 'a failed confirmation still records its duplicate-seed pair')
  assertSigma('after the second pair')
  assert.strictEqual(gate.snapshot().sigma, null, 'two pairs are not enough to estimate sigma')

  // Non-improvement: equal or worse scores are discarded without a rerun.
  const equal = gate.submit({candidate: championB, axis: 'learning-rate', direction: 'up'})
  assert.strictEqual(equal.decision, 'discard', 'an equal score must not promote')
  assert.strictEqual(equal.reason, 'non-improvement', 'an equal score is a non-improvement')
  assert.strictEqual(equal.delta, 0, 'an equal score has zero delta')
  assert.strictEqual(gate.snapshot().pairs, pairs.length, 'a discarded equal score must not record a pair')
  const worse = gate.submit({candidate: championB - defaultSigma, axis: 'learning-rate', direction: 'up'})
  assert.strictEqual(worse.decision, 'discard', 'a worse score must not promote')
  assert.ok(near(worse.delta, -defaultSigma, NUM_TOL), `a worse score has a negative delta, got ${worse.delta}`)

  // (3) Calibration at three pairs uses the pooled within-pair formula; earlier history is frozen.
  const decisionsBeforeCalibration = JSON.stringify(gate.snapshot().decisions)
  const logBeforeCalibration = JSON.stringify(gate.snapshot().log)
  const calibrationCount = JSON.parse(decisionsBeforeCalibration).length
  const championC = gate.snapshot().champion
  const thirdCandidate = championC + defaultSigma
  const thirdSecond = championC + 0.5 * defaultSigma
  const calibrated = gate.submit({candidate: thirdCandidate, confirmValue: thirdSecond, axis: 'learning-rate', direction: 'up'})
  pairs.push([thirdCandidate, thirdSecond])
  assert.strictEqual(calibrated.decision, 'promote', 'the third confirmation must resolve normally')
  assert.strictEqual(gate.snapshot().pairs, 3, 'three duplicate-seed pairs must be recorded')
  assertSigma('after the third pair')
  assert.strictEqual(gate.snapshot().locked, false, 'three pairs must not lock sigma')
  assert.deepStrictEqual(gate.snapshot().decisions.slice(0, calibrationCount), JSON.parse(decisionsBeforeCalibration), 'calibration must not rewrite earlier decisions')

  // (4) Locking: four pairs still recalibrate, five lock, later pairs are frozen.
  const sigmaThree = gate.snapshot().sigma
  gate.recordPair(5.0, 5.001)
  pairs.push([5.0, 5.001])
  assert.strictEqual(gate.snapshot().pairs, 4, 'recordPair must append a duplicate-seed pair')
  assert.strictEqual(gate.snapshot().locked, false, 'four pairs must not lock sigma')
  assertSigma('after the fourth pair')
  assert.ok(!near(gate.snapshot().sigma, sigmaThree, 1e-15), 'sigma must be re-estimated while uncalibrated')

  gate.recordPair(7.0, 7.002)
  pairs.push([7.0, 7.002])
  const sigmaFive = gate.snapshot().sigma
  assert.strictEqual(gate.snapshot().locked, true, 'sigma must lock once five pairs are recorded')
  assertSigma('after the fifth pair')
  assert.ok(near(sigmaFive, pooledNoise(pairs), NUM_TOL), `the locked sigma must be the pooled estimate of the five pairs, got ${sigmaFive}`)
  assert.ok(!near(sigmaFive, sigmaThree, 1e-15), 'the lock must freeze the five-pair estimate, not the three-pair one')

  gate.recordPair(9.0, 9.5)
  pairs.push([9.0, 9.5])
  assert.strictEqual(gate.snapshot().locked, true, 'sigma must stay locked')
  assert.strictEqual(gate.snapshot().sigma, sigmaFive, 'a post-lock pair must not change the locked sigma')
  assert.strictEqual(gate.snapshot().pairs, pairs.length, 'post-lock pairs are still recorded')
  assert.deepStrictEqual(gate.snapshot().decisions.slice(0, calibrationCount), JSON.parse(decisionsBeforeCalibration), 'locking must not rewrite earlier decisions')
  assert.deepStrictEqual(JSON.parse(logBeforeCalibration), gate.snapshot().log.slice(0, JSON.parse(logBeforeCalibration).length), 'locking must not rewrite the experiment log')

  // A decided experiment after locking must use the locked sigma and the locked flag.
  const championD = gate.snapshot().champion
  const lockedCandidate = championD + 2 * sigmaFive + 0.5
  const lockedDecision = gate.submit({candidate: lockedCandidate, axis: 'learning-rate', direction: 'up'})
  assert.strictEqual(lockedDecision.decision, 'promote', 'a post-lock improvement above the locked band must promote')
  assert.strictEqual(lockedDecision.locked, true, 'the decision must report the locked sigma')
  assert.ok(near(lockedDecision.delta, 2 * sigmaFive + 0.5, NUM_TOL), `the post-lock delta must be ${2 * sigmaFive + 0.5}, got ${lockedDecision.delta}`)

  // (5) Warm below-noise group: in-band but improving confirmations after the lock.
  for (let index = 0; index < 3; index += 1) {
    const champion = gate.snapshot().champion
    const candidate = champion + 0.3 * sigmaFive
    const second = champion + 0.2 * sigmaFive
    const promoted = gate.submit({candidate, confirmValue: second, axis: 'weight-decay', direction: 'down'})
    pairs.push([candidate, second])
    assert.strictEqual(promoted.decision, 'promote', 'each below-band but improving confirmation must promote')
  }
  assert.strictEqual(gate.snapshot().pairs, pairs.length, 'each confirmation records its duplicate-seed pair')
  assert.strictEqual(gate.snapshot().sigma, sigmaFive, 'confirmation pairs after locking must not change sigma')

  // (6) Real drive entry point: supported, replayable `plugin:` extension records on a real
  // store-owned Session. The check itself appends no session event; the publisher must.
  const created = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  const session = created && typeof created.then === 'function' ? await created : created
  assert.ok(session && typeof session.id === 'string' && session.id, 'the host must create a real Session')
  assert.strictEqual(session.header.cwd, process.cwd(), 'the Session must carry the real working directory')
  assert.ok(typeof session.snapshotEvents === 'function', 'the real Session must expose its committed events')

  const recordsOf = () => pluginRecords(session.snapshotEvents())

  gate.publishChampion(session, 100)
  assert.strictEqual(gate.snapshot().champion, 100, 'a published champion record must set the champion')
  const championRecords = recordsOf()
  assert.strictEqual(championRecords.length, 1, 'publishChampion must commit exactly one plugin record')
  assert.strictEqual(championRecords[0].type, RECORD_CHAMPION, `the champion record must use the supported type ${RECORD_CHAMPION}`)
  assert.strictEqual(championRecords[0].ignorable, true, 'the champion record must be an ignorable extension record')
  assert.strictEqual(championRecords[0].data.value, 100, 'the champion record must carry the value for replay')

  const championForEvents = gate.snapshot().champion
  const eventBand = 2 * sigmaFive
  const promotedCandidate = championForEvents + eventBand + 2
  const logBeforeEvent = gate.snapshot().log.length
  const decisionsBeforeEvent = gate.snapshot().decisions.length
  gate.publishExperiment(session, {candidate: promotedCandidate, axis: 'event-axis', direction: 'up'})
  const afterPromoteEvent = gate.snapshot()
  assert.strictEqual(afterPromoteEvent.champion, promotedCandidate, 'a published experiment record above the band must promote')
  assert.strictEqual(afterPromoteEvent.log.length, logBeforeEvent + 1, 'one published experiment must create exactly one decided experiment')
  assert.strictEqual(afterPromoteEvent.decisions.length, decisionsBeforeEvent + 1, 'the published record must be consumed exactly once')
  assert.strictEqual(afterPromoteEvent.log.at(-1).decision, 'promote', 'the record-driven promotion must be logged')
  assert.strictEqual(afterPromoteEvent.log.at(-1).axis, 'event-axis', 'the record-driven log entry must keep the reported axis')
  const promotedRecords = recordsOf()
  assert.strictEqual(promotedRecords.length, 2, 'each publish must commit exactly one record')
  assert.strictEqual(promotedRecords[1].type, RECORD_EXPERIMENT, `the experiment record must use the supported type ${RECORD_EXPERIMENT}`)
  assert.strictEqual(promotedRecords[1].ignorable, true, 'the experiment record must be an ignorable extension record')
  assert.strictEqual(promotedRecords[1].data.candidate, promotedCandidate, 'the experiment record must carry the candidate')
  assert.strictEqual(promotedRecords[1].data.axis, 'event-axis', 'the experiment record must carry the axis')
  assert.strictEqual(promotedRecords[1].data.direction, 'up', 'the experiment record must carry the direction')

  const equalBefore = gate.snapshot().log.length
  gate.publishExperiment(session, {candidate: promotedCandidate, axis: 'event-axis', direction: 'up'})
  assert.strictEqual(gate.snapshot().log.at(-1).decision, 'discard', 'a published equal-score record must be discarded')
  assert.strictEqual(gate.snapshot().champion, promotedCandidate, 'a discarded published record must keep the champion')
  assert.strictEqual(gate.snapshot().log.length, equalBefore + 1, 'the discarded record must still be logged exactly once')

  const championBeforeMalformed = gate.snapshot().champion
  const logBeforeMalformed = gate.snapshot().log.length
  try {
    gate.publishExperiment(session, {candidate: 'not-a-number', axis: 'event-axis', direction: 'up'})
    gate.publishExperiment(session, {})
  } catch (error) {
    assert.ok(error instanceof Error, 'a malformed publish may be rejected, but only with a real error')
  }
  assert.strictEqual(gate.snapshot().log.length, logBeforeMalformed, 'malformed published records must not create decisions')
  assert.strictEqual(gate.snapshot().champion, championBeforeMalformed, 'malformed published records must not change the champion')

  const championE = gate.snapshot().champion
  const eventCandidate = championE + 0.5 * sigmaFive
  const eventSecond = championE + 0.25 * sigmaFive
  const pairsBeforeConfirmEvent = gate.snapshot().pairs
  gate.publishExperiment(session, {candidate: eventCandidate, confirmValue: eventSecond, axis: 'event-axis', direction: 'down'})
  const afterConfirmEvent = gate.snapshot()
  assert.strictEqual(afterConfirmEvent.champion, eventCandidate, 'a published record with a confirming second seed must promote')
  assert.strictEqual(afterConfirmEvent.log.at(-1).decision, 'promote', 'the confirmed record must be logged as a promotion')
  assert.strictEqual(afterConfirmEvent.log.at(-1).direction, 'down', 'the confirmed record must keep its direction')
  assert.ok(near(afterConfirmEvent.log.at(-1).delta, 0.5 * sigmaFive, NUM_TOL), 'the confirmed record delta must be the raw improvement')
  assert.strictEqual(afterConfirmEvent.sigma, sigmaFive, 'record-driven confirmations after locking must not change sigma')
  assert.strictEqual(afterConfirmEvent.pairs, pairsBeforeConfirmEvent + 1, 'a confirmed record must record one duplicate-seed pair')

  // The stored Session must stay readable: this is exactly what the previous build broke.
  let stored
  try {
    stored = await ctx.sessionQuery.readSession(session.id)
  } catch (error) {
    assert.ok(false, `the stored session must replay through ctx.sessionQuery.readSession; the reader rejected it: ${error && error.message ? error.message : String(error)}`)
  }
  assert.ok(stored && stored.session && stored.session.id === session.id, 'readSession must read back the same real Session')
  assert.ok(Array.isArray(stored.events) && stored.events.length > 0, 'the replayed log must contain the committed events')
  const storedRecords = pluginRecords(stored.events)
  assert.strictEqual(storedRecords.length, recordsOf().length, 'every committed plugin record must survive the store round-trip')
  assert.ok(storedRecords.every(event => event.ignorable === true), 'every plugin record must be ignorable so an older reader can skip it')
  assert.ok(
    storedRecords.every(event => event.type === RECORD_CHAMPION || event.type === RECORD_EXPERIMENT),
    `the replayed records must stay inside the declared namespace, got ${JSON.stringify(storedRecords.map(event => event.type))}`,
  )
  assert.ok(storedRecords.some(event => event.type === RECORD_CHAMPION && event.data.value === 100), 'the replayed champion record must carry its value')
  assert.ok(storedRecords.some(event => event.type === RECORD_EXPERIMENT && event.data.axis === 'event-axis'), 'the replayed experiment records must carry their axis')
  for (let index = 1; index < storedRecords.length; index += 1) {
    assert.ok(storedRecords[index].seq > storedRecords[index - 1].seq, 'replayed records must keep their log order')
  }

  // (7) Control fixtures for the analyst ranking. The champion is held fixed and every control
  // sample is a discarded regression, so |delta| is set exactly by this check: two regimes
  // (above/below the locked sigma) each with an equal-mean warm/cold twin.
  const championF = gate.snapshot().champion
  const control = (direction, offset, count) => {
    for (let index = 0; index < count; index += 1) {
      const decision = gate.submit({candidate: championF - offset, axis: 'control', direction})
      assert.strictEqual(decision.decision, 'discard', `control sample ${direction} must be a discarded regression`)
      assert.strictEqual(gate.snapshot().champion, championF, 'control samples must not move the champion')
    }
  }
  const ABOVE = 2.5 * sigmaFive
  const BELOW = 0.4 * sigmaFive
  control('warm-above', ABOVE, 3)
  control('cold-above', ABOVE, 1)
  control('warm-below', BELOW, 3)
  control('cold-below', BELOW, 1)
  assert.strictEqual(gate.snapshot().sigma, sigmaFive, 'control samples must not change the locked sigma')

  // (8) Ranking recomputed independently from the service's own experiment log.
  const finalSnap = gate.snapshot()
  assert.ok(finalSnap.log.length >= 12, 'the experiment log must accumulate every decided experiment')
  assert.ok(finalSnap.log.every(entry => entry.decision === 'promote' || entry.decision === 'discard'), 'the log must only contain decided experiments')
  assert.ok(finalSnap.log.every(entry => entry.pending !== true), 'pending confirmations must not appear in the experiment log')
  assert.ok(finalSnap.decisions.some(decision => decision.pending === true), 'requested confirmations must be recorded as pending decisions')

  const groups = new Map()
  for (const entry of finalSnap.log) {
    const key = `${entry.axis}\u0000${entry.direction}`
    if (!groups.has(key)) groups.set(key, {axis: entry.axis, direction: entry.direction, effects: []})
    groups.get(key).effects.push(Math.abs(entry.delta))
  }
  const expected = [...groups.values()].map(group => {
    const meanEffect = group.effects.reduce((sum, value) => sum + value, 0) / group.effects.length
    return {
      axis: group.axis,
      direction: group.direction,
      samples: group.effects.length,
      meanEffect,
      cold: group.effects.length < 3,
      belowNoise: meanEffect < finalSnap.sigma,
    }
  })
  assert.strictEqual(finalSnap.sigma, sigmaFive, 'the ranking must be computed with the locked sigma')

  const ranked = gate.rankedDirections()
  assert.ok(Array.isArray(ranked), 'rankedDirections must return the sorted analyst queue')
  assert.strictEqual(ranked.length, expected.length, 'every (axis, direction) group must be ranked exactly once')
  const byKey = new Map(ranked.map(entry => [`${entry.axis}\u0000${entry.direction}`, entry]))
  for (const group of expected) {
    const actual = byKey.get(`${group.axis}\u0000${group.direction}`)
    assert.ok(actual, `the queue must contain the logged group ${group.axis}/${group.direction}`)
    assert.strictEqual(actual.samples, group.samples, `${actual.axis}/${actual.direction} sample count must equal the log count`)
    assert.ok(near(actual.meanEffect, group.meanEffect, NUM_TOL), `${actual.axis}/${actual.direction} meanEffect must be mean(|delta|) = ${group.meanEffect}, got ${actual.meanEffect}`)
    assert.strictEqual(actual.cold, group.cold, `${actual.axis}/${actual.direction} cold flag must be samples < 3`)
    assert.strictEqual(actual.belowNoise, group.belowNoise, `${actual.axis}/${actual.direction} belowNoise flag must be mu < sigma`)
    assert.ok(typeof actual.score === 'number' && Number.isFinite(actual.score), `${actual.axis}/${actual.direction} must expose a finite rank score`)
  }

  // Sorted by descending score (paper: the analyst queue is ordered by the adjusted score).
  for (let index = 1; index < ranked.length; index += 1) {
    assert.ok(ranked[index - 1].score >= ranked[index].score - NUM_TOL, 'the analyst queue must be sorted by descending score')
  }

  const pick = direction => {
    const entry = byKey.get(`control\u0000${direction}`)
    assert.ok(entry, `the control direction ${direction} must be ranked`)
    return entry
  }
  const warmAbove = pick('warm-above')
  const coldAbove = pick('cold-above')
  const warmBelow = pick('warm-below')
  const coldBelow = pick('cold-below')

  // Fixture sanity: the twins share the same mean effect and differ only in sample count.
  assert.ok(near(warmAbove.meanEffect, coldAbove.meanEffect, NUM_TOL), 'the above-noise twins must share one mean effect')
  assert.ok(near(warmBelow.meanEffect, coldBelow.meanEffect, NUM_TOL), 'the below-noise twins must share one mean effect')
  assert.strictEqual(warmAbove.cold, false, 'three samples is a warm direction')
  assert.strictEqual(coldAbove.cold, true, 'one sample is a cold direction')
  assert.strictEqual(warmAbove.belowNoise, false, `a mean effect of ${ABOVE} must be above the locked sigma`)
  assert.strictEqual(warmBelow.belowNoise, true, `a mean effect of ${BELOW} must be below the locked sigma`)

  // Cold bonus, isolated: same mean effect, no low-effect penalty in play.
  assert.ok(coldAbove.score > warmAbove.score, `a cold direction must outrank an equal-mean warm direction (cold ${coldAbove.score} vs warm ${warmAbove.score})`)
  // Unadjusted baseline: a warm above-noise direction scores its own mean effect.
  assert.ok(near(warmAbove.score, warmAbove.meanEffect, NUM_TOL), `a warm above-noise direction must score its mean effect, got ${warmAbove.score} vs ${warmAbove.meanEffect}`)
  // Low-effect penalty, isolated: warm below-noise directions are deprioritised below their mean.
  assert.ok(warmBelow.score < warmBelow.meanEffect, `a warm below-noise direction must be deprioritised below its mean effect (score ${warmBelow.score} vs mean ${warmBelow.meanEffect})`)
  assert.strictEqual(coldBelow.cold, true, 'the below-noise cold control must be cold')
  assert.strictEqual(coldBelow.belowNoise, true, 'the below-noise cold control must be below the noise floor')
  // The paper applies both adjustments to a cold below-noise direction; their net direction is
  // left to the implementation, so no relation between its score and its mean is asserted here.
  assert.ok(typeof coldBelow.score === 'number' && Number.isFinite(coldBelow.score), 'a cold below-noise direction must still be ranked with a finite score')

  // Both effect classes are actually exercised by the queue.
  assert.ok(ranked.some(entry => entry.cold) && ranked.some(entry => !entry.cold), 'the ranking must contain both cold and warm directions')
  assert.ok(ranked.some(entry => entry.belowNoise) && ranked.some(entry => !entry.belowNoise), 'the ranking must contain both below-noise and above-noise directions')

  // Ranking is derived from the log, not cached: it stays stable when queried twice, and a new
  // decided experiment changes it.
  const rankedAgain = gate.rankedDirections()
  assert.deepStrictEqual(rankedAgain, ranked, 'the ranking must be a deterministic function of the log')
  const beforeNewSample = byKey.get('control\u0000warm-below').samples
  gate.submit({candidate: championF - BELOW, axis: 'control', direction: 'warm-below'})
  const afterNewSample = gate.rankedDirections().find(entry => entry.axis === 'control' && entry.direction === 'warm-below')
  assert.strictEqual(afterNewSample.samples, beforeNewSample + 1, 'a new decided experiment must be reflected by the next ranking')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object' && typeof ctx.reflect?.get === 'function', 'integrationCheck needs the real DSH host context, not a stub')
  assert.strictEqual(role, 'evaluationFeedback', 'this Entry serves the evaluationFeedback role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the checked Entry')
  assert.strictEqual(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')

  const gate = ctx.reflect.get('autoscientistsEvalGate')
  assert.ok(gate && typeof gate.submit === 'function' && typeof gate.snapshot === 'function' && typeof gate.rankedDirections === 'function', 'the installed plugin must provide the declared evaluation service')
  for (const method of SERVICE_METHODS) {
    assert.strictEqual(typeof gate[method], 'function', `the installed plugin must expose the real drive entry ${method}`)
  }
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', 'integrationCheck needs the host session reader')

  // The gate state is set through the published entry, not by a hand-built object.
  gate.setChampion(0.5)
  const baseline = gate.snapshot()
  assert.strictEqual(baseline.champion, 0.5, 'the gate must accept an explicit incumbent before the run')
  const logBefore = baseline.log.length
  const decisionsBefore = baseline.decisions.length

  // Turn 1: a real Agent measures a candidate with a real native bash execution; its stdout is
  // the measured metric. The measurement is then published as a supported plugin record on the
  // Agent's own session, so the gate decision is driven by the running task, not by this check.
  const prompt = '运行一次基线验证命令并报告命令输出。'
  const measured = 0.75
  const probeCommand = `printf ${measured}`
  let agentSession
  const {requests: requests1, events: events1} = await runTask({
    prompt,
    responses: [
      {tool: 'bash', arguments: {description: '读取基线指标', command: probeCommand}},
      '命令输出 ' + measured + '。',
    ],
    before: agent => {
      assert.ok(agent && agent.session && typeof agent.session.snapshotEvents === 'function', 'the real Agent must own a store-backed session with committed events')
      agentSession = agent.session
      // The model-visible bash schema must accept the argument object this check dispatches.
      if (typeof ctx.tools?.definitions === 'function') {
        const definitions = ctx.tools.definitions(agent)
        const list = Array.isArray(definitions) ? definitions : Array.isArray(definitions?.tools) ? definitions.tools : []
        const bash = list.find(definition => definition && definition.name === 'bash')
        if (bash) {
          const schema = bash.parameters || bash.inputSchema || bash.schema || {}
          const required = Array.isArray(schema.required) ? schema.required : []
          assert.ok(required.includes('command'), 'the model-visible bash tool must require a command argument')
          assert.ok(required.includes('description'), 'the model-visible bash tool must require a description argument')
        }
      }
      gate.publishChampion(agent.session, 0.5)
      assert.strictEqual(gate.snapshot().champion, 0.5, 'a champion record published on the Agent session must reach the evaluation service')
      const records = pluginRecords(agent.session.snapshotEvents())
      assert.ok(records.some(event => event.type === RECORD_CHAMPION && event.data.value === 0.5), 'the champion record must be committed to the Agent session in the supported namespace')
    },
    after: (agent, {requests, events}) => {
      assert.strictEqual(requests.length, 2, 'the declared two-response task must make exactly two model requests')
      const calls = findToolCall(events, 'bash')
      assert.strictEqual(calls.length, 1, 'the Agent turn must dispatch exactly one real bash call')
      const args = JSON.parse(calls[0].data.arguments)
      assert.strictEqual(args.command, probeCommand, 'the dispatched bash command must be the measuring command')
      assert.ok(typeof args.description === 'string' && args.description.length > 0, 'the dispatched bash call must carry a description')
      const settled = resultFor(events, calls[0].data.callId)
      assert.ok(settled, 'the real bash call must produce a Session tool/result event')
      assert.notStrictEqual(settled.data.message.isError, true, 'the real bash command must succeed')
      const output = textOf(settled.data.message.content)
      assert.ok(output.includes(String(measured)), `the bash output must carry the measured metric, got ${output.slice(0, 200)}`)

      // Report the measured value through the real drive entry point of this Entry.
      gate.publishExperiment(agent.session, {candidate: measured, axis: 'learning-rate', direction: 'up'})
      const snapshot = gate.snapshot()
      assert.strictEqual(snapshot.champion, measured, 'the promotion gate must consume the published experiment record of the running task')
      assert.strictEqual(snapshot.log.length, logBefore + 1, 'the real experiment must produce exactly one decided experiment')
      assert.strictEqual(snapshot.decisions.length, decisionsBefore + 1, 'the published record must be consumed exactly once')
      assert.strictEqual(snapshot.log.at(-1).decision, 'promote', 'the measured improvement must promote the champion')
      assert.strictEqual(snapshot.log.at(-1).axis, 'learning-rate', 'the experiment log must keep the reported axis')
      assert.strictEqual(snapshot.log.at(-1).direction, 'up', 'the experiment log must keep the reported direction')
      assert.ok(near(snapshot.log.at(-1).delta, measured - 0.5, NUM_TOL), 'the logged delta must be the measured improvement')
      const records = pluginRecords(agent.session.snapshotEvents())
      assert.ok(records.some(event => event.type === RECORD_EXPERIMENT && event.data.candidate === measured), 'the experiment record must be committed to the Agent session in the supported namespace')
      assert.ok(agent.session.snapshotEvents().some(event => event.type === 'tool/call'), 'the plugin records must interleave with the native Agent events')
    },
  })

  assert.strictEqual(requests1.length, 2, 'the first real Agent task must settle with the declared response sequence')
  assert.ok(Array.isArray(requests1[0].tools) && requests1[0].tools.some(tool => tool && tool.name === 'bash'), 'the real turn must expose the bash tool to the model')
  const firstUser = splitUserText(requests1[0])
  assert.strictEqual(countOccurrences(firstUser.authored, prompt), 1, 'the task prompt must appear exactly once in the model request')
  assert.ok(!firstUser.authored.includes('autoscientistsEvalGate'), 'the observer service must not inject itself into the model request')
  assert.ok(!/\bmeanEffect\b|\bnearMiss\b/.test(firstUser.authored), 'the observer service must not leak analyst queue internals into the model request')
  assert.strictEqual(new Set(firstUser.hostContext).size, firstUser.hostContext.length, 'host runtime-context messages must not be duplicated inside one request')
  const turnEvents = events1.filter(event => event.type === 'turn/start' || event.type === 'turn/end')
  assert.ok(turnEvents.length >= 2, 'the task must contain a complete real Agent turn')

  // The Agent's own stored log must remain readable with the extension records in it.
  assert.ok(agentSession && typeof agentSession.id === 'string' && agentSession.id, 'the real Agent must own an identified Session')
  let storedAgent
  try {
    storedAgent = await ctx.sessionQuery.readSession(agentSession.id)
  } catch (error) {
    assert.ok(false, `the Agent session carrying plugin records must stay readable through ctx.sessionQuery.readSession: ${error && error.message ? error.message : String(error)}`)
  }
  assert.ok(storedAgent && storedAgent.session && storedAgent.session.id === agentSession.id, 'readSession must read back the same Agent Session')
  const storedRecords = pluginRecords(storedAgent.events)
  assert.ok(storedRecords.length >= 2, 'the stored Agent log must carry the published extension records')
  assert.ok(storedRecords.every(event => event.ignorable === true), 'every extension record must be ignorable for older readers')
  assert.ok(storedRecords.some(event => event.type === RECORD_CHAMPION && event.data.value === 0.5), 'the stored log must carry the champion record with its value')
  assert.ok(storedRecords.some(event => event.type === RECORD_EXPERIMENT && event.data.candidate === measured), 'the stored log must carry the measured experiment record')
  assert.ok(storedAgent.events.some(event => event.type === 'tool/call' && event.data && event.data.name === 'bash'), 'the stored log must keep the native tool call next to the records')
  assert.ok(storedAgent.events.every(event => !String(event.type).startsWith('autoscientists/')), 'the Agent log must not carry unknown required experiment event types')

  // Real feedback: a rejected regression is recorded as a discard and never drives the verdict,
  // while the mechanism's own queue output becomes the next task's instructions and tool call.
  const review = gate.snapshot()
  assert.strictEqual(review.champion, measured, 'the champion must still be the promoted measured candidate')
  const rejectedCandidate = review.champion - 0.5
  gate.publishExperiment(agentSession, {candidate: rejectedCandidate, axis: 'rejected-axis', direction: 'down'})
  const rejected = gate.snapshot()
  assert.strictEqual(rejected.champion, review.champion, 'a discarded regression must not move the champion')
  assert.strictEqual(rejected.log.at(-1).decision, 'discard', 'the rejected regression must be recorded as a discard')
  assert.strictEqual(rejected.log.at(-1).axis, 'rejected-axis', 'the rejected experiment must keep its axis for feedback')

  const ranked = gate.rankedDirections()
  assert.ok(Array.isArray(ranked) && ranked.length > 0, 'the analyst queue must be non-empty after the real samples')
  const top = ranked[0]
  assert.ok(typeof top.score === 'number' && Number.isFinite(top.score), 'the top direction must expose a finite score')
  assert.strictEqual(top.samples, (byAxisDirection(rejected.log, top.axis, top.direction)).length, 'the queue must count the real logged samples')
  assert.strictEqual(top.belowNoise, top.meanEffect < rejected.sigma, 'the queue must mark below-noise directions against the real sigma')
  assert.strictEqual(top.cold, top.samples < 3, 'the queue must mark cold directions by real sample count')
  const direction = `${top.axis}/${top.direction}`
  const verdict = `champion=${review.champion.toFixed(2)}`

  const prompt2 = `评价服务判定 ${verdict}，下一实验方向 ${direction}。用 bash 打印该方向后结束。`
  const finalText = `已在 ${direction} 方向完成一次验证实验，当前 ${verdict}。`
  const directionCommand = `printf ${direction}`
  const {requests: requests2, events: events2} = await runTask({
    prompt: prompt2,
    responses: [
      {tool: 'bash', arguments: {description: `打印待探索方向 ${direction}`, command: directionCommand}},
      finalText,
    ],
  })
  assert.strictEqual(requests2.length, 2, 'the second real Agent task must settle with the declared response sequence')
  const secondUser = splitUserText(requests2[0])
  assert.strictEqual(countOccurrences(secondUser.authored, prompt2), 1, 'the follow-up prompt must appear exactly once in the model request')
  assert.ok(secondUser.authored.includes(verdict), 'the next task context must carry the real champion verdict')
  assert.ok(secondUser.authored.includes(direction), 'the next task context must carry the real analyst direction')
  const calls2 = findToolCall(events2, 'bash')
  assert.strictEqual(calls2.length, 1, 'the follow-up turn must dispatch exactly one real tool call')
  const args2 = JSON.parse(calls2[0].data.arguments)
  assert.strictEqual(args2.command, directionCommand, 'the executed experiment command must be the gate-derived direction')
  assert.ok(typeof args2.description === 'string' && args2.description.length > 0, 'the follow-up bash call must carry a description')
  const settled2 = resultFor(events2, calls2[0].data.callId)
  assert.ok(settled2, 'the follow-up bash call must produce a Session tool/result event')
  assert.notStrictEqual(settled2.data.message.isError, true, 'the follow-up bash command must succeed')
  assert.ok(textOf(settled2.data.message.content).includes(direction), 'the executed command must print the gate-derived direction')
  const assistant = events2.filter(event => event.type === 'assistant/message').at(-1)
  assert.ok(assistant, 'the follow-up turn must record a final assistant message')
  assert.strictEqual(textOf(assistant.data.message.content), finalText, 'the final answer must be the deterministic model response')

  // The service is an observer of published experiment records only: turns without such records
  // change nothing, and no extra record was produced by the runs themselves.
  const after = gate.snapshot()
  assert.strictEqual(after.champion, review.champion, 'a real Agent turn without experiment records must not change the gate state')
  assert.strictEqual(after.log.length, rejected.log.length, 'a real Agent turn without experiment records must not create decisions')
  assert.strictEqual(after.sigma, rejected.sigma, 'a real Agent turn must not recalibrate sigma')
  assert.strictEqual(after.locked, rejected.locked, 'a real Agent turn must not lock sigma')
  assert.strictEqual(after.pairs, rejected.pairs, 'a real Agent turn must not record duplicate-seed pairs')
}

function byAxisDirection(log, axis, direction) {
  return (log || []).filter(entry => entry.axis === axis && entry.direction === direction)
}