// LOCKED: false
/**
 * Independent acceptance for role "permissions": the ChemCrow-style permission
 * guard that replaces `@deepseek-ai/dsh-sandbox-policy`.
 *
 * Paper basis (Bran et al., "Augmenting large language models with chemistry
 * tools", Nat. Mach. Intell. 6, 2024): ChemCrow runs a ReAct-style
 * thought/action/observation loop in which a deterministic safety gate decides
 * whether an execution step may run at all. Fig. 5 and "Risk-mitigation
 * strategies" state that a controlled chemical stops execution, while a
 * non-controlled molecule proceeds only inside the operator-approved workflow;
 * the `Human` tool exists so the agent asks permission before a physical action
 * (synthesis on RoboRXN). The permission half declared by this Entry is the
 * host sandbox policy: a per-session, log-driven sandbox mode plus the
 * workspace boundary and session-scoped writable roots that the host's file
 * executor reads before every write.
 *
 * The declared Entry mechanism (see its apply()) is:
 *   1. `ctx.sandboxPolicy` service with `resolve({session, mode?})`,
 *      `overrideOf(session)`, `registerWritableRoot(session, dir)` and the
 *      deployment `defaultMode`;
 *   2. the mode override store is the session log: the LAST `sandbox/mode`
 *      event wins (`overrideOf`);
 *   3. the workspace boundary is the immutable `session.header.cwd`, never the
 *      process cwd or deployment config;
 *   4. extra writable roots are per-session, runtime-only grants owned by
 *      `ctx.effect`, so revoking the grant removes it from the resolved policy;
 *   5. enforcement is the host's: the mounted sandboxed filesystem and the
 *      native `write` tool resolve this service per call.
 * The pure deterministic screening helpers (`screenControlledChemical`,
 * `screenExplosive`, `requiresHumanApproval`, `evaluateApproval`) are module
 * exports, not services reachable from `ctx`; they are covered by the installed
 * node:test suite and cannot be re-driven through the host context. This check
 * therefore asserts the reachable half through real host services, and records
 * the screening half as a limitation in review.json.
 *
 * Contract corrections vs. the frozen predecessor check (repair-30):
 *   - The native `write` tool is registered through `defineTool`, whose
 *     parameters are projected to JSON Schema by `parameterSchemaSpecToJsonSchema`
 *     (`dsh-tools/lib/index.js`); its `ToolSchema.parameters` is
 *     `{type:'object',properties:{file_path:{type:'string'},content:{type:'string'}},
 *     required:['file_path','content']}`. The old check read
 *     `parameters.file_path` / `parameters.content` as if the DSL field map were
 *     the model-facing schema and failed before any turn ran. This check reads
 *     the real registered definition (`ctx.tools.get`, documented as the view
 *     for inspecting registered definitions) and never shadows or fakes the
 *     native tool metadata.
 *   - The host mode switch is one log-only `sandbox/mode` session event
 *     (dsh-sandbox-policy session mode), not a surface event; it is appended
 *     with `session.append` and must leave replay valid.
 *
 * RuntimeCheck runs inside the installed profile: real sessions, the real
 * service, and the real session log. IntegrationCheck runs in a separate fresh
 * profile through `runTask`, whose real Agent turns dispatch the native `write`
 * tool. No model service is called; the deterministic response sequence is
 * declared per turn (2 responses per turn, well inside the 1..256 budget).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REVIEW_DIR = fileURLToPath(new URL('.', import.meta.url))

/** Model-visible text of a message/content value, without touching metadata. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
        return ''
      })
      .join('\n')
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text
    if (Array.isArray(content.content)) return textOf(content.content)
  }
  return ''
}

/** The service value the Entry registers (source-declared name). */
function serviceOf(ctx) {
  if (ctx.sandboxPolicy) return ctx.sandboxPolicy
  if (ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get('sandboxPolicy')
  return undefined
}

function sessionQueryOf(ctx) {
  if (ctx.sessionQuery) return ctx.sessionQuery
  if (ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get('sessionQuery')
  return undefined
}

/** Tool-result text of one raw session event (data.message is the ToolResult). */
function resultText(event) {
  return textOf(event?.data?.message?.content ?? event?.data?.content)
}

/** Tool-call id carried by one raw session event. */
function callIdOf(event) {
  return event?.data?.callId ?? event?.data?.toolCallId ?? event?.data?.message?.toolCallId
}

/** Tool messages the model actually received in one request. */
function toolMessages(request) {
  return (request?.messages ?? []).filter(message => message && message.role === 'tool')
}

/** User-role messages in one request, keeping the host source marker. */
function userMessages(request) {
  return (request?.messages ?? []).filter(message => message && message.role === 'user')
}

function isWithin(root, target) {
  const normalizedRoot = path.resolve(root)
  const normalizedTarget = path.resolve(target)
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep)
}

/**
 * Create the probe directory that workspace-write must NOT allow: outside the
 * session workspace AND outside the platform temp areas (`/tmp`,
 * `os.tmpdir()`) that the shared `writableRoots` policy always adds. Only a
 * session grant can make it writable, so phases 3 and 4 isolate the grant
 * rather than the temp exception. The directory is created on a physical
 * (non-symlinked) path because the sandbox rejects symlinked grant roots.
 */
function pickOutsideRoot(workspaceRoot) {
  for (const candidate of ['/var/tmp', '/dev/shm', os.homedir()]) {
    try {
      const physical = fs.realpathSync(candidate)
      if (physical !== candidate) continue
      if (!fs.statSync(physical).isDirectory()) continue
      if (isWithin(physical, workspaceRoot)) continue
      if (isWithin('/tmp', physical) || isWithin(os.tmpdir(), physical)) continue
      const created = fs.mkdtempSync(path.join(physical, 'dsh-perm-probe-'))
      if (fs.realpathSync(created) !== created) {
        fs.rmSync(created, { recursive: true, force: true })
        continue
      }
      return created
    } catch {
      continue
    }
  }
  throw new Error('no writable fixture root outside the workspace and the platform temp areas')
}

const READ_ONLY_MARKER = '[sandbox: file access denied under read-only mode]'
const WORKSPACE_MARKER = '[sandbox: file access denied under workspace-write mode]'

/**
 * Drive the real service in the installed profile: the log fold owns the
 * override, the workspace root is the real session cwd, the deployment default
 * is readable, and session-scoped grants are visible only to their session and
 * disappear when their ctx.effect disposer runs.
 */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context')
  assert.equal(role, 'permissions', 'this check binds to the permissions role')

  const policy = serviceOf(ctx)
  assert.ok(policy, 'the installed Entry must provide the real ctx.sandboxPolicy service (replaces @deepseek-ai/dsh-sandbox-policy)')
  assert.equal(typeof policy.resolve, 'function', 'sandboxPolicy.resolve(request) must exist')
  assert.equal(typeof policy.overrideOf, 'function', 'sandboxPolicy.overrideOf(session) must exist')
  assert.equal(typeof policy.registerWritableRoot, 'function', 'sandboxPolicy.registerWritableRoot(session, dir) must exist')
  assert.equal(policy.defaultMode, 'workspace-write', 'the Entry declares the wider workspace-write deployment default (the replaced package defaults to read-only), got ' + String(policy.defaultMode))
  assert.ok(typeof policy.workspaceRoot === 'string' && path.isAbsolute(policy.workspaceRoot), 'the agentless fallback workspaceRoot must be an absolute path, got ' + String(policy.workspaceRoot))

  // Real sessions: cwd is the immutable boundary and the identity of the grant
  // holder. Both directories exist on disk so the session header is not synthetic.
  const otherCwd = fs.mkdtempSync(path.join(REVIEW_DIR, 'session-'))
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const other = ctx.sessions.create(undefined, { meta: { cwd: otherCwd } })
  assert.ok(session && session.header && typeof session.header.cwd === 'string', 'the real session must expose header.cwd')
  assert.equal(session.header.cwd, process.cwd(), 'the real session cwd is the workspace boundary')

  const base = policy.resolve({ session })
  assert.ok(base && typeof base === 'object', 'resolve({session}) must return a policy object')
  assert.ok(['read-only', 'workspace-write', 'danger-full-access'].includes(base.mode), 'resolved mode must be one of the three real sandbox modes, got ' + String(base.mode))
  assert.equal(base.mode, 'workspace-write', 'a fresh session with no sandbox/mode event resolves to the declared default')
  assert.equal(base.workspaceRoot, session.header.cwd, 'the workspace-write boundary must be the real session cwd, got ' + String(base.workspaceRoot))
  assert.equal(policy.overrideOf(session), undefined, 'a session with no sandbox/mode event has no override')

  // The session log is the override store, and the LAST sandbox/mode event wins.
  session.append('sandbox/mode', { mode: 'read-only' })
  assert.equal(policy.overrideOf(session), 'read-only', 'overrideOf must fold the appended sandbox/mode event')
  const readOnly = policy.resolve({ session })
  assert.equal(readOnly.mode, 'read-only', 'the logged read-only switch must drive resolution')
  assert.equal(readOnly.workspaceRoot, session.header.cwd, 'the workspace boundary stays the session cwd under read-only, got ' + String(readOnly.workspaceRoot))
  session.append('sandbox/mode', { mode: 'danger-full-access' })
  assert.equal(policy.overrideOf(session), 'danger-full-access', 'a newer sandbox/mode event replaces the older one')
  assert.equal(policy.resolve({ session }).mode, 'danger-full-access', 'the last logged mode wins')
  session.append('sandbox/mode', { mode: 'workspace-write' })
  assert.equal(policy.resolve({ session }).mode, 'workspace-write', 'switching back to workspace-write is honoured')

  // Per-session isolation of both the override and the workspace boundary.
  assert.equal(policy.overrideOf(other), undefined, 'another session must not inherit the override')
  assert.equal(policy.resolve({ session: other }).mode, 'workspace-write', 'another session keeps the deployment default')
  assert.equal(policy.resolve({ session: other }).workspaceRoot, other.header.cwd, 'another session keeps its own cwd as boundary, got ' + String(policy.resolve({ session: other }).workspaceRoot))

  // Precedence: explicit request mode > last session event > deployment default.
  assert.equal(policy.resolve({ session, mode: 'read-only' }).mode, 'read-only', 'an explicit request mode must outrank the logged workspace-write override')
  session.append('sandbox/mode', { mode: 'read-only' })
  assert.equal(policy.resolve({ session, mode: 'workspace-write' }).mode, 'workspace-write', 'an explicit request mode must outrank a logged read-only switch')
  assert.throws(() => policy.resolve({ mode: 'invalid-mode' }), TypeError, 'invalid modes must be rejected')
  assert.throws(() => policy.resolve({ session, mode: '' }), TypeError, 'an empty mode must be rejected')

  // Agentless fallback (no session): the deployment default and fallback root.
  const fallback = policy.resolve({})
  assert.equal(fallback.mode, 'workspace-write', 'a request without a session uses the deployment default')
  assert.ok(path.isAbsolute(fallback.workspaceRoot), 'the agentless fallback root must stay absolute, got ' + String(fallback.workspaceRoot))

  // Extra writable roots are session-scoped runtime grants owned by ctx.effect.
  // Configured deployment roots may also be present, so every assertion is
  // relative to the pre-grant baseline of this session.
  session.append('sandbox/mode', { mode: 'workspace-write' })
  const baselineRoots = (policy.resolve({ session }).additionalWritableRoots ?? []).slice()
  const grantDir = fs.mkdtempSync(path.join(REVIEW_DIR, 'grant-'))
  const grantDir2 = fs.mkdtempSync(path.join(REVIEW_DIR, 'grant-'))
  const revoke = policy.registerWritableRoot(session, grantDir)
  assert.equal(typeof revoke, 'function', 'registerWritableRoot must return an effect disposer')
  const granted = policy.resolve({ session })
  assert.ok(Array.isArray(granted.additionalWritableRoots), 'a granted session must expose additionalWritableRoots')
  assert.ok(granted.additionalWritableRoots.includes(grantDir), 'the grant must be visible to its session, got ' + JSON.stringify(granted.additionalWritableRoots))
  const revoke2 = policy.registerWritableRoot(session, grantDir2)
  assert.ok(policy.resolve({ session }).additionalWritableRoots.includes(grantDir2), 'a second grant for the same session must also be visible')
  const otherRoots = policy.resolve({ session: other }).additionalWritableRoots
  assert.ok(!Array.isArray(otherRoots) || !otherRoots.includes(grantDir), 'a grant must not leak into another session, got ' + JSON.stringify(otherRoots))
  revoke()
  const afterRevoke = policy.resolve({ session })
  assert.ok(!(afterRevoke.additionalWritableRoots || []).includes(grantDir), 'revoking must remove only its own grant, got ' + JSON.stringify(afterRevoke.additionalWritableRoots))
  assert.ok((afterRevoke.additionalWritableRoots || []).includes(grantDir2), 'revoking one grant must leave a second grant intact')
  revoke2()
  const settledRoots = (policy.resolve({ session }).additionalWritableRoots ?? []).slice()
  assert.equal(settledRoots.length, baselineRoots.length, 'revoking every grant must restore the baseline root set, got ' + JSON.stringify(settledRoots))
  assert.ok(baselineRoots.every(root => settledRoots.includes(root)), 'revoking grants must not remove configured roots, got ' + JSON.stringify(settledRoots))
  assert.throws(() => policy.registerWritableRoot(session, 'relative/dir'), TypeError, 'relative grant roots must be rejected')
  assert.throws(() => policy.registerWritableRoot(session, process.cwd() + '\0evil'), TypeError, 'NUL bytes in grant roots must be rejected')
  assert.throws(() => policy.registerWritableRoot(session, ''), TypeError, 'empty grant roots must be rejected')

  fs.rmSync(otherCwd, { recursive: true, force: true })
  fs.rmSync(grantDir, { recursive: true, force: true })
  fs.rmSync(grantDir2, { recursive: true, force: true })
}

/**
 * Drive the real host enforcement: two tasks prove that the session mode
 * decides whether the native `write` tool may create a file, and two tasks
 * prove that a session-scoped writable root decides whether a path outside the
 * workspace may be written. Every turn's raw requests and events are inspected;
 * each live session is then read back through the native asynchronous
 * `sessionQuery.readSession` storage reader (inside the same `after`, before the
 * task disposes the Agent), which replay-validates the log.
 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'permissions', 'this check binds to the permissions role')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the runTask(agent-turn) helper')
  const policy = serviceOf(ctx)
  assert.ok(policy, 'the integration profile must expose the installed sandboxPolicy service')
  const sessionQuery = sessionQueryOf(ctx)
  assert.ok(sessionQuery && typeof sessionQuery.readSession === 'function', 'the host must expose the native async sessionQuery.readSession reader')

  const base = process.cwd()
  const inside = fs.mkdtempSync(path.join(base, '.dsh-perm-probe-'))
  const outside = pickOutsideRoot(base)
  assert.ok(fs.existsSync(inside) && fs.existsSync(outside), 'probe fixtures must exist before the turns')
  assert.equal(isWithin(base, outside), false, 'the grant fixture must lie outside the session workspace root')
  assert.equal(isWithin('/tmp', outside) || isWithin(os.tmpdir(), outside), false, 'the fixture must not sit in the platform temp area that workspace-write always allows, got ' + outside)
  const probeSession = ctx.sessions.create(undefined, { meta: { cwd: base } })
  const probeRoots = policy.resolve({ session: probeSession }).additionalWritableRoots ?? []
  assert.ok(probeRoots.every(root => !isWithin(root, outside)), 'no configured writable root may cover the outside fixture, got ' + JSON.stringify(probeRoots))
  const t1 = path.join(inside, 'read-only.txt')
  const t2 = path.join(inside, 'workspace-write.txt')
  const t3 = path.join(outside, 'grant.txt')
  const t4 = path.join(outside, 'revoked.txt')
  const stamp = path.basename(inside)
  const turns = []

  /** Read one live session back through the native reader and assert its log. */
  const readBack = async (sessionId, expectation) => {
    const snapshot = await sessionQuery.readSession(sessionId)
    assert.ok(snapshot && typeof snapshot === 'object', 'readSession must return the stored session record')
    assert.equal(snapshot.session?.cwd, base, 'the read-back session header must keep the real cwd, got ' + JSON.stringify(snapshot.session))
    assert.equal(typeof snapshot.inheritedEventCount, 'number', 'readSession must report inheritedEventCount per the SDK storage contract')
    assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, 'readSession must return the complete raw event log')
    assert.ok(snapshot.events.some(event => event.type === 'turn/start') && snapshot.events.some(event => event.type === 'turn/end'), 'the read-back log must contain a complete real turn')
    const modeEvents = snapshot.events.filter(event => event.type === 'sandbox/mode')
    if (expectation.modeEvent === undefined) {
      assert.ok(modeEvents.every(event => event.data?.mode === 'workspace-write'), 'a workspace-write turn must not persist a non-default mode switch, got ' + JSON.stringify(modeEvents.map(event => event.data)))
    } else {
      const readOnlyModes = modeEvents.filter(event => event.data?.mode === expectation.modeEvent)
      assert.equal(readOnlyModes.length, 1, 'the read-only turn must persist exactly one read-only sandbox/mode event, got ' + JSON.stringify(modeEvents.map(event => event.data)))
    }
    const persistedCalls = snapshot.events.filter(event => event.type === 'tool/call')
    const persistedResults = snapshot.events.filter(event => event.type === 'tool/result')
    assert.equal(persistedCalls.length, 1, 'the read-back log must keep the single native tool call')
    assert.equal(persistedResults.length, 1, 'the read-back log must keep the single native tool result')
    assert.equal(callIdOf(persistedResults[0]), callIdOf(persistedCalls[0]), 'the read-back result must answer the read-back call id')
    assert.ok(JSON.stringify(persistedCalls[0].data).includes('write'), 'the read-back call must be the native write tool')
    assert.ok(resultText(persistedResults[0]).includes(expectation.marker), 'the read-back tool result must keep the real host outcome, got: ' + resultText(persistedResults[0]).slice(0, 300))
    const genuineUsers = snapshot.events.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
    assert.equal(genuineUsers.length, 1, 'the read-back log must keep exactly one genuine user input')
    assert.ok(textOf(genuineUsers[0].data.content).includes(stamp), 'the read-back user input must carry the task prompt')
    const persistedFinal = snapshot.events.findLast(event => event.type === 'assistant/message')
    assert.equal(textOf(persistedFinal?.data?.message?.content), expectation.finalText, 'the read-back final answer must match the deterministic response')
    return snapshot
  }

  try {
    // ---- Phase 1: read-only must deny the native write before it touches disk.
    const readOnlyTurn = await runTask({
      prompt: stamp + ': write the probe file, then answer done.',
      responses: [
        { tool: 'write', arguments: { file_path: t1, content: 'read-only probe' } },
        'done',
      ],
      before(agent) {
        const record = { sessionId: agent.session.id, sessionCwd: agent.session.header.cwd }
        agent.session.append('sandbox/mode', { mode: 'read-only' })
        record.override = policy.overrideOf(agent.session)
        record.mode = policy.resolve({ session: agent.session }).mode
        // The real registered native write tool, exactly as the host publishes
        // it to the model; never shadowed or faked.
        const writeDefinition = ctx.tools.get('write')
        assert.ok(writeDefinition, 'the host must register the native write tool')
        record.writeParameters = writeDefinition.parameters
        turns.push(record)
      },
      async after(agent, result) {
        const record = turns[0]
        assert.equal(record.sessionCwd, base, 'the real Agent session workspace must be the host cwd used by the fixtures')
        assert.equal(record.override, 'read-only', 'the appended mode switch must be folded for the Agent session')
        assert.equal(record.mode, 'read-only', 'the enforcement mode of the read-only turn must be read-only')
        const parameters = record.writeParameters
        assert.ok(parameters && typeof parameters === 'object', 'the native write tool must publish a parameters schema')
        assert.equal(parameters.type, 'object', 'native write parameters must be a JSON Schema object, got ' + JSON.stringify(parameters))
        assert.ok(parameters.properties && typeof parameters.properties === 'object', 'native write fields must live in parameters.properties, got ' + JSON.stringify(parameters))
        assert.equal(parameters.properties.file_path?.type, 'string', 'write.properties.file_path must be a string schema, got ' + JSON.stringify(parameters.properties.file_path))
        assert.equal(parameters.properties.content?.type, 'string', 'write.properties.content must be a string schema, got ' + JSON.stringify(parameters.properties.content))
        assert.ok(Array.isArray(parameters.required), 'native write must declare top-level required names, got ' + JSON.stringify(parameters.required))
        assert.ok(parameters.required.includes('file_path') && parameters.required.includes('content'), 'file_path and content must be top-level required names, got ' + JSON.stringify(parameters.required))
        assert.equal(result.requests.length, 2, 'the read-only turn must make exactly two real model requests (tool call + follow-up)')
        const calls = result.events.filter(event => event.type === 'tool/call')
        const results = result.events.filter(event => event.type === 'tool/result')
        assert.equal(calls.length, 1, 'the read-only turn must dispatch exactly one real tool call, got ' + calls.length)
        assert.equal(results.length, 1, 'the read-only tool call must produce one real tool result')
        assert.ok(JSON.stringify(calls[0].data).includes('write'), 'the dispatched call must be the native write tool, got ' + JSON.stringify(calls[0].data).slice(0, 300))
        assert.equal(callIdOf(results[0]), callIdOf(calls[0]), 'the tool result must answer the dispatched call id')
        const denied = resultText(results[0])
        assert.ok(denied.includes(READ_ONLY_MARKER), 'read-only must deny the native write with the host sandbox marker, got: ' + denied.slice(0, 400))
        assert.equal(fs.existsSync(t1), false, 'a denied read-only write must not create the file')
        assert.ok(toolMessages(result.requests[1]).some(message => textOf(message.content).includes(READ_ONLY_MARKER)), 'the model follow-up request must carry the real denial text')
        const genuineUsers = userMessages(result.requests[0]).filter(message => message.source?.kind === 'user')
        assert.equal(genuineUsers.length, 1, 'exactly one genuine user message (source.kind=user) must reach the model, got ' + genuineUsers.length)
        assert.ok(textOf(genuineUsers[0].content).includes(stamp), 'the genuine user message must carry the task prompt')
        assert.ok(userMessages(result.requests[0]).every(message => message.source?.kind === 'user' || !textOf(message.content).includes(stamp)), 'host runtime-context messages must not duplicate the user prompt')
        const final = result.events.findLast(event => event.type === 'assistant/message')
        assert.ok(final, 'the read-only turn must record a final assistant message')
        assert.equal(textOf(final.data.message.content), 'done', 'the read-only turn must finish with the deterministic final answer')
        record.snapshot = await readBack(record.sessionId, { marker: READ_ONLY_MARKER, finalText: 'done', modeEvent: 'read-only' })
      },
    })
    assert.ok(readOnlyTurn, 'the read-only turn must complete')

    // ---- Phase 2: workspace-write resolves from the real session cwd and lets
    // the same native write create a file, with a real side effect and receipt.
    await runTask({
      prompt: stamp + ': write the workspace probe, then answer written.',
      responses: [
        { tool: 'write', arguments: { file_path: t2, content: 'workspace-write probe' } },
        'written',
      ],
      before(agent) {
        const record = { sessionId: agent.session.id, sessionCwd: agent.session.header.cwd }
        record.mode = policy.resolve({ session: agent.session }).mode
        record.workspaceRoot = policy.resolve({ session: agent.session }).workspaceRoot
        record.override = policy.overrideOf(agent.session)
        turns.push(record)
      },
      async after(agent, result) {
        const record = turns[1]
        assert.equal(record.mode, 'workspace-write', 'a session without a mode switch must execute under workspace-write')
        assert.ok(record.override === undefined || record.override === 'workspace-write', 'a workspace-write turn must not carry a narrowing override, got ' + String(record.override))
        assert.equal(record.workspaceRoot, record.sessionCwd, 'the enforcement boundary must be the real session cwd')
        assert.equal(result.requests.length, 2, 'the workspace-write turn must make exactly two real model requests')
        const calls = result.events.filter(event => event.type === 'tool/call')
        const results = result.events.filter(event => event.type === 'tool/result')
        assert.equal(calls.length, 1, 'the workspace-write turn must dispatch exactly one real tool call')
        assert.equal(results.length, 1, 'the workspace-write tool call must produce one real tool result')
        assert.notEqual(results[0].data?.message?.isError, true, 'workspace-write must not error the native write, got: ' + resultText(results[0]).slice(0, 400))
        assert.ok(resultText(results[0]).includes('Created'), 'the native write must return its real create receipt, got: ' + resultText(results[0]).slice(0, 300))
        assert.equal(fs.existsSync(t2), true, 'the allowed workspace-write must create the file')
        assert.equal(fs.readFileSync(t2, 'utf8'), 'workspace-write probe', 'the created file must carry the requested content')
        assert.ok(toolMessages(result.requests[1]).some(message => textOf(message.content).includes('Created')), 'the model follow-up request must carry the real create receipt')
        const final = result.events.findLast(event => event.type === 'assistant/message')
        assert.equal(textOf(final.data.message.content), 'written', 'the workspace-write turn must finish with the deterministic final answer')
        record.snapshot = await readBack(record.sessionId, { marker: 'Created', finalText: 'written', modeEvent: undefined })
      },
    })

    // ---- Phase 3: a session-scoped extra root lets the same write escape the
    // workspace boundary; this is the runtime grant the Entry declares.
    await runTask({
      prompt: stamp + ': write the granted probe, then answer granted.',
      responses: [
        { tool: 'write', arguments: { file_path: t3, content: 'extra root probe' } },
        'granted',
      ],
      before(agent) {
        const record = { sessionId: agent.session.id, sessionRef: agent.session }
        record.mode = policy.resolve({ session: agent.session }).mode
        record.revoke = policy.registerWritableRoot(agent.session, outside)
        record.roots = policy.resolve({ session: agent.session }).additionalWritableRoots
        turns.push(record)
      },
      async after(agent, result) {
        const record = turns[2]
        assert.equal(record.mode, 'workspace-write', 'the grant turn must run under workspace-write')
        assert.equal(typeof record.revoke, 'function', 'the grant must return an effect disposer')
        assert.ok(Array.isArray(record.roots) && record.roots.includes(outside), 'the grant must be visible in the same session policy, got ' + JSON.stringify(record.roots))
        assert.equal(result.requests.length, 2, 'the grant turn must make exactly two real model requests')
        const results = result.events.filter(event => event.type === 'tool/result')
        assert.equal(results.length, 1, 'the grant turn must produce one real tool result')
        assert.notEqual(results[0].data?.message?.isError, true, 'the granted write must succeed, got: ' + resultText(results[0]).slice(0, 400))
        assert.equal(fs.existsSync(t3), true, 'the granted path outside the workspace root must be writable')
        assert.equal(fs.readFileSync(t3, 'utf8'), 'extra root probe', 'the granted file must carry the requested content')
        assert.ok(toolMessages(result.requests[1]).some(message => textOf(message.content).includes('Created')), 'the model follow-up request must carry the granted create receipt')
        const final = result.events.findLast(event => event.type === 'assistant/message')
        assert.equal(textOf(final.data.message.content), 'granted', 'the grant turn must finish with the deterministic final answer')
        record.snapshot = await readBack(record.sessionId, { marker: 'Created', finalText: 'granted', modeEvent: undefined })
        // The disposer is real: after revoking, the same session no longer
        // reports the granted root, and the effect owner is the plugin scope.
        record.revoke()
        const afterRevoke = policy.resolve({ session: record.sessionRef })
        assert.ok(!(afterRevoke.additionalWritableRoots || []).includes(outside), 'the grant disposer must remove the root from the session policy, got ' + JSON.stringify(afterRevoke.additionalWritableRoots))
      },
    })

    // ---- Phase 4: registering and immediately revoking a grant must leave the
    // host enforcement at the workspace boundary, so the same outside path is
    // denied under workspace-write. This proves the grant state, not the path,
    // drives the decision (phase 3 allowed the same directory).
    await runTask({
      prompt: stamp + ': write the revoked probe, then answer revoked.',
      responses: [
        { tool: 'write', arguments: { file_path: t4, content: 'revoked probe' } },
        'revoked',
      ],
      before(agent) {
        const record = { sessionId: agent.session.id }
        record.mode = policy.resolve({ session: agent.session }).mode
        const grant = policy.registerWritableRoot(agent.session, outside)
        grant()
        record.rootsAfterRevoke = policy.resolve({ session: agent.session }).additionalWritableRoots
        turns.push(record)
      },
      async after(agent, result) {
        const record = turns[3]
        assert.equal(record.mode, 'workspace-write', 'the revocation turn must run under workspace-write')
        assert.ok(!Array.isArray(record.rootsAfterRevoke) || !record.rootsAfterRevoke.includes(outside), 'a revoked grant must disappear from the session policy, got ' + JSON.stringify(record.rootsAfterRevoke))
        assert.equal(result.requests.length, 2, 'the revocation turn must make exactly two real model requests')
        const results = result.events.filter(event => event.type === 'tool/result')
        assert.equal(results.length, 1, 'the revocation turn must produce one real tool result')
        const revokedText = resultText(results[0])
        assert.ok(revokedText.includes(WORKSPACE_MARKER), 'after revoking the grant, workspace-write must deny the outside path with the host sandbox marker, got: ' + revokedText.slice(0, 400))
        assert.equal(fs.existsSync(t4), false, 'a denied workspace-write outside the root must not create the file')
        assert.ok(toolMessages(result.requests[1]).some(message => textOf(message.content).includes(WORKSPACE_MARKER)), 'the model follow-up request must carry the real workspace-write denial')
        const final = result.events.findLast(event => event.type === 'assistant/message')
        assert.equal(textOf(final.data.message.content), 'revoked', 'the revocation turn must finish with the deterministic final answer')
        record.snapshot = await readBack(record.sessionId, { marker: WORKSPACE_MARKER, finalText: 'revoked', modeEvent: undefined })
      },
    })

    // Cross-session read-back: four independent persisted logs, each with its
    // own genuine input, mode fold, native write call/result pair and answer.
    assert.equal(turns.length, 4, 'all four real Agent turns must have run')
    const sessionIds = new Set(turns.map(record => record.sessionId))
    assert.equal(sessionIds.size, 4, 'every turn must use its own real session')
    assert.ok(turns.every(record => record.snapshot && Array.isArray(record.snapshot.events)), 'every turn must be read back through readSession')
  } finally {
    fs.rmSync(inside, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
}