// LOCKED: false
// Independent host acceptance for the HypoEvolve generational GA supervisor
// (harness.role = orchestration). Behaviour is exercised only through the service
// the installed plugin publishes on the real DSH context; the installed self-test
// is not imported and no fake host / fake ctx is constructed.
//
// Frozen-scope note (repair-59): this revision preserves every behaviour assertion
// of the repair-30 draft and fixes only (a) the empty-operator observer, which did
// not record the mutation calls it asserted, and (b) the integration temp-file
// location, which wrote into the repository working directory. See review.json.

import { mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve, sep, isAbsolute } from 'node:path'

const SERVICE = 'hypoevolveOrchestrator'
const OPERATOR_NAMES = ['combination', 'inspiration', 'drug-substitution', 'out-of-box', 'carryover']

function serviceOf(ctx, assert) {
  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', 'the real host must publish ' + SERVICE)
  assert.equal(svc.name, SERVICE, 'service must keep its unique prefix')
  for (const method of ['search', 'bradleyTerryFit', 'tournamentSelect', 'topMu', 'runGeneration', 'createSeededRng']) {
    assert.equal(typeof svc[method], 'function', SERVICE + '.' + method + ' must be callable')
  }
  assert.ok(svc.defaults && typeof svc.defaults === 'object', 'service must expose its defaults')
  return svc
}

// Deterministic operators that record every control-flow decision so acceptance
// can check what Algorithm 1 actually did. The plugin never sees these records;
// they are the observer of its real operator calls.
function makeOperators(log, options = {}) {
  let crossoverCount = 0
  let mutationCount = 0
  const qualityOf = (candidate) => (typeof candidate.quality === 'number' ? candidate.quality : 0)
  const tag = options.tag ? options.tag + '<-' : ''
  return {
    crossover(p1, p2) {
      crossoverCount += 1
      log.crossover.push({ a: p1.id, b: p2.id })
      const operator = crossoverCount % 2 === 1 ? 'combination' : 'inspiration'
      return {
        id: 'cross-' + crossoverCount,
        parents: [p1.id, p2.id],
        operator,
        title: tag + p1.title + '+' + p2.title,
        quality: options.quality ?? Math.max(qualityOf(p1), qualityOf(p2)),
      }
    },
    mutation(parent) {
      mutationCount += 1
      log.mutation.push({ base: parent.id })
      const operator = mutationCount % 2 === 1 ? 'out-of-box' : 'drug-substitution'
      return {
        id: 'mut-' + mutationCount,
        parents: [parent.id],
        operator,
        title: tag + 'mut(' + parent.title + ')',
        quality: options.quality ?? qualityOf(parent),
      }
    },
  }
}

function makeScore(log) {
  return function score(pool) {
    log.pools.push(pool.map((c) => ({ id: c.id, quality: c.quality })))
    return new Map(pool.map((c) => [c.id, typeof c.quality === 'number' ? c.quality : 0]))
  }
}

function fixedInitial(titles, qualities, calls) {
  return function initialize(goal, mu) {
    if (calls) calls.push({ goal, mu })
    return titles.map((title, index) => ({
      id: 'init-' + title,
      title,
      quality: qualities[index],
    }))
  }
}

function collectBlockText(block, out) {
  if (typeof block === 'string') {
    out.push(block)
    return
  }
  if (!block || typeof block !== 'object') return
  if (typeof block.text === 'string') out.push(block.text)
  if (typeof block.content === 'string') out.push(block.content)
  else if (Array.isArray(block.content)) for (const inner of block.content) collectBlockText(inner, out)
}

// Only read text blocks of the selected request's messages[].content.
function messagesText(messages) {
  const out = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = message && message.content
    if (typeof content === 'string') out.push(content)
    else if (Array.isArray(content)) for (const block of content) collectBlockText(block, out)
  }
  return out.join('\n')
}

// Text actually carried by a recorded session event (message body, tool arguments, tool result).
function eventText(event) {
  const parts = []
  collectBlockText(event?.data?.content, parts)
  collectBlockText(event?.data?.message?.content, parts)
  if (event?.data?.arguments !== undefined) {
    parts.push(typeof event.data.arguments === 'string' ? event.data.arguments : JSON.stringify(event.data.arguments))
  }
  return parts.join('\n')
}

// Split BEFORE normalising: evidence lines are counted per line of one request body.
function linesOf(text) {
  return String(text).split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration', 'this entry must be checked in the orchestration slot')
  const svc = serviceOf(ctx, assert)

  // --- 0. Configured defaults actually drive the search horizon / sizes ---
  const defaults = svc.defaults
  assert.ok(Number.isInteger(defaults.mu) && defaults.mu >= 1, 'mu default must be a positive integer')
  assert.ok(Number.isInteger(defaults.lambda) && defaults.lambda >= 1, 'lambda default must be a positive integer')
  assert.ok(Number.isInteger(defaults.generations) && defaults.generations >= 1, 'generations default must be >= 1')
  assert.ok(defaults.pc >= 0 && defaults.pc <= 1, 'pc default must be in [0,1]')
  assert.ok(defaults.pm >= 0 && defaults.pm <= 1, 'pm default must be in [0,1]')

  const logDefaults = { crossover: [], mutation: [], pools: [] }
  const defaultsResult = await svc.search({
    goal: 'defaults-check',
    rng: svc.createSeededRng(1),
    initialize: (goal, mu) => Array.from({ length: mu }, (_, i) => ({
      id: 'def-' + i,
      title: 'def-' + i,
      quality: 100 - i,
    })),
    operators: makeOperators(logDefaults, { quality: 0 }),
    score: makeScore(logDefaults),
  })
  assert.equal(defaultsResult.population.length, defaults.mu, 'search must retain exactly mu candidates')
  assert.equal(defaultsResult.history.length, defaults.generations + 1, 'search must run exactly G generations')
  assert.equal(logDefaults.pools[0].length, defaults.mu, 'initial pool is P0')
  assert.equal(logDefaults.pools[1].length, defaults.mu + defaults.lambda, 'generation pool is Pt-1 + Ot')
  assert.equal(defaultsResult.best.fitness, Math.max(...defaultsResult.population.map((c) => c.fitness)),
    'returned best must be the highest-fitness member of the final population')

  // --- 1. Full search: G generations, top-mu replacement, joint pool ---
  const initCalls = []
  const logSearch = { crossover: [], mutation: [], pools: [] }
  const searchResult = await svc.search({
    goal: 'acceptance-goal',
    mu: 3,
    lambda: 3,
    generations: 2,
    pc: 0.6,
    pm: 0.15,
    rng: svc.createSeededRng(20261123),
    initialize: fixedInitial(['alpha', 'beta', 'gamma'], [50, 40, 30], initCalls),
    // Offspring are deliberately worse: the joint (mu+lambda) truncation must
    // keep the parents and let the best initial candidate win.
    operators: makeOperators(logSearch, { quality: -1 }),
    score: makeScore(logSearch),
  })
  assert.deepEqual(initCalls, [{ goal: 'acceptance-goal', mu: 3 }], 'initialize receives the goal and mu')
  assert.equal(searchResult.history.length, 3, 'G=2 gives generation 0..2')
  assert.ok(searchResult.history.every((entry, index) => entry.generation === index))
  assert.equal(searchResult.population.length, 3, 'top-mu keeps mu candidates')
  assert.deepEqual(searchResult.population.map((c) => c.id).sort(), ['init-alpha', 'init-beta', 'init-gamma'],
    'parents must stay eligible and worse offspring must be truncated')
  assert.equal(searchResult.best.id, 'init-alpha', 'highest-fitness candidate must be returned')
  assert.equal(searchResult.best.fitness, 50)
  assert.equal(logSearch.pools.length, 3, 'score must run once initially and once per generation')
  assert.equal(logSearch.pools[0].length, 3)
  assert.equal(logSearch.pools[1].length, 6, 'Qt must pool mu parents with lambda offspring')
  assert.equal(logSearch.pools[2].length, 6)
  assert.ok(logSearch.crossover.length + logSearch.mutation.length > 0, 'variation operators must be invoked')

  // --- 2. Crossover gate pc=1, pm=0: crossover-only offspring ---
  const pop = [
    { id: 'p1', title: 'p1', fitness: 30 },
    { id: 'p2', title: 'p2', fitness: 20 },
    { id: 'p3', title: 'p3', fitness: 10 },
  ]
  const logCross = { crossover: [], mutation: [], pools: [] }
  const crossRun = svc.runGeneration(pop, 2, 1, 0,
    makeOperators(logCross, { quality: 5 }), makeScore(logCross), svc.createSeededRng(5), { mu: 3, generation: 2 })
  assert.equal(logCross.crossover.length, 2, 'pc=1 must crossover every offspring')
  assert.equal(logCross.mutation.length, 0, 'pm=0 after a successful crossover must skip mutation')
  assert.equal(crossRun.offspring.length, 2)
  assert.equal(crossRun.pool.length, 5, 'Qt = 3 parents + 2 offspring')
  assert.ok(crossRun.offspring.every((o) => o.operator === 'combination' || o.operator === 'inspiration'))
  assert.ok(crossRun.offspring.every((o) => Array.isArray(o.parents) && o.parents.length === 2))
  assert.ok(crossRun.offspring.every((o) => o.generation === 2))
  assert.ok(logCross.crossover.every((pair) => pair.a !== pair.b), 'the second parent must differ from the first')

  // --- 3. Crossover/mutation gates pc=0, pm=0: mutation forced when skipped ---
  const logMut = { crossover: [], mutation: [], pools: [] }
  const mutRun = svc.runGeneration(pop, 2, 0, 0,
    makeOperators(logMut, { quality: 5 }), makeScore(logMut), svc.createSeededRng(6), { mu: 3, generation: 1 })
  assert.equal(logMut.crossover.length, 0, 'pc=0 must skip crossover')
  assert.equal(logMut.mutation.length, 2, 'mutation is forced when crossover was skipped')
  assert.ok(mutRun.offspring.every((o) => o.parents.length === 1))
  assert.ok(mutRun.offspring.every((o) => o.operator === 'out-of-box' || o.operator === 'drug-substitution'))

  // --- 4. pc=1, pm=1: mutation acts on the crossover output ---
  const logBoth = { crossover: [], mutation: [], pools: [] }
  const bothRun = svc.runGeneration(pop, 3, 1, 1,
    makeOperators(logBoth, { quality: 5 }), makeScore(logBoth), svc.createSeededRng(7), { mu: 3, generation: 3 })
  assert.equal(logBoth.crossover.length, 3)
  assert.equal(logBoth.mutation.length, 3, 'pm=1 must mutate every crossover result')
  assert.deepEqual(logBoth.mutation.map((m) => m.base), logBoth.crossover.map((_, i) => 'cross-' + (i + 1)),
    'mutation must receive the crossover offspring as its base')
  assert.ok(bothRun.offspring.every((o) => o.operator === 'out-of-box' || o.operator === 'drug-substitution'))
  assert.ok(bothRun.offspring.every((o) => OPERATOR_NAMES.includes(o.operator)))

  // --- 5. Empty operator return falls back to an unchanged parent copy ---
  // The observer is part of the operators, as in every other case, so the recorded
  // mutation calls are the same calls that produced the carryover records.
  const logEmpty = { crossover: [], mutation: [], pools: [] }
  const nullOperators = {
    crossover() {
      logEmpty.crossover.push({})
      return null
    },
    mutation(parent) {
      logEmpty.mutation.push({ base: parent.id })
      return null
    },
  }
  const fallbackRun = svc.runGeneration(pop, 2, 0, 0, nullOperators, makeScore(logEmpty),
    svc.createSeededRng(8), { mu: 3, generation: 1 })
  assert.equal(logEmpty.crossover.length, 0, 'pc=0 must not attempt crossover')
  assert.equal(logEmpty.mutation.length, 2, 'mutation is still attempted when crossover is skipped')
  assert.equal(fallbackRun.offspring.length, 2, 'offspring count must be preserved')
  assert.deepEqual(fallbackRun.offspring.map((o) => o.parents[0]), logEmpty.mutation.map((m) => m.base),
    'each recorded mutation call must be the parent of one carryover offspring')
  for (const offspring of fallbackRun.offspring) {
    assert.equal(offspring.operator, 'carryover')
    assert.equal(offspring.parents.length, 1)
    const parent = pop.find((c) => c.id === offspring.parents[0])
    assert.ok(parent, 'carryover must record an existing parent id')
    assert.equal(offspring.title, parent.title, 'carryover must keep the parent text')
    assert.notEqual(offspring.id, parent.id, 'carryover still receives a distinct identity')
  }
  assert.equal(fallbackRun.pool.length, 5, 'unchanged copies are pooled next to their parents')
  assert.equal(new Set(fallbackRun.pool.map((c) => c.id)).size, 5, 'pool keeps distinct identities')
  assert.equal(logEmpty.pools.length, 1, 'each generation scores its joint pool exactly once')

  // --- 6. Bradley-Terry initial anchoring: mean 50, spread 60 ---
  const btIds = ['h1', 'h2', 'h3', 'h4']
  const btComparisons = [
    { a: 'h1', b: 'h2', outcome: 'a' },
    { a: 'h1', b: 'h3', outcome: 'a' },
    { a: 'h1', b: 'h4', outcome: 'a' },
    { a: 'h2', b: 'h3', outcome: 'a' },
    { a: 'h2', b: 'h4', outcome: 'a' },
    { a: 'h3', b: 'h4', outcome: 'a' },
  ]
  const fitInitial = svc.bradleyTerryFit(btIds, btComparisons)
  const initialValues = btIds.map((id) => fitInitial.fitness.get(id))
  const initialMean = initialValues.reduce((sum, value) => sum + value, 0) / initialValues.length
  const initialSpread = Math.max(...initialValues) - Math.min(...initialValues)
  assert.ok(Math.abs(initialMean - 50) < 1e-6, 'initial fitness mean must be 50, got ' + initialMean)
  assert.ok(Math.abs(initialSpread - 60) < 1e-6, 'initial fitness spread must be 60, got ' + initialSpread)
  assert.ok(fitInitial.fitness.get('h1') > fitInitial.fitness.get('h4'), 'pairwise outcomes must order fitness')
  assert.ok(fitInitial.multiplier > 0)

  // --- 7. Later fit keeps the multiplier and only shifts the offset ---
  const previous = new Map([
    ['h1', fitInitial.fitness.get('h1')],
    ['h2', fitInitial.fitness.get('h2')],
  ])
  const anchored = svc.bradleyTerryFit(['h1', 'h2', 'h9'], [
    { a: 'h2', b: 'h1', outcome: 'a' },
    { a: 'h2', b: 'h9', outcome: 'a' },
    { a: 'h9', b: 'h1', outcome: 'a' },
  ], { anchor: { a: fitInitial.multiplier, previousFitness: previous } })
  assert.ok(Math.abs(anchored.multiplier - fitInitial.multiplier) < 1e-12,
    'later fitting must retain the initial multiplier')
  const shifts = ['h1', 'h2'].map((id) => anchored.fitness.get(id) - previous.get(id))
  const meanShift = shifts.reduce((sum, value) => sum + value, 0) / shifts.length
  assert.ok(Math.abs(meanShift) < 1e-6, 'later offset must center surviving candidates on their previous scores')
  const unanchored = svc.bradleyTerryFit(['h1', 'h2', 'h9'], [
    { a: 'h2', b: 'h1', outcome: 'a' },
    { a: 'h2', b: 'h9', outcome: 'a' },
    { a: 'h9', b: 'h1', outcome: 'a' },
  ])
  const unanchoredValues = ['h1', 'h2', 'h9'].map((id) => unanchored.fitness.get(id))
  assert.ok(Math.abs(unanchoredValues.reduce((sum, value) => sum + value, 0) / 3 - 50) < 1e-6,
    'an unanchored fit re-centers at 50, so the anchored path must be active')

  // --- 8. Size-2 tournament: fitness-guided, weakest can never win ---
  const tournamentPool = [
    { id: 'strong', fitness: 9 },
    { id: 'middle', fitness: 5 },
    { id: 'weak', fitness: 1 },
  ]
  let weakWins = 0
  let strongWins = 0
  for (let seed = 1; seed <= 40; seed++) {
    const rng = svc.createSeededRng(seed)
    for (let draw = 0; draw < 5; draw++) {
      const winner = svc.tournamentSelect(tournamentPool, 2, rng)
      assert.ok([1, 5, 9].includes(winner.fitness), 'winner must be a sampled candidate')
      if (winner.id === 'weak') weakWins += 1
      if (winner.id === 'strong') strongWins += 1
    }
  }
  assert.equal(weakWins, 0, 'the weakest candidate cannot win a size-2 tournament')
  assert.ok(strongWins > 0, 'the strongest candidate must reproduce')

  // --- 9. Injected rng drives parent sampling deterministically ---
  const rngRun = async (rng) => {
    const log = { crossover: [], mutation: [], pools: [] }
    await svc.search({
      goal: 'rng-check',
      mu: 3,
      lambda: 4,
      generations: 1,
      pc: 1,
      pm: 0.15,
      rng,
      initialize: fixedInitial(['r1', 'r2', 'r3'], [50, 40, 30]),
      operators: makeOperators(log, { quality: 0 }),
      score: makeScore(log),
    })
    return log
  }
  const rngLow = await rngRun(() => 0)
  const rngHigh = await rngRun(() => 0.99)
  // A constant rng samples the same two slots for both tournaments of a
  // generation, and tournamentSelect returns the fittest of its sampled pair,
  // so both parents carry the same id; the resample loop exhausts and no
  // crossover can be formed, which forces mutation on the sampled parent.
  assert.equal(rngLow.crossover.length, 0, 'a constant rng cannot yield two different tournament winners')
  assert.equal(rngHigh.crossover.length, 0)
  assert.equal(rngLow.mutation.length, 4, 'with no crossover possible, every offspring must still be mutated')
  assert.equal(rngHigh.mutation.length, 4)
  // The parent that mutates still follows the injected rng: u=0 keeps the
  // fittest candidate of the first two slots, u=0.99 keeps the fittest of the
  // last two slots.
  assert.deepEqual(rngLow.mutation.map((m) => m.base), ['init-r1', 'init-r1', 'init-r1', 'init-r1'],
    'the parent drawn from the injected rng must be the one that mutates')
  assert.deepEqual(rngHigh.mutation.map((m) => m.base), ['init-r2', 'init-r2', 'init-r2', 'init-r2'])
  assert.notEqual(JSON.stringify(rngLow.mutation), JSON.stringify(rngHigh.mutation),
    'changing the injected rng must change which parent is sampled')

  // --- 10. Invalid inputs are rejected (negative cases) ---
  await assert.rejects(async () => svc.search({}), TypeError)
  await assert.rejects(async () => svc.search({ goal: 'g', initialize: () => [], score: () => new Map() }), /non-empty/)
  assert.throws(() => svc.bradleyTerryFit(['a', 'b'], [{ a: 'a', b: 'b', outcome: 'x' }]), /invalid outcome/)
  assert.throws(() => svc.bradleyTerryFit(['a', 'b'], [{ a: 'a', b: 'z', outcome: 'a' }]), /unknown id/)
  assert.throws(() => svc.bradleyTerryFit(['a', 'a'], []), /duplicate/)
  assert.throws(() => svc.tournamentSelect([{ id: 'a', fitness: 1 }], 2, svc.createSeededRng(1)), RangeError)
  assert.throws(() => svc.topMu([{ id: 'a', fitness: 1 }], 0), RangeError)
}

// ---------------------------------------------------------------------------
// Integration: the GA decision is produced by the real installed service inside
// a real DSH Agent turn. The decision is written to an exclusive temporary
// subdirectory of the agent session workspace, the real native bash tool reads
// it, and the model-visible request must carry the decision back. Two turns with
// different GA inputs must produce different selections and lineages.
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration', 'integration runs in the orchestration slot')
  assert.equal(typeof runTask, 'function', 'the host must provide runTask')
  const svc = serviceOf(ctx, assert)

  // Real service call outside the model turn: top-mu rank a two-candidate pool.
  const ranked = svc.topMu([{ id: 'low', fitness: 1 }, { id: 'high', fitness: 2 }], 1)
  assert.equal(ranked.length, 1)
  assert.equal(ranked[0].id, 'high')

  const turns = []
  const createdDirs = []

  const runTurn = async (phase, tag, quality, seed) => {
    // Relative path from the agent session workspace to an exclusive scratch
    // subdirectory, so the native bash call resolves inside the real session cwd
    // without writing anything into the workspace root.
    const subdir = '.hypoevolve-accept-' + process.pid + '-' + phase
    const relativePath = subdir + '/hypoevolve-selection-' + phase + '.txt'
    const prepared = {}

    const result = await runTask({
      prompt: 'Use the bash tool to read the orchestrator decision file ' + relativePath
        + ' and report the selected hypothesis title, fitness, parents and operator.',
      responses: [
        {
          tool: 'bash',
          arguments: {
            description: 'Read the orchestrator decision file',
            command: 'cat "' + relativePath + '"',
          },
        },
        'The orchestrator decision has been read and reported.',
      ],
      before: async (agent) => {
        const cwd = agent?.session?.header?.cwd
        assert.ok(typeof cwd === 'string' && cwd.length > 0, 'the real agent session must expose its cwd')

        // Real tool definitions of the running profile: the deterministic tool
        // call below must match the native bash parameter contract.
        const definitions = await ctx.tools.definitions(agent)
        const tools = Array.isArray(definitions)
          ? definitions
          : Array.isArray(definitions?.tools)
            ? definitions.tools
            : Object.values(definitions ?? {})
        const bash = tools.find((d) => d && d.name === 'bash')
        assert.ok(bash, 'the real profile must expose the native bash tool')
        const schema = bash.parameters ?? bash.input_schema ?? bash.inputSchema
        assert.ok(schema && typeof schema === 'object', 'the bash tool must publish a JSON Schema')
        assert.ok(schema.properties && typeof schema.properties === 'object', 'bash parameters must live in properties')
        assert.ok(schema.properties.command && schema.properties.command.type === 'string', 'bash command must be a string')
        assert.ok(schema.properties.description && schema.properties.description.type === 'string',
          'bash description must be a string')
        assert.ok(Array.isArray(schema.required), 'bash schema must declare a top-level required array')
        assert.ok(schema.required.includes('command') && schema.required.includes('description'),
          'bash must require command and description')

        // Real GA service call: one generation over mu=3 parents, all offspring
        // better than any parent, so the retained population is offspring and the
        // decision carries real lineage (parents + operator).
        const initCalls = []
        const log = { crossover: [], mutation: [], pools: [] }
        const search = await svc.search({
          goal: 'select a hypothesis for the agent task',
          mu: 3,
          lambda: 3,
          generations: 1,
          pc: 0.6,
          pm: 0.15,
          rng: svc.createSeededRng(seed),
          initialize: (goal, mu) => {
            initCalls.push({ goal, mu })
            return ['alpha', 'beta', 'gamma'].slice(0, mu).map((title) => ({
              id: 'cand-' + title + '-p' + phase,
              title,
              quality: title === 'alpha' ? 90 : title === 'beta' ? 60 : 30,
            }))
          },
          operators: makeOperators(log, { quality, tag }),
          score: makeScore(log),
        })

        assert.deepEqual(initCalls, [{ goal: 'select a hypothesis for the agent task', mu: 3 }])
        assert.equal(search.history.length, 2, 'one generation must run')
        assert.equal(search.population.length, 3, 'top-mu population must survive')
        assert.equal(search.best.fitness, quality, 'the retained best must be the joint-pool winner')
        assert.equal(search.best.generation, 1, 'the retained best must be a generation-1 offspring')
        assert.ok(OPERATOR_NAMES.includes(search.best.operator), 'operator provenance must be recorded')
        assert.ok(search.best.operator !== 'carryover', 'the selected offspring must come from a semantic operator')
        assert.ok(Array.isArray(search.best.parents) && search.best.parents.length >= 1,
          'the selected offspring must record its parents')
        assert.ok(search.best.title.includes(tag), 'the selected offspring must carry the generation-1 content')
        assert.equal(log.pools.length, 2)
        assert.equal(log.pools[1].length, 6, 'generation must score parents plus offspring')
        assert.ok(log.crossover.length + log.mutation.length > 0, 'GA operators must actually run')

        const base = resolve(cwd)
        const dir = join(base, subdir)
        assert.ok(isAbsolute(dir) && (dir === base || dir.startsWith(base + sep)),
          'the scratch directory must stay inside the agent workspace')
        mkdirSync(dir, { recursive: true })
        assert.ok(statSync(dir).isDirectory(), 'the scratch directory must exist')
        const filePath = join(base, ...relativePath.split('/'))
        assert.equal(filePath, join(dir, relativePath.split('/').pop()),
          'the decision file must stay inside the exclusive scratch directory')
        assert.ok(isAbsolute(filePath) && filePath.startsWith(dir + sep), 'the decision file path must be absolute')
        const body = [
          'SELECTED=' + search.best.title,
          'FITNESS=' + search.best.fitness.toFixed(6),
          'GEN=' + search.best.generation,
          'OPERATOR=' + search.best.operator,
          'PARENTS=' + search.best.parents.join(','),
          '',
        ].join('\n')
        writeFileSync(filePath, body)
        createdDirs.push(dir)

        prepared.title = search.best.title
        prepared.fitness = search.best.fitness
        prepared.operator = search.best.operator
        prepared.parents = search.best.parents.slice()
        prepared.filePath = filePath
        prepared.relativePath = relativePath
      },
      after: (agent, { requests, events }) => {
        assert.ok(Array.isArray(requests) && requests.length >= 2,
          'the real turn must issue a follow-up request after the bash result')
        const firstRequest = messagesText(requests[0] && requests[0].messages)
        assert.ok(firstRequest.includes(prepared.relativePath),
          'the task input must name the orchestrator decision file')
        assert.equal(linesOf(firstRequest).filter((line) => line.startsWith('SELECTED=')).length, 0,
          'the GA selection must not be hard-coded in the task input')

        const finalRequest = messagesText(requests[requests.length - 1] && requests[requests.length - 1].messages)
        const finalSelected = linesOf(finalRequest).filter((line) => line.startsWith('SELECTED='))
        assert.equal(finalSelected.length, 1,
          'a single request body must carry the GA selection exactly once, got ' + JSON.stringify(finalSelected))
        assert.equal(finalSelected[0], 'SELECTED=' + prepared.title,
          'the model-visible selection must be the hypothesis chosen by the GA service')
        const finalLines = linesOf(finalRequest)
        assert.ok(finalLines.includes('FITNESS=' + prepared.fitness.toFixed(6)),
          'the model-visible text must carry the GA fitness for that hypothesis')
        assert.ok(finalLines.includes('OPERATOR=' + prepared.operator),
          'the model-visible text must carry the operator provenance')
        assert.ok(finalLines.includes('PARENTS=' + prepared.parents.join(',')),
          'the model-visible text must carry the parentage of the selected offspring')

        assert.ok(Array.isArray(events) && events.length > 0, 'the real session must record events')
        const bashCalls = events
          .filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === 'bash')
          .map((event) => {
            let args = event.data.arguments
            if (typeof args === 'string') {
              try {
                args = JSON.parse(args)
              } catch {
                args = {}
              }
            }
            return { callId: event.data.callId, command: args && args.command }
          })
        assert.equal(bashCalls.length, 1, 'the real agent must issue exactly one bash call')
        assert.ok(String(bashCalls[0].command).includes(prepared.relativePath),
          'the executed bash call must read the decision file written by the GA service')
        assert.ok(String(bashCalls[0].command).includes('cat'), 'the executed bash call must read the file, not fabricate it')

        const results = events.filter((event) => event && event.type === 'tool/result'
          && event.data && event.data.message && event.data.message.toolCallId === bashCalls[0].callId)
        assert.equal(results.length, 1, 'the bash call must produce one linked tool result')
        const toolMessage = results[0].data.message
        const toolText = messagesText([toolMessage])
        assert.ok(!toolMessage.isError, 'reading the decision file must not be a tool error')
        assert.ok(!toolText.includes('[exit code:'), 'reading the decision file must exit successfully')
        assert.ok(linesOf(toolText).includes('SELECTED=' + prepared.title),
          'the real tool result must return the GA selection from disk')
        assert.ok(linesOf(toolText).includes('PARENTS=' + prepared.parents.join(',')),
          'the real tool result must return the lineage written by the GA service')

        const realUserMessages = events.filter((event) => {
          if (!event || event.type !== 'user/message' || !event.data || !event.data.content) return false
          const kind = event.data.source?.kind
          return kind !== 'runtime-context'
        })
        assert.ok(realUserMessages.length >= 1,
          'the task must carry a real user message, not only host runtime context')

        turns.push({
          phase,
          title: prepared.title,
          fitness: prepared.fitness,
          parents: prepared.parents,
          operator: prepared.operator,
          requests: requests.length,
          events: events.length,
        })
      },
    })

    assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events),
      'runTask must return the real model requests and session events')
    return result
  }

  try {
    const firstTurn = await runTurn(1, 'gamma', 201, 4242)
    const secondTurn = await runTurn(2, 'alpha', 202, 7777)
    assert.ok(firstTurn && secondTurn, 'both real agent turns must complete')
    assert.equal(turns.length, 2)
    assert.notEqual(turns[0].title, turns[1].title,
      'a different GA input must change the hypothesis the real agent turn acts on')
    assert.notEqual(turns[0].fitness, turns[1].fitness)
    assert.notDeepEqual(turns[0].parents, turns[1].parents,
      'a different GA input must change the recorded lineage, not only the title')
  } finally {
    for (const dir of createdDirs) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // best effort cleanup of the exclusive scratch directory
      }
    }
  }
}