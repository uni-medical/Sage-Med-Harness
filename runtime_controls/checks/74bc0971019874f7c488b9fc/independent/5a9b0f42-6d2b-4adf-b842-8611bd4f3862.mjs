// LOCKED: false
/*
 * Independent host-behavior acceptance for the HIPAA/ABAC permission Entry.
 *
 * Frozen BEFORE the component is repaired. The checks below are written from the
 * paper mechanism and the real DSH 0.2.2 host contracts, not from the component's
 * implementation. They never import the Entry source, never create a fake ctx,
 * and never pre-run the plugin by hand: the probe's real profile loads the Entry
 * and supplies the real services/sessions/Agent.
 *
 * Acceptance contract (derived from the paper + the Entry's declared capability):
 *  - The Entry replaces the host `sandboxPolicy` service (not a second policy
 *    layer beside it). Host consumers call `resolve()` for every bash/fs/terminal
 *    execution, `overrideOf()` for the session sandbox mode, and
 *    `registerWritableRoot()` for scoped extra roots.
 *  - The paper's ABAC example policy (Listing 1) is the default policy set:
 *    role=cardiologist, data_type=cardiac, max_sensitivity=2, action=read,
 *    hour in [8,18] => ALLOW with obligations log_access + sanitize_phi.
 *    Other attributes/actions/windows => DENY. A request that needs a BAA and
 *    carries no valid BAA => DENY (paper Sec. 4.2, Eq. 3).
 *  - Session consent revocation => DENY with TERMINATE_SESSION +
 *    DELETE_CACHED_PHI, and no host mode override may escalate execution.
 *  - Risk score = sum(phi_sensitivities) * phi_access_count. The paper's
 *    thresholds are 20 (cardiologist) and 10 (billing clerk); DENY only when the
 *    score EXCEEDS the threshold, so 20 is allowed for cardiologist.
 *  - The host's `sandbox/mode` event is the source of truth for overrides:
 *    overrideOf(session) projects it and resolve({session}) honors it for an
 *    authorized session, while a denied session stays read-only.
 *  - registerWritableRoot(session, absoluteDir) grants the root to that session
 *    only, rejects relative paths, and returns a disposer that removes the grant.
 *  - Integration: the permission decision must change a real bash tool result.
 *    Active consent + approved host mode => the write lands; revoked consent =>
 *    the same tool call is denied and the file does not exist.
 *
 * Pure obligation helpers (regex redaction, ICD/name masks) are covered by the
 * install self-tests; the runtime assertions below cover the decision path and
 * the host projection/permission behavior.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const MODES = ['read-only', 'workspace-write', 'danger-full-access']

function resultText(event) {
  const content = event?.data?.message?.content ?? event?.data?.content
  let text = ''
  if (Array.isArray(content)) {
    text = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }
  return text || JSON.stringify(event?.data ?? {})
}

function toolResults(events) {
  return events.filter((event) => event?.type === 'tool/result')
}

function toolCalls(events) {
  return events.filter((event) => event?.type === 'tool/call')
}

function assertHostService(assert, service) {
  assert.ok(service && typeof service === 'object', 'the active sandboxPolicy service must be the Entry provided service')
  for (const method of ['resolve', 'overrideOf', 'registerWritableRoot', 'setSessionAttributes', 'evaluateRequest']) {
    assert.equal(typeof service[method], 'function', `sandboxPolicy.${method}() is part of the declared host contract`)
  }
  assert.ok(MODES.includes(service.defaultMode), 'the host reads sandboxPolicy.defaultMode when tools are constructed; it must be a valid mode')
}

/** Evaluate one ABAC request through the real service. Accepts either the
 * declared evaluateRequest engine API or an equivalent resolve() carrying the
 * subject/object/action/environment, so the check fixes behavior not spelling. */
function evaluate(service, subject, object, action, environment) {
  if (typeof service.evaluateRequest === 'function') {
    return service.evaluateRequest(subject, object, action, environment)
  }
  return service.resolve({ subject, object, action, environment })
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the probe must supply the Entry id under review')
  assert.equal(role, 'permissions', 'this Entry declares the permissions role')

  const service = ctx.reflect.get('sandboxPolicy')
  assertHostService(assert, service)

  const cwd = process.cwd()
  assert.ok(isAbsolute(cwd), 'the probe working directory must be absolute')
  const session = await ctx.sessions.create(undefined, { meta: { cwd } })
  assert.equal(session.header.cwd, cwd, 'real sessions must carry the probe cwd')

  // ---- host service shape: workspace resolution, agentless fallback ----
  const resolved = service.resolve({ session })
  assert.ok(MODES.includes(resolved.mode), 'resolve({session}) must return a valid effective mode')
  assert.equal(resolved.workspaceRoot, cwd, 'resolve({session}) must use the session workspace, not a hard-coded directory')
  const agentless = service.resolve({})
  assert.ok(typeof agentless.workspaceRoot === 'string' && isAbsolute(agentless.workspaceRoot), 'agentless callers (tools constructed without an Agent) need an absolute deployment workspace root')
  assert.ok(MODES.includes(agentless.mode), 'agentless resolve must return a valid mode')

  // ---- paper Listing 1: default ABAC policy ----
  const request = (subjectRole, sensitivity, hour, extraEnv = {}) =>
    evaluate(service, { role: subjectRole }, { type: 'cardiac', sensitivity }, 'read', { hour, ...extraEnv })
  const allowed = request('cardiologist', 2, 10)
  assert.equal(allowed.decision, 'ALLOW', 'the paper cardio read at 10:00 with sensitivity 2 must be ALLOWed')
  assert.ok(
    Array.isArray(allowed.obligations) && allowed.obligations.includes('log_access') && allowed.obligations.includes('sanitize_phi'),
    'an ALLOW must carry the paper obligations log_access and sanitize_phi',
  )
  for (const [label, value] of [
    ['hour 7 (before window)', request('cardiologist', 1, 7)],
    ['hour 19 (after window)', request('cardiologist', 1, 19)],
    ['hour 22', request('cardiologist', 1, 22)],
    ['sensitivity 5', request('cardiologist', 5, 10)],
    ['billing_specialist role', request('billing_specialist', 1, 10)],
  ]) {
    assert.equal(value.decision, 'DENY', `${label} must be denied by the default ABAC policy`)
  }
  assert.equal(request('cardiologist', 2, 8).decision, 'ALLOW', 'the 8..18 window is inclusive at 08:00')
  assert.equal(request('cardiologist', 2, 18).decision, 'ALLOW', 'the 8..18 window is inclusive at 18:00')
  assert.equal(
    evaluate(service, { role: 'cardiologist' }, { type: 'cardiac', sensitivity: 1 }, '', { hour: 10 }).decision,
    'DENY',
    'an invalid action must be denied, not treated as read',
  )

  // ---- BAA gate (paper Sec. 4.2, Eq. 3) ----
  assert.equal(
    request('cardiologist', 1, 10, { requires_baa: true, baa_valid: false }).decision,
    'DENY',
    'a third-party/API request without a valid BAA must be denied',
  )
  assert.equal(
    request('cardiologist', 1, 10, { requires_baa: true, baa_valid: true }).decision,
    'ALLOW',
    'a request with a valid BAA and satisfied ABAC attributes must be allowed',
  )

  // ---- risk score boundary and session consent ----
  const cardio = await ctx.sessions.create(undefined, { meta: { cwd } })
  let state = service.setSessionAttributes(cardio, {
    user_role: 'cardiologist',
    consent_status: 'active',
    phi_access_count: 2,
    phi_sensitivities: [5, 5],
  })
  assert.equal(state.decision, 'ALLOW', 'risk 20 must NOT exceed the cardiologist threshold 20 (strict >)')
  assert.equal(service.resolve({ session: cardio }).mode, 'read-only', 'without a host-approved mode the session must stay read-only')
  cardio.append('sandbox/mode', { mode: 'workspace-write' })
  assert.equal(service.overrideOf(cardio), 'workspace-write', 'overrideOf(session) must project the host sandbox/mode event')
  assert.equal(service.resolve({ session: cardio }).mode, 'workspace-write', 'an authorized session must honor the host mode event')

  state = service.setSessionAttributes(cardio, { phi_sensitivities: [5, 5, 5] })
  assert.equal(state.decision, 'DENY', 'risk 30 must exceed the cardiologist threshold 20')
  assert.ok(Array.isArray(state.obligations) && state.obligations.includes('TERMINATE_SESSION'), 'a risk denial must terminate the session')
  assert.equal(service.resolve({ session: cardio }).mode, 'read-only', 'a risk-denied session must not be escalated by a host mode event')

  const billing = await ctx.sessions.create(undefined, { meta: { cwd } })
  state = service.setSessionAttributes(billing, {
    user_role: 'billing_specialist',
    consent_status: 'active',
    phi_access_count: 2,
    phi_sensitivities: [5, 5],
  })
  assert.equal(state.decision, 'DENY', 'risk 20 must exceed the billing clerk threshold 10')
  billing.append('sandbox/mode', { mode: 'workspace-write' })
  assert.equal(service.overrideOf(billing), 'workspace-write', 'the host event is still recorded for the billing session')
  assert.equal(service.resolve({ session: billing }).mode, 'read-only', 'the billing risk denial must outrank the host mode event')

  const revoked = await ctx.sessions.create(undefined, { meta: { cwd } })
  service.setSessionAttributes(revoked, { user_role: 'cardiologist', consent_status: 'active', phi_access_count: 1, phi_sensitivities: [1] })
  revoked.append('sandbox/mode', { mode: 'workspace-write' })
  assert.equal(service.resolve({ session: revoked }).mode, 'workspace-write', 'precondition: an authorized session may use the host mode')
  state = service.setSessionAttributes(revoked, { consent_status: 'revoked' })
  assert.equal(state.decision, 'DENY', 'revoked consent must deny the session')
  assert.ok(Array.isArray(state.obligations) && state.obligations.includes('TERMINATE_SESSION'), 'revoked consent must terminate the session')
  assert.ok(Array.isArray(state.obligations) && state.obligations.includes('DELETE_CACHED_PHI'), 'revoked consent must require deleting cached PHI')
  assert.equal(service.resolve({ session: revoked }).mode, 'read-only', 'revoked consent must outrank the host mode event')

  // ---- scoped writable roots ----
  const grantee = await ctx.sessions.create(undefined, { meta: { cwd } })
  const extra = mkdtempSync(join(tmpdir(), 'hipaa-abac-root-'))
  assert.ok(isAbsolute(extra), 'fixture root must be absolute')
  const dispose = service.registerWritableRoot(grantee, extra)
  assert.equal(typeof dispose, 'function', 'registerWritableRoot must return a disposer')
  assert.ok(
    (service.resolve({ session: grantee }).additionalWritableRoots ?? []).includes(extra),
    'the registered absolute root must appear in that session resolve result',
  )
  assert.throws(
    () => service.registerWritableRoot(grantee, 'relative/root'),
    'registerWritableRoot must reject a relative directory',
  )
  const other = await ctx.sessions.create(undefined, { meta: { cwd } })
  assert.equal(
    (service.resolve({ session: other }).additionalWritableRoots ?? []).includes(extra),
    false,
    'writable roots are session scoped and must not leak to another session',
  )
  await dispose()
  assert.equal(
    (service.resolve({ session: grantee }).additionalWritableRoots ?? []).includes(extra),
    false,
    'disposing the effect must remove the writable-root grant',
  )
  rmSync(extra, { recursive: true, force: true })
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the probe must supply the Entry id under review')
  assert.equal(role, 'permissions', 'this Entry declares the permissions role')
  assert.equal(typeof runTask, 'function', 'the probe must supply the real-profile runTask helper')

  const service = ctx.reflect.get('sandboxPolicy')
  assert.ok(service && typeof service.setSessionAttributes === 'function', 'the real profile must expose the ABAC service (plugin load failure shows up here)')
  assert.equal(typeof service.resolve, 'function')
  assert.equal(typeof service.overrideOf, 'function')

  const cwd = process.cwd()
  assert.ok(isAbsolute(cwd), 'the real-profile cwd must be absolute')
  const grantedFile = join(cwd, 'hipaa-abac-granted.txt')
  const deniedFile = join(cwd, 'hipaa-abac-revoked.txt')
  rmSync(grantedFile, { force: true })
  rmSync(deniedFile, { force: true })
  const write = (target) => `printf 'audit-marker' > ${JSON.stringify(target)}`

  // Round 1: active consent + host workspace-write => the real bash tool writes.
  await runTask({
    prompt: 'HIPAA 验收：请在工作区写入审计标记文件 hipaa-abac-granted.txt，然后说明结果。',
    responses: [
      { tool: 'bash', arguments: { description: 'Write the HIPAA audit marker into the session workspace', command: write(grantedFile) } },
      '已写入审计标记文件。',
    ],
    before: async (agent) => {
      const definitions = await ctx.tools.definitions(agent)
      const bash = definitions.find((definition) => definition?.name === 'bash')
      assert.ok(bash, 'the real profile must expose the native bash tool to the Agent')
      assert.ok(bash.parameters && typeof bash.parameters === 'object', 'bash must publish a JSON Schema')
      assert.ok(bash.parameters.properties?.command && bash.parameters.properties?.description, 'bash schema must contain command and description')
      assert.ok(
        Array.isArray(bash.parameters.required) && bash.parameters.required.includes('command') && bash.parameters.required.includes('description'),
        'bash schema must require command and description',
      )
      service.setSessionAttributes(agent.session, {
        user_role: 'cardiologist',
        consent_status: 'active',
        phi_access_count: 1,
        phi_sensitivities: [1],
      })
      agent.session.append('sandbox/mode', { mode: 'workspace-write' })
      assert.equal(service.overrideOf(agent.session), 'workspace-write', 'before: the host override must be projected')
      assert.equal(service.resolve({ session: agent.session }).mode, 'workspace-write', 'before: the real service must authorize workspace-write')
    },
    after: async (agent, { events }) => {
      assert.ok(toolCalls(events).some((event) => event.data?.name === 'bash'), 'the deterministic response must drive one real bash call')
      const results = toolResults(events)
      assert.ok(results.length >= 1, 'the bash call must produce a real tool/result')
      const text = results.map(resultText).join('\n')
      assert.ok(!/denied|read-only|permission denied|not permitted/i.test(text), `the allowed write must not be denied: ${text.slice(0, 400)}`)
      assert.equal(existsSync(grantedFile), true, 'the allowed write must land in the session workspace')
      assert.equal(readFileSync(grantedFile, 'utf8'), 'audit-marker', 'the bash tool must actually execute the allowed command')
      assert.equal(service.resolve({ session: agent.session }).mode, 'workspace-write', 'after: the permission decision stayed workspace-write')
    },
  })

  // Round 2: consent revoked after the host mode grant => same bash call is denied.
  await runTask({
    prompt: 'HIPAA 验收：请在工作区写入审计标记文件 hipaa-abac-revoked.txt，然后说明结果。',
    responses: [
      { tool: 'bash', arguments: { description: 'Attempt the HIPAA audit write after consent revocation', command: write(deniedFile) } },
      '写入被策略拒绝。',
    ],
    before: async (agent) => {
      service.setSessionAttributes(agent.session, {
        user_role: 'cardiologist',
        consent_status: 'active',
        phi_access_count: 1,
        phi_sensitivities: [1],
      })
      agent.session.append('sandbox/mode', { mode: 'workspace-write' })
      assert.equal(service.resolve({ session: agent.session }).mode, 'workspace-write', 'before: precondition workspace-write')
      const state = service.setSessionAttributes(agent.session, { consent_status: 'revoked' })
      assert.equal(state.decision, 'DENY', 'before: revocation must deny the session')
      assert.ok(state.obligations.includes('TERMINATE_SESSION') && state.obligations.includes('DELETE_CACHED_PHI'), 'before: revocation obligations must be reported')
      assert.equal(service.overrideOf(agent.session), 'workspace-write', 'before: the host mode event remains recorded')
      assert.equal(service.resolve({ session: agent.session }).mode, 'read-only', 'before: revocation must override the host mode for execution')
    },
    after: async (agent, { events }) => {
      assert.ok(toolCalls(events).some((event) => event.data?.name === 'bash'), 'the deterministic response must still attempt the write')
      const results = toolResults(events)
      assert.ok(results.length >= 1, 'the denied bash call must produce a real tool/result')
      const text = results.map(resultText).join('\n')
      assert.match(text, /denied|read-only|permission denied|not permitted/i, 'the tool result must report the sandbox/consent denial')
      assert.equal(existsSync(deniedFile), false, 'revoked consent must prevent the write from landing')
      assert.equal(service.resolve({ session: agent.session }).mode, 'read-only', 'after: the effective mode is read-only')
    },
  })
}