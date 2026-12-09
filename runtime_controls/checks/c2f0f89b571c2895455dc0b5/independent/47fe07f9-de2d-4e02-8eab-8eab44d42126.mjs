// LOCKED: false
// Independent acceptance for the ProtAgents-style shared context-memory Entry.
// It uses only the installed plugin through the real DSH host: the registered
// service and the dynamic systemPrompt context. Pure functions are covered by
// the installed tests and are intentionally not reimplemented here.
const PREFIX = 'protagents-memory'
const SERVICE_NAME = `${PREFIX}:memory`

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function modelText(request) {
  return (Array.isArray(request?.messages) ? request.messages : [])
    .map((message) => contentText(message?.content))
    .filter(Boolean)
    .join('\n\n')
}

function requestsText(requests) {
  return (Array.isArray(requests) ? requests : []).map(modelText).join('\n\n')
}

function countOccurrences(text, needle) {
  return String(text).split(needle).length - 1
}

/** Find the plugin's context by its declared unique prefix, not by host order. */
function memoryEntry(assembly) {
  const entries = Array.isArray(assembly?.contexts) ? assembly.contexts : []
  return entries.find((entry) => typeof entry?.name === 'string' && entry.name.startsWith(PREFIX))
}

function memoryText(assembly, assert) {
  const entry = memoryEntry(assembly)
  assert.ok(entry, `systemPrompt.assemble({}) must include a context named with prefix ${PREFIX}`)
  assert.equal(typeof entry.text, 'string', `context ${entry.name} must expose model-visible text`)
  return entry.text
}

function realService(ctx, assert) {
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'host must expose ctx.reflect.get')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `ctx.reflect.get(${SERVICE_NAME}) must return the installed service`)
  for (const method of ['appendMessage', 'putResult', 'getResult', 'listResultKeys', 'snapshot', 'toCsv', 'renderContext']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`)
  }
  return service
}

export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  assert.equal(role, 'contextMemory', `entry ${entryId} must retain the declared contextMemory role`)
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'host must expose ctx.systemPrompt.assemble')
  const service = realService(ctx, assert)
  const suffix = globalThis.crypto.randomUUID()
  const markerA = `MEM-A-${suffix}`
  const markerB = `MEM-B-${suffix}`

  // Baseline: the dynamic context exists before any mutation and does not yet
  // contain this run's unique markers.
  const baseline = memoryText(await ctx.systemPrompt.assemble({}), assert)
  assert.ok(!baseline.includes(markerA) && !baseline.includes(markerB), 'new profile context must not contain this run\'s markers')

  // R1: ordered shared transcript with caller-supplied round/role/kind.
  const appendedA = service.appendMessage({role: 'planner', content: markerA, round: 3, kind: 'plan'})
  assert.equal(appendedA.role, 'planner', 'appendMessage must retain role')
  assert.equal(appendedA.content, markerA, 'appendMessage must retain content')
  assert.equal(appendedA.round, 3, 'appendMessage must retain round')
  assert.equal(appendedA.kind, 'plan', 'appendMessage must retain kind')
  const appendedB = service.appendMessage({role: 'critic', content: markerB})
  assert.equal(appendedB.round, 0, 'appendMessage must apply round=0 default')
  assert.equal(appendedB.kind, 'chat', 'appendMessage must apply kind=chat default')

  const lineA = `[round 3] planner (plan): ${markerA}`
  const lineB = `[round 0] critic (chat): ${markerB}`
  const transcriptText = memoryText(await ctx.systemPrompt.assemble({}), assert)
  assert.ok(transcriptText.includes(lineA), 'assembled context must contain the exact planner transcript line')
  assert.ok(transcriptText.includes(lineB), 'assembled context must contain the defaulted critic transcript line')
  assert.ok(transcriptText.indexOf(markerA) < transcriptText.indexOf(markerB), 'transcript must preserve append order')

  // R2: structured results survive put/get and are rendered into context.
  const resultAKey = `result:${suffix}:a`
  const resultBKey = `result:${suffix}:b`
  const resultA = {sequence: 'MKVLAAG', force: 0.42}
  const resultB = {sequence: 'GSPLPR', energy: 0.37}
  assert.equal(service.putResult(resultAKey, resultA), resultAKey, 'putResult must return the stored key')
  assert.equal(service.putResult(resultBKey, resultB), resultBKey, 'putResult must return the stored key')
  assert.deepEqual(service.getResult(resultAKey), resultA, 'getResult must restore the exact JSON value')
  assert.deepEqual(service.getResult(resultBKey), resultB, 'getResult must restore the exact JSON value')
  assert.equal(service.getResult(`missing:${suffix}`), undefined, 'getResult must return undefined for a missing key')
  const keys = service.listResultKeys()
  assert.ok(keys.includes(resultAKey) && keys.includes(resultBKey), 'listResultKeys must expose stored keys')
  assert.ok(keys.indexOf(resultAKey) < keys.indexOf(resultBKey), 'listResultKeys must preserve insertion order')
  const resultLineA = `- ${resultAKey}: ${JSON.stringify(resultA)}`
  const resultLineB = `- ${resultBKey}: ${JSON.stringify(resultB)}`
  const resultText = memoryText(await ctx.systemPrompt.assemble({}), assert)
  assert.ok(resultText.includes(resultLineA), 'assembled context must contain the exact structured result line')
  assert.ok(resultText.includes(resultLineB), 'assembled context must contain the exact structured result line')
  assert.ok(resultText.indexOf(resultLineA) < resultText.indexOf(resultLineB), 'results must preserve insertion order')

  // Snapshot is the service's declared state view; it must agree with getResult.
  const snapshot = service.snapshot()
  assert.ok(Array.isArray(snapshot.messages), 'snapshot must expose messages')
  assert.ok(
    snapshot.messages.some((message) => message.content === markerA && message.role === 'planner' && message.round === 3 && message.kind === 'plan'),
    'snapshot must contain the appended planner message',
  )
  assert.ok(
    snapshot.messages.some((message) => message.content === markerB && message.role === 'critic' && message.round === 0 && message.kind === 'chat'),
    'snapshot must contain the appended critic message',
  )
  assert.deepEqual(snapshot.results[resultAKey], resultA, 'snapshot must contain the stored result')

  // R3: deterministic CSV view, first-appearance column order, RFC4180 escaping.
  // The manifest calls the parser loadCsv but the installed service exposes no
  // such method; CSV parsing is only the exported pure parseCsv covered by the
  // installed self-tests, so it is not duplicated or over-constrained here.
  const colA = `colA_${suffix.replace(/-/g, '').slice(0, 8)}`
  const colB = `colB_${suffix.replace(/-/g, '').slice(0, 8)}`
  const colC = `colC_${suffix.replace(/-/g, '').slice(0, 8)}`
  const csvAKey = `csv:${suffix}:a`
  const csvBKey = `csv:${suffix}:b`
  service.putResult(csvAKey, {[colA]: 1, [colB]: 'a,"b"\nline'})
  service.putResult(csvBKey, {[colB]: 2, [colC]: 3})
  const csv = service.toCsv()
  assert.equal(typeof csv, 'string', 'toCsv must return text')
  const header = csv.split('\n')[0]
  const columns = header.split(',')
  const indexA = columns.indexOf(colA)
  const indexB = columns.indexOf(colB)
  const indexC = columns.indexOf(colC)
  assert.ok(indexA >= 0 && indexB > indexA && indexC > indexB, 'CSV columns must follow first-appearance order')
  assert.ok(csv.includes('"a,""b""\nline"'), 'CSV must quote and double-escape comma, quote, and newline')
  // The CSV view contains every result, including the earlier sequence/force
  // rows, so locate the csvB row and compare by header index instead of
  // hard-coding a comma count that depends on unrelated earlier columns.
  const csvBRow = csv.split(/\r?\n/).find((line) => line.startsWith(`${csvBKey},`))
  assert.ok(csvBRow, 'CSV must contain a row for the second structured result')
  const csvBFields = csvBRow.split(',')
  assert.equal(csvBFields[0], csvBKey, 'CSV result row must start with its key')
  assert.equal(csvBFields[columns.indexOf(colA)], '', 'CSV must leave a missing earlier property empty')
  assert.equal(csvBFields[columns.indexOf(colB)], '2', 'CSV must render the present property in its header column')
  assert.equal(csvBFields[columns.indexOf(colC)], '3', 'CSV must render the later property in its header column')
  assert.deepEqual(service.getResult(csvAKey), {[colA]: 1, [colB]: 'a,"b"\nline'}, 'CSV export must not mutate structured results')

  // R4: invalid mutations are rejected, and a rejected call cannot become state.
  assert.throws(() => service.appendMessage({role: '', content: 'x'}), TypeError, 'empty role must be rejected')
  assert.throws(() => service.appendMessage({role: 'planner', content: 'x', round: -1}), TypeError, 'negative round must be rejected')
  assert.throws(() => service.appendMessage({role: 'planner', content: 5}), TypeError, 'non-string content must be rejected')
  assert.throws(() => service.putResult('', {a: 1}), TypeError, 'empty result key must be rejected')
  assert.throws(() => service.putResult(`bad:${suffix}`, undefined), TypeError, 'undefined result value must be rejected')
  assert.throws(() => service.getResult(5), TypeError, 'non-string result key must be rejected')
  const finalText = memoryText(await ctx.systemPrompt.assemble({}), assert)
  assert.ok(finalText.includes(lineA) && finalText.includes(resultLineA), 'valid state must remain visible after rejected mutations')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask} = {}) {
  assert.equal(role, 'contextMemory', `entry ${entryId} must retain the declared contextMemory role`)
  assert.equal(typeof runTask, 'function', 'integrationCheck must receive the real runTask host helper')
  const service = realService(ctx, assert)
  const suffix = globalThis.crypto.randomUUID()
  const markerA = `MEM-TASK-A-${suffix}`
  const markerB = `MEM-TASK-B-${suffix}`
  const keyA = `task:${suffix}:a`
  const keyB = `task:${suffix}:b`
  const valueA = {sequence: `MKVLAAG-${suffix}`, force: 0.4321}
  const valueB = {sequence: `GSPLPR-${suffix}`, energy: 0.8765}
  const finalA = `INTEGRATION-FINAL-A-${suffix}`
  const finalB = `INTEGRATION-FINAL-B-${suffix}`
  const lineA = `[round 11] planner (plan): ${markerA}`
  const lineB = `[round 12] critic (feedback): ${markerB}`

  // Task A: write through the real service in before(agent), then prove the
  // real model request and the committed runtime-context event contain it.
  await runTask({
    prompt: `Integration task A ${suffix}: inspect the shared memory now.`,
    responses: [finalA],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.session?.id === agent.id, 'before(agent) must receive a real DSH Agent')
      const baseline = memoryText(await ctx.systemPrompt.assemble({}), assert)
      assert.ok(!baseline.includes(markerA), 'task A context must start without task A marker')
      service.appendMessage({role: 'planner', content: markerA, round: 11, kind: 'plan'})
      service.putResult(keyA, valueA)
      const updated = memoryText(await ctx.systemPrompt.assemble({}), assert)
      assert.ok(updated.includes(lineA), 'task A assemble must immediately see the appended message')
      assert.ok(updated.includes(`- ${keyA}: ${JSON.stringify(valueA)}`), 'task A assemble must immediately see the structured result')
    },
    after: async (_agent, {requests, events}) => {
      assert.ok(requests.length >= 1, 'task A must produce a real model request')
      const text = requestsText(requests)
      assert.ok(text.includes(lineA), 'task A model-visible text must contain the shared transcript line')
      assert.ok(text.includes(`- ${keyA}: ${JSON.stringify(valueA)}`), 'task A model-visible text must contain the structured result')
      assert.equal(countOccurrences(text, markerA), 1, 'task A marker must be injected once, not duplicated')
      assert.deepEqual(service.getResult(keyA), valueA, 'task A stored result must survive the real Agent turn')
      const contextEvents = events.filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'runtime-context')
      assert.ok(contextEvents.length > 0, 'host must commit a runtime-context user/message event')
      assert.equal(
        contextEvents.filter((event) => contentText(event.data.content).includes(markerA)).length,
        1,
        'exactly one committed runtime-context event must carry task A memory',
      )
      assert.ok(
        events.some((event) => event.type === 'assistant/message' && contentText(event.data?.message?.content).includes(finalA)),
        'task A final assistant output must be observable',
      )
    },
  })

  // Task B is a separate real Agent/session. It must see task A's memory
  // without re-injection, proving profile-wide shared state rather than a
  // single Agent's closure. Then task B adds its own memory and verifies it.
  await runTask({
    prompt: `Integration task B ${suffix}: continue from the shared memory.`,
    responses: [finalB],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.session?.id === agent.id, 'before(agent) must receive a real DSH Agent')
      const inherited = memoryText(await ctx.systemPrompt.assemble({}), assert)
      assert.ok(inherited.includes(lineA), 'task B must see task A memory from a different Agent session')
      assert.ok(inherited.includes(`- ${keyA}: ${JSON.stringify(valueA)}`), 'task B must see task A structured result')
      service.appendMessage({role: 'critic', content: markerB, round: 12, kind: 'feedback'})
      service.putResult(keyB, valueB)
      const updated = memoryText(await ctx.systemPrompt.assemble({}), assert)
      assert.ok(updated.includes(lineA) && updated.includes(lineB), 'task B assemble must contain inherited and new transcript lines')
      assert.ok(updated.includes(`- ${keyA}: ${JSON.stringify(valueA)}`) && updated.includes(`- ${keyB}: ${JSON.stringify(valueB)}`), 'task B assemble must contain inherited and new results')
    },
    after: async (_agent, {requests, events}) => {
      assert.ok(requests.length >= 1, 'task B must produce a real model request')
      const text = requestsText(requests)
      assert.ok(text.includes(lineA), 'task B model-visible text must contain inherited task A memory')
      assert.ok(text.includes(lineB), 'task B model-visible text must contain new task B memory')
      assert.ok(text.includes(`- ${keyA}: ${JSON.stringify(valueA)}`) && text.includes(`- ${keyB}: ${JSON.stringify(valueB)}`), 'task B model-visible text must contain both structured results')
      assert.equal(countOccurrences(text, markerA), 1, 'task B inherited marker A must be injected once')
      assert.equal(countOccurrences(text, markerB), 1, 'task B new marker B must be injected once')
      assert.deepEqual(service.getResult(keyA), valueA, 'task B must still restore task A result')
      assert.deepEqual(service.getResult(keyB), valueB, 'task B must restore its own result')
      assert.ok(
        events.some((event) => event.type === 'assistant/message' && contentText(event.data?.message?.content).includes(finalB)),
        'task B final assistant output must be observable',
      )
    },
  })
}