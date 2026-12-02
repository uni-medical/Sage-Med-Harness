// LOCKED: false
// LOCKED: false
/**
 * 本地确定性单元测试 + 真实 DSH 安装期运行时检查。
 * 单元测试只覆盖纯函数；运行时检查通过真实 ctx（真实会话、真实提示装配）验证机制，
 * 不伪造 ctx，也不依赖 role/entryId 等仅独立验收才传入的参数。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  stableStringify,
  toolSignature,
  toolResultText,
  isResultEmpty,
  failureReasons,
  isFailureEvent,
  heterogeneityStats,
  diagnose,
  renderDiagnostics,
  scoreState,
} from './index.mjs'

const call = (name, args, extra = {}) => ({type: 'tool/call', data: {turn: 1, step: 1, callId: 'c1', name, arguments: JSON.stringify(args), ...extra}})
const result = (text, {isError = false, error, blocks} = {}) => ({
  type: 'tool/result',
  data: {
    turn: 1,
    step: 1,
    message: {
      id: 'r1',
      role: 'tool',
      content: blocks ?? [{type: 'text', text}],
      source: {kind: 'tool', callId: 'c1'},
      toolCallId: 'c1',
      isError,
    },
    ...(error === undefined ? {} : {error}),
  },
})

test('stableStringify sorts object keys deterministically', () => {
  assert.equal(stableStringify({b: 1, a: [2, {d: 3, c: 4}]}), '{"a":[2,{"c":4,"d":3}],"b":1}')
  assert.equal(stableStringify(null), 'null')
  assert.equal(stableStringify(1), '1')
  assert.equal(stableStringify([2, 1]), '[2,1]')
})

test('toolSignature normalizes parsed arguments and only matches tool/call events', () => {
  assert.equal(
    toolSignature(call('bash', {command: 'echo hi', description: 'x'})),
    toolSignature({type: 'tool/call', data: {name: 'bash', arguments: '{"description":"x","command":"echo hi"}'}}),
  )
  assert.notEqual(toolSignature(call('bash', {command: 'echo hi'})), toolSignature(call('bash', {command: 'echo bye'})))
  assert.notEqual(toolSignature(call('bash', {command: 'x'})), toolSignature(call('read', {command: 'x'})))
  assert.equal(toolSignature({type: 'tool/result', data: {}}), null)
  assert.equal(toolSignature(call(undefined, {})), null)
  assert.equal(toolSignature(null), null)
})

test('toolResultText reads the real tool/result message body', () => {
  assert.equal(toolResultText(result('hello')), 'hello')
  assert.equal(toolResultText(result('', {blocks: [{type: 'text', text: 'a'}, {type: 'text', text: 'b'}]})), 'a\nb')
  assert.equal(toolResultText(call('bash', {})), '')
})

test('failureReasons uses isError, error metadata and native failure markers', () => {
  assert.deepEqual(failureReasons(result('ok')), [])
  assert.deepEqual(failureReasons(result('boom', {isError: true})), ['result isError'])
  assert.deepEqual(failureReasons(result('boom', {error: {name: 'ProbeError'}})), ['result error metadata (ProbeError)'])
  assert.deepEqual(failureReasons(result('[exit code: 7]')), ['non-zero exit code 7'])
  assert.deepEqual(failureReasons(result('[exit code: 0]')), [])
  assert.deepEqual(failureReasons(result('[killed by signal: SIGKILL]')), ['process killed by signal'])
  assert.deepEqual(failureReasons(result('[timed out after 20000ms]')), ['command timed out'])
  assert.equal(isFailureEvent(result('[exit code: 1]')), true)
  assert.equal(isFailureEvent(call('bash', {})), false)
  assert.equal(isFailureEvent(undefined), false)
})

test('isResultEmpty only treats missing or blank output as empty', () => {
  assert.equal(isResultEmpty(result('')), true)
  assert.equal(isResultEmpty(result('', {blocks: [{type: 'text', text: '  \n '}]})), true)
  assert.equal(isResultEmpty(result('', {blocks: []})), true)
  assert.equal(isResultEmpty(result('ok')), false)
  assert.equal(isResultEmpty(result('', {blocks: [{type: 'image', data: 'x'}]})), false)
  assert.equal(isResultEmpty(call('bash', {})), false)
})

test('heterogeneityStats computes deterministic batch statistics', () => {
  assert.deepEqual(heterogeneityStats([1, 1, 1, 9, 9, 9]), {count: 6, mean: 5, std: 4, cv: 0.8})
  assert.deepEqual(heterogeneityStats([]), {count: 0, mean: 0, std: 0, cv: 0})
  assert.deepEqual(heterogeneityStats([4]), {count: 1, mean: 4, std: 0, cv: 0})
  assert.throws(() => heterogeneityStats([1, Number.NaN]), TypeError)
  assert.throws(() => heterogeneityStats([1, '2']), TypeError)
  assert.throws(() => heterogeneityStats(null), TypeError)
})

test('diagnose reports repeated calls only above the configured limit', () => {
  const config = {maxRepeatedToolCalls: 3, maxFailedSteps: 5, maxElapsedMs: 1000}
  assert.deepEqual(diagnose({repeatCounts: {'bash::{"command":"x"}': 3}, failedSteps: 0, emptyOutputs: 0}, config), [])
  const found = diagnose({repeatCounts: {'bash::{"command":"x"}': 4}}, config)
  assert.equal(found.length, 1)
  assert.equal(found[0].kind, 'repeated-tool-call')
  assert.match(found[0].detail, /repeat/)
  assert.match(found[0].detail, /bash/)
  assert.deepEqual(diagnose(null, config), [])
})

test('diagnose reports excess failures, empty output and elapsed time', () => {
  const config = {maxRepeatedToolCalls: 3, maxFailedSteps: 5, maxElapsedMs: 1000}
  const found = diagnose({repeatCounts: {}, failedSteps: 6, emptyOutputs: 1, elapsedMs: 1500, lastFailure: 'non-zero exit code 7'}, config)
  assert.deepEqual(found.map(item => item.kind), ['excess-failures', 'empty-output', 'elapsed-exceeded'])
  assert.match(found[0].detail, /6 failed/)
  assert.equal(diagnose({failedSteps: 5, elapsedMs: 1000}, config).length, 0)
})

test('renderDiagnostics is empty without findings and renders kind plus detail', () => {
  assert.equal(renderDiagnostics([], 5), '')
  assert.equal(renderDiagnostics(undefined, 5), '')
  const text = renderDiagnostics([{kind: 'repeated-tool-call', severity: 'warn', detail: 'tool call bash::{} repeated 4 times (limit 3)'}], 5)
  assert.match(text, /repeated-tool-call/)
  assert.match(text, /repeated 4 times/)
})

test('scoreState is bounded and decreases with diagnosed problems', () => {
  const config = {maxRepeatedToolCalls: 3, maxFailedSteps: 5, maxElapsedMs: 1000}
  assert.equal(scoreState({}, config), 1)
  assert.equal(scoreState({repeatCounts: {'a::{}': 3}}, config), 1)
  const penalized = scoreState({repeatCounts: {'a::{}': 5}, failedSteps: 2, emptyOutputs: 1, elapsedMs: 2000}, config)
  assert.ok(penalized > 0 && penalized < 1, String(penalized))
  assert.equal(scoreState({failedSteps: 100}, config), 0)
})

/** 安装期真实运行时检查：使用真实服务、真实会话事件与真实提示装配。 */
export async function runtimeCheck(ctx, check) {
  check.ok(ctx && typeof ctx === 'object', 'real DSH context required')

  const service = ctx.reflect.get('evaluationFeedback')
  check.ok(service && typeof service === 'object', 'apply() must publish ctx.evaluationFeedback')
  for (const method of ['record', 'state', 'diagnostics', 'score', 'heterogeneityStats']) {
    check.equal(typeof service[method], 'function', 'evaluation feedback service must expose ' + method + '()')
  }
  const config = service.config && typeof service.config === 'object' ? service.config : {}
  check.ok(Number.isFinite(config.maxElapsedMs) && config.maxElapsedMs > 0, 'service must expose a positive elapsed limit')
  const repeatLimit = Number.isInteger(config.maxRepeatedToolCalls) ? config.maxRepeatedToolCalls : 3
  const failureLimit = Number.isInteger(config.maxFailedSteps) ? config.maxFailedSteps : 5

  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  check.ok(session && typeof session.id === 'string' && session.id.length > 0, 'real DSH session created')
  check.equal(service.score(session.id), 1, 'a clean session starts at full score')

  let sequence = 0
  const appendCall = (toolName, args) => {
    const callId = 'selfcheck-' + (sequence += 1)
    session.append('tool/call', {turn: 1, step: 1, callId, name: toolName, arguments: JSON.stringify(args)})
    return callId
  }
  const appendResult = (callId, text, extra = {}) => {
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        id: callId + '-result',
        role: 'tool',
        content: [{type: 'text', text}],
        source: {kind: 'tool', callId},
        toolCallId: callId,
        isError: extra.isError === true,
      },
      ...(extra.error === undefined ? {} : {error: extra.error}),
    }, {surfaceOp: 'append'})
  }

  for (let index = 0; index < repeatLimit; index += 1) {
    appendResult(appendCall('selfCheckRepeatTool', {probe: 'repeat'}), 'ok')
  }
  check.ok(!service.diagnostics(session.id).some(entry => /repeat/i.test(entry.kind)), 'repetition at the configured limit must not be diagnosed')
  appendResult(appendCall('selfCheckRepeatTool', {probe: 'repeat'}), 'ok')
  const repeat = service.diagnostics(session.id).find(entry => /repeat/i.test(entry.kind))
  check.ok(repeat, 'exceeding the repeat limit must be diagnosed from real session events')
  check.ok(String(repeat.detail).includes('selfCheckRepeatTool'), 'repeat diagnostic must identify the offending call')

  for (let index = 0; index < failureLimit + 1; index += 1) {
    appendResult(appendCall('selfCheckFailureTool', {probe: 'failure', index}), '[exit code: 7]')
  }
  check.ok(service.diagnostics(session.id).some(entry => /fail/i.test(entry.kind)), 'failing tool results must be diagnosed')

  appendResult(appendCall('selfCheckEmptyTool', {probe: 'empty'}), '')
  check.ok(service.diagnostics(session.id).some(entry => /empty/i.test(entry.kind)), 'empty tool output must be diagnosed')
  check.ok(service.score(session.id) < 1, 'score must drop below 1 after diagnosed problems')
  check.ok(Object.keys(service.state(session.id)).length > 0, 'service must expose per-session state')

  const assembly = await ctx.systemPrompt.assemble({})
  const injected = [...(assembly.contexts || []), ...(assembly.sections || [])]
    .filter(entry => typeof entry.text === 'string' && entry.text.includes(String(repeat.kind)))
  check.ok(injected.length > 0, 'diagnostics must be injected into the assembled prompt context')
  check.ok(injected.some(entry => /feedback|evaluation/i.test(String(entry.name))), 'injected context must carry the plugin prefix')

  check.equal(service.heterogeneityStats([1, 1, 1, 9, 9, 9]).std, 4, 'batch heterogeneity statistics are deterministic')
}