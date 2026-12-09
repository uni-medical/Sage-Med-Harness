// LOCKED: false
// Independent acceptance for the BioLab evaluation-feedback extension.
// The checks use only the real installed plugin, real DSH sessions/events, the
// real system-prompt assembly and (integration phase) a real Agent turn.

import { join } from 'node:path'

const DEFAULT_CRITERIA = ['multiModalPlanning', 'toolCalling', 'fullLoopReasoning']
const DEFAULT_MIN_MEAN = 3.0
const DEFAULT_MAX_REPEATED = 2

function criteriaOf(svc) {
  const configured = svc && svc.config && Array.isArray(svc.config.criteria) ? svc.config.criteria : []
  const criteria = configured.filter((criterion) => typeof criterion === 'string' && criterion.length > 0)
  return criteria.length > 0 ? criteria.slice() : DEFAULT_CRITERIA.slice()
}

function minMeanOf(svc) {
  const config = svc && svc.config ? svc.config : {}
  if (typeof config.minMean === 'number') return config.minMean
  if (typeof config.minRubricMean === 'number') return config.minRubricMean
  return DEFAULT_MIN_MEAN
}

function maxRepeatedOf(svc) {
  const config = svc && svc.config ? svc.config : {}
  if (Number.isInteger(config.maxRepeated)) return config.maxRepeated
  if (Number.isInteger(config.maxRepeatedToolCalls)) return config.maxRepeatedToolCalls
  return DEFAULT_MAX_REPEATED
}

function textBlocks(message) {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map(textBlocks).join('\n---\n')
}

function reasonCodes(verdict) {
  const reasons = Array.isArray(verdict && verdict.reasons) ? verdict.reasons : []
  return reasons.map((reason) => String(reason && reason.code ? reason.code : reason))
}

function hasReason(verdict, pattern) {
  return reasonCodes(verdict).some((code) => pattern.test(code))
}

function messageOf(error) {
  if (error && typeof error.message === 'string') return error.message
  return String(error)
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(typeof entryId, 'string')
  assert.equal(role, 'evaluationFeedback')

  const svc = ctx.reflect.get('biolabEval')
  assert.ok(svc, 'biolabEval service must be registered through ctx.provide')
  for (const method of ['snapshot', 'submitRubric', 'verdict', 'reset']) {
    assert.equal(typeof svc[method], 'function', `biolabEval.${method} must be callable`)
  }

  const criteria = criteriaOf(svc)
  const minMean = minMeanOf(svc)
  const maxRepeated = maxRepeatedOf(svc)
  assert.ok(criteria.length >= 3, 'at least three rubric criteria must be configured')
  assert.ok(minMean > 1, 'the rubric threshold must allow a sub-threshold score')
  assert.ok(maxRepeated >= 1, 'the repeated-call threshold must allow a detectable repetition')

  const failures = []
  const scenario = (label, fn) => {
    try {
      fn()
    } catch (error) {
      failures.push(`${label}: ${messageOf(error)}`)
    }
  }
  const makeSession = () => ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const completeStep = (session, turn, step) => {
    session.append('step/start', { turn, step })
    session.append('step/end', { turn, step })
  }

  scenario('completed step + rubric arithmetic yields the threshold verdict', () => {
    const session = makeSession()
    const id = session.id
    svc.reset(id)
    completeStep(session, 0, 0)
    const scores = criteria.map((_, index) => [4, 5, 3][index] ?? 4)
    let verdict
    for (let index = 0; index < scores.length; index++) {
      verdict = svc.submitRubric(id, { criterion: criteria[index], score: scores[index] })
    }
    const expectedMean = scores.reduce((sum, score) => sum + score, 0) / scores.length
    assert.equal(verdict.completedSteps, 1, 'snapshot must count the completed real step')
    assert.ok(Math.abs(verdict.rubricMean - expectedMean) < 1e-9, 'rubric mean must be the arithmetic mean of the submitted criteria')
    assert.deepEqual(verdict.missingCriteria, [], 'all configured criteria were submitted')
    assert.equal(verdict.status, expectedMean >= minMean ? 'pass' : 'needs-revision', 'verdict must reflect the configured threshold')
    const snapshot = svc.snapshot(id)
    assert.equal(snapshot.completedSteps, 1)
    assert.deepEqual(snapshot.openSteps, [])
    assert.deepEqual(snapshot.structuralErrors, [])
    assert.equal(snapshot.rubric[criteria[0]], scores[0])
  })

  scenario('partial rubric is insufficient evidence', () => {
    const session = makeSession()
    const id = session.id
    completeStep(session, 0, 0)
    svc.submitRubric(id, { criterion: criteria[0], score: 5 })
    const verdict = svc.verdict(id)
    assert.equal(verdict.status, 'insufficient-evidence', 'missing configured criteria must not be reported as pass')
    assert.ok(verdict.missingCriteria.length >= 2, 'missingCriteria must name the unsubmitted criteria')
    assert.deepEqual(reasonCodes(verdict), [], 'missing rubric data is not itself a failure reason')
  })

  scenario('full rubric without a completed step is insufficient evidence', () => {
    const session = makeSession()
    const id = session.id
    for (const criterion of criteria) svc.submitRubric(id, { criterion, score: 4 })
    const verdict = svc.verdict(id)
    assert.equal(verdict.completedSteps, 0)
    assert.equal(verdict.status, 'insufficient-evidence', 'no completed step means no evidence of task progress')
  })

  scenario('sub-threshold rubric yields a machine-readable failure', () => {
    const session = makeSession()
    const id = session.id
    completeStep(session, 0, 0)
    for (const criterion of criteria) svc.submitRubric(id, { criterion, score: 1 })
    const verdict = svc.verdict(id)
    assert.equal(verdict.status, 'needs-revision')
    assert.ok(verdict.rubricMean < minMean, 'independent arithmetic confirms the mean is below the threshold')
    assert.ok(hasReason(verdict, /rubric|threshold/i), 'verdict must carry a rubric/threshold reason code')
  })

  scenario('rubric score and criterion validation', () => {
    const session = makeSession()
    const criterion = criteria[0]
    assert.throws(() => svc.submitRubric(session.id, { criterion, score: 0 }), RangeError)
    assert.throws(() => svc.submitRubric(session.id, { criterion, score: 6 }), RangeError)
    assert.throws(() => svc.submitRubric(session.id, { criterion, score: Number.NaN }), RangeError)
    assert.throws(() => svc.submitRubric(session.id, { criterion: '', score: 3 }), TypeError)
    assert.throws(() => svc.submitRubric(session.id, { criterion: 42, score: 3 }), TypeError)
  })

  scenario('reset clears one session without touching another', () => {
    const kept = makeSession()
    completeStep(kept, 0, 0)
    for (const criterion of criteria) svc.submitRubric(kept.id, { criterion, score: 5 })

    const cleared = makeSession()
    completeStep(cleared, 0, 0)
    svc.submitRubric(cleared.id, { criterion: criteria[0], score: 5 })
    svc.reset(cleared.id)

    const snapshot = svc.snapshot(cleared.id)
    assert.equal(snapshot.completedSteps, 0)
    assert.deepEqual(snapshot.openSteps, [])
    assert.equal(snapshot.toolCalls, 0)
    assert.deepEqual(snapshot.rubric, {})
    assert.equal(svc.verdict(cleared.id).status, 'insufficient-evidence')
    assert.equal(svc.verdict(kept.id).status, 'pass', 'reset must be scoped to the requested session')
  })

  scenario('step/end without step/start is a structural failure', () => {
    const session = makeSession()
    session.append('step/end', { turn: 0, step: 0 })
    const verdict = svc.verdict(session.id)
    assert.equal(verdict.status, 'needs-revision')
    assert.equal(verdict.completedSteps, 0)
    assert.ok(hasReason(verdict, /struct/i), 'unmatched step/end must be a structural reason')
  })

  scenario('duplicate step/start for an open step is a structural failure', () => {
    const session = makeSession()
    session.append('step/start', { turn: 0, step: 0 })
    session.append('step/start', { turn: 0, step: 0 })
    const verdict = svc.verdict(session.id)
    assert.equal(verdict.status, 'needs-revision')
    assert.ok(hasReason(verdict, /struct/i), 'duplicate open step must be a structural reason')
  })

  scenario('unclosed step is an open-steps failure', () => {
    const session = makeSession()
    session.append('step/start', { turn: 0, step: 0 })
    const verdict = svc.verdict(session.id)
    assert.equal(verdict.status, 'needs-revision')
    assert.ok(hasReason(verdict, /open.?step/i), 'unclosed step must be reported as an open step')
  })

  scenario('turn/step index monotonicity is enforced', () => {
    const session = makeSession()
    completeStep(session, 0, 0)
    completeStep(session, 1, 0)
    completeStep(session, 0, 5)
    const verdict = svc.verdict(session.id)
    assert.equal(verdict.status, 'needs-revision', 'a decreasing turn index must not be accepted as a healthy trajectory')
    assert.ok(hasReason(verdict, /struct/i), 'non-monotonic turn/step progression must be a structural reason')
  })

  scenario('repeated identical tool calls are detected', () => {
    const session = makeSession()
    const count = maxRepeated + 1
    for (let index = 0; index < count; index++) {
      session.append('tool/call', {
        turn: 0,
        step: 0,
        callId: `repeat-call-${index}`,
        name: 'read',
        arguments: '{"file_path":"/tmp/same-file.txt"}',
      })
    }
    const snapshot = svc.snapshot(session.id)
    assert.equal(snapshot.toolCalls, count, 'every real tool/call event must be counted')
    const verdict = svc.verdict(session.id)
    assert.equal(verdict.status, 'needs-revision')
    assert.ok(hasReason(verdict, /repeat/i), 'identical repeated calls must be reported')
  })

  scenario('distinct tool arguments are not repeated identical calls', () => {
    const session = makeSession()
    const argumentsList = [
      '{"file_path":"/tmp/a.txt"}',
      '{"file_path":"/tmp/b.txt"}',
      '{"file_path":"/tmp/c.txt"}',
    ]
    argumentsList.forEach((argumentsValue, index) => {
      session.append('tool/call', {
        turn: 0,
        step: 0,
        callId: `distinct-call-${index}`,
        name: 'read',
        arguments: argumentsValue,
      })
    })
    const snapshot = svc.snapshot(session.id)
    assert.equal(snapshot.toolCalls, 3)
    const verdict = svc.verdict(session.id)
    assert.ok(!hasReason(verdict, /repeat/i), 'identical tool name with different arguments must not be treated as the same call')
  })

  if (failures.length > 0) {
    assert.fail('independent runtime behavior mismatches:\n- ' + failures.join('\n- '))
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(typeof entryId, 'string')
  assert.equal(role, 'evaluationFeedback')
  assert.equal(typeof runTask, 'function')

  const svc = ctx.reflect.get('biolabEval')
  assert.ok(svc && typeof svc.verdict === 'function', 'biolabEval service must be registered in the integration profile')
  const criteria = criteriaOf(svc)
  const minMean = minMeanOf(svc)

  const failures = []
  const task = async (label, options) => {
    try {
      await runTask(options)
    } catch (error) {
      failures.push(`${label}: ${messageOf(error)}`)
    }
  }

  // Task 1: the verdict is fed back into the next real model request.
  await task('feedback-rendering', {
    prompt: '请检查当前评估反馈，并给出简短结论。',
    responses: ['已依据评估反馈完成检查。'],
    before(agent) {
      const sessionId = agent.session.id
      svc.reset(sessionId)
      for (const criterion of criteria) svc.submitRubric(sessionId, { criterion, score: 1 })
      const verdict = svc.verdict(sessionId)
      assert.equal(verdict.status, 'needs-revision', 'sub-threshold rubric must be a revision state before the turn')
      assert.ok(hasReason(verdict, /rubric|threshold/i), 'pre-turn verdict must explain the sub-threshold rubric')
      assert.ok(minMean > 1, 'the test score must be below the configured rubric threshold')
    },
    after(agent, { requests, events }) {
      assert.ok(events.some((event) => event.type === 'step/start'), 'the real turn must publish step/start')
      assert.ok(events.some((event) => event.type === 'step/end'), 'the real turn must publish step/end')
      const verdict = svc.verdict(agent.session.id)
      assert.ok(verdict.completedSteps >= 1, 'the service must observe the real completed step')
      assert.ok(Math.abs(verdict.rubricMean - 1) < 1e-9, 'the service must retain the submitted mean')
      assert.ok(requests.length >= 1, 'the turn must make a real model request')

      const text = requestText(requests[0])
      assert.match(text, /biolabEval/i, 'the assembled request must carry the biolabEval feedback report')
      assert.match(text, /status:\s*needs-revision/i, 'the report must render the current verdict status')
      assert.match(text, /rubricMean[^\n]*\b1(?:\.0+)?\b/i, 'the report must render the current rubric mean')
    },
  })

  // Task 2: a real failing tool result must move the verdict and the next request.
  const missingPath = join(process.cwd(), `.biolab-eval-missing-${Date.now()}.txt`)
  await task('real-tool-failure-feedback', {
    prompt: '读取该文件并汇报工具结果。',
    responses: [
      { tool: 'read', arguments: { file_path: missingPath } },
      '该工具调用失败，已记录。',
    ],
    before(agent) {
      const sessionId = agent.session.id
      svc.reset(sessionId)
      for (const criterion of criteria) svc.submitRubric(sessionId, { criterion, score: 4 })

      const definitions = ctx.tools.definitions(agent)
      const read = definitions.find((definition) => definition.name === 'read')
      assert.ok(read, 'the native read tool must be visible to the agent')
      assert.equal(read.parameters.type, 'object', 'read must expose a JSON-schema object')
      assert.ok(Array.isArray(read.parameters.required) && read.parameters.required.includes('file_path'), 'read must require file_path')
      assert.equal(read.parameters.properties.file_path.type, 'string', 'read.file_path must be a string')
    },
    after(agent, { requests, events }) {
      const failedResults = events.filter((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.isError === true)
      assert.ok(failedResults.length >= 1, 'reading a missing file must produce a real isError tool/result')

      const verdict = svc.verdict(agent.session.id)
      assert.ok(verdict.toolCalls >= 1, 'the service must count the real tool call')
      assert.ok(verdict.toolFailures >= 1, 'the service must count the real failed tool result')
      assert.equal(verdict.status, 'needs-revision', 'a tool failure must require revision')
      assert.ok(hasReason(verdict, /tool.?fail/i), 'the verdict must carry a tool-failure reason code')
      assert.ok(requests.length >= 2, 'the failed tool must trigger a follow-up model request')

      const text = requestText(requests[requests.length - 1])
      assert.match(text, /biolabEval/i, 'the follow-up request must carry the updated biolabEval report')
      assert.match(text, /toolFailures[^\n]*\b1\b/i, 'the report must render the new failure count')
      assert.match(text, /status:\s*needs-revision/i, 'the report must render the revision status after the failure')
    },
  })

  if (failures.length > 0) {
    assert.fail('independent integration behavior mismatches:\n- ' + failures.join('\n- '))
  }
}