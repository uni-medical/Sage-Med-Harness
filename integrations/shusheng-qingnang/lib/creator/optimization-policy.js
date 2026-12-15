import { DEFAULT_OPTIMIZE_MAX_ROUNDS, ensure, validateContract, validateDelivery } from './contracts.js'
import { nativeTurnIdentity } from './native-session-policy.js'

const bad = message => Object.assign(new Error(message), {status:400})
const conflict = message => Object.assign(new Error(message), {status:409})
const evaluationKeys = ['repetitions', 'qualityFloor', 'minGain', 'acceptancePolicy']
const contractKeys = ['maxRounds', 'patience', 'timeoutMs', 'allowedChanges']

export function normalizePreferences(preferences) {
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) throw bad('Expected optimization preferences object or null')
  const allowedKeys = ['maxRounds', 'patience', 'timeoutMs', 'repetitions', 'qualityFloor', 'minGain', 'acceptancePolicy', 'allowedChanges', 'focus']
  if (Object.keys(preferences).some(key => !allowedKeys.includes(key))) throw bad('Unexpected optimization preference fields')
  const normalized = {maxRounds: DEFAULT_OPTIMIZE_MAX_ROUNDS}
  if (preferences.maxRounds !== undefined) {
    if (preferences.maxRounds !== null && (!Number.isSafeInteger(preferences.maxRounds) || preferences.maxRounds < 1 || preferences.maxRounds > 20)) throw bad('maxRounds must be null or an integer between 1 and 20')
    normalized.maxRounds = preferences.maxRounds
  }
  if (preferences.patience !== undefined) {
    if (!Number.isSafeInteger(preferences.patience) || preferences.patience < 1 || preferences.patience > 20) throw bad('patience must be an integer between 1 and 20')
    normalized.patience = preferences.patience
  }
  if (preferences.timeoutMs !== undefined) {
    if (preferences.timeoutMs !== null && (!Number.isSafeInteger(preferences.timeoutMs) || preferences.timeoutMs < 60000 || preferences.timeoutMs > 3600000)) throw bad('timeoutMs must be null or between 1 and 60 minutes')
    normalized.timeoutMs = preferences.timeoutMs
  }
  if (preferences.repetitions !== undefined) {
    if (!Number.isSafeInteger(preferences.repetitions) || preferences.repetitions < 2 || preferences.repetitions > 5) throw bad('repetitions must be an integer between 2 and 5')
    normalized.repetitions = preferences.repetitions
  }
  if (preferences.qualityFloor !== undefined) {
    if (preferences.qualityFloor !== null && (typeof preferences.qualityFloor !== 'number' || !Number.isFinite(preferences.qualityFloor) || preferences.qualityFloor < 0 || preferences.qualityFloor > 1)) throw bad('qualityFloor must be null or between 0 and 1')
    normalized.qualityFloor = preferences.qualityFloor
  }
  if (preferences.minGain !== undefined) {
    if (typeof preferences.minGain !== 'number' || !Number.isFinite(preferences.minGain) || preferences.minGain < 0 || preferences.minGain > 1) throw bad('minGain must be between 0 and 1')
    normalized.minGain = preferences.minGain
  }
  if (preferences.acceptancePolicy !== undefined) {
    if (!['quality-first', 'pareto'].includes(preferences.acceptancePolicy)) throw bad('acceptancePolicy must be quality-first or pareto')
    normalized.acceptancePolicy = preferences.acceptancePolicy
  }
  if (preferences.allowedChanges !== undefined) {
    try { normalized.allowedChanges = validateContract({ name: 'scope check', tasks: [{ id: 'a', input: 'x', checks: [{ type: 'equals', value: 'ok' }] }], evaluation: { mode: 'checks' }, allowedChanges: preferences.allowedChanges }).allowedChanges }
    catch (err) { throw bad(err.message) }
  }
  if (preferences.focus !== undefined) {
    if (typeof preferences.focus !== 'string') throw bad('focus must be a string')
    const trimmed = preferences.focus.trim()
    if (trimmed.length > 800) throw bad('focus must be at most 800 characters')
    if (trimmed) normalized.focus = trimmed
  }
  try {
    validateContract({
      name: 'preferences check',
      tasks: [{ id: 'a', input: 'settings', checks: [{ type: 'equals', value: 'ok' }] }],
      evaluation: { mode: 'checks', ...Object.fromEntries(Object.entries(normalized).filter(([key]) => ['repetitions', 'qualityFloor', 'minGain', 'acceptancePolicy'].includes(key))) },
      ...Object.fromEntries(Object.entries(normalized).filter(([key]) => ['maxRounds', 'patience', 'timeoutMs', 'allowedChanges'].includes(key))),
    })
  } catch (err) {
    throw bad(err.message)
  }
  return normalized
}

// Registered by the authenticated runner before dispatch, never by model arguments.
// A session object belongs to one live Host. Restarting or changing turns fails closed.
export class BenchmarkRuns {
  #runs = new WeakMap()

  register(body, session, agents, workbenchEnabled, activatePromptOnly) {
    const {sessionId, runId, rsi} = body
    if (Object.keys(body).some(k => !['sessionId','runId','rsi','delivery','promptOnly','baselineBundleSha256','retryEmptyAnswer','candidateBundleSha256s'].includes(k)) ||
        typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(sessionId) ||
        typeof runId !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(runId) ||
        !rsi || typeof rsi !== 'object' || Array.isArray(rsi) || typeof rsi.enabled !== 'boolean') {
      throw bad('Expected sessionId, runId and rsi.enabled (boolean)')
    }
    const {enabled, ...settings} = rsi
    let delivery
    if (body.delivery !== undefined) {
      if (!enabled) throw bad('Disabled RSI takes no delivery settings')
      try { delivery = validateDelivery(body.delivery) } catch (error) { throw bad(error.message) }
    }
    if (!enabled && Object.keys(settings).length) throw bad('Disabled RSI takes no settings')
    if (settings.maxRounds === null) throw bad('Benchmark requires a finite round limit')
    const preferences = enabled ? normalizePreferences(settings) : null
    if (!session || session.id !== sessionId || workbenchEnabled || this.has(session)) {
      throw conflict('Use a new live session without workbench settings or a previous benchmark')
    }
    const boundary = agents?.turnBoundaryOf?.(session)
    if (boundary?.lastTurn !== 0 || boundary.openTurnStartSeq !== null || session.inheritedEventCount) {
      throw conflict('Register a benchmark before the first native turn')
    }
    if (body.promptOnly !== undefined && typeof body.promptOnly !== 'boolean') throw bad('Expected promptOnly boolean')
    if (body.retryEmptyAnswer !== undefined && (typeof body.retryEmptyAnswer !== 'boolean' || !body.promptOnly)) {
      throw bad('retryEmptyAnswer requires promptOnly and a boolean')
    }
    const pin = body.baselineBundleSha256
    if (pin !== undefined && (!body.promptOnly || typeof pin !== 'string' || !/^[a-f0-9]{64}$/.test(pin))) {
      throw bad('baselineBundleSha256 requires promptOnly and a lowercase SHA-256')
    }
    const candidates = body.candidateBundleSha256s
    if (candidates !== undefined && (!pin || !Array.isArray(candidates) ||
        candidates.length !== preferences?.maxRounds || !candidates.length ||
        candidates.some(hash=>typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) ||
        new Set([pin,...candidates]).size !== candidates.length+1)) {
      throw bad('Fixed replay needs a pinned baseline and one distinct candidate SHA-256 per round')
    }
    if (body.promptOnly) {
      if (preferences?.allowedChanges?.length !== 1 || preferences.allowedChanges[0] !== 'prompts') {
        throw bad('promptOnly requires enabled RSI and allowedChanges=["prompts"]')
      }
      if (!activatePromptOnly) throw conflict('Prompt-only benchmark runtime unavailable')
      activatePromptOnly()
    }
    const options = body.promptOnly ? {
      promptOnly:true, ...(body.retryEmptyAnswer ? {retryEmptyAnswer:true} : {}),
      ...(pin ? {baselineBundleSha256:pin} : {}),
      ...(candidates ? {candidateBundleSha256s:[...candidates]} : {}),
    } : {}
    this.#runs.set(session, {runId, preferences, delivery, ...options, ...(body.promptOnly ? {opState:'idle'} : {})})
    return {ok:true, sessionId, runId, ...structuredClone(options), ...(delivery ? {delivery:structuredClone(delivery)} : {}), rsi:{enabled,...structuredClone(preferences)}}
  }

  has(session) { return this.#runs.has(session) }

  active(session, ctx) {
    const run = this.#runs.get(session)
    if (!run?.preferences) return null
    try {
      return nativeTurnIdentity(session, ctx).turn === 1 ? run : null
    } catch { return null }
  }
}

export function optimizationPolicy(session, ctx, settings) {
  ensure(settings?.preferences, 'OPTIMIZATION_NOT_REQUESTED: Enable auto-optimize in the workbench or configure rsi.enabled before benchmark dispatch.')
  const {preferences, runId} = settings
  const {seq} = nativeTurnIdentity(session, ctx)
  const options = runId && settings.promptOnly ? {
    promptOnly:true, ...(settings.retryEmptyAnswer ? {retryEmptyAnswer:true} : {}),
    ...(settings.baselineBundleSha256 ? {baselineBundleSha256:settings.baselineBundleSha256} : {}),
    ...(settings.candidateBundleSha256s ? {candidateBundleSha256s:[...settings.candidateBundleSha256s]} : {}),
  } : {}
  return {turnSeq:seq, ...options, ...(settings.delivery ? {delivery:structuredClone(settings.delivery)} : {}), ...(runId ? {source:'benchmark', runId} : {source:'workbench'}),
    maxRounds:preferences.maxRounds === undefined ? DEFAULT_OPTIMIZE_MAX_ROUNDS : preferences.maxRounds}
}

export function bindOptimization(args, preferences) {
  if (args.contractFile !== undefined) return args
  const settings = Object.fromEntries(Object.entries(preferences).filter(([k]) => contractKeys.includes(k) || evaluationKeys.includes(k)))
  if (args.contract !== undefined) {
    ensure(args.contract && typeof args.contract === 'object' && !Array.isArray(args.contract), 'Invalid contract')
    const contract = structuredClone(args.contract)
    for (const key of contractKeys) if (key in settings) contract[key] = settings[key]
    if (contract.evaluation && typeof contract.evaluation === 'object') {
      for (const key of evaluationKeys) if (key in settings) contract.evaluation[key] = settings[key]
    }
    return {...args,contract}
  }
  const input = args.evaluationSettings
  ensure(input === undefined || (input && typeof input === 'object' && !Array.isArray(input)), 'Invalid evaluation settings')
  return {...args,evaluationSettings:{...input,...settings}}
}

export function checkFrozenSettings(contract, exec) {
  if (!exec.optimizationPolicy) return
  ensure(contract.maxRounds === exec.optimizationPolicy.maxRounds, 'ROUND_CONFLICT: align the requested budget with the frozen benchmark.')
  if (exec.optimizationPolicy.source !== 'benchmark') return
  const prefs = exec.optimizationPreferences
  for (const key of [...contractKeys, ...evaluationKeys]) {
    const value = evaluationKeys.includes(key) ? contract.evaluation[key] : contract[key]
    ensure(!(key in prefs) || JSON.stringify(prefs[key]) === JSON.stringify(value), 'SETTING_CONFLICT: frozen benchmark differs on ' + key)
  }
}
