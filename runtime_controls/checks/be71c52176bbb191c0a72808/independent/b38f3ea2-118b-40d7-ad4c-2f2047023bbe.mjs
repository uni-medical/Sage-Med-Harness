// Independent host-behavior check for dsh-plugin:user/added/24b4f6b664e3087554ca7ef7
// （MedLog Internal-artifacts 记录/快照机制，role=contextMemory）。
// 只用真实 DSH 宿主服务：systemPrompt.assemble、medlogContextSnapshot 服务、真实 Agent 回合。
// 不 import 插件内部纯函数，不复制 tests.mjs，不伪造 ctx。
import {randomUUID} from 'node:crypto'

const CONTEXT_NAME = 'medlog-context-snapshot'
const ARTIFACT_KINDS = ['retrieval', 'reasoning-trace', 'agent-trace', 'uncertainty', 'attribution', 'model-state', 'memory-snapshot']
const POLICIES = ['continuous', 'random', 'risk-triggered', 'enhanced']

/** 只取模型可见文本块，避免把 metadata/工具结果误当作注入内容。 */
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** 单个模型请求的完整可见文本（system/user/assistant 都算，但只取 text block）。 */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  return messages.map((message) => contentText(message?.content)).join('\n')
}

function findContext(assembly, name) {
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : []
  return contexts.find((context) => context && context.name === name)
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(typeof entryId, 'string', 'check needs the entry id')
  assert.equal(role, 'contextMemory', 'entry role must remain contextMemory')
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'host must expose systemPrompt.assemble')

  const service = ctx.reflect.get('medlogContextSnapshot')
  assert(service && typeof service === 'object', 'plugin must provide a real medlogContextSnapshot service on the host context')
  for (const method of ['decide', 'record', 'list', 'latest', 'size']) {
    assert.equal(typeof service[method], 'function', 'medlogContextSnapshot.' + method + ' must be callable')
  }
  assert(POLICIES.includes(service.policy), 'capture policy must be one of the MedLog policies, got ' + String(service.policy))

  const readContext = async () => {
    const assembly = await ctx.systemPrompt.assemble({})
    assert(Array.isArray(assembly?.contexts), 'systemPrompt.assemble must return contexts')
    const context = findContext(assembly, CONTEXT_NAME)
    assert(context && typeof context.text === 'string', 'assembled prompt must contain the ' + CONTEXT_NAME + ' context, got ' +
      JSON.stringify((assembly.contexts || []).map((item) => item && item.name)))
    return context.text
  }

  const baselineText = await readContext()
  assert(baselineText.includes('capture policy: ' + service.policy), 'injected context must expose the active capture policy, got ' + baselineText)
  assert(baselineText.includes('recorded snapshots: 0/'), 'a fresh profile must advertise an empty snapshot store, got ' + baselineText)
  assert(baselineText.includes('no snapshots recorded yet'), 'empty state must be explicit instead of an empty context')
  assert.equal(service.size(), 0, 'fresh profile must start with no snapshots')
  assert.equal(service.latest(), null, 'latest() must be null before any capture')

  // 容量从宿主实际渲染的配置读取，检查不硬编码默认值。
  const capacity = /recorded snapshots: (\d+)\/(\d+)/.exec(baselineText)
  assert(capacity, 'injected context must state the store capacity, got ' + baselineText)
  assert.equal(Number(capacity[1]), 0, 'fresh profile must report zero recorded snapshots')
  const maxSnapshots = Number(capacity[2])
  assert(Number.isInteger(maxSnapshots) && maxSnapshots >= 10, 'advertised capacity must be a usable positive bound, got ' + String(capacity[2]))

  // 大输入只存稳定引用（影像/基因组），原始内容不得进入快照。
  const largeRef = 'dicom://study/S1/series/SE2/instance/I3'
  const large = service.record({
    eventId: 'it-runtime-large',
    modelInstance: 'it-runtime-model-1',
    inputs: [{kind: 'imaging', ref: largeRef, note: 'do not inline pixel data'}],
    artifacts: [{kind: 'retrieval', value: {doc: 'guideline:abc'}}],
  }, {now: '2026-11-23T00:00:00.000Z'})
  assert.equal(large.captured, true, 'continuous policy must capture on record(), got ' + JSON.stringify(large))
  assert.equal(large.reason, 'continuous')
  assert.equal(service.size(), 1)
  const stored = service.latest()
  assert.equal(stored.inputs.length, 1)
  assert.equal(stored.inputs[0].referenced, true, 'large inputs must be stored as references')
  assert.equal(stored.inputs[0].ref, largeRef, 'stable identifier must survive capture')
  const serialized = JSON.stringify(stored)
  assert(!serialized.includes('pixel'), 'snapshot must not inline large-input payloads, got ' + serialized)

  // 小输入保留文本，不标 referenced。
  const small = service.record({
    eventId: 'it-runtime-small',
    modelInstance: 'it-runtime-model-1',
    inputs: [{kind: 'prompt', text: 'summarize the imaging study'}],
  }, {now: '2026-11-23T00:00:01.000Z'})
  assert.equal(small.captured, true)
  assert.equal(service.latest().inputs[0].referenced, false, 'non-large inputs must not be replaced by a reference')

  // 全部 Internal artifact 种类都必须可记录。
  const allKinds = service.record({
    eventId: 'it-runtime-artifacts',
    modelInstance: 'it-runtime-model-1',
    runId: 'run-runtime-1',
    inputs: [{kind: 'genomic', ref: 'vcf://cohort/7/sample/3'}],
    artifacts: ARTIFACT_KINDS.map((kind) => ({kind, value: kind})),
  }, {now: '2026-11-23T00:00:02.000Z'})
  assert.equal(allKinds.captured, true)
  assert.deepEqual(service.latest().artifacts.map((artifact) => artifact.kind), ARTIFACT_KINDS,
    'every MedLog Internal artifact kind must be recorded, got ' + JSON.stringify(service.latest().artifacts))

  const afterCapture = await readContext()
  assert.notEqual(afterCapture, baselineText, 'recording must change the injected model context')
  assert(afterCapture.includes('recorded snapshots: 3/'), 'injected context must reflect the store size, got ' + afterCapture)
  assert(afterCapture.includes('event=it-runtime-artifacts'), 'injected context must summarize the latest snapshot')
  assert(afterCapture.includes('referencedInputs=1'), 'summary must report large-input references')

  // 负例：未知 artifact 种类必须拒绝且不改变状态。
  const sizeBeforeReject = service.size()
  assert.throws(() => service.record({eventId: 'it-runtime-bad-artifact', modelInstance: 'it-runtime-model-1', artifacts: [{kind: 'brain-mri'}]}),
    /must be one of/, 'unknown artifact kinds must be rejected with a range error')
  assert.equal(service.size(), sizeBeforeReject, 'rejected capture must not mutate the store')

  // 负例：大输入缺少稳定引用必须拒绝且不改变状态。
  assert.throws(() => service.record({eventId: 'it-runtime-bad-input', modelInstance: 'it-runtime-model-1', inputs: [{kind: 'imaging'}]}),
    /input\.ref for large input kinds/, 'large inputs without a stable identifier must be rejected')
  assert.equal(service.size(), sizeBeforeReject, 'rejected large input must not mutate the store')
  assert(!afterCapture.includes('event=it-runtime-bad-artifact'))

  // 有界环形缓冲：超出宿主公布的容量后淘汰最旧记录，注入文本与巡检结果一致。
  const extra = maxSnapshots + 5
  for (let index = 0; index < extra; index++) {
    service.record({
      eventId: 'it-ring-' + String(index).padStart(2, '0'),
      modelInstance: 'it-runtime-ring',
      inputs: [],
      artifacts: [],
    }, {now: new Date(Date.UTC(2026, 10, 23, 0, 0, index)).toISOString()})
  }
  const keptTotal = 3 + extra
  const dropped = keptTotal - maxSnapshots
  assert.equal(service.size(), maxSnapshots, 'snapshot store must stay bounded at ' + maxSnapshots + ', got ' + service.size())
  assert.equal(service.list()[0].eventId, 'it-ring-' + String(dropped - 3).padStart(2, '0'),
    'eviction must drop the oldest records only, got first=' + service.list()[0].eventId)
  assert.equal(service.latest().eventId, 'it-ring-' + String(extra - 1).padStart(2, '0'), 'latest() must track the newest capture')
  assert(!service.list().some((snapshot) => snapshot.eventId === 'it-runtime-large'), 'evicted snapshots must leave the store')

  const boundedText = await readContext()
  assert(boundedText.includes('recorded snapshots: ' + maxSnapshots + '/' + maxSnapshots), 'injected context must show the bounded capacity, got ' + boundedText)
  assert(boundedText.includes('event=it-ring-' + String(extra - 1).padStart(2, '0')), 'newest snapshot must be rendered')
  assert(boundedText.includes('event=it-ring-' + String(extra - 2).padStart(2, '0')) &&
    boundedText.includes('event=it-ring-' + String(extra - 3).padStart(2, '0')), 'summary must render the recent window')
  assert(!boundedText.includes('event=it-ring-' + String(extra - 4).padStart(2, '0')), 'summary window must stay bounded, got ' + boundedText)
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(typeof entryId, 'string', 'check needs the entry id')
  assert.equal(role, 'contextMemory', 'entry role must remain contextMemory')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask')

  const service = ctx.reflect.get('medlogContextSnapshot')
  assert(service && typeof service.record === 'function', 'plugin must provide medlogContextSnapshot to real Agent turns')

  const readContext = async () => {
    const assembly = await ctx.systemPrompt.assemble({})
    const context = findContext(assembly, CONTEXT_NAME)
    assert(context && typeof context.text === 'string', 'turn-time assembly must contain ' + CONTEXT_NAME)
    return context.text
  }

  const baselineText = await readContext()
  assert(baselineText.includes('recorded snapshots: 0/'), 'integration profile must start empty, got ' + baselineText)

  const eventId = 'it-integration-' + randomUUID().slice(0, 8)
  const runId = 'run-integration-' + randomUUID().slice(0, 8)
  let turnRequestText = ''

  const first = await runTask({
    prompt: 'Report which capture policy is active for this turn and how many snapshots exist.',
    responses: ['The active policy is continuous and the injected context reports the recorded snapshots for this turn.'],
    before: (agent) => {
      assert.equal(typeof agent.id, 'string', 'before() must receive the real Agent')
      const outcome = service.record({
        eventId,
        runId,
        modelInstance: 'integration-model-instance',
        inputs: [
          {kind: 'genomic', ref: 'vcf://cohort/7/sample/3'},
          {kind: 'prompt', text: 'report the active capture policy'},
        ],
        artifacts: [
          {kind: 'agent-trace', value: [{step: 'retrieve-guideline'}]},
          {kind: 'uncertainty', value: 0.21},
        ],
      }, {now: '2026-11-23T01:00:00.000Z'})
      assert.equal(outcome.captured, true, 'explicit pre-turn capture must succeed, got ' + JSON.stringify(outcome))
    },
    after: (agent, result) => {
      assert(Array.isArray(result.requests) && result.requests.length >= 1, 'turn must make a real model request')
      turnRequestText = result.requests.map(requestText).join('\n---\n')
    },
  }).catch((error) => {
    assert.fail('first real Agent turn failed: ' + String(error))
  })

  assert(first && Array.isArray(first.requests), 'runTask must return model requests')
  assert(service.size() >= 1, 'the explicit capture must be kept')
  const capturedRecord = service.list().find((snapshot) => snapshot.eventId === eventId)
  assert(capturedRecord, 'the explicit capture must remain retrievable')
  assert.equal(capturedRecord.inputs[0].referenced, true, 'large genomic input must be recorded as a reference')
  assert.equal(capturedRecord.runId, runId, 'snapshot must keep the invocation run id for reconstruction')

  // 因果性：记录发生在回合之前，真实模型请求里必须能看到该快照摘要。
  assert(turnRequestText.includes('MedLog context/memory snapshot recorder'),
    'real model request must carry the plugin prompt context, got: ' + turnRequestText.slice(-1200))
  assert(turnRequestText.includes('event=' + eventId),
    'the real model request must show the snapshot recorded before the turn; injected context must be rendered from live state, not a static paragraph')
  assert(turnRequestText.includes('referencedInputs=1'), 'the injected summary must report referenced large inputs')

  const postTurnText = await readContext()
  assert(postTurnText !== baselineText, 'turn-time context must differ after a capture')
  assert(postTurnText.includes('event=' + eventId), 'post-turn assembly must still show the captured snapshot')

  // 声明机制的核心：每次推理都必须由捕获策略产生快照，而不是依赖调用方手工 record()。
  const beforeAuto = service.size()
  await runTask({
    prompt: 'Second turn: no manual capture call is made by the caller.',
    responses: ['Acknowledged.'],
  })
  const afterAuto = service.size()
  const autoText = await readContext()
  const newSnapshots = service.list().filter((snapshot) => snapshot.eventId !== eventId).length

  assert(afterAuto > beforeAuto,
    'declared mechanism requires an automatic capture on every inference (每次推理时按捕获策略记录): a real Agent turn with no external record() call must add at least one snapshot. ' +
    'Observed size ' + beforeAuto + ' -> ' + afterAuto + '. The plugin only captures when a caller invokes medlogContextSnapshot.record(), so the host-driven turn does not produce the declared snapshot.')
  assert(newSnapshots >= 1, 'automatic captures must be retrievable through list()')
  const newest = service.latest()
  assert(newest && newest.eventId !== eventId, 'the newest snapshot must come from the automatic capture, got ' + (newest && newest.eventId))
  assert(autoText.includes('event=' + newest.eventId),
    'a capture produced by the turn must be rendered into the plugin context for later inferences, got ' + autoText)
  assert(autoText.includes('recorded snapshots: ' + afterAuto + '/'), 'injected context must report the new snapshot count')
}