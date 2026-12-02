// LOCKED: false
// Independent admission check for the MAI-DxO panel orchestration Entry.
//
// Paper basis (arXiv:2506.22405v2, secs. 2, 3.2): SDBench is a sequential
// encounter in which a diagnostic agent each round asks questions, orders
// diagnostic tests, or commits to a diagnosis; MAI-DxO runs five roles
// (Hypothesis, Test-Chooser, Challenger, Stewardship, Checklist), caps tests at
// three per round, can cancel tests against a budget before execution, and can
// ensemble independent panels. The Entry declares itself an *extension* of the
// native Agent: it must register the prefixed `maiDxoPanel` service and publish
// the panel state/decision into the model-visible prompt context. It must NOT
// replace the ReAct loop or register a second AgentFactory.
//
// Acceptance contrast that matters here: a panel that only exposes pure
// functions and a static "no active panel state" note does not drive DSH
// execution. The checks below therefore drive the real registered service, then
// require (a) the service's differential/cost/action decisions to reach the
// assembled prompt and a real model request, and (b) the round counter in that
// prompt context to advance after a real tool executes in the native loop.
//
// This module imports nothing. It never touches the inventory, old source
// directories, hashes or hardcoded versions.

const PREFIX = 'maiDxoPanel'
const ROLE = 'orchestration'
const MARKER = 'SYNTH-ORCH-2026-11-23'

// Synthetic fixtures. Labels are unique so any hit in a model request comes
// from this plugin, not from generic host text.
const HYP_A = 'Synthetic-Kikuchi-X7'
const HYP_B = 'Synthetic-Sarcoid-X8'
const HYP_C = 'Synthetic-Lymphoma-X6'
const TEST_CBC = 'Synthetic-CBC-X1' // coverage 3, cost 10  -> score 3/11
const TEST_ESR = 'Synthetic-ESR-X2' // coverage 2, cost 20  -> score 2/21
const TEST_ANA = 'Synthetic-ANA-X3' // coverage 1, cost 30  -> score 1/31
const TEST_MRI = 'Synthetic-MRI-X4' // coverage 3, cost 5000 -> score 3/5001 (4th)
const TEST_PET = 'Synthetic-PET-X5' // coverage 2, cost 500, budget vetoed
const DIAG_B = 'Synthetic-Castleman-X9'
const FINAL_TEXT = 'Synthetic panel task finished.'
const TOOL_OUTPUT = 'synthetic-finding-ok'

const ROLES = ['Dr. Hypothesis', 'Dr. Test-Chooser', 'Dr. Challenger', 'Dr. Stewardship', 'Dr. Checklist']

// Candidate activation surfaces. The fixed contract is behavioural: the panel
// state must be published into the `maiDxoPanel.debate` prompt context after the
// service creates/runs a panel (or through one of these public methods). A
// repairer may pick any of them; names are not inherited from the old bug.
const ACTIVATORS = [
  'setActiveState', 'activatePanel', 'startPanel', 'setPanelState',
  'updatePanelState', 'openPanel', 'beginPanel', 'usePanel', 'syncPanelState', 'setState',
]

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block === 'string' ? block : block && typeof block.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  if (content && typeof content.text === 'string') return content.text
  return ''
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  return request.messages.map((message) => textOf(message.content)).join('\n')
}

function promptText(assembled) {
  const parts = []
  for (const section of assembled.sections || []) parts.push(String(section.text || ''))
  for (const context of assembled.contexts || []) parts.push(String(context.text || ''))
  return parts.join('\n')
}

// Decision form the native loop can follow. Accepts "action: test",
// "Next action = diagnose", "Decision: question", etc.
function decisionOf(text) {
  const match = /(?:next\s+)?(?:panel\s+)?(?:action|decision)\s*[:=]\s*[`"']?(question|test|diagnose)\b/i.exec(text)
  return match ? match[1].toLowerCase() : null
}

function roundsOf(text) {
  const rounds = []
  const pattern = /round\s*(\d+)\s*(?:of|\/)\s*(\d+)/gi
  let match = pattern.exec(text)
  while (match) {
    rounds.push({ round: Number(match[1]), max: Number(match[2]) })
    match = pattern.exec(text)
  }
  return rounds
}

function serviceOf(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck/integrationCheck need the real DSH context, not a stub')
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get must expose the real registered services')
  let service
  try {
    service = ctx.reflect.get(PREFIX)
  } catch (error) {
    assert.fail(`installed plugin must register the ${PREFIX} service (reflect.get failed: ${error && error.message})`)
  }
  assert.ok(service && typeof service === 'object', `installed plugin must register the ${PREFIX} service`)
  for (const method of ['createPanelState', 'runDebateRound', 'advancePanelState', 'aggregateEnsemble']) {
    assert.equal(typeof service[method], 'function', `${PREFIX}.${method} must be callable on the real service`)
  }
  return service
}

function assertPanelPrompt(text, assert, where) {
  for (const role of ROLES) {
    assert.ok(text.includes(role), `${where}: panel prompt must name ${role} (five-role chain of debate)`)
  }
  assert.ok(/\b(?:question|test|diagnos)\b/i.test(text), `${where}: panel prompt must describe the question/test/diagnose actions`)
}

/** Try the accepted public activation surfaces; the state may also be published by createPanelState/runDebateRound. */
async function activatePanel(service, state, round) {
  for (const name of ACTIVATORS) {
    const fn = service[name]
    if (typeof fn !== 'function') continue
    try {
      await fn.call(service, state)
      return name
    } catch (error) {
      try {
        await fn.call(service, state, round)
        return `${name}(state, round)`
      } catch {
        // try the next public surface
      }
    }
  }
  return null
}

/** Publish a panel state into the prompt context and require assembly to see it. */
async function publishPanel(ctx, service, state, round, assert) {
  const label = state.differential[0].label
  let assembled = await ctx.systemPrompt.assemble({})
  let text = promptText(assembled)
  if (text.includes(label)) return { assembled, text }

  const attempts = []
  for (const name of ACTIVATORS) {
    const fn = service[name]
    if (typeof fn !== 'function') continue
    for (const args of [[state], [state, round]]) {
      try {
        await fn.apply(service, args)
      } catch (error) {
        attempts.push(`${name}(${args.length} args) threw: ${error && error.message}`)
        continue
      }
      assembled = await ctx.systemPrompt.assemble({})
      text = promptText(assembled)
      if (text.includes(label)) return { assembled, text }
      attempts.push(`${name}(${args.length} args) did not publish the panel state`)
    }
  }
  assert.ok(
    text.includes(label),
    `panel state must enter the real prompt context: assembling systemPrompt after createPanelState/runDebateRound (or ${ACTIVATORS.join('/')}) must expose the leading hypothesis "${label}"; got: ${JSON.stringify(text.slice(0, 400))}${attempts.length ? `; attempts: ${attempts.join('; ')}` : ''}`,
  )
  return { assembled, text }
}

function assertToolSchema(ctx, assert, defs, name) {
  const definition = Array.isArray(defs) ? defs.find((candidate) => candidate && candidate.name === name) : undefined
  assert.ok(definition, `native ${name} tool must be visible to the real Agent turn`)
  const parameters = definition.parameters || definition.inputSchema || definition.schema
  assert.ok(parameters && parameters.type === 'object', `${name} must expose an object parameter schema`)
  assert.ok(parameters.properties && parameters.properties.command, `${name} must declare the command parameter`)
  assert.ok(parameters.properties && parameters.properties.description, `${name} must declare the description parameter`)
  assert.ok(Array.isArray(parameters.required) && parameters.required.includes('command'), `${name} must require command`)
  assert.ok(Array.isArray(parameters.required) && parameters.required.includes('description'), `${name} must require description`)
}

/**
 * Model-facing tool schemas: prefer the Agent-scoped definitions, then the
 * projected schema list, so the check follows the real contract rather than
 * guessing fields.
 */
async function toolSchemas(ctx, agent) {
  const found = []
  try {
    const defs = await ctx.tools.definitions(agent)
    if (Array.isArray(defs)) found.push(...defs)
  } catch {
    // definitions may be unavailable mid-admission; schemas() is the fallback
  }
  if (typeof ctx.tools.schemas === 'function') {
    try {
      const schemas = await ctx.tools.schemas()
      if (Array.isArray(schemas)) found.push(...schemas)
    } catch {
      // keep the definitions result (possibly empty) for the assertion below
    }
  }
  return found
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, ROLE, 'this Entry declares the orchestration role')
  assert.equal(typeof entryId, 'string', 'check needs the installed Entry identity')
  const service = serviceOf(ctx, assert)
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'real systemPrompt assembly is required')

  // --- Differential maintenance: probability-ranked, input-sensitive. ---
  const ranked = service.normalizeDifferential([
    { label: HYP_A, probability: 2 },
    { label: HYP_B, probability: 6 },
  ])
  assert.equal(ranked.length, 2, 'differential keeps both hypotheses')
  assert.equal(ranked[0].label, HYP_B, 'higher-probability hypothesis must rank first')
  assert.ok(Math.abs(ranked[0].probability - 0.75) < 1e-9, 'ranked probability must be renormalized to 0.75')
  assert.ok(Math.abs(ranked[1].probability - 0.25) < 1e-9, 'ranked probability must be renormalized to 0.25')

  const flipped = service.normalizeDifferential([
    { label: HYP_A, probability: 6 },
    { label: HYP_B, probability: 2 },
  ])
  assert.equal(flipped[0].label, HYP_A, 'changing the probability input must change the leading hypothesis')

  assert.throws(() => service.normalizeDifferential('not-a-list'), /differential/i, 'malformed differential must be rejected')
  assert.throws(
    () => service.normalizeDifferential([{ label: HYP_A, probability: -1 }]),
    /probability/i,
    'negative probability must be rejected',
  )

  // A likelihood-ratio update must move the ranking, not just rescale numbers.
  const updated = service.updateDifferential(
    [{ label: HYP_A, probability: 0.5 }, { label: HYP_B, probability: 0.5 }],
    { [HYP_A]: 1, [HYP_B]: 4 },
  )
  assert.equal(updated[0].label, HYP_B, 'likelihood ratio must be able to change the leading hypothesis')

  // --- Debate round: three-way decision, <=3 tests, budget gate. ---
  const base = service.createPanelState({
    differential: [
      { label: HYP_A, probability: 0.62 },
      { label: HYP_B, probability: 0.25 },
      { label: HYP_C, probability: 0.13 },
    ],
    certaintyThreshold: 0.9,
    maxRounds: 12,
    budget: { spent: 0, maxBudget: 1000 },
    candidateTests: [
      { name: TEST_CBC, cost: 10, discriminates: [HYP_A, HYP_B, HYP_C] },
      { name: TEST_ESR, cost: 20, discriminates: [HYP_A, HYP_C] },
      { name: TEST_ANA, cost: 30, discriminates: [HYP_A] },
      { name: TEST_MRI, cost: 5000, discriminates: [HYP_A, HYP_B, HYP_C] },
    ],
  })
  const testRound = service.runDebateRound(base)
  assert.equal(testRound.action.type, 'test', 'below the certainty threshold the panel must order tests')
  assert.ok(Array.isArray(testRound.action.tests) && testRound.action.tests.length === 3, 'the round must order exactly the three best tests')
  assert.deepEqual(
    testRound.action.tests.map((test) => test.name),
    [TEST_CBC, TEST_ESR, TEST_ANA],
    'test selection must follow discrimination-per-cost (CBC 3/11 > ESR 2/21 > ANA 1/31 > MRI 3/5001) and keep at most three',
  )
  assert.ok(!testRound.action.tests.some((test) => test.name === TEST_MRI), 'the dominated expensive test must not be ordered')
  const spentAfter = testRound.action.tests.reduce((sum, test) => sum + test.cost, 0)
  assert.equal(spentAfter, 60, 'approved test costs must be ascertainable before execution')
  const debateRoles = new Set((testRound.debate || []).map((entry) => entry.role))
  for (const debateRole of ['hypothesis', 'testChooser', 'challenger', 'stewardship', 'checklist']) {
    assert.ok(debateRoles.has(debateRole), `one debate round must include role ${debateRole}`)
  }

  // Above the threshold the panel must commit to the leading diagnosis.
  const certain = service.createPanelState({
    differential: [{ label: HYP_A, probability: 0.95 }, { label: HYP_B, probability: 0.05 }],
    certaintyThreshold: 0.9,
  })
  const certainRound = service.runDebateRound(certain)
  assert.equal(certainRound.action.type, 'diagnose', 'certainty at or above the threshold must terminate with a diagnosis')
  assert.equal(certainRound.action.diagnosis, HYP_A, 'the diagnosis must be the leading hypothesis')

  // Round cap must terminate too.
  const exhausted = service.createPanelState({
    differential: [{ label: HYP_A, probability: 0.5 }, { label: HYP_B, probability: 0.5 }],
    maxRounds: 2,
  })
  exhausted.round = 2
  exhausted.history = [{ round: 1, lead: HYP_A }, { round: 2, lead: HYP_A }]
  assert.equal(service.runDebateRound(exhausted).action.type, 'diagnose', 'the round cap must force a diagnosis')

  // Budget gate: the test is cancelled before execution and questions are used.
  const vetoed = service.createPanelState({
    differential: [{ label: HYP_A, probability: 0.6 }, { label: HYP_B, probability: 0.4 }],
    candidateTests: [{ name: TEST_PET, cost: 500, discriminates: [HYP_A, HYP_B] }],
    budget: { spent: 950, maxBudget: 1000 },
    pendingQuestions: ['Any synthetic fever or rash?'],
  })
  const vetoRound = service.runDebateRound(vetoed)
  assert.equal(vetoRound.action.type, 'question', 'a cancelled test must fall back to questions, not execute over budget')
  assert.deepEqual(vetoRound.action.questions, ['Any synthetic fever or rash?'], 'the fallback must carry the pending questions')
  assert.equal(vetoRound.stewardship.approved.length, 0, 'the budget gate must approve no test')
  assert.equal(vetoRound.stewardship.vetoed[0].name, TEST_PET, 'the over-budget test must be explicitly vetoed before execution')

  // Challenger: repeated lead plus contradictions must request falsification.
  const anchored = service.createPanelState({
    differential: [{ label: HYP_A, probability: 0.6 }, { label: HYP_B, probability: 0.4 }],
    history: [{ round: 1, lead: HYP_A }, { round: 2, lead: HYP_A }],
    contradictoryEvidence: ['negative synthetic confirmatory finding'],
    pendingQuestions: ['Any synthetic weight loss?'],
  })
  const anchoredRound = service.runDebateRound(anchored)
  const challengerNote = (anchoredRound.debate || []).find((entry) => entry.role === 'challenger')?.note || ''
  assert.ok(/falsif|anchor/i.test(challengerNote), 'the challenger must flag anchoring and propose falsification')

  const unanchored = service.createPanelState({
    differential: [{ label: HYP_A, probability: 0.6 }, { label: HYP_B, probability: 0.4 }],
    history: [{ round: 1, lead: HYP_A }, { round: 2, lead: HYP_B }],
    contradictoryEvidence: ['negative synthetic confirmatory finding'],
    pendingQuestions: ['Any synthetic weight loss?'],
  })
  const unanchoredNote = (service.runDebateRound(unanchored).debate || []).find((entry) => entry.role === 'challenger')?.note || ''
  assert.ok(!/anchoring on/i.test(unanchoredNote), 'a changing lead must not be reported as anchoring')

  // --- Action validation: hard cap of three tests. ---
  assert.equal(service.validateAction({ type: 'test', tests: [{ name: TEST_CBC }] }).valid, true, 'one test is valid')
  assert.equal(
    service.validateAction({ type: 'test', tests: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }] }).valid,
    false,
    'four tests must be rejected by the checklist',
  )
  assert.equal(service.validateAction({ type: 'diagnose', diagnosis: '   ' }).valid, false, 'an empty diagnosis must be rejected')

  // --- Ensemble: independent panels are aggregated by vote. ---
  const ensemble = service.aggregateEnsemble([
    { diagnosis: HYP_A, certainty: 0.9, cost: 100 },
    { diagnosis: HYP_A, certainty: 0.8, cost: 200 },
    { diagnosis: HYP_B, certainty: 0.95, cost: 50 },
  ])
  assert.equal(ensemble.diagnosis, HYP_A, 'two votes must beat one vote')
  assert.equal(ensemble.votes[0].count, 2, 'the winning diagnosis must record both votes')
  const tieBreak = service.aggregateEnsemble([
    { diagnosis: HYP_A, certainty: 0.5, cost: 100 },
    { diagnosis: HYP_B, certainty: 0.6, cost: 200 },
  ])
  assert.equal(tieBreak.diagnosis, HYP_B, 'a one-one tie must be broken by the higher certainty')
  assert.throws(() => service.aggregateEnsemble([]), /non-empty|array/i, 'an empty ensemble must be rejected')

  // --- Prompt context: the panel state and its decision must reach the prompt. ---
  const promptState = service.createPanelState({
    differential: [
      { label: HYP_A, probability: 0.62 },
      { label: HYP_B, probability: 0.25 },
      { label: HYP_C, probability: 0.13 },
    ],
    certaintyThreshold: 0.9,
    budget: { spent: 250, maxBudget: 1500 },
    candidateTests: [
      { name: TEST_CBC, cost: 10, discriminates: [HYP_A, HYP_B, HYP_C] },
      { name: TEST_ESR, cost: 20, discriminates: [HYP_A, HYP_C] },
      { name: TEST_ANA, cost: 30, discriminates: [HYP_A] },
      { name: TEST_MRI, cost: 5000, discriminates: [HYP_A, HYP_B, HYP_C] },
    ],
  })
  const promptRound = service.runDebateRound(promptState)
  const published = await publishPanel(ctx, service, promptState, promptRound, assert)
  const promptBlock = published.text
  assertPanelPrompt(promptBlock, assert, 'assembled prompt')
  assert.ok(promptBlock.includes(HYP_A), 'assembled prompt must carry the leading hypothesis')
  assert.ok(
    /(?:62\.0?%|0\.62\b)/.test(promptBlock),
    'assembled prompt must carry the normalized leading probability (62% or 0.62)',
  )
  assert.ok(promptBlock.includes('250') && promptBlock.includes('1500'), 'assembled prompt must carry spent 250 of budget 1500')
  assert.equal(decisionOf(promptBlock), 'test', 'assembled prompt must expose the round decision (test) to the native loop')

  // Budget veto state must change the decision shown to the model.
  const promptVeto = service.createPanelState({
    differential: [{ label: HYP_A, probability: 0.6 }, { label: HYP_B, probability: 0.4 }],
    certaintyThreshold: 0.9,
    candidateTests: [{ name: TEST_PET, cost: 500, discriminates: [HYP_A, HYP_B] }],
    budget: { spent: 950, maxBudget: 1000 },
    pendingQuestions: ['Any synthetic fever or rash?'],
  })
  const promptVetoRound = service.runDebateRound(promptVeto)
  const publishedVeto = await publishPanel(ctx, service, promptVeto, promptVetoRound, assert)
  assert.equal(
    decisionOf(publishedVeto.text),
    'question',
    'after a budget veto the assembled prompt must expose the question decision instead of ordering the vetoed test',
  )

  // Above threshold the prompt must show the termination decision.
  const promptDiagnose = service.createPanelState({
    differential: [{ label: DIAG_B, probability: 0.96 }, { label: HYP_B, probability: 0.04 }],
    certaintyThreshold: 0.9,
    budget: { spent: 100, maxBudget: 5000 },
  })
  const promptDiagnoseRound = service.runDebateRound(promptDiagnose)
  assert.equal(promptDiagnoseRound.action.type, 'diagnose', 'high-certainty state must decide to diagnose')
  const publishedDiagnose = await publishPanel(ctx, service, promptDiagnose, promptDiagnoseRound, assert)
  assert.ok(publishedDiagnose.text.includes(DIAG_B), 'assembled prompt must carry the committed diagnosis')
  assert.equal(decisionOf(publishedDiagnose.text), 'diagnose', 'assembled prompt must expose the diagnose decision')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, ROLE, 'this Entry declares the orchestration role')
  assert.equal(typeof entryId, 'string', 'check needs the installed Entry identity')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  const service = serviceOf(ctx, assert)
  assert.equal(typeof ctx.tools?.definitions, 'function', 'real tool definitions are required')

  // Behave as the real panel driver: create a below-threshold panel with a
  // cost-ranked candidate set, run one debate round, publish it.
  const state = service.createPanelState({
    differential: [
      { label: HYP_A, probability: 0.62 },
      { label: HYP_B, probability: 0.25 },
      { label: HYP_C, probability: 0.13 },
    ],
    certaintyThreshold: 0.9,
    maxRounds: 12,
    budget: { spent: 250, maxBudget: 1500 },
    candidateTests: [
      { name: TEST_CBC, cost: 10, discriminates: [HYP_A, HYP_B, HYP_C] },
      { name: TEST_ESR, cost: 20, discriminates: [HYP_A, HYP_C] },
      { name: TEST_ANA, cost: 30, discriminates: [HYP_A] },
      { name: TEST_MRI, cost: 5000, discriminates: [HYP_A, HYP_B, HYP_C] },
    ],
  })
  const round = service.runDebateRound(state)
  assert.equal(round.action.type, 'test', 'the integration panel state must start with a test decision')

  let bashDefinitionChecked = false
  const result = await runTask({
    prompt: `${MARKER}: continue the synthetic diagnostic encounter using the installed panel guidance, then report completion.`,
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'Record the synthetic panel finding',
          command: `printf "${TOOL_OUTPUT}\\n"`,
        },
      },
      FINAL_TEXT,
    ],
    before: async (agent) => {
      const schemas = await toolSchemas(ctx, agent)
      assertToolSchema(ctx, assert, schemas, 'bash')
      bashDefinitionChecked = true
      // Publish through the real service surface; the model request assertions
      // below verify that this state actually reached the assembled prompt.
      await activatePanel(service, state, round)
    },
  })
  assert.equal(bashDefinitionChecked, true, 'before(agent) must inspect the real bash tool definition')

  const { requests, events } = result
  assert.ok(Array.isArray(requests) && Array.isArray(events), 'runTask must return real model requests and session events')
  assert.equal(requests.length, 2, 'the declared responses must produce exactly two model requests (tool call, then final text)')

  const first = requests[0]
  const firstText = requestText(first)
  assert.ok(firstText.includes(MARKER), 'the first model request must carry the submitted prompt')
  assertPanelPrompt(firstText, assert, 'first model request')
  assert.ok(firstText.includes(HYP_A), 'the first model request must expose the panel leading hypothesis')
  assert.ok(/(?:62\.0?%|0\.62\b)/.test(firstText), 'the first model request must expose the leading probability')
  assert.ok(firstText.includes('250') && firstText.includes('1500'), 'the first model request must expose spent 250 of budget 1500')
  assert.equal(decisionOf(firstText), 'test', 'the first model request must expose the panel test decision')
  for (const testName of [TEST_CBC, TEST_ESR, TEST_ANA]) {
    assert.ok(firstText.includes(testName), `the model must see the approved test ${testName} in the panel decision`)
  }

  const firstRounds = roundsOf(firstText)
  assert.ok(firstRounds.length > 0, 'the panel prompt must expose its round counter so rounds are observable')
  assert.equal(firstRounds[0].max, 12, 'the panel prompt must expose the configured maximum rounds')

  // The real native loop must execute the deterministic tool, not a fake one.
  const calls = events.filter((event) => event.type === 'tool/call')
  assert.equal(calls.length, 1, 'the turn must dispatch exactly one real tool call')
  assert.equal(calls[0].data.name, 'bash', 'the dispatched tool must be the native bash tool')
  const settled = events.find(
    (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === calls[0].data.callId,
  )
  assert.ok(settled, 'the real bash call must produce a session tool/result event')
  assert.notEqual(settled.data.message.isError, true, 'the native bash call must succeed inside the Agent turn')
  const second = requests[1]
  const secondText = requestText(second)
  assert.ok(secondText.includes(TOOL_OUTPUT), 'the second model request must carry the real tool result')

  // After real execution the panel context must advance a round and keep the
  // hypothesis state; otherwise the algorithm is a static hint, not orchestration.
  assert.ok(secondText.includes(HYP_A), 'the second model request must still carry the panel hypothesis state')
  const secondRounds = roundsOf(secondText)
  assert.ok(secondRounds.length > 0, 'the second model request must still expose the panel round counter')
  assert.ok(
    secondRounds[secondRounds.length - 1].round > firstRounds[firstRounds.length - 1].round,
    `real tool execution must advance the panel round (before ${firstRounds[0].round}, after ${secondRounds[secondRounds.length - 1].round})`,
  )
  assert.equal(secondRounds[secondRounds.length - 1].max, 12, 'the panel maximum rounds must stay configured after execution')

  const assistant = events.findLast((event) => event.type === 'assistant/message')
  assert.ok(assistant, 'the turn must record the final assistant message')
  assert.equal(textOf(assistant.data.message.content), FINAL_TEXT, 'the final answer must be the deterministic model response')

  // Termination must also be visible to the model in a real request: above the
  // certainty threshold the panel stops testing and commits to a diagnosis.
  const certainState = service.createPanelState({
    differential: [{ label: DIAG_B, probability: 0.96 }, { label: HYP_B, probability: 0.04 }],
    certaintyThreshold: 0.9,
    budget: { spent: 100, maxBudget: 5000 },
  })
  const certainRound = service.runDebateRound(certainState)
  assert.equal(certainRound.action.type, 'diagnose', 'the certainty state must decide to diagnose')

  let publishedCertainty = false
  const certainTask = await runTask({
    prompt: `${MARKER}: confirm the synthetic diagnosis from the installed panel guidance.`,
    responses: ['Synthetic diagnosis confirmed.'],
    before: async (agent) => {
      await toolSchemas(ctx, agent)
      await activatePanel(service, certainState, certainRound)
      publishedCertainty = true
    },
  })
  assert.equal(publishedCertainty, true, 'before(agent) must publish the high-certainty panel state')
  assert.equal(certainTask.requests.length, 1, 'the declared single response must produce exactly one model request')
  const certainText = requestText(certainTask.requests[0])
  assertPanelPrompt(certainText, assert, 'certainty request')
  assert.ok(certainText.includes(DIAG_B), 'the certainty request must expose the committed diagnosis')
  assert.equal(decisionOf(certainText), 'diagnose', 'the certainty request must expose the terminate decision')
}