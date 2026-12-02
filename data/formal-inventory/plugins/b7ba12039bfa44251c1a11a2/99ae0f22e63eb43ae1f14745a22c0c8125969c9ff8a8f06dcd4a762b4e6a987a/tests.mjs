// LOCKED: false
// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  apply,
  assessSubgroups,
  dpoObjective,
  ecAttributionWithConsistency,
  ecShapley,
  fitRewardModel,
  normalizeRanking,
  ppoClippedObjective,
  rankingsToPairs,
  scoreReward,
  shapleyAttribution,
  shouldTriggerSubgroup
} from './index.mjs'

const CRITERIA = ['age', 'sofa', 'lactate']
const ADDITIVE_HR = {
  '': 1.0,
  age: 1.1,
  sofa: 1.3,
  lactate: 1.5,
  'age+sofa': 1.4,
  'age+lactate': 1.6,
  'sofa+lactate': 1.8,
  'age+sofa+lactate': 1.9
}
const INTERACTION_HR = {
  '': 0,
  age: 0,
  sofa: 0,
  lactate: 0,
  'age+sofa': 1,
  'age+lactate': 0,
  'sofa+lactate': 0,
  'age+sofa+lactate': 1
}
const SWAPPED_HR = {
  '': 1.0,
  age: 1.3,
  sofa: 1.1,
  lactate: 1.5,
  'age+sofa': 1.4,
  'age+lactate': 1.6,
  'sofa+lactate': 1.8,
  'age+sofa+lactate': 1.9
}
const PAPER_STRATA = [
  {label: 'SOFA<8.0', hr: 1.3849, ciLow: 1.2101, ciHigh: 1.5850, n: 120},
  {label: 'SOFA>=8.0', hr: 0.7280, ciLow: 0.5921, ciHigh: 0.8950, n: 96}
]
const TOL = 1e-9

function near(actual, expected, tolerance = TOL) {
  assert.equal(typeof actual, 'number')
  assert.ok(Number.isFinite(actual), 'expected a finite number, got ' + actual)
  assert.ok(Math.abs(actual - expected) <= tolerance, 'expected ' + expected + ', got ' + actual)
}

function fakeHost() {
  const services = new Map()
  const listeners = []
  const sections = []
  const tools = new Map()
  const ctx = {
    provide(name, value) {
      services.set(name, value)
      return () => services.delete(name)
    },
    reflect: {
      get(name) {
        if (!services.has(name)) throw new Error('missing service ' + name)
        return services.get(name)
      }
    },
    on(name, listener) {
      listeners.push({name, listener})
      return () => {
        const index = listeners.findIndex((entry) => entry.listener === listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    effect(callback) {
      return callback()
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition)
        return () => {
          const index = sections.indexOf(definition)
          if (index >= 0) sections.splice(index, 1)
        }
      },
      async assemble() {
        return {
          sections: sections.map((definition) => ({
            name: definition.name,
            text: typeof definition.text === 'function' ? definition.text({}) : definition.text,
            ...(definition.interpolate !== undefined ? {interpolate: definition.interpolate} : {})
          })),
          contexts: []
        }
      }
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
      get(name) {
        return tools.get(name)
      },
      schemas() {
        return [...tools.values()].map((definition) => ({name: definition.name, description: definition.description, parameters: definition.parameters}))
      }
    },
    sessions: {
      async create() {
        return {
          id: 'fake-session',
          append(type, data) {
            for (const entry of listeners) entry.listener(this, {type, data})
          }
        }
      }
    }
  }
  return {ctx, listeners, sections, tools, services}
}

async function sectionState(ctx) {
  const assembly = await ctx.systemPrompt.assemble({})
  const section = assembly.sections.find((candidate) => candidate.name === 'emulatrx-feedback')
  assert.ok(section, 'prompt section emulatrx-feedback must be registered')
  return {text: section.text, json: JSON.parse(section.text)}
}

test('fitRewardModel recovers an independent linear rating relation', () => {
  const samples = []
  for (const x1 of [-1, 1]) for (const x2 of [-1, 1]) samples.push({features: [x1, x2], rating: 10 + 2 * x1 + 3 * x2})
  const model = fitRewardModel(samples)
  assert.ok(model)
  near(model.weights[0], 2)
  near(model.weights[1], 3)
  near(scoreReward(model, [1, 1]), 15)
  near(scoreReward(model, [-1, -1]), 5)
  assert.equal(fitRewardModel([]), null)
  assert.throws(() => fitRewardModel([{features: [1, 0], rating: 3}, {features: [1], rating: 2}]), /dimension|维度|invalid/i)
})

test('rankings become all pairwise preferences', () => {
  assert.deepEqual(normalizeRanking({order: ['a', 'b', 'c']}), ['a', 'b', 'c'])
  assert.deepEqual(rankingsToPairs({order: ['a', 'b', 'c']}), [
    {preferred: 'a', rejected: 'b'},
    {preferred: 'a', rejected: 'c'},
    {preferred: 'b', rejected: 'c'}
  ])
  assert.deepEqual(normalizeRanking({targets: ['b', 'a', 'c'], scores: [0.2, 0.9, 0.5]}), ['a', 'c', 'b'])
  assert.throws(() => normalizeRanking({order: ['a', 'a']}), /duplicate|重复|invalid/i)
  assert.throws(() => normalizeRanking({order: ['a']}), /2|two|至少|invalid/i)
})

test('PPO clipped objective and gradient follow the min/clip branch', () => {
  const unclipped = ppoClippedObjective({logpNew: 0.05, logpOld: 0, advantage: 2, clipEpsilon: 0.2})
  near(unclipped.ratio, Math.exp(0.05), 1e-12)
  near(unclipped.objective, 2 * Math.exp(0.05))
  near(unclipped.gradLogpNew, 2 * Math.exp(0.05))
  const high = ppoClippedObjective({logpNew: 1, logpOld: 0, advantage: 2, clipEpsilon: 0.2})
  near(high.objective, 2.4)
  near(high.gradLogpNew, 0, 1e-12)
  const low = ppoClippedObjective({logpNew: -1, logpOld: 0, advantage: -2, clipEpsilon: 0.2})
  near(low.objective, -1.6)
  near(low.gradLogpNew, 0, 1e-12)
  const negative = ppoClippedObjective({logpNew: 0.05, logpOld: 0, advantage: -1, clipEpsilon: 0.2})
  near(negative.objective, -Math.exp(0.05))
  near(negative.gradLogpNew, -Math.exp(0.05))
  assert.throws(() => ppoClippedObjective({logpNew: 0, logpOld: 0, advantage: 1, clipEpsilon: 0}), /clipEpsilon|epsilon|invalid|裁剪/i)
  assert.throws(() => ppoClippedObjective({logpNew: 0, logpOld: 0, advantage: NaN, clipEpsilon: 0.2}), /advantage|invalid|数值/i)
})

test('DPO objective exposes margin, log-likelihood, and gradients', () => {
  const result = dpoObjective({logpPreferred: 1, logpRejected: 0, beta: 0.5})
  const sigmoid = 1 / (1 + Math.exp(-0.5))
  near(result.margin, 0.5)
  near(result.sigmoid, sigmoid)
  near(result.logLikelihood, Math.log(sigmoid))
  near(result.gradPreferred, 0.5 * (1 - sigmoid))
  near(result.gradRejected, -0.5 * (1 - sigmoid))
  const zero = dpoObjective({logpPreferred: 0, logpRejected: 0, beta: 1})
  near(zero.logLikelihood, -Math.log(2))
  near(zero.gradPreferred, 0.5)
  near(zero.gradRejected, -0.5)
  assert.throws(() => dpoObjective({logpPreferred: 0, logpRejected: 0, beta: 0}), /beta|invalid|数值/i)
})

test('Shapley attribution satisfies efficiency and deterministic ordering', () => {
  const additive = ecShapley(CRITERIA, ADDITIVE_HR, {permutations: 200, seed: 7})
  near(additive.attribution.age, 0.1)
  near(additive.attribution.sofa, 0.3)
  near(additive.attribution.lactate, 0.5)
  assert.deepEqual(additive.order, ['lactate', 'sofa', 'age'])
  const again = ecShapley(CRITERIA, ADDITIVE_HR, {permutations: 200, seed: 7})
  assert.deepEqual(again.attribution, additive.attribution)
  const interaction = shapleyAttribution(CRITERIA, (subset) => INTERACTION_HR[subset.join('+')], {permutations: 400, seed: 11})
  assert.ok(Math.abs(interaction.attribution.age - 0.5) <= 0.15)
  assert.ok(Math.abs(interaction.attribution.sofa - 0.5) <= 0.15)
  near(interaction.attribution.lactate, 0)
  near(interaction.attribution.age + interaction.attribution.sofa + interaction.attribution.lactate, 1)
  // The guarded entry point repairs a rank-reversing pair-interaction table,
  // while pure flat Shapley keeps the mathematically exact .2/.2/.5 split.
  const swappedGuarded = ecAttributionWithConsistency(CRITERIA, SWAPPED_HR, {permutations: 200, seed: 7})
  near(swappedGuarded.attribution.age, 0.3)
  near(swappedGuarded.attribution.sofa, 0.1)
  near(swappedGuarded.attribution.lactate, 0.5)
  assert.deepEqual(swappedGuarded.order, ['lactate', 'age', 'sofa'])
  const swappedFlat = ecShapley(CRITERIA, SWAPPED_HR, {permutations: 200, seed: 7})
  near(swappedFlat.attribution.age, 0.2)
  near(swappedFlat.attribution.sofa, 0.2)
  near(swappedFlat.attribution.lactate, 0.5)
  const additiveGuarded = ecAttributionWithConsistency(CRITERIA, ADDITIVE_HR, {permutations: 200, seed: 7})
  near(additiveGuarded.attribution.age, 0.1)
  near(additiveGuarded.attribution.sofa, 0.3)
  near(additiveGuarded.attribution.lactate, 0.5)
  const interactionGuarded = ecAttributionWithConsistency(CRITERIA, INTERACTION_HR, {permutations: 400, seed: 11})
  near(interactionGuarded.attribution.age, 0.5)
  near(interactionGuarded.attribution.sofa, 0.5)
  near(interactionGuarded.attribution.lactate, 0)
  assert.throws(() => ecShapley(CRITERIA, {'': 1, age: 1.1}, {}), /subset|missing|age\+sofa|完整|invalid/i)
})

test('subgroup analysis is gated on a non-significant overall effect', () => {
  assert.equal(shouldTriggerSubgroup({ciLow: 0.9, ciHigh: 1.18}), true)
  assert.equal(shouldTriggerSubgroup({ciLow: 1.4, ciHigh: 2.2}), false)
  const triggered = assessSubgroups({hr: 1.03, ciLow: 0.90, ciHigh: 1.18, effectModifier: 'SOFA', cutpoint: 8.0, strata: PAPER_STRATA})
  assert.equal(triggered.trigger, true)
  assert.equal(triggered.executed, true)
  assert.equal(triggered.strata.length, 2)
  assert.equal(triggered.anySignificant, true)
  assert.equal(triggered.strata[0].significant, true)
  const skipped = assessSubgroups({hr: 1.8, ciLow: 1.4, ciHigh: 2.2, effectModifier: 'SOFA', cutpoint: 8.0})
  assert.equal(skipped.trigger, false)
  assert.equal(skipped.executed, false)
  assert.equal(skipped.strata, undefined)
  assert.match(skipped.reason, /显著|significant/i)
  assert.throws(() => assessSubgroups({hr: 1.03, ciLow: 0.90, ciHigh: 1.18, effectModifier: 'SOFA', cutpoint: 8.0}), /strata|分层|invalid|子组/i)
  assert.throws(() => assessSubgroups({hr: 1.2, ciLow: 1.5, ciHigh: 0.8, effectModifier: 'SOFA', cutpoint: 8.0, strata: PAPER_STRATA}), /ciLow|区间|invalid|置信/i)
})

test('apply wires the service, dynamic prompt section, tool, and session events', async () => {
  const app = fakeHost()
  await apply(app.ctx)
  const svc = app.ctx.reflect.get('emulatrxFeedbackLoop')
  for (const method of ['addRating', 'addRanking', 'preferencePairs', 'rewardModel', 'ppoObjective', 'dpoObjective', 'ecAttribution', 'assessSubgroups', 'snapshot']) {
    assert.equal(typeof svc[method], 'function', 'missing service method ' + method)
  }
  const initial = await sectionState(app.ctx)
  assert.deepEqual(initial.json, {ratings: [], preferencePairs: [], rewardModel: null, ecAttribution: null, ecOrder: null, subgroup: null})
  const declaration = app.ctx.tools.get('emulatrx_feedback')
  assert.ok(declaration)
  assert.deepEqual(declaration.parameters.required, ['action'])
  assert.deepEqual(declaration.parameters.properties.action.enum, ['policy', 'subgroup'])

  const session = await app.ctx.sessions.create()
  await session.append('step/start', {})
  svc.addRanking({order: ['protocol-A', 'protocol-B', 'protocol-C']})
  svc.addRating({targetId: 'protocol-A', features: [1, 0], rating: 5})
  svc.addRating({targetId: 'protocol-B', features: [0, 1], rating: 2})
  const model = svc.rewardModel()
  assert.ok(model.scores['protocol-A'] - model.scores['protocol-B'] > 1)
  assert.equal(svc.preferencePairs().length, 3)

  const ppo = await declaration.execute({action: 'policy', policy: {logpNew: 0.05, logpOld: 0, advantage: 2, clipEpsilon: 0.2}})
  assert.equal(ppo.method, 'ppo')
  near(ppo.objective, 2 * Math.exp(0.05))
  const dpo = await declaration.execute({action: 'policy', policy: {logpPreferred: 1, logpRejected: 0, beta: 0.5}})
  assert.equal(dpo.method, 'dpo')
  near(dpo.margin, 0.5)
  const subgroup = await declaration.execute({action: 'subgroup', subgroup: {hr: 1.03, ciLow: 0.90, ciHigh: 1.18, effectModifier: 'SOFA', cutpoint: 10.0, strata: PAPER_STRATA}})
  assert.equal(subgroup.trigger, true)
  assert.equal(subgroup.anySignificant, true)

  const filled = await sectionState(app.ctx)
  assert.equal(filled.json.ratings.length, 2)
  assert.equal(filled.json.preferencePairs.length, 3)
  assert.ok(filled.json.rewardModel)
  assert.equal(filled.json.ecAttribution, null) // ecAttribution is still null until the service is called
  assert.equal(filled.json.subgroup.cutpoint, 10.0)
  const snapshot = svc.snapshot()
  assert.ok(snapshot.counters.events >= 1)
  assert.ok(snapshot.recentEvents.some((event) => event.sessionId === session.id))
  assert.equal(snapshot.counters.ratings, 2)
  assert.equal(snapshot.counters.rankings, 1)
})

test('service validates and keeps the last subgroup decision on rejection', async () => {
  const app = fakeHost()
  await apply(app.ctx)
  const svc = app.ctx.reflect.get('emulatrxFeedbackLoop')
  const accepted = svc.assessSubgroups({hr: 1.03, ciLow: 0.90, ciHigh: 1.18, effectModifier: 'SOFA', cutpoint: 8.0, strata: PAPER_STRATA})
  assert.equal(accepted.executed, true)
  assert.throws(() => svc.assessSubgroups({hr: 1.03, ciLow: 0.90, ciHigh: 1.18, effectModifier: 'SOFA', cutpoint: 10.0}), /strata|分层|invalid|子组/i)
  const state = await sectionState(app.ctx)
  assert.equal(state.json.subgroup.cutpoint, 8.0)
  assert.equal(state.json.subgroup.executed, true)
  svc.addRating({targetId: 'runtime-two-dimensional', features: [1, 0], rating: 3})
  let inconsistent = false
  try {
    svc.addRating({targetId: 'runtime-mismatch', features: [1, 0, 0], rating: 3})
  } catch {
    inconsistent = true
  }
  assert.equal(inconsistent, true)
  assert.equal(svc.rewardModel().weights.length, 2)
  assert.equal(svc.preferencePairs().length, 0)
})

/** Reusable native-contract check; role/entryId are asserted only when supplied. */
export async function runtimeCheck(ctx, assertion, options = {}) {
  const {entryId, role} = options || {}
  if (role !== undefined) assertion.equal(role, 'evaluationFeedback', 'runtimeCheck applies to evaluationFeedback')
  if (entryId !== undefined) assertion.equal(typeof entryId, 'string', 'entryId must be a string when supplied')
  assertion.ok(ctx && typeof ctx.reflect.get === 'function', 'runtimeCheck needs a real DSH context')
  const svc = ctx.reflect.get('emulatrxFeedbackLoop')
  assertion.ok(svc && typeof svc === 'object', 'service emulatrxFeedbackLoop must be registered')
  for (const method of ['addRating', 'addRanking', 'preferencePairs', 'rewardModel', 'ppoObjective', 'dpoObjective', 'ecAttribution', 'assessSubgroups', 'snapshot']) {
    assertion.equal(typeof svc[method], 'function', 'service method ' + method + ' must exist')
  }
  const tool = ctx.tools.get('emulatrx_feedback')
  assertion.ok(tool && typeof tool.execute === 'function', 'tool emulatrx_feedback must be registered')
  assertion.equal(tool.parameters.type, 'object')
  assertion.ok(Array.isArray(tool.parameters.required) && tool.parameters.required.includes('action'))

  const initial = await sectionState(ctx)
  assertion.deepEqual(initial.json.ratings, [])
  assertion.deepEqual(initial.json.preferencePairs, [])
  assertion.equal(initial.json.rewardModel, null)
  assertion.equal(initial.json.ecAttribution, null)
  assertion.equal(initial.json.subgroup, null)

  const session = await ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  await session.append('step/start', {})
  await new Promise((resolve) => setTimeout(resolve, 25))
  svc.addRanking({order: ['runtime-high', 'runtime-low']})
  svc.addRating({targetId: 'runtime-high', features: [1, 0], rating: 5})
  svc.addRating({targetId: 'runtime-low', features: [0, 1], rating: 1})
  const model = svc.rewardModel()
  assertion.ok(model.scores['runtime-high'] > model.scores['runtime-low'])
  assertion.equal(svc.preferencePairs().length, 1)

  const ppo = svc.ppoObjective({logpNew: 0.05, logpOld: 0, advantage: 2, clipEpsilon: 0.2})
  assertion.ok(ppo.objective > 0)
  assertion.ok(Number.isFinite(ppo.gradLogpNew))
  const dpo = svc.dpoObjective({logpPreferred: 1, logpRejected: 0, beta: 0.5})
  assertion.ok(dpo.logLikelihood < 0)
  const ec = svc.ecAttribution(CRITERIA, ADDITIVE_HR, {permutations: 100, seed: 3})
  assertion.ok(Math.abs(ec.attribution.age - 0.1) < 1e-9)
  const subgroup = svc.assessSubgroups({hr: 1.03, ciLow: 0.90, ciHigh: 1.18, effectModifier: 'SOFA', cutpoint: 10.0, strata: PAPER_STRATA})
  assertion.equal(subgroup.executed, true)
  assertion.equal(subgroup.anySignificant, true)

  const toolResult = await tool.execute({action: 'policy', policy: {logpNew: 0.05, logpOld: 0, advantage: 2, clipEpsilon: 0.2}})
  assertion.equal(toolResult.method, 'ppo')
  assertion.ok(Math.abs(toolResult.objective - ppo.objective) < 1e-12)
  const filled = await sectionState(ctx)
  assertion.equal(filled.json.ratings.length, 2)
  assertion.ok(filled.json.rewardModel)
  assertion.equal(filled.json.ecOrder[0], 'lactate')
  assertion.equal(filled.json.subgroup.cutpoint, 10.0)
  const snapshot = svc.snapshot()
  assertion.ok(snapshot.counters.events >= 1)
  assertion.ok(snapshot.recentEvents.some((event) => event.sessionId === session.id))
}

test('runtimeCheck accepts a native-style call without role metadata', async () => {
  const app = fakeHost()
  await apply(app.ctx)
  await runtimeCheck(app.ctx, assert, {})
})
