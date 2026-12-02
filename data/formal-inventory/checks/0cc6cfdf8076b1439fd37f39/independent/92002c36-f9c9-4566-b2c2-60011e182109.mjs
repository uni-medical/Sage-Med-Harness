// LOCKED: false
// Independent acceptance for the evaluationFeedback entry.
//
// Paper basis (Virtual Lab, Supplementary Note 3/Supplementary Fig. 3): an
// individual meeting pairs a scientist agent with a Scientific Critic. The
// critic must (1) give non-empty feedback with concrete improvement suggestions,
// (2) assert and police adherence to the agenda and every agenda question, and
// (3) only criticise - never implement the answer. The scientist then revises
// against the critic's most recent feedback, and the loop iterates. The plugin
// is an observer/extension over the native DSH Agent loop; it does not decide
// the next model/tool call, so this check must not claim loop replacement.
//
// Corrected real-DSH contract (the old frozen check was wrong here):
//   * Structured answer/critique/revision inputs are plugin-owned extension
//     records, written with the host-fixed SDK's appendPluginRecord(), whose
//     names live under `plugin:critic-loop-evaluator/...` and are therefore
//     marked ignorable. Writing unknown REQUIRED event types with
//     session.append() (the old `answer/submitted`, `critic/feedback`,
//     `answer/revised`) corrupts the stored session and is refused by
//     sessionQuery.readSession(); that was the recorded preflight failure.
//   * A real native Assistant message is the revision of a pending valid
//     critique. This is the integration behaviour that keeps the evaluator from
//     being a manually-fed, unexecuted state machine.
//   * Native user/assistant/turn/step/request events are produced by real
//     Agent turns via runTask; this check never hand-assembles them.
//
// Offline blind-ranking and code-enhancement pure functions are the installed
// self-test's responsibility; this check exercises only the runtime service.

const ROLE = 'evaluationFeedback'
const SERVICE = 'criticLoopEvaluator'
const RECORD_NS = 'plugin:critic-loop-evaluator'

// Record grammar: `plugin:` + slash-separated lowercase segments.
const RECORD = {
  answer: `${RECORD_NS}/answer/submitted`,
  critique: `${RECORD_NS}/critic/feedback`,
  revision: `${RECORD_NS}/answer/revised`,
}

const AGENDA = ['q1', 'q2']

// Marker that must never reach a model-visible request: extension records are
// ignorable log-only state and do not enter the surface.
const REVIEWER_MARKER = 'REVIEWER-ONLY-7Q'

const INITIAL_ANSWER =
  'Draft answer: rank point mutations with ESM, then validate the top candidates with AlphaFold-Multimer and Rosetta.'
const REVISED_ANSWER =
  'Revised answer: validate the input sequence first, then rank mutations with ESM and justify the ranking with AlphaFold-Multimer interface pLDDT and Rosetta binding energy.'
const NEGATIVE_ANSWER = 'Answer recorded without any pending critic feedback.'

const VALID_CRITIQUE = {
  id: 'crit-1',
  text: `${REVIEWER_MARKER}: the draft omits sequence validation and does not justify the mutation ranking.`,
  implementation: 'none',
  adherence: true,
  coveredQuestions: ['q1', 'q2'],
  suggestions: [
    'Add explicit sequence validation and error handling.',
    'Justify the mutation ranking against the agenda question.',
  ],
}

// Each fixture below violates exactly one of the three critic constraints.
const SINGLE_DEFECT_CRITIQUES = [
  {
    label: 'empty-text',
    rule: 'non-empty feedback text',
    critique: { ...VALID_CRITIQUE, id: 'crit-empty-text', text: '   ' },
  },
  {
    label: 'no-suggestions',
    rule: 'at least one concrete suggestion',
    critique: { ...VALID_CRITIQUE, id: 'crit-no-suggestions', suggestions: [] },
  },
  {
    label: 'non-adherent',
    rule: 'assert agenda adherence',
    critique: { ...VALID_CRITIQUE, id: 'crit-non-adherent', adherence: false },
  },
  {
    label: 'missing-coverage',
    rule: 'cover every agenda question',
    critique: { ...VALID_CRITIQUE, id: 'crit-missing-coverage', coveredQuestions: ['q1'] },
  },
  {
    label: 'critic-implemented',
    rule: 'critic must not implement the answer',
    critique: { ...VALID_CRITIQUE, id: 'crit-implemented', implementation: 'provided' },
  },
]

// Four violations at once must still count as ONE invalid critique.
const MULTI_DEFECT_CRITIQUE = {
  ...VALID_CRITIQUE,
  id: 'crit-multi-defect',
  text: '  ',
  implementation: 'provided',
  adherence: false,
  coveredQuestions: [],
  suggestions: [],
}

const NO_AGENDA_CRITIQUE = {
  ...VALID_CRITIQUE,
  id: 'crit-no-agenda',
  coveredQuestions: [],
}

// Exported so the mandatory preflight can independently re-derive counts from
// the same fixtures without invoking the plugin or creating a fake ctx.
export const PREFLIGHT_FIXTURES = {
  role: ROLE,
  recordTypes: RECORD,
  agenda: AGENDA,
  validCritique: VALID_CRITIQUE,
  singleDefectCritiques: SINGLE_DEFECT_CRITIQUES,
  multiDefectCritique: MULTI_DEFECT_CRITIQUE,
  noAgendaCritique: NO_AGENDA_CRITIQUE,
}

function isObject(value) {
  return value !== null && typeof value === 'object'
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

function requestText(request) {
  if (!isObject(request) || !Array.isArray(request.messages)) return ''
  return request.messages
    .map((message) => (isObject(message) ? textOf(message.content) : ''))
    .join('\n')
}

async function loadHostSessionSdk(ctx, assert) {
  assert.ok(isObject(ctx), 'the check needs the real DSH context')
  assert.ok(
    isObject(ctx.loader) && typeof ctx.loader.import === 'function',
    'ctx.loader.import is required to obtain the host-fixed session SDK',
  )
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session')
  assert.ok(isObject(sdk), 'the host session SDK module must load')
  assert.equal(
    typeof sdk.appendPluginRecord,
    'function',
    'the host session SDK must expose appendPluginRecord for ignorable extension records',
  )
  assert.ok(
    sdk.KNOWN_SESSION_EVENT_TYPES instanceof Set,
    'the host session SDK must expose KNOWN_SESSION_EVENT_TYPES',
  )
  for (const type of Object.values(RECORD)) {
    assert.ok(
      !sdk.KNOWN_SESSION_EVENT_TYPES.has(type),
      `${type} must be plugin-owned state outside the released event vocabulary`,
    )
    assert.ok(
      /^plugin:[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/.test(type),
      `${type} must satisfy the plugin record type grammar`,
    )
  }
  return sdk
}

function createSession(ctx, assert, label, cwd) {
  assert.equal(typeof ctx.sessions.create, 'function', `${label}: ctx.sessions.create is required`)
  const session = ctx.sessions.create(undefined, { meta: { cwd } })
  assert.ok(isObject(session), `${label}: a real Session must be created`)
  assert.ok(isObject(session.header), `${label}: the Session must expose its real header`)
  assert.equal(session.header.cwd, cwd, `${label}: the Session must carry the real working directory`)
  assert.equal(typeof session.header.id, 'string', `${label}: the Session must carry a durable id`)
  return session
}

function record(ctx, sdk, assert, session, type, data, label) {
  const before = session.seq
  const seq = sdk.appendPluginRecord(session, type, data)
  assert.ok(Number.isInteger(seq), `${label}: appendPluginRecord must return a sequence number`)
  assert.ok(session.seq > before, `${label}: the extension record must enter the real Session log`)
  return seq
}

function submitAnswer(ctx, sdk, assert, session, text, agendaQuestions, label) {
  const data = { text }
  if (agendaQuestions !== undefined) data.agendaQuestions = agendaQuestions
  record(ctx, sdk, assert, session, RECORD.answer, data, label)
}

function submitCritique(ctx, sdk, assert, session, critique, label) {
  record(ctx, sdk, assert, session, RECORD.critique, critique, label)
}

function submitRevision(ctx, sdk, assert, session, text, addressesCritiqueId, label) {
  record(ctx, sdk, assert, session, RECORD.revision, { text, addressesCritiqueId }, label)
}

function expectSummary(assert, service, session, expected, label) {
  const summary = service.summary(session)
  assert.ok(isObject(summary), `${label}: summary(session) must return an object`)
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(summary[key], value, `${label}: summary.${key} must be ${value}`)
  }
}

function readService(ctx, assert) {
  assert.ok(
    isObject(ctx.reflect) && typeof ctx.reflect.get === 'function',
    'ctx.reflect.get is required to read the provided service',
  )
  const service = ctx.reflect.get(SERVICE)
  assert.ok(isObject(service), `the installed Profile must provide ${SERVICE}`)
  for (const method of ['recordOf', 'summary', 'violations', 'isConverged']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be a query method`)
  }
  return service
}

function assertBindings(assert, entryId, role) {
  assert.equal(role, ROLE, 'this check is only valid for the evaluationFeedback role')
  assert.ok(
    typeof entryId === 'string' && entryId.length > 0,
    'the check must be bound to the current non-empty entry id',
  )
}

/**
 * Layer 1: the runtime state machine, driven through the real Session log with
 * ignorable extension records and queried through the installed service.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assertBindings(assert, entryId, role)
  const sdk = await loadHostSessionSdk(ctx, assert)
  const service = readService(ctx, assert)
  const cwd = process.cwd()

  // Empty state: a fresh real Session has no rounds, no violations, no convergence.
  const empty = createSession(ctx, assert, 'empty', cwd)
  assert.deepEqual(service.recordOf(empty), [], 'empty: a fresh Session records no rounds')
  expectSummary(
    assert,
    service,
    empty,
    { critiques: 0, revisions: 0, invalidCritiques: 0, unaddressedRevisions: 0 },
    'empty',
  )
  assert.equal(service.violations(empty).length, 0, 'empty: no violations')
  assert.equal(service.isConverged(empty), false, 'empty: a fresh Session is not converged')

  // Paper loop: answer -> valid critique -> revision bound to the latest valid id.
  const valid = createSession(ctx, assert, 'valid', cwd)
  submitAnswer(ctx, sdk, assert, valid, INITIAL_ANSWER, AGENDA, 'valid')
  assert.ok(
    service.recordOf(valid).length >= 1,
    'valid: the submitted answer must be recorded per Session',
  )
  assert.ok(
    JSON.stringify(service.recordOf(valid)).includes(INITIAL_ANSWER),
    'valid: recordOf must expose the submitted answer text',
  )
  assert.equal(service.isConverged(valid), false, 'valid: an answer alone must not converge')

  submitCritique(ctx, sdk, assert, valid, VALID_CRITIQUE, 'valid')
  expectSummary(
    assert,
    service,
    valid,
    { critiques: 1, revisions: 0, invalidCritiques: 0, unaddressedRevisions: 0 },
    'valid after critique',
  )
  assert.equal(service.violations(valid).length, 0, 'valid: a conforming critique is no violation')
  assert.equal(service.isConverged(valid), false, 'valid: feedback alone must not converge')

  submitRevision(ctx, sdk, assert, valid, REVISED_ANSWER, VALID_CRITIQUE.id, 'valid')
  expectSummary(
    assert,
    service,
    valid,
    { critiques: 1, revisions: 1, invalidCritiques: 0, unaddressedRevisions: 0 },
    'valid after revision',
  )
  assert.equal(service.violations(valid).length, 0, 'valid: no violation')
  assert.equal(service.isConverged(valid), true, 'valid: a complete valid round converges')
  assert.ok(
    service.recordOf(valid).length >= 3,
    'valid: answer, critique and revision must all be recorded',
  )

  // Each single defect of the three critic constraints is rejected, stays a
  // violation, and prevents convergence even after a later revision.
  for (const { label, rule, critique } of SINGLE_DEFECT_CRITIQUES) {
    const session = createSession(ctx, assert, label, cwd)
    submitAnswer(ctx, sdk, assert, session, INITIAL_ANSWER, AGENDA, label)
    submitCritique(ctx, sdk, assert, session, critique, label)
    expectSummary(
      assert,
      service,
      session,
      { critiques: 1, revisions: 0, invalidCritiques: 1, unaddressedRevisions: 0 },
      label,
    )
    assert.equal(service.violations(session).length, 1, `${label}: exactly one violation (${rule})`)
    assert.equal(
      service.violations(session)[0].kind,
      'critique',
      `${label}: the invalid critique is the violation`,
    )
    assert.equal(
      service.isConverged(session),
      false,
      `${label}: an invalid critique must not converge the loop`,
    )

    submitRevision(ctx, sdk, assert, session, REVISED_ANSWER, critique.id, label)
    expectSummary(
      assert,
      service,
      session,
      { critiques: 1, revisions: 1, invalidCritiques: 1, unaddressedRevisions: 1 },
      `${label} after revision`,
    )
    assert.ok(
      service.violations(session).some((violation) => violation.kind === 'critique'),
      `${label}: a later revision must not erase the recorded critique violation`,
    )
    assert.equal(
      service.isConverged(session),
      false,
      `${label}: a revision to an invalid critique must not converge`,
    )
  }

  // Several defects at once are one invalid critique, not four violations.
  const multi = createSession(ctx, assert, 'multi-defect', cwd)
  submitAnswer(ctx, sdk, assert, multi, INITIAL_ANSWER, AGENDA, 'multi-defect')
  submitCritique(ctx, sdk, assert, multi, MULTI_DEFECT_CRITIQUE, 'multi-defect')
  expectSummary(
    assert,
    service,
    multi,
    { critiques: 1, revisions: 0, invalidCritiques: 1 },
    'multi-defect',
  )
  assert.equal(
    service.violations(multi).length,
    1,
    'multi-defect: multiple defects are still one invalid critique record',
  )
  assert.ok(
    service.violations(multi)[0].errors.length >= 2,
    'multi-defect: the violation must explain more than one defect',
  )
  assert.equal(service.isConverged(multi), false, 'multi-defect: must not converge')

  // Feedback before any submitted answer is out of order: the evaluator may
  // ignore it or record it as invalid, but it must never be a valid round.
  const early = createSession(ctx, assert, 'before-answer', cwd)
  submitCritique(
    ctx,
    sdk,
    assert,
    early,
    { ...VALID_CRITIQUE, id: 'crit-before-answer' },
    'before-answer',
  )
  const earlySummary = service.summary(early)
  assert.ok(
    earlySummary.critiques === 0 || earlySummary.invalidCritiques === 1,
    'before-answer: a critique without a submitted answer must not be accepted',
  )
  assert.equal(earlySummary.revisions, 0, 'before-answer: no revision can exist yet')
  assert.equal(service.isConverged(early), false, 'before-answer: must not converge')

  // A revision cannot cite an absent or stale critique id.
  const stale = createSession(ctx, assert, 'stale-revision', cwd)
  submitAnswer(ctx, sdk, assert, stale, INITIAL_ANSWER, AGENDA, 'stale-revision')
  submitCritique(ctx, sdk, assert, stale, VALID_CRITIQUE, 'stale-revision')
  submitRevision(ctx, sdk, assert, stale, REVISED_ANSWER, 'crit-does-not-exist', 'stale-revision')
  expectSummary(
    assert,
    service,
    stale,
    { critiques: 1, revisions: 1, invalidCritiques: 0, unaddressedRevisions: 1 },
    'stale-revision',
  )
  assert.equal(service.violations(stale).length, 1, 'stale-revision: one unaddressed revision')
  assert.equal(service.violations(stale)[0].kind, 'revision', 'stale-revision: the revision is the violation')
  assert.equal(service.isConverged(stale), false, 'stale-revision: must not converge')

  const noCritique = createSession(ctx, assert, 'revision-without-critique', cwd)
  submitAnswer(ctx, sdk, assert, noCritique, INITIAL_ANSWER, AGENDA, 'revision-without-critique')
  submitRevision(
    ctx,
    sdk,
    assert,
    noCritique,
    REVISED_ANSWER,
    VALID_CRITIQUE.id,
    'revision-without-critique',
  )
  expectSummary(
    assert,
    service,
    noCritique,
    { critiques: 0, revisions: 1, invalidCritiques: 0, unaddressedRevisions: 1 },
    'revision-without-critique',
  )
  assert.equal(
    service.isConverged(noCritique),
    false,
    'revision-without-critique: must not converge',
  )

  // The revision binds to the LATEST valid critique, and the earlier violation persists.
  const latest = createSession(ctx, assert, 'latest-critique', cwd)
  submitAnswer(ctx, sdk, assert, latest, INITIAL_ANSWER, AGENDA, 'latest-critique')
  submitCritique(ctx, sdk, assert, latest, { ...VALID_CRITIQUE, id: 'crit-a' }, 'latest-critique')
  submitCritique(
    ctx,
    sdk,
    assert,
    latest,
    {
      ...VALID_CRITIQUE,
      id: 'crit-b',
      text: 'A second, later critique asks for a clearer justification.',
      suggestions: ['Make the ranking justification explicit.'],
    },
    'latest-critique',
  )
  submitRevision(ctx, sdk, assert, latest, REVISED_ANSWER, 'crit-a', 'latest-critique')
  expectSummary(
    assert,
    service,
    latest,
    { critiques: 2, revisions: 1, invalidCritiques: 0, unaddressedRevisions: 1 },
    'latest-critique after stale revision',
  )
  assert.equal(
    service.isConverged(latest),
    false,
    'latest-critique: an earlier critique id must not close the latest round',
  )
  submitRevision(ctx, sdk, assert, latest, REVISED_ANSWER, 'crit-b', 'latest-critique')
  expectSummary(
    assert,
    service,
    latest,
    { critiques: 2, revisions: 2, invalidCritiques: 0, unaddressedRevisions: 1 },
    'latest-critique after correct revision',
  )
  assert.equal(
    service.isConverged(latest),
    false,
    'latest-critique: the earlier violation must keep the loop open',
  )

  // Boundary: without declared agenda questions there is nothing to cover, so a
  // well-formed critique with empty coverage is valid and the round can close.
  const noAgenda = createSession(ctx, assert, 'no-agenda', cwd)
  submitAnswer(ctx, sdk, assert, noAgenda, INITIAL_ANSWER, undefined, 'no-agenda')
  submitCritique(ctx, sdk, assert, noAgenda, NO_AGENDA_CRITIQUE, 'no-agenda')
  expectSummary(
    assert,
    service,
    noAgenda,
    { critiques: 1, revisions: 0, invalidCritiques: 0 },
    'no-agenda after critique',
  )
  assert.equal(service.isConverged(noAgenda), false, 'no-agenda: no revision yet')
  submitRevision(ctx, sdk, assert, noAgenda, REVISED_ANSWER, NO_AGENDA_CRITIQUE.id, 'no-agenda')
  assert.equal(service.isConverged(noAgenda), true, 'no-agenda: a valid round converges')

  // State is per Session, never global or shared by header identity alone.
  const isolated = createSession(ctx, assert, 'isolation', cwd)
  submitAnswer(ctx, sdk, assert, isolated, 'Another draft answer.', AGENDA, 'isolation')
  expectSummary(
    assert,
    service,
    isolated,
    { critiques: 0, revisions: 0, invalidCritiques: 0, unaddressedRevisions: 0 },
    'isolation',
  )
  assert.equal(service.isConverged(isolated), false, 'isolation: a new Session starts unconverged')
  assert.equal(service.violations(isolated).length, 0, 'isolation: no inherited violations')
  assert.equal(service.isConverged(valid), true, 'isolation: the converged Session keeps its state')
  assert.equal(service.isConverged(noAgenda), true, 'isolation: the other converged Session keeps its state')
}

/**
 * Layer 2: a fresh real DSH Profile. A real Agent turn is the revision of a
 * pending valid critique; the same real turn without a pending critique must
 * not be recorded as a revision. The check never hand-builds turn/step/request
 * events and never writes unknown required event types.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assertBindings(assert, entryId, role)
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  const sdk = await loadHostSessionSdk(ctx, assert)
  const service = readService(ctx, assert)

  let revisionSession = null

  const beforeRevision = async (agent) => {
    assert.ok(isObject(agent) && isObject(agent.session), 'before must receive a real Agent with a Session')
    revisionSession = agent.session
    assert.equal(typeof revisionSession.header.cwd, 'string', 'the Agent Session must carry a real cwd')
    assert.ok(revisionSession.header.cwd.length > 0, 'the Agent Session cwd must be non-empty')

    // Task input: an initial answer plus one pending valid critic feedback.
    record(ctx, sdk, assert, revisionSession, RECORD.answer, { text: INITIAL_ANSWER, agendaQuestions: AGENDA }, 'integration before')
    record(ctx, sdk, assert, revisionSession, RECORD.critique, VALID_CRITIQUE, 'integration before')
    expectSummary(
      assert,
      service,
      revisionSession,
      { critiques: 1, revisions: 0, invalidCritiques: 0, unaddressedRevisions: 0 },
      'integration before',
    )
    assert.equal(
      service.isConverged(revisionSession),
      false,
      'integration before: a pending critique leaves the loop open',
    )
    assert.equal(service.violations(revisionSession).length, 0, 'integration before: no violation')
  }

  const afterRevision = async (agent, { requests, events } = {}) => {
    assert.ok(isObject(agent) && isObject(agent.session), 'after must receive the same real Agent')
    assert.equal(agent.session, revisionSession, 'after must inspect the Session configured in before')
    assert.ok(
      Array.isArray(requests) && requests.length >= 1,
      'the real Agent turn must produce at least one model request',
    )
    assert.ok(Array.isArray(events) && events.length > 0, 'the real Agent turn must return Session events')

    const mainRequest = requests[0]
    assert.ok(Array.isArray(mainRequest.messages), 'the model request must carry raw DSH messages')
    const prompt = requestText(mainRequest)
    assert.ok(
      prompt.includes('submit the revised answer'),
      'the real model request must carry the declared revision task',
    )
    assert.ok(
      !prompt.includes(REVIEWER_MARKER),
      'ignorable extension records must not enter the model-visible request surface',
    )

    // Native lifecycle: a real turn/step tree, not a hand-assembled event.
    const types = events.map((event) => event.type)
    for (const required of ['turn/start', 'step/start', 'step/end', 'turn/end']) {
      assert.ok(types.includes(required), `the real turn must record ${required}`)
    }
    assert.ok(
      types.indexOf('turn/start') < types.indexOf('step/start'),
      'the step must start inside the turn',
    )
    assert.ok(
      types.indexOf('step/start') < types.indexOf('step/end'),
      'step/start must precede step/end',
    )
    assert.ok(
      types.indexOf('step/end') < types.indexOf('turn/end'),
      'step/end must precede turn/end',
    )

    const assistant = events.filter((event) => event.type === 'assistant/message').at(-1)
    assert.ok(assistant, 'the real Agent turn must record an assistant/message event')
    assert.equal(
      textOf(assistant.data.message.content),
      REVISED_ANSWER,
      'the assistant message must be the deterministic revised answer',
    )

    // The evaluator consumed the real assistant message as the revision of the
    // pending critique; the check never appended an answer/revised record.
    expectSummary(
      assert,
      service,
      revisionSession,
      { critiques: 1, revisions: 1, invalidCritiques: 0, unaddressedRevisions: 0 },
      'integration after revision',
    )
    assert.equal(
      service.isConverged(revisionSession),
      true,
      'integration after: the valid critique plus the real revision must converge',
    )
    assert.equal(service.violations(revisionSession).length, 0, 'integration after: no violation')
    assert.ok(
      service.recordOf(revisionSession).length >= 3,
      'integration after: answer, critique and real revision must all be recorded',
    )
    assert.ok(
      events.some(
        (event) =>
          event.type === 'assistant/message' &&
          textOf(event.data.message.content) === REVISED_ANSWER,
      ),
      'the real Session events must contain the revision assistant message',
    )
  }

  // Negative control first, on a real state that has a submitted answer but NO
  // pending critique: the next real assistant message must not be a revision.
  let answerOnlySession = null
  const negative = await runTask({
    prompt: 'Submit your answer for the agenda now.',
    responses: [NEGATIVE_ANSWER],
    before: async (agent) => {
      assert.ok(isObject(agent) && isObject(agent.session), 'negative before needs a real Agent')
      answerOnlySession = agent.session
      record(
        ctx,
        sdk,
        assert,
        answerOnlySession,
        RECORD.answer,
        { text: INITIAL_ANSWER, agendaQuestions: AGENDA },
        'integration negative before',
      )
      expectSummary(
        assert,
        service,
        answerOnlySession,
        { critiques: 0, revisions: 0 },
        'integration negative before',
      )
      assert.equal(service.isConverged(answerOnlySession), false, 'negative before: not converged')
      assert.equal(service.violations(answerOnlySession).length, 0, 'negative before: no violation')
    },
    after: async (agent, { requests, events } = {}) => {
      assert.ok(isObject(agent) && agent.session === answerOnlySession, 'negative after must inspect the same Agent')
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'negative: one real model request')
      assert.ok(Array.isArray(events) && events.length > 0, 'negative: real session events')
      const prompt = requestText(requests[0])
      assert.ok(
        prompt.includes('Submit your answer for the agenda'),
        'negative: the real model request must carry the answer task',
      )
      const assistant = events.filter((event) => event.type === 'assistant/message').at(-1)
      assert.ok(assistant, 'negative: the real turn must record an assistant message')
      assert.equal(
        textOf(assistant.data.message.content),
        NEGATIVE_ANSWER,
        'negative: the assistant message is the declared response',
      )
      expectSummary(
        assert,
        service,
        answerOnlySession,
        { critiques: 0, revisions: 0, invalidCritiques: 0, unaddressedRevisions: 0 },
        'integration negative after',
      )
      assert.equal(
        service.isConverged(answerOnlySession),
        false,
        'negative: an assistant message without a pending critique is not a revision',
      )
      assert.equal(service.violations(answerOnlySession).length, 0, 'negative: no violation')
    },
  })
  assert.ok(Array.isArray(negative.requests) && negative.requests.length >= 1, 'negative runTask returns requests')
  assert.ok(Array.isArray(negative.events) && negative.events.length > 0, 'negative runTask returns events')
  assert.ok(answerOnlySession, 'the negative control must have run on a real Agent Session')

  // Positive: a real state with one pending valid critique. The next real
  // native assistant message is the revision of that critique.
  const positive = await runTask({
    prompt: 'Continue the individual meeting and submit the revised answer now.',
    responses: [REVISED_ANSWER],
    before: beforeRevision,
    after: afterRevision,
  })
  assert.ok(Array.isArray(positive.requests) && positive.requests.length >= 1, 'runTask must return real model requests')
  assert.ok(Array.isArray(positive.events) && positive.events.length > 0, 'runTask must return real session events')
  assert.ok(revisionSession, 'the real Agent Session must have been created')
  assert.equal(
    service.isConverged(revisionSession),
    true,
    'the evaluator must report convergence after the real revision turn',
  )

  // Per-Session isolation only applies when the host gave each turn its own
  // Agent Session; a host that reuses one Session keeps the state evolving
  // there, which the positive/negative summaries above already verify.
  if (answerOnlySession !== revisionSession) {
    assert.equal(
      service.isConverged(answerOnlySession),
      false,
      'the independent answer-only Session must remain unconverged',
    )
    assert.equal(
      service.summary(answerOnlySession).revisions,
      0,
      'the independent answer-only Session must record no revision',
    )
  }
}