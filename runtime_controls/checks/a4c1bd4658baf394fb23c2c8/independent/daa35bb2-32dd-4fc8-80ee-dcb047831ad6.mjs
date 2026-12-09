// LOCKED: false
// Independent host-behavior acceptance for the healthcare-agent memory entry
// (role: contextMemory).
//
// Control flow (paper, Methods / "The Memory component"):
//   The Memory component feeds the Dialogue component with two prompt layers:
//   Conversation Memory (complete record of the ongoing visit) and History
//   Memory (condensed summaries of past visits, pruned after a time threshold
//   such as six months and kept small because long contexts slow execution and
//   raise cost). The mechanism therefore decides *what the model sees* on each
//   step: it must (a) inject the live visit, (b) compress a finished visit into
//   a structured summary, (c) drop expired summaries from injection, and
//   (d) bound injection by entry and character budgets.
//
// Selection: the entry is a context extension of the native Agent
// (ctx.systemPrompt.context + a provided memory service). It does not plan or
// replace the ReAct loop, so nothing here claims an orchestration replacement.
// The assertions below therefore drive the *installed* service and read the
// real assembled prompt contexts and the real model request of a real Agent
// turn; a static hint or an unexecuted service would satisfy none of them.
//
// Fixture note (fixes the frozen repair-19 fixture defect): the earlier check
// required the same retention block to contain "RETENTION-OLDER" and to omit
// its strict prefix "RETENTION-OLD", which cannot both hold. All markers below
// are mutually non-containing (verified at run time by assertDisjointMarkers)
// and stale exclusion is additionally checked against stored records and the
// exact injected line count. No assertion was weakened.
//
// The module imports nothing: the DSH probe injects the real ctx, a counting
// assert, and runTask. All patients, markers and timestamps are synthetic and
// the checks never contact a model.

const ROLE = 'contextMemory'
const MEMORY_SERVICE = 'healthcareAgentMemoryMemory'
const DAY_MS = 24 * 60 * 60 * 1000
const HISTORY_HEADER = '## Prior consultations (History Memory)'
const CONVERSATION_HEADER = '## Current consultation (Conversation Memory)'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** Model-visible text of one request: only messages[].content text blocks. */
function requestBody(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((message) => textOf(message && message.content)).join('\n')
}

/** Message bodies of one request, in order, for per-message (not global) counting. */
function messageBodies(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((message) => textOf(message && message.content))
}

function occurrences(text, needle) {
  if (!needle) return 0
  let count = 0
  let index = text.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = text.indexOf(needle, index + needle.length)
  }
  return count
}

/** One rendered History Memory bullet per line: "- [YYYY-MM-DD] summary". */
function historyLines(block) {
  return String(block)
    .split('\n')
    .filter((line) => line.startsWith('- ['))
}

function summaryOfLine(line) {
  const close = line.indexOf('] ')
  return close === -1 ? '' : line.slice(close + 2)
}

function conversationLines(block) {
  const lines = String(block).split('\n')
  const index = lines.indexOf(CONVERSATION_HEADER)
  return index === -1 ? [] : lines.slice(index + 1)
}

function assertDisjointMarkers(assert, markers) {
  for (let i = 0; i < markers.length; i += 1) {
    for (let j = i + 1; j < markers.length; j += 1) {
      assert.equal(
        markers[i].includes(markers[j]) || markers[j].includes(markers[i]),
        false,
        'fixture markers must not contain each other: ' + markers[i] + ' / ' + markers[j],
      )
    }
  }
}

function bindEntry(assert, entryId, role) {
  assert.equal(role, ROLE, 'this entry declares the contextMemory role')
  assert.ok(
    typeof entryId === 'string' && entryId.trim().length > 0,
    'entryId must be the real installed entry id',
  )
}

function requireMemoryService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'the real DSH context is required')
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get must be available')
  const service = ctx.reflect.get(MEMORY_SERVICE)
  assert.ok(service, 'the installed entry must provide service ' + MEMORY_SERVICE)
  for (const method of [
    'appendMessage',
    'getConversation',
    'getHistory',
    'endConsultation',
    'renderBlock',
  ]) {
    assert.equal(
      typeof service[method],
      'function',
      MEMORY_SERVICE + '.' + method + ' must exist',
    )
  }
  assert.ok(
    service.options && typeof service.options === 'object',
    'the service must expose its effective memory options',
  )
  return service
}

/** Append one patient/doctor exchange and finish the visit at a chosen timestamp. */
function addConsultation(service, patientId, endedAt, symptom, diagnosis, now) {
  service.appendMessage(
    { role: 'patient', content: 'Symptoms: ' + symptom, at: endedAt },
    patientId,
  )
  service.appendMessage(
    { role: 'doctor', content: 'Diagnosis: ' + diagnosis, at: endedAt },
    patientId,
  )
  return service.endConsultation({ now: now ?? endedAt }, patientId)
}

/**
 * Runtime phase on the installed entry's real DSH profile.
 * Covers: live Conversation Memory injection, deterministic end-of-visit
 * compression, per-line splitting of Diagnosis/Advice/Medications/Follow-up,
 * unlabelled patient narrative, History Memory injection, the 180-day retention
 * decision (exact boundary kept, 1 ms older and 20 days older dropped, stale
 * summary never injected), the entry cap, the history/conversation character
 * budgets, per-patient state isolation and malformed-input counterexamples.
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  bindEntry(assert, entryId, role)
  const service = requireMemoryService(ctx, assert)
  assert.equal(
    typeof ctx.systemPrompt?.assemble,
    'function',
    'the real systemPrompt.assemble service is required (asynchronous)',
  )

  const options = service.options
  const retentionDays = options.retentionDays
  const maxEntries = options.maxHistoryEntries
  const maxHistoryChars = options.maxHistoryChars
  const maxSummaryChars = options.maxSummaryChars
  const maxConversationChars = options.maxConversationChars

  assert.equal(retentionDays, 180, 'the retention window must be 180 days as declared')
  assert.ok(
    Number.isInteger(maxEntries) && maxEntries >= 1 && maxEntries <= 20,
    'maxHistoryEntries must be a real bounded budget, got ' + String(maxEntries),
  )
  assert.ok(
    Number.isInteger(maxHistoryChars) && maxHistoryChars >= 500 && maxHistoryChars <= 20000,
    'maxHistoryChars must be a real bounded budget, got ' + String(maxHistoryChars),
  )
  assert.ok(
    Number.isInteger(maxSummaryChars) && maxSummaryChars >= 80 && maxSummaryChars <= 5000,
    'maxSummaryChars must be a real bounded summary size, got ' + String(maxSummaryChars),
  )
  assert.ok(
    Number.isInteger(maxConversationChars) && maxConversationChars >= 1000,
    'maxConversationChars must be a real bounded conversation budget, got ' +
      String(maxConversationChars),
  )

  // --- 1. Conversation Memory: the live visit becomes a prompt context. ---
  const convMarker = 'RTCONV' + Date.now().toString(36)
  const convBaseline = service.getConversation().length
  const historyBaseline = service.getHistory().length
  const before = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(before.contexts), 'assembly must expose dynamic prompt contexts')
  assert.equal(
    before.contexts.filter((entry) => String(entry.text).includes(convMarker)).length,
    0,
    'the visit marker must not be in the assembled prompt before it is recorded',
  )

  const firstLength = service.appendMessage({
    role: 'patient',
    content: 'Symptoms: ' + convMarker,
    at: Date.now(),
  })
  assert.equal(
    firstLength,
    convBaseline + 1,
    'the installed service must grow the conversation memory of the visit',
  )
  // One multi-line doctor message carrying four labelled blocks.
  service.appendMessage({
    role: 'doctor',
    content: [
      'Diagnosis: tension headache',
      'Advice: hydrate and rest',
      'Medications: ibuprofen 200 mg PRN',
      'Follow-up: reassess in two weeks',
    ].join('\n'),
    at: Date.now(),
  })
  const liveConversation = service.getConversation()
  assert.equal(
    liveConversation.length,
    convBaseline + 2,
    'conversation memory must retain every message of the ongoing visit',
  )
  assert.ok(
    liveConversation.some(
      (message) => message.role === 'patient' && String(message.content).includes(convMarker),
    ),
    'conversation memory must keep the patient message with its role',
  )
  assert.ok(
    liveConversation.some(
      (message) =>
        message.role === 'doctor' && String(message.content).includes('Medications: ibuprofen'),
    ),
    'conversation memory must keep the doctor message with its role',
  )

  const afterAppend = await ctx.systemPrompt.assemble({})
  const convoContexts = afterAppend.contexts.filter((entry) =>
    String(entry.text).includes(convMarker),
  )
  assert.equal(
    convoContexts.length,
    1,
    'the live visit must enter exactly one assembled prompt context',
  )
  const convoText = String(convoContexts[0].text)
  assert.match(convoText, /## Current consultation \(Conversation Memory\)/)
  assert.equal(
    occurrences(convoText, convMarker),
    1,
    'the live visit marker must be injected exactly once into the assembled prompt',
  )

  // --- 2. End of visit: deterministic, line-preserving structured summary. ---
  const ended = service.endConsultation({ now: Date.now() })
  assert.ok(ended && ended.entry, 'ending the visit must create a History Memory entry')
  const sections = ended.entry.sections
  assert.equal(sections.symptoms, convMarker, 'the labelled symptoms must be extracted exactly')
  assert.equal(
    sections.diagnosis,
    'tension headache',
    'the Diagnosis line must be split away from the following labelled lines',
  )
  assert.equal(
    sections.advice,
    'hydrate and rest',
    'the Advice line must not absorb the next labelled block',
  )
  assert.equal(
    sections.medications,
    'ibuprofen 200 mg PRN',
    'the Medications line must be split on its own boundary',
  )
  assert.equal(
    sections.followUp,
    'reassess in two weeks',
    'the Follow-up line must be split on its own boundary',
  )
  assert.ok(
    Number.isInteger(ended.entry.messageCount) && ended.entry.messageCount >= 2,
    'the summary must count the compressed messages',
  )

  const summaryLines = String(ended.entry.summary).split('\n')
  assert.equal(
    summaryLines.length,
    5,
    'the structured summary must keep one line per labelled block, got: ' +
      JSON.stringify(summaryLines),
  )
  assert.deepEqual(
    [...summaryLines].sort(),
    [
      'Symptoms: ' + convMarker,
      'Diagnosis: tension headache',
      'Advice: hydrate and rest',
      'Medications: ibuprofen 200 mg PRN',
      'Follow-up: reassess in two weeks',
    ].sort(),
    'each labelled block must occupy exactly its own summary line',
  )
  assert.equal(
    service.getConversation().length,
    0,
    'ending the visit must clear the Conversation Memory',
  )
  assert.equal(
    service.getHistory().length,
    historyBaseline + 1,
    'the compressed visit must be stored in History Memory',
  )
  assert.ok(
    service.getHistory().some((entry) => String(entry.summary).includes(convMarker)),
    'the stored history record must carry the deterministic summary',
  )

  // --- 3. History Memory: the ended visit replaces the live context. ---
  const afterEnd = await ctx.systemPrompt.assemble({})
  const historyContexts = afterEnd.contexts.filter((entry) =>
    String(entry.text).includes(convMarker),
  )
  assert.equal(
    historyContexts.length,
    1,
    'the summarized history must enter exactly one assembled prompt context',
  )
  const historyText = String(historyContexts[0].text)
  assert.match(historyText, /## Prior consultations \(History Memory\)/)
  assert.equal(
    occurrences(historyText, convMarker),
    1,
    'the summarized visit must be injected exactly once',
  )
  assert.equal(
    historyText.includes(CONVERSATION_HEADER),
    false,
    'an ended visit must no longer be rendered as current conversation memory',
  )
  for (const expected of [
    'Diagnosis: tension headache',
    'Advice: hydrate and rest',
    'Medications: ibuprofen 200 mg PRN',
    'Follow-up: reassess in two weeks',
  ]) {
    assert.ok(
      historyText.includes(expected),
      'the injected history must keep the structured block: ' + expected,
    )
  }

  // --- 4. Sections split across separate messages. ---
  const splitPatient = 'rt-split-' + convMarker
  service.appendMessage(
    { role: 'patient', content: 'Symptoms: cross message cough', at: Date.now() },
    splitPatient,
  )
  service.appendMessage(
    { role: 'doctor', content: 'Diagnosis: cross message diagnosis', at: Date.now() },
    splitPatient,
  )
  service.appendMessage(
    { role: 'doctor', content: 'Advice: cross message advice', at: Date.now() },
    splitPatient,
  )
  const splitEntry = service.endConsultation({ now: Date.now() }, splitPatient)
  assert.ok(splitEntry && splitEntry.entry, 'the cross-message visit must be compressed')
  assert.equal(splitEntry.entry.sections.symptoms, 'cross message cough')
  assert.equal(splitEntry.entry.sections.diagnosis, 'cross message diagnosis')
  assert.equal(splitEntry.entry.sections.advice, 'cross message advice')
  assert.equal(
    splitEntry.entry.sections.medications,
    '',
    'an absent medications block must stay empty instead of inventing content',
  )

  // --- 5. Unlabelled patient narrative must not be forced into a label. ---
  const narrative = 'I feel dizzy and my chest feels tight when I climb stairs'
  const rawPatient = 'rt-raw-' + convMarker
  service.appendMessage({ role: 'patient', content: narrative, at: Date.now() }, rawPatient)
  service.appendMessage(
    { role: 'doctor', content: 'Could you describe when the dizziness started?', at: Date.now() },
    rawPatient,
  )
  const rawEntry = service.endConsultation({ now: Date.now() }, rawPatient)
  assert.ok(rawEntry && rawEntry.entry, 'the unlabelled visit must still be compressed')
  assert.equal(
    rawEntry.entry.summary,
    narrative,
    'an unlabelled narrative must be summarized verbatim without a fabricated Symptoms label',
  )
  assert.equal(
    String(rawEntry.entry.summary).startsWith('Symptoms:'),
    false,
    'the unlabelled narrative must not be forced under a Symptoms: prefix',
  )
  // The symptoms slot is the declared fallback container: it holds the raw
  // narrative verbatim (no label), so only the genuinely labelled blocks must
  // stay empty here. The anti-forcing requirement is asserted on the rendered
  // summary above, which is what the model actually sees.
  assert.equal(
    rawEntry.entry.sections.symptoms,
    narrative,
    'the unlabelled narrative may only appear verbatim in the symptoms fallback slot',
  )
  assert.equal(
    String(rawEntry.entry.sections.symptoms).startsWith('Symptoms'),
    false,
    'the fallback symptoms slot must not itself gain a Symptoms label',
  )
  for (const key of ['diagnosis', 'advice', 'medications', 'followUp']) {
    assert.equal(
      rawEntry.entry.sections[key],
      '',
      'no labelled section may be invented for unlabelled dialogue: ' + key,
    )
  }

  // Mixed dialogue: the narrative is preserved and the labelled block is kept;
  // no section content is fabricated for the blocks that were not labelled.
  const mixedMarker = 'RTMIX' + Date.now().toString(36)
  const mixedPatient = 'rt-mixed-' + mixedMarker
  service.appendMessage(
    { role: 'patient', content: mixedMarker + ' narrative without a label', at: Date.now() },
    mixedPatient,
  )
  service.appendMessage(
    { role: 'doctor', content: 'Diagnosis: mixed diagnosis', at: Date.now() },
    mixedPatient,
  )
  const mixedEntry = service.endConsultation({ now: Date.now() }, mixedPatient)
  assert.ok(mixedEntry && mixedEntry.entry, 'the mixed visit must be compressed')
  assert.ok(
    String(mixedEntry.entry.summary).includes(mixedMarker + ' narrative without a label'),
    'the patient narrative must be preserved verbatim in a mixed summary',
  )
  assert.ok(
    String(mixedEntry.entry.summary).includes('Diagnosis: mixed diagnosis'),
    'the labelled doctor block must be preserved in a mixed summary',
  )
  assert.equal(
    mixedEntry.entry.sections.symptoms,
    mixedMarker + ' narrative without a label',
    'the unlabelled narrative stays verbatim in the declared fallback slot',
  )
  assert.equal(
    String(mixedEntry.entry.sections.symptoms).startsWith('Symptoms'),
    false,
    'the fallback slot must not carry a fabricated Symptoms label in mixed dialogue',
  )
  assert.equal(mixedEntry.entry.sections.medications, '')
  assert.equal(mixedEntry.entry.sections.followUp, '')

  // --- 6. Retention: expired visits are never injected, exact boundary is. ---
  const fixedNow = Date.now()
  const staleMarker = 'MEM-STALE-701'
  const olderMarker = 'MEM-OLDER-702'
  const recentMarker = 'MEM-RECENT-703'
  const edgeMarker = 'MEM-EDGE-704'
  const justStaleMarker = 'MEM-JUSTSTALE-705'
  const insideMarker = 'MEM-INSIDE-706'
  assertDisjointMarkers(assert, [
    staleMarker,
    olderMarker,
    recentMarker,
    edgeMarker,
    justStaleMarker,
    insideMarker,
    convMarker,
    mixedMarker,
  ])

  const retentionPatient = 'rt-retention-' + convMarker
  const stale = addConsultation(
    service,
    retentionPatient,
    fixedNow - (retentionDays + 20) * DAY_MS,
    staleMarker,
    'stale diagnosis',
    fixedNow,
  )
  assert.ok(stale.entry, 'the stale visit must still be compressed before the retention decision')
  assert.equal(
    stale.dropped.length,
    1,
    'a visit 20 days older than the retention window must be dropped',
  )
  assert.ok(
    JSON.stringify(stale.dropped[0]).includes(staleMarker),
    'the dropped record must be the stale visit itself',
  )
  assert.equal(
    service.getHistory(retentionPatient).length,
    0,
    'stale history must not stay in the store',
  )

  const edge = addConsultation(
    service,
    'rt-retention-edge-' + convMarker,
    fixedNow - retentionDays * DAY_MS,
    edgeMarker,
    'boundary diagnosis',
    fixedNow,
  )
  assert.equal(
    edge.dropped.length,
    0,
    'a visit exactly at the retention boundary must be kept',
  )
  assert.equal(
    service.getHistory('rt-retention-edge-' + convMarker).length,
    1,
    'the exact-boundary visit must be stored',
  )
  // The boundary decision is what the store records; a later render re-applies
  // the wall clock, so injectability is asserted on a visit that is safely
  // inside the window rather than on the boundary instant itself.
  const insidePatient = 'rt-retention-inside-' + convMarker
  const inside = addConsultation(
    service,
    insidePatient,
    fixedNow - (retentionDays - 1) * DAY_MS,
    insideMarker,
    'inside-window diagnosis',
    fixedNow,
  )
  assert.equal(inside.dropped.length, 0, 'a visit one day inside the window must be kept')
  assert.equal(
    service.renderBlock(insidePatient).includes(insideMarker),
    true,
    'an in-window visit must be injectable into the history memory context',
  )

  const justStale = addConsultation(
    service,
    'rt-retention-juststale-' + convMarker,
    fixedNow - retentionDays * DAY_MS - 1,
    justStaleMarker,
    'just stale diagnosis',
    fixedNow,
  )
  assert.equal(
    justStale.dropped.length,
    1,
    'a visit one millisecond older than the window must be dropped',
  )
  assert.equal(
    service.getHistory('rt-retention-juststale-' + convMarker).length,
    0,
    'the just-stale visit must not be stored',
  )

  // Same patient that held the stale visit: only the retained two may appear.
  addConsultation(
    service,
    retentionPatient,
    fixedNow - 100 * DAY_MS,
    olderMarker,
    'older diagnosis',
    fixedNow,
  )
  addConsultation(
    service,
    retentionPatient,
    fixedNow - 10 * DAY_MS,
    recentMarker,
    'recent diagnosis',
    fixedNow,
  )
  const retentionStored = service.getHistory(retentionPatient)
  assert.equal(
    retentionStored.length,
    2,
    'storage must hold exactly the two retained visits of that patient',
  )
  assert.equal(
    retentionStored.some((entry) => JSON.stringify(entry).includes(staleMarker)),
    false,
    'the expired record must not be among the stored history records',
  )
  const retentionBlock = service.renderBlock(retentionPatient)
  const retentionSummaries = historyLines(retentionBlock).map(summaryOfLine)
  assert.equal(
    retentionSummaries.length,
    2,
    'exactly the two retained visits must be injected, got: ' + JSON.stringify(retentionSummaries),
  )
  assert.ok(
    retentionSummaries.some((summary) => summary.includes(olderMarker)),
    'the 100-day-old visit must be injectable',
  )
  assert.ok(
    retentionSummaries.some((summary) => summary.includes(recentMarker)),
    'the 10-day-old visit must be injectable',
  )
  assert.equal(
    retentionBlock.includes(staleMarker),
    false,
    'the expired visit must never be injected',
  )
  for (const summary of retentionSummaries) {
    assert.equal(
      summary.includes(staleMarker),
      false,
      'no injected history line may carry the expired visit',
    )
  }
  assert.deepEqual(
    retentionSummaries.map((line) => line.slice(0, 9)),
    retentionSummaries.map(() => 'Symptoms:'),
    'each injected history line must keep the structured summary format',
  )

  // --- 7. Entry cap: newest maxHistoryEntries win, storage keeps the rest. ---
  const countPatient = 'rt-count-' + convMarker
  const countMarkers = []
  for (let index = 1; index <= maxEntries + 1; index += 1) {
    const marker = 'CAPA-' + index + '-X'
    countMarkers.push(marker)
    addConsultation(
      service,
      countPatient,
      fixedNow - index * DAY_MS,
      marker,
      'CAPDX-' + index + '-X',
      fixedNow,
    )
  }
  assertDisjointMarkers(assert, countMarkers)
  const countStored = service.getHistory(countPatient)
  assert.equal(
    countStored.length,
    maxEntries + 1,
    'storage must keep every retained visit; the entry cap applies to injection',
  )
  const countLines = historyLines(service.renderBlock(countPatient)).map(summaryOfLine)
  assert.equal(
    countLines.length,
    maxEntries,
    'the history injection must honor the entry cap of ' + String(maxEntries),
  )
  for (let index = 1; index <= maxEntries; index += 1) {
    assert.ok(
      countLines[index - 1].includes('CAPA-' + index + '-X'),
      'history must be injected newest first; expected CAPA-' + index + '-X at line ' + index,
    )
  }
  assert.equal(
    service.renderBlock(countPatient).includes('CAPA-' + (maxEntries + 1) + '-X'),
    false,
    'the oldest visit beyond the entry cap must not be injected',
  )

  // --- 8. History character budget: the last kept summary is truncated. ---
  const budgetPatient = 'rt-budget-' + convMarker
  const prefix = 'Symptoms: ';
  const entryCount = Math.ceil(maxHistoryChars / maxSummaryChars) + 1;
  const budgetLabels = [];
  const budgetEntries = [];
  for (let index = 1; index <= entryCount; index += 1) {
    const label = 'BSET-' + index + '-X ';
    budgetLabels.push(label);
    service.appendMessage(
      { role: 'patient', content: prefix + label + 'b'.repeat(maxSummaryChars), at: fixedNow - index * DAY_MS },
      budgetPatient,
    );
    const result = service.endConsultation({ now: fixedNow }, budgetPatient)
    assert.ok(result.entry, 'each long visit must produce a history entry')
    assert.equal(
      result.entry.summary.length,
      maxSummaryChars,
      'a long summary must be truncated to the configured summary size',
    )
    assert.ok(
      result.entry.summary.endsWith('…'),
      'the truncated summary must be marked as truncated rather than silently cut',
    )
    budgetEntries.push(result.entry)
  }
  assert.equal(
    service.getHistory(budgetPatient).length,
    budgetEntries.length,
    'storage must keep every retained long visit',
  )

  const budgetLines = historyLines(service.renderBlock(budgetPatient)).map(summaryOfLine)
  const expectedLengths = []
  let remaining = maxHistoryChars
  for (const entry of budgetEntries) {
    if (expectedLengths.length >= maxEntries) break
    const length = Math.min(entry.summary.length, remaining)
    if (length <= 0) break
    expectedLengths.push(length)
    remaining -= length
  }
  assert.deepEqual(
    budgetLines.map((line) => line.length),
    expectedLengths,
    'injected history summary lengths must follow the character budget, got: ' +
      JSON.stringify(budgetLines.map((line) => line.length)) +
      ' expected: ' +
      JSON.stringify(expectedLengths),
  )
  assert.equal(
    budgetLines.reduce((total, line) => total + line.length, 0),
    Math.min(maxHistoryChars, maxEntries * maxSummaryChars),
    'the total injected history characters must respect the budget',
  )
  for (let index = 0; index < budgetLines.length; index += 1) {
    assert.ok(
      budgetLines[index].includes(budgetLabels[index].trim()),
      'history must be injected newest first; expected ' + budgetLabels[index].trim(),
    )
  }
  assert.equal(
    service.renderBlock(budgetPatient).includes(budgetLabels[budgetLabels.length - 1].trim()),
    false,
    'history beyond the character budget must not be injected',
  )

  // --- 9. Conversation character budget. ---
  const longPatient = 'rt-long-' + convMarker
  service.appendMessage(
    { role: 'patient', content: 'y'.repeat(maxConversationChars + 5000), at: Date.now() },
    longPatient,
  )
  const longLines = conversationLines(service.renderBlock(longPatient))
  const longChars = longLines.join('\n').length
  assert.ok(longChars > 0, 'the long conversation must still be rendered')
  assert.ok(
    longChars <= maxConversationChars,
    'the injected current conversation must respect maxConversationChars, got ' + String(longChars),
  )

  // --- 10. State isolation and malformed input. ---
  const isoA = 'rt-iso-a-' + convMarker
  const isoB = 'rt-iso-b-' + convMarker
  const isoMarker = 'ISOA' + Date.now().toString(36)
  service.appendMessage({ role: 'patient', content: 'Symptoms: ' + isoMarker }, isoA)
  assert.ok(
    service.renderBlock(isoA).includes(isoMarker),
    'the recorded patient must see their own conversation memory',
  )
  assert.equal(
    service.renderBlock(isoB),
    '',
    'an untouched patient must render an empty memory block',
  )
  assert.equal(
    service.getConversation(isoB).length,
    0,
    'one patient conversation must not leak into another patient',
  )
  assert.equal(service.getHistory(isoB).length, 0, 'one patient history must not leak into another')
  assert.equal(
    service.renderBlock('rt-unknown-' + convMarker),
    '',
    'an unknown patient must render an empty memory block',
  )
  assert.throws(
    () => service.appendMessage(null),
    TypeError,
    'the installed service must reject a malformed message',
  )
  assert.equal(
    service.endConsultation({ now: fixedNow }, 'rt-unknown-' + convMarker).entry,
    null,
    'ending an empty visit must not create a history entry',
  )
  assert.equal(
    service.renderBlock(isoA).includes(isoMarker),
    true,
    'a rejected append must not disturb the existing patient state',
  )
}

/**
 * Integration phase in a fresh real DSH profile.
 *
 * Two real Agent turns with deterministic model text. before() mutates the
 * installed memory service; after() verifies the same memory becomes
 * model-visible in the request the model actually receives (and that the
 * deterministic reply is persisted). Phase 1 covers the live Conversation
 * Memory of a visit; phase 2 covers the compressed History Memory of the next
 * visit after the first one ended through the real service.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  bindEntry(assert, entryId, role)
  const service = requireMemoryService(ctx, assert)
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assert.equal(
    typeof ctx.systemPrompt?.assemble,
    'function',
    'the real asynchronous systemPrompt.assemble service is required',
  )

  const stamp = Date.now().toString(36)
  const convMarker = 'ITGCONV' + stamp
  const histMarker = 'ITGHIST' + stamp
  const convPrompt = 'ITGTASKCONV' + stamp + ': continue the current consultation from memory.'
  const histPrompt = 'ITGTASKHIST' + stamp + ': start a follow-up visit from prior consultations.'
  const convReply = 'Current consultation memory acknowledged.'
  const histReply = 'Prior consultation memory acknowledged.'

  /** Newest message of the request that carries the marker (immune to superseded snapshots). */
  function newestMarkedMessage(request, marker) {
    const bodies = messageBodies(request).filter((body) => body.includes(marker))
    return bodies.length === 0 ? null : bodies[bodies.length - 1]
  }

  // --- Phase 1: the live visit reaches the real model request. ---
  let conversationLength = 0
  await runTask({
    prompt: convPrompt,
    responses: [convReply],
    before: async (agent) => {
      assert.ok(
        agent && typeof agent === 'object',
        'runTask must hand over the real Agent handle to before()',
      )
      assert.equal(typeof agent.send, 'function', 'the handle must be a real complete Agent')
      conversationLength = service.getConversation().length
      const pre = await ctx.systemPrompt.assemble({})
      assert.ok(Array.isArray(pre.contexts), 'the real system prompt must expose contexts')
      assert.equal(
        pre.contexts.filter((entry) => String(entry.text).includes(convMarker)).length,
        0,
        'the visit marker must be absent from the prompt before it is recorded',
      )
      service.appendMessage({
        role: 'patient',
        content: 'Symptoms: ' + convMarker,
        at: Date.now(),
      })
      service.appendMessage({
        role: 'doctor',
        content: [
          'Diagnosis: integration diagnosis',
          'Advice: integration advice',
          'Medications: integration medication',
          'Follow-up: integration follow-up',
        ].join('\n'),
        at: Date.now(),
      })
      assert.equal(
        service.getConversation().length,
        conversationLength + 2,
        'the real service must hold both messages before the turn is sent',
      )
      const assembled = await ctx.systemPrompt.assemble({})
      const contexts = assembled.contexts.filter((entry) =>
        String(entry.text).includes(convMarker),
      )
      assert.equal(
        contexts.length,
        1,
        'the real-time service state must be assembled into exactly one prompt context',
      )
      assert.match(String(contexts[0].text), /## Current consultation \(Conversation Memory\)/)
    },
    after: async (_agent, { requests, events }) => {
      const request = (requests || []).find((candidate) =>
        requestBody(candidate).includes(convPrompt),
      )
      assert.ok(request, 'the Agent turn must submit the task prompt to the model')
      const marked = newestMarkedMessage(request, convMarker)
      assert.ok(marked, 'the live Conversation Memory must be visible to the model request')
      assert.match(marked, /## Current consultation \(Conversation Memory\)/)
      assert.equal(
        occurrences(marked, convMarker),
        1,
        'the live visit must be injected exactly once into one model-visible message',
      )
      assert.ok(marked.includes('Diagnosis: integration diagnosis'), 'doctor diagnosis in request')
      assert.ok(marked.includes('Advice: integration advice'), 'doctor advice in request')
      assert.ok(marked.includes('Medications: integration medication'), 'doctor medication in request')
      assert.ok(marked.includes('Follow-up: integration follow-up'), 'doctor follow-up in request')
      const replies = (events || []).filter(
        (event) =>
          event.type === 'assistant/message' &&
          textOf(event.data?.message?.content) === convReply,
      )
      assert.equal(replies.length, 1, 'the deterministic assistant reply must be persisted once')
    },
  })

  // The visit ends through the real service and is compressed into History Memory.
  const ended = service.endConsultation({ now: Date.now() })
  assert.ok(ended && ended.entry, 'ending the real visit must create a History Memory entry')
  assert.equal(
    ended.entry.sections.diagnosis,
    'integration diagnosis',
    'the end-of-visit split must survive in the real installation',
  )
  assert.equal(ended.entry.sections.advice, 'integration advice')
  assert.equal(ended.entry.sections.medications, 'integration medication')
  assert.equal(ended.entry.sections.followUp, 'integration follow-up')
  assert.equal(ended.entry.sections.symptoms, convMarker)
  assert.equal(
    service.getConversation().length,
    0,
    'ending the visit must clear the live conversation memory',
  )

  // --- Phase 2: the compressed history reaches the next real model request. ---
  await runTask({
    prompt: histPrompt,
    responses: [histReply],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'runTask must hand over the real Agent handle')
      const now = Date.now()
      service.appendMessage({
        role: 'patient',
        content: 'Symptoms: ' + histMarker,
        at: now - 60 * 1000,
      })
      service.appendMessage({
        role: 'doctor',
        content: 'Diagnosis: follow-up diagnosis\nAdvice: follow-up advice',
        at: now - 60 * 1000,
      })
      const followUp = service.endConsultation({ now })
      assert.ok(followUp.entry, 'the follow-up visit must produce a history entry')
      assert.equal(
        service.getConversation().length,
        0,
        'the follow-up visit must be compressed after ending',
      )
      const block = service.renderBlock()
      assert.match(block, /## Prior consultations \(History Memory\)/)
      assert.equal(
        block.includes(CONVERSATION_HEADER),
        false,
        'no live conversation may remain once every visit has ended',
      )
      assert.ok(block.includes(histMarker), 'the follow-up summary must be in History Memory')
      assert.ok(
        block.includes(convMarker),
        'the earlier visit summary must still be in History Memory',
      )
      const assembled = await ctx.systemPrompt.assemble({})
      const contexts = assembled.contexts.filter((entry) =>
        String(entry.text).includes(histMarker),
      )
      assert.equal(
        contexts.length,
        1,
        'the follow-up summary must be assembled into exactly one prompt context',
      )
    },
    after: async (_agent, { requests, events }) => {
      const request = (requests || []).find((candidate) =>
        requestBody(candidate).includes(histPrompt),
      )
      assert.ok(request, 'the follow-up turn must submit its prompt to the model')
      const body = requestBody(request)
      const marked = newestMarkedMessage(request, histMarker)
      assert.ok(marked, 'the compressed History Memory must be visible to the model request')
      assert.match(marked, /## Prior consultations \(History Memory\)/)
      assert.equal(
        occurrences(marked, histMarker),
        1,
        'the follow-up summary must be injected exactly once into one model-visible message',
      )
      assert.equal(
        marked.includes(CONVERSATION_HEADER),
        false,
        'the ended visit must not be rendered as live conversation memory in the request',
      )
      assert.ok(
        body.includes(convMarker),
        'the earlier visit summary must remain available to the follow-up request',
      )
      const replies = (events || []).filter(
        (event) =>
          event.type === 'assistant/message' &&
          textOf(event.data?.message?.content) === histReply,
      )
      assert.equal(replies.length, 1, 'the deterministic follow-up reply must be persisted once')
    },
  })
}