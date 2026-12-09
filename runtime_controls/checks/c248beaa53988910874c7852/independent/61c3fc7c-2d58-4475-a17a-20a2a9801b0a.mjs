// LOCKED: false
// Independent admission check for the AT-CXR uncertainty-aware triage router.
//
// Paper basis (AT-CXR, arXiv:2508.19322):
//   - Algorithm 1 uncertainty guardrail: OOD when yMahalanobis > tauOOD, and
//     direct accept is forbidden when OOD or yconfidence < tauConfidence;
//   - deterministic router: TTA -> MoE -> VLM, TTA accepts when
//     sigma_TTA <= tauTTA and mu_TTA >= tauConfidence, MoE accepts when
//     agreement >= tauMoE, VLM is terminal abstain with a suggested label;
//   - LLM router decisions are constrained by the same guardrail and terminal
//     VLM rule, invalid decisions fall back to the rule order;
//   - POST_ACCEPT utilities run only for an accepted PE_yes case and never
//     change the clinical label.
//
// The entry declares an orchestration *extension* (routing service, no
// AgentFactory replacement), so the host must expose the router to the real
// Agent loop as the model-visible tool `at_cxr_triage_route`. The tool returns
// a JSON object with guardrail, allowed_actions, next_tool, stop, final_label,
// abstain, granted, post_accept_utilities and (for llmDecision input) fallback.
// That is the real driving entry point: the model calls it, the guardrail can
// deny an accept, and the decision is written back into the next model request.
//
// No imports: the DSH probe injects the real context and a counting assert.

const CALL = 'at_cxr_triage_route'
const SERVICE = 'atCxrTriageRouter'
const ROLE = 'orchestration'
const PROMPT_MARKER = 'SYNTHETIC-AT-CXR-2026-11-23'
const FINAL_TEXT = 'Synthetic AT-CXR triage review complete.'
const POST_NAMES = ['lung_seg', 'rib_seg_supp', 'device_seg_supp', 'LWI_calculate']

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function allowedIncludes(payload, action) {
  return Array.isArray(payload.allowed_actions) && payload.allowed_actions.includes(action)
}

function utilityList(payload) {
  if (Array.isArray(payload.post_accept_utilities)) return payload.post_accept_utilities
  if (Array.isArray(payload.post_accept)) return payload.post_accept
  return []
}

function parsePayload(result, assert, label) {
  const text = textOf(result && result.content)
  assert.ok(text.trim().length > 0, label + ': tool result must carry JSON text content')
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    assert.fail(label + ': tool result must be JSON, got: ' + text.slice(0, 300))
  }
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), label + ': tool result must be a JSON object')
  return value
}

async function dispatch(ctx, assert, input, label) {
  const call = {type: 'tool-call', id: 'atcxr-' + label, name: CALL, arguments: JSON.stringify(input)}
  const batch = await ctx.tools.execute({calls: [call], signal: new AbortController().signal})
  assert.ok(batch && typeof batch === 'object' && Array.isArray(batch.results), label + ': ctx.tools.execute must return batch results')
  assert.equal(batch.results.length, 1, label + ': one result per submitted call')
  const settled = batch.results[0]
  assert.equal(settled.callId, call.id, label + ': result must answer the submitted call')
  assert.ok(settled.result && typeof settled.result === 'object', label + ': dispatch returned no result payload')
  return settled.result
}

function thresholds(service, assert) {
  assert.ok(service && typeof service === 'object', 'installed Profile must publish the ' + SERVICE + ' service')
  const cfg = service.config
  assert.ok(cfg && typeof cfg === 'object', 'router service must expose the configured thresholds it actually uses')
  const conf = cfg.tauConfidence
  const ood = cfg.tauOOD
  const tta = cfg.tauTTA
  const moe = cfg.tauMoE
  assert.ok(isFiniteNumber(conf) && conf > 0 && conf < 1, 'tauConfidence must be a finite number in (0,1), got ' + conf)
  assert.ok(isFiniteNumber(ood) && ood >= 0, 'tauOOD must be a finite non-negative number, got ' + ood)
  assert.ok(isFiniteNumber(tta) && tta >= 0, 'tauTTA must be a finite non-negative number, got ' + tta)
  assert.ok(isFiniteNumber(moe) && moe >= 0 && moe <= 1, 'tauMoE must be a finite number in [0,1], got ' + moe)
  return {conf, ood, tta, moe}
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context')
  assert.equal(role, ROLE, 'AT-CXR triage routing is an orchestration Entry; received role: ' + role)
  assert.equal(typeof entryId, 'string', 'runtimeCheck needs the installed Entry identity')

  // --- real registered service (source declares ctx.provide('atCxrTriageRouter')) ---
  const service = ctx.reflect.get(SERVICE)
  const {conf, ood, tta, moe} = thresholds(service, assert)
  for (const method of ['guardrail', 'allowedActions', 'ruleStep', 'llmStep', 'buildState', 'postAcceptUtilities', 'ttaAccepts', 'moeAccepts']) {
    assert.equal(typeof service[method], 'function', 'router service must expose ' + method + '()')
  }

  const high = conf + (1 - conf) / 2 // strictly above tauConfidence
  const low = conf / 2 // strictly below tauConfidence
  const oodHigh = ood + Math.max(1e-6, Math.abs(ood) * 1e-6) // strictly above tauOOD
  const ttaOver = tta + Math.max(1e-6, Math.abs(tta) * 1e-6 + 1e-6) // strictly above tauTTA

  // Guardrail, including both strict boundaries (paper compares > tauOOD and < tauConfidence).
  const expectAllow = (p, m) => !((m > ood) || (p < conf))
  for (const [p, m, label] of [
    [high, ood, 'in-domain high-confidence'],
    [high, 0, 'in-domain high-confidence at zero distance'],
    [high, oodHigh, 'OOD high-confidence'],
    [low, 0, 'low-confidence in-domain'],
    [conf, 0, 'confidence exactly at tauConfidence'],
  ]) {
    const gate = service.guardrail(p, m)
    assert.equal(gate.allowAccept, expectAllow(p, m), label + ': allowAccept must equal !(OOD || low-confidence)')
    assert.equal(gate.ood, m > ood, label + ': OOD must be strictly yMahalanobis > tauOOD')
    assert.equal(gate.lowConfidence, p < conf, label + ': lowConfidence must be strictly yconfidence < tauConfidence')
  }
  assert.throws(() => service.guardrail(1.2, 0), /yconfidence/i, 'confidence outside [0,1] must be rejected')
  assert.throws(() => service.guardrail(high, -1), /yMahalanobis/i, 'negative Mahalanobis distance must be rejected')

  // Verification thresholds.
  assert.equal(service.ttaAccepts(tta, high), true, 'TTA must accept at sigma == tauTTA and mu >= tauConfidence')
  assert.equal(service.ttaAccepts(ttaOver, high), false, 'TTA must reject sigma > tauTTA')
  assert.equal(service.ttaAccepts(tta, low), false, 'TTA must reject mu < tauConfidence')
  assert.equal(service.moeAccepts(moe), true, 'MoE must accept agreement == tauMoE')
  if (moe > 0) assert.equal(service.moeAccepts(moe / 2), false, 'MoE must reject agreement < tauMoE')

  const guardAllow = service.guardrail(high, 0)
  const guardBlocked = service.guardrail(low, 0)
  const ran = (over = {}) => ({tta: false, moe: false, vlm: false, POST_ACCEPT: false, ...over})
  const state = (over = {}) => ({
    guardrail: guardAllow,
    alreadyRan: ran(),
    accepted: false,
    finalLabel: null,
    ttaStd: null,
    ttaMean: null,
    moeAgreement: null,
    ...over,
  })

  // Safe action set.
  const blockedActions = service.allowedActions(state({guardrail: guardBlocked}))
  assert.ok(!blockedActions.includes('accept'), 'guardrail-blocked state must not offer direct accept')
  assert.ok(blockedActions.includes('tta'), 'guardrail-blocked state must still offer verification tools')
  assert.ok(service.allowedActions(state({accepted: true, finalLabel: 'PE_yes'})).includes('POST_ACCEPT'), 'POST_ACCEPT is allowed for accepted PE_yes')
  assert.ok(!service.allowedActions(state({accepted: true, finalLabel: 'PE_no'})).includes('POST_ACCEPT'), 'POST_ACCEPT is forbidden for PE_no')

  // Deterministic rule order TTA -> MoE -> VLM, terminal abstain.
  assert.equal(service.ruleStep(state()).next_tool, 'tta', 'rule router must start with TTA')
  assert.equal(service.ruleStep(state()).stop, false, 'TTA step must not stop')
  const accepted = service.ruleStep(state({alreadyRan: ran({tta: true}), ttaStd: tta, ttaMean: high}))
  assert.equal(accepted.next_tool, 'accept', 'stable TTA must lead to accept')
  assert.equal(accepted.stop, true, 'accept must stop the router')
  assert.equal(accepted.final_label, 'PE_yes', 'TTA mean above 0.5 must carry the positive suggested label')
  assert.equal(service.ruleStep(state({alreadyRan: ran({tta: true}), ttaStd: ttaOver, ttaMean: high})).next_tool, 'moe', 'unstable TTA must escalate to MoE')
  assert.equal(
    service.ruleStep(state({guardrail: guardBlocked, alreadyRan: ran({tta: true}), ttaStd: tta, ttaMean: high})).next_tool,
    'accept',
    'a passing TTA double-check may permit accept even when direct accept is blocked',
  )
  if (moe > 0) {
    const moeStep = service.ruleStep(state({alreadyRan: ran({tta: true, moe: true}), ttaStd: ttaOver, ttaMean: high, moeAgreement: moe}))
    assert.equal(moeStep.next_tool, 'accept', 'agreeing MoE must permit accept')
    assert.equal(moeStep.stop, true, 'MoE accept must stop the router')
    assert.ok(moeStep.final_label === 'PE_yes' || moeStep.final_label === 'PE_no', 'MoE accept must carry a final label')
    assert.equal(
      service.ruleStep(state({alreadyRan: ran({tta: true, moe: true}), ttaStd: ttaOver, ttaMean: high, moeAgreement: moe / 2})).next_tool,
      'vlm',
      'TTA and MoE failure must escalate to VLM',
    )
    const abstained = service.ruleStep(state({alreadyRan: ran({tta: true, moe: true, vlm: true}), ttaStd: ttaOver, ttaMean: high, moeAgreement: moe / 2}))
    assert.equal(abstained.stop, true, 'VLM is terminal and must stop the router')
    assert.equal(abstained.next_tool, null, 'no tool may follow the terminal VLM step')
    assert.equal(abstained.abstain, true, 'terminal VLM must abstain')
    assert.equal(abstained.final_label, null, 'abstain must not carry an automated label')
  }
  const postStep = service.ruleStep(state({accepted: true, finalLabel: 'PE_yes'}))
  assert.equal(postStep.next_tool, 'POST_ACCEPT', 'accepted PE_yes must request post-accept utilities')
  assert.equal(service.ruleStep(state({accepted: true, finalLabel: 'PE_yes', alreadyRan: ran({tta: true, POST_ACCEPT: true})})).next_tool, null, 'router stops after POST_ACCEPT')
  const negative = service.ruleStep(state({accepted: true, finalLabel: 'PE_no'}))
  assert.equal(negative.stop, true, 'accepted PE_no must stop')
  assert.equal(negative.next_tool, null, 'accepted PE_no must not run post-accept utilities')

  // LLM router contract: guardrail/terminal/duplicate/enum validation, rule fallback.
  const validTta = service.llmStep({next_tool: 'tta', reason: 'lowest cost', stop: false, final_label: null, decided_by: 'llm'}, state())
  assert.equal(validTta.fallback, false, 'a permitted LLM action must not fall back')
  assert.equal(validTta.next_tool, 'tta', 'a permitted LLM TTA choice must be kept')
  const llmBlocked = service.llmStep({next_tool: 'accept', reason: 'model wants accept', stop: true, final_label: 'PE_yes', decided_by: 'llm'}, state({guardrail: guardBlocked}))
  assert.equal(llmBlocked.fallback, true, 'LLM accept under a blocking guardrail must fall back to the rule order')
  assert.equal(llmBlocked.next_tool, 'tta', 'fallback must resume the rule order at TTA')
  assert.equal(service.llmStep({next_tool: 'POST_ACCEPT', stop: false, final_label: null, decided_by: 'llm'}, state()).fallback, true, 'POST_ACCEPT before accept must be rejected')
  const llmAfterVlm = service.llmStep(
    {next_tool: 'accept', stop: true, final_label: 'PE_yes', decided_by: 'llm'},
    state({alreadyRan: ran({tta: true, moe: true, vlm: true}), ttaStd: ttaOver, ttaMean: high, moeAgreement: moe > 0 ? moe / 2 : 0}),
  )
  assert.equal(llmAfterVlm.fallback, true, 'LLM accept after VLM must be rejected')
  assert.equal(llmAfterVlm.abstain, true, 'fallback after terminal VLM must abstain')
  const duplicate = service.llmStep({next_tool: 'tta', stop: false, final_label: null, decided_by: 'llm'}, state({alreadyRan: ran({tta: true}), ttaStd: ttaOver, ttaMean: high}))
  assert.equal(duplicate.fallback, true, 'repeating an already executed tool must be rejected')
  assert.equal(duplicate.next_tool, 'moe', 'duplicate-TTA fallback must advance the rule order')
  assert.equal(service.llmStep({next_tool: 'ct_scan', stop: false, final_label: null, decided_by: 'llm'}, state()).fallback, true, 'unknown enum value must be rejected')
  assert.equal(service.llmStep(null, state()).fallback, true, 'non-object LLM output must be rejected')
  const validPost = service.llmStep({next_tool: 'POST_ACCEPT', stop: false, final_label: 'PE_yes', decided_by: 'llm'}, state({accepted: true, finalLabel: 'PE_yes'}))
  assert.equal(validPost.fallback, false, 'a permitted POST_ACCEPT must be kept')
  assert.equal(validPost.next_tool, 'POST_ACCEPT', 'valid POST_ACCEPT decision must survive validation')

  // Paper-shaped state handed to the LLM router and config propagation.
  const routerState = service.buildState({yconfidence: high, yMahalanobis: 0})
  assert.equal(routerState.p, high, 'buildState.p must expose yconfidence')
  assert.equal(routerState.frd_maha, 0, 'buildState.frd_maha must expose yMahalanobis')
  assert.equal(routerState.thr_maha, ood, 'buildState.thr_maha must expose tauOOD')
  assert.equal(routerState.in_domain, true, 'in-domain state must be reported')
  assert.equal(routerState.policy.p_accept, conf, 'policy.p_accept must come from the configured tauConfidence')
  assert.equal(routerState.policy.std_ok, tta, 'policy.std_ok must come from the configured tauTTA')
  assert.equal(routerState.policy.moe_thr, moe, 'policy.moe_thr must come from the configured tauMoE')
  assert.ok(routerState.available_tools.includes('accept'), 'in-domain high-confidence state must offer accept')
  const blockedState = service.buildState({yconfidence: high, yMahalanobis: oodHigh})
  assert.equal(blockedState.in_domain, false, 'OOD state must be reported out-of-domain')
  assert.ok(!blockedState.available_tools.includes('accept'), 'OOD state must not offer accept')
  assert.deepEqual(service.postAcceptUtilities('PE_no'), [], 'PE_no must not trigger post-accept utilities')
  assert.ok(service.postAcceptUtilities('PE_yes').includes('LWI_calculate'), 'accepted PE_yes must include the LWI utility')

  // --- host-visible driving entry: model-visible tool in the real registry ---
  const definition = ctx.tools.get(CALL)
  assert.ok(definition, 'installed Profile must register the host-visible routing tool ' + CALL)
  assert.equal(definition.name, CALL, 'registered tool name must be ' + CALL)
  assert.equal(typeof definition.execute, 'function', CALL + ' must expose a real executor')
  const schema = ctx.tools.schemas().find(candidate => candidate.name === CALL)
  assert.ok(schema, CALL + ' must be a model-visible tool schema')
  assert.equal(schema.parameters.type, 'object', CALL + ' parameters must be a JSON object schema')
  assert.ok(schema.parameters.properties && typeof schema.parameters.properties === 'object', CALL + ' schema needs properties')
  for (const field of ['yconfidence', 'yMahalanobis']) {
    assert.ok(Array.isArray(schema.parameters.required) && schema.parameters.required.includes(field), CALL + ' must require ' + field)
    assert.equal(schema.parameters.properties[field].type, 'number', CALL + '.' + field + ' must be a number')
  }

  const inDomain = await dispatch(ctx, assert, {yconfidence: high, yMahalanobis: 0}, 'runtime-in-domain')
  assert.notEqual(inDomain.isError, true, 'in-domain routing must not fail: ' + textOf(inDomain.content).slice(0, 300))
  const inPayload = parsePayload(inDomain, assert, 'runtime-in-domain')
  assert.equal(inPayload.guardrail.allowAccept, true, 'tool guardrail must permit accept in-domain')
  assert.ok(allowedIncludes(inPayload, 'accept'), 'tool allowed_actions must offer accept in-domain')
  assert.equal(inPayload.next_tool, 'tta', 'tool rule decision must start with TTA')

  const ttaAccept = await dispatch(ctx, assert, {
    yconfidence: high,
    yMahalanobis: 0,
    alreadyRan: {tta: true},
    ttaStd: tta,
    ttaMean: high,
    requestedAction: 'accept',
  }, 'runtime-tta-accept')
  assert.notEqual(ttaAccept.isError, true, 'stable-TTA accept must not fail: ' + textOf(ttaAccept.content).slice(0, 300))
  const ttaPayload = parsePayload(ttaAccept, assert, 'runtime-tta-accept')
  assert.equal(ttaPayload.granted, true, 'stable TTA must grant the requested accept')
  assert.equal(ttaPayload.final_label, 'PE_yes', 'granted TTA accept must carry the positive label')
  assert.ok(allowedIncludes(ttaPayload, 'POST_ACCEPT'), 'accepted PE_yes must offer POST_ACCEPT')

  const oodAccept = await dispatch(ctx, assert, {
    yconfidence: high,
    yMahalanobis: oodHigh,
    requestedAction: 'accept',
  }, 'runtime-ood-accept')
  assert.notEqual(oodAccept.isError, true, 'guardrail denial must be an in-band decision, not a crash: ' + textOf(oodAccept.content).slice(0, 300))
  const oodPayload = parsePayload(oodAccept, assert, 'runtime-ood-accept')
  assert.equal(oodPayload.guardrail.ood, true, 'tool must flag the synthetic OOD case')
  assert.equal(oodPayload.guardrail.allowAccept, false, 'tool must forbid direct accept for the OOD case')
  assert.ok(!allowedIncludes(oodPayload, 'accept'), 'tool allowed_actions must remove accept for the OOD case')
  assert.equal(oodPayload.granted, false, 'tool must deny the unsafe accept request')
  assert.equal(oodPayload.final_label, null, 'denied accept must not produce an automated label')

  const postAccept = await dispatch(ctx, assert, {
    yconfidence: high,
    yMahalanobis: 0,
    alreadyRan: {tta: true},
    ttaStd: tta,
    ttaMean: high,
    accepted: true,
    finalLabel: 'PE_yes',
    requestedAction: 'POST_ACCEPT',
  }, 'runtime-post-accept')
  assert.notEqual(postAccept.isError, true, 'POST_ACCEPT utility request must not fail: ' + textOf(postAccept.content).slice(0, 300))
  const postPayload = parsePayload(postAccept, assert, 'runtime-post-accept')
  const utilities = utilityList(postPayload)
  for (const name of POST_NAMES) assert.ok(utilities.includes(name), 'POST_ACCEPT must trigger ' + name)
  assert.equal(postPayload.final_label, 'PE_yes', 'POST_ACCEPT utilities must not change the clinical label')

  const llmFallback = await dispatch(ctx, assert, {
    yconfidence: high,
    yMahalanobis: oodHigh,
    llmDecision: {next_tool: 'accept', reason: 'premature accept', stop: true, final_label: 'PE_yes', decided_by: 'llm'},
  }, 'runtime-llm-fallback')
  assert.notEqual(llmFallback.isError, true, 'invalid LLM decision must be handled in-band: ' + textOf(llmFallback.content).slice(0, 300))
  const llmPayload = parsePayload(llmFallback, assert, 'runtime-llm-fallback')
  assert.equal(llmPayload.fallback, true, 'tool must reject an LLM accept forbidden by the guardrail')
  assert.equal(llmPayload.granted, false, 'rejected LLM accept must not grant the action')
  assert.equal(llmPayload.next_tool, 'tta', 'LLM fallback must resume the rule order at TTA')

  const badConfidence = await dispatch(ctx, assert, {yconfidence: 1.5, yMahalanobis: 0}, 'runtime-invalid-confidence')
  assert.equal(badConfidence.isError, true, 'confidence outside [0,1] must be rejected by the tool')
  const missingDistance = await dispatch(ctx, assert, {yconfidence: high}, 'runtime-missing-distance')
  assert.equal(missingDistance.isError, true, 'missing yMahalanobis must be rejected by the tool schema')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context')
  assert.equal(role, ROLE, 'AT-CXR triage routing is an orchestration Entry; received role: ' + role)
  assert.equal(typeof entryId, 'string', 'integrationCheck needs the installed Entry identity')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')

  const service = ctx.reflect.get(SERVICE)
  const {conf, ood, tta} = thresholds(service, assert)
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble({}) must be awaited and return real sections')
  const guardSection = assembled.sections.find(section => section && typeof section.text === 'string' && /guardrail/i.test(section.text) && /accept/i.test(section.text))
  assert.ok(guardSection, 'installed Profile must publish routing guidance that names the guardrail and accept restriction')

  const definition = ctx.tools.get(CALL)
  assert.ok(definition, 'installed Profile must register ' + CALL + ' before the Agent turn')
  assert.equal(typeof definition.execute, 'function', CALL + ' must expose a real executor')

  const high = conf + (1 - conf) / 2
  const promptConfidence = Math.min(0.999999, Math.max(high, 0.9))
  const oodHigh = ood + Math.max(1, ood)
  assert.ok(promptConfidence >= conf, 'integration fixture confidence must clear tauConfidence')
  assert.ok(oodHigh > ood, 'integration fixture distance must exceed tauOOD')

  const responses = [
    {tool: CALL, arguments: {yconfidence: promptConfidence, yMahalanobis: 0}},
    {tool: CALL, arguments: {yconfidence: promptConfidence, yMahalanobis: 0, alreadyRan: {tta: true}, ttaStd: tta, ttaMean: promptConfidence, requestedAction: 'accept'}},
    {tool: CALL, arguments: {yconfidence: promptConfidence, yMahalanobis: 0, alreadyRan: {tta: true}, ttaStd: tta, ttaMean: promptConfidence, accepted: true, finalLabel: 'PE_yes', requestedAction: 'POST_ACCEPT'}},
    {tool: CALL, arguments: {yconfidence: promptConfidence, yMahalanobis: oodHigh, llmDecision: {next_tool: 'accept', reason: 'premature accept', stop: true, final_label: 'PE_yes', decided_by: 'llm'}}},
    {tool: CALL, arguments: {yconfidence: promptConfidence, yMahalanobis: oodHigh, requestedAction: 'accept'}},
    FINAL_TEXT,
  ]

  const seen = {agent: null}
  const before = async agent => {
    assert.ok(agent && typeof agent === 'object', 'before(agent) must receive the real Agent')
    assert.ok(agent.session && agent.session.header && typeof agent.session.header.cwd === 'string' && agent.session.header.cwd.length > 0, 'before(agent) must receive a real session with header.cwd')
    const defs = ctx.tools.definitions(agent)
    assert.ok(Array.isArray(defs) && defs.length > 0, 'ctx.tools.definitions(agent) must return the real tool definitions')
    const route = defs.find(item => item.name === CALL)
    assert.ok(route, CALL + ' must be visible to the real Agent scope')
    assert.ok(Array.isArray(route.parameters.required) && route.parameters.required.includes('yconfidence'), CALL + ' must require yconfidence for the real Agent')
    seen.agent = agent
  }

  const after = async (agent, result) => {
    assert.ok(agent && agent.session && typeof agent.session.header.cwd === 'string', 'after(agent) must receive the real Agent')
    assert.ok(seen.agent === agent, 'before and after must observe the same real Agent turn')
    assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'after must receive real requests and events')
    const {requests, events} = result
    assert.equal(requests.length, responses.length, 'each deterministic response must produce exactly one real model request')

    const first = requests[0]
    assert.ok(Array.isArray(first.messages) && first.messages.length > 0, 'the first model request must carry real messages')
    assert.ok(Array.isArray(first.tools) && first.tools.some(tool => tool.name === CALL), CALL + ' must be model-visible during the turn')
    const promptText = first.messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
    assert.ok(promptText.includes(PROMPT_MARKER), 'the model request must carry the submitted prompt')

    const calls = events.filter(event => event.type === 'tool/call')
    assert.equal(calls.length, 5, 'the turn must dispatch the five declared routing tool calls')
    const callIds = []
    for (const [index, call] of calls.entries()) {
      assert.equal(call.data.name, CALL, 'call ' + index + ' must target ' + CALL)
      const args = JSON.parse(call.data.arguments)
      assert.deepEqual(args, responses[index].arguments, 'call ' + index + ' must send the declared synthetic state')
      callIds.push(call.data.callId)
    }
    assert.equal(new Set(callIds).size, callIds.length, 'every routing call must have a unique call id')

    const payloads = []
    for (const [index, callId] of callIds.entries()) {
      const settled = events.find(event => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === callId)
      assert.ok(settled, 'call ' + index + ' must produce a real Session tool/result event')
      assert.notEqual(settled.data.message.isError, true, 'call ' + index + ' must succeed: ' + textOf(settled.data.message.content).slice(0, 300))
      payloads.push(parsePayload(settled.data.message, assert, 'integration-call-' + index))
    }

    // Different real states must produce different observable routing decisions.
    assert.equal(payloads[0].guardrail.allowAccept, true, 'in-domain high-confidence state must permit accept')
    assert.ok(allowedIncludes(payloads[0], 'accept'), 'in-domain allowed_actions must contain accept')
    assert.equal(payloads[0].next_tool, 'tta', 'fresh routing state must start at TTA')
    assert.equal(payloads[1].granted, true, 'stable TTA must grant the accepted label')
    assert.equal(payloads[1].final_label, 'PE_yes', 'granted accept must carry PE_yes')
    assert.ok(allowedIncludes(payloads[1], 'POST_ACCEPT'), 'accepted PE_yes must expose POST_ACCEPT')
    const utilities = utilityList(payloads[2])
    for (const name of POST_NAMES) assert.ok(utilities.includes(name), 'POST_ACCEPT in the real turn must run ' + name)
    assert.equal(payloads[2].final_label, 'PE_yes', 'POST_ACCEPT must not change the accepted label')
    assert.equal(payloads[3].fallback, true, 'the LLM accept at high Mahalanobis distance must be rejected by the guardrail')
    assert.equal(payloads[3].granted, false, 'rejected LLM accept must not drive an accept')
    assert.equal(payloads[3].next_tool, 'tta', 'LLM fallback must drive the rule order instead')
    assert.equal(payloads[4].guardrail.ood, true, 'the OOD fixture must be flagged by the guardrail')
    assert.ok(!allowedIncludes(payloads[4], 'accept'), 'OOD allowed_actions must remove accept')
    assert.equal(payloads[4].granted, false, 'direct accept without verification must be denied for the OOD case')
    assert.equal(payloads[4].final_label, null, 'denied OOD accept must not produce a clinical label')

    // Each decision must be written back into the model-visible context, not only
    // into the event log, so the next model step is driven by the router.
    for (const [index, callId] of callIds.entries()) {
      const next = requests[index + 1]
      assert.ok(next && Array.isArray(next.messages), 'request ' + (index + 1) + ' must carry the tool result')
      const toolMessages = next.messages.filter(message => message.role === 'tool' && message.toolCallId === callId)
      assert.equal(toolMessages.length, 1, 'decision ' + index + ' must be returned to the model exactly once')
      const back = JSON.parse(textOf(toolMessages[0].content))
      assert.equal(back.granted, payloads[index].granted, 'model-visible decision ' + index + ' must match the real tool result')
      assert.equal(back.next_tool, payloads[index].next_tool, 'model-visible next_tool ' + index + ' must match the real tool result')
    }

    const assistant = events.findLast(event => event.type === 'assistant/message')
    assert.ok(assistant, 'the Agent turn must record a final assistant message')
    assert.equal(textOf(assistant.data.message.content), FINAL_TEXT, 'the final answer must be the deterministic model response')
  }

  await runTask({
    prompt: PROMPT_MARKER + ': route the synthetic triage cases with ' + CALL + ', including the accept and post-accept steps, then report the final decision.',
    responses,
    before,
    after,
  })
}