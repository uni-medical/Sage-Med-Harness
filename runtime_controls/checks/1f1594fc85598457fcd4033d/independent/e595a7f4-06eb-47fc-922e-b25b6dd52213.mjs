// LOCKED: false
// Independent admission check for the `evaluationFeedback` Entry
// (WSI-Agents summarization / verification-feedback mechanism).
//
// Paper basis (WSI-Agents, arXiv:2507.14680, Sec. 2.4): the summarizing agent
// combines the three verification scores into phiTotal = w1*phiL + w2*phiK +
// w3*phiC, picks the response with the highest score, and then the reasoning
// agents review the summary. When they disagree they submit revision
// suggestions, the summarizing agent incorporates them into the next round, and
// the deliberation continues until MORE THAN HALF of the reasoning agents
// endorse the summary; otherwise it ends without convergence after the round
// budget. The declared Entry adapts exactly that control loop to the DSH session
// event stream: candidates and their three scores arrive on `step/end`, the
// weighted best is selected, review votes drive consensus/revision/rounds, and
// the verdict is exposed through the provided service.
//
// Two exported phases, executed in two different fresh real DSH Profiles:
//   runtimeCheck(ctx, assert, {entryId, role})
//     Drives the installed service through the real `ctx.reflect` registry and a
//     real `ctx.sessions.create` session, verifies event-driven candidate
//     ingestion, weighted composition (recomputed independently from the
//     service's own reported weights), strict-majority consensus with its
//     boundary cases, frozen final result and readable failure classification.
//   integrationCheck(ctx, assert, {entryId, role, runTask})
//     Runs one real Agent turn with the deterministic model adapter. The pending
//     review round is created through the real service in `before(agent)`; the
//     recorded revision suggestion must become model-visible in the next real
//     request, the service must observe the real `step/end` events of the turn,
//     and the round budget must terminate the review without consensus.
//
// The module imports nothing: the DSH probe injects the real context, the
// counting `assert` and the host `runTask` helper. All fixtures are synthetic.

const SERVICE = 'wsiAgentsVerificationFeedback'
const SCORE_KEYS = ['phiL', 'phiK', 'phiC']
const TOL = 1e-9
const ROLE = 'evaluationFeedback'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block === 'string') return block
      if (block && block.type === 'text' && typeof block.text === 'string') return block.text
      return ''
    })
    .filter((text) => text.length > 0)
    .join('\n')
}

/** Model-visible text of ONE request: its messages[].content text blocks only. */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((message) => textOf(message && message.content)).join('\n')
}

function clamp01(value) {
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/** Independent weighted composition from the service's reported weights. */
function expectedTotal(scores, weights) {
  let sum = 0
  for (const key of SCORE_KEYS) sum += weights[key]
  if (!(sum > 0)) return Number.NaN
  let acc = 0
  for (const key of SCORE_KEYS) acc += weights[key] * clamp01(scores[key])
  return acc / sum
}

/** Independent argmax with the documented stable tie-break (first one wins). */
function expectedBest(candidates, weights) {
  let best = null
  for (const candidate of candidates) {
    const total = expectedTotal(candidate.scores, weights)
    if (best === null || total > best.total + TOL) best = {id: candidate.id, total}
  }
  return best
}

function assertWeights(assert, svc) {
  const weights = svc.weights
  assert.ok(weights && typeof weights === 'object', 'service must report its configured verification weights')
  let sum = 0
  for (const key of SCORE_KEYS) {
    assert.equal(typeof weights[key], 'number', 'weight ' + key + ' must be a finite number')
    assert.ok(Number.isFinite(weights[key]) && weights[key] >= 0, 'weight ' + key + ' must be finite and non-negative')
    sum += weights[key]
  }
  assert.ok(sum > 0, 'the three verification weights must not all be zero')
  return weights
}

/** Real, registered plugin service; no stub and no enumerating the reflect store. */
function realService(ctx, assert) {
  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', 'the installed Profile must publish the real service ' + SERVICE)
  return svc
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assert.equal(typeof entryId, 'string', 'runtimeCheck receives the current Entry id')
  assert.equal(role, ROLE, 'this acceptance belongs to the evaluationFeedback role')

  const svc = realService(ctx, assert)
  const weights = assertWeights(assert, svc)
  assert.ok(Number.isInteger(svc.maxRounds) && svc.maxRounds >= 1, 'service must expose a positive round budget')

  const base = svc.report()
  assert.ok(base && typeof base === 'object', 'service must export a readable evaluation report')
  assert.equal(base.candidateCount, 0, 'a freshly installed evaluation service must start with no candidates')
  assert.equal(base.round, 0, 'a fresh evaluation service must start at round 0')
  assert.equal(base.consensusReached, false, 'a fresh evaluation service must not report consensus')
  assert.equal(base.exhausted, false, 'a fresh evaluation service must not report exhaustion')
  assert.ok(base.events && typeof base.events.sessionEvents === 'number', 'the report must expose readable event counters')
  assert.ok(Array.isArray(base.failures), 'the report must expose a readable failure list')

  // Negative boundary: selecting from an empty candidate set must fail and be classified.
  const emptySelect = svc.selectBest()
  assert.equal(emptySelect.ok, false, 'selection without candidates must fail')
  assert.ok(
    String(emptySelect.error || '').toLowerCase().includes('no candidate'),
    'the no-candidate failure must be readable, got: ' + String(emptySelect.error),
  )
  assert.ok(svc.report().failures.length >= 1, 'the no-candidate failure must be recorded in the report')

  // --- candidates arrive on the real session event stream (step/end) ---
  const candidateA = {id: 'ind-consistency', text: '腺癌（逻辑一致，知识支持弱）', scores: {phiL: 0.2, phiK: 0.2, phiC: 0.2}}
  const candidateB = {id: 'ind-knowledge', text: '腺癌，中分化（知识支持强）', scores: {phiL: 0.9, phiK: 0.8, phiC: 0.7}}
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'the real context must create sessions')
  const session = await ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.ok(session && typeof session.append === 'function', 'ctx.sessions.create must return a real session')
  const sessionEventsBefore = svc.report().events.sessionEvents
  session.append('turn/start', {turn: 0})
  session.append('step/start', {turn: 0, step: 0})
  session.append('step/end', {turn: 0, step: 0, wsiCandidate: candidateA})
  session.append('step/start', {turn: 0, step: 1})
  session.append('step/end', {turn: 0, step: 1, wsiCandidate: candidateB})

  const afterIngest = svc.report()
  assert.equal(
    afterIngest.candidateCount,
    2,
    'candidates carried by real step/end events must be ingested (real SessionEvent payload field is data)',
  )
  assert.ok(
    afterIngest.events.sessionEvents - sessionEventsBefore >= 5,
    'the plugin must observe every appended session event, saw ' + (afterIngest.events.sessionEvents - sessionEventsBefore),
  )

  // Negative boundary: a step/end candidate with unusable scores must be rejected and classified.
  const failuresBeforeBadEvent = svc.report().failures.length
  session.append('step/end', {turn: 0, step: 2, wsiCandidate: {id: 'ind-bad-event', scores: {phiL: 'nope', phiK: 0, phiC: 0}}})
  const afterBadEvent = svc.report()
  assert.equal(afterBadEvent.candidateCount, 2, 'a candidate with non-numeric scores must not enter the pool')
  assert.equal(afterBadEvent.failures.length, failuresBeforeBadEvent + 1, 'the rejected event candidate must be recorded')
  const eventFailure = afterBadEvent.failures[afterBadEvent.failures.length - 1]
  assert.equal(typeof eventFailure.kind, 'string', 'each failure must carry a readable classification kind')
  assert.ok(eventFailure.kind.length > 0, 'the failure kind must not be empty')
  assert.ok(
    String(eventFailure.detail).includes('ind-bad-event'),
    'the failure detail must name the rejected candidate, got: ' + String(eventFailure.detail),
  )

  // --- weighted selection (phiTotal) recomputed independently ---
  const firstBest = svc.selectBest()
  assert.equal(firstBest.ok, true, 'selection over ingested candidates must succeed')
  const expectedFirst = expectedBest([candidateA, candidateB], weights)
  assert.equal(firstBest.bestId, expectedFirst.id, 'weighted phiTotal must select the highest-scoring candidate')
  assert.ok(
    Math.abs(firstBest.bestTotal - expectedFirst.total) <= TOL,
    'phiTotal must equal the independent weighted sum: ' + String(firstBest.bestTotal) + ' vs ' + String(expectedFirst.total),
  )

  // A candidate that only wins when phiC carries weight, submitted through the service API.
  const candidateC = {id: 'ind-consensus', text: '共识强候选', scores: {phiL: 0.1, phiK: 0.3, phiC: 0.99}}
  const addedC = svc.addCandidate(candidateC)
  assert.equal(addedC.ok, true, 'the service must accept an explicitly submitted candidate')
  assert.ok(
    Math.abs(addedC.total - expectedTotal(candidateC.scores, weights)) <= TOL,
    'the submitted candidate total must use the same weighted composition',
  )
  const secondBest = svc.selectBest()
  const expectedSecond = expectedBest([candidateA, candidateB, candidateC], weights)
  assert.equal(secondBest.bestId, expectedSecond.id, 'the best candidate must follow the configured weights')
  assert.ok(Math.abs(secondBest.bestTotal - expectedSecond.total) <= TOL, 'best total must match the independent computation')

  // Boundary: out-of-range scores are clamped into [0,1] before composition.
  const clamped = svc.addCandidate({id: 'ind-clamped', text: '越界分数候选', scores: {phiL: 5, phiK: -2, phiC: 0.5}})
  assert.equal(clamped.ok, true, 'finite out-of-range scores must be clamped rather than rejected')
  assert.ok(
    Math.abs(clamped.total - expectedTotal({phiL: 1, phiK: 0, phiC: 0.5}, weights)) <= TOL,
    'clamped scores must compose as phiL=1, phiK=0',
  )

  // Negative boundary: duplicate candidate id is rejected and classified.
  const failuresBeforeDup = svc.report().failures.length
  const duplicate = svc.addCandidate({id: candidateB.id, scores: {phiL: 0.5, phiK: 0.5, phiC: 0.5}})
  assert.equal(duplicate.ok, false, 'a duplicate candidate id must be rejected')
  const afterDup = svc.report()
  assert.equal(afterDup.candidateCount, 4, 'a duplicate must not change the candidate pool')
  assert.equal(afterDup.failures.length, failuresBeforeDup + 1, 'the duplicate must be recorded as a classified failure')
  assert.ok(
    String(afterDup.failures[afterDup.failures.length - 1].detail).includes(candidateB.id),
    'the duplicate failure detail must name the duplicated id',
  )

  // --- iterative review: strict majority, revision suggestions, freeze ---
  const bestFrozen = svc.selectBest()
  const bestCandidate = [candidateA, candidateB, candidateC].find((candidate) => candidate.id === bestFrozen.bestId)
  assert.ok(bestCandidate, 'the selected best candidate must be one of the submitted candidates')

  const roundOne = svc.submitVotes([
    {reviewer: 'pathologist-1', decision: 'reject', suggestion: '补充分化程度证据'},
    {reviewer: 'pathologist-2', decision: 'endorse'},
  ])
  assert.equal(roundOne.ok, true, 'a well-formed review round must be accepted')
  assert.equal(roundOne.consensus, false, '1 of 2 endorsements is exactly half, not a strict majority')
  assert.equal(svc.consensusReached, false, 'the service must not freeze after a non-majority round')
  assert.equal(svc.round, 1, 'the rejected round must advance the round counter')
  assert.equal(svc.report().round, 1, 'the report must expose the advanced round')
  assert.ok(Array.isArray(roundOne.suggestions), 'a non-consensus round must expose recorded revision suggestions')
  assert.equal(roundOne.suggestions.length, 1, 'only the rejecting reviewer contributes a revision suggestion')
  assert.equal(roundOne.suggestions[0].reviewer, 'pathologist-1', 'the suggestion must keep its reviewer')
  assert.equal(roundOne.suggestions[0].suggestion, '补充分化程度证据', 'the suggestion text must be preserved')

  // Negative boundary: a duplicate reviewer in one round is invalid and must not advance the round.
  const failuresBeforeDupVote = svc.report().failures.length
  const duplicateVote = svc.submitVotes([
    {reviewer: 'pathologist-1', decision: 'endorse'},
    {reviewer: 'pathologist-1', decision: 'reject'},
  ])
  assert.equal(duplicateVote.ok, false, 'the same reviewer voting twice must be rejected')
  assert.equal(svc.round, 1, 'an invalid round must not advance the round counter')
  const afterDupVote = svc.report()
  assert.equal(afterDupVote.failures.length, failuresBeforeDupVote + 1, 'the duplicate reviewer must be recorded')
  assert.ok(
    String(afterDupVote.failures[afterDupVote.failures.length - 1].detail).includes('pathologist-1'),
    'the duplicate reviewer failure detail must name the reviewer',
  )

  // Second round: 2 endorsements of 4 voters is still not a strict majority.
  const roundTwo = svc.submitVotes([
    {reviewer: 'pathologist-1', decision: 'endorse'},
    {reviewer: 'pathologist-2', decision: 'endorse'},
    {reviewer: 'pathologist-3', decision: 'reject', suggestion: '删除未经证实的结论'},
    {reviewer: 'pathologist-4', decision: 'reject', suggestion: '补充免疫组化证据'},
  ])
  assert.equal(roundTwo.ok, true)
  assert.equal(roundTwo.consensus, false, '2 endorsements of 4 votes is half, not a strict majority')
  assert.equal(svc.round, 2)
  assert.equal(roundTwo.suggestions.length, 2, 'both rejecting reviewers must contribute suggestions')

  // Third round: 2 of 3 endorsements is a strict majority and must freeze the result.
  const roundThree = svc.submitVotes([
    {reviewer: 'pathologist-1', decision: 'endorse'},
    {reviewer: 'pathologist-2', decision: 'endorse'},
    {reviewer: 'pathologist-3', decision: 'reject', suggestion: '标注不确定性范围'},
  ])
  assert.equal(roundThree.ok, true)
  assert.equal(roundThree.consensus, true, '2 of 3 endorsements must reach consensus')
  assert.equal(svc.consensusReached, true, 'the service must report consensus')
  assert.equal(svc.round, 3, 'the consensus round must be recorded')
  const finalSummary = svc.finalSummary
  assert.ok(finalSummary && typeof finalSummary === 'object', 'consensus must freeze a final summary')
  assert.equal(finalSummary.bestId, bestCandidate.id, 'the frozen summary must reference the weighted best candidate')
  assert.ok(
    Math.abs(finalSummary.bestTotal - bestFrozen.bestTotal) <= TOL,
    'the frozen summary must keep the selected phiTotal',
  )
  assert.equal(finalSummary.text, bestCandidate.text, 'the frozen summary must carry the best candidate text')
  assert.equal(finalSummary.round, 3, 'the frozen summary must record the converging round')

  // Frozen result: no later vote and no late candidate may rewrite it.
  const blockedVote = svc.submitVotes([{reviewer: 'pathologist-9', decision: 'endorse'}])
  assert.equal(blockedVote.ok, false, 'a concluded review must not accept further votes')
  const lateCandidate = svc.addCandidate({id: 'ind-late', text: '迟到的强候选', scores: {phiL: 1, phiK: 1, phiC: 1}})
  const frozenAfterLate = svc.report().finalSummary
  assert.deepEqual(frozenAfterLate, finalSummary, 'the frozen final summary must not change after the verdict')
  assert.equal(svc.consensusReached, true, 'consensus must stay frozen')
  if (lateCandidate.ok) {
    assert.equal(
      svc.finalSummary.bestId,
      bestCandidate.id,
      'a late candidate must not replace the frozen best result',
    )
  }
  return undefined
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assert.equal(role, ROLE, 'this acceptance belongs to the evaluationFeedback role')
  assert.equal(typeof entryId, 'string')

  const svc = realService(ctx, assert)
  const weights = assertWeights(assert, svc)
  assert.ok(Number.isInteger(svc.maxRounds) && svc.maxRounds >= 2, 'the review needs a round budget of at least 2')

  const PROMPT_MARKER = 'WSI-REVIEW-MARKER'
  const SUGGESTION = 'REVISION-TOKEN: 补充分化程度与免疫组化证据后再冻结结论'
  const FINAL_TEXT = '最终汇总：腺癌，中分化，已记录本轮修订建议。'
  const CANDIDATES = [
    {id: 'integ-consistency', text: '腺癌（逻辑一致，知识支持弱）', scores: {phiL: 0.95, phiK: 0.2, phiC: 0.2}},
    {id: 'integ-knowledge', text: '腺癌，中分化（知识支持强）', scores: {phiL: 0.4, phiK: 0.95, phiC: 0.7}},
  ]

  const base = svc.report()
  assert.equal(base.candidateCount, 0, 'the integration service must start from an empty candidate pool')
  const expectedWinner = expectedBest(CANDIDATES, weights)
  const sessionEventsBefore = base.events.sessionEvents
  let selected = null
  let roundOne = null

  const before = (agent) => {
    assert.ok(agent && agent.session, 'before() must receive the real complete Agent')
    assert.ok(typeof agent.session.append === 'function', 'the real Agent must expose its session log')
    for (const candidate of CANDIDATES) {
      const added = svc.addCandidate(candidate)
      assert.equal(added.ok, true, 'the real service must accept candidate ' + candidate.id)
    }
    selected = svc.selectBest()
    assert.equal(selected.ok, true, 'the service must select among the submitted candidates')
    assert.equal(selected.bestId, expectedWinner.id, 'the weighted composition must drive the pre-review best candidate')
    roundOne = svc.submitVotes([
      {reviewer: 'pathologist-A', decision: 'reject', suggestion: SUGGESTION},
      {reviewer: 'pathologist-B', decision: 'endorse'},
    ])
    assert.equal(roundOne.ok, true, 'the real service must record the pending review round')
    assert.equal(roundOne.consensus, false, 'one endorsement of two reviewers is not a strict majority')
    assert.equal(svc.consensusReached, false, 'the review must stay open so the revision round can start')
    assert.equal(roundOne.suggestions.length, 1, 'the rejecting reviewer revision must be recorded')
  }

  const after = (agent, result) => {
    assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'after() receives real requests and events')
    assert.ok(agent && agent.session, 'after() must receive the real complete Agent')

    // (1) the mechanism must observe the real session event stream of this turn.
    const stepEnds = result.events.filter((event) => event && event.type === 'step/end').length
    assert.ok(stepEnds >= 2, 'the declared tool call plus final text must record at least two step/end events')
    const observed = svc.report().events.sessionEvents - sessionEventsBefore
    assert.ok(
      observed >= stepEnds,
      'the plugin must observe the real step/end events of this turn: saw ' + String(observed) + ' of ' + String(stepEnds),
    )

    // (2) the recorded revision suggestion must steer the next real model request.
    const lastRequest = result.requests[result.requests.length - 1]
    const visible = requestText(lastRequest)
    assert.ok(
      visible.includes(SUGGESTION),
      'the revision suggestion of the open round must be model-visible in the next real request',
    )

    // (3) the round budget must terminate a non-converging review.
    let lastRound = null
    for (let round = svc.round + 1; round <= svc.maxRounds + 1 && !svc.exhausted; round += 1) {
      lastRound = svc.submitVotes([
        {reviewer: 'pathologist-A', decision: 'reject', suggestion: 'ROUND-' + String(round) + '-A'},
        {reviewer: 'pathologist-B', decision: 'reject', suggestion: 'ROUND-' + String(round) + '-B'},
      ])
      assert.equal(lastRound.ok, true, 'every in-budget reject-only round must be accepted')
      assert.equal(lastRound.consensus, false, 'reject-only rounds never reach consensus')
      assert.equal(lastRound.suggestions.length, 2, 'each rejecting reviewer must produce a suggestion')
    }
    assert.equal(svc.consensusReached, false, 'round-budget termination must not be reported as consensus')
    assert.equal(svc.report().exhausted, true, 'exceeding maxRounds must mark the review as not converged')
    assert.ok(svc.round > 1, 'the review must have advanced through several rounds')
    const afterExhausted = svc.submitVotes([{reviewer: 'pathologist-C', decision: 'endorse'}])
    assert.equal(afterExhausted.ok, false, 'an exhausted review must refuse further votes')
  }

  const {requests, events} = await runTask({
    prompt:
      PROMPT_MARKER +
      ': 当前评审尚未达成共识。先用 bash 记录本轮标记，再给出最终汇总，说明本轮修订建议是否已纳入。',
    responses: [
      {tool: 'bash', arguments: {description: '记录评价反馈集成标记', command: 'printf WSI-REVIEW-OK'}},
      FINAL_TEXT,
    ],
    before,
    after,
  })

  assert.ok(Array.isArray(requests) && requests.length >= 2, 'the integration task must make the declared model requests')
  const firstText = requestText(requests[0])
  assert.ok(firstText.includes(PROMPT_MARKER), 'the first real request must carry the submitted prompt')
  const assistant = events.findLast((event) => event && event.type === 'assistant/message')
  assert.ok(assistant, 'the real turn must record a final assistant message')
  assert.equal(textOf(assistant.data.message.content), FINAL_TEXT, 'the final answer must be the deterministic model response')
  assert.equal(svc.report().exhausted, true, 'the report must carry the terminal non-convergence verdict')
  assert.ok(
    svc.report().failures.every((failure) => typeof failure.kind === 'string' && failure.kind.length > 0),
    'every recorded failure must stay classified in the exported report',
  )
  return undefined
}