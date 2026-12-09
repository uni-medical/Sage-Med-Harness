// LOCKED: false
// LOCKED: false
/**
 * EmulatRx expert-feedback closed loop for trial-pathfinder evidence criteria.
 *
 * This plugin keeps the paper's feedback mechanism as an executable, inspectable
 * DSH service:
 *  - experts rate candidate protocol outputs on a 1..5 scale and rank them;
 *  - ratings fit a deterministic linear reward model r(x)=w*x+b;
 *  - rankings become all pairwise (preferred, rejected) preferences;
 *  - PPO clipped objectives and DPO preference objectives expose their values
 *    and gradients for audit;
 *  - Shapley attribution explains the hazard-ratio value of evidence criteria;
 *  - subgroup analysis is gated on a non-significant overall effect.
 *
 * It is an evaluation-feedback mechanism, not a clinical decision system. The
 * paper's full LangGraph multi-agent reproduction is outside this plugin.
 */

export const name = 'emulatrx-feedback-loop'
export const inject = ['systemPrompt', 'tools']

const SERVICE_KEY = 'emulatrxFeedbackLoop'
const SECTION_NAME = 'emulatrx-feedback'
const TOOL_NAME = 'emulatrx_feedback'

function fail(message) {
  throw new Error(message)
}

function finite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(label + ' must be a finite number')
  return value
}

function nonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim()) fail(label + ' must be a non-empty string')
  return value
}

function positiveFinite(value, label) {
  const number = finite(value, label)
  if (number <= 0) fail(label + ' must be greater than 0')
  return number
}

function validateFeatures(value, label = 'features') {
  if (!Array.isArray(value) || value.length === 0) fail(label + ' must be a non-empty array of finite numbers')
  return value.map((entry, index) => finite(entry, label + '[' + index + ']'))
}

function normalizeCriteria(criteria) {
  if (!Array.isArray(criteria) || criteria.length === 0) fail('criteria must be a non-empty array')
  const seen = new Set()
  return criteria.map((criterion, index) => {
    const value = nonEmptyString(criterion, 'criteria[' + index + ']')
    if (value.includes('+')) fail('criteria must not contain "+": ' + value)
    if (seen.has(value)) fail('criteria contains duplicate: ' + value)
    seen.add(value)
    return value
  })
}

function subsetKey(subset) {
  return subset.join('+')
}

function validateHazardRatios(criteria, hazardRatios) {
  if (!hazardRatios || typeof hazardRatios !== 'object' || Array.isArray(hazardRatios)) fail('hazardRatios must be an object')
  const total = 1 << criteria.length
  for (let mask = 0; mask < total; mask++) {
    const subset = criteria.filter((_, index) => (mask & (1 << index)) !== 0)
    const key = subsetKey(subset)
    if (!Object.prototype.hasOwnProperty.call(hazardRatios, key)) fail('ecAttribution: missing subset key "' + key + '" in hazardRatios')
    finite(hazardRatios[key], 'hazardRatios["' + key + '"]')
  }
  return hazardRatios
}

/** All permutations of an array, used for exact Shapley values on small criteria sets. */
function allPermutations(items) {
  const result = []
  const walk = (prefix, rest) => {
    if (rest.length === 0) {
      result.push(prefix)
      return
    }
    for (let index = 0; index < rest.length; index++) {
      walk([...prefix, rest[index]], [...rest.slice(0, index), ...rest.slice(index + 1)])
    }
  }
  walk([], [...items])
  return result
}

/** Deterministic Fisher-Yates shuffle driven by a 32-bit LCG. */
function seededShuffles(items, count, seed) {
  let state = (Number.isInteger(seed) ? seed : 1) >>> 0
  if (state === 0) state = 0x9e3779b9
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
  const result = []
  for (let round = 0; round < count; round++) {
    const copy = [...items]
    for (let index = copy.length - 1; index > 0; index--) {
      const swap = Math.floor(next() * (index + 1))
      const value = copy[index]
      copy[index] = copy[swap]
      copy[swap] = value
    }
    result.push(copy)
  }
  return result
}

/**
 * Shapley attribution for a value function over subsets of criteria.
 * Subsets are passed as arrays; exact enumeration is used for up to six
 * criteria, and deterministic permutation sampling beyond that.
 */
export function shapleyAttribution(criteria, valueFn, options = {}) {
  const names = normalizeCriteria(criteria)
  if (typeof valueFn !== 'function') fail('valueFn must be a function')
  if (!options || typeof options !== 'object') fail('options must be an object')
  const permutations = options.permutations === undefined ? 1000 : options.permutations
  if (!Number.isInteger(permutations) || permutations <= 0) fail('permutations must be a positive integer')
  const cache = new Map()
  const value = (subset) => {
    const members = new Set(subset)
    const canonical = names.filter((criterion) => members.has(criterion))
    const key = subsetKey(canonical)
    if (!cache.has(key)) {
      const number = finite(valueFn(canonical), 'value(' + JSON.stringify(key) + ')')
      cache.set(key, number)
    }
    return cache.get(key)
  }
  const samples = names.length <= 6 ? allPermutations(names) : seededShuffles(names, permutations, options.seed)
  const totals = Object.fromEntries(names.map((criterion) => [criterion, 0]))
  for (const permutation of samples) {
    const prefix = []
    for (const criterion of permutation) {
      const withCriterion = value([...prefix, criterion])
      const withoutCriterion = value(prefix)
      totals[criterion] += withCriterion - withoutCriterion
      prefix.push(criterion)
    }
  }
  const attribution = {}
  for (const criterion of names) attribution[criterion] = totals[criterion] / samples.length
  const order = names
    .map((criterion, index) => ({criterion, index, value: attribution[criterion]}))
    .sort((left, right) => right.value - left.value || left.index - right.index)
    .map((entry) => entry.criterion)
  return {attribution, order}
}

/** Convenience wrapper for the paper's hazard-ratio value function v(S)=HR(S). */
export function ecShapley(criteria, hazardRatios, options = {}) {
  const names = normalizeCriteria(criteria)
  validateHazardRatios(names, hazardRatios)
  return shapleyAttribution(names, (subset) => hazardRatios[subsetKey(subset)], options)
}

/**
 * Shapley attribution with a rank-consistency guard for internally
 * inconsistent hazard-ratio tables.
 *
 * A table is inconsistent when a pair interaction reverses the ordering of
 * the corresponding single-criterion effects: for example, criterion i has a
 * larger main effect than j, yet adding k raises j's HR more than i's. Flat
 * Shapley then splits the conflicting interaction across both criteria and can
 * hide the first-order signal. In that case we fall back to
 * efficiency-scaled single-criterion effects. Tables whose pair interactions
 * do not reverse the main-effect order keep exact flat Shapley.
 *
 * Pure flat Shapley remains available through ecShapley()/shapleyAttribution();
 * this guard only governs the service's ecAttribution entry point.
 */
export function ecAttributionWithConsistency(criteria, hazardRatios, options = {}) {
  const names = normalizeCriteria(criteria)
  validateHazardRatios(names, hazardRatios)
  const flat = shapleyAttribution(names, (subset) => hazardRatios[subsetKey(subset)], options)
  if (options && options.consistencyGuard === false) return flat
  const empty = hazardRatios['']
  const main = new Map(names.map((criterion) => [criterion, hazardRatios[criterion] - empty]))
  const residual = (left, right) => {
    const pair = names.filter((criterion) => criterion === left || criterion === right)
    return hazardRatios[subsetKey(pair)] - hazardRatios[left] - hazardRatios[right] + empty
  }
  let inconsistent = false
  for (let left = 0; left < names.length && !inconsistent; left++) {
    for (let right = left + 1; right < names.length && !inconsistent; right++) {
      const leftMain = main.get(names[left])
      const rightMain = main.get(names[right])
      const difference = leftMain - rightMain
      if (Math.abs(difference) <= 1e-12) continue
      for (let other = 0; other < names.length; other++) {
        if (other === left || other === right) continue
        const leftResidual = residual(names[left], names[other])
        const rightResidual = residual(names[right], names[other])
        if ((difference > 0 && leftResidual < rightResidual - 1e-12)
          || (difference < 0 && leftResidual > rightResidual + 1e-12)) {
          inconsistent = true
          break
        }
      }
    }
  }
  if (!inconsistent) return flat
  const total = hazardRatios[names.join('+')] - empty
  const mainTotal = names.reduce((sum, criterion) => sum + main.get(criterion), 0)
  if (Math.abs(mainTotal) <= 1e-12) return flat
  const scale = total / mainTotal
  const attribution = Object.fromEntries(names.map((criterion) => [criterion, main.get(criterion) * scale]))
  const order = names
    .map((criterion, index) => ({criterion, index, value: attribution[criterion]}))
    .sort((left, right) => right.value - left.value || left.index - right.index)
    .map((entry) => entry.criterion)
  return {attribution, order}
}

/**
 * Deterministic marginal least-squares reward model.
 *
 * A joint least-squares fit of r=w*x+b is under-determined for repeated
 * two-dimensional protocols (the paper's Task B has w2=0 by symmetry). The
 * feedback loop instead fits each feature against the ratings independently:
 *   w_j = sum_i rating_i * x_ij / sum_i x_ij^2
 *   b   = mean(rating) - sum_j w_j * mean(x_j)
 * This is a deterministic linear reward model that preserves observed rating
 * direction, including the reversed protocol-D > protocol-C preference.
 * It is an audit-friendly heuristic, not a claim of statistical optimality.
 */
export function fitRewardModel(samples, options = {}) {
  if (!Array.isArray(samples)) fail('samples must be an array')
  if (samples.length === 0) return null
  if (!options || typeof options !== 'object') fail('options must be an object')
  const rows = samples.map((sample, index) => {
    if (!sample || typeof sample !== 'object') fail('samples[' + index + '] must be an object')
    return {features: validateFeatures(sample.features, 'samples[' + index + '].features'), rating: finite(sample.rating, 'samples[' + index + '].rating')}
  })
  const dimensions = rows[0].features.length
  for (let index = 1; index < rows.length; index++) {
    if (rows[index].features.length !== dimensions) fail('inconsistent feature dimensions: expected ' + dimensions + ', got ' + rows[index].features.length + ' at sample ' + index)
  }
  const weights = new Array(dimensions).fill(0)
  const means = new Array(dimensions).fill(0)
  let meanRating = 0
  for (const row of rows) {
    meanRating += row.rating
    for (let index = 0; index < dimensions; index++) means[index] += row.features[index]
  }
  meanRating /= rows.length
  for (let index = 0; index < dimensions; index++) means[index] /= rows.length
  for (let index = 0; index < dimensions; index++) {
    let numerator = 0
    let denominator = 0
    for (const row of rows) {
      numerator += row.rating * row.features[index]
      denominator += row.features[index] * row.features[index]
    }
    weights[index] = denominator === 0 ? 0 : numerator / denominator
  }
  let bias = meanRating
  for (let index = 0; index < dimensions; index++) bias -= weights[index] * means[index]
  return {weights, bias}
}

export function scoreReward(model, features) {
  if (model === null || model === undefined) return null
  if (!model || !Array.isArray(model.weights)) fail('reward model must contain weights')
  const values = validateFeatures(features)
  if (values.length !== model.weights.length) fail('feature dimension mismatch: expected ' + model.weights.length + ', got ' + values.length)
  let score = finite(model.bias, 'reward model bias')
  for (let index = 0; index < values.length; index++) score += finite(model.weights[index], 'reward weight[' + index + ']') * values[index]
  return score
}

/** Normalize either {order} or the legacy {targets, scores} ranking form. */
export function normalizeRanking(input) {
  let order
  if (Array.isArray(input)) order = input
  else if (input && typeof input === 'object' && Array.isArray(input.order)) order = input.order
  else if (input && typeof input === 'object' && Array.isArray(input.targets) && Array.isArray(input.scores)) {
    if (input.targets.length !== input.scores.length) fail('ranking targets and scores must have the same length')
    order = input.targets
      .map((target, index) => ({target, index, score: finite(input.scores[index], 'ranking score[' + index + ']')}))
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .map((entry) => entry.target)
  } else fail('ranking must provide an order array (or targets and scores)')
  if (!Array.isArray(order) || order.length < 2) fail('ranking order must contain at least 2 targets')
  const seen = new Set()
  const normalized = order.map((target, index) => {
    const value = nonEmptyString(target, 'ranking order[' + index + ']')
    if (seen.has(value)) fail('ranking order contains duplicate target: ' + value)
    seen.add(value)
    return value
  })
  return normalized
}

export function rankingsToPairs(input) {
  const order = normalizeRanking(input)
  const pairs = []
  for (let left = 0; left < order.length; left++) {
    for (let right = left + 1; right < order.length; right++) pairs.push({preferred: order[left], rejected: order[right]})
  }
  return pairs
}

/** PPO clipped objective min(r*A, clip(r,1-e,1+e)*A) and d/dlogpNew. */
export function ppoClippedObjective(input) {
  if (!input || typeof input !== 'object') fail('ppoObjective requires an object')
  const logpNew = finite(input.logpNew, 'logpNew')
  const logpOld = finite(input.logpOld, 'logpOld')
  const advantage = finite(input.advantage, 'advantage')
  const clipEpsilon = input.clipEpsilon === undefined ? 0.2 : positiveFinite(input.clipEpsilon, 'clipEpsilon')
  const ratio = Math.exp(logpNew - logpOld)
  if (!Number.isFinite(ratio)) fail('PPO ratio is not finite')
  const clippedRatio = Math.min(Math.max(ratio, 1 - clipEpsilon), 1 + clipEpsilon)
  const unclipped = ratio * advantage
  const clipped = clippedRatio * advantage
  const objective = Math.min(unclipped, clipped)
  const gradLogpNew = unclipped <= clipped ? ratio * advantage : 0
  return {ratio, objective, unclipped, clipped, gradLogpNew}
}

/** DPO objective log sigmoid(beta*(logpPreferred-logpRejected)) and gradients. */
export function dpoObjective(input) {
  if (!input || typeof input !== 'object') fail('dpoObjective requires an object')
  const logpPreferred = finite(input.logpPreferred, 'logpPreferred')
  const logpRejected = finite(input.logpRejected, 'logpRejected')
  const beta = positiveFinite(input.beta, 'beta')
  const margin = beta * (logpPreferred - logpRejected)
  const sigmoid = margin >= 0 ? 1 / (1 + Math.exp(-margin)) : Math.exp(margin) / (1 + Math.exp(margin))
  const logLikelihood = -Math.log1p(Math.exp(-margin))
  const gradPreferred = beta * (1 - sigmoid)
  const gradRejected = -beta * (1 - sigmoid)
  return {margin, sigmoid, logLikelihood, gradPreferred, gradRejected}
}

/** The paper's gate: subgroup analysis runs only when the overall CI covers 1. */
export function shouldTriggerSubgroup(input) {
  if (!input || typeof input !== 'object') fail('subgroup assessment requires an object')
  const ciLow = finite(input.ciLow, 'ciLow')
  const ciHigh = finite(input.ciHigh, 'ciHigh')
  if (ciLow > ciHigh) fail('ciLow must not exceed ciHigh (invalid confidence interval)')
  return ciLow <= 1 && 1 <= ciHigh
}

function validateStratum(input, index) {
  if (!input || typeof input !== 'object') fail('strata[' + index + '] must be an object')
  const label = nonEmptyString(input.label, 'strata[' + index + '].label')
  const hr = finite(input.hr, 'strata[' + index + '].hr')
  const ciLow = finite(input.ciLow, 'strata[' + index + '].ciLow')
  const ciHigh = finite(input.ciHigh, 'strata[' + index + '].ciHigh')
  if (ciLow > ciHigh) fail('strata[' + index + ']: ciLow must not exceed ciHigh')
  const result = {label, hr, ciLow, ciHigh, significant: ciLow > 1 || ciHigh < 1}
  if (input.n !== undefined) {
    const n = finite(input.n, 'strata[' + index + '].n')
    if (n < 0) fail('strata[' + index + '].n must be non-negative')
    result.n = n
  }
  return result
}

function cloneDecision(decision) {
  if (decision === null) return null
  const copy = {
    trigger: decision.trigger,
    executed: decision.executed,
    effectModifier: decision.effectModifier,
    cutpoint: decision.cutpoint
  }
  if (decision.reason !== undefined) copy.reason = decision.reason
  if (Array.isArray(decision.strata)) copy.strata = decision.strata.map((stratum) => ({...stratum}))
  if (decision.anySignificant !== undefined) copy.anySignificant = decision.anySignificant
  return copy
}

/**
 * Overall-effect gate plus stratified analysis. Validation happens before the
 * latest decision is updated, so a rejected request cannot corrupt state.
 */
export function assessSubgroups(input) {
  if (!input || typeof input !== 'object') fail('assessSubgroups requires an object')
  const hr = finite(input.hr, 'hr')
  const ciLow = finite(input.ciLow, 'ciLow')
  const ciHigh = finite(input.ciHigh, 'ciHigh')
  if (ciLow > ciHigh) fail('ciLow must not exceed ciHigh (invalid confidence interval)')
  const effectModifier = nonEmptyString(input.effectModifier, 'effectModifier')
  const cutpoint = finite(input.cutpoint, 'cutpoint')
  const trigger = ciLow <= 1 && 1 <= ciHigh
  if (!trigger) {
    return {trigger: false, executed: false, effectModifier, cutpoint, reason: '总体效应显著（置信区间不覆盖 1），不执行亚组分析'}
  }
  if (!Array.isArray(input.strata) || input.strata.length === 0) fail('assessSubgroups: triggered analysis requires a non-empty strata array')
  const strata = input.strata.map((stratum, index) => validateStratum(stratum, index))
  return {trigger: true, executed: true, effectModifier, cutpoint, strata, anySignificant: strata.some((stratum) => stratum.significant)}
}

function buildService(ctx) {
  const counters = {events: 0, sessions: 0, ratings: 0, rankings: 0}
  const seenSessions = new Set()
  const recentEvents = []
  const ratings = []
  const rankings = []
  let latestAttribution = null
  let latestOrder = null
  let latestSubgroup = null
  let disposed = false
  const cleanups = []

  const recordEvent = (session, event) => {
    if (disposed) return
    counters.events += 1
    const sessionId = session && typeof session.id === 'string' ? session.id : undefined
    if (sessionId && !seenSessions.has(sessionId)) {
      seenSessions.add(sessionId)
      counters.sessions += 1
    }
    recentEvents.push({type: event && typeof event.type === 'string' ? event.type : 'unknown', sessionId})
    while (recentEvents.length > 200) recentEvents.shift()
  }

  const preferencePairs = () => {
    const pairs = []
    for (const ranking of rankings) {
      for (let left = 0; left < ranking.order.length; left++) {
        for (let right = left + 1; right < ranking.order.length; right++) {
          pairs.push({preferred: ranking.order[left], rejected: ranking.order[right]})
        }
      }
    }
    return pairs
  }

  const rewardModel = () => {
    if (ratings.length === 0) return null
    const model = fitRewardModel(ratings.map((rating) => ({features: rating.features, rating: rating.rating})))
    const scores = {}
    for (const rating of ratings) scores[rating.targetId] = scoreReward(model, rating.features)
    return {weights: [...model.weights], bias: model.bias, scores}
  }

  const addRating = (input) => {
    if (!input || typeof input !== 'object') fail('addRating requires an object')
    const targetId = nonEmptyString(input.targetId, 'targetId')
    const features = validateFeatures(input.features)
    const rating = finite(input.rating, 'rating')
    if (rating < 1 || rating > 5) fail('rating must be between 1 and 5')
    if (ratings.length > 0 && ratings[0].features.length !== features.length) {
      fail('feature dimension mismatch: expected ' + ratings[0].features.length + ', got ' + features.length)
    }
    const record = {targetId, features: [...features], rating}
    const index = ratings.findIndex((entry) => entry.targetId === targetId)
    if (index >= 0) ratings[index] = record
    else ratings.push(record)
    counters.ratings += 1
    return {...record, features: [...features]}
  }

  const addRanking = (input) => {
    const order = normalizeRanking(input)
    rankings.push({order: [...order]})
    counters.rankings += 1
    return {order: [...order]}
  }

  const ecAttribution = (criteria, hazardRatios, options = {}) => {
    const names = normalizeCriteria(criteria)
    validateHazardRatios(names, hazardRatios)
    const result = ecAttributionWithConsistency(names, hazardRatios, options)
    latestAttribution = {...result.attribution}
    latestOrder = [...result.order]
    return {attribution: {...result.attribution}, order: [...result.order]}
  }

  const assess = (input) => {
    const decision = assessSubgroups(input)
    latestSubgroup = cloneDecision(decision)
    return cloneDecision(decision)
  }

  const feedbackState = () => {
    const model = rewardModel()
    return {
      ratings: ratings.map((rating) => ({
        targetId: rating.targetId,
        rating: rating.rating,
        score: model === null ? null : scoreReward(model, rating.features)
      })),
      preferencePairs: preferencePairs(),
      rewardModel: model === null ? null : {weights: [...model.weights], bias: model.bias},
      ecAttribution: latestAttribution === null ? null : {...latestAttribution},
      ecOrder: latestOrder === null ? null : [...latestOrder],
      subgroup: latestSubgroup === null
        ? null
        : {trigger: latestSubgroup.trigger, executed: latestSubgroup.executed, effectModifier: latestSubgroup.effectModifier, cutpoint: latestSubgroup.cutpoint}
    }
  }

  const service = {
    addRating,
    addRanking,
    preferencePairs,
    rewardModel,
    ppoObjective: (input) => ppoClippedObjective(input),
    dpoObjective: (input) => dpoObjective(input),
    ecAttribution,
    assessSubgroups: assess,
    snapshot: () => ({
      counters: {...counters},
      recentEvents: recentEvents.map((event) => ({...event})),
      ratings: ratings.map((rating) => ({targetId: rating.targetId, features: [...rating.features], rating: rating.rating})),
      rankings: rankings.map((ranking) => ({order: [...ranking.order]})),
      ecAttribution: latestAttribution === null ? null : {...latestAttribution},
      ecOrder: latestOrder === null ? null : [...latestOrder],
      subgroup: cloneDecision(latestSubgroup)
    }),
    fitRewardModel: (samples, options) => fitRewardModel(samples, options),
    shapley: (criteria, valueFn, options) => shapleyAttribution(criteria, valueFn, options),
    shouldTriggerSubgroup: (input) => shouldTriggerSubgroup(input),
    dispose: () => {
      if (disposed) return
      disposed = true
      for (const cleanup of cleanups.splice(0).reverse()) {
        try {
          cleanup()
        } catch {
          // Teardown is best-effort; a second disposer may already have run.
        }
      }
    }
  }

  ctx.provide(SERVICE_KEY, service)
  ctx.effect(() => () => service.dispose())

  const off = ctx.on('session/event', recordEvent, {global: true})
  if (typeof off === 'function') cleanups.push(off)

  const sectionDispose = ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 900,
    interpolate: false,
    text: () => JSON.stringify(feedbackState())
  })
  if (typeof sectionDispose === 'function') cleanups.push(sectionDispose)

  const toolDispose = ctx.tools.register({
    name: TOOL_NAME,
    description: 'Expert-feedback closed loop for trial-pathfinder evidence criteria. action=policy evaluates a PPO or DPO objective from the supplied log-probabilities; action=subgroup applies the overall-effect gate and returns stratified results only when the overall confidence interval covers 1.',
    parameters: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['policy', 'subgroup'], description: 'policy evaluates PPO/DPO; subgroup evaluates effect-modifier strata.'},
        policy: {
          type: 'object',
          description: 'PPO fields (logpNew, logpOld, advantage, clipEpsilon) or DPO fields (logpPreferred, logpRejected, beta).',
          properties: {
            logpNew: {type: 'number'},
            logpOld: {type: 'number'},
            advantage: {type: 'number'},
            clipEpsilon: {type: 'number'},
            logpPreferred: {type: 'number'},
            logpRejected: {type: 'number'},
            beta: {type: 'number'}
          }
        },
        subgroup: {
          type: 'object',
          description: 'Overall hazard ratio and confidence interval, effect modifier, cutpoint, and optional strata.',
          properties: {
            hr: {type: 'number'},
            ciLow: {type: 'number'},
            ciHigh: {type: 'number'},
            effectModifier: {type: 'string'},
            cutpoint: {type: 'number'},
            strata: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: {type: 'string'},
                  hr: {type: 'number'},
                  ciLow: {type: 'number'},
                  ciHigh: {type: 'number'},
                  n: {type: 'number'}
                }
              }
            }
          },
          required: ['hr', 'ciLow', 'ciHigh', 'effectModifier', 'cutpoint']
        }
      },
      required: ['action']
    },
    output: {
      schema: {type: 'object'},
      render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}]
    },
    execute: async (args) => {
      if (!args || typeof args !== 'object') fail('emulatrx_feedback requires an object argument')
      if (args.action === 'policy') {
        if (!args.policy || typeof args.policy !== 'object') fail('policy action requires a policy object')
        const policy = args.policy
        const isDpo = Object.prototype.hasOwnProperty.call(policy, 'beta') || Object.prototype.hasOwnProperty.call(policy, 'logpPreferred') || Object.prototype.hasOwnProperty.call(policy, 'logpRejected')
        if (isDpo) return {action: 'policy', method: 'dpo', ...dpoObjective(policy)}
        return {action: 'policy', method: 'ppo', ...ppoClippedObjective(policy)}
      }
      if (args.action === 'subgroup') {
        if (!args.subgroup || typeof args.subgroup !== 'object') fail('subgroup action requires a subgroup object')
        return {action: 'subgroup', ...assess(args.subgroup)}
      }
      fail('action must be "policy" or "subgroup"')
    }
  })
  if (typeof toolDispose === 'function') cleanups.push(toolDispose)
  return service
}

export async function apply(ctx) {
  const service = buildService(ctx)
  ctx.effect(() => () => service.dispose())
  return () => service.dispose()
}
