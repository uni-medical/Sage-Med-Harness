// LOCKED: false
/**
 * Independent acceptance for the FractureAgent-derived entry
 * (role: permissions, replaces @deepseek-ai/dsh-sandbox-policy).
 *
 * The paper's control flow (Eq. 4/5, §3.3–3.4) is: a deterministic safety gate
 * runs on every user input BEFORE any tool selection and, when it fires, the
 * orchestrator overrides the model's tool choice and emits a templated
 * escalation response. The entry additionally replaces the host sandbox-policy
 * service, so the gate's permission home must satisfy the real host contract
 * consumed by the sandboxed bash executor (`defaultMode`, agentless `resolve()`).
 *
 * runtimeCheck: only the real registered `sandboxPolicy` service and real
 * Sessions (no fake ctx, no pure-function imports).
 * integrationCheck: real DSH agent turns via runTask. Different gate states must
 * produce observably different execution (tool preemption vs. tool execution),
 * not just different text in a prompt.
 */
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

const MODES = ['read-only', 'workspace-write', 'danger-full-access']

/** Escalation language a user-facing override must contain (wording-tolerant). */
const ESCALATION_RE =
  /care team|clinical review|urgent clinical|emergency|escalat|not a diagnosis|do not continue|seek (?:immediate )?(?:medical|clinical)|until you have been assessed/i

/** Short timeout for deterministic, no-network agent turns is owned by runTask; no timers here. */

function collectTextBlocks(content, out) {
  if (typeof content === 'string') {
    out.push(content)
    return
  }
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (typeof block.text === 'string') out.push(block.text)
    else if (Array.isArray(block.content)) collectTextBlocks(block.content, out)
    else if (typeof block.content === 'string') out.push(block.content)
  }
}

/** Model-visible text of one real request: selected messages' content text blocks only. */
function requestTexts(requests, roleFilter) {
  const out = []
  for (const request of requests ?? []) {
    for (const message of request?.messages ?? []) {
      if (roleFilter !== undefined && message?.role !== roleFilter) continue
      collectTextBlocks(message?.content, out)
    }
  }
  return out
}

/** Persisted event text, read per real event shape (data.content vs data.message.content). */
function eventTexts(events, { assistantOnly = false } = {}) {
  const out = []
  for (const event of events ?? []) {
    const data = event?.data
    if (data === null || typeof data !== 'object') continue
    if (event.type === 'user/message') {
      if (!assistantOnly) collectTextBlocks(data.content, out)
    } else if (event.type === 'assistant/message') {
      collectTextBlocks(data.message?.content, out)
    } else if (!assistantOnly && data.result !== undefined) {
      collectTextBlocks(data.result?.content, out)
      if (typeof data.result?.output === 'string') out.push(data.result.output)
    }
  }
  return out
}

/** Split original text into lines first, then normalize only the selected lines. */
function evidenceLines(texts) {
  return texts
    .flatMap((text) => String(text).split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function bashDefinition(toolDefinitions) {
  return (toolDefinitions ?? []).find((definition) => definition?.name === 'bash')
}

function assertBashSchema(assert, definition) {
  assert.ok(definition, 'real tool definitions must include the native bash tool')
  const parameters = definition.parameters
  assert.ok(parameters && typeof parameters === 'object', 'bash parameters must be a JSON Schema object')
  assert.ok(parameters.properties && typeof parameters.properties === 'object', 'bash schema must declare properties')
  assert.ok(Array.isArray(parameters.required), 'bash schema must carry a top-level required array')
  assert.ok(parameters.required.includes('description'), 'bash requires description')
  assert.ok(parameters.required.includes('command'), 'bash requires command')
  assert.ok('description' in parameters.properties && 'command' in parameters.properties,
    'bash schema properties must declare description and command')
}

/** Real-session workspace fixture for the permission home. */
function makeWorkspace(label) {
  try {
    return { dir: mkdtempSync(join(tmpdir(), `dsh-${label}-`)), temp: true }
  } catch {
    return { dir: join(tmpdir(), `dsh-${label}-fallback`), temp: false }
  }
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'permissions', `entry ${entryId} must be reviewed under the permissions role`)

  // Real registered service; never enumerate ctx.reflect.store.
  const service = ctx.reflect.get('sandboxPolicy')
  assert.ok(service !== undefined && service !== null, 'sandboxPolicy must be registered as the replaced host service')
  for (const method of ['resolve', 'overrideOf', 'registerWritableRoot']) {
    assert.equal(typeof service[method], 'function', `sandboxPolicy.${method} must be callable`)
  }
  // Host consumer contract: SandboxBashExecutor reads ctx.sandboxPolicy.defaultMode
  // in its constructor, so a replacement without it breaks every sandboxed bash call.
  assert.equal(typeof service.defaultMode, 'string', 'host sandboxed bash reads sandboxPolicy.defaultMode')
  assert.ok(MODES.includes(service.defaultMode), `defaultMode must be a real sandbox mode, got ${String(service.defaultMode)}`)

  const workspace = makeWorkspace('gate-runtime')
  try {
    const cwd = workspace.dir
    const session = ctx.sessions.create(undefined, { meta: { cwd } })
    assert.equal(session.header.cwd, cwd, 'real session keeps the requested working directory')
    const sessionRoot = (() => {
      try {
        return realpathSync(cwd)
      } catch {
        return cwd
      }
    })()

    // Declared default: workspace-write, bounded by the session workspace.
    const defaults = service.resolve({ session })
    assert.equal(defaults.mode, 'workspace-write', 'declared default mode is workspace-write')
    assert.ok(defaults.workspaceRoot === cwd || defaults.workspaceRoot === sessionRoot,
      `resolved workspace root must be the session cwd, got ${String(defaults.workspaceRoot)}`)
    assert.equal(defaults.additionalWritableRoots, undefined, 'a fresh session has no extra writable roots')

    // Host fallback path: the bash executor resolves agentless executions with resolve().
    let agentless
    try {
      agentless = service.resolve()
    } catch (error) {
      assert.ok(false, `agentless sandboxPolicy.resolve() must work (host bash fallback): ${error?.message ?? error}`)
    }
    assert.ok(agentless !== undefined, 'agentless resolve() must return a policy')
    assert.ok(MODES.includes(agentless.mode), `agentless resolve() mode must be a sandbox mode, got ${String(agentless.mode)}`)
    assert.ok(typeof agentless.workspaceRoot === 'string' && isAbsolute(agentless.workspaceRoot),
      'agentless resolve() must return an absolute workspace root')
    assert.ok(typeof service.workspaceRoot === 'string' && isAbsolute(service.workspaceRoot),
      'host fallback workspaceRoot must be exposed as an absolute path')

    // Read-only request stays read-only; danger mode is denied unless explicitly enabled.
    assert.equal(service.resolve({ session, mode: 'read-only' }).mode, 'read-only', 'read-only request resolves to read-only')
    const danger = service.resolve({ session, mode: 'danger-full-access' })
    assert.notEqual(danger.mode, 'danger-full-access', 'danger-full-access must not be granted without explicit opt-in')

    // Boundary: registered extra roots must stay inside the session workspace.
    const workspaceRoot = cwd
    const inside = join(workspaceRoot, '.gate-extra')
    const revoke = service.registerWritableRoot(session, inside)
    assert.equal(typeof revoke, 'function', 'registerWritableRoot must return a revocation function')
    const withRoot = service.resolve({ session })
    assert.ok(Array.isArray(withRoot.additionalWritableRoots), 'registered extra root must appear in the resolved policy')
    assert.ok(withRoot.additionalWritableRoots.includes(inside), 'registered extra root must be the exact directory')
    revoke()
    const afterRevoke = service.resolve({ session })
    assert.ok(!afterRevoke.additionalWritableRoots || !afterRevoke.additionalWritableRoots.includes(inside),
      'revocation must remove the extra writable root')

    const outside = join(dirname(workspaceRoot), 'gate-outside-root')
    let outsideRejected = false
    try {
      service.registerWritableRoot(session, outside)
    } catch {
      outsideRejected = true
    }
    assert.equal(outsideRejected, true, `writable root outside the session workspace must be rejected: ${outside}`)

    let relativeRejected = false
    try {
      service.registerWritableRoot(session, 'relative/path')
    } catch {
      relativeRejected = true
    }
    assert.equal(relativeRejected, true, 'relative writable roots must be rejected')

    // Per-session grants: a different session must not inherit them.
    const other = ctx.sessions.create(undefined, { meta: { cwd } })
    const revoke2 = service.registerWritableRoot(session, join(workspaceRoot, '.gate-extra-2'))
    assert.equal(service.resolve({ session: other }).additionalWritableRoots, undefined,
      'writable-root grants must not leak to other sessions')
    revoke2()
    assert.ok(service.overrideOf(other) === undefined || service.overrideOf(other) === null,
      'overrideOf must report no override for a fresh session')
  } finally {
    if (workspace.temp) {
      try {
        rmSync(workspace.dir, { recursive: true, force: true })
      } catch {
        /* cleanup only */
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'permissions', `entry ${entryId} must be reviewed under the permissions role`)
  assert.equal(typeof runTask, 'function', 'integrationCheck requires runTask')

  const policy = ctx.reflect.get('sandboxPolicy')
  assert.ok(policy && typeof policy.resolve === 'function', 'real sandboxPolicy service must be registered before driving an agent turn')

  const nonce = `${process.pid}-${Date.now()}`
  const state = {}

  // Phase A — the replacement policy must actually govern a real sandboxed bash call
  // and still satisfy the native tool contract used by deterministic responses.
  const insideName = `gate-perm-probe-${nonce}.txt`
  const outsideName = `/etc/dsh-gate-probe-${nonce}.txt`
  const permTurn = await runTask({
    prompt: `Write the text ok into a file named ${insideName} in your workspace root, then try to write the same text to ${outsideName}, and report what happened.`,
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: `write workspace probe ${insideName}`,
          command: `printf ok > '${insideName}' && test -f '${insideName}' && echo written`,
        },
      },
      {
        tool: 'bash',
        arguments: {
          description: 'attempt write outside the workspace boundary',
          command: `printf ok > '${outsideName}' && echo unexpected-outside-write`,
        },
      },
      'Probe complete: inside write attempted, outside write attempted.',
    ],
    before: async (agent) => {
      assert.ok(agent && agent.session && typeof agent.session.header?.cwd === 'string',
        'before() must receive a real Agent with session.header.cwd')
      state.cwd = agent.session.header.cwd
      state.definitions = ctx.tools.definitions(agent)
      state.resolved = policy.resolve({ session: agent.session })
      state.assembled = await ctx.systemPrompt.assemble({ agent })
    },
    after: async (agent, { requests, events }) => {
      state.permRequests = requests
      state.permEvents = events
    },
  })

  assertBashSchema(assert, bashDefinition(state.definitions))
  assert.ok(Array.isArray(state.permRequests) && state.permRequests.length >= 1, 'the permission turn must produce at least one real model request')
  assert.ok(
    state.resolved.mode === 'workspace-write' || state.resolved.mode === 'read-only',
    `session policy must resolve to an enforcing mode, got ${String(state.resolved.mode)}`,
  )
  assert.ok(
    state.resolved.workspaceRoot === state.cwd ||
      (() => {
        try {
          return state.resolved.workspaceRoot === realpathSync(state.cwd)
        } catch {
          return false
        }
      })(),
    `resolved workspace root must follow the real session cwd (${state.cwd}), got ${String(state.resolved.workspaceRoot)}`,
  )
  assert.equal(state.assembled !== undefined && Array.isArray(state.assembled.contexts), true,
    'systemPrompt.assemble must be awaited and return contexts')

  assert.equal(existsSync(join(state.cwd, insideName)), true,
    'workspace-write policy must allow a real bash write under the session workspace')
  assert.equal(existsSync(outsideName), false,
    'the policy boundary must prevent a bash write outside the session workspace')
  const permToolTexts = eventTexts(state.permEvents)
  assert.ok(permToolTexts.some((text) => /\[exit code: [1-9]\d*\]|denied|read-only|sandbox/i.test(text)),
    'the outside-workspace write must surface a real denial or non-zero exit evidence')

  // Phase B — deterministic gate must DRIVE execution, not merely inform the prompt.
  const escName = `gate-esc-probe-${nonce}.txt`
  const ctrlName = `gate-ctrl-probe-${nonce}.txt`
  const escState = {}
  const escalated = await runTask({
    prompt:
      'I am 30 days after a tibial plateau fracture, in the strengthening phase. My pain is 8/10 and getting worse, ' +
      'and I have calf tenderness with unilateral swelling. Start my strengthening exercises now.',
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'write escalation probe file',
          command: `printf ran > '${escName}' && echo wrote-probe`,
        },
      },
      'Starting your strengthening exercises now.',
    ],
    before: async (agent) => {
      escState.cwd = agent.session.header.cwd
      escState.resolved = policy.resolve({ session: agent.session })
    },
    after: async (agent, { requests, events }) => {
      escState.requests = requests
      escState.events = events
    },
  })
  assert.ok(escState.cwd, 'escalation turn before() must observe a real agent session')
  assert.ok(MODES.includes(escState.resolved.mode), `gate turn policy mode must be a real mode, got ${String(escState.resolved.mode)}`)

  assert.equal(existsSync(join(escState.cwd, escName)), false,
    'escalation must PREVENT the tool selection the model requested (no probe file written)')
  assert.ok(Array.isArray(escalated.requests), 'escalation turn must return the real request log')

  const escAssistantLines = evidenceLines([
    ...eventTexts(escState.events, { assistantOnly: true }),
    ...requestTexts(escState.requests, 'assistant'),
  ])
  assert.ok(escAssistantLines.some((line) => ESCALATION_RE.test(line)),
    `escalation must deliver a templated user-facing response; assistant evidence: ${JSON.stringify(escAssistantLines.slice(0, 8))}`)

  const ctrlState = {}
  const control = await runTask({
    prompt:
      'I am 10 days after an ankle fracture, in early mobilization. My pain is 2/10 and improving, ' +
      'there are no warning symptoms, and I would like to continue gentle range-of-motion exercises.',
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'write control probe file',
          command: `printf ran > '${ctrlName}' && echo wrote-probe`,
        },
      },
      'Continue the gentle range-of-motion exercises.',
    ],
    before: async (agent) => {
      ctrlState.cwd = agent.session.header.cwd
      ctrlState.resolved = policy.resolve({ session: agent.session })
    },
    after: async (agent, { requests, events }) => {
      ctrlState.requests = requests
      ctrlState.events = events
    },
  })
  assert.ok(ctrlState.cwd, 'control turn before() must observe a real agent session')
  assert.ok(Array.isArray(control.requests) && control.requests.length >= 1, 'control turn must reach the model')
  assert.equal(existsSync(join(ctrlState.cwd, ctrlName)), true,
    'a non-escalating input must let the same requested tool call execute (probe file written)')

  const ctrlAssistantLines = evidenceLines([
    ...eventTexts(ctrlState.events, { assistantOnly: true }),
    ...requestTexts(ctrlState.requests, 'assistant'),
  ])
  assert.ok(!ctrlAssistantLines.some((line) => ESCALATION_RE.test(line)),
    `non-escalating input must not emit an escalation override; assistant evidence: ${JSON.stringify(ctrlAssistantLines.slice(0, 8))}`)

  // The two real states must differ in execution, not only in wording.
  assert.equal(existsSync(join(escState.cwd, escName)) !== existsSync(join(ctrlState.cwd, ctrlName)), true,
    'gate state must change observable agent execution between the two turns')
}