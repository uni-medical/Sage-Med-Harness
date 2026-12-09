// LOCKED: false
/**
 * Independent acceptance for the ESCARGOT-style shared variable table
 * (manifest role: contextMemory, plugin prefix `escargot-memory`).
 *
 * Data: runtimeCheck runs against the real installed Profile services;
 *       integrationCheck runs in a different fresh real DSH Profile and drives a
 *       real native Agent turn with deterministic model responses.
 * Algorithm: resolve the actually-provided plugin service through the host
 *       registry, mutate real in-process state, assemble the real system prompt,
 *       and inspect the final model-request text. No fake ctx, no copied
 *       self-test, no pure-function import from the plugin source, no external
 *       model request.
 *
 * Contract notes (checked against @deepseek-ai/dsh-system-prompt and
 * @deepseek-ai/dsh-agent-loop in the runtime):
 *   - PromptContext.text is SYNCHRONOUS: `string | ((ctx) => string)`.
 *     Only `systemPrompt.assemble()` returns a Promise.
 *   - A PromptAssembly's `contexts` entries are `{name, text}` records; the
 *     rendered text is `entry.text` (a string), never the entry itself.
 *   - The native agent loop materializes the rendered dynamic context as a
 *     durable user-role `runtime-context` snapshot before the first request, so
 *     the plugin's text must appear in requests[0].messages[].content.
 *
 * The previous acceptance attempt failed inside its own checker
 * (`boundedText.includes is not a function`) because it kept the entry object
 * from `assembled.contexts` instead of `entry.text`. That is a checker bug, not
 * a plugin failure; this file reads the real text fields and adds model-request
 * budget/isolation/compaction checks.
 */

const SERVICE_NAME = 'escargot-memory.variables'
const PLUGIN_PREFIX = 'escargot-memory'

function uniqueToken() {
  const raw = globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}${Math.random().toString(16).slice(2)}`
  return raw.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 12)
}

/** Resolve the declared service name via the real host registry (never store enumeration). */
function resolveService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'a real DSH ctx is required')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'the real ctx.reflect.get service is required')
  const svc = ctx.reflect.get(SERVICE_NAME)
  assert.ok(svc !== undefined && svc !== null, `the installed Entry must provide the declared service "${SERVICE_NAME}"`)
  for (const method of ['set', 'get', 'search', 'setQuery']) {
    assert.equal(typeof svc[method], 'function', `service "${SERVICE_NAME}" must expose ${method}()`)
  }
  return svc
}

function resetTable(svc, assert) {
  if (typeof svc.clear === 'function') {
    svc.clear()
  } else {
    assert.equal(typeof svc.names, 'function', 'service must expose clear() or names() for a repeatable reset')
    for (const name of svc.names()) svc.delete(name)
  }
  svc.setQuery('')
}

function contextEntries(assembled) {
  return assembled && Array.isArray(assembled.contexts) ? assembled.contexts : []
}

/** Assembled context records whose real rendered text contains `needle`. */
function contextsContaining(assembled, needle) {
  return contextEntries(assembled).filter(
    (entry) => entry && typeof entry.text === 'string' && entry.text.includes(needle),
  )
}

function joinedContextText(assembled) {
  return contextEntries(assembled)
    .map((entry) => (entry && typeof entry.text === 'string' ? entry.text : ''))
    .join('\n')
}

/** Text blocks only: never recurse into metadata (which can repeat the same context). */
function messageText(message) {
  const content = message && message.content
  const parts = []
  if (typeof content === 'string') {
    parts.push(content)
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block === 'string') parts.push(block)
      else if (block && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function messagesText(messages) {
  return (Array.isArray(messages) ? messages : []).map(messageText).join('\n')
}

function countOccurrences(text, needle) {
  if (typeof text !== 'string' || typeof needle !== 'string' || needle.length === 0) return 0
  return text.split(needle).length - 1
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', 'this Entry is registered for the contextMemory role')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'the real systemPrompt.assemble service is required')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the checker receives the real entry id')

  const svc = resolveService(ctx, assert)
  resetTable(svc, assert)
  const token = uniqueToken()

  // 1) Empty state contributes nothing to the dynamic prompt.
  const baseline = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(baseline.contexts), 'systemPrompt.assemble must return named contexts')
  assert.equal(contextsContaining(baseline, PLUGIN_PREFIX).length, 0,
    'an empty variable table must not inject a context')

  // 2) Arrays, records, and scalars round-trip without aliasing caller objects.
  const arrayName = `genes_${token}`
  const objectName = `anatomy_${token}`
  const scalarName = `count_${token}`
  const genes = ['METTL5', 'STYXL2']
  const anatomy = { rows: [{ anatomy: 'brain', gene: 'METTL5' }] }
  svc.set(arrayName, genes)
  svc.set(objectName, anatomy)
  svc.set(scalarName, 7)
  genes.push('MUTATED_BY_CALLER')
  assert.deepEqual(svc.get(arrayName), ['METTL5', 'STYXL2'], 'stored array must not alias the caller object')
  assert.deepEqual(svc.get(objectName), anatomy, 'stored record must round-trip')
  assert.equal(svc.get(scalarName), 7, 'stored scalar must round-trip')
  assert.equal(svc.get(`absent_${token}`), undefined, 'unknown names must read as undefined')

  // 3) The dynamic system-prompt context injects the table by name.
  const injected = await ctx.systemPrompt.assemble({})
  const matching = contextsContaining(injected, arrayName)
  assert.equal(matching.length, 1, 'exactly one dynamic context must carry the shared variable table')
  const entry = matching[0]
  assert.equal(typeof entry.text, 'string',
    'assembled context text must be a string: PromptContext.text is evaluated during assemble()')
  assert.match(String(entry.name || ''), /^escargot-memory(\.|$)/,
    'the context name must use the declared escargot-memory plugin prefix')
  const table = entry.text
  assert.ok(table.includes(PLUGIN_PREFIX), 'injected context must carry the plugin prefix')
  assert.ok(table.includes(objectName) && table.includes(scalarName), 'catalog must name every stored variable')
  assert.ok(table.includes('METTL5') && table.includes('STYXL2'), 'array content must be serialized into the context')
  assert.ok(table.includes('brain'), 'record content must be serialized into the context')
  assert.equal(countOccurrences(table, arrayName), 1, 'one variable must be injected exactly once')

  // 4) Same-name set replaces the value; delete removes both value and injection.
  const updatedValue = `UPDATED${token.toUpperCase()}`
  svc.set(arrayName, [updatedValue])
  const overwritten = await ctx.systemPrompt.assemble({})
  const overwrittenText = joinedContextText(overwritten)
  assert.ok(overwrittenText.includes(updatedValue), 'replaced value must be visible')
  assert.ok(!overwrittenText.includes('STYXL2'), 'replaced array must not leak the old value')

  svc.delete(scalarName)
  assert.equal(svc.get(scalarName), undefined, 'deleted variable must read as undefined')
  const afterDelete = await ctx.systemPrompt.assemble({})
  assert.ok(!joinedContextText(afterDelete).includes(scalarName), 'deleted variable must disappear from the context')

  // 5) Query-focused retrieval selects the matching variable and isolates the rest.
  resetTable(svc, assert)
  const geneKey = `genes_result_${token}`
  const drugKey = `drug_result_${token}`
  svc.set(geneKey, ['METTL5', 'STYXL2'])
  svc.set(drugKey, ['donepezil'])
  svc.setQuery(geneKey)
  const geneSelection = await ctx.systemPrompt.assemble({})
  const geneText = joinedContextText(geneSelection)
  assert.ok(geneText.includes(geneKey) && geneText.includes('METTL5'), 'the query-matching variable must be injected')
  assert.ok(!geneText.includes(drugKey), 'an unrelated variable must not be injected while the query matches another')

  const geneHits = svc.search(geneKey, 3)
  assert.ok(Array.isArray(geneHits) && geneHits.length > 0, 'search must return the query-matching variable')
  assert.equal(geneHits[0].name, geneKey, 'the best hit must be the query-matching variable')
  assert.ok(geneHits[0].score > 0 && geneHits[0].score <= 1, 'hit score must be in (0, 1]')
  assert.deepEqual(svc.search(geneKey, 3), geneHits, 'search must be deterministic for the same state')

  svc.setQuery(drugKey)
  const drugSelection = await ctx.systemPrompt.assemble({})
  const drugText = joinedContextText(drugSelection)
  assert.ok(drugText.includes(drugKey) && drugText.includes('donepezil'), 'changing the query must select the new variable')
  assert.ok(!drugText.includes(geneKey), 'the previously selected variable must be isolated after the query changes')
  assert.deepEqual(svc.search(`zzzz${token}`, 3), [], 'a non-matching query must return no hits')

  // 6) Character budget: oversized values are compacted, not injected wholesale.
  resetTable(svc, assert)
  const longName = `long_${token}`
  const head = `LONGHEAD${token.toUpperCase()}`
  const middle = `LONGMID${token.toUpperCase()}`
  const tail = `LONGTAIL${token.toUpperCase()}`
  svc.set(longName, head + 'y'.repeat(20000) + middle + 'y'.repeat(20000) + tail)
  const bounded = await ctx.systemPrompt.assemble({})
  const boundedEntries = contextsContaining(bounded, head)
  assert.equal(boundedEntries.length, 1, 'the oversized variable must still be injected in compact form')
  const boundedText = boundedEntries[0].text
  assert.equal(typeof boundedText, 'string', 'assembled bounded context text must be a string')
  assert.ok(boundedText.includes(head), 'the beginning of an oversized value must be retained')
  assert.ok(!boundedText.includes(middle), 'the middle of an oversized value must be cut by the budget')
  assert.ok(!boundedText.includes('y'.repeat(20000)), 'the whole oversized payload must not be injected')
  assert.ok(boundedText.length < 16000, `the injected context must stay bounded, got ${boundedText.length} chars`)

  // 7) Invalid names are rejected instead of silently stored.
  let rejectedWrite = false
  try { svc.set('bad name', 1) } catch { rejectedWrite = true }
  assert.equal(rejectedWrite, true, 'invalid variable names must be rejected with a thrown error')
  let rejectedRead = false
  try { svc.get(42) } catch { rejectedRead = true }
  assert.equal(rejectedRead, true, 'non-string variable names must be rejected with a thrown error')

  // 8) Clearing leaves no stale context and repeated assembly is deterministic.
  resetTable(svc, assert)
  const cleared = await ctx.systemPrompt.assemble({})
  assert.ok(!joinedContextText(cleared).includes(geneKey), 'cleared state must not leave stale variables behind')
  assert.equal(joinedContextText(await ctx.systemPrompt.assemble({})), joinedContextText(cleared),
    'assembly must be deterministic for the same in-process state')

  return { ok: true, serviceName: SERVICE_NAME }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'this Entry is registered for the contextMemory role')
  assert.equal(typeof runTask, 'function', 'the integration harness must provide runTask')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the checker receives the real entry id')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'the real systemPrompt.assemble service is required')

  const svc = resolveService(ctx, assert)
  resetTable(svc, assert)
  const baseline = await ctx.systemPrompt.assemble({})
  assert.equal(contextsContaining(baseline, PLUGIN_PREFIX).length, 0,
    'a fresh integration profile must start without an injected variable context')

  const token = uniqueToken()
  const trialKey = `trial_${token}`
  const drugKey = `drug_${token}`
  const head = `TRIALHEAD${token.toUpperCase()}`
  const middle = `TRIALMID${token.toUpperCase()}`
  const tail = `TRIALTAIL${token.toUpperCase()}`
  const unrelated = `DRUGMARK${token.toUpperCase()}`

  const before = async (agent) => {
    assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0,
      'before(agent) must receive the real Agent handle')
    // Real service writes, before the turn: one focused oversized variable and one unrelated one.
    svc.set(trialKey, head + 'y'.repeat(20000) + middle + 'y'.repeat(20000) + tail)
    svc.set(drugKey, { marker: unrelated, drugs: ['donepezil'] })
    svc.setQuery(trialKey)
    const prepared = await ctx.systemPrompt.assemble({})
    const preparedText = joinedContextText(prepared)
    assert.ok(preparedText.includes(head), 'the focused variable must be visible in the assembled prompt before the turn')
    assert.ok(!preparedText.includes(unrelated), 'the unrelated variable must be isolated before the turn')
  }

  const result = await runTask({
    prompt: '共享变量表当前聚焦的变量名是什么？只回答变量名。',
    responses: [`当前聚焦变量是 ${trialKey}。`],
    before,
    after: async (agent, { requests, events }) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0,
        'after(agent) must receive the real Agent handle')
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the turn must produce real model requests')
      const first = requests[0]
      assert.ok(first && Array.isArray(first.messages) && first.messages.length > 0, 'the first request must carry real messages')

      // Only text blocks of this single request are model-visible input.
      const requestText = messagesText(first.messages)

      // Injection: the selected variable and its content reach the model request.
      assert.ok(requestText.includes(trialKey), 'the focused variable name must reach the model request')
      assert.ok(requestText.includes(head), 'the focused variable content must reach the model request')
      assert.equal(countOccurrences(requestText, head), 1,
        'the variable must be injected exactly once inside the single request body')

      // Isolation: the unrelated variable must not leak into the focused request.
      assert.ok(!requestText.includes(unrelated), 'an unrelated variable must not leak into the model request')

      // Compaction/budget: the oversized value is trimmed, not injected wholesale.
      assert.ok(!requestText.includes('y'.repeat(20000)), 'the whole oversized payload must not reach the model request')

      // Bound the plugin's own contribution inside the request, not the whole system prompt.
      const pluginMessages = first.messages.filter((message) => messageText(message).includes(PLUGIN_PREFIX))
      assert.ok(pluginMessages.length >= 1, 'the plugin context must appear as a model-visible message block')
      const pluginText = pluginMessages.map(messageText).join('\n')
      assert.ok(pluginText.includes(head), 'the plugin contribution inside the request must carry the variable content')
      assert.ok(pluginText.length < 16000,
        `the plugin contribution inside the request must stay bounded, got ${pluginText.length} chars`)

      // Durable evidence: the real agent loop persists a runtime-context snapshot.
      const runtimeContexts = (Array.isArray(events) ? events : []).filter(
        (event) => event && event.type === 'user/message'
          && event.data && event.data.source && event.data.source.kind === 'runtime-context',
      )
      assert.ok(runtimeContexts.length >= 1, 'the native loop must persist a runtime-context snapshot')
      const persistedText = runtimeContexts.map((event) => messageText(event.data)).join('\n')
      assert.ok(persistedText.includes(head), 'the durable runtime-context snapshot must carry the variable content')
      const namedSection = runtimeContexts.some((event) => {
        const sections = event.data.source.sections
        return Array.isArray(sections) && sections.some(
          (section) => section && typeof section.name === 'string'
            && section.name.startsWith(PLUGIN_PREFIX)
            && typeof section.text === 'string'
            && section.text.includes(head),
        )
      })
      assert.ok(namedSection, 'the durable snapshot must attribute the content to the escargot-memory context')

      // The deterministic response settled the turn.
      const assistantSettled = (Array.isArray(events) ? events : []).some(
        (event) => event && event.type === 'assistant/message'
          && messageText(event.data && event.data.message).includes(trialKey),
      )
      assert.ok(assistantSettled, 'the deterministic response must settle the real turn')

      // The in-process table survives the turn and still drives the prompt.
      const post = await ctx.systemPrompt.assemble({})
      assert.ok(joinedContextText(post).includes(head), 'the variable must remain available after the turn')
    },
  })

  assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must return the real model requests')
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask must return the real session events')

  resetTable(svc, assert)
  return { ok: true, serviceName: SERVICE_NAME }
}