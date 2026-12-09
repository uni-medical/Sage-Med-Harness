/**
 * Independent acceptance checks for the EMR-AGENT evaluation-feedback layer.
 *
 * Every expectation below is derived from the paper facts (EMR-AGENT,
 * arXiv:2510.00549v2: §3.2 error feedback, §3.3/§5.1 two-stage similarity,
 * §4.3 metrics) and from the real DSH runtime contracts, then compared with
 * observations taken from the running plugin, real appended session events,
 * a real deterministic-model turn and the host's native session read-back.
 *
 * This file deliberately does not import plugin source and never fabricates a
 * context object: plugin state is read through the registered service and the
 * live `systemPrompt` assembly; session state through `ctx.sessions`; the
 * turn through `runTask`; history through `ctx.sessionQuery.readSession`.
 */

const SERVICE_NAME = 'emrAgentEvalFeedbackService'
const CONTEXT_NAME = 'emrAgentEvalFeedbackRuntimeFeedback'
const CONTEXT_PREFIX = 'emrAgentEvalFeedback'
const HEADING = 'EMR-AGENT evaluation feedback state'

// Paper §3.2 / §5.1: the bounded recovery loop retries at most five times per
// error class, then gives up. §3.3/§5.1: first threshold 80, then user
// threshold (default 90). §4.3: report mean and SEM over repeated trials.
const PAPER_MAX_RETRIES = 5
const FIRST_THRESHOLD = 80
const USER_THRESHOLD = 90

const SCHEMA_FAIL_TEXT =
  'ERROR:  column "heartrate" does not exist\nLINE 1: SELECT heartrate FROM vitalperiodic LIMIT 1;'
const SYNTAX_FAIL_TEXT =
  'ERROR:  syntax error at or near "SELEC"\nLINE 1: SELEC count(*) FROM vitalperiodic;'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function textOf(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textOf).join('\n')
  return ''
}

function textOfMessage(message) {
  if (!message || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block === 'string') return block
      if (block && typeof block.text === 'string') return block.text
      return ''
    })
    .join('\n')
}

/** Parse the human-readable state line the plugin publishes as runtime context. */
function parseState(text) {
  const counts = /syntax_error=(\d+), wrong_schema=(\d+), unknown=(\d+)/.exec(text)
  const retries = /syntax=(\d+)\/(\d+), schema=(\d+)\/(\d+)/.exec(text)
  const lastClass = /last classification: ([a-z_]+|none)/.exec(text)
  const lastAction = /last recovery action: ([a-z_]+|none)/.exec(text)
  const thresholds = /first=(\d+), user=(\d+)/.exec(text)
  if (counts === null || retries === null || thresholds === null) {
    throw new Error(`unparseable evaluation-feedback context:\n${text}`)
  }
  return {
    counts: {
      syntax_error: Number(counts[1]),
      wrong_schema: Number(counts[2]),
      unknown: Number(counts[3]),
    },
    retries: {
      syntax: Number(retries[1]),
      maxSyntax: Number(retries[2]),
      schema: Number(retries[3]),
      maxSchema: Number(retries[4]),
    },
    lastClass: lastClass === null ? 'none' : lastClass[1],
    lastAction: lastAction === null ? 'none' : lastAction[1],
    thresholds: { first: Number(thresholds[1]), user: Number(thresholds[2]) },
    text,
  }
}

/** Assemble the prompt exactly as the host does and pick this plugin's context. */
async function liveFeedbackContext(ctx) {
  const assembled = await ctx.systemPrompt.assemble({})
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : []
  const hits = contexts
    .filter((entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(CONTEXT_PREFIX))
    .map((entry) => ({ name: entry.name, text: textOf(entry.text) }))
  return { assembled, hits }
}

/** Append one protocol-real observation pair (call + result) to a real session. */
async function appendObservation(session, seq, resultText, options = {}) {
  const callId = `call-${seq}`
  session.append('tool/call', {
    turn: 0,
    step: seq,
    callId,
    name: 'bash',
    arguments: JSON.stringify(
      options.arguments || { command: 'SELECT 1', description: 'probe the EMR database' },
    ),
  })
  // `tool/result` is surface-eligible, so it must carry the append marker;
  // `tool/call` is not surface-eligible and must never carry one.
  session.append(
    'tool/result',
    {
      turn: 0,
      step: seq,
      message: {
        role: 'tool',
        toolCallId: callId,
        isError: options.isError === true,
        content: [{ type: 'text', text: resultText }],
      },
    },
    { surfaceOp: 'append' },
  )
  await tick()
  return callId
}

/** Flatten request messages into role/source/text without collapsing the body. */
function messageList(request) {
  const raw = Array.isArray(request && request.messages) ? request.messages : []
  return raw.map((entry) => {
    const message = entry && typeof entry === 'object' && entry.role === undefined && entry.message ? entry.message : entry
    return {
      role: message && message.role,
      source: message && message.source,
      content: message && message.content,
      text: textOfMessage(message),
    }
  })
}

function snapshotsOf(messages) {
  return messages.filter(
    (m) => m.source && m.source.kind === 'runtime-context' && m.source.form === 'snapshot',
  )
}

/**
 * Runtime-layer check: the service is registered, the published runtime context
 * is a real live contribution, and the protocol-real event stream drives the
 * bounded feedback state machine exactly once per observation.
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', 'this check runs in the evaluationFeedback role')
  assert.match(String(entryId), /^dsh-plugin:[A-Za-z0-9._/-]+$/, 'entryId must be a plugin entry id')

  // 1. Published service surface (mechanism state + pure paper metrics).
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `service ${SERVICE_NAME} must be provided`)
  for (const method of [
    'recordSqlError',
    'recordTrial',
    'summarize',
    'snapshot',
    'classifySqlError',
    'nextRecoveryAction',
    'cohortF1',
    'mappingF1',
    'mappingBalancedAccuracy',
    'aggregateTrials',
    'twoStageThreshold',
  ]) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`)
  }

  const baseline = service.snapshot()
  assert.ok(baseline && typeof baseline === 'object')
  assert.ok(baseline.errorCounts && typeof baseline.errorCounts === 'object')
  for (const key of ['syntax_error', 'wrong_schema', 'unknown']) {
    assert.equal(typeof baseline.errorCounts[key], 'number', `errorCounts.${key} must be numeric`)
  }
  assert.ok(baseline.retries && typeof baseline.retries === 'object')
  assert.equal(typeof baseline.retries.syntaxRetries, 'number')
  assert.equal(typeof baseline.retries.schemaRetries, 'number')
  assert.equal(typeof baseline.eventCount, 'number')

  // 2. Live runtime context: one real contribution, dynamic text, paper budgets.
  const first = await liveFeedbackContext(ctx)
  assert.equal(first.hits.length, 1, 'the plugin publishes exactly one live runtime-context contribution')
  const hit = first.hits[0]
  assert.equal(hit.name, CONTEXT_NAME)
  assert.ok(hit.text.includes(HEADING), 'runtime context carries the state heading')
  const pre = parseState(hit.text)
  assert.equal(pre.thresholds.first, FIRST_THRESHOLD, 'stage-1 similarity threshold is the paper value 80')
  assert.equal(pre.thresholds.user, USER_THRESHOLD, 'stage-2 user similarity threshold is the paper value 90')
  assert.equal(pre.retries.maxSyntax, PAPER_MAX_RETRIES, 'bounded syntax-retry budget is the paper value 5')
  assert.equal(pre.retries.maxSchema, PAPER_MAX_RETRIES, 'bounded schema-retry budget is the paper value 5')
  // Independent mechanism state and published text must agree before we drive.
  assert.deepEqual(pre.counts, baseline.errorCounts, 'runtime-context counts match the live service state')
  assert.equal(pre.retries.syntax, baseline.retries.syntaxRetries)
  assert.equal(pre.retries.schema, baseline.retries.schemaRetries)

  // 3. Drive the state machine through a real session's event stream.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  let appended = 0
  await appendObservation(session, 0, SCHEMA_FAIL_TEXT)
  appended += 2
  const afterSchema = service.snapshot()
  assert.equal(
    afterSchema.errorCounts.wrong_schema,
    baseline.errorCounts.wrong_schema + 1,
    'one wrong-schema tool result increments wrong_schema exactly once',
  )
  assert.equal(afterSchema.errorCounts.syntax_error, baseline.errorCounts.syntax_error)
  assert.equal(afterSchema.retries.schemaRetries, baseline.retries.schemaRetries + 1)
  assert.equal(afterSchema.lastClassification.class, 'wrong_schema')
  assert.equal(afterSchema.lastRecovery.action, 'schema_relink', 'wrong schema rolls back to Schema Linking')

  // Negative cases: a healthy result and a transport failure are not SQL errors.
  await appendObservation(session, 1, 'QUERY OK: 1 row')
  appended += 2
  await appendObservation(session, 2, 'network transport interrupted: connection reset by peer', {
    isError: true,
  })
  appended += 2
  const afterNegatives = service.snapshot()
  assert.equal(afterNegatives.errorCounts.wrong_schema, afterSchema.errorCounts.wrong_schema)
  assert.equal(afterNegatives.errorCounts.syntax_error, afterSchema.errorCounts.syntax_error)
  assert.equal(afterNegatives.errorCounts.unknown, afterSchema.errorCounts.unknown)
  assert.equal(afterNegatives.retries.schemaRetries, afterSchema.retries.schemaRetries)

  // Syntax failures regenerate until the paper budget is used up, then give up.
  let syntaxUsed = afterNegatives.retries.syntaxRetries
  const maxSyntax = pre.retries.maxSyntax
  let seq = 3
  while (syntaxUsed < maxSyntax) {
    await appendObservation(session, seq, SYNTAX_FAIL_TEXT)
    appended += 2
    seq += 1
    syntaxUsed += 1
    const snap = service.snapshot()
    assert.equal(snap.errorCounts.syntax_error, afterNegatives.errorCounts.syntax_error + (syntaxUsed - afterNegatives.retries.syntaxRetries))
    assert.equal(snap.lastClassification.class, 'syntax_error')
    assert.equal(snap.lastRecovery.action, 'regenerate', 'a syntax error with budget left regenerates')
    assert.equal(snap.retries.syntaxRetries, syntaxUsed)
  }
  await appendObservation(session, seq, SYNTAX_FAIL_TEXT)
  appended += 2
  seq += 1
  const exhausted = service.snapshot()
  assert.equal(exhausted.lastRecovery.action, 'give_up', 'the loop gives up at the retry budget')
  await appendObservation(session, seq, SYNTAX_FAIL_TEXT)
  appended += 2
  seq += 1
  const terminal = service.snapshot()
  assert.equal(terminal.lastRecovery.action, 'give_up', 'give_up is terminal, not a new retry')

  // Per-class budgets are independent: exhausting syntax leaves schema intact.
  await appendObservation(session, seq, SCHEMA_FAIL_TEXT)
  appended += 2
  seq += 1
  const perClass = service.snapshot()
  assert.equal(perClass.lastRecovery.action, 'schema_relink')
  assert.equal(perClass.errorCounts.wrong_schema, afterNegatives.errorCounts.wrong_schema + 1)

  assert.equal(
    perClass.eventCount,
    baseline.eventCount + appended,
    'every real session event is counted exactly once',
  )

  // 4. Dynamic text: re-assembly now reflects the new mechanism state.
  const later = await liveFeedbackContext(ctx)
  assert.equal(later.hits.length, 1)
  const post = parseState(later.hits[0].text)
  assert.notEqual(later.hits[0].text, hit.text, 'runtime context text is dynamic, not a static snapshot')
  assert.deepEqual(post.counts, perClass.errorCounts)
  assert.equal(post.retries.syntax, perClass.retries.syntaxRetries)
  assert.equal(post.lastAction, 'schema_relink')

  // 5. Paper §4.3 metrics through the registered service (independent fixtures).
  const cohort = service.cohortF1([1, 2, 3, 9], [1, 2, 4])
  assert.ok(Math.abs(cohort.f1 - 4 / 7) < 1e-12, 'cohort F1 fixture')
  const gold = new Map([
    ['heart_rate', [211, 212]],
    ['sbp', [220, 221]],
  ])
  const predicted = new Map([
    ['heart_rate', [211, 999]],
    ['sbp', [220, 300]],
  ])
  assert.ok(Math.abs(service.mappingF1(predicted, gold).f1 - 0.5) < 1e-12)
  assert.ok(Math.abs(service.mappingBalancedAccuracy(predicted, gold).balancedAccuracy - 0.25) < 1e-12)
  const twoStage = service.twoStageThreshold(
    [95, 85, 80, 90, 79.9].map((score, id) => ({ id, score })),
    FIRST_THRESHOLD,
    USER_THRESHOLD,
  )
  assert.deepEqual(twoStage.stage1.map((c) => c.score), [95, 85, 80, 90])
  assert.deepEqual(twoStage.stage2.map((c) => c.score), [95, 90])

  service.recordTrial('mappingF1', 0.5)
  service.recordTrial('mappingF1', 0.6)
  service.recordTrial('mappingF1', 0.7)
  const summary = service.summarize()
  assert.ok(summary.mappingF1 && summary.mappingF1.n === 3)
  assert.ok(Math.abs(summary.mappingF1.mean - 0.6) < 1e-12)
  assert.ok(Math.abs(summary.mappingF1.sem - Math.sqrt(0.01 / 3)) < 1e-12, 'SEM over repeated trials')
}

/**
 * Integration-layer check: one complete real deterministic-model turn executes
 * the native bash tool, the failure reaches the plugin through the host event
 * protocol, the model-visible request body carries the refreshed snapshot, and
 * the native session read-back shows the full lifecycle.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', 'this check runs in the evaluationFeedback role')
  assert.match(String(entryId), /^dsh-plugin:[A-Za-z0-9._/-]+$/)
  assert.equal(typeof runTask, 'function', 'the harness must provide a real runTask')

  const service = ctx.reflect.get(SERVICE_NAME)
  const before = service.snapshot()
  const preText = (await liveFeedbackContext(ctx)).hits[0].text
  const maxSchema = parseState(preText).retries.maxSchema
  const expectedAction = before.retries.schemaRetries >= maxSchema ? 'give_up' : 'schema_relink'

  const command =
    "printf 'ERROR:  column \"heartrate\" does not exist\\nLINE 1: SELECT heartrate FROM vitalperiodic LIMIT 1;\\n'; exit 1"
  let agentRef = null
  const result = await runTask({
    prompt:
      'Reproduce the reported vital-sign query failure against the local EMR database with the bash tool, ' +
      'exactly as instructed, then report to the user which column failed and what the recovery step is.',
    responses: [
      {
        tool: 'bash',
        arguments: {
          command,
          description: 'Run the failing vitals query to reproduce the schema error',
        },
      },
      '执行失败：当前数据库没有 heartrate 列，已记录该 wrong_schema 观测并回到 Schema Linking。',
    ],
    before(agent) {
      agentRef = agent
    },
    after(agent) {
      agentRef = agent
    },
  })
  assert.ok(agentRef && agentRef.session, 'runTask must expose the real agent session')

  // 1. The tool the model saw and called is the native host bash tool.
  const definitions = ctx.tools.definitions(agentRef)
  const bash = Array.isArray(definitions) ? definitions.find((d) => d && d.name === 'bash') : undefined
  assert.ok(bash, 'the native bash tool is exposed to the model')
  assert.ok(bash.parameters && bash.parameters.properties && bash.parameters.properties.command)
  assert.ok(bash.parameters.properties.description)
  assert.ok(Array.isArray(bash.parameters.required))
  assert.ok(bash.parameters.required.includes('command') && bash.parameters.required.includes('description'))

  // 2. Two real model requests: the tool-calling step and the reporting step.
  assert.ok(Array.isArray(result.requests), 'runTask returns the real request bodies')
  assert.equal(result.requests.length, 2)

  // 3. Mechanism state advanced exactly once for the real failure.
  const post = service.snapshot()
  assert.equal(post.errorCounts.wrong_schema, before.errorCounts.wrong_schema + 1)
  assert.equal(post.errorCounts.syntax_error, before.errorCounts.syntax_error)
  assert.equal(post.retries.schemaRetries, before.retries.schemaRetries + 1)
  assert.equal(post.lastClassification.class, 'wrong_schema')
  assert.equal(post.lastRecovery.action, expectedAction)
  assert.ok(post.eventCount > before.eventCount, 'the real turn produced session events')

  // 4. Model-visible body: the failed tool result and the refreshed snapshot.
  const msgs1 = messageList(result.requests[0])
  const msgs2 = messageList(result.requests[1])
  assert.ok(
    msgs1.some((m) => m.role === 'user' && m.text.includes('EMR')),
    'request 1 carries the real user prompt',
  )
  const toolMessage = msgs2.find((m) => m.role === 'tool' && m.text.includes('does not exist'))
  assert.ok(toolMessage, 'the failed tool result is visible to the model')
  assert.ok(toolMessage.text.includes('[exit code: 1]'), 'nonzero exit is reported in the body')
  assert.ok(toolMessage.text.indexOf('does not exist') >= 0)

  const preLine = `wrong_schema=${before.errorCounts.wrong_schema},`
  const postLine = `wrong_schema=${post.errorCounts.wrong_schema},`
  const snaps1 = snapshotsOf(msgs1)
  const snaps2 = snapshotsOf(msgs2)
  assert.ok(snaps1.length >= 1, 'request 1 carries a runtime-context snapshot')
  assert.equal(
    msgs1.filter((m) => m.text.includes(preLine)).length,
    1,
    'the pre-turn snapshot appears exactly once in request 1',
  )
  assert.ok(snaps2.length >= 2, 'the request history preserves earlier snapshots and adds a fresh one')
  const latest = snaps2[snaps2.length - 1]
  assert.ok(latest.text.includes('<system-reminder>'), 'the snapshot is the host runtime-context message')
  assert.ok(latest.text.includes(postLine), 'the latest snapshot reflects the post-failure state')
  assert.equal(
    msgs2.filter((m) => m.text.includes(postLine)).length,
    1,
    'the post-failure snapshot appears exactly once in request 2',
  )

  // 5. Native read-back of the real model session.
  const sessionId = agentRef.session.id || (agentRef.session.header && agentRef.session.header.id)
  assert.equal(typeof sessionId, 'string', 'the real session has an id')
  const read = await ctx.sessionQuery.readSession(sessionId)
  assert.ok(read && read.session && read.session.id === sessionId)
  const events = Array.isArray(read.events) ? read.events : []
  assert.ok(events.length >= 4, 'the session log contains the whole turn')
  for (let index = 0; index < events.length; index += 1) {
    assert.equal(events[index].seq, index, 'the native read-back replays a contiguous event log')
  }

  const calls = events.filter((e) => e.type === 'tool/call' && e.data && e.data.name === 'bash')
  assert.equal(calls.length, 1, 'one native bash call was recorded')
  const callId = calls[0].data.callId
  const results = events.filter(
    (e) =>
      e.type === 'tool/result' &&
      e.data &&
      e.data.message &&
      e.data.message.toolCallId === callId,
  )
  assert.equal(results.length, 1, 'one matching tool result was recorded')
  const resultText = textOfMessage(results[0].data.message)
  assert.ok(resultText.includes('does not exist'))
  assert.ok(resultText.includes('[exit code: 1]'))
  assert.equal(results[0].data.message.isError, false, 'a nonzero exit is a body report, not a tool error')

  const snapshotEvents = events.filter(
    (e) =>
      e.type === 'user/message' &&
      e.data &&
      e.data.source &&
      e.data.source.kind === 'runtime-context' &&
      e.data.source.form === 'snapshot',
  )
  assert.ok(snapshotEvents.length >= 2, 'the host appended a refreshed snapshot for the tool step')
  const lastSnapshot = snapshotEvents[snapshotEvents.length - 1]
  const lastText = textOfMessage(lastSnapshot.data)
  assert.ok(lastText.includes(postLine), 'native read-back agrees with the request body')
  const sections = lastSnapshot.data.source.sections
  assert.ok(Array.isArray(sections) && sections.length > 0)
  const own = sections.filter((s) => s && typeof s.name === 'string' && s.name.startsWith(CONTEXT_PREFIX))
  assert.equal(own.length, 1, 'the evaluation-feedback section appears once in the snapshot')
  assert.ok(textOf(own[0].text).includes(postLine))

  const assistants = events.filter((e) => e.type === 'assistant/message')
  assert.ok(assistants.length >= 1, 'the real turn produced an assistant message')
  const finalText = textOfMessage(assistants[assistants.length - 1].data.message)
  assert.ok(finalText.includes('Schema Linking'), 'the deterministic model reported the recovery step')
}