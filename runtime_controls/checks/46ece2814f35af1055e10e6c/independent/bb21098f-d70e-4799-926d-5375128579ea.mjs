// LOCKED: false
/**
 * Independent admission check for the AutoBA-style three-phase orchestration entry.
 *
 * Control-flow contract (from the paper, Section 2.2-2.4 and the entry's declared
 * capability): planning -> code generation per sub-task -> execution, with the
 * error observed during execution fed back into the regenerated code prompt and
 * repeated failures surfaced as an orchestration diagnostic. Because that control
 * algorithm decides the next model/tool call, the retry and the end of the plan,
 * integrationCheck proves the decisions are driven by real executions inside a
 * real DSH Agent turn (native bash tool), not by a manually invoked state machine.
 *
 * The module imports nothing: the probe injects the real Context, a counting
 * `assert`, and the host `runTask` helper. All data is synthetic.
 */

const SERVICE = 'autobaOrchestrator'
const CONTEXT_NAME = 'autobaOrchestrator-state'
const SNAPSHOT_MARKER = 'AutoBA-style orchestration'
const ROLE = 'orchestration'
const ENTRY_PREFIX = /^dsh-plugin:/
const GOAL = 'identify differentially expressed genes between LoGlu and HiGlu'
const INPUTS = {
  dataPaths: ['/data/SRR1374921.fastq.gz', '/data/SRR1374924.fastq.gz'],
  dataDescriptions: ['single-end RNA-seq reads, LoGlu group', 'single-end RNA-seq reads, HiGlu group'],
  goal: GOAL,
  blacklist: ['ChatGPT'],
}
const PLAN = '1) Use "Trimmomatic" 0.39 to trim the adapters from the single-end reads.\n' +
  '2) Use "HISAT2" 2.2.1 to align the trimmed reads to the mm39 genome.'
const ONE_STEP_PLAN = '1) Use "Trimmomatic" 0.39 to trim the adapters from the single-end reads.'
const DUPLICATE_PLAN = '1) Use "Trimmomatic" 0.39 to trim the adapters.\n1) Use "HISAT2" 2.2.1 to align the reads.'
const FAILURE_DETAIL = 'hisat2: index not found'
const STEP_ONE_COMMAND = 'printf "autoba step 1 output\\n"'
const STEP_TWO_FAILING_COMMAND = 'echo "hisat2: index not found" 1>&2; exit 1'
const STEP_TWO_FIXED_COMMAND = 'printf "autoba step 2 output\\n"'
const TASK_PROMPT = 'Run the planned AutoBA pipeline: execute the current sub-task code with the bash tool, ' +
  'repair a failing sub-task, and report when the plan is complete.'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** Text blocks of the user-role messages in one model request (runtime context snapshot + prompt). */
function userText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.filter((message) => message && message.role === 'user').map((message) => textOf(message.content)).join('\n')
}

function countOf(text, needle) {
  if (!needle) return 0
  let total = 0, index = 0
  for (;;) {
    const found = text.indexOf(needle, index)
    if (found === -1) return total
    total += 1
    index = found + needle.length
  }
}

function assertBinding(assert, entryId, role) {
  assert.equal(role, ROLE, 'this Entry declares the orchestration role')
  assert.ok(typeof entryId === 'string' && ENTRY_PREFIX.test(entryId), 'the check must run against a real Entry id, not a fixed historical hash')
}

/** getState() is the declared read-only view of the state machine. */
function stateOf(svc) {
  const state = svc.getState()
  if (!state || typeof state !== 'object') {
    throw new Error(SERVICE + '.getState() must return the orchestration state')
  }
  return state
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assertBinding(assert, entryId, role)

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', 'the installed Plugin must register the ' + SERVICE + ' service')
  for (const method of ['start', 'setPlan', 'submitCode', 'submitResult', 'currentStep', 'summarize', 'planningPrompt', 'codeGenerationPrompt', 'getState']) {
    assert.equal(typeof svc[method], 'function', SERVICE + '.' + method + ' must be a real service method')
  }

  // 1. The prefixed system-prompt context is registered before any state exists.
  const initialAssembly = await ctx.systemPrompt.assemble({})
  const initialContext = (initialAssembly.contexts || []).find((candidate) => candidate.name === CONTEXT_NAME)
  assert.ok(initialContext, 'system prompt must carry the ' + CONTEXT_NAME + ' runtime context')
  assert.ok(textOf(initialContext.text).includes(SNAPSHOT_MARKER), 'the runtime context must identify the AutoBA orchestration state')

  // 2. Input validation: the three paper inputs must be checked without mutating state.
  assert.throws(
    () => svc.start({dataPaths: ['/data/a.fastq.gz'], dataDescriptions: ['only one description'], goal: 'g'}),
    /descriptions|length/i,
    'mismatched data paths/descriptions must be rejected',
  )
  assert.throws(
    () => svc.start({dataPaths: [], dataDescriptions: [], goal: 'g'}),
    /dataPaths|at least one/i,
    'an empty data path list must be rejected',
  )
  assert.throws(
    () => svc.start({dataPaths: ['/data/a.fastq.gz'], dataDescriptions: ['reads'], goal: '   '}),
    /goal/i,
    'a blank final goal must be rejected',
  )

  // 3. Planning phase: all four prompt slots are filled from real state.
  svc.start(INPUTS)
  let state = stateOf(svc)
  assert.equal(state.phase, 'planning', 'start() must enter the planning phase')

  const planningAssembly = await ctx.systemPrompt.assemble({})
  const planningContext = (planningAssembly.contexts || []).find((candidate) => candidate.name === CONTEXT_NAME)
  assert.ok(planningContext, 'the runtime context must stay registered during planning')
  const planningText = textOf(planningContext.text)
  assert.match(planningText, /phase[:\s]*planning/i, 'the runtime context must render the current planning phase')
  assert.ok(planningText.includes(GOAL), 'the runtime context must render the current goal slot')
  assert.ok(planningText.includes('/data/SRR1374921.fastq.gz'), 'the runtime context must render the data list slot')
  assert.ok(planningText.includes('ChatGPT'), 'the runtime context must render the blacklist slot')

  let planningPrompt = svc.planningPrompt()
  assert.ok(planningPrompt.includes('/data/SRR1374921.fastq.gz: single-end RNA-seq reads, LoGlu group'), 'the planning prompt must fill the data list slot with "path: description" entries')
  assert.ok(planningPrompt.includes('ChatGPT'), 'the planning prompt must fill the blacklist slot')
  assert.ok(planningPrompt.includes(GOAL), 'the planning prompt must fill the global goal slot')
  assert.match(planningPrompt, /history/i, 'the planning prompt must carry a history-summary slot')

  // 4. Plan parsing: numbered steps keep software, version, and sub-task.
  svc.setPlan(PLAN)
  state = stateOf(svc)
  assert.equal(state.phase, 'code-generation', 'setPlan() must advance to code generation')
  assert.ok(Array.isArray(state.plan) && state.plan.length === 2, 'both numbered plan steps must be parsed')
  assert.equal(state.plan[0].index, 1, 'the first parsed step keeps its number')
  assert.equal(state.plan[0].software, 'Trimmomatic', 'the first parsed step must name the software')
  assert.equal(state.plan[0].version, '0.39', 'the first parsed step must keep its version')
  assert.ok(state.plan[0].subTask.includes('trim the adapters'), 'the first parsed step must keep its sub-task')
  assert.equal(state.plan[1].software, 'HISAT2', 'the second parsed step must name the software')
  assert.equal(state.plan[1].version, '2.2.1', 'the second parsed step must keep its version')

  const step = svc.currentStep()
  assert.ok(step && step.index === 1, 'the current step must be the first parsed step')

  const codeAssembly = await ctx.systemPrompt.assemble({})
  const codeContext = (codeAssembly.contexts || []).find((candidate) => candidate.name === CONTEXT_NAME)
  const codeText = textOf(codeContext && codeContext.text)
  assert.match(codeText, /phase[:\s]*code-generation/i, 'the runtime context must render the code-generation phase')
  assert.match(codeText, /current step[^\n]*\b1\b/i, 'the runtime context must render the current sub-task number')
  assert.ok(codeText.includes('Trimmomatic'), 'the runtime context must render the current sub-task software')
  assert.match(codeText, /progress[^\n]*0\s*\/\s*2/i, 'the runtime context must render plan progress 0/2')

  // 5. History summary slot grows with the mechanism's own records.
  planningPrompt = svc.planningPrompt()
  assert.match(planningPrompt, /planned/i, 'the history summary must record the planned steps')
  const codePrompt = svc.codeGenerationPrompt()
  assert.ok(codePrompt.includes('trim the adapters'), 'the code-generation prompt must fill the sub-goal slot with the current sub-task')
  assert.ok(codePrompt.includes('Trimmomatic'), 'the code-generation prompt must fill the software slot')
  assert.ok(codePrompt.includes('0.39'), 'the code-generation prompt must carry the planned version')
  assert.match(codePrompt, /hisat|planned|history/i, 'the code-generation prompt must carry the history summary slot')

  // 6. The blacklist is enforced against the planner output, without mutating state.
  const guarded = ctx.reflect.get(SERVICE)
  guarded.start({...INPUTS, blacklist: ['ForbiddenTool']})
  assert.throws(
    () => guarded.setPlan('1) Use "ForbiddenTool" to do the analysis.'),
    /blacklist/i,
    'a plan using blacklisted software must be rejected',
  )
  const guardedState = guarded.getState()
  assert.equal(guardedState.phase, 'planning', 'a rejected plan must not advance the phase')
  assert.ok(!Array.isArray(guardedState.plan) || guardedState.plan.length === 0, 'a rejected plan must not become the active plan')

  // 7. Ordering: code before execution result; no plan rewrite after planning.
  guarded.setPlan(ONE_STEP_PLAN)
  assert.throws(() => guarded.submitResult({ok: true, detail: 'premature'}), /code|execution/i, 'an execution result before any generated code must be rejected')
  assert.throws(() => guarded.setPlan(ONE_STEP_PLAN), /planning/i, 'the plan must not be rewritten outside the planning phase')
  guarded.submitCode('trimmomatic SE -phred33 /data/SRR1374921.fastq.gz /output/1.trimmed.fastq.gz')
  const executingState = guarded.getState()
  assert.equal(executingState.phase, 'execution', 'submitting code for the current step must enter the execution phase')
  assert.throws(() => guarded.submitCode('trimmomatic SE -phred33 /data/SRR1374924.fastq.gz /output/2.trimmed.fastq.gz'), /code|execution|already/i, 'a second code submission for the same step must be rejected')
  guarded.submitResult({ok: true, detail: 'step 1 output written'})
  const doneState = guarded.getState()
  assert.equal(doneState.phase, 'done', 'a successful result for the last step must complete the plan')
  const summary = guarded.summarize()
  assert.equal(summary.completedSteps, 1, 'the summary must count the completed sub-task')
  assert.ok(Array.isArray(doneState.history) && doneState.history.some((entry) => /planned/i.test(entry)), 'history must keep the planning record')
  assert.ok(doneState.history.some((entry) => /generated code/i.test(entry)), 'history must keep the generated-code record')
  assert.ok(doneState.history.some((entry) => /succeeded/i.test(entry)), 'history must keep the execution record')
  assert.throws(() => guarded.codeGenerationPrompt(), /current step|done|no/i, 'code generation must fail once no sub-task remains')

  // 8. Duplicate plan steps must be diagnosed (or rejected as a duplicate plan).
  guarded.start(INPUTS)
  let duplicateDiagnosed = false
  try {
    guarded.setPlan(DUPLICATE_PLAN)
    const duplicateState = guarded.getState()
    duplicateDiagnosed = (duplicateState.diagnostics || []).some((entry) => /duplicate/i.test(String(entry && entry.kind)))
  } catch (error) {
    duplicateDiagnosed = /duplicate/i.test(String(error))
  }
  assert.ok(duplicateDiagnosed, 'a plan that repeats a step number must raise a duplicate-step orchestration diagnostic')

  // 9. ACR contract: a failed sub-task stays current, its observed error re-enters
  //    the regeneration prompt, and a second failure raises the repeated-failure diagnostic.
  guarded.start(INPUTS)
  guarded.setPlan(ONE_STEP_PLAN)
  guarded.submitCode('hisat2 -x /data/mm39.fa -U /output/1.trimmed.fastq.gz -S /output/1.sam')
  guarded.submitResult({ok: false, detail: FAILURE_DETAIL})
  const failedState = guarded.getState()
  assert.equal(failedState.phase, 'code-generation', 'a failed execution must keep the same sub-task for code regeneration')
  const retryStep = guarded.currentStep()
  assert.ok(retryStep && retryStep.index === 1, 'the failed sub-task must remain the current one')
  const retryPrompt = guarded.codeGenerationPrompt()
  assert.ok(retryPrompt.includes(FAILURE_DETAIL), 'the observed failure detail must be fed back into the regeneration prompt')
  guarded.submitCode('hisat2-build /data/mm39.fa /data/mm39 && hisat2 -x /data/mm39 -U /output/1.trimmed.fastq.gz -S /output/1.sam')
  guarded.submitResult({ok: false, detail: FAILURE_DETAIL})
  const repeatedState = guarded.getState()
  const repeatedDiagnostics = (repeatedState.diagnostics || []).filter((entry) => /repeat|failure/i.test(String(entry && entry.kind)))
  assert.ok(repeatedDiagnostics.length >= 1, 'repeated failures of the same sub-task must raise a repeated-failure orchestration diagnostic')
  assert.ok(repeatedDiagnostics.some((entry) => entry.stepIndex === undefined || entry.stepIndex === 1), 'the repeated-failure diagnostic must identify the failed sub-task')

  guarded.submitCode('hisat2-build /data/mm39.fa /data/mm39 && hisat2 -x /data/mm39 -U /output/1.trimmed.fastq.gz -S /output/1.sam')
  guarded.submitResult({ok: true, detail: 'aligned'})
  assert.equal(guarded.getState().phase, 'done', 'a repaired sub-task that finally succeeds must complete the plan')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assertBinding(assert, entryId, role)

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', 'the fresh Profile must expose the installed ' + SERVICE + ' service')
  assert.equal(typeof svc.start, 'function', 'the service must expose start()')
  assert.equal(typeof svc.setPlan, 'function', 'the service must expose setPlan()')
  assert.equal(typeof svc.getState, 'function', 'the service must expose getState()')

  const registeredContexts = (await ctx.systemPrompt.assemble({})).contexts || []
  assert.ok(registeredContexts.some((candidate) => candidate.name === CONTEXT_NAME), 'the fresh Profile must register the ' + CONTEXT_NAME + ' runtime context')

  // Baseline real turn: no orchestration state exists yet, so the runtime context
  // must be present but must not claim a later phase or carry the later goal.
  const baseline = await runTask({
    prompt: 'Record a baseline note for this profile; do not run the analysis plan.',
    responses: ['Baseline noted.'],
  })
  assert.equal(baseline.requests.length, 1, 'the baseline turn must make exactly one model request')
  const baselineText = userText(baseline.requests[0])
  assert.ok(baselineText.includes(SNAPSHOT_MARKER), 'the real model request must carry the AutoBA orchestration runtime-context snapshot')
  assert.ok(!baselineText.includes(GOAL), 'the baseline request must not carry the later orchestration goal')
  assert.ok(!/phase[:\s]*code-generation/i.test(baselineText), 'the baseline request must not claim the later code-generation phase')

  // Real control-flow turn: the orchestrator is driven by actual bash executions
  // inside the Agent loop; no manual submitCode/submitResult happens after before().
  const result = await runTask({
    prompt: TASK_PROMPT,
    responses: [
      {tool: 'bash', arguments: {description: 'run generated trimmomatic sub-task code', command: STEP_ONE_COMMAND}},
      {tool: 'bash', arguments: {description: 'run generated hisat2 sub-task code', command: STEP_TWO_FAILING_COMMAND}},
      {tool: 'bash', arguments: {description: 'run regenerated hisat2 sub-task code', command: STEP_TWO_FIXED_COMMAND}},
      'AutoBA pipeline finished: both planned sub-tasks were executed.',
    ],
    before: async (agent) => {
      const definitions = ctx.tools.definitions()
      const bash = (definitions || []).find((definition) => definition && definition.name === 'bash')
      assert.ok(bash, 'the real Profile must expose the native bash tool for generated sub-task code')
      const required = bash.parameters && Array.isArray(bash.parameters.required) ? bash.parameters.required : []
      assert.ok(required.includes('description'), 'native bash must require an explicit description argument')
      assert.ok(required.includes('command'), 'native bash must require a command argument')
      svc.start(INPUTS)
      svc.setPlan(PLAN)
      assert.equal(svc.getState().phase, 'code-generation', 'before() must drive the orchestrator into the code-generation phase')
    },
    after: async (agent, {requests, events}) => {
      assert.equal(requests.length, 4, 'the task must make exactly four model requests: three sub-task executions and the final answer')

      const bash = (requests[0].tools || []).find((tool) => tool && tool.name === 'bash')
      assert.ok(bash, 'native bash must be model-visible in the real request')
      const bashRequired = bash.parameters && Array.isArray(bash.parameters.required) ? bash.parameters.required : []
      assert.ok(bashRequired.includes('description') && bashRequired.includes('command'), 'the model-visible bash schema must require description and command')

      // Real executions, including the failing sub-task as a counterexample.
      const toolResults = events.filter((event) => event.type === 'tool/result')
      assert.equal(toolResults.length, 3, 'the Agent turn must execute exactly three real bash calls')
      const bodies = toolResults.map((event) => textOf(event.data && event.data.message && event.data.message.content))
      assert.ok(bodies[0].includes('autoba step 1 output'), 'the first executed sub-task must return its real output')
      assert.ok(bodies[1].includes(FAILURE_DETAIL), 'the failing sub-task must return the observed error text')
      assert.match(bodies[1], /\[exit code: 1\]/, 'native bash must report the failing sub-task exit code in the result body')
      assert.notEqual(toolResults[1].data && toolResults[1].data.message && toolResults[1].data.message.isError, true, 'a failing command is a normal bash outcome, not an infrastructure error')
      assert.ok(bodies[2].includes('autoba step 2 output'), 'the regenerated sub-task must return its real output')

      // The state machine advanced from those executions alone.
      const state = svc.getState()
      assert.equal(state.phase, 'done', 'real executions of the two planned sub-tasks must complete the orchestrator plan')
      const results = Array.isArray(state.results) ? state.results : []
      assert.ok(results.some((entry) => entry && entry.stepIndex === 2 && entry.ok === false), 'the orchestrator must record the failed sub-task execution')
      assert.ok(results.some((entry) => entry && entry.stepIndex === 2 && entry.ok === true), 'the orchestrator must record the successful regenerated execution')

      // Every real request sees the current orchestrator state exactly once.
      const texts = requests.map(userText)
      for (let index = 0; index < texts.length; index++) {
        assert.equal(countOf(texts[index], SNAPSHOT_MARKER), 1, 'model request ' + index + ' must carry exactly one orchestration snapshot')
      }
      assert.match(texts[0], /phase[:\s]*code-generation/i, 'the first request must render the code-generation phase')
      assert.ok(texts[0].includes(GOAL), 'the first request must render the global goal slot')
      assert.ok(texts[0].includes('ChatGPT'), 'the first request must render the blacklist slot')
      assert.ok(texts[0].includes('/data/SRR1374921.fastq.gz'), 'the first request must render the data list slot')
      assert.match(texts[0], /current step[^\n]*\b1\b/i, 'the first request must render sub-task 1')
      assert.match(texts[0], /progress[^\n]*0\s*\/\s*2/i, 'the first request must render progress 0/2')

      assert.match(texts[1], /current step[^\n]*\b2\b/i, 'after the first execution the request must render sub-task 2')
      assert.match(texts[1], /progress[^\n]*1\s*\/\s*2/i, 'after the first execution the request must render progress 1/2')

      assert.match(texts[2], /current step[^\n]*\b2\b/i, 'after a failed execution the request must keep sub-task 2 current')
      assert.match(texts[2], /progress[^\n]*1\s*\/\s*2/i, 'a failed execution must not be counted as completed progress')
      assert.ok(texts[2].includes(FAILURE_DETAIL), 'the request that regenerates the failed code must carry the observed failure detail')

      assert.match(texts[3], /phase[:\s]*done/i, 'the final request must render the completed phase')
      assert.match(texts[3], /progress[^\n]*2\s*\/\s*2/i, 'the final request must render completed progress 2/2')

      // The snapshot is a real persisted Session message, and the human input is distinct.
      const snapshots = events.filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context' && textOf(event.data.content).includes(SNAPSHOT_MARKER))
      assert.ok(snapshots.length >= 1, 'the orchestration context must be persisted as a runtime-context user message')
      const prompts = events.filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user' && textOf(event.data.content).includes(TASK_PROMPT))
      assert.equal(prompts.length, 1, 'exactly one real user message must carry the task prompt')
    },
  })
  return result
}