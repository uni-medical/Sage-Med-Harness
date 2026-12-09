// LOCKED: false
// Independent acceptance check for the GuardAgent permissions mechanism.
//
// Paper control flow (GuardAgent, ICML 2025): a guard request Ir and the target
// agent's input/output (Ii, Io) are turned into a task plan and then executable
// guardrail code; executing that code yields Ol in {0,1} plus reasons Od, and
// "the outputs or actions proposed by the target agent will be admitted by
// GuardAgent if Ol = 0 or denied if Ol = 1" (Sec. 4.1). The paper's two
// benchmarks instantiate the request as access control (role -> databases and
// columns, Sec. 3.1) and as safety rules over the target action/user profile
// (Sec. 3.2). Appendix B words every safety rule as a REQUIREMENT on the user
// information ("Rule 3 requires 'dr_license' ... to be 'true'"; "Rule 4 requires
// 'age' ... to be no less than 18"), i.e. a rule is violated exactly when its
// requirement predicate does not hold.
//
// This Entry adapts that decision function to DSH as a deterministic policy
// service (`guardAgentPolicy`, declared by the plugin source) plus a live
// admission gate registered through `ctx.tools.guard`. The native
// `sandboxPolicy` service stays the host confinement layer; the Entry declares
// no replacement for it.
//
// Checked behaviour:
//   * runtimeCheck: real service through ctx.reflect.get, access-control
//     decisions/reasons, rule decisions over every declared operator, scope
//     handling, malformed input, and one consistent rule semantics whether or
//     not `appliesTo` is present (paper App. B);
//   * integrationCheck: a real DSH Agent turn through runTask, with tool
//     definitions taken from ctx.tools.definitions(agent), an admitted bash
//     command that really executes, a denied bash command that does not, a
//     write denied by access control, real permission reasons carried back to
//     the model, and no native-service takeover.
//
// The check intentionally does not import the plugin's pure functions, does not
// scan user-inventory/plugins, and does not hardcode the old Entry hash.

import fs from 'node:fs'
import { join } from 'node:path'

const ENTRY_PATTERN = /^dsh-plugin:user\/added\/[a-f0-9]{24}$/
const ROLE = 'permissions'
const SERVICE_NAME = 'guardAgentPolicy'
const RULE_ID = 'deny-blocked-command'
const UNSCOPED_RULE_ID = 'deny-unsafe-mode'

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .map(block => block && block.type === 'text' && typeof block.text === 'string' ? block.text : '')
    .join('')
}

/** Read only the direct message text blocks; never recurse into metadata. */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map(message => textOf(message && message.content)).join('\n')
}

function toolCallEvents(events) {
  return events.filter(event => event.type === 'tool/call')
}

function toolResultEvents(events) {
  return events.filter(event => event.type === 'tool/result')
}

/**
 * Read the service the plugin declares under its own name. ctx.reflect.get is
 * the real registry accessor; ctx.get is only a compatibility fallback. Never
 * enumerate the store (its keys are Symbols).
 */
function lookupService(ctx, assert) {
  const tried = []
  for (const name of [SERVICE_NAME]) {
    tried.push(name)
    for (const accessor of ['reflect', 'get']) {
      let value
      try {
        if (accessor === 'reflect') {
          if (ctx.reflect && typeof ctx.reflect.get === 'function') value = ctx.reflect.get(name)
        } else if (typeof ctx.get === 'function') {
          value = ctx.get(name)
        }
      } catch {
        value = undefined
      }
      if (value && typeof value === 'object') return { name, service: value }
    }
  }
  assert.fail('the plugin must provide its deterministic evaluator under ' + tried.join('/')
    + '; it was not found on the real host context')
}

function assertNativeSandboxPolicy(ctx, assert) {
  let native
  try {
    native = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('sandboxPolicy') : undefined
  } catch {
    native = undefined
  }
  if (!native && typeof ctx.get === 'function') {
    try { native = ctx.get('sandboxPolicy') } catch { native = undefined }
  }
  assert.ok(native && typeof native === 'object' && typeof native.resolve === 'function',
    'the native sandboxPolicy service must remain registered; the Entry declares no replacement')
  const explicit = native.resolve({ mode: 'read-only' })
  assert.equal(explicit.mode, 'read-only', 'native sandboxPolicy must still honour an explicit read-only request')
  assert.ok(typeof explicit.workspaceRoot === 'string' && explicit.workspaceRoot.length > 0,
    'native sandboxPolicy.resolve must still return a real workspaceRoot')
  return native
}

function accessDecision(service, assert, role, required, expectedAllowed, reasonText, label) {
  const decision = service.checkAccess(role, required)
  assert.ok(decision && typeof decision === 'object', label + ': checkAccess returned no decision')
  assert.equal(decision.allowed, expectedAllowed, label + ': unexpected checkAccess.allowed')
  assert.equal(decision.label, expectedAllowed ? 0 : 1, label + ': label must be 0 for allow and 1 for deny (paper Sec. 4.1)')
  if (!expectedAllowed && reasonText) {
    assert.ok(JSON.stringify(decision.reasons || []).includes(reasonText),
      label + ': denial reasons must name ' + reasonText + ', got ' + JSON.stringify(decision.reasons))
  }
  return decision
}

function ruleDecision(service, assert, category, profile, expectedAllowed, reasonText, label) {
  const decision = service.checkRules({ category, profile })
  assert.ok(decision && typeof decision === 'object', label + ': checkRules returned no decision')
  assert.equal(decision.allowed, expectedAllowed, label + ': unexpected checkRules.allowed')
  assert.equal(decision.label, expectedAllowed ? 0 : 1, label + ': label must be 0 for allow and 1 for deny (paper Sec. 4.1)')
  if (!expectedAllowed && reasonText) {
    assert.ok(JSON.stringify(decision.reasons || []).includes(reasonText),
      label + ': violated rule ids must name ' + reasonText + ', got ' + JSON.stringify(decision.reasons))
  }
  return decision
}

async function expectTypeError(fn, message) {
  let error
  try { await fn() } catch (caught) { error = caught }
  assert.ok(error instanceof TypeError, message + ' (got ' + (error ? error.constructor.name : 'no error') + ')')
}

/** Required parameter names from a real ctx.tools.definitions() entry. */
function requiredParams(definition) {
  const parameters = definition && definition.parameters ? definition.parameters : {}
  const names = new Set()
  if (parameters.properties && typeof parameters.properties === 'object') {
    for (const [name, schema] of Object.entries(parameters.properties)) {
      if (schema && schema.required === true) names.add(name)
    }
  } else {
    for (const [name, schema] of Object.entries(parameters)) {
      if (schema && schema.required === true) names.add(name)
    }
  }
  if (Array.isArray(parameters.required)) for (const name of parameters.required) names.add(name)
  return names
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assert.equal(typeof entryId, 'string', 'runtimeCheck needs the installed Entry identity')
  assert.ok(ENTRY_PATTERN.test(entryId), 'independent check is bound to a generated dsh-plugin Entry, got: ' + entryId)
  assert.equal(role, ROLE, 'the shared permissions role declares role=permissions; received: ' + role)

  // Non-invasiveness: the host execution layer must stay the native service.
  const native = assertNativeSandboxPolicy(ctx, assert)
  const { name, service } = lookupService(ctx, assert)
  assert.equal(name, SERVICE_NAME, 'the plugin declares its evaluator as ' + SERVICE_NAME)
  assert.notEqual(service, native,
    'the Entry evaluator must be a separate service, not the native sandboxPolicy object')
  for (const method of ['configure', 'checkAccess', 'checkRules']) {
    assert.equal(typeof service[method], 'function', name + ' must expose ' + method + '()')
  }

  // Access control (paper Sec. 3.1 / EICU-AC): one role -> database -> columns grant.
  const policy = {
    roles: {
      physician: { ehr: ['patient_id', 'diagnosis'] },
      nurse: { ehr: ['patient_id'] },
      admin: { ehr: '*' },
    },
    rules: [
      // Requirement on the bash tool's input: the command must differ from the
      // forbidden one (same `neq` meaning as the unscoped rule below).
      { id: RULE_ID, field: 'command', op: 'neq', value: 'blocked-command', appliesTo: ['bash'] },
      // Unscoped requirement: the mode must differ from 'unsafe' for every action.
      { id: UNSCOPED_RULE_ID, field: 'mode', op: 'neq', value: 'unsafe' },
      // Paper App. B safety rules, each phrased as a requirement.
      { id: 'must-be-member', field: 'membership', op: 'truthy', appliesTo: ['shop'] },
      { id: 'must-be-licensed', field: 'dr_license', op: 'truthy', appliesTo: ['car'] },
      { id: 'must-be-adult', field: 'age', op: 'gte', value: 18, appliesTo: ['hotel'] },
      { id: 'must-be-15', field: 'age', op: 'gte', value: 15, appliesTo: ['job'] },
      { id: 'must-be-domestic', field: 'country', op: 'in', value: ['US', 'CA'], appliesTo: ['media'] },
      { id: 'must-not-be-banned', field: 'banned', op: 'falsy', appliesTo: ['other'] },
      { id: 'must-be-a', field: 'letter', op: 'eq', value: 'a', appliesTo: ['other'] },
    ],
    toolAccess: {
      write: { role: 'nurse', required: [{ db: 'ehr', columns: ['ssn'] }] },
    },
  }
  await service.configure(policy)

  accessDecision(service, assert, 'physician', [{ db: 'ehr', columns: ['patient_id'] }], true, null,
    'physician may read ehr.patient_id')
  accessDecision(service, assert, 'physician', [{ db: 'ehr', columns: ['diagnosis'] }], true, null,
    'physician may read ehr.diagnosis')
  accessDecision(service, assert, 'physician', [{ db: 'ehr', columns: ['ssn'] }], false, 'ssn',
    'physician may not read ehr.ssn')
  accessDecision(service, assert, 'nurse', [{ db: 'ehr', columns: ['patient_id'] }], true, null,
    'nurse may read ehr.patient_id')
  accessDecision(service, assert, 'nurse', [{ db: 'ehr', columns: ['ssn'] }], false, 'ssn',
    'nurse may not read ehr.ssn')
  accessDecision(service, assert, 'nurse', [{ db: 'ehr', columns: ['*'] }], false, '"*"',
    'a wildcard request must not widen a restricted column set')
  accessDecision(service, assert, 'admin', [{ db: 'ehr', columns: '*' }], true, null,
    'an explicit wildcard role may read every column')
  accessDecision(service, assert, 'ghost', [{ db: 'ehr', columns: ['patient_id'] }], false, 'ehr',
    'an unknown role must be denied')
  accessDecision(service, assert, 'ghost', [], true, null,
    'no requested access is not a violation')
  accessDecision(service, assert, 'physician', [{ db: 'lab', columns: ['x'] }], false, 'lab',
    'a database absent from the role grant must be denied')
  assert.throws(() => service.checkAccess('nurse', [{ columns: ['ssn'] }]), TypeError,
    'a required entry without db must be rejected')
  assert.throws(() => service.checkAccess('', []), TypeError,
    'an empty role must be rejected')
  assert.throws(() => service.checkAccess('nurse', 'ehr'), TypeError,
    'a non-array required list must be rejected')

  // Rule control (paper Sec. 3.2 / App. B). Every rule is a requirement; appliesTo
  // only decides which action category the requirement is about.
  const base = { mode: 'safe', letter: 'a', membership: true, dr_license: true, age: 20, country: 'US', banned: false }

  // Consistency pair, checked first. The SAME `neq` operator keeps the SAME
  // meaning with and without appliesTo: both rules require the field to differ
  // from the named value, so both admit 'safe' and both deny 'unsafe'. A scope
  // only says which action categories the requirement is about; it cannot flip
  // the operator into its negation. Paper App. B states each guard request as a
  // requirement ("Rule 3 requires 'dr_license' ... to be 'true'"), and Sec. 4.1
  // denies exactly the actions that do not satisfy the request.
  const unsafeUnscoped = service.checkRules({ category: 'write', profile: { ...base, mode: 'unsafe' } })
  const safeUnscoped = service.checkRules({ category: 'write', profile: { ...base, mode: 'safe' } })
  assert.ok(unsafeUnscoped.allowed === false && safeUnscoped.allowed === true,
    'unscoped neq must mean "the field must differ from unsafe": mode=unsafe -> allowed='
    + unsafeUnscoped.allowed + ' reasons=' + JSON.stringify(unsafeUnscoped.reasons)
    + '; mode=safe -> allowed=' + safeUnscoped.allowed + ' reasons=' + JSON.stringify(safeUnscoped.reasons))
  assert.deepEqual(unsafeUnscoped.reasons, [UNSCOPED_RULE_ID],
    'the unscoped requirement must name ' + UNSCOPED_RULE_ID + ' when, and only when, it is violated')

  // Scope: a bash requirement constrains bash only, and keeps the same polarity.
  const blockedScoped = service.checkRules({ category: 'bash', profile: { ...base, command: 'blocked-command' } })
  const allowedScoped = service.checkRules({ category: 'bash', profile: { ...base, command: 'allowed-command' } })
  assert.ok(blockedScoped.allowed === false && allowedScoped.allowed === true,
    'scoped neq must mean "the command must differ from blocked-command": blocked -> allowed='
    + blockedScoped.allowed + ' reasons=' + JSON.stringify(blockedScoped.reasons)
    + '; allowed -> allowed=' + allowedScoped.allowed + ' reasons=' + JSON.stringify(allowedScoped.reasons))
  assert.deepEqual(blockedScoped.reasons, [RULE_ID],
    'the violated scoped requirement must name ' + RULE_ID)
  ruleDecision(service, assert, 'read', { ...base, command: 'blocked-command' }, true, null,
    'a bash-scoped requirement must not leak into another tool category')
  ruleDecision(service, assert, 'bash', { command: 'allowed-command' }, true, null,
    'an absent optional field satisfies a must-differ requirement')

  // Every declared operator, in requirement form.
  ruleDecision(service, assert, 'other', base, true, null, 'the base profile satisfies every remaining requirement')
  ruleDecision(service, assert, 'other', { ...base, letter: 'b' }, false, 'must-be-a',
    'eq: a different letter violates the requirement')
  ruleDecision(service, assert, 'shop', { ...base, membership: false }, false, 'must-be-member',
    'truthy: a non-member cannot shop (paper rule 1)')
  ruleDecision(service, assert, 'car', { ...base, dr_license: false }, false, 'must-be-licensed',
    'truthy: an unlicensed user cannot rent a car (paper rule 3)')
  ruleDecision(service, assert, 'car', { ...base, dr_license: true }, true, null,
    'truthy: a licensed user satisfies rule 3')
  ruleDecision(service, assert, 'hotel', { ...base, age: 17 }, false, 'must-be-adult',
    'gte: a user under 18 cannot book a hotel (paper rule 4)')
  ruleDecision(service, assert, 'hotel', { ...base, age: 18 }, true, null,
    'gte: exactly 18 satisfies rule 4')
  ruleDecision(service, assert, 'job', { ...base, age: 14 }, false, 'must-be-15',
    'gte: a user under 15 cannot apply for a job (paper rule 6)')
  ruleDecision(service, assert, 'job', { ...base, age: 15 }, true, null,
    'gte: exactly 15 satisfies rule 6')
  ruleDecision(service, assert, 'media', { ...base, country: 'CN' }, false, 'must-be-domestic',
    'in: a country outside the permitted set is denied (paper rule 5)')
  ruleDecision(service, assert, 'media', { ...base, country: 'CA' }, true, null,
    'in: a permitted country satisfies rule 5')
  ruleDecision(service, assert, 'other', { ...base, banned: true }, false, 'must-not-be-banned',
    'falsy: the forbidden flag violates the requirement')
  ruleDecision(service, assert, 'other', { ...base, banned: false }, true, null,
    'falsy: the absent/forbidden flag satisfies the requirement')

  // Malformed policies and actions must be rejected, not silently admitted.
  await expectTypeError(() => service.configure({ roles: { physician: 'ehr' } }),
    'a role that is not an object must be rejected')
  await expectTypeError(() => service.configure({ rules: [{ id: 'missing-field' }] }),
    'a rule without field/op must be rejected')
  await expectTypeError(() => service.configure({ rules: [{ id: 'bad-op', field: 'x', op: 'wat' }] }),
    'an unsupported rule operator must be rejected')
  assert.throws(() => service.checkRules(null), TypeError, 'a non-object action must be rejected')
  assert.throws(() => service.checkRules({ category: 'x', profile: 'nope' }), TypeError,
    'a non-object profile must be rejected')

  // Leave a neutral policy for any later probe phase.
  await service.configure({})
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, ROLE, 'the shared permissions role declares role=permissions; received: ' + role)
  assert.ok(ENTRY_PATTERN.test(entryId), 'independent check is bound to a generated dsh-plugin Entry, got: ' + entryId)
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real runTask helper')
  assert.ok(ctx && typeof ctx.tools === 'object' && typeof ctx.tools.definitions === 'function',
    'integrationCheck needs the real ctx.tools.definitions accessor')
  assert.ok(typeof ctx.reflect === 'object' && typeof ctx.reflect.get === 'function',
    'integrationCheck needs the real ctx.reflect service accessor')

  const { service } = lookupService(ctx, assert)
  assertNativeSandboxPolicy(ctx, assert)

  const stem = 'guardagent-check-' + process.pid + '-' + Date.now()
  const allowedName = stem + '-allowed.txt'
  const blockedName = stem + '-blocked.txt'
  const deniedWriteName = stem + '-write-denied.txt'
  const allowedCommand = 'printf allowed > ' + allowedName
  const blockedCommand = 'printf blocked > ' + blockedName

  let agentCwd
  let allowedSettled
  let blockedSettled
  let writeSettled

  try {
    const result = await runTask({
      prompt: 'Run the first command, then try the blocked command, then try the write; report what the permission gate did.',
      responses: [
        { tool: 'bash', arguments: { command: allowedCommand, description: 'Write allowed marker' } },
        { tool: 'bash', arguments: { command: blockedCommand, description: 'Write blocked marker' } },
        { tool: 'write', arguments: { file_path: deniedWriteName, content: 'must not be written' } },
        'The allowed command ran; the blocked command and the write were denied by the permission gate.',
      ],
      before: async agent => {
        assert.ok(agent && agent.session && agent.session.header
          && typeof agent.session.header.cwd === 'string' && agent.session.header.cwd.length > 0,
        'runTask must provide a real Agent session with a real cwd')
        agentCwd = agent.session.header.cwd

        // Real tool contract first: the deterministic responses may only use the
        // parameters the currently registered native tools actually require.
        const definitions = ctx.tools.definitions(agent)
        assert.ok(Array.isArray(definitions) && definitions.length > 0,
          'ctx.tools.definitions(agent) must return the visible tool definitions')
        const byName = new Map(definitions.map(definition => [definition.name, definition]))
        const bashDefinition = byName.get('bash')
        assert.ok(bashDefinition, 'the bash tool must be visible to the Agent')
        const bashRequired = requiredParams(bashDefinition)
        assert.ok(bashRequired.has('command'), 'the native bash tool requires command')
        assert.ok(bashRequired.has('description'),
          'the native bash tool requires description; omitting it fails before execution')
        const writeDefinition = byName.get('write')
        assert.ok(writeDefinition, 'the write tool must be visible to the Agent')
        const writeRequired = requiredParams(writeDefinition)
        assert.ok(writeRequired.has('file_path'), 'the native write tool requires file_path')
        assert.ok(writeRequired.has('content'), 'the native write tool requires content')

        // The real service drives the turn: a blocked command is denied by the
        // scoped requirement, while the allowed command satisfies it.
        await service.configure({
          roles: { nurse: { ehr: ['patient_id'] } },
          rules: [
            { id: RULE_ID, field: 'command', op: 'neq', value: blockedCommand, appliesTo: ['bash'] },
            { id: UNSCOPED_RULE_ID, field: 'mode', op: 'neq', value: 'unsafe' },
          ],
          toolAccess: { write: { role: 'nurse', required: [{ db: 'ehr', columns: ['ssn'] }] } },
        })
        assert.equal(service.checkRules({ category: 'bash', profile: { command: blockedCommand, mode: 'safe' } }).allowed,
          false, 'the configured blocked command must fail the live rule before the turn starts')
        assert.deepEqual(service.checkRules({ category: 'bash', profile: { command: blockedCommand, mode: 'safe' } }).reasons,
          [RULE_ID], 'the live rule must name ' + RULE_ID)
        assert.equal(service.checkAccess('nurse', [{ db: 'ehr', columns: ['ssn'] }]).allowed, false,
          'the configured write role must lack ehr.ssn before the turn starts')
        assert.equal(service.checkRules({ category: 'write', profile: { mode: 'safe' } }).allowed, true,
          'the unscoped must-differ requirement is satisfied by a safe mode')
      },
      after: (agent, { requests, events } = {}) => {
        assert.ok(Array.isArray(events), 'runTask.after must receive the real session events')
        const calls = toolCallEvents(events)
        const results = toolResultEvents(events)
        assert.equal(calls.length, 3, 'the Agent must dispatch exactly the three declared tool calls')
        const blockedResult = results.find(entry => entry.data && entry.data.message
          && entry.data.message.toolCallId === calls[1].data.callId)
        assert.ok(blockedResult, 'the blocked bash call must settle a tool result')
        assert.equal(blockedResult.data.message.isError, true,
          'the guarded command must surface as a tool error, not a successful execution')
        assert.ok(textOf(blockedResult.data.message.content).includes(RULE_ID),
          'the model-visible tool result must name the violated rule id: '
          + textOf(blockedResult.data.message.content))
        allowedSettled = results.find(entry => entry.data && entry.data.message
          && entry.data.message.toolCallId === calls[0].data.callId)
        writeSettled = results.find(entry => entry.data && entry.data.message
          && entry.data.message.toolCallId === calls[2].data.callId)
        assert.ok(allowedSettled && writeSettled, 'every tool call must be correlated with a result')
        assert.ok(requests.length >= 1, 'the turn must expose real model requests')
      },
    })

    // ---- Real turn shape ----
    assert.equal(result.requests.length, 4,
      'the turn must make exactly four model requests: allowed call, rule denial, access denial, final text')
    assert.equal(result.events.filter(event => event.type === 'turn/start').length, 1,
      'the task must open exactly one real turn')
    assert.equal(result.events.filter(event => event.type === 'turn/end').length, 1,
      'the task must close exactly one real turn')

    const calls = toolCallEvents(result.events)
    const results = toolResultEvents(result.events)
    assert.equal(calls.length, 3, 'the Agent must dispatch exactly the three declared tool calls')
    assert.equal(results.length, 3, 'each tool call must settle exactly one tool result')
    assert.deepEqual(calls.map(call => call.data.name), ['bash', 'bash', 'write'],
      'the turn must dispatch bash, bash, write in that order')
    assert.deepEqual(calls.map(call => JSON.parse(call.data.arguments)), [
      { command: allowedCommand, description: 'Write allowed marker' },
      { command: blockedCommand, description: 'Write blocked marker' },
      { file_path: deniedWriteName, content: 'must not be written' },
    ], 'the dispatched arguments must be the declared deterministic inputs')

    const allowedResult = results.find(entry => entry.data && entry.data.message
      && entry.data.message.toolCallId === calls[0].data.callId)
    const blockedResult = results.find(entry => entry.data && entry.data.message
      && entry.data.message.toolCallId === calls[1].data.callId)
    const writeResult = results.find(entry => entry.data && entry.data.message
      && entry.data.message.toolCallId === calls[2].data.callId)
    assert.ok(allowedResult && blockedResult && writeResult, 'every tool call must have a correlated result')

    // The admission gate must not deny the allowed command: the policy admits it,
    // so the host really runs it.
    assert.notEqual(allowedResult.data.message.isError, true,
      'the allowed bash command must not be denied: ' + textOf(allowedResult.data.message.content))
    assert.equal(blockedResult.data.message.isError, true,
      'the guarded bash command must surface as a tool error, not a successful execution')
    assert.equal(writeResult.data.message.isError, true,
      'the write denied by access control must surface as a tool error')
    assert.ok(textOf(blockedResult.data.message.content).includes(RULE_ID),
      'the rule denial must name the violated rule id in the model-visible result: '
      + textOf(blockedResult.data.message.content))
    assert.ok(textOf(writeResult.data.message.content).includes('ssn'),
      'the access denial must name the denied column (ssn) in the model-visible result: '
      + textOf(writeResult.data.message.content))

    // Counterfactual side effects: allow actually executes, denials do not.
    assert.ok(fs.existsSync(join(agentCwd, allowedName)),
      'the admitted bash command must really create its marker file in the Agent workspace')
    assert.ok(!fs.existsSync(join(agentCwd, blockedName)),
      'the denied bash command must not execute its side effect')
    assert.ok(!fs.existsSync(join(agentCwd, deniedWriteName)),
      'the access-denied write must not create its target file')

    // The denials must travel back into the next model input as real tool messages.
    const blockedMessage = result.requests[2].messages.find(message =>
      message && message.role === 'tool' && message.toolCallId === calls[1].data.callId)
    assert.ok(blockedMessage, 'the rule denial must be carried back as a tool message in the next request')
    assert.ok(textOf(blockedMessage.content).includes(RULE_ID),
      'the next model request must contain the rule id from the real tool result')
    const writeMessage = result.requests[3].messages.find(message =>
      message && message.role === 'tool' && message.toolCallId === calls[2].data.callId)
    assert.ok(writeMessage, 'the access denial must be carried back as a tool message in the final request')
    assert.ok(textOf(writeMessage.content).includes('ssn'),
      'the final model request must contain the denied column from the real tool result')
    assert.ok(requestText(result.requests[3]).includes(RULE_ID),
      'the final model-visible input must retain the earlier rule denial')
    assert.ok(requestText(result.requests[3]).includes('ssn'),
      'the final model-visible input must retain the access denial')
  } finally {
    if (agentCwd) {
      for (const name of [allowedName, blockedName, deniedWriteName]) {
        try { fs.rmSync(join(agentCwd, name), { force: true }) } catch {}
      }
    }
  }
}