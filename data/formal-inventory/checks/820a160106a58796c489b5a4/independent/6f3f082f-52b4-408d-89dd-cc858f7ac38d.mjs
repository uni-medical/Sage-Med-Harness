// LOCKED: false
/** 独立验收：真实 DSH Profile 中的 MA-RAG 编排服务与 prompt state 接线。 */

const SECTION = 'marag-orchestrator/state'

/** 只读取所选请求 messages[].content 中的文本块，不扫描来源元数据。 */
function messageText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  let text = ''
  for (const message of messages) {
    const content = message?.content
    if (typeof content === 'string') {
      text += content + '\n'
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') text += block.text + '\n'
    }
  }
  return text
}

function countOccurrences(haystack, needle) {
  let count = 0, index = 0
  for (;;) {
    const found = haystack.indexOf(needle, index)
    if (found < 0) return count
    count += 1
    index = found + needle.length
  }
}

/** 数据：真实宿主服务；算法：用两次不同输入核对提前终止、检索合并、排序、多数投票与 prompt state。 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration')
  assert.equal(typeof entryId, 'string')
  assert.ok(entryId.startsWith('dsh-plugin:user/added/'), 'expected a real Entry identity, got ' + entryId)

  const orchestrator = ctx.maragOrchestrator
  assert.ok(orchestrator, 'plugin must provide maragOrchestrator on the real host ctx')
  assert.equal(typeof orchestrator.run, 'function', 'orchestrator.run must be callable')
  for (const key of ['maxRounds', 'candidateCount', 'queryCount']) {
    assert.ok(Number.isInteger(orchestrator.defaults?.[key]) && orchestrator.defaults[key] >= 1, key + ' default must be a positive integer')
  }
  assert.equal(typeof ctx.agents?.create, 'function', 'native Agent factory must remain available')
  assert.equal(typeof ctx.agents?.resume, 'function', 'native Agent resume must remain available')

  const initial = await ctx.systemPrompt.assemble({})
  const initialSections = initial.sections.filter((s) => s.name === SECTION)
  assert.equal(initialSections.length, 1, 'state section must be registered exactly once')
  assert.equal(initialSections[0].text, 'marag-orchestrator: rounds=0 stopReason=running documents=0 history=0')

  const solverInputs = []
  const retrievalCalls = []
  const run1 = await orchestrator.run({
    instruction: 'Answer the medical question.',
    query: 'Which pharyngeal arch gives rise to the recurrent laryngeal nerve?',
    maxRounds: 4,
    candidateCount: 2,
    queryCount: 2,
    solver: async ({round, documents, history}) => {
      solverInputs.push({
        round,
        documentIds: documents.map((d) => d.id),
        history: history.map((h) => h.candidate),
      })
      return round === 1 ? ['arch 4', 'arch 6'] : ['arch 6', 'arch 6']
    },
    conflictQueries: async ({candidates, round}) => {
      assert.equal(round, 1)
      assert.deepEqual(candidates, ['arch 4', 'arch 6'])
      return ['rln query 1', 'rln query 2', 'rln query 3']
    },
    retriever: async (queryText) => {
      retrievalCalls.push(queryText)
      return queryText.endsWith('1')
        ? [{id: 'doc-1'}, {id: 'doc-2'}]
        : [{id: 'doc-2'}, {id: 'doc-3'}]
    },
    scorer: async (candidate) => (candidate === 'arch 6' ? 2 : 1),
    documentKey: (doc) => doc.id,
  })

  assert.equal(run1.stopReason, 'consensus')
  assert.equal(run1.rounds, 2)
  assert.equal(run1.answer, 'arch 6')
  assert.deepEqual(retrievalCalls, ['rln query 1', 'rln query 2'], 'queryCount must cap conflict queries before retrieval')
  assert.deepEqual(run1.documents.map((d) => d.id), ['doc-1', 'doc-2', 'doc-3'], 'documents must merge and dedupe by key')
  assert.equal(run1.history.length, 2)
  assert.deepEqual(run1.history.map((h) => [h.candidate, h.score]), [['arch 6', 2], ['arch 4', 1]], 'history must rank descending')
  assert.deepEqual(solverInputs, [
    {round: 1, documentIds: [], history: []},
    {round: 2, documentIds: ['doc-1', 'doc-2', 'doc-3'], history: ['arch 6', 'arch 4']},
  ], 'next-round solver must receive the evolved state')

  const afterRun1 = await ctx.systemPrompt.assemble({})
  const run1Sections = afterRun1.sections.filter((s) => s.name === SECTION)
  assert.equal(run1Sections.length, 1)
  assert.equal(run1Sections[0].text, 'marag-orchestrator: rounds=2 stopReason=consensus documents=3 history=2 answer=arch 6')

  const run2 = await orchestrator.run({
    instruction: 'Answer the medical question.',
    query: 'Select the single best option.',
    maxRounds: 1,
    candidateCount: 3,
    queryCount: 1,
    solver: async () => ['B', 'A', 'B'],
    conflictQueries: async () => ['dispute query'],
    retriever: async (queryText) => {
      assert.equal(queryText, 'dispute query')
      return [{id: 'doc-x'}]
    },
    scorer: async (candidate) => (candidate === 'B' ? 3 : 1),
    documentKey: (doc) => doc.id,
  })
  assert.equal(run2.stopReason, 'max-rounds')
  assert.equal(run2.rounds, 1)
  assert.equal(run2.answer, 'b')
  assert.deepEqual(run2.vote, {conclusion: 'b', counts: {b: 2, a: 1}, total: 3})
  assert.deepEqual(run2.documents.map((d) => d.id), ['doc-x'])
  assert.deepEqual(run2.history.map((h) => [h.candidate, h.score]), [['B', 3], ['B', 3], ['A', 1]])

  const afterRun2 = await ctx.systemPrompt.assemble({})
  const run2Sections = afterRun2.sections.filter((s) => s.name === SECTION)
  assert.equal(run2Sections.length, 1)
  assert.equal(run2Sections[0].text, 'marag-orchestrator: rounds=1 stopReason=max-rounds documents=1 history=3 answer=b')

  let earlyRetrievals = 0
  const run3 = await orchestrator.run({
    instruction: 'Answer the medical question.',
    query: 'Consensus input must stop after one round.',
    maxRounds: 4,
    candidateCount: 2,
    queryCount: 2,
    solver: async () => ['Alpha', ' alpha '],
    conflictQueries: async () => {
      throw new Error('conflict extraction must not run on consensus')
    },
    retriever: async () => {
      earlyRetrievals += 1
      return []
    },
    scorer: async () => 0,
  })
  assert.equal(run3.stopReason, 'consensus')
  assert.equal(run3.rounds, 1)
  assert.equal(run3.answer, 'alpha')
  assert.equal(earlyRetrievals, 0, 'consensus must skip retrieval')
  assert.deepEqual(run3.documents, [])

  const afterRun3 = await ctx.systemPrompt.assemble({})
  const run3Sections = afterRun3.sections.filter((s) => s.name === SECTION)
  assert.equal(run3Sections.length, 1)
  assert.equal(run3Sections[0].text, 'marag-orchestrator: rounds=1 stopReason=consensus documents=0 history=0 answer=alpha')

  await assert.rejects(
    () => orchestrator.run({instruction: '', query: 'q', maxRounds: 1, candidateCount: 1, queryCount: 1, solver: async () => ['a'], conflictQueries: async () => [], retriever: async () => [], scorer: async () => 0}),
    TypeError,
    'empty instruction must be rejected',
  )
  await assert.rejects(
    () => orchestrator.run({instruction: 'I', query: 'q', maxRounds: 0, candidateCount: 1, queryCount: 1, solver: async () => ['a'], conflictQueries: async () => [], retriever: async () => [], scorer: async () => 0}),
    TypeError,
    'non-positive maxRounds must be rejected',
  )
  await assert.rejects(
    () => orchestrator.run({instruction: 'I', query: 'q', maxRounds: 1, candidateCount: 1, queryCount: 1, solver: async () => [], conflictQueries: async () => [], retriever: async () => [], scorer: async () => 0}),
    TypeError,
    'an empty candidate list must be rejected instead of voting',
  )
}

/** 数据：真实 Agent 与确定性响应；算法：由插件服务写入编排状态，再核对它真实进入模型请求正文。 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'orchestration')
  assert.equal(typeof entryId, 'string')
  assert.equal(typeof runTask, 'function')

  const orchestrator = ctx.maragOrchestrator
  assert.ok(orchestrator && typeof orchestrator.run === 'function', 'plugin service must be present in the integration Profile')
  const preassembled = await ctx.systemPrompt.assemble({})
  assert.equal(preassembled.sections.filter((s) => s.name === SECTION).length, 1, 'prompt section must be registered once')

  let liveAfterBefore = null
  const first = await runTask({
    prompt: 'Report the MA-RAG orchestration consensus visible in your context.',
    responses: ['The context reports a consensus answer of arch 6 after two rounds.'],
    before: async (agent) => {
      assert.equal(agent.session.id, agent.id, 'runTask must provide a session-backed native Agent')
      assert.equal(typeof agent.cancel, 'function', 'native Agent must keep its control interface')
      const result = await orchestrator.run({
        instruction: 'Answer the medical question.',
        query: 'Which pharyngeal arch gives rise to the recurrent laryngeal nerve?',
        maxRounds: 4,
        candidateCount: 2,
        queryCount: 2,
        solver: async ({round}) => (round === 1 ? ['arch 4', 'arch 6'] : ['arch 6', 'arch 6']),
        conflictQueries: async () => ['rln query 1', 'rln query 2'],
        retriever: async (queryText) => (queryText.endsWith('1')
          ? [{id: 'doc-1'}, {id: 'doc-2'}]
          : [{id: 'doc-2'}, {id: 'doc-3'}]),
        scorer: async (candidate) => (candidate === 'arch 6' ? 2 : 1),
        documentKey: (doc) => doc.id,
      })
      assert.equal(result.stopReason, 'consensus')
      assert.equal(result.rounds, 2)
      assert.equal(result.answer, 'arch 6')
      assert.deepEqual(result.documents.map((d) => d.id), ['doc-1', 'doc-2', 'doc-3'])
      assert.equal(result.history.length, 2)
      liveAfterBefore = orchestrator.getState()
      assert.equal(liveAfterBefore.rounds, 2)
      assert.equal(liveAfterBefore.stopReason, 'consensus')
      assert.equal(liveAfterBefore.documents.length, 3)
      assert.equal(liveAfterBefore.answer, 'arch 6')
    },
    after: async (agent, {requests, events}) => {
      assert.equal(requests.length, 1, 'a single deterministic text response must produce one model request')
      const text = messageText(requests[0])
      assert.equal(countOccurrences(text, 'marag-orchestrator:'), 1, 'the state must appear exactly once in one request body')
      assert.match(text, /marag-orchestrator: rounds=2 stopReason=consensus documents=3 history=2 answer=arch 6/, 'model-visible context must carry the live orchestration state')
      assert.ok(events.some((e) => e.type === 'turn/start'), 'the real Agent turn must start')
      assert.ok(events.some((e) => e.type === 'turn/end'), 'the real Agent turn must end')
      assert.equal(typeof agent.session.append, 'function')
    },
  })
  assert.ok(liveAfterBefore, 'before(agent) must have run the real orchestration service')
  assert.equal(first.requests.length, 1)

  const second = await runTask({
    prompt: 'Report the MA-RAG orchestration vote visible in your context.',
    responses: ['The context reports a max-rounds vote for option B.'],
    before: async () => {
      let retrievals = 0
      const result = await orchestrator.run({
        instruction: 'Answer the medical question.',
        query: 'Select the single best option.',
        maxRounds: 1,
        candidateCount: 3,
        queryCount: 1,
        solver: async () => ['B', 'A', 'B'],
        conflictQueries: async ({candidates}) => {
          assert.equal(candidates.length, 3)
          return ['dispute query']
        },
        retriever: async (queryText) => {
          retrievals += 1
          assert.equal(queryText, 'dispute query')
          return [{id: 'doc-x'}]
        },
        scorer: async (candidate) => (candidate === 'B' ? 3 : 1),
        documentKey: (doc) => doc.id,
      })
      assert.equal(retrievals, 1)
      assert.equal(result.stopReason, 'max-rounds')
      assert.equal(result.rounds, 1)
      assert.equal(result.answer, 'b')
      assert.deepEqual(result.vote, {conclusion: 'b', counts: {b: 2, a: 1}, total: 3})
      assert.deepEqual(result.documents.map((d) => d.id), ['doc-x'])
      assert.deepEqual(result.history.map((h) => [h.candidate, h.score]), [['B', 3], ['B', 3], ['A', 1]])
      assert.equal(orchestrator.getState().answer, 'b')
    },
    after: async (agent, {requests, events}) => {
      assert.equal(requests.length, 1)
      const text = messageText(requests[0])
      assert.equal(countOccurrences(text, 'marag-orchestrator:'), 1, 'the newer state must not duplicate the older one in one request body')
      assert.match(text, /marag-orchestrator: rounds=1 stopReason=max-rounds documents=1 history=3 answer=b/, 'the newer orchestration state must replace the older state')
      assert.doesNotMatch(text, /marag-orchestrator: rounds=2 stopReason=consensus/, 'the previous state must not leak into the new task')
      assert.doesNotMatch(text, /answer=arch 6/, 'the previous answer must not leak into the new task')
      assert.ok(events.some((e) => e.type === 'turn/start'))
      assert.ok(events.some((e) => e.type === 'turn/end'))
    },
  })

  assert.equal(second.requests.length, 1)
  assert.equal(second.events.filter((e) => e.type === 'turn/end').length, 1, 'one real turn must end per deterministic task')
}