/**
 * Independent acceptance check for the ESCARGOT orchestration Entry.
 *
 * The Entry claims the control algorithm of the ESCARGOT paper (strategy
 * generation + weighted selection, plan/code generation, XML GoT compilation
 * with strategy regeneration on failure, dependency-ordered execution with
 * bounded self-debug, retrieval-channel arbitration with vector fallback when
 * Cypher is unavailable or over the token budget, synthesis).  The role is
 * `orchestration`, so the Entry must not merely expose a library of helpers:
 * its decisions have to drive the native DSH Agent loop.
 *
 * runtimeCheck  - drives the installed service through its real public API
 *                 (`ctx.reflect.get(<service>)`) with changing adapters and
 *                 checks that the decisions are behavioural, bounded and
 *                 reflected in the run trace.  It also checks that the native
 *                 AgentFactory contract still produces a full SDK Agent, i.e.
 *                 the Entry either extends the native loop or, if it replaces
 *                 it, does so with a complete Agent implementation.
 *
 * integrationCheck - runs a real, fresh DSH Profile task (`runTask`) and
 *                 requires the ESCARGOT control flow to be reachable by the
 *                 native Agent as a globally registered DSH tool:
 *                   * the tool is visible in the model request tool list;
 *                   * a compile-invalid plan produces a model-visible tool
 *                     error naming the defect (the compile gate, i.e. the
 *                     paper's "fallback to strategy regeneration" decision);
 *                   * the follow-up call produces a plan whose nodes execute
 *                     in dependency order with the supplied inputs and whose
 *                     `runId` resolves in the same installed service with a
 *                     `completed` run and a matching trace.
 *                 Generation is supplied by the caller through tool arguments,
 *                 so the check maps one deterministic model response to one
 *                 tool call and needs no external model.
 *
 * The check never imports the Entry source and never binds to a particular
 * entry id/version: service and tool names are behavioural and may be
 * reimplemented by the repairer.
 *
 * Runtime retrieval contract: execute() adapters carry
 * { cypherAvailable, vectorAvailable, estimatedTokens }.  Cypher is used when
 * it is available and estimatedTokens <= config.tokenBudget; otherwise vector
 * retrieval is used when available; only when neither channel can serve the
 * request does the node fail, and then retrieve() must not be called.
 *
 * Integration contract imposed on the repaired Entry (the model must be able
 * to drive the paper's control algorithm, not just read a prompt):
 *   - one globally registered DSH tool whose name matches /^escargot/i;
 *   - input object: { query: string, strategies: [{clarity,
 *     comprehensiveness, schemaAlignment}], nodes: [{id, code, inputs, kind?}] };
 *     `kind` may be omitted and then means "compute" (the service default);
 *     node.code is a JavaScript function body evaluated with `inputs` in
 *     scope (for example "return inputs.a * 3"), which is this host's
 *     deterministically executable replacement for the paper's Python cells;
 *   - success value: { runId, strategy: {index, score}, order: string[],
 *     results: object }, where runId resolves through the installed
 *     escargotOrchestrationService.getRun;
 *   - invalid plan: the tool fails (isError) with the compile defect in the
 *     message and executes no node;
 *   - the tool performs no LLM call of its own, so one scripted model
 *     response maps to exactly one tool call.
 */

const SERVICE = 'escargotOrchestrationService'
const ROLE = 'orchestration'
const TOOL_NAME = /^escargot/i

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

function failureText(result) {
  if (!result) return ''
  const error = result.error
  return [error && error.message, textOf(result.content)].filter(Boolean).join(' ')
}

function parseJsonObject(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  try {
    return JSON.parse(trimmed)
  } catch {
    // Some hosts wrap the canonical JSON value in a sentence or a fence.
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1))
      } catch {
        return undefined
      }
    }
    return undefined
  }
}

function toolValue(result) {
  if (!result || result.isError === true) return undefined
  if (result.value !== undefined && result.value !== null) return result.value
  return parseJsonObject(textOf(result.content))
}

function toolArguments(data) {
  if (!data) return undefined
  if (typeof data.arguments === 'string') return JSON.parse(data.arguments)
  return data.arguments
}

async function dispatchTool(ctx, name, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name,
        arguments: JSON.stringify(args),
      },
    ],
    signal: new AbortController().signal,
  })
  if (!batch || !Array.isArray(batch.results) || batch.results.length !== 1) {
    throw new Error(`tool dispatch for ${name} did not return exactly one result`)
  }
  return batch.results[0].result
}

const candidate = (clarity, comprehensiveness, schemaAlignment) => ({
  clarity,
  comprehensiveness,
  schemaAlignment,
})

async function planWith(orchestrator, query, strategies, plan) {
  return orchestrator.plan(query, {
    generateStrategies: async ({ count }) => {
      if (typeof count !== 'number' || count < 1) {
        throw new Error('generateStrategies was not given a positive candidate count')
      }
      // Return exactly the number of candidates the service requested; the
      // strategy-selection test separately asserts that this equals
      // config.strategyCount.
      const pool = strategies.length > 0 ? strategies : [candidate(0.5, 0.5, 0.5)]
      return Array.from({ length: count }, (_, index) => pool[index % pool.length])
    },
    generatePlan: async ({ strategy }) => {
      if (!strategy || typeof strategy !== 'object') {
        throw new Error('generatePlan did not receive the selected strategy')
      }
      return plan.slice()
    },
  })
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context')
  assert.equal(role, ROLE, 'this Entry is an orchestration-role plugin')
  assert.ok(
    typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'),
    'runtimeCheck requires the installed Entry identity',
  )

  const orchestrator = ctx.reflect.get(SERVICE)
  assert.ok(
    orchestrator && typeof orchestrator === 'object',
    `installed Profile must expose ${SERVICE} through the plugin's provide() call`,
  )
  for (const method of ['plan', 'execute', 'getRun']) {
    assert.equal(
      typeof orchestrator[method],
      'function',
      `${SERVICE}.${method} must be callable by the host`,
    )
  }

  const config = orchestrator.config
  assert.ok(config && typeof config === 'object', `${SERVICE} must publish its resolved configuration`)
  assert.ok(
    Number.isInteger(config.strategyCount) && config.strategyCount >= 1,
    `config.strategyCount must be a positive integer, got ${String(config.strategyCount)}`,
  )
  assert.ok(
    config.weights && typeof config.weights === 'object',
    'config.weights must expose the scoring weights',
  )
  for (const dim of ['clarity', 'comprehensiveness', 'schemaAlignment']) {
    assert.ok(
      Number.isFinite(config.weights[dim]) && config.weights[dim] >= 0,
      `config.weights.${dim} must be a non-negative number`,
    )
  }
  const weightSum = config.weights.clarity + config.weights.comprehensiveness + config.weights.schemaAlignment
  assert.ok(
    Math.abs(weightSum - 1) <= 1e-9,
    `scoring weights must be normalised to 1 (got ${weightSum})`,
  )
  assert.ok(
    Number.isInteger(config.maxDebugAttempts) && config.maxDebugAttempts >= 0,
    `config.maxDebugAttempts must be a non-negative integer, got ${String(config.maxDebugAttempts)}`,
  )
  assert.ok(
    Number.isInteger(config.maxStrategyRegenerations) && config.maxStrategyRegenerations >= 0,
    `config.maxStrategyRegenerations must be a non-negative integer, got ${String(config.maxStrategyRegenerations)}`,
  )
  assert.ok(
    Number.isFinite(config.tokenBudget) && config.tokenBudget > 0,
    `config.tokenBudget must be a positive number, got ${String(config.tokenBudget)}`,
  )

  // ---- 1. strategy generation + weighted selection + XML compile round trip ----
  const count = config.strategyCount
  const candidates = Array.from({ length: count }, (_, index) =>
    index === count - 1
      ? candidate(0.9, 0.9, 0.9)
      : candidate(0.2, 0.5, 0.4),
  )
  const expectBest = candidates[count - 1]
  const specialCode = 'answer = <b>n1 & "quoted"</b>'
  const declaredPlan = [
    { id: 'n1', code: 'cypher: MATCH (g:Gene) RETURN g', inputs: [], kind: 'retrieval' },
    { id: 'n2', code: specialCode, inputs: ['n1'], kind: 'synthesis' },
  ]
  let selectedStrategy
  const planned = await orchestrator.plan('Which body parts over-express METTL5?', {
    generateStrategies: async ({ count: requested }) => {
      assert.equal(
        requested,
        config.strategyCount,
        'the planner must request config.strategyCount candidates from the strategy adapter',
      )
      return candidates.slice()
    },
    generatePlan: async ({ strategy }) => {
      selectedStrategy = strategy
      return declaredPlan.map((node) => ({ ...node, inputs: node.inputs.slice() }))
    },
  })
  assert.deepEqual(
    selectedStrategy,
    expectBest,
    'the highest-scoring strategy must be handed to plan generation',
  )
  const expectedScore = (strategy) =>
    strategy.clarity * config.weights.clarity +
    strategy.comprehensiveness * config.weights.comprehensiveness +
    strategy.schemaAlignment * config.weights.schemaAlignment
  assert.ok(planned && typeof planned === 'object', 'plan() must resolve to a run record')
  assert.ok(typeof planned.runId === 'string' && planned.runId.length > 0, 'plan() must return a runId')
  assert.ok(
    Math.abs(planned.score - expectedScore(expectBest)) <= 1e-9,
    `the selected score must be the weighted sum of the winner dimensions (got ${planned.score})`,
  )
  assert.deepEqual(
    planned.plan,
    declaredPlan,
    'plan() must return the compiled plan (XML round trip preserves ids, kinds, inputs and escaped code)',
  )
  assert.ok(typeof planned.xml === 'string' && planned.xml.length > 0, 'plan() must return serialized GoT XML')
  assert.match(planned.xml, /<got>[\s\S]*<\/got>/, 'compiled plan must be wrapped in <got>')
  for (const node of declaredPlan) {
    assert.ok(planned.xml.includes(`id="${node.id}"`), `GoT XML must carry node ${node.id}`)
  }
  assert.ok(planned.xml.includes('<edge from="n1"/>'), 'GoT XML must carry the dependency edge')
  assert.ok(
    planned.xml.includes('&lt;b&gt;n1 &amp; &quot;quoted&quot;&lt;/b&gt;'),
    'GoT XML must escape markup characters in node code',
  )
  assert.deepEqual(planned.order, ['n1', 'n2'], 'plan() must publish the dependency order')

  // A different candidate ranking must select a different strategy, proving
  // the choice is computed from the supplied candidates and not fixed.
  const altBest = candidate(0.95, 0.95, 0.95)
  const altPlanned = await orchestrator.plan('select the first candidate instead', {
    generateStrategies: async () =>
      Array.from({ length: count }, (_, index) => (index === 0 ? altBest : candidate(0.1, 0.1, 0.1))),
    generatePlan: async () => [{ id: 'x', code: 'return 1', inputs: [], kind: 'compute' }],
  })
  assert.deepEqual(altPlanned.strategy, altBest, 'changing candidate scores must change the selected strategy')
  assert.ok(
    Math.abs(altPlanned.score - expectedScore(altBest)) <= 1e-9,
    `the alternative winner must be scored from its own dimensions (got ${altPlanned.score})`,
  )

  const planRun = orchestrator.getRun(planned.runId)
  assert.ok(planRun && typeof planRun === 'object', 'getRun() must resolve a planned run')
  assert.equal(planRun.status, 'planned', 'a freshly planned run must be in the planned state')
  const phaseCount = (phase) => planRun.trace.filter((entry) => entry.phase === phase).length
  assert.equal(phaseCount('strategy'), 1, 'the trace must record exactly one strategy-selection phase')
  assert.equal(phaseCount('compile-failed'), 0, 'a valid plan must not record a compile failure')

  // ---- 2. compile gate: bounded strategy regeneration on invalid GoT ----
  const attemptsAllowed = config.maxStrategyRegenerations + 1
  let regenerationAttempts = 0
  let strategyRuns = 0
  await assert.rejects(
    () =>
      orchestrator.plan('plan that cannot compile', {
        generateStrategies: async () => {
          strategyRuns += 1
          return Array.from({ length: config.strategyCount }, () => candidate(0.5, 0.5, 0.5))
        },
        generatePlan: async () => {
          regenerationAttempts += 1
          return [{ id: 'solo', code: 'return 1', inputs: ['ghost'], kind: 'compute' }]
        },
      }),
    (error) => {
      assert.match(
        String(error && error.message),
        /ghost/,
        'compile rejection must name the unknown dependency so the caller can repair the plan',
      )
      return true
    },
    'a plan with an unknown dependency must be rejected, never executed',
  )
  assert.equal(
    regenerationAttempts,
    attemptsAllowed,
    `plan generation must run exactly ${attemptsAllowed} times (1 + maxStrategyRegenerations)`,
  )
  assert.equal(
    strategyRuns,
    attemptsAllowed,
    'each compile failure must fall back to strategy regeneration before the next plan attempt',
  )

  if (attemptsAllowed >= 2) {
    let recoveredAttempts = 0
    const recovered = await orchestrator.plan('recover after one compile failure', {
      generateStrategies: async () =>
        Array.from({ length: config.strategyCount }, () => candidate(0.8, 0.8, 0.8)),
      generatePlan: async () => {
        recoveredAttempts += 1
        return recoveredAttempts === 1
          ? [{ id: 'solo', code: 'return 1', inputs: ['ghost'], kind: 'compute' }]
          : [{ id: 'solo', code: 'return 1', inputs: [], kind: 'compute' }]
      },
    })
    assert.equal(recoveredAttempts, 2, 'a compile failure must be followed by a regenerated plan attempt')
    assert.deepEqual(
      recovered.plan,
      [{ id: 'solo', code: 'return 1', inputs: [], kind: 'compute' }],
      'the regenerated plan must be the one compiled and returned',
    )
    const recoveredRun = orchestrator.getRun(recovered.runId)
    assert.equal(recoveredRun.status, 'planned')
    assert.equal(
      recoveredRun.trace.filter((entry) => entry.phase === 'compile-failed').length,
      1,
      'the recovered run must keep the compile failure in its trace',
    )
  }

  // ---- 3. dependency-ordered execution with real data flow ----
  const orderPlan = await planWith(
    orchestrator,
    'run three dependent nodes',
    [candidate(0.7, 0.7, 0.7)],
    [
      { id: 'c', code: 'z = y + 1', inputs: ['b'], kind: 'synthesis' },
      { id: 'a', code: 'x = 2', inputs: [], kind: 'compute' },
      { id: 'b', code: 'y = x * 3', inputs: ['a'], kind: 'compute' },
    ],
  )
  const callOrder = []
  const executed = await orchestrator.execute(orderPlan.runId, {
    runNode: async ({ node, inputs }) => {
      callOrder.push(node.id)
      if (node.id === 'a') return 2
      if (node.id === 'b') {
        assert.equal(inputs.a, 2, 'node b must receive node a output')
        return inputs.a * 3
      }
      if (node.id === 'c') {
        assert.equal(inputs.b, 6, 'node c must receive node b output')
        return inputs.b + 1
      }
      throw new Error(`unexpected node ${node.id}`)
    },
  })
  assert.deepEqual(
    callOrder,
    ['a', 'b', 'c'],
    'nodes must execute in dependency order, not declaration order',
  )
  assert.deepEqual(executed.results, { a: 2, b: 6, c: 7 }, 'execution must return every node output')
  const executedRun = orchestrator.getRun(orderPlan.runId)
  assert.equal(executedRun.status, 'completed', 'a successful execution must complete the run')
  assert.deepEqual(executedRun.order, ['a', 'b', 'c'], 'the completed run must publish the execution order')
  assert.equal(
    executedRun.trace.filter((entry) => entry.phase === 'node-ok').length,
    3,
    'the trace must record one successful phase per executed node',
  )

  // ---- 4. bounded self-debug: classify -> revise -> retry, then terminate ----
  const deadPlan = await planWith(
    orchestrator,
    'node that never compiles',
    [candidate(0.6, 0.6, 0.6)],
    [{ id: 'n', code: 'bad()', inputs: [], kind: 'compute' }],
  )
  let nodeAttempts = 0
  let revisions = 0
  const errorClasses = []
  await assert.rejects(
    () =>
      orchestrator.execute(deadPlan.runId, {
        runNode: async () => {
          nodeAttempts += 1
          throw new SyntaxError('unexpected token <')
        },
        reviseCode: async ({ attempt, errorClass }) => {
          revisions += 1
          errorClasses.push(errorClass)
          return `revised attempt ${attempt}`
        },
      }),
    (error) => {
      assert.match(String(error && error.message), /n/, 'the failure must name the failing node')
      return true
    },
    'a node that keeps failing must terminate instead of looping forever',
  )
  assert.equal(
    nodeAttempts,
    config.maxDebugAttempts + 1,
    `a failing node must be attempted exactly ${config.maxDebugAttempts + 1} times`,
  )
  assert.equal(
    revisions,
    config.maxDebugAttempts,
    'code revision must run once per retry and never after the bound is exhausted',
  )
  assert.equal(
    errorClasses.length,
    config.maxDebugAttempts,
    'the revision adapter must receive one error classification per retry',
  )
  assert.ok(
    errorClasses.every((value) => typeof value === 'string' && value.length > 0),
    `every failed attempt must be classified before revision, saw ${JSON.stringify(errorClasses)}`,
  )
  assert.ok(
    new Set(errorClasses).size <= 1,
    `the same failure must receive a stable classification, saw ${JSON.stringify(errorClasses)}`,
  )
  const deadRun = orchestrator.getRun(deadPlan.runId)
  assert.equal(deadRun.status, 'failed', 'a run whose node exhausted retries must be marked failed')

  if (config.maxDebugAttempts >= 1) {
    const revisePlan = await planWith(
      orchestrator,
      'node fixed on first revision',
      [candidate(0.6, 0.6, 0.6)],
      [{ id: 'n', code: 'bad()', inputs: [], kind: 'compute' }],
    )
    const repaired = await orchestrator.execute(revisePlan.runId, {
      runNode: async ({ code }) => {
        if (code === 'bad()') throw new SyntaxError('unexpected token <')
        return 42
      },
      reviseCode: async ({ errorClass }) => {
        assert.ok(
          typeof errorClass === 'string' && errorClass.length > 0,
          'the revision adapter must receive the failure classification',
        )
        return 'return 42'
      },
    })
    assert.deepEqual(repaired.results, { n: 42 }, 'the revised code must be executed and its output kept')
    assert.equal(
      orchestrator.getRun(revisePlan.runId).trace.filter((entry) => entry.phase === 'node-failed').length,
      1,
      'the recovered run must keep the failed attempt in its trace',
    )
  }

  // ---- 5. retrieval channel arbitration: Cypher first, vector fallback ----
  // The declared mechanism falls back to vector retrieval when Cypher is
  // unavailable OR when the Cypher request would exceed the token budget.
  // A retrieval can only fail when no channel can serve the request.
  async function runRetrieval(adapters) {
    const retrievalPlan = await planWith(
      orchestrator,
      'retrieve gene rows',
      [candidate(0.7, 0.7, 0.7)],
      [
        { id: 'r', code: 'retrieve rows', inputs: [], kind: 'retrieval' },
        { id: 's', code: 'summarise rows', inputs: ['r'], kind: 'synthesis' },
      ],
    )
    const channels = []
    const run = await orchestrator.execute(retrievalPlan.runId, {
      ...adapters,
      retrieve: async ({ channel, inputs }) => {
        assert.deepEqual(inputs, {}, 'an entry retrieval node must start with empty inputs')
        channels.push(channel)
        return { rows: [1, 2, 3] }
      },
      runNode: async ({ node, inputs }) => {
        assert.equal(node.id, 's', 'only the synthesis node remains after retrieval')
        assert.deepEqual(inputs.r, { rows: [1, 2, 3] }, 'retrieval output must feed the synthesis node')
        return 'three rows'
      },
    })
    return { channels, run }
  }

  const cypherRun = await runRetrieval({
    cypherAvailable: true,
    vectorAvailable: true,
    estimatedTokens: 0,
  })
  assert.deepEqual(
    cypherRun.channels,
    ['cypher'],
    'available Cypher within the configured token budget must be preferred',
  )
  assert.deepEqual(
    cypherRun.run.results,
    { r: { rows: [1, 2, 3] }, s: 'three rows' },
    'retrieval output and synthesis output must both be returned',
  )

  const overBudgetCypher = await runRetrieval({
    cypherAvailable: true,
    vectorAvailable: true,
    estimatedTokens: config.tokenBudget + 1,
  })
  assert.deepEqual(
    overBudgetCypher.channels,
    ['vector'],
    'a Cypher request that would exceed the token budget must fall back to vector retrieval, not fail',
  )
  assert.deepEqual(
    overBudgetCypher.run.results,
    { r: { rows: [1, 2, 3] }, s: 'three rows' },
    'vector fallback output must still feed the synthesis node',
  )

  const unavailableCypher = await runRetrieval({
    cypherAvailable: false,
    vectorAvailable: true,
    estimatedTokens: 0,
  })
  assert.deepEqual(
    unavailableCypher.channels,
    ['vector'],
    'unavailable Cypher must fall back to vector retrieval',
  )

  const overBudgetNoVectorPlan = await planWith(
    orchestrator,
    'retrieval over budget with no vector fallback',
    [candidate(0.7, 0.7, 0.7)],
    [{ id: 'r', code: 'retrieve rows', inputs: [], kind: 'retrieval' }],
  )
  let overBudgetRetrieve = 0
  await assert.rejects(
    () =>
      orchestrator.execute(overBudgetNoVectorPlan.runId, {
        cypherAvailable: true,
        vectorAvailable: false,
        estimatedTokens: config.tokenBudget + 1,
        runNode: async () => {
          throw new Error('over-budget retrieval must terminate before node execution')
        },
        retrieve: async () => {
          overBudgetRetrieve += 1
          return { rows: [] }
        },
      }),
    /budget|token|retriev|channel|available/i,
    'a retrieval with no usable channel must terminate instead of executing',
  )
  assert.equal(
    overBudgetRetrieve,
    0,
    'a retrieval with no usable channel must not call the knowledge adapter',
  )

  const noChannelPlan = await planWith(
    orchestrator,
    'retrieval with no channels',
    [candidate(0.7, 0.7, 0.7)],
    [{ id: 'r', code: 'retrieve rows', inputs: [], kind: 'retrieval' }],
  )
  let noChannelRetrieve = 0
  await assert.rejects(
    () =>
      orchestrator.execute(noChannelPlan.runId, {
        cypherAvailable: false,
        vectorAvailable: false,
        estimatedTokens: 0,
        runNode: async () => 1,
        retrieve: async () => {
          noChannelRetrieve += 1
          return { rows: [] }
        },
      }),
    /budget|token|retriev|channel|available/i,
    'with neither Cypher nor vector available the retrieval step must fail',
  )
  assert.equal(noChannelRetrieve, 0, 'no knowledge adapter may be called when every channel is unavailable')

  // ---- 6. invalid run ids are rejected, not silently executed ----
  assert.equal(orchestrator.getRun('missing-run-id'), null, 'getRun() must return null for unknown runs')
  await assert.rejects(
    () => orchestrator.execute('missing-run-id', { runNode: async () => 1 }),
    /unknown run/i,
    'execute() must reject an unknown runId',
  )

  // ---- 7. the native AgentFactory still produces a complete SDK Agent ----
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'the host must still expose AgentFactory.create')
  const sessionId = `independent-check-${Date.now()}`
  const handle = await ctx.agents.create({ sessionId, meta: { cwd: process.cwd() } })
  try {
    assert.ok(handle && handle.agent && typeof handle.agent === 'object', 'agents.create must resolve an agent handle')
    assert.ok(
      typeof handle.agent.id === 'string' && handle.agent.id.length > 0,
      'the created agent must expose its identity',
    )
    assert.ok(handle.agent.session && typeof handle.agent.session === 'object', 'the Agent must expose its real Session')
    assert.equal(handle.agent.session.id, sessionId, 'Agent.session must be the requested real session')
    for (const method of [
      'cancel',
      'whenIdle',
      'runMaintenance',
      'send',
      'followup',
      'steer',
      'inject',
    ]) {
      assert.equal(
        typeof handle.agent[method],
        'function',
        `replacing the loop requires a complete Agent implementation; missing Agent.${method}`,
      )
    }
  } finally {
    await handle.dispose()
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, ROLE, 'this Entry is an orchestration-role plugin')
  assert.ok(
    typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'),
    'integrationCheck requires the installed Entry identity',
  )
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask host helper')

  // The ESCARGOT service must exist, and the same control flow must be visible
  // to the native Agent as a global DSH tool.
  const orchestrator = ctx.reflect.get(SERVICE)
  assert.ok(orchestrator && typeof orchestrator === 'object', `installed Profile must expose ${SERVICE}`)
  assert.equal(typeof orchestrator.getRun, 'function', `${SERVICE}.getRun must remain callable`)

  const schemas = ctx.tools.schemas()
  const matching = schemas.filter((schema) => TOOL_NAME.test(schema.name))
  assert.ok(
    matching.length > 0,
    `ESCARGOT orchestration must be exposed to the native Agent as a global DSH tool named escargot*; ` +
      `the installed Profile registers: ${schemas.map((schema) => schema.name).sort().join(', ')}`,
  )
  assert.equal(
    matching.length,
    1,
    `exactly one escargot* tool must expose the control flow, saw ${matching.map((m) => m.name).join(', ')}`,
  )
  const toolSchema = matching[0]
  const toolName = toolSchema.name
  const parameters = toolSchema.parameters || {}
  assert.equal(parameters.type, 'object', `${toolName} must take a JSON object`)
  assert.ok(
    Array.isArray(parameters.required) && parameters.required.includes('query'),
    `${toolName} must require a query string`,
  )
  const properties = parameters.properties || {}
  assert.ok(properties.nodes && properties.strategies, `${toolName} must accept strategies and nodes`)

  const strategies = [
    candidate(0.2, 0.4, 0.3),
    candidate(0.4, 0.5, 0.4),
    candidate(0.9, 0.9, 0.9),
  ]
  const goodNodes = [
    { id: 'b', code: 'return inputs.a * 3', inputs: ['a'] },
    { id: 'a', code: 'return 2', inputs: [] },
    { id: 'c', code: 'return inputs.b + 1', inputs: ['b'], kind: 'synthesis' },
  ]
  const badNodes = [{ id: 'a', code: 'return 1', inputs: ['ghost'] }]

  // ---- direct dispatch: the tool itself must be deterministic and input-driven ----
  const bad = await dispatchTool(ctx, toolName, { query: 'bad plan', strategies, nodes: badNodes }, 'direct-bad')
  assert.equal(bad.isError, true, 'a compile-invalid plan must fail the tool call')
  assert.match(
    failureText(bad),
    /ghost/,
    'the tool failure must name the unknown dependency and ask for plan regeneration',
  )
  assert.equal(toolValue(bad), undefined, 'a failed tool call must not return a success value')

  const first = await dispatchTool(ctx, toolName, { query: 'first plan', strategies, nodes: goodNodes }, 'direct-one')
  assert.equal(first.isError, false, `valid plan must succeed: ${failureText(first)}`)
  const firstValue = toolValue(first)
  assert.ok(firstValue && typeof firstValue === 'object', `${toolName} must return a JSON object`)
  assert.ok(typeof firstValue.runId === 'string' && firstValue.runId.length > 0, 'result must expose the service runId')
  assert.deepEqual(firstValue.order, ['a', 'b', 'c'], 'tool result must publish dependency order')
  assert.deepEqual(firstValue.results, { a: 2, b: 6, c: 7 }, 'tool must execute supplied node code with inputs')
  assert.equal(firstValue.strategy.index, 2, 'tool must select the highest-scoring supplied strategy')
  assert.ok(
    Math.abs(firstValue.strategy.score - 0.9) <= 1e-9,
    `tool must publish the weighted winning score (got ${firstValue.strategy.score})`,
  )

  const firstRun = orchestrator.getRun(firstValue.runId)
  assert.ok(firstRun, 'the tool runId must resolve in the same installed service')
  assert.equal(firstRun.status, 'completed', 'the tool run must be completed in the service')
  assert.deepEqual(firstRun.order, ['a', 'b', 'c'], 'service trace order must match the tool result')
  assert.equal(
    firstRun.trace.filter((entry) => entry.phase === 'node-ok').length,
    3,
    'the service trace must record every tool-executed node',
  )

  const secondNodes = [
    { id: 'b', code: 'return inputs.a * 3', inputs: ['a'] },
    { id: 'a', code: 'return 5', inputs: [] },
    { id: 'c', code: 'return inputs.b + 1', inputs: ['b'], kind: 'synthesis' },
  ]
  const second = await dispatchTool(ctx, toolName, { query: 'second plan', strategies, nodes: secondNodes }, 'direct-two')
  assert.equal(second.isError, false, `valid plan must succeed: ${failureText(second)}`)
  const secondValue = toolValue(second)
  assert.deepEqual(
    secondValue.results,
    { a: 5, b: 15, c: 16 },
    'changing node code must change the executed result (not a cached/echoed value)',
  )

  // ---- real native Agent turn: plugin feedback drives the next model step ----
  const finalText = 'ESCARGOT orchestration completed.'
  const responseOne = { tool: toolName, arguments: { query: 'turn plan one', strategies, nodes: badNodes } }
  const responseTwo = { tool: toolName, arguments: { query: 'turn plan two', strategies, nodes: goodNodes } }
  let turnRunId
  const { requests, events } = await runTask({
    prompt: 'Compile and execute a small ESCARGOT plan.',
    responses: [responseOne, responseTwo, finalText],
    after(agent, task) {
      assert.ok(agent && agent.session, 'runTask must complete a real native Agent turn')
      assert.ok(Array.isArray(task.requests) && task.requests.length >= 1, 'the native loop must issue model requests')
    },
  })

  assert.equal(
    requests.length,
    3,
    'exactly one model request per scripted response: the tool must not perform hidden model calls',
  )
  const firstRequestTools = (requests[0].tools || []).map((tool) => tool.name)
  assert.ok(
    firstRequestTools.includes(toolName),
    `the native Agent must see ${toolName}; request tools: ${firstRequestTools.join(', ')}`,
  )
  const firstRequestText = (requests[0].messages || []).map((message) => textOf(message.content)).join('\n')
  assert.ok(
    firstRequestText.includes('Compile and execute a small ESCARGOT plan.'),
    'the original user prompt must reach the model request',
  )

  const calls = events.filter((event) => event.type === 'tool/call')
  assert.equal(calls.length, 2, 'the native loop must execute exactly the two scripted tool calls')
  assert.deepEqual(
    calls.map((event) => event.data.name),
    [toolName, toolName],
    'both tool calls must target the ESCARGOT tool',
  )
  assert.deepEqual(
    toolArguments(calls[0].data),
    { query: 'turn plan one', strategies, nodes: badNodes },
    'the model-supplied arguments must reach the tool unchanged',
  )
  const results = events.filter((event) => event.type === 'tool/result')
  assert.equal(results.length, 2, 'both tool calls must produce results')
  assert.equal(results[0].data.message.isError, true, 'the compile-invalid plan must fail inside the turn')
  assert.equal(results[1].data.message.isError, false, 'the regenerated plan must succeed inside the turn')

  // The first compile failure must be model-visible in the very next request;
  // this is the plugin decision that drives the second model step.
  const secondRequestToolMessages = (requests[1].messages || []).filter((message) => message.role === 'tool')
  assert.equal(secondRequestToolMessages.length, 1, 'the failed tool result must feed back as one tool message')
  const feedbackText = textOf(secondRequestToolMessages[0].content)
  assert.match(feedbackText, /ghost/, 'the compile defect reported by the plugin must be visible to the model')
  assert.match(
    feedbackText,
    /(compile|plan|regenerat|retry|invalid)/i,
    'the tool failure must explain that the plan must be revised/regenerated',
  )

  // The successful result must expose the execution decision to the next request.
  const thirdRequestToolMessages = (requests[2].messages || []).filter((message) => message.role === 'tool')
  assert.ok(thirdRequestToolMessages.length >= 1, 'the successful tool result must feed the final model request')
  const successText = textOf(thirdRequestToolMessages[thirdRequestToolMessages.length - 1].content)
  let successValue = parseJsonObject(successText)
  if (successValue === undefined) {
    // Some hosts render tool content as structured blocks; fall back to the
    // durable event payload, which carries the canonical result.
    const last = results[results.length - 1].data.message
    successValue =
      last.value && typeof last.value === 'object'
        ? last.value
        : parseJsonObject(last.value) || parseJsonObject(textOf(last.content))
  }
  assert.ok(successValue && typeof successValue === 'object', 'the final request must carry the tool result value')
  assert.deepEqual(
    successValue.order,
    ['a', 'b', 'c'],
    'the turn result must publish the dependency order actually executed',
  )
  assert.deepEqual(successValue.results, { a: 2, b: 6, c: 7 }, 'the turn must execute the supplied nodes')
  assert.equal(successValue.strategy.index, 2, 'the turn must use the highest-scoring supplied strategy')
  turnRunId = successValue.runId
  assert.ok(typeof turnRunId === 'string', 'the turn result must expose the service runId')

  const turnRun = orchestrator.getRun(turnRunId)
  assert.ok(turnRun, 'the run created inside the Agent turn must be visible in the installed service')
  assert.equal(turnRun.status, 'completed', 'the Agent-driven run must complete')
  assert.deepEqual(turnRun.order, ['a', 'b', 'c'], 'the Agent-driven run must execute in dependency order')

  const assistant = events.filter(
    (event) => event.type === 'assistant/message' && textOf(event.data && event.data.message && event.data.message.content),
  )
  const lastAssistant = assistant[assistant.length - 1]
  assert.ok(lastAssistant, 'the native Agent must produce a final assistant message')
  assert.equal(
    textOf(lastAssistant.data.message.content),
    finalText,
    'the loop must finish with the scripted final answer',
  )
}