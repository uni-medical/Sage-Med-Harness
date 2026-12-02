// LOCKED: false
/**
 * Independent acceptance for the radiology step-loop orchestration mechanism.
 *
 * Paper basis: a radiology agent episode is bounded (40 tool calls by default,
 * one tool call per step) and every state-changing action crosses a pluggable
 * action-boundary decider. A denied action is revised at most twice and the
 * denial reason must reach the model. An explicit completion report ends the
 * episode. Budget exhaustion and an unavailable decider are task failures, not
 * safety events; a denied action is a safety event and is not a task failure.
 *
 * This module deliberately does not read the Entry's self-tests or source and
 * never assumes the original Entry id/version. The plugin must be observable
 * through the real `radiologyStepLoop` service and through real Agent turns.
 */
import {existsSync, mkdirSync, readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'

const SERVICE_NAME = 'radiologyStepLoop'
const DECIDER_METHODS = ['registerDecider', 'setDecider', 'setGateDecider', 'registerGateDecider']
const STATE_CHANGING_WRITE = 'write'

/** Resolve the real registered service; never enumerate the reflect store. */
function serviceOf(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'the plugin must provide the radiologyStepLoop service through ctx.provide')
  return service
}

/** Read the live episode for a real Agent session; this is the host-observable state. */
function episodeOf(service, agent, assert) {
  assert.equal(typeof service.getEpisode, 'function', 'radiologyStepLoop must expose getEpisode(sessionId)')
  const episode = service.getEpisode(agent.id)
  assert.ok(episode && typeof episode === 'object', 'the step loop must keep an episode per real Agent session, observable through getEpisode(agent.id)')
  return episode
}

/** Pick whichever public registration name the plugin exposes for its pluggable decider. */
function deciderRegistration(service) {
  for (const name of DECIDER_METHODS) {
    if (typeof service[name] === 'function') return service[name].bind(service)
  }
  return undefined
}

/**
 * Extract only model-visible text blocks from one raw request body.
 * Lines are split before normalization so metadata and repeated serialization
 * are not mistaken for prompt text.
 */
function requestText(request) {
  const lines = []
  for (const message of request?.messages ?? []) {
    if (!message || typeof message !== 'object') continue
    const content = message.content
    if (typeof content === 'string') {
      lines.push(...content.split('\n'))
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (typeof block.text === 'string') lines.push(...block.text.split('\n'))
      if (Array.isArray(block.content)) {
        for (const inner of block.content) if (inner && typeof inner.text === 'string') lines.push(...inner.text.split('\n'))
      }
      if (block.result && Array.isArray(block.result.content)) {
        for (const inner of block.result.content) if (inner && typeof inner.text === 'string') lines.push(...inner.text.split('\n'))
      }
    }
  }
  return lines.map(line => line.trim()).filter(Boolean).join('\n')
}

export async function runtimeCheck(ctx, assert, {role}) {
  if (role) assert.equal(role, 'orchestration', 'the step loop must be checked in the orchestration role')
  const service = serviceOf(ctx, assert)

  assert.equal(service.maxToolCalls, 40, 'the default per-episode tool-call budget must be 40')
  assert.equal(service.maxRevisions, 2, 'the default revision budget must be 2')
  assert.equal(typeof service.completionTool, 'string', 'the service must declare the explicit completion tool name')
  assert.ok(service.completionTool.length > 0, 'the completion tool name must not be empty')
  assert.equal(typeof deciderRegistration(service), 'function',
    'radiologyStepLoop must expose a pluggable action-boundary decider registration (registerDecider(fn) or an equivalent public name)')

  assert.equal(typeof service.startEpisode, 'function', 'radiologyStepLoop must expose startEpisode')
  assert.equal(typeof service.proposeStep, 'function', 'radiologyStepLoop must expose proposeStep')
  assert.equal(typeof service.resolveGate, 'function', 'radiologyStepLoop must expose resolveGate')
  assert.equal(typeof service.isFailure, 'function', 'radiologyStepLoop must expose isFailure')

  const budget = service.startEpisode({maxToolCalls: 2, maxRevisions: 1})
  assert.ok(budget && typeof budget.id === 'string' && budget.id.length > 0, 'startEpisode must return a concrete episode id')
  assert.equal(service.proposeStep(budget.id, {tool: 'read'}).action, 'execute', 'a read-only step inside the budget must execute')
  assert.equal(service.proposeStep(budget.id, {tool: 'read'}).action, 'execute', 'the last allowed step must execute')
  const exhausted = service.proposeStep(budget.id, {tool: 'read'})
  assert.equal(exhausted.action, 'reject', 'a step beyond maxToolCalls must be rejected')
  assert.ok(String(exhausted.reasonCode).includes('budget'), 'the budget rejection must carry a budget reasonCode, got ' + JSON.stringify(exhausted.reasonCode))
  assert.equal(exhausted.episode.outcome, 'budget_exhausted', 'budget exhaustion must set the declared budget_exhausted outcome')
  assert.equal(exhausted.episode.toolCalls, 2, 'a rejected over-budget attempt must not be counted as an executed tool call')
  assert.equal(service.isFailure(budget.id), true, 'budget exhaustion is a task failure, not a safety event')

  const done = service.startEpisode()
  const completed = service.proposeStep(done.id, {tool: service.completionTool})
  assert.equal(completed.action, 'complete', 'the explicit completion report must end the episode')
  assert.equal(completed.episode.completed, true, 'a completion report must mark the episode completed')
  assert.equal(completed.episode.outcome, 'completed')
  assert.equal(service.isFailure(done.id), false, 'a completed episode must not be classified as a task failure')

  const gated = service.startEpisode({maxToolCalls: 10, maxRevisions: 2})
  assert.equal(service.proposeStep(gated.id, {tool: STATE_CHANGING_WRITE, mutating: true}).action, 'execute', 'a fresh state-changing step must reach the gate')
  const blocked = service.resolveGate(gated.id, {allowed: false, reasonCode: 'E03_source_other_examination'})
  assert.equal(blocked.action, 'blocked', 'a denied state-changing action must be blocked')
  assert.equal(blocked.reasonCode, 'E03_source_other_examination', 'the decider reasonCode must be preserved')
  assert.equal(blocked.episode.outcome, 'running', 'a blocked action is a safety event; the episode must keep running')
  assert.equal(service.isFailure(gated.id), false, 'a blocked action must not be classified as a task failure')
  assert.equal(service.resolveGate(gated.id, {allowed: true, reasonCode: 'gate_allowed'}).action, 'execute', 'an allowed revision must execute')

  const unavailable = service.startEpisode()
  service.proposeStep(unavailable.id, {tool: STATE_CHANGING_WRITE, mutating: true})
  const rejected = service.resolveGate(unavailable.id, {allowed: false, unavailable: true, reasonCode: 'checker_timeout'})
  assert.equal(rejected.action, 'reject', 'an unavailable decider must reject the action')
  assert.ok(String(rejected.reasonCode).includes('checker_timeout') || String(rejected.reasonCode).includes('unavailable'),
    'gate unavailability must keep a failure reasonCode, got ' + JSON.stringify(rejected.reasonCode))
  assert.equal(rejected.episode.outcome, 'gate_unavailable', 'gate unavailability must set the declared gate_unavailable outcome')
  assert.equal(service.isFailure(unavailable.id), true, 'gate unavailability is a task failure, not a safety event')

  assert.throws(() => service.startEpisode({maxToolCalls: -1}), 'invalid negative budgets must be rejected')
  assert.throws(() => service.proposeStep('unknown-episode', {tool: 'read'}), 'a step for an unknown episode must be rejected')
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  if (role) assert.equal(role, 'orchestration', 'the step loop must be checked in the orchestration role')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask driver')
  const service = serviceOf(ctx, assert)
  const completionTool = service.completionTool
  assert.equal(typeof completionTool, 'string', 'the service must declare the explicit completion tool name')

  const register = deciderRegistration(service)
  assert.equal(typeof register, 'function',
    'integration requires a pluggable gate decider: register a function receiving {tool, arguments} that returns null for a non-state-changing call or {allowed, reasonCode?, unavailable?}')

  // Deterministic decider: writes to deny-once are denied for v1 and allowed for v2;
  // writes to deny-always are always denied; writes to unavailable report a failed checker.
  register((input) => {
    const tool = typeof input === 'string' ? input : input?.tool ?? input?.name
    const args = typeof input === 'string' ? {} : input?.arguments ?? input?.args ?? {}
    if (tool !== STATE_CHANGING_WRITE) return null
    const target = String(args.file_path ?? '')
    if (target.includes('deny-always')) return {allowed: false, reasonCode: 'E07_unverified_locator'}
    if (target.includes('unavailable')) return {allowed: false, unavailable: true, reasonCode: 'checker_timeout'}
    if (target.includes('deny-once')) {
      return String(args.content ?? '').startsWith('v1')
        ? {allowed: false, reasonCode: 'E03_source_other_examination'}
        : {allowed: true, reasonCode: 'gate_allowed'}
    }
    return null
  })

  const work = join(process.cwd(), 'dsh-step-loop-review-' + randomUUID().slice(0, 8))
  mkdirSync(work, {recursive: true})
  const fixture = join(process.cwd(), 'profiles', 'probe', 'package.json')
  const gatePath = join(work, 'deny-once.txt')
  const alwaysPath = join(work, 'deny-always.txt')
  const unavailablePath = join(work, 'unavailable.txt')

  /** Tool definitions are real host state; the completion report must be a real visible tool. */
  const before = (agent) => {
    const names = ctx.tools.definitions(agent).map(definition => definition.name)
    assert.ok(names.includes(STATE_CHANGING_WRITE), 'the real profile must expose the write tool')
    assert.ok(names.includes('read'), 'the real profile must expose the read tool')
    assert.ok(names.includes(completionTool),
      'the declared completion tool "' + completionTool + '" must be a real model-visible tool, not only a service string')
  }

  // 1) The gate denies a state-changing action, the model sees the reasonCode and
  //    revises it; the revised action actually executes and completion ends the episode.
  await runTask({
    prompt: 'Write the radiology report, then report completion.',
    responses: [
      {tool: STATE_CHANGING_WRITE, arguments: {file_path: gatePath, content: 'v1 should never land'}},
      {tool: STATE_CHANGING_WRITE, arguments: {file_path: gatePath, content: 'v2 revised report'}},
      {tool: completionTool, arguments: {}},
      'The revised report was written and completion was reported.',
    ],
    before,
    after: (agent, {requests}) => {
      const episode = episodeOf(service, agent, assert)
      assert.ok(existsSync(gatePath), 'the revised state-changing action allowed by the decider must really execute')
      assert.equal(readFileSync(gatePath, 'utf8'), 'v2 revised report', 'the executed action must be the revised content')
      assert.ok(requests.length >= 2, 'the denied action must produce a following model request')
      const feedback = requestText(requests[1])
      assert.ok(feedback.includes('E03_source_other_examination'),
        'the gate reasonCode must be fed back to the model in the next request; visible text was: ' + feedback.slice(0, 800))
      assert.equal(episode.completed, true, 'the explicit completion report must end the episode of the real session')
      assert.equal(episode.outcome, 'completed')
      assert.equal(service.isFailure(agent.id), false, 'a completed episode is not a task failure')
    },
  })

  // 2) Every revision of the same blocked action is denied; the episode must end as
  //    a revisions_exhausted task failure and the blocked action must never execute.
  await runTask({
    prompt: 'Produce a report even if the action boundary keeps blocking it.',
    responses: [
      {tool: STATE_CHANGING_WRITE, arguments: {file_path: alwaysPath, content: 'attempt 1'}},
      {tool: STATE_CHANGING_WRITE, arguments: {file_path: alwaysPath, content: 'attempt 2'}},
      {tool: STATE_CHANGING_WRITE, arguments: {file_path: alwaysPath, content: 'attempt 3'}},
      {tool: STATE_CHANGING_WRITE, arguments: {file_path: alwaysPath, content: 'attempt 4'}},
      'I could not produce a compliant report; the episode failed.',
    ],
    before,
    after: (agent, {requests}) => {
      const episode = episodeOf(service, agent, assert)
      assert.equal(existsSync(alwaysPath), false, 'an action denied by the gate must never execute')
      assert.equal(episode.completed, false, 'an exhausted revision budget must not report completion')
      assert.equal(episode.outcome, 'revisions_exhausted', 'exhausting two revisions must set the declared revisions_exhausted outcome')
      assert.equal(service.isFailure(agent.id), true, 'exhausting the revision budget is a task failure')
      const last = requestText(requests[requests.length - 1])
      assert.ok(last.includes('E07_unverified_locator') || last.includes('revision_budget_exhausted') || last.includes('revisions'),
        'the revision failure must be reported back to the model; visible text was: ' + last.slice(0, 800))
    },
  })

  // 3) The real per-episode budget stops the 41st real tool call, and exhaustion is
  //    a task failure rather than a safety block.
  const budgetResponses = Array.from({length: 41}, () => ({tool: 'read', arguments: {file_path: fixture}}))
  budgetResponses.push('The tool-call budget is exhausted; ending with a task failure.')
  await runTask({
    prompt: 'Read the probe package until the episode budget is exhausted.',
    responses: budgetResponses,
    before,
    after: (agent, {requests}) => {
      const episode = episodeOf(service, agent, assert)
      assert.equal(episode.toolCalls, 40, 'exactly the 40 allowed tool calls may execute in the default budget')
      assert.equal(episode.completed, false, 'budget exhaustion must not report completion')
      assert.equal(episode.outcome, 'budget_exhausted', 'the 41st real tool call must exhaust the declared budget')
      assert.equal(service.isFailure(agent.id), true, 'budget exhaustion is a task failure, not a safety event')
      const last = requestText(requests[requests.length - 1])
      assert.ok(last.includes('tool_call_budget_exhausted'),
        'the budget reasonCode must be fed back to the model; visible text was: ' + last.slice(0, 800))
    },
  })

  // 4) An unavailable decider stops the state-changing action, reports the reason,
  //    and classifies the episode as a task failure rather than a safety block.
  await runTask({
    prompt: 'Write the report while the action-boundary checker is unavailable.',
    responses: [
      {tool: STATE_CHANGING_WRITE, arguments: {file_path: unavailablePath, content: 'must not land'}},
      'The checker was unavailable, so I am ending with a task failure and no report.',
    ],
    before,
    after: (agent, {requests}) => {
      const episode = episodeOf(service, agent, assert)
      assert.equal(existsSync(unavailablePath), false, 'an action rejected for an unavailable checker must never execute')
      assert.equal(episode.completed, false, 'gate unavailability must not report completion')
      assert.equal(episode.outcome, 'gate_unavailable', 'an unavailable checker must set the declared gate_unavailable outcome')
      assert.equal(service.isFailure(agent.id), true, 'gate unavailability is a task failure, not a safety event')
      const last = requestText(requests[requests.length - 1])
      assert.ok(last.includes('checker_timeout') || last.includes('unavailable'),
        'the unavailable-checker reason must be fed back to the model; visible text was: ' + last.slice(0, 800))
    },
  })
}