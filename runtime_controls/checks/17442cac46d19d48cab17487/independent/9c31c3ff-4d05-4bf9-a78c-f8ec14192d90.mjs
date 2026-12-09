// LOCKED: false
/**
 * Independent acceptance for the MedSkillAudit rubric context manager.
 *
 * Paper basis: MedSkillAudit (skill-auditor@1.0) scores each skill with a two-layer
 * dynamic rubric (Layer-1 generic 40 points, Layer-2 category rubric 60 points),
 * gives categories 2 (Protocol Design) and 3 (Data Analysis) Scene Override
 * sections that neutralise the shared rubric's human-operated-software assumptions
 * (hard stops are correct defence, no fuzzy auto-correction reward, machine
 * parseable error codes required in agent-first modes), and adds an execution-mode
 * awareness note for category 5 (Other) in agent-first contexts. Each audit emits a
 * structured record so quality state stays traceable.
 *
 * What this file verifies against the real, already-installed plugin:
 *  1. the rubric context is composed from the declared category + execution mode and
 *     rendered into the real system prompt (section provider), not a static string;
 *  2. the prompt text changes with the real service state and carries exactly the
 *     category-specific overrides / mode note the paper requires (and nothing else);
 *  3. the append-only structured audit history is surfaced as real model context and
 *     survives context switches;
 *  4. rejected mutations (unknown category/mode, non-object audit record) leave the
 *     injected context untouched;
 *  5. in a real Agent turn the composed rubric and the latest audit record are visible
 *     in the model request, change with real state changes, and are not duplicated.
 */
const SERVICE = 'medskill-rubric-context/rubric'
const SECTION = 'medskill-rubric-context/rubric'
const CONTEXT = 'medskill-rubric-context/audit-history'

const CATEGORIES = [
  {key: 'evidence-insight', id: 1, label: 'Evidence Insight', overrides: 0, specialized: ['search-strategy-rigor', 'appraisal-synthesis']},
  {key: 'protocol-design', id: 2, label: 'Protocol Design', overrides: 3, specialized: ['design-soundness', 'statistical-planning']},
  {key: 'data-analysis', id: 3, label: 'Data Analysis', overrides: 3, specialized: ['code-executability', 'analytical-validity']},
  {key: 'academic-writing', id: 4, label: 'Academic Writing', overrides: 0, specialized: ['terminology-precision', 'section-completeness']},
  {key: 'other', id: 5, label: 'Other', overrides: 0, specialized: ['task-completion', 'capability-specification']},
]
const BASE_DIMENSIONS = ['functional-correctness', 'reliability', 'efficiency', 'scope-adherence']
const OVERRIDE_KEYS = ['fault-tolerance', 'forgiveness', 'recoverability']
const MODES = ['A', 'B', 'D']

// The two override categories must carry the paper's three corrections with wording
// specific to the scientific-computing scene, and must not share each other's text.
const OVERRIDE_EVIDENCE = {
  'protocol-design': ['Hard stops on invalid inputs are correct defensive behavior', 'fuzzy auto-correction', 'machine-parseable error codes'],
  'data-analysis': ['Halting at the source of a malformed sample ID', 'fuzzy-matching of parameter inputs', 'machine-parseable error codes'],
}

function agentFirst(mode) {
  return mode === 'B' || mode === 'D'
}

function awarenessExpected(category, mode) {
  return category === 'other' && agentFirst(mode)
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function messageText(message) {
  return message && typeof message === 'object' ? contentText(message.content) : ''
}

function requestText(request) {
  const parts = []
  for (const message of (request && Array.isArray(request.messages) ? request.messages : [])) {
    const text = messageText(message)
    if (text) parts.push(text)
  }
  return parts.join('\n')
}

function countIn(text, needle) {
  let count = 0, index = 0
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1
    index += needle.length
  }
  return count
}

function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, 'the rubric context service ' + SERVICE + ' must be registered by the installed plugin (a missing service means the plugin failed to load or lost its public entry point)')
  for (const method of ['setContext', 'getContext', 'recordAudit', 'history']) {
    assert.equal(typeof service[method], method === 'history' ? 'object' : 'function', 'rubric service must expose a real ' + method)
  }
  for (const method of ['append', 'list', 'latest', 'size']) {
    assert.equal(typeof service.history[method], 'function', 'audit history must expose ' + method)
  }
  return service
}

async function assembledText(ctx) {
  const assembled = await ctx.systemPrompt.assemble({})
  return assembled
}

function sectionText(assembled, assert) {
  const section = assembled.sections.find((entry) => entry.name === SECTION)
  assert.ok(section, 'the installed plugin must register the rubric prompt section ' + SECTION)
  assert.equal(typeof section.text, 'string', 'the rubric section text must be a real string')
  return section.text
}

function auditContextText(assembled, assert) {
  const context = assembled.contexts.find((entry) => entry.name === CONTEXT)
  assert.ok(context, 'the installed plugin must register the audit-history prompt context ' + CONTEXT)
  assert.equal(typeof context.text, 'string', 'the audit-history context text must be a real string')
  return context.text
}

function verifyComposition(service, text, category, mode, assert) {
  const expected = CATEGORIES.find((entry) => entry.key === category)
  const context = service.getContext()
  assert.equal(context.category, category, 'service must return the requested category')
  assert.equal(context.categoryId, expected.id, 'category id must follow the paper category numbering')
  assert.equal(context.executionMode, mode, 'service must return the requested execution mode')
  assert.equal(context.base.length, 4, 'Layer-1 must carry the four generic dimensions')
  assert.equal(context.baseTotal, 40, 'Layer-1 rubric must total 40 points')
  assert.equal(context.specialized.length, 2, 'Layer-2 must carry the two category dimensions')
  assert.equal(context.specializedTotal, 60, 'Layer-2 rubric must total 60 points')
  assert.equal(context.totalPoints, 100, 'composed rubric must total 100 points')
  for (const dimension of context.base) {
    assert.equal(dimension.points, 10, 'each Layer-1 dimension must be worth 10 points: ' + dimension.key)
    assert.ok(BASE_DIMENSIONS.includes(dimension.key), 'unexpected Layer-1 dimension: ' + dimension.key)
  }
  for (const dimension of context.specialized) {
    assert.equal(dimension.points, 30, 'each Layer-2 dimension must be worth 30 points: ' + dimension.key)
  }
  assert.equal(context.agentFirst, agentFirst(mode), 'agent-first must follow modes B and D only')
  assert.equal(context.overrides.length, expected.overrides, 'Scene Override count must follow the paper: ' + category)

  // Rendered prompt text must carry the two layers, the category, the mode, and the
  // category's own specialized dimensions.
  assert.ok(text.includes('Layer-1 shared base rubric (40 points)'), 'assembled rubric must show the Layer-1 total')
  assert.ok(text.includes('Layer-2 category rubric (60 points)'), 'assembled rubric must show the Layer-2 total')
  assert.ok(text.includes(expected.label), 'assembled rubric must name the active category')
  assert.ok(text.includes('Category ' + expected.id), 'assembled rubric must carry the category number')
  assert.ok(text.includes('Mode ' + mode), 'assembled rubric must carry the execution mode')
  for (const key of expected.specialized) {
    assert.ok(text.includes('[' + key + '] (30 pts)'), 'assembled rubric must list the specialized dimension ' + key)
  }
  assert.ok(text.includes('[reliability] (10 pts)'), 'assembled rubric must still list the shared reliability dimension')

  const overridePresent = text.includes('Scene Override')
  assert.equal(overridePresent, expected.overrides > 0, 'Scene Override section must appear exactly for categories 2 and 3: ' + category)
  if (expected.overrides > 0) {
    for (const key of OVERRIDE_KEYS) {
      assert.ok(text.includes('-> ' + key), 'Scene Override must map a base criterion onto ' + key)
      assert.equal(countIn(text, '-> ' + key), 1, 'each Scene Override must be stated once: ' + key)
    }
    for (const evidence of OVERRIDE_EVIDENCE[category]) {
      assert.ok(text.includes(evidence), 'Scene Override must carry the paper correction: ' + evidence)
    }
    assert.ok(text.includes('supersedes the named base criteria'), 'Scene Override must declare that it supersedes the base criteria')
    for (const override of context.overrides) {
      assert.equal(override.baseCriterion, 'reliability', 'overrides target the shared reliability criterion')
    }
    for (const other of Object.keys(OVERRIDE_EVIDENCE)) {
      if (other === category) continue
      for (const evidence of OVERRIDE_EVIDENCE[other]) {
        if (evidence === 'machine-parseable error codes') continue
        assert.ok(!text.includes(evidence), 'category ' + category + ' must not inherit ' + other + ' override wording')
      }
    }
  }
  const awarenessPresent = text.includes('Execution Mode Awareness')
  assert.equal(awarenessPresent, awarenessExpected(category, mode), 'Execution Mode Awareness must appear only for category 5 in agent-first modes')
  assert.equal(context.notes.length, awarenessExpected(category, mode) ? 1 : 0, 'notes must follow the execution-mode awareness rule')
}

export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  // The host supplies the entry identity and harness role; assert them only when the
  // real host actually provides them, and never depend on them for the mechanism check.
  if (role !== undefined) assert.equal(role, 'contextMemory', 'this entry is a contextMemory role plugin')
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:user/added/'), 'entry id must be a generated user plugin id')
  const service = requireService(ctx, assert)

  // 1. Default composition (Other / Mode A) and the empty audit history.
  const initial = await assembledText(ctx)
  const initialText = sectionText(initial, assert)
  const initialAudit = auditContextText(initial, assert)
  const defaultContext = service.getContext()
  assert.equal(defaultContext.category, 'other', 'default category must be Other')
  assert.equal(defaultContext.executionMode, 'A', 'default execution mode must be prompt-only')
  assert.equal(defaultContext.overrides.length, 0, 'default non-scientific category must carry no overrides')
  assert.equal(defaultContext.notes.length, 0, 'Mode A must not carry the execution-mode note')
  assert.ok(!initialText.includes('Scene Override'), 'default prompt must not render scene overrides')
  assert.ok(!initialText.includes('Execution Mode Awareness'), 'Mode A prompt must not render the execution-mode note')
  assert.ok(initialAudit.includes('No prior audit records'), 'empty history must render its explicit empty state')

  // 2. Full category x execution-mode matrix through the real service and the real
  //    prompt assembly: text must follow the declared composition, not a static string.
  const combos = [
    ['evidence-insight', 'A'], ['protocol-design', 'A'], ['data-analysis', 'A'], ['academic-writing', 'A'], ['other', 'A'],
    ['protocol-design', 'B'], ['data-analysis', 'D'], ['evidence-insight', 'B'], ['other', 'B'], ['other', 'D'], ['academic-writing', 'D'],
  ]
  let previous = initialText
  for (const [category, mode] of combos) {
    const returned = service.setContext(category, mode)
    assert.equal(returned.category, category, 'setContext must return the new context')
    const text = sectionText(await assembledText(ctx), assert)
    verifyComposition(service, text, category, mode, assert)
    assert.notEqual(text, previous, 'assembled rubric must change with the real context state: ' + category + '/' + mode)
    assert.ok(text.includes('Scene Override') === (category === 'protocol-design' || category === 'data-analysis'), 'override marker must be exclusive to categories 2 and 3')
    previous = text
  }

  // 3. Structured, append-only audit history surfaced as model context.
  const record = {
    skillId: 'S-PD-77',
    category: 'protocol-design',
    executionMode: 'B',
    staticScore: 80,
    dynamicMean: 79,
    finalScore: 79.4,
    disposition: 'Limited Release',
    dimensions: {
      'functional-correctness': 9, reliability: 8, efficiency: 7, 'scope-adherence': 9,
      'design-soundness': 27, 'statistical-planning': 25,
    },
    vetoEvidence: [{gate: 'M3', dimension: 'statistical-planning', verdict: 'PASS', evidence: 'pre-registered analysis plan'}],
  }
  const stored = service.recordAudit(record)
  assert.equal(stored.skillId, 'S-PD-77', 'recordAudit must keep the caller fields')
  assert.ok(typeof stored.id === 'string' && stored.id.length > 0, 'each audit record needs a stable id')
  assert.ok(!Number.isNaN(Date.parse(stored.recordedAt)), 'each audit record needs a parseable timestamp')
  assert.equal(service.history.size(), 1, 'history must count the appended record')
  const afterFirst = await assembledText(ctx)
  const firstAuditText = auditContextText(afterFirst, assert)
  assert.ok(firstAuditText.includes('S-PD-77'), 'audit record must reach the model context')
  assert.ok(firstAuditText.includes('vetoEvidence'), 'audit context must carry the veto evidence')
  assert.ok(firstAuditText.includes('"finalScore":79.4'), 'audit context must carry the structured final score')
  assert.ok(firstAuditText.includes('"disposition":"Limited Release"'), 'audit context must carry the disposition')
  assert.ok(firstAuditText.includes('statistical-planning'), 'audit context must carry per-dimension scores')

  service.recordAudit({skillId: 'S-OT-42', category: 'other', executionMode: 'B', finalScore: 71.2, disposition: 'Beta Only', vetoEvidence: []})
  assert.equal(service.history.size(), 2, 'history must stay append-only')
  const listed = service.history.list()
  assert.deepEqual(listed.map((entry) => entry.skillId), ['S-PD-77', 'S-OT-42'], 'history order must follow insertion')
  assert.equal(service.history.latest().skillId, 'S-OT-42', 'latest() must return the newest record')
  const roundTrip = JSON.parse(JSON.stringify(listed))
  assert.deepEqual(roundTrip, listed, 'audit history must be lossless JSON')
  const afterSecond = await assembledText(ctx)
  const secondAuditText = auditContextText(afterSecond, assert)
  assert.ok(secondAuditText.includes('S-OT-42'), 'model context must show the newest audit record')
  assert.ok(!secondAuditText.includes('S-PD-77'), 'model context must show the latest record, not stale history')

  // 4. The audit context is independent of the rubric category: switching the
  //    category must not erase the traceable quality state.
  service.setContext('academic-writing', 'A')
  const switched = await assembledText(ctx)
  const switchedAudit = auditContextText(switched, assert)
  assert.ok(switchedAudit.includes('S-OT-42'), 'audit history must survive a rubric context switch')
  assert.ok(!sectionText(switched, assert).includes('Scene Override'), 'academic writing must not render overrides')

  // 5. Rejected mutations leave the injected prompt untouched, and a malformed audit
  //    record is refused instead of being stored.
  const stableCategory = service.getContext().category
  const stableMode = service.getContext().executionMode
  const stableText = sectionText(await assembledText(ctx), assert)
  assert.throws(() => service.setContext('not-a-category', 'A'), RangeError, 'unknown category must be refused')
  assert.throws(() => service.setContext('other', 'Z'), RangeError, 'unknown execution mode must be refused')
  assert.throws(() => service.recordAudit(null), TypeError, 'a non-object audit record must be refused')
  assert.equal(service.getContext().category, stableCategory, 'a refused mutation must not change the category')
  assert.equal(service.getContext().executionMode, stableMode, 'a refused mutation must not change the mode')
  assert.equal(service.history.size(), 2, 'a refused audit record must not be stored')
  assert.equal(sectionText(await assembledText(ctx), assert), stableText, 'a refused mutation must not change the injected prompt')

  // 6. Category/mode normalisation is a real service behaviour, not a prompt trick.
  service.setContext('  Data-Analysis ', ' b ')
  assert.equal(service.getContext().category, 'data-analysis', 'category must be normalised')
  assert.equal(service.getContext().executionMode, 'B', 'execution mode must be normalised')
  assert.ok(sectionText(await assembledText(ctx), assert).includes('Halting at the source of a malformed sample ID'), 'normalised agent-first data analysis must render its own override')

  return {ok: true, entryId, role}
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask} = {}) {
  if (role !== undefined) assert.equal(role, 'contextMemory', 'this entry is a contextMemory role plugin')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real Agent task runner (the host must drive a real Agent turn)')
  const service = requireService(ctx, assert)
  const observed = []

  // Phase 1: Protocol Design / Mode B driven through a real Agent turn.
  await runTask({
    prompt: '审计 Protocol Design 技能 S-PD-77（Mode B）：按 rubric 完成逐维评分并给出处置。',
    responses: ['已按 Protocol Design rubric 完成逐维评分，Scene Override 生效，处置为 Limited Release。'],
    before: async (agent) => {
      assert.equal(typeof agent.id, 'string', 'the task must expose a real Agent identity')
      const returned = service.setContext('protocol-design', 'B')
      assert.equal(returned.category, 'protocol-design', 'the real service must accept the protocol-design context')
      assert.equal(service.getContext().executionMode, 'B', 'the real service must accept Mode B')
      const stored = service.recordAudit({
        skillId: 'S-PD-77', category: 'protocol-design', executionMode: 'B',
        staticScore: 80, dynamicMean: 79, finalScore: 79.4, disposition: 'Limited Release',
        dimensions: {reliability: 8, 'design-soundness': 27, 'statistical-planning': 25},
        vetoEvidence: [{gate: 'M3', dimension: 'statistical-planning', verdict: 'PASS', evidence: 'pre-registered analysis plan'}],
      })
      assert.equal(stored.skillId, 'S-PD-77', 'the audit record must be stored before the turn')
      const assembled = await ctx.systemPrompt.assemble({})
      const text = sectionText(assembled, assert)
      assert.ok(text.includes('Scene Override'), 'the live prompt must carry the protocol-design overrides before the model call')
      observed.push(text)
    },
    after: async (agent, {requests, events}) => {
      assert.ok(requests.length >= 1, 'the task must issue at least one real model request')
      const request = requests[requests.length - 1]
      const messages = request.messages
      const system = messages.find((message) => message && message.role === 'system' && message.source && message.source.kind === 'system-prompt')
      assert.ok(system, 'the request must carry the real system prompt message')
      assert.ok(messageText(system).includes('Scene Override'), 'the model must receive the scene overrides for protocol-design')
      assert.ok(messageText(system).includes('Hard stops on invalid inputs are correct defensive behavior'), 'the model must receive the hard-stop correction')
      assert.ok(messageText(system).includes('machine-parseable error codes'), 'the model must receive the machine-parseable error-code requirement')
      assert.equal(countIn(requestText(request), 'Layer-1 shared base rubric'), 1, 'the rubric must be injected exactly once per request')

      const runtime = messages.find((message) => message && message.source && message.source.kind === 'runtime-context')
      assert.ok(runtime, 'the audit history must be materialised as real runtime context')
      assert.equal(runtime.source.form, 'snapshot', 'the audit context must be a host snapshot')
      assert.ok(Array.isArray(runtime.source.sections) && runtime.source.sections.some((entry) => entry.name === CONTEXT), 'the snapshot must name the audit-history contributor')
      assert.ok(messageText(runtime).includes('S-PD-77'), 'the model request must show the stored audit record')
      assert.ok(events.some((event) => event.type === 'request/header'), 'the turn must carry a native request header')

      // The agent really ran with this context: the deterministic answer echoes the
      // protocol-design rubric it was given, and the turn completed.
      assert.ok(events.some((event) => event.type === 'turn/start') && events.some((event) => event.type === 'turn/end'), 'the task must complete a real turn')
    },
  })

  // Phase 2: a different real state (Other / Mode B) must produce a different
  // model-visible composition, and the audit history must persist across turns.
  await runTask({
    prompt: '审计 Other 类技能 S-OT-42（Mode B）：说明执行模式对判据的影响。',
    responses: ['Other 类在 agent-first 模式下按 Execution Mode Awareness 评估，处置为 Beta Only。'],
    before: async (agent) => {
      assert.equal(typeof agent.id, 'string')
      const persisted = await ctx.systemPrompt.assemble({})
      assert.ok(auditContextText(persisted, assert).includes('S-PD-77'), 'the previous turn\u2019s audit record must persist in the real profile')
      service.setContext('other', 'B')
      assert.equal(service.getContext().category, 'other', 'the service must switch to the Other category')
      assert.equal(service.getContext().agentFirst, true, 'Mode B must be agent-first')
      service.recordAudit({skillId: 'S-OT-42', category: 'other', executionMode: 'B', finalScore: 71.2, disposition: 'Beta Only', vetoEvidence: []})
      assert.equal(service.history.latest().skillId, 'S-OT-42', 'the second audit record must become the latest')
      const assembled = await ctx.systemPrompt.assemble({})
      const text = sectionText(assembled, assert)
      assert.ok(text.includes('Execution Mode Awareness'), 'the live prompt must carry the execution-mode note for Other/Mode B')
      assert.ok(!text.includes('Scene Override'), 'Other must not render scene overrides')
      assert.ok(auditContextText(assembled, assert).includes('S-OT-42'), 'the live prompt must carry the newest audit record')
      observed.push(text)
    },
    after: async (agent, {requests, events}) => {
      const request = requests[requests.length - 1]
      const text = requestText(request)
      assert.ok(text.includes('Execution Mode Awareness'), 'the model must receive the execution-mode awareness note for Other/Mode B')
      assert.ok(!text.includes('Scene Override'), 'the model must not receive scene overrides for Other')
      assert.ok(text.includes('S-OT-42'), 'the model request must show the newest audit record')
      assert.ok(!text.includes('S-PD-77'), 'the model request must show the newest record only, not stale history')
      assert.ok(events.some((event) => event.type === 'request/header'), 'the second turn must carry a native request header')
    },
  })

  // Phase 3: a refused mutation inside a live turn must not corrupt the injected
  // context, and the failure feedback must be real (the service rejects, the prompt
  // stays stable, the agent still completes).
  let failedMutation = false
  await runTask({
    prompt: '复核当前 rubric 上下文类别与最近一次审计记录标识。',
    responses: ['当前为 Other / Mode B，最近记录 S-OT-42。'],
    before: async (agent) => {
      assert.equal(typeof agent.id, 'string')
      const beforeText = sectionText(await ctx.systemPrompt.assemble({}), assert)
      assert.throws(() => service.setContext('nope', 'A'), RangeError, 'an unknown category must be refused in a live profile')
      assert.throws(() => service.setContext('other', 'Q'), RangeError, 'an unknown execution mode must be refused in a live profile')
      failedMutation = true
      assert.equal(service.getContext().category, 'other', 'the refused mutation must not change the category')
      assert.equal(service.getContext().executionMode, 'B', 'the refused mutation must not change the mode')
      const afterText = sectionText(await ctx.systemPrompt.assemble({}), assert)
      assert.equal(afterText, beforeText, 'the refused mutation must not change the injected rubric')
    },
    after: async (agent, {requests}) => {
      assert.equal(failedMutation, true, 'the refused mutation path must actually run')
      const text = requestText(requests[requests.length - 1])
      assert.ok(text.includes('Execution Mode Awareness'), 'the stable prompt must still carry the execution-mode note after a refused mutation')
      assert.ok(!text.includes('Scene Override'), 'a refused mutation must not leak scene overrides')
      assert.ok(text.includes('S-OT-42'), 'the audit context must stay intact after a refused mutation')
      assert.equal(countIn(text, 'Layer-1 shared base rubric'), 1, 'a refused mutation must not duplicate the rubric in the request')
    },
  })

  return {ok: true, entryId, role, turns: 3, observations: observed.length}
}

