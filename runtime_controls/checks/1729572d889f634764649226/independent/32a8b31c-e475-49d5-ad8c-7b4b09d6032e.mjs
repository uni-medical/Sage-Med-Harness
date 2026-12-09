// LOCKED: false
// Independent acceptance check for the MedAgent-Zero contextMemory entry.
//
// Paper mechanism (Agent Hospital, MedAgent-Zero, Appendix B):
//   * each doctor agent owns a medical case base and an experience base, split
//     per task; a case stores {question, answer, embedding}, a rule stores
//     {rule, question, embedding} (the question is what gets embedded);
//   * inference embeds the current question with the same encoder and retrieves
//     top-n cases / top-k rules by cosine similarity;
//   * the retrieved material is rendered together with instruction, patient
//     information and candidate choices into the system prompt context;
//   * successful decisions enter the case base, validated reflected rules enter
//     the experience base.
// The entry deliberately uses a deterministic local bag-of-words encoder
// instead of text-embedding-ada-002, so only rank order, self-similarity and
// per-task isolation are asserted, never the paper's absolute accuracy.
//
// Access contract frozen for the repair (also recorded in review.json):
//   ctx.provide('medagent-zero-memory/memory', service) where service exposes
//   setContext, retrieve, recordSuccess, recordValidatedRule; retrieval results
//   are {entry:{question,answer|rule,embedding}, score}.
// Prompt injection must be observable through the real ctx.systemPrompt service
// and must appear in the leading system-role message of a real Agent request.

const SERVICE = 'medagent-zero-memory/memory'
const NORM_TOLERANCE = 1e-6

function textOfAssembled(assembled) {
  const parts = []
  for (const group of ['sections', 'contexts']) {
    for (const item of assembled?.[group] ?? []) {
      if (typeof item?.text === 'string') parts.push(item.text)
    }
  }
  return parts.join('\n')
}

function textBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function messageText(messages) {
  const parts = []
  for (const message of messages ?? []) parts.push(textBlocks(message?.content))
  return parts.join('\n')
}

function systemMessageText(messages) {
  const parts = []
  for (const message of messages ?? []) {
    if (message?.role === 'system') parts.push(textBlocks(message.content))
  }
  return parts.join('\n')
}

function countOccurrences(text, marker) {
  let count = 0
  let index = text.indexOf(marker)
  while (index !== -1) {
    count += 1
    index = text.indexOf(marker, index + marker.length)
  }
  return count
}

function memoryService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'a real DSH context is required')
  let service
  try {
    if (typeof ctx.get === 'function') service = ctx.get(SERVICE)
  } catch {
    service = undefined
  }
  if (!service) {
    try {
      service = ctx[SERVICE]
    } catch {
      service = undefined
    }
  }
  assert.ok(
    service && typeof service === 'object',
    `the installed entry must provide the real contextMemory service "${SERVICE}" through ctx.provide`,
  )
  for (const method of ['setContext', 'retrieve', 'recordSuccess', 'recordValidatedRule']) {
    assert.equal(typeof service[method], 'function', `contextMemory service exposes ${method}()`)
  }
  return service
}

function entryFor(result, key, value) {
  for (const hit of result) {
    if (hit?.entry?.[key] === value) return hit
  }
  return undefined
}

/** Data: synthetic unique markers. Algorithm: drive the real memory service and the real prompt assembler. */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory', 'entry must run in the contextMemory role')
  assert.ok(entryId, 'entry id supplied by the host')

  const memory = memoryService(ctx, assert)

  // An unseen query in a fresh store retrieves nothing: the bases start empty.
  const fresh = memory.retrieve('zorbaxin quellium unseen query')
  assert.equal(fresh.cases.length, 0, 'a fresh case base must not return cases')
  assert.equal(fresh.rules.length, 0, 'a fresh experience base must not return rules')

  // Success -> case base, validated reflection -> experience base, per task.
  const question = 'vesicular rash blister pain zorbaxin'
  const caseAnswer = 'DIAGNOSIS-ANSWER-HERPES-ZOSTER-MARKER'
  const ruleMarker = 'AGE-OVER-50-INCREASES-ZOSTER-RISK-RULE-MARKER'
  const examQuestion = 'vesicular rash blister pain quellium'
  const examAnswer = 'EXAMINATION-ANSWER-PCR-MARKER'
  const instruction = 'INSTRUCTION-DERMATOLOGY-MARKER'
  const patientInfo = 'PATIENT-AGE-55-MALE-MARKER'
  const candidates = ['Herpes Zoster', 'Chickenpox']

  memory.recordSuccess('diagnosis', question, caseAnswer)
  memory.recordValidatedRule('diagnosis', ruleMarker, question)
  memory.recordSuccess('examination', examQuestion, examAnswer)

  memory.setContext({task: 'diagnosis', query: question, instruction, patientInfo, candidates})
  const diagnosis = memory.retrieve()
  const diagnosisCase = entryFor(diagnosis.cases, 'answer', caseAnswer)
  assert.ok(diagnosisCase, 'the diagnosis case recorded from a successful decision is retrievable')
  assert.ok(diagnosisCase.entry && typeof diagnosisCase.entry.question === 'string' && diagnosisCase.entry.answer === caseAnswer,
    'a case entry stores {question, answer, embedding}')
  assert.ok(Array.isArray(diagnosisCase.entry.embedding) && diagnosisCase.entry.embedding.length > 0,
    'a stored case carries its question embedding')
  assert.ok(Math.abs(diagnosisCase.score - 1) < NORM_TOLERANCE,
    'querying the stored question with the same encoder yields cosine similarity 1')
  assert.ok(!entryFor(diagnosis.cases, 'answer', examAnswer),
    'diagnosis retrieval must not leak cases from another task base')
  const diagnosisRule = entryFor(diagnosis.rules, 'rule', ruleMarker)
  assert.ok(diagnosisRule, 'the validated rule is retrievable from the experience base')
  assert.ok(diagnosisRule.entry && typeof diagnosisRule.entry.question === 'string' && Array.isArray(diagnosisRule.entry.embedding),
    'a rule entry stores {rule, question, embedding}')
  assert.ok(Math.abs(diagnosisRule.score - 1) < NORM_TOLERANCE,
    'rule retrieval embeds the stored question with the same encoder')

  // Real prompt assembly sees all four structured parts exactly once.
  const assembled = await ctx.systemPrompt.assemble({})
  const promptText = textOfAssembled(assembled)
  assert.ok(/task\s*[:=]\s*diagnosis/i.test(promptText), 'assembled prompt names the active task')
  assert.ok(promptText.includes(instruction), 'assembled prompt carries the instruction')
  assert.ok(promptText.includes(patientInfo), 'assembled prompt carries patient information')
  assert.ok(/candidate/i.test(promptText) && promptText.includes('Chickenpox'),
    'assembled prompt carries the candidate choices')
  assert.ok(promptText.includes(caseAnswer), 'assembled prompt carries the retrieved case')
  assert.ok(promptText.includes(ruleMarker), 'assembled prompt carries the retrieved experience')
  assert.equal(countOccurrences(promptText, caseAnswer), 1, 'the case is injected once into one assembled prompt')
  assert.equal(countOccurrences(promptText, ruleMarker), 1, 'the rule is injected once into one assembled prompt')

  // Per-task switching: the examination base answers the examination query.
  memory.setContext({task: 'examination', query: examQuestion})
  const examination = memory.retrieve()
  assert.ok(entryFor(examination.cases, 'answer', examAnswer),
    'examination retrieval serves the examination case base')
  assert.ok(!entryFor(examination.cases, 'answer', caseAnswer),
    'examination retrieval must not leak diagnosis cases')

  // Query variation changes the similarity of the same stored case.
  memory.setContext({task: 'diagnosis', query: question})
  const exact = memory.retrieve()
  memory.setContext({task: 'diagnosis', query: 'cough fever dyspnea unrelatedcontrol'})
  const unrelated = memory.retrieve()
  const exactHit = entryFor(exact.cases, 'answer', caseAnswer)
  const unrelatedHit = entryFor(unrelated.cases, 'answer', caseAnswer)
  assert.ok(exactHit, 'exact query retrieves the stored case')
  if (unrelatedHit) {
    assert.ok(exactHit.score > unrelatedHit.score,
      'an unrelated question must score lower than the stored question')
  }

  // Top-n / top-k truncation and cosine descending order, with 6 cases and 7 rules.
  const base = 'treatment plan patient option'
  const caseWords = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot']
  const caseQuestions = []
  for (const word of caseWords) {
    const q = `${base} ${word}`
    caseQuestions.push(q)
    memory.recordSuccess('treatment', q, `TREATMENT-CASE-${word.toUpperCase()}-MARKER`)
  }
  const ruleWords = ['GOLF', 'HOTEL', 'INDIA', 'JULIET', 'KILO', 'LIMA', 'MIKE']
  const ruleQuestions = []
  for (const word of ruleWords) {
    const q = `${base} rule ${word.toLowerCase()}`
    ruleQuestions.push(q)
    memory.recordValidatedRule('treatment', `TREATMENT-RULE-${word}-MARKER`, q)
  }

  const lastCaseQuestion = caseQuestions[caseQuestions.length - 1]
  memory.setContext({task: 'treatment', query: lastCaseQuestion})
  const rankedCases = memory.retrieve().cases
  assert.ok(rankedCases.length >= 1 && rankedCases.length < caseWords.length,
    'case retrieval truncates the six stored cases to the configured top-n')
  assert.equal(rankedCases[0].entry.answer, 'TREATMENT-CASE-FOXTROT-MARKER',
    'the exact-match treatment case ranks first')
  for (let i = 1; i < rankedCases.length; i += 1) {
    assert.ok(rankedCases[i - 1].score >= rankedCases[i].score,
      'retrieved cases are ordered by descending cosine similarity')
  }

  const lastRuleQuestion = ruleQuestions[ruleQuestions.length - 1]
  memory.setContext({task: 'treatment', query: lastRuleQuestion})
  const rankedRules = memory.retrieve().rules
  assert.ok(rankedRules.length >= 1 && rankedRules.length < ruleWords.length,
    'rule retrieval truncates the seven stored rules to the configured top-k')
  assert.equal(rankedRules[0].entry.rule, 'TREATMENT-RULE-MIKE-MARKER',
    'the exact-match treatment rule ranks first')
  for (let i = 1; i < rankedRules.length; i += 1) {
    assert.ok(rankedRules[i - 1].score >= rankedRules[i].score,
      'retrieved rules are ordered by descending cosine similarity')
  }

  // Determinism: the same query returns the same order twice.
  const deterministic = memory.retrieve().rules.map((hit) => hit.entry.rule)
  const repeated = memory.retrieve().rules.map((hit) => hit.entry.rule)
  assert.deepEqual(repeated, deterministic, 'deterministic encoder yields a stable ranking')

  // Boundaries: empty query retrieves nothing; invalid task and empty fields are rejected.
  const emptyQuery = memory.retrieve('')
  assert.equal(emptyQuery.cases.length, 0, 'an empty question must not retrieve cases')
  assert.equal(emptyQuery.rules.length, 0, 'an empty question must not retrieve rules')
  assert.throws(() => memory.setContext({task: 'not-a-task'}), Error, 'an unknown task must be rejected')
  assert.throws(() => memory.recordSuccess('diagnosis', 'valid question', '   '), Error, 'an empty case answer must be rejected')
  assert.throws(() => memory.recordValidatedRule('diagnosis', '', 'valid question'), Error, 'an empty reflected rule must be rejected')
}

/** Data: integration markers. Algorithm: two real Agent turns with deterministic model responses. */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory', 'entry must run in the contextMemory role')
  assert.ok(entryId, 'entry id supplied by the host')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')

  const memory = memoryService(ctx, assert)

  const question = 'vesicular rash blister pain integquery'
  const caseAnswer = 'INTEGRATION-CASE-ANSWER-HERPES-ZOSTER-MARKER'
  const ruleMarker = 'INTEGRATION-VALIDATED-RULE-AGE-OVER-50-MARKER'
  const instruction = 'INTEGRATION-INSTRUCTION-DERMATOLOGY-MARKER'
  const patientInfo = 'INTEGRATION-PATIENT-55-MALE-MARKER'
  const candidate = 'INTEGRATION-CANDIDATE-HERPES-ZOSTER-MARKER'

  // Turn 1: the mechanism is populated with a case and a validated rule and the
  // task input points at them; the real system prompt must carry them.
  const primary = await runTask({
    prompt: '请依据已有病例与经验给出本次诊断。',
    responses: ['诊断：Herpes Zoster。'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string', 'runTask provides a real Agent')
      memory.recordSuccess('diagnosis', question, caseAnswer)
      memory.recordValidatedRule('diagnosis', ruleMarker, question)
      memory.setContext({
        task: 'diagnosis',
        query: question,
        instruction,
        patientInfo,
        candidates: [candidate],
      })
    },
    async after(agent, {requests, events}) {
      assert.ok(requests.length >= 1, 'the real Agent turn made a model request')
      const systemText = systemMessageText(requests[0].messages)
      assert.ok(systemText.includes(instruction),
        'the mechanism instruction reaches the leading system-role message')
      assert.ok(systemText.includes(patientInfo),
        'the mechanism patient information reaches the leading system-role message')
      assert.ok(systemText.includes(candidate),
        'the mechanism candidate choices reach the leading system-role message')
      assert.ok(systemText.includes(caseAnswer),
        'the retrieved case reaches the leading system-role message')
      assert.ok(systemText.includes(ruleMarker),
        'the retrieved experience reaches the leading system-role message')
      assert.equal(countOccurrences(systemText, caseAnswer), 1,
        'the case is injected once in one request body, not duplicated')
      assert.equal(countOccurrences(systemText, ruleMarker), 1,
        'the rule is injected once in one request body, not duplicated')
      assert.ok(events.some((event) => event.type === 'turn/start') && events.some((event) => event.type === 'turn/end'),
        'the memory context was delivered inside a complete real Agent turn')

      // Independent mechanism state and real assembler agree with the request.
      assert.ok(memory.retrieve().cases.some((hit) => hit.entry.answer === caseAnswer),
        'the successful decision is present in the real case base')
      assert.ok(memory.retrieve().rules.some((hit) => hit.entry.rule === ruleMarker),
        'the validated rule is present in the real experience base')
      const assembledText = textOfAssembled(await ctx.systemPrompt.assemble({}))
      assert.ok(assembledText.includes(caseAnswer) && assembledText.includes(ruleMarker),
        'the real systemPrompt assembly carries the same retrieved memory')
    },
  })
  assert.ok(primary.requests.length >= 1, 'primary integration turn produced requests')

  // Turn 2 (control): same stored memory, empty current question -> retrieval
  // stops, while the changed task instruction still reaches the model.
  const controlInstruction = 'INTEGRATION-CONTROL-INSTRUCTION-MARKER'
  const controlPatient = 'INTEGRATION-CONTROL-PATIENT-MARKER'
  await runTask({
    prompt: '当前问题为空时再给一次诊断。',
    responses: ['已按无检索上下文处理。'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string', 'runTask provides a real Agent')
      memory.setContext({task: 'diagnosis', query: '', instruction: controlInstruction, patientInfo: controlPatient, candidates: []})
    },
    after(agent, {requests, events}) {
      assert.ok(requests.length >= 1, 'the control turn made a model request')
      const systemText = systemMessageText(requests[0].messages)
      assert.ok(systemText.includes(controlInstruction),
        'the changed task input reaches the model in the control turn')
      assert.ok(systemText.includes(controlPatient),
        'the changed patient information reaches the model in the control turn')
      assert.ok(!systemText.includes(caseAnswer),
        'an empty current question must not inject stored cases into the control turn')
      assert.ok(!systemText.includes(ruleMarker),
        'an empty current question must not inject stored experience into the control turn')
      assert.ok(events.some((event) => event.type === 'turn/start') && events.some((event) => event.type === 'turn/end'),
        'the control turn is a complete real Agent turn')
    },
  })

  // The case base itself is untouched by the empty-query control.
  assert.ok(memory.retrieve(question).cases.some((hit) => hit.entry.answer === caseAnswer),
    'the memoized case survives an empty-query turn')
}