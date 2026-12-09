// LOCKED: false
/**
 * Independent acceptance for the SPARK-style orchestration Entry.
 *
 * The check uses only the real host context of a fresh DSH Profile. It never
 * imports the Entry's index.mjs and never calls apply() with a fake context.
 *
 * Paper basis (Methods, Nature Medicine 2026 SPARK):
 *   - idea generation is scheduled by (cell-type count, creativity level,
 *     ideas per cycle), and from cycle 2 the existing idea titles are fed back;
 *   - idea review rejects structurally invalid ideas, then IDDA composite
 *     0-10 similarity > 8 discards the idea; stored ideas get a unique idea_uid;
 *   - idea refinement feeds the coding stage;
 *   - idea coding runs a small test, and on an error or on exceeding 60 s the
 *     task description + code + captured stdout go to the Code Review Agent,
 *     for at most 3 attempts, after which the idea is marked failed; the 60 s
 *     timeout retry asks for a faster implementation;
 *   - parameter verification excludes parameters with > 80% zero/NA values or
 *     non-numeric values and returns verified/excluded lists.
 *
 * Adaptation accepted by this review: the control algorithm is an orchestration
 * extension (not an AgentFactory replacement), because SPARK is a sequential
 * pipeline outside the native ReAct loop.  To be an executable orchestration
 * and not a static prompt or a manually called library, the pipeline must be
 * reachable from a real Agent as a model-visible spark tool, and its coding
 * decisions must dispatch real DSH tool execution (the paper explicitly keeps
 * tool execution outside the agent loop).  The integration check therefore
 * requires that driving entry, observes the real model request/event stream,
 * and requires the tool result to expose the executed stage outcomes.
 *
 * Limits: the deterministic adapter is not a real model; this check proves the
 * host wiring and the deterministic state machine, not scientific validity or
 * autonomous model choice.  Parameter verification is exercised by handing the
 * measured parameter arrays to runPipeline as `input.parameters`; the exact
 * transport of cohort measurements is an implementation choice as long as the
 * state machine returns verified/excluded.
 */

const MAX_VISIBLE_TOOLS = 40

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function sectionText(section) {
  if (!section || typeof section !== 'object') return ''
  return typeof section.text === 'string' ? section.text : ''
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text
    if (content.content) return contentText(content.content)
  }
  return ''
}

function responseText(text) {
  const matches = String(text).match(/[A-Za-z][A-Za-z0-9_-]{5,}/g) || []
  return matches.find((token) => !['coded', 'failed', 'verified', 'excluded', 'duplicate', 'status', 'result'].includes(token.toLowerCase())) || ''
}

function driverArguments(definition, taskText, ideas) {
  const schema = definition && definition.parameters && typeof definition.parameters === 'object' ? definition.parameters : {}
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
  const required = asArray(schema.required)
  const args = {}
  const setIfDeclared = (names, value) => {
    for (const name of names) {
      if (Object.prototype.hasOwnProperty.call(properties, name)) {
        args[name] = value
        return true
      }
    }
    return false
  }
  setIfDeclared(['taskDescription', 'task', 'prompt', 'description', 'objective', 'query'], taskText)
  if (Object.prototype.hasOwnProperty.call(properties, 'ideas')) args.ideas = ideas
  if (Object.prototype.hasOwnProperty.call(properties, 'parameters')) args.parameters = []
  for (const name of required) {
    if (Object.prototype.hasOwnProperty.call(args, name)) continue
    const property = properties[name] && typeof properties[name] === 'object' ? properties[name] : {}
    const type = property.type || (asArray(property.anyOf).map((entry) => entry && entry.type).find(Boolean))
    if (type === 'number' || type === 'integer') args[name] = 2
    else if (type === 'boolean') args[name] = false
    else if (type === 'array') args[name] = ideas
    else if (type === 'object') args[name] = {}
    else args[name] = taskText
  }
  return args
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'this Entry must be reviewed as an orchestration mechanism')
  assert.ok(typeof entryId === 'string' && entryId, 'the check must be bound to a real Entry id')

  const service = ctx.reflect.get('sparkPipeline')
  assert.ok(service && typeof service === 'object', 'the installed plugin must provide the sparkPipeline service')
  for (const name of ['buildGenerationSchedule', 'detectDuplicate', 'verifyParameters', 'codeIdeaWithRetries', 'runPipeline']) {
    assert.equal(typeof service[name], 'function', 'sparkPipeline.' + name + ' must be a real function')
  }

  // Real prompt assembly, not a copy of the static text.
  const assembled = await ctx.systemPrompt.assemble({})
  const section = asArray(assembled.sections).find((entry) => String(entry && entry.name).startsWith('sparkPipeline.'))
  assert.ok(section, 'the installed plugin must register a sparkPipeline.* system-prompt section')
  const prompt = sectionText(section)
  assert.match(prompt, /SPARK-style/i, 'the section must identify the SPARK-style orchestration')
  assert.match(prompt, /idea generation/i, 'the section must describe the generation stage')
  assert.match(prompt, /duplicate/i, 'the section must describe duplicate detection')
  assert.match(prompt, /creativity/i, 'the section must describe the creativity scheduling parameter')
  assert.match(prompt, /three attempts/i, 'the section must describe the bounded coding retries')
  assert.match(prompt, /verification/i, 'the section must describe parameter verification')
  assert.match(prompt, /does not replace the native agent loop/i, 'the section must state the extension scope accurately')

  // Scheduling: 4 cell-type groups x 4 creativity levels x 4 cycles by default.
  const schedule = service.buildGenerationSchedule({})
  assert.equal(schedule.length, 64, 'default schedule must contain 4 cell-type groups x 4 creativity levels x 4 cycles')
  assert.deepEqual(schedule.slice(0, 4).map((cycle) => cycle.globalCycle), [0, 1, 2, 3], 'global cycles must start at 0 and be sequential')
  assert.equal(new Set(schedule.map((cycle) => cycle.globalCycle)).size, 64, 'every global cycle must be unique')
  assert.equal(schedule[0].cellTypeGroupId, 'exactly-1', 'the first default group must be the single-cell-type arm')
  assert.equal(schedule[0].creativity, 'basic', 'the first creativity level must be basic')
  assert.equal(schedule[0].ideasPerCycle, 10, 'the paper default of ideas per cycle must be 10')
  assert.equal(schedule[63].cellTypeMax, 7, 'the last default group must cover six/seven cell types')
  assert.deepEqual(schedule.slice(0, 4).map((cycle) => cycle.creativity), ['basic', 'basic', 'basic', 'basic'], 'cycles must be grouped by creativity level')
  assert.equal(schedule[4].creativity, 'advanced', 'the next creativity level must follow after a complete level block')

  const custom = service.buildGenerationSchedule({
    cellTypeGroups: [
      { id: 'one', min: 1, max: 1 },
      { id: 'two-three', min: 2, max: 3 },
    ],
    creativityLevels: ['basic', 'creative'],
    ideasPerCycle: 3,
    cyclesPerLevel: 2,
  })
  assert.equal(custom.length, 8, 'custom scheduling parameters must control the real schedule length')
  assert.equal(new Set(custom.map((cycle) => cycle.ideasPerCycle)).size, 1, 'ideasPerCycle must be applied to every cycle')
  assert.equal(custom[0].ideasPerCycle, 3, 'ideasPerCycle must be the configured value')
  assert.equal(custom[7].cellTypeGroupId, 'two-three', 'the last schedule block must use the last cell-type group')
  assert.equal(custom[7].creativity, 'creative', 'the last schedule block must use the last creativity level')
  assert.throws(() => service.buildGenerationSchedule({ ideasPerCycle: 0 }), /positive integer/i, 'invalid scheduling parameters must be rejected')
  assert.throws(
    () => service.buildGenerationSchedule({ cellTypeGroups: [{ id: 'bad', min: 3, max: 2 }] }),
    /max must be >= min/i,
    'an inverted cell-type range must be rejected',
  )

  // Duplicate detection: > 8, with the boundary at exactly 8 kept (paper IDDA rule).
  const stored = [{ uid: 'uid-a', title: 'alpha beta gamma' }]
  const atBoundary = service.detectDuplicate('delta epsilon', stored, { scorer: () => 8 })
  assert.equal(atBoundary.duplicate, false, 'a composite score of exactly 8 must not be discarded')
  const aboveBoundary = service.detectDuplicate('delta epsilon', stored, { scorer: () => 8.01 })
  assert.equal(aboveBoundary.duplicate, true, 'a composite score above 8 must be discarded')
  assert.equal(aboveBoundary.bestUid, 'uid-a', 'duplicate detection must report the matched stored idea_uid')
  const identical = service.detectDuplicate('alpha beta gamma', stored)
  assert.equal(identical.duplicate, true, 'identical normalized titles must score above the threshold')
  assert.equal(identical.bestScore, 10, 'identical normalized titles must reach the top of the 0-10 scale')
  assert.throws(() => service.detectDuplicate('x', stored, { threshold: Number.NaN }), /threshold/i, 'an invalid threshold must be rejected')

  // Parameter verification: strictly more than 80% zero/NA and non-numeric values are excluded.
  const measured = [
    { name: 'good', values: [1, 2, 3, 4, 5] },
    { name: 'edge-80-percent', values: [0, 0, 0, 0, 7] },
    { name: 'bad-over-80-percent', values: [0, 0, 0, 0, 0, 1] },
    { name: 'missing-values', values: [1, null, 3] },
    { name: 'text-value', values: [1, 'x', 3] },
    { name: 'no-measurements', values: [] },
  ]
  const verification = service.verifyParameters(measured)
  assert.deepEqual(
    verification.verified.map((entry) => entry.name).sort(),
    ['edge-80-percent', 'good', 'missing-values'],
    'the >80% rule must keep the exact 80% boundary and tolerate a minority of missing values',
  )
  assert.deepEqual(
    verification.excluded.map((entry) => entry.name).sort(),
    ['bad-over-80-percent', 'no-measurements', 'text-value'],
    'parameter verification must exclude the over-80% arm, non-numeric values and empty series',
  )
  assert.throws(() => service.verifyParameters({}), /array/i, 'non-array parameters must be rejected')
  assert.throws(() => service.verifyParameters([{ name: 'x', values: [1] }], { zeroNaRatio: 2 }), /zeroNaRatio/i, 'an out-of-range zero/NA ratio must be rejected')

  // Coding retries: at most three real attempts, failed afterwards, with the paper's
  // error-feedback and faster-implementation instructions.
  const errorAttempts = []
  const errorReviews = []
  const failed = await service.codeIdeaWithRetries(
    { title: 'failing idea' },
    {
      codeRunner: async (_idea, attempt) => {
        errorAttempts.push(attempt)
        return { ok: false, code: 'code-' + attempt, stdout: 'error-' + attempt, elapsedMs: 10 }
      },
      reviewer: (_idea, code, stdout, instruction) => {
        errorReviews.push({ code, stdout, instruction })
        return { code: 'revised-' + errorReviews.length }
      },
    },
    { maxAttempts: 3, timeoutMs: 60000 },
  )
  assert.deepEqual(errorAttempts, [1, 2, 3], 'the coding stage must run each attempt at most once and never a fourth time')
  assert.equal(failed.status, 'failed', 'three failed code runs must end as failed')
  assert.equal(failed.attempts.length, 3, 'the failure record must retain all three attempts')
  assert.deepEqual(errorReviews.map((entry) => entry.instruction), ['fix the error', 'fix the error'], 'the reviewer must receive the error-fix instruction between attempts')
  assert.equal(errorReviews[0].code, 'code-1', 'the reviewer must receive the failing code')
  assert.equal(errorReviews[0].stdout, 'error-1', 'the reviewer must receive the captured stdout')

  const slowAttempts = []
  const slowReviews = []
  const recovered = await service.codeIdeaWithRetries(
    { title: 'slow idea' },
    {
      codeRunner: async (_idea, attempt) => {
        slowAttempts.push(attempt)
        return attempt === 1
          ? { ok: true, code: 'slow-1', stdout: '', elapsedMs: 61000 }
          : { ok: true, code: 'fast-2', stdout: '', elapsedMs: 900 }
      },
      reviewer: (_idea, code, _stdout, instruction) => {
        slowReviews.push({ code, instruction })
        return { code: 'fast-2' }
      },
    },
    { maxAttempts: 3, timeoutMs: 60000 },
  )
  assert.deepEqual(slowAttempts, [1, 2], 'a timed-out attempt must be retried exactly once when the retry succeeds')
  assert.deepEqual(slowReviews.map((entry) => entry.instruction), ['find a faster implementation'], 'the 60 s timeout retry must ask for a faster implementation')
  assert.equal(recovered.status, 'coded', 'a retry within the runtime budget must succeed')

  const noReviewer = await service.codeIdeaWithRetries(
    { title: 'fast idea' },
    {
      codeRunner: async () => ({ ok: true, code: 'ok', stdout: '', elapsedMs: 900 }),
      reviewer: () => {
        throw new Error('reviewer must not run after a successful code run')
      },
    },
  )
  assert.equal(noReviewer.status, 'coded', 'a successful code run must finish without a review retry')

  // Full state machine: schedule, feedback, review/dedup, refinement, coding retries,
  // and the declared final parameter-verification stage.
  const ideaA = {
    title: 'lymphocyte density in tumor core',
    hypothesis: 'CD8 T-cell density predicts survival',
    implementation: 'compute density per tumor patch',
  }
  const ideaD = {
    title: 'eosinophil bridging distance to tumor cells',
    hypothesis: 'eosinophil proximity marks an immune-excluded state',
    implementation: 'measure distance to the nearest tumor cell',
  }
  const knownTitles = []
  const refined = []
  const codeLog = []
  const reviewerLog = []
  const pipeline = await service.runPipeline(
    {
      taskDescription: 'find prognostic tissue parameters',
      guidelines: 'focus on immune context',
      parameters: measured,
    },
    {
      generateIdeas: async ({ cycle, knownTitles: titles }) => {
        knownTitles.push({
          cycle: cycle.globalCycle,
          titles: [...titles],
          cellTypeMin: cycle.cellTypeMin,
          cellTypeMax: cycle.cellTypeMax,
          creativity: cycle.creativity,
          ideasPerCycle: cycle.ideasPerCycle,
        })
        if (cycle.globalCycle === 0) return [ideaA, { title: 'incomplete idea' }, { ...ideaA }]
        if (cycle.globalCycle === 1) return [{ ...ideaA }, ideaD]
        return []
      },
      refineIdea: async (idea, taskDescription) => {
        refined.push({ title: idea.title, taskDescription })
        return { refined: true }
      },
      codeRunner: async (idea, attempt) => {
        codeLog.push({ title: idea.title, attempt })
        if (idea.title === ideaA.title) {
          return attempt === 1
            ? { ok: false, code: 'a-1', stdout: 'NameError: density', elapsedMs: 50 }
            : { ok: true, code: 'a-2', stdout: '', elapsedMs: 900 }
        }
        return { ok: true, code: 'd-' + attempt, stdout: '', elapsedMs: attempt < 3 ? 61000 : 62000 }
      },
      reviewer: (idea, code, stdout, instruction) => {
        reviewerLog.push({ title: idea.title, code, stdout, instruction })
        return { code: 'revised-' + reviewerLog.length }
      },
    },
    {
      schedule: {
        cellTypeGroups: [
          { id: 'one', min: 1, max: 1 },
          { id: 'two-three', min: 2, max: 3 },
        ],
        creativityLevels: ['basic', 'advanced'],
        ideasPerCycle: 2,
        cyclesPerLevel: 2,
      },
      maxCodeAttempts: 3,
      timeoutMs: 60000,
    },
  )

  assert.equal(pipeline.stats.cycles, 8, 'the pipeline must execute the configured number of cycles')
  assert.equal(knownTitles.length, 8, 'the generator must be called once per scheduled cycle')
  assert.deepEqual(knownTitles[0].titles, [], 'the first cycle must not receive any idea titles')
  assert.deepEqual(knownTitles[1].titles, [ideaA.title], 'from cycle 2 the stored idea titles must be fed back')
  assert.deepEqual(knownTitles[2].titles, [ideaA.title, ideaD.title], 'later cycles must receive the accumulated stored titles')
  assert.deepEqual([knownTitles[0].cellTypeMin, knownTitles[0].cellTypeMax, knownTitles[0].creativity, knownTitles[0].ideasPerCycle], [1, 1, 'basic', 2], 'the generator must receive the scheduled parameter values')
  assert.deepEqual([knownTitles[3].cellTypeMin, knownTitles[3].cellTypeMax, knownTitles[3].creativity], [1, 1, 'advanced'], 'the creativity-level block must reach the generator')

  assert.equal(pipeline.rawIdeas.length, 2, 'only reviewed, non-duplicate ideas may enter the Raw Idea Database')
  assert.deepEqual(pipeline.rawIdeas.map((idea) => idea.title), [ideaA.title, ideaD.title], 'the raw database must preserve the accepted idea order')
  assert.deepEqual(pipeline.rawIdeas.map((idea) => idea.cycle), [0, 1], 'stored ideas must retain their originating cycle')
  assert.equal(new Set(pipeline.rawIdeas.map((idea) => idea.uid)).size, 2, 'each stored idea must get a unique idea_uid')
  assert.ok(pipeline.rawIdeas.every((idea) => typeof idea.uid === 'string' && idea.uid.length >= 8), 'idea_uid must be a real identifier, not a title')
  assert.equal(pipeline.rejected.length, 1, 'a structurally invalid idea must be rejected')
  assert.match(JSON.stringify(pipeline.rejected[0].reasons), /hypothesis/i, 'the rejection must retain the structural reason')
  assert.equal(pipeline.duplicates.length, 2, 'the same-cycle and next-cycle repeated title must both be discarded as duplicates')
  assert.ok(pipeline.duplicates.every((entry) => entry.score === 10), 'the duplicate records must retain the composite score')
  assert.ok(pipeline.duplicates.every((entry) => entry.against === pipeline.rawIdeas[0].uid), 'the duplicate records must point at the matched stored idea_uid')

  assert.deepEqual(refined.map((entry) => entry.title), [ideaA.title, ideaD.title], 'each stored idea must be refined once in order')
  assert.ok(refined.every((entry) => entry.taskDescription === 'find prognostic tissue parameters'), 'refinement must receive the task description')
  assert.deepEqual(codeLog.map((entry) => entry.title + ':' + entry.attempt), [ideaA.title + ':1', ideaA.title + ':2', ideaD.title + ':1', ideaD.title + ':2', ideaD.title + ':3'], 'the coding stage must retry A once and exhaust D at exactly three attempts')
  assert.deepEqual(reviewerLog.map((entry) => entry.instruction), ['fix the error', 'find a faster implementation', 'find a faster implementation'], 'the reviewer must receive the correct retry instruction for each failure mode')
  assert.equal(pipeline.coded[0].status, 'coded', 'the recovered idea must be marked coded')
  assert.equal(pipeline.coded[1].status, 'failed', 'the repeatedly slow idea must be marked failed')
  assert.deepEqual(pipeline.coded.map((entry) => entry.attempts.length), [2, 3], 'the coding records must expose the real attempt counts')
  assert.deepEqual(pipeline.stats, { cycles: 8, rawIdeas: 2, rejected: 1, duplicates: 2, coded: 1, failed: 1 }, 'the readable run statistics must agree with the real run')

  const pipelineVerified = pipeline.verified || (pipeline.verification && pipeline.verification.verified) || (pipeline.parameters && pipeline.parameters.verified)
  const pipelineExcluded = pipeline.excluded || (pipeline.verification && pipeline.verification.excluded) || (pipeline.parameters && pipeline.parameters.excluded)
  assert.ok(Array.isArray(pipelineVerified), 'the declared state machine must finish with a verified-parameter list')
  assert.ok(Array.isArray(pipelineExcluded), 'the declared state machine must finish with an excluded-parameter list')
  assert.deepEqual(pipelineVerified.map((entry) => entry.name).sort(), ['edge-80-percent', 'good', 'missing-values'], 'the pipeline must apply the >80% verification rule to the measured parameters')
  assert.deepEqual(pipelineExcluded.map((entry) => entry.name).sort(), ['bad-over-80-percent', 'no-measurements', 'text-value'], 'the pipeline must exclude non-numeric, empty and over-80% parameters')

  await assert.rejects(() => service.runPipeline({ taskDescription: 'x' }, {}), /generateIdeas/i, 'the pipeline must reject a missing idea generator instead of silently doing nothing')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'this Entry must be reviewed as an orchestration mechanism')
  assert.ok(typeof entryId === 'string' && entryId, 'the check must be bound to a real Entry id')
  assert.equal(typeof runTask, 'function', 'the integration phase must provide the real runTask helper')

  const service = ctx.reflect.get('sparkPipeline')
  assert.ok(service && typeof service.runPipeline === 'function', 'the integration Profile must expose the real sparkPipeline service')

  // A real host call before the turn: the orchestration contract is not only a
  // static section, and its schedule is live in this Profile.
  const scheduled = service.buildGenerationSchedule({
    cellTypeGroups: [{ id: 'one', min: 1, max: 1 }],
    creativityLevels: ['basic', 'advanced'],
    cyclesPerLevel: 1,
  })
  assert.equal(scheduled.length, 2, 'the live service must build the requested schedule in the integration Profile')
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(
    asArray(assembled.sections).some((section) => String(section && section.name).startsWith('sparkPipeline.')),
    'the orchestration section must be registered in the real integration Profile',
  )

  const taskText = 'Run the SPARK orchestration for a prognostic tissue-parameter analysis: generate, review, refine and code one immune-context idea, then verify the measured parameters.'
  const ideas = [
    {
      title: 'lymphocyte density in tumor core',
      hypothesis: 'CD8 T-cell density predicts survival',
      implementation: 'compute density per tumor patch',
    },
    {
      title: 'eosinophil bridging distance to tumor cells',
      hypothesis: 'eosinophil proximity marks an immune-excluded state',
      implementation: 'measure distance to the nearest tumor cell',
    },
  ]
  // The deterministic response sequence is filled in before() once the real
  // model-visible tool definitions of this agent are known.
  const responses = ['SPARK orchestration could not be reached.']
  let driver = null
  let callId = null

  const task = await runTask({
    prompt: taskText,
    responses,
    before: async (agent) => {
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real agent must expose tool definitions')
      const visibleNames = definitions.map((definition) => definition.name).filter(Boolean)
      driver =
        definitions.find((definition) => /spark/i.test(String(definition.name))) ||
        definitions.find((definition) => /spark/i.test(String(definition.description || '')))
      assert.ok(
        driver,
        'the SPARK pipeline must be reachable from the real agent as a model-visible spark tool; ' +
          'a service plus a static prompt that the model cannot invoke is not an executable orchestration. ' +
          'Visible tools: ' + visibleNames.slice(0, MAX_VISIBLE_TOOLS).join(', '),
      )
      const properties = driver.parameters && driver.parameters.properties && typeof driver.parameters.properties === 'object' ? driver.parameters.properties : {}
      assert.ok(
        properties.taskDescription || properties.task || properties.prompt || properties.description || properties.objective || properties.query,
        'the spark driver tool must accept a natural-language task description so the model can start the pipeline',
      )
      const argumentsValue = driverArguments(driver, taskText, ideas)
      responses.splice(0, responses.length, { tool: driver.name, arguments: argumentsValue }, 'SPARK orchestration finished; report the pipeline outcome.')
      assert.ok(responses.length >= 2, 'the real agent must call the spark driver tool and then continue after its result')
    },
    after: async (_agent, { requests, events }) => {
      const calls = events.filter((event) => event.type === 'tool/call' && String(event.data && event.data.name) === driver.name)
      assert.equal(calls.length, 1, 'the real agent must invoke the spark driver tool exactly once')
      callId = calls[0].data.callId
      const callArguments = String(calls[0].data.arguments || '')
      assert.match(callArguments, /prognostic/i, 'the spark driver tool must receive the task description from the model')

      const results = events.filter(
        (event) => event.type === 'tool/result' && (event.data && (event.data.callId === callId || (event.data.message && event.data.message.toolCallId === callId))),
      )
      assert.equal(results.length, 1, 'the spark driver call must have one real tool result')
      const resultMessage = results[0].data.message || {}
      assert.notEqual(resultMessage.isError, true, 'the spark driver tool must not fail: ' + JSON.stringify(resultMessage).slice(0, 1200))
      const outcome = contentText(resultMessage.content)
      assert.ok(outcome.trim().length > 0, 'the spark driver tool must return the pipeline outcome to the model')

      const stages = new Set()
      for (const match of outcome.matchAll(/(generat|review|duplicat|refin|cod|verif|exclud|fail)/gi)) stages.add(match[1].toLowerCase())
      assert.ok(stages.size >= 2, 'the spark driver must expose at least two executed pipeline stages, got: ' + [...stages].join(', ') + '; result: ' + outcome.slice(0, 1200))

      const downstream = events.filter((event) => event.type === 'tool/call' && String(event.data && event.data.name) !== driver.name)
      const executionEvidence = downstream.length > 0 || /(toolCalls|executed|stdout|exitCode|command|attempts)/i.test(outcome)
      assert.ok(
        executionEvidence,
        'the pipeline coding decisions must dispatch real DSH execution (tool calls, commands/stdout or attempt records); got only: ' + outcome.slice(0, 1200),
      )

      const firstRequest = requests[0] || {}
      const firstVisible = JSON.stringify(firstRequest.messages || [])
      assert.match(firstVisible, /SPARK-style|does not replace the native agent loop/i, 'the model must actually receive the SPARK orchestration policy in the first request')
      assert.ok(requests.length >= 2, 'the agent must continue for a model step after the spark tool result')
      const lastVisible = JSON.stringify((requests[requests.length - 1] || {}).messages || [])
      const token = responseText(outcome)
      if (token) assert.ok(lastVisible.includes(token), 'the spark driver result must be fed back into the next model request (missing token: ' + token + ')')
    },
  })

  assert.equal(task.requests.length >= 2, true, 'the integration task must contain the real tool request and the following model request')
  assert.ok(task.requests.some((request) => JSON.stringify(request.messages || []).includes(driver.name)), 'the spark driver call must be visible in the real request stream')
}