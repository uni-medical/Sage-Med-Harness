/** Thin opt-in driver over the installed native Agent/Session services. No model client. */
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { assertWorkflowPath, ensureWorkflowDirectory, workflowRedactor, type DelegationRequest } from './workflow-delegation.js'

const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const headerHash = (value: Record<string, unknown>): string => hash(JSON.stringify(Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))))
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const fail = (message: string): never => { throw Error(`Native workflow session: ${message}`) }
export interface NativeFileRef { path: string; sha256: string }
export interface NativeSessionIdentity {
  schemaVersion: 1; kind: 'dsh-workflow-native-session'; sessionId: string
  runId: string; contractSha256: string; taskId: string; selectedToolsSha256: string
  profile: string; home: string; cwd: string; runtimeEntry: string; runtimeVersion: string
  runtimeEntrySha256: string; configuration: NativeFileRef[]; configurationAbsent: string[]
}
export interface NativeSessionEvent { seq: number; type: string; data: unknown }
interface NativeLogState { seq: number; eventsSha256: string; lastTurnEndSeq: number | null }
export interface NativeRoundWitness {
  schemaVersion: 1; kind: 'dsh-workflow-native-round-witness'; identityRef: NativeFileRef
  runId: string; round: number; contractSha256: string; sessionId: string; phase: 'execute' | 'output-only'
  requestSha256: string; operation: 'created' | 'resumed'; completedAt: string
  startSeq: number; endSeq: number; eventsSha256: string; headerSha256: string
  headerEncoding: 'sorted-header-keys-v1'; stopReason: 'completed'; selection: Record<string, unknown>
}
export interface NativeDriverEnvelope {
  schemaVersion: 1; kind: 'dsh-workflow-native-driver-request'
  identity: NativeSessionIdentity; identityRef: NativeFileRef; requestPath: string; requestSha256: string
  round: number; phase: 'execute' | 'output-only'; witnessPath: string; previous?: NativeFileRef
}
export interface NativePreparationOptions { cwd: string; profile: string; home: string; runtimeEntry: string; runtimeVersion: string; patchPaths?: string[] }

/** This marker declares a protocol pairing, never a successful native resume. */
export function assertWorkflowNativeMarker(request: DelegationRequest, enabled: boolean): void {
  const marker = (request as DelegationRequest & { nativeExecution?: unknown }).nativeExecution
  const expected = { schemaVersion: 1, kind: 'dsh-workflow-native-execution', contextOwner: 'native-session' }
  if (enabled ? !isDeepStrictEqual(marker, expected) : marker !== undefined) fail('native executor/request capability mismatch')
}
async function checked(path: string, expected?: string): Promise<Buffer> {
  await assertWorkflowPath(path)
  const bytes = await readFile(path)
  if (bytes.length > 16_000_000 || expected !== undefined && hash(bytes) !== expected) fail(`file identity, digest or size mismatch: ${path}`)
  return bytes
}
function phase(request: DelegationRequest): 'execute' | 'output-only' { return request.continuation?.mode ?? 'execute' }
function requestBinding(request: DelegationRequest): void {
  assertWorkflowNativeMarker(request, true)
  if (request.submission !== 'structured' || !Number.isSafeInteger(request.round) || request.round < 1 || !request.runId || request.contractSha256 !== hash(JSON.stringify(request.contract))) fail('invalid structured task/contract/round')
  if (!isAbsolute(request.artifactRoot) || resolve(dirname(request.reportPath)) !== resolve(request.artifactRoot, `round-${request.round}`)) fail('round output escaped the task archive')
}
async function configurationRefs(options: NativePreparationOptions): Promise<{ configuration: NativeFileRef[]; configurationAbsent: string[] }> {
  const paths = [...(options.patchPaths ?? [])], configurationAbsent: string[] = []
  const optional = [resolve(options.home, 'cordis.patch.yml'), ...['package.json', 'cordis.yml', 'cordis.patch.yml'].map(name => resolve(options.home, 'profiles', options.profile, name))]
  for (const path of optional) {
    const info = await lstat(path).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
    if (info) paths.push(path); else configurationAbsent.push(path)
  }
  return { configuration: await Promise.all([...new Set(paths)].map(async path => ({ path: resolve(path), sha256: hash(await checked(path)) }))), configurationAbsent }
}
/** Reserve one round once. A failed/unknown intent can never silently become a new attempt. */
export async function prepareWorkflowNativeSession(request: DelegationRequest, options: NativePreparationOptions): Promise<{ path: string; envelope: NativeDriverEnvelope }> {
  requestBinding(request)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.profile) || [options.home, options.cwd, options.runtimeEntry].some(path => !isAbsolute(path)) || !options.runtimeVersion) fail('invalid native runtime identity')
  const roundRoot = resolve(request.artifactRoot, `round-${request.round}`), requestPath = join(roundRoot, 'request.json')
  const requestBytes = await checked(requestPath)
  if (!isDeepStrictEqual(JSON.parse(requestBytes.toString('utf8')), request)) fail('executor request differs from the sealed round request')
  const sessionRoot = join(request.artifactRoot, 'native-session'), identityPath = join(sessionRoot, 'identity.json')
  const base = { runId: request.runId, contractSha256: request.contractSha256, taskId: request.contract.id, selectedToolsSha256: hash(JSON.stringify(request.selectedTools)), profile: options.profile, home: resolve(options.home), cwd: resolve(options.cwd), runtimeEntry: resolve(options.runtimeEntry), runtimeVersion: options.runtimeVersion, runtimeEntrySha256: hash(await readFile(options.runtimeEntry)), ...await configurationRefs(options) }
  let identity: NativeSessionIdentity, identityBytes: Buffer
  if (request.round === 1) {
    await ensureWorkflowDirectory(sessionRoot)
    identity = { schemaVersion: 1, kind: 'dsh-workflow-native-session', sessionId: `dsh-med-${randomUUID()}`, ...base }
    identityBytes = Buffer.from(JSON.stringify(identity, null, 2))
    await writeFile(identityPath, identityBytes, { flag: 'wx', mode: 0o600 })
  } else {
    identityBytes = await checked(identityPath); identity = JSON.parse(identityBytes.toString('utf8')) as NativeSessionIdentity
    const { schemaVersion, kind, sessionId, ...previousBase } = identity
    if (schemaVersion !== 1 || kind !== 'dsh-workflow-native-session' || typeof sessionId !== 'string' || !isDeepStrictEqual(previousBase, base)) fail('task/profile/runtime identity changed; native resume refused')
  }
  const identityRef = { path: identityPath, sha256: hash(identityBytes) }
  const envelope: NativeDriverEnvelope = { schemaVersion: 1, kind: 'dsh-workflow-native-driver-request', identity, identityRef, requestPath, requestSha256: hash(requestBytes), round: request.round, phase: phase(request), witnessPath: join(roundRoot, 'native-session-witness.json') }
  if (request.round > 1) {
    const previousPath = join(request.artifactRoot, `round-${request.round - 1}`, 'native-session-witness.json'), bytes = await checked(previousPath)
    const priorRef = request.previous?.execution.nativeSession?.witness
    if (!priorRef || resolve(priorRef.path) !== resolve(previousPath) || priorRef.sha256 !== hash(bytes) || request.previous?.execution.nativeSession?.sessionId !== identity.sessionId) fail('previous witness differs from the sealed execution reference')
    const previous = JSON.parse(bytes.toString('utf8')) as NativeRoundWitness
    if (previous.kind !== 'dsh-workflow-native-round-witness' || previous.round !== request.round - 1 || previous.runId !== request.runId || previous.contractSha256 !== request.contractSha256 || previous.sessionId !== identity.sessionId || previous.stopReason !== 'completed' || !isDeepStrictEqual(previous.identityRef, identityRef)) fail('previous round has no compatible known completed witness')
    envelope.previous = { path: previousPath, sha256: hash(bytes) }
  }
  const path = join(roundRoot, 'native-session-intent.json')
  await writeFile(path, JSON.stringify(envelope, null, 2), { flag: 'wx', mode: 0o600 })
  return { path, envelope }
}

/** A log fingerprint, not a replacement native event/Inbox interpreter. */
export function validateNativeSessionLog(events: readonly NativeSessionEvent[], options: { requireCompleted?: boolean } = {}): NativeLogState {
  if (!Array.isArray(events) || events.length > 200_000) fail('invalid or oversized session event log')
  let lastTurnEndSeq: number | null = null, lastTurnStartSeq = -1
  for (const [seq, event] of events.entries()) {
    if (!object(event) || event.seq !== seq || typeof event.type !== 'string') fail('noncontiguous or invalid session event')
    if (event.type === 'turn/start') lastTurnStartSeq = seq
    if (event.type === 'turn/end') {
      if (!object(event.data) || !object(event.data.reason) || event.data.reason.kind !== 'completed') fail('native turn not known completed; unknown outcome cannot be replayed')
      lastTurnEndSeq = seq
    }
  }
  if (lastTurnStartSeq > (lastTurnEndSeq ?? -1)) fail('native session has an unfinished turn')
  if (options.requireCompleted && lastTurnEndSeq === null) fail('native session has no completed turn')
  const serialized = JSON.stringify(events)
  if (Buffer.byteLength(serialized) > 64_000_000) fail('native log exceeds bounded inspection')
  return { seq: events.length, eventsSha256: hash(serialized), lastTurnEndSeq }
}

interface NativeSession { id: string; header: Record<string, unknown>; events: readonly NativeSessionEvent[]; seq: number }
interface NativeAgent { id: string; session: NativeSession; status: string; inbox: { hasPending: boolean }; followup(message: unknown): void; whenIdle(): Promise<void> }
export interface NativeDriverContext {
  agents: { create(options: object): Promise<{ agent: NativeAgent }>; resume(options: object): Promise<{ agent: NativeAgent }> }
  sessions: { flush(session: NativeSession): Promise<void> }
  sessionPersistence: { readFrom(id: string, fromSeq: number): Promise<{ meta: Record<string, unknown>; events: readonly NativeSessionEvent[] }> }
  agentDefaultModel: { currentSelection(): Record<string, unknown> }
  dshMedWorkflowToolsReady: { requestPath: string; requestSha256: string; runId: string; round: number; phase: string; contractSha256: string }
}
export interface NativeDriverDependencies { createUserMessage(input: object): unknown; installModelSelection(ctx: unknown, state: object): void }
interface NativeSetupContext {
  agent: NativeAgent
  on(name: string, listener: (_payload: unknown, next: () => Promise<unknown>) => Promise<unknown>, prepend: boolean): unknown
  tools: { guard(check: () => string | undefined): unknown }
}
export async function readWorkflowNativeDriverRequest(path: string): Promise<{ envelope: NativeDriverEnvelope; request: DelegationRequest }> {
  const envelope = JSON.parse((await checked(path)).toString('utf8')) as NativeDriverEnvelope
  if (envelope.schemaVersion !== 1 || envelope.kind !== 'dsh-workflow-native-driver-request') fail('unsupported driver request')
  const request = JSON.parse((await checked(envelope.requestPath, envelope.requestSha256)).toString('utf8')) as DelegationRequest
  requestBinding(request)
  if (resolve(path) !== resolve(request.artifactRoot, `round-${request.round}`, 'native-session-intent.json') || envelope.round !== request.round || envelope.phase !== phase(request) || resolve(envelope.witnessPath) !== resolve(request.artifactRoot, `round-${request.round}`, 'native-session-witness.json')) fail('driver intent round/phase/path mismatch')
  const identity = JSON.parse((await checked(envelope.identityRef.path, envelope.identityRef.sha256)).toString('utf8')) as NativeSessionIdentity
  if (resolve(envelope.identityRef.path) !== resolve(request.artifactRoot, 'native-session/identity.json') || !isDeepStrictEqual(identity, envelope.identity) || identity.runId !== request.runId || identity.contractSha256 !== request.contractSha256 || identity.taskId !== request.contract.id || identity.selectedToolsSha256 !== hash(JSON.stringify(request.selectedTools))) fail('driver identity mismatch')
  if (hash(await readFile(identity.runtimeEntry)) !== identity.runtimeEntrySha256) fail('native runtime entry changed')
  for (const config of identity.configuration) await checked(config.path, config.sha256)
  for (const absent of identity.configurationAbsent) {
    const exists = await lstat(absent).then(() => true, error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error })
    if (exists) fail('previously absent native configuration appeared')
  }
  return { envelope, request }
}
/** Testable driver; resume is called only after immutable cold-log validation and tools-ready handshake. */
export async function runWorkflowNativeDriver(ctx: NativeDriverContext, envelope: NativeDriverEnvelope, request: DelegationRequest, dependencies: NativeDriverDependencies): Promise<{ output: string; witness: NativeRoundWitness }> {
  requestBinding(request)
  if (envelope.round !== request.round || envelope.phase !== phase(request) || envelope.identity.runId !== request.runId || envelope.identity.contractSha256 !== request.contractSha256 || envelope.identity.taskId !== request.contract.id) fail('driver task/round/phase identity mismatch')
  const expectedReady = { requestPath: envelope.requestPath, requestSha256: envelope.requestSha256, runId: request.runId, round: request.round, phase: envelope.phase, contractSha256: request.contractSha256 }
  if (!isDeepStrictEqual(ctx.dshMedWorkflowToolsReady, expectedReady) || typeof ctx.agents?.create !== 'function' || typeof ctx.agents?.resume !== 'function' || typeof ctx.sessionPersistence?.readFrom !== 'function') fail('native capability or exact round tools-ready handshake unavailable')
  const selection = ctx.agentDefaultModel.currentSelection()
  if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') fail('native default model selection unavailable')
  let previous: NativeRoundWitness | undefined, priorEvents: readonly NativeSessionEvent[] = []
  if (envelope.previous) {
    if (resolve(envelope.previous.path) !== resolve(request.artifactRoot, `round-${request.round - 1}`, 'native-session-witness.json')) fail('previous witness path mismatch')
    if (!isDeepStrictEqual(envelope.previous, request.previous?.execution.nativeSession?.witness)) fail('previous witness is not the sealed execution reference')
    previous = JSON.parse((await checked(envelope.previous.path, envelope.previous.sha256)).toString('utf8')) as NativeRoundWitness
    if (previous.round !== request.round - 1 || previous.runId !== request.runId || previous.sessionId !== envelope.identity.sessionId || previous.contractSha256 !== request.contractSha256 || previous.stopReason !== 'completed' || !isDeepStrictEqual(previous.identityRef, envelope.identityRef) || !isDeepStrictEqual(previous.selection, selection)) fail('previous witness/model identity mismatch')
    // Public detached physical-prefix read: no crash repair, preparation cache or virtual lifecycle marker.
    const stored = await ctx.sessionPersistence.readFrom(envelope.identity.sessionId, 0), state = validateNativeSessionLog(stored.events, { requireCompleted: true })
    if (state.seq !== previous.endSeq || state.eventsSha256 !== previous.eventsSha256 || previous.headerEncoding !== 'sorted-header-keys-v1' || headerHash(stored.meta) !== previous.headerSha256 || stored.meta.id !== envelope.identity.sessionId || stored.meta.cwd !== envelope.identity.cwd) fail('durable session changed since the completed round')
    priorEvents = stored.events
  } else if (request.round !== 1) fail('native continuation has no previous witness')
  let admitted = false
  const assertPrepared = (agent: NativeAgent): void => {
    if (agent.id !== envelope.identity.sessionId || agent.session.id !== envelope.identity.sessionId || agent.session.header.cwd !== envelope.identity.cwd || agent.inbox.hasPending || agent.status !== 'idle') fail('native prepared Agent identity or quiescence mismatch')
    const lifecycle = agent.session.events.slice(priorEvents.length)
    if (!isDeepStrictEqual(agent.session.events.slice(0, priorEvents.length), priorEvents) || lifecycle.length > 1 || lifecycle.some(event => event.type !== 'session/end-seed' || !isDeepStrictEqual(event.data, {}))) fail('native prepared session changed before publication')
    if (previous && headerHash(agent.session.header) !== previous.headerSha256) fail('native prepared session header changed')
    validateNativeSessionLog(agent.session.events, { requireCompleted: previous !== undefined })
  }
  const common = { agentOptions: { provider: selection.provider, model: selection.model }, setup: (candidate: unknown) => {
    const agentCtx = candidate as NativeSetupContext
    if (!agentCtx?.agent || typeof agentCtx.on !== 'function' || typeof agentCtx.tools?.guard !== 'function') fail('native unpublished setup/admission capability unavailable')
    assertPrepared(agentCtx.agent)
    // The native public setup/commit boundary precedes publication and loop start.
    // A concurrent cold-log revision or a publish listener cannot make an unowned model/tool call.
    const gate = async (_payload: unknown, next: () => Promise<unknown>): Promise<unknown> => { if (!admitted) fail('native admission is closed before owned followup'); return await next() }
    agentCtx.on('agent/pre-step', gate, true)
    agentCtx.on('agent/request', gate, true)
    agentCtx.tools.guard(() => admitted ? undefined : 'Native workflow admission is closed')
    dependencies.installModelSelection(agentCtx, { current: selection, assembled: undefined })
    return { commit: () => assertPrepared(agentCtx.agent) }
  } }
  const { agent } = previous ? await ctx.agents.resume({ resumeSessionId: envelope.identity.sessionId, ...common }) : await ctx.agents.create({ sessionId: envelope.identity.sessionId, meta: { cwd: envelope.identity.cwd, delegationDepth: 0 }, ...common })
  await agent.whenIdle()
  // No input is delivered if native setup introduced unknown work or changed the stored prefix.
  if (agent.id !== envelope.identity.sessionId || agent.session.id !== envelope.identity.sessionId || agent.session.header.cwd !== envelope.identity.cwd || agent.status !== 'idle' || agent.inbox.hasPending) fail('native Agent identity or quiescence mismatch')
  const startupPolicyTypes = ['permission/preset', 'sandbox/mode', 'approval/policy']
  const safeStartup = (event: NativeSessionEvent): boolean => {
    if (event.type === 'session/end-seed') return isDeepStrictEqual(event.data, {})
    if (!startupPolicyTypes.includes(event.type) || !object(event.data)) return false
    // Native policy plugins log their configured selection after publication.
    // Restored sessions may only repeat the identical already-witnessed selection.
    return !previous || isDeepStrictEqual(priorEvents.findLast(item => item.type === event.type)?.data, event.data)
  }
  const startup = agent.session.events.slice(priorEvents.length)
  if (!isDeepStrictEqual(agent.session.events.slice(0, priorEvents.length), priorEvents) || startup.filter(event => event.type === 'session/end-seed').length > 1 || startup.some(event => !safeStartup(event))) fail('native startup introduced unexpected durable work')
  validateNativeSessionLog(agent.session.events, { requireCompleted: previous !== undefined })
  const startSeq = agent.session.seq
  admitted = true
  try {
    agent.followup(dependencies.createUserMessage({ content: [{ type: 'text', text: request.prompt }], source: { kind: 'user' } }))
    await agent.whenIdle()
  } finally { admitted = false }
  if (agent.status !== 'idle' || agent.inbox.hasPending) fail('native Agent did not reach quiescence')
  const state = validateNativeSessionLog(agent.session.events, { requireCompleted: true })
  if (state.lastTurnEndSeq === null || state.lastTurnEndSeq < startSeq) fail('native run did not complete a new turn')
  await ctx.sessions.flush(agent.session)
  const persisted = await ctx.sessionPersistence.readFrom(agent.id, 0)
  if (!isDeepStrictEqual(persisted.events, agent.session.events) || !isDeepStrictEqual(persisted.meta, agent.session.header)) fail('native persisted state differs after flush')
  const witness: NativeRoundWitness = { schemaVersion: 1, kind: 'dsh-workflow-native-round-witness', identityRef: envelope.identityRef, runId: request.runId, round: request.round, contractSha256: request.contractSha256, sessionId: agent.id, phase: envelope.phase, requestSha256: envelope.requestSha256, operation: previous ? 'resumed' : 'created', completedAt: new Date().toISOString(), startSeq, endSeq: state.seq, eventsSha256: state.eventsSha256, headerSha256: headerHash(persisted.meta), headerEncoding: 'sorted-header-keys-v1', stopReason: 'completed', selection }
  await writeFile(envelope.witnessPath, JSON.stringify(witness, null, 2), { flag: 'wx', mode: 0o600 })
  const texts = agent.session.events.slice(startSeq).filter(event => event.type === 'assistant/message').flatMap(event => object(event.data) && object(event.data.message) && Array.isArray(event.data.message.content) ? [event.data.message.content.filter(block => object(block) && block.type === 'text' && typeof block.text === 'string').map(block => (block as { text: string }).text).join('')] : []).filter(Boolean)
  return { output: texts.at(-1) ?? '', witness }
}

export const name = 'dsh-med-native-workflow-driver'
export const inject = ['agents', 'sessions', 'agentDefaultModel', 'sessionPersistence', 'dshMedWorkflowToolsReady']
export function apply(ctx: NativeDriverContext & { get(name: string): unknown }, config: { intentPath?: string }): void {
  const exit = ctx.get('appExit')
  if (typeof exit !== 'function' || typeof config.intentPath !== 'string') fail('native driver requires the launcher and explicit intent')
  const requestExit = exit as (code: number) => void
  const redact = workflowRedactor(process.env)
  void (async () => {
    const loader = ctx.get('loader') as { await?(): Promise<void> } | undefined
    await loader?.await?.()
    const { envelope, request } = await readWorkflowNativeDriverRequest(config.intentPath!)
    if (resolve(process.cwd()) !== envelope.identity.cwd || !process.env.DSH_HOME || resolve(process.env.DSH_HOME) !== envelope.identity.home) fail('native host cwd/home differs from intent')
    const require = createRequire(envelope.identity.runtimeEntry)
    const llm = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href) as NativeDriverDependencies
    const agents = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-agent')).href) as NativeDriverDependencies
    const result = await runWorkflowNativeDriver(ctx, envelope, request, { createUserMessage: llm.createUserMessage, installModelSelection: agents.installModelSelection })
    process.stdout.write(result.output + '\n'); requestExit(0)
  })().catch(error => { process.stderr.write(redact(`dsh-med native driver: ${error instanceof Error ? error.message : String(error)}\n`)); requestExit(1) })
}
