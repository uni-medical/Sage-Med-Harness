import {createHash, randomUUID} from 'node:crypto'

const fail = (code, message) => Object.assign(new Error(message), {code})
const ensure = (ok, message) => { if (!ok) throw fail('NATIVE_SESSION_POLICY_INVALID', message) }
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
const id = (value, label, max = 300) => { ensure(typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value && !/[\x00-\x1f]/.test(value), `Invalid ${label}`); return value }
const hash = value => createHash('sha256').update(value).digest('hex')
const clone = value => JSON.parse(JSON.stringify(value))
const configurationProofs = new WeakMap()
const digest = value => { ensure(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'Invalid call digest'); return value }
const sync = (value, label) => {
  if (value && typeof value.then === 'function') {
    // A bad asynchronous callback may already be rejected. Observe that
    // rejection while denying dispatch rather than leak an unhandled promise.
    Promise.resolve(value).catch(() => {})
    throw fail('NATIVE_SESSION_POLICY_INVALID', `${label} must be synchronous`)
  }
  return value
}
const get = (ctx, name) => typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]

// Keep only digests of tool arguments. Never put the arguments themselves,
// user messages, API configuration or provider secrets into the policy store.
function canonical(value, parents = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') { ensure(Number.isFinite(value), 'Arguments must be lossless JSON'); return JSON.stringify(value) }
  ensure(typeof value === 'object' && (Array.isArray(value) || plain(value)) && !parents.has(value), 'Arguments must be lossless JSON')
  parents.add(value)
  const result = Array.isArray(value)
    ? '[' + Array.from(value, item => canonical(item, parents)).join(',') + ']'
    : '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key], parents)).join(',') + '}'
  parents.delete(value)
  return result
}

function turnIdentity(value) {
  ensure(plain(value) && Number.isSafeInteger(value.turn) && value.turn > 0 && Number.isSafeInteger(value.seq) && value.seq >= 0, 'A concrete native turn identity is required')
  return {turn: value.turn, seq: value.seq}
}

/** Read the current in-memory event snapshot, never a history file or message.
 * A completed, inherited-only, absent or ambiguous turn is not a task scope. */
export function nativeTurnIdentity(session, ctx = null) {
  try {
    const turnBoundaryOf = ctx ? get(ctx, 'agents')?.turnBoundaryOf : undefined
    if (typeof turnBoundaryOf === 'function') {
      const boundary = sync(turnBoundaryOf.call(get(ctx, 'agents'), session), 'Turn boundary')
      const inherited = session?.inheritedEventCount ?? 0
      ensure(Number.isSafeInteger(inherited) && inherited >= 0, 'Invalid inherited event boundary')
      ensure(boundary && boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq >= inherited && Number.isSafeInteger(boundary.lastTurn) && boundary.lastTurn > 0, 'No active native turn can be verified')
      return Object.freeze(turnIdentity({ turn: boundary.lastTurn, seq: boundary.openTurnStartSeq }))
    }
    const own = typeof session?.ownEvents === 'function'
    const events = sync(own ? session.ownEvents() : session?.snapshotEvents?.(), 'Session snapshot')
    ensure(Array.isArray(events), 'Native turn snapshot is unavailable')
    const inherited = session.inheritedEventCount ?? 0
    ensure(Number.isSafeInteger(inherited) && inherited >= 0, 'Invalid inherited event boundary')
    let latest, previousSeq = -1, previousTurn = 0
    for (const event of events) {
      if (event?.type !== 'turn/start' && event?.type !== 'turn/end') continue
      ensure(Number.isSafeInteger(event.seq) && event.seq >= 0 && event.seq > previousSeq, 'Native turn snapshot is ambiguous')
      previousSeq = event.seq
      if (!own && event.seq < inherited) continue
      if (event.type === 'turn/start') {
        const current = turnIdentity({turn: event.data?.turn, seq: event.seq})
        ensure(!latest && current.turn > previousTurn, 'Native turn snapshot is ambiguous')
        previousTurn = current.turn; latest = current
      } else {
        ensure(latest && event.data?.turn === latest.turn, 'Native turn end has no matching start')
        latest = undefined
      }
    }
    ensure(latest, 'No active native turn can be verified')
    return Object.freeze(latest)
  } catch { throw fail('NATIVE_TASK_IDENTITY_UNAVAILABLE', 'The active native task cannot be verified; external dispatch is stopped.') }
}

function versionIdentity(value) {
  ensure(plain(value), 'A trusted managed version is required')
  const identity = {experimentId: id(value.experimentId, 'experiment'), versionId: id(value.versionId, 'version'), presetId: id(value.presetId, 'preset')}
  ensure(Array.isArray(value.externalToolNames) && value.externalToolNames.every(name => id(name, 'external tool')) && new Set(value.externalToolNames).size === value.externalToolNames.length, 'Trusted external tool bindings are required')
  return {...identity, externalToolNames: [...value.externalToolNames].sort()}
}

function jsonContext(context) {
  const row = {
    sessionId: id(context.sessionId, 'session'), experimentId: id(context.experimentId ?? context.version?.experimentId, 'experiment'),
    versionId: id(context.versionId ?? context.version?.versionId, 'version'), presetId: id(context.presetId, 'preset'),
    turn: turnIdentity(context.turn), callId: id(context.callId ?? context.exec?.callId, 'call'),
    toolName: id(context.toolName ?? context.exec?.name, 'tool'), argumentsDigest: digest(context.argumentsDigest), callDigest: digest(context.callDigest),
    scopeId: id(context.scopeId, 'scope', 512),
  }
  ensure(row.callDigest === hash(canonical({sessionId: row.sessionId, experimentId: row.experimentId, versionId: row.versionId, presetId: row.presetId, toolName: row.toolName, argumentsDigest: row.argumentsDigest})), 'Call digest does not match its identity')
  ensure(row.scopeId === 'native-turn:' + hash(canonical({sessionId: row.sessionId, experimentId: row.experimentId, versionId: row.versionId, presetId: row.presetId, turn: row.turn})), 'Native task scope does not match its identity')
  return row
}
const sameVersion = (a, b) => ['sessionId', 'experimentId', 'versionId', 'presetId'].every(key => a[key] === b[key])
const sameTurn = (a, b) => a.turn === b.turn && a.seq === b.seq

/** alpha.2's guard-denial error does not carry concludeTurn's success marker.
 * Cancel only this exact live turn with the native hook cause; keep queued
 * input and the Agent/session alive for the human's continuation. Never await
 * whenIdle() from a synchronous guard or dispose the Agent to stop a turn. */
export function requestNativeTurnStop({ctx, agent, exec, turn, reason = 'authorization-required'} = {}) {
  ensure(['authorization-required', 'configuration-required', 'budget-boundary', 'policy-unavailable'].includes(reason), 'Invalid native stop reason')
  ensure(exec?.agent === agent && get(ctx, 'agents')?.get?.(agent?.id) === agent, 'Native stop belongs to another or stale Agent')
  ensure(typeof exec.signal?.aborted === 'boolean', 'Native caller cancellation signal is required')
  const current = nativeTurnIdentity(agent.session, ctx)
  if (turn !== undefined) ensure(sameTurn(current, turnIdentity(turn)), 'The native task changed before stopping')
  if (exec.signal.aborted) return {status: 'already-aborted', sessionId: agent.session.id, turn: current}
  ensure(typeof agent.cancel === 'function', 'Native current-turn cancellation is unavailable')
  sync(agent.cancel({kind: 'hook', reason: 'medical-creator:' + reason}, {keepInbox: true}), 'Native current-turn cancellation')
  ensure(exec.signal.aborted, 'Native current-turn cancellation was not confirmed by the caller signal')
  return {status: 'stop-requested', sessionId: agent.session.id, turn: current, method: 'agent.cancel', keepInbox: true, sessionDisposed: false}
}

/** Attach to one exact Agent at agent/created, using the Host-owned resolver.
 * resolveVersion(agent) returns null, or {experimentId,versionId,presetId,
 * externalToolNames}. Never infer ownership from a qn-med: prefix alone.
 * onExternalCall(context) must synchronously reserve the existing task budget
 * before returning undefined. A string is an alpha.2-compatible guard denial.
 * This helper owns no Agent loop and makes no model/credential/MCP calls. */
export function attachNativeSessionPolicy({ctx, agent, resolveVersion, isManagedChild = () => false, onExternalCall, onConfigurationRequired, isExternalCall} = {}) {
  ensure(typeof resolveVersion === 'function' && typeof isManagedChild === 'function' && typeof onExternalCall === 'function', 'Trusted native session policy callbacks are required')
  const resolved = sync(resolveVersion(agent), 'Managed version resolver')
  if (resolved == null) return {managed: false, dispose() {}}
  const initial = versionIdentity(resolved), initialSignature = canonical(initial)
  ensure(typeof agent?.ctx?.tools?.guard === 'function', 'Native Agent-scoped guards are required')
  ensure(typeof get(ctx, 'agents')?.get === 'function' && typeof get(ctx, 'agentPresets')?.presetForSession === 'function', 'Native Agent and preset identity APIs are required')
  const executions = new WeakMap(), tokens = new Map()
  let disposed = false, tokenTurn, deadlineTimer, deadlineAt
  const live = () => {
    ensure(!disposed && get(ctx, 'agents').get(agent.id) === agent, 'The native Agent is no longer live')
    const version = sync(resolveVersion(agent), 'Managed version resolver')
    ensure(canonical(versionIdentity(version)) === initialSignature, 'The managed preset binding changed')
    ensure(get(ctx, 'agentPresets').presetForSession(agent.session) === initial.presetId, 'The native session selected another preset')
    return version
  }
  const context = exec => {
    const version = live()
    ensure(exec?.agent === agent, 'Tool execution belongs to another Agent')
    ensure(typeof exec.signal?.aborted === 'boolean' && !exec.signal.aborted, 'The native execution has no live caller signal')
    const sessionId = id(agent.session?.id, 'session'), turn = nativeTurnIdentity(agent.session, ctx)
    id(exec.callId, 'call'); id(exec.name, 'tool')
    ensure(Object.hasOwn(exec, 'arguments'), 'Native execution arguments are required')
    const argumentsJson = canonical(exec.arguments)
    ensure(Buffer.byteLength(argumentsJson) <= 1024 * 1024, 'External arguments exceed the policy digest boundary')
    const argumentsDigest = hash(argumentsJson)
    const callDigest = hash(canonical({sessionId, experimentId: initial.experimentId, versionId: initial.versionId, presetId: initial.presetId, toolName: exec.name, argumentsDigest}))
    const scopeId = 'native-turn:' + hash(canonical({sessionId, experimentId: initial.experimentId, versionId: initial.versionId, presetId: initial.presetId, turn}))
    return Object.freeze({exec, agent, version, sessionId, presetId: initial.presetId, experimentId: initial.experimentId, versionId: initial.versionId, turn, scopeId, argumentsDigest, callDigest, callId: exec.callId, toolName: exec.name})
  }
  const stop = (exec, reason) => {
    clearTimeout(deadlineTimer); deadlineTimer = undefined; deadlineAt = undefined
    try { requestNativeTurnStop({ctx, agent, exec, reason: reason.includes('AUTHORIZATION_EXPIRED') || reason.includes('AUTHORIZATION_EXHAUSTED') ? 'budget-boundary' : 'authorization-required'}) }
    catch {
      // Capability fallback is only a request: alpha.2 does not transfer this
      // marker from a denied guard onto an error result. Do not claim a stop.
      try { if (typeof exec?.concludeTurn === 'function') exec.concludeTurn() } catch {}
    }
    return reason
  }
  const setDeadline = (current, until) => {
    ensure(Number.isSafeInteger(until) && until > 0, 'Invalid native task authorization deadline')
    if (deadlineAt !== undefined && deadlineAt <= until) return
    clearTimeout(deadlineTimer); deadlineAt = until
    const remaining = until - Date.now()
    ensure(remaining > 0 && remaining <= 2147483647, 'Native task authorization deadline is expired or unsupported')
    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined; deadlineAt = undefined
      try { requestNativeTurnStop({ctx, agent, exec: current.exec, turn: current.turn, reason: 'budget-boundary'}) } catch {}
    }, remaining)
    deadlineTimer.unref?.()
  }
  const off = agent.ctx.tools.guard(exec => {
    try {
      if (sync(isManagedChild(exec?.agent), 'Managed child ownership') === true) return undefined
      const eligible = isExternalCall
        ? sync(isExternalCall(exec, resolved), 'External call classifier')
        : initial.externalToolNames.includes(exec?.name) && !(exec.name === 'medical_mcp_connect' && exec.arguments?.action === 'status')
      ensure(typeof eligible === 'boolean', 'External call classification is unavailable')
      if (!eligible) return undefined
      const current = context(exec)
      if (!tokenTurn || !sameTurn(tokenTurn, current.turn)) { tokens.clear(); tokenTurn = current.turn; clearTimeout(deadlineTimer); deadlineTimer = undefined; deadlineAt = undefined }
      const denial = sync(onExternalCall(current), 'External tool authorization')
      if (denial !== undefined && !(plain(denial) && denial.allowed === true)) {
        return stop(exec, typeof denial === 'string' ? denial : '[TASK_AUTHORIZATION_REQUIRED] Confirm this external service in the current conversation before dispatch.')
      }
      if (denial?.deadlineAt !== undefined) setDeadline(current, denial.deadlineAt)
      executions.set(exec, current)
      if (typeof exec.token === 'symbol') tokens.set(exec.token, current)
      return undefined
    } catch (error) {
      const code = error?.code === 'NATIVE_TASK_IDENTITY_UNAVAILABLE' ? error.code : 'NATIVE_SESSION_POLICY_UNAVAILABLE'
      return stop(exec, `[${code}] External dispatch stopped because the current task policy could not be verified.`)
    }
  })
  const contextFor = exec => {
    const previous = executions.get(exec) ?? (typeof exec?.token === 'symbol' ? tokens.get(exec.token) : undefined)
    ensure(previous, 'The Host did not admit this exact native execution')
    const current = context(exec)
    ensure(current.callId === previous.callId && current.toolName === previous.toolName && current.callDigest === previous.callDigest && sameTurn(current.turn, previous.turn), 'Native configuration reporting identity changed')
    return current
  }
  const configurationContext = (exec, component, result) => {
    const current = contextFor(exec)
    ensure(current.toolName === 'medical_mcp_connect' && ['connect', 'reconnect'].includes(exec.arguments?.action), 'Only the admitted native connection tool may report missing configuration')
    ensure(plain(component) && component.entryId === exec.arguments.entryId && id(component.operationId, 'component operation'), 'Configuration component does not match the admitted connection')
    ensure(plain(result) && result.status === 'requires-configuration' && result.entryId === component.entryId && result.operationId === component.operationId && result.error?.code === 'MCP_CONFIGURATION_REQUIRED', 'Missing configuration requires a concrete native receipt')
    return current
  }
  return {
    managed: true,
    contextFor,
    requestTurnStop(exec, reason = 'configuration-required') {
      const current = contextFor(exec)
      return requestNativeTurnStop({ctx, agent, exec, turn: current.turn, reason})
    },
    configurationProof(exec, component, result) {
      const current = configurationContext(exec, component, result)
      const proof = Object.freeze({kind: 'native-configuration-required'})
      configurationProofs.set(proof, {context: current, component: {entryId: component.entryId, operationId: component.operationId}, verify: () => configurationContext(exec, component, result)})
      return proof
    },
    reportConfigurationRequired(exec, component, result) {
      const current = configurationContext(exec, component, result)
      return onConfigurationRequired?.(current, component, result)
    },
    dispose() { if (disposed) return; disposed = true; tokens.clear(); clearTimeout(deadlineTimer); if (typeof off === 'function') off() },
  }
}

/** Pure JSON continuation ledger for the Host store, not a model tool.
 * arm() is callable only from an authenticated human decision route. Claiming
 * covers one exact next native turn and preserves the original task scope;
 * it never authorizes all future tasks in a conversation. */
export function createNativeTaskContinuations({read, write, now = Date.now, newId = randomUUID, durationMs = 300000} = {}) {
  ensure(typeof read === 'function' && typeof write === 'function', 'Owned continuation persistence is required')
  ensure(Number.isSafeInteger(durationMs) && durationMs >= 1000 && durationMs <= 3600000, 'Invalid continuation duration')
  const clock = () => { const at = now(); ensure(Number.isSafeInteger(at) && at >= 0 && at <= 8640000000000000 - 3600000, 'Invalid continuation clock'); return at }
  const load = () => {
    const input = read()
    if (input === undefined) return {schemaVersion: 1, blocks: {}, dispatches: {}}
    ensure(plain(input) && input.schemaVersion === 1 && plain(input.blocks) && plain(input.dispatches), 'Continuation ledger cannot be read; refusing to reset it')
    for (const [key, row] of Object.entries(input.blocks)) {
      ensure(plain(row) && row.id === key && ['pending', 'armed', 'claimed'].includes(row.status), 'Invalid continuation record')
      jsonContext(row.context); id(row.scopeId, 'continuation task scope', 512); id(row.requestId, 'authorization request'); digest(row.pointDigest)
      ensure(row.pointDigest === hash(canonical({callDigest: row.context.callDigest, turn: row.context.turn, callId: row.context.callId})), 'Blocked call identity changed')
      if (row.status !== 'pending') ensure(Number.isSafeInteger(row.armedAt) && row.armedAt >= 0 && Number.isSafeInteger(row.durationMs) && row.durationMs >= 1000 && row.durationMs <= 3600000 && Number.isSafeInteger(row.expiresAt) && row.expiresAt === row.armedAt + row.durationMs, 'Invalid continuation boundary')
      if (row.status === 'claimed') {
        const claimed = jsonContext(row.claimed)
        ensure(sameVersion(row.context, claimed) && claimed.callDigest === row.context.callDigest && claimed.turn.turn === row.context.turn.turn + 1 && claimed.turn.seq > row.context.turn.seq, 'Continuation claim identity changed')
      }
    }
    for (const [key, row] of Object.entries(input.dispatches)) {
      ensure(plain(row) && ['outcome-unknown', 'no-external-operation'].includes(row.status), 'Invalid native dispatch reservation')
      jsonContext(row.context); id(row.scopeId, 'dispatch scope', 512)
      ensure(key === hash(canonical({scopeId: row.scopeId, callId: row.context.callId})), 'Native dispatch identity changed')
      if (row.status === 'no-external-operation') ensure(row.context.toolName === 'medical_mcp_connect' && plain(row.configuration) && id(row.configuration.entryId, 'component') && id(row.configuration.operationId, 'component operation'), 'Only a verified connection configuration failure can be undispatched')
    }
    // A follow-up service can block in an already resumed turn. Its physical
    // native identity remains that newer turn while its authorization task
    // scope comes only from a prior exact claimed continuation, never a caller
    // supplied replacement of context.scopeId.
    const originScope = context => Object.values(input.blocks).filter(row => row.status === 'claimed' && sameVersion(row.claimed, context) && sameTurn(row.claimed.turn, context.turn)).map(row => row.scopeId)
    for (const row of [...Object.values(input.blocks), ...Object.values(input.dispatches)]) {
      ensure(row.scopeId === row.context.scopeId || originScope(row.context).includes(row.scopeId), 'Stored task scope has no matching native continuation')
    }
    return clone(input)
  }
  const commit = state => { sync(write(clone(state)), 'Continuation persistence') }
  const claimedScope = (state, context) => {
    const matches = Object.values(state.blocks).filter(row => row.status === 'claimed' && sameVersion(row.claimed, context) && sameTurn(row.claimed.turn, context.turn))
    ensure(new Set(matches.map(row => row.scopeId)).size <= 1, 'Native continuation turn has conflicting task scopes')
    return matches[0]?.scopeId ?? null
  }
  const check = (state, context, scopeId) => {
    id(scopeId, 'dispatch scope', 512)
    const continuationScope = claimedScope(state, context)
    ensure(scopeId === context.scopeId || scopeId === continuationScope, 'Dispatch scope does not belong to this native task or its claimed continuation')
    const key = hash(canonical({scopeId, callId: context.callId}))
    if (Object.hasOwn(state.dispatches, key)) throw fail('NATIVE_CALL_ALREADY_RESERVED', 'This native call already has an unknown or completed dispatch; inspect its outcome before continuing.')
    if (continuationScope === scopeId && Object.values(state.dispatches).some(row => row.status !== 'no-external-operation' && row.scopeId === scopeId && row.context.callDigest === context.callDigest)) throw fail('NATIVE_CONTINUATION_REPLAY_BLOCKED', 'Continuation cannot replay an already dispatched call, including one with an unknown outcome.')
    return key
  }
  const recordBlock = (state, current, scopeId, requestId) => {
    const pointDigest = hash(canonical({callDigest: current.callDigest, turn: current.turn, callId: current.callId}))
    const previous = Object.values(state.blocks).find(row => row.pointDigest === pointDigest && row.requestId === requestId)
    if (previous) { ensure(previous.scopeId === scopeId && previous.status !== 'claimed', 'This blocked point has already been claimed or changed task scope'); return clone(previous) }
    const blockedId = 'native-block-' + id(newId(), 'continuation nonce', 120)
    ensure(!Object.hasOwn(state.blocks, blockedId), 'Duplicate continuation nonce')
    const row = {id: blockedId, status: 'pending', context: current, scopeId, requestId, pointDigest, createdAt: clock()}
    Object.defineProperty(state.blocks, blockedId, {value: row, enumerable: true, configurable: true, writable: true}); commit(state)
    return clone(row)
  }
  return {
    block({context, scopeId = context?.scopeId, requestId, dispatchState}) {
      ensure(dispatchState === 'not-dispatched', 'Only a known undispatched call can become a continuation')
      const current = jsonContext(context); id(requestId, 'authorization request')
      const state = load()
      check(state, current, scopeId)
      return recordBlock(state, current, scopeId, requestId)
    },
    blockConfiguration({proof, scopeId, requestId}) {
      const verified = configurationProofs.get(proof)
      ensure(verified, 'A live admitted native configuration receipt is required')
      const current = jsonContext(verified.verify()), state = load()
      id(requestId, 'configuration request'); id(scopeId, 'configuration task scope', 512)
      ensure(scopeId === current.scopeId || scopeId === claimedScope(state, current), 'Configuration scope does not belong to this native task')
      const key = hash(canonical({scopeId, callId: current.callId})), reservation = state.dispatches[key]
      ensure(reservation && reservation.context.callDigest === current.callDigest && reservation.context.toolName === 'medical_mcp_connect', 'Configuration recovery requires the admitted connection reservation')
      if (reservation.status === 'no-external-operation') ensure(canonical(reservation.configuration) === canonical(verified.component), 'Configuration recovery binding changed')
      reservation.status = 'no-external-operation'; reservation.configuration = clone(verified.component)
      // The existing authorization counter is intentionally untouched. This
      // only records the trusted local credential-read failure before native
      // transport startup, never refunds or replays an unknown business call.
      return recordBlock(state, current, scopeId, requestId)
    },
    arm({sessionId, blockedId, requestId, callDigest}) {
      id(sessionId, 'human session'); id(blockedId, 'blocked call'); id(requestId, 'authorization request'); digest(callDigest)
      const state = load(), row = state.blocks[blockedId]
      ensure(row && row.context.sessionId === sessionId && row.requestId === requestId && row.context.callDigest === callDigest, 'The human decision does not match this blocked call')
      if (row.status !== 'pending') return {status: row.status, blockedId: row.id, reused: true, expiresAt: row.expiresAt}
      row.status = 'armed'; row.armedAt = clock(); row.durationMs = durationMs; row.expiresAt = row.armedAt + durationMs; commit(state)
      return {status: 'armed', blockedId: row.id, expiresAt: row.expiresAt, automaticReplayAllowed: false}
    },
    claim(context) {
      const current = jsonContext(context), state = load(), at = clock()
      const prior = Object.values(state.blocks).find(row => row.status === 'claimed' && sameVersion(row.claimed, current) && sameTurn(row.claimed.turn, current.turn) && row.claimed.callId === current.callId)
      if (prior) throw fail('NATIVE_CONTINUATION_ALREADY_CLAIMED', 'This native continuation was already durably claimed.')
      const matches = Object.values(state.blocks).filter(row => row.status === 'armed' && row.expiresAt > at && sameVersion(row.context, current) && row.context.callDigest === current.callDigest && current.turn.turn === row.context.turn.turn + 1 && current.turn.seq > row.context.turn.seq)
      ensure(matches.length <= 1, 'Native continuation is ambiguous')
      if (!matches.length) return null
      const row = matches[0]; row.status = 'claimed'; row.claimed = current; row.claimedAt = at; commit(state)
      return {status: 'claimed', blockedId: row.id, requestId: row.requestId, scopeId: row.scopeId, originatingTurn: clone(row.context.turn), currentTurn: clone(current.turn), automaticReplayAllowed: false}
    },
    scopeFor(context) { const current = jsonContext(context); return claimedScope(load(), current) },
    checkDispatch({context, scopeId}) { check(load(), jsonContext(context), scopeId); return {status: 'not-reserved'} },
    reserveDispatch({context, scopeId}) {
      const current = jsonContext(context), state = load(), key = check(state, current, scopeId)
      Object.defineProperty(state.dispatches, key, {value: {scopeId, context: current, status: 'outcome-unknown', reservedAt: clock()}, enumerable: true, configurable: true, writable: true})
      commit(state)
      return {status: 'reserved', scopeId, callId: current.callId, outcome: 'unknown', automaticReplayAllowed: false}
    },
  }
}
