// LOCKED: false
// 独立验收：Robin 评价反馈机制（evaluationFeedback 扩展服务）。
// 直接调用真实宿主注册的 robinEvalService，并在一个全新真实 DSH Profile 用 runTask 驱动真实 Agent 回合。
// 不导入插件实现、不复用 tests.mjs、不构造 fake ctx；不把旧模块文件名当作真实工具参数
// （冻结后的检查模块以 UUID 路径保存，重复签名必须由本次实际传入的绝对路径计算）。
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SERVICE = 'robinEvalService'
const SELF = fileURLToPath(import.meta.url)
// 确定不存在的探测路径：用于真实失败结果，必须在运行前确认不存在。
const MISSING = `${SELF}.absent-probe`
const METHOD_NAMES = [
  'rankCandidates',
  'planTournament',
  'consensus',
  'buildJudgePrompt',
  'judgeAgreement',
  'recordExperimentalFeedback',
  'getExperimentalFeedback',
  'summarizeSession',
]

// 真实 tool/result 的 message 形状（宿主 tool 消息契约）。
const toolMessage = (id, isError) => ({
  id,
  role: 'tool',
  toolCallId: id,
  isError,
  source: { kind: 'tool', callId: id },
  content: [{ type: 'text', text: isError ? 'tool failed' : 'ok' }],
})

// 运行评价的重复签名规则：工具名 + 参数 JSON（参数来自真实调用，键排序后单键序列化）。
const readSignature = (path) => `read:${JSON.stringify({ file_path: path })}`

function resolveService(ctx, assert, entryId) {
  // 只按插件声明的服务名读取，不枚举 reflect.store（其键为 Symbol）。
  const service = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get(SERVICE)
    : typeof ctx.get === 'function'
      ? ctx.get(SERVICE)
      : undefined
  assert.ok(service, `${entryId ?? ''} must register the runtime service "${SERVICE}"`)
  return service
}

/**
 * 数据：真实宿主注册的服务、真实 session 事件、公共 agents.create；
 * 算法：逐项独立验算 BTL/锦标赛/共识/judge 校准/反馈登记/运行评价，并核对原生 Agent 未被替换。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', `expected evaluationFeedback role, got ${role}`)
  const service = resolveService(ctx, assert, entryId)
  for (const method of METHOD_NAMES) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be callable`)
  }

  // ---- 1) BTL：排序由成对比较决定，且可独立验算 ----
  const ids = ['a', 'b', 'c', 'd']
  const forward = []
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) forward.push({ winner: ids[i], loser: ids[j] })
  }
  const chain = service.rankCandidates(ids, forward)
  assert.deepEqual(chain.ranking, ['a', 'b', 'c', 'd'], 'transitive comparisons must produce that total order')
  assert.ok(
    chain.strengths.a > chain.strengths.b &&
      chain.strengths.b > chain.strengths.c &&
      chain.strengths.c > chain.strengths.d,
    'BTL strengths must be strictly decreasing along the transitive chain',
  )
  const reversed = service.rankCandidates(ids, forward.map((c) => ({ winner: c.loser, loser: c.winner })))
  assert.deepEqual(reversed.ranking, ['d', 'c', 'b', 'a'], 'reversing every comparison must reverse the ranking')

  // 2 胜 1 负：BTL 预测的胜率必须等于真实胜率 2/3（与归一化尺度无关）。
  const duel = service.rankCandidates(['a', 'b'], [
    { winner: 'b', loser: 'a' },
    { winner: 'b', loser: 'a' },
    { winner: 'a', loser: 'b' },
  ])
  assert.deepEqual(duel.ranking, ['b', 'a'], 'majority of pairwise wins must rank first')
  const pB = duel.strengths.b / (duel.strengths.a + duel.strengths.b)
  assert.ok(Math.abs(pB - 2 / 3) < 1e-9, `BTL win probability must equal the observed 2/3, got ${pB}`)

  // 对称循环 x>y>z>x：最小二乘/MM 解必须给出相等强度（不存在伪顺序）。
  const cycle = service.rankCandidates(['x', 'y', 'z'], [
    { winner: 'x', loser: 'y' },
    { winner: 'y', loser: 'z' },
    { winner: 'z', loser: 'x' },
  ])
  assert.ok(
    Math.abs(cycle.strengths.x - cycle.strengths.y) < 1e-9 &&
      Math.abs(cycle.strengths.y - cycle.strengths.z) < 1e-9,
    'a symmetric cycle must yield equal BTL strengths',
  )
  assert.equal(cycle.ranking.length, 3, 'every candidate must appear exactly once in the ranking')
  assert.deepEqual(
    service.rankCandidates(['x', 'y', 'z'], [
      { winner: 'x', loser: 'y' },
      { winner: 'y', loser: 'z' },
      { winner: 'z', loser: 'x' },
    ]).ranking,
    cycle.ranking,
    'tie handling must be deterministic for identical input',
  )
  assert.throws(() => service.rankCandidates(['a', 'b'], [{ winner: 'a', loser: 'zzz' }]), /unknown id/)
  assert.throws(() => service.rankCandidates(['a', 'b'], [{ winner: 'a', loser: 'a' }]), /self-referential/)
  assert.throws(() => service.rankCandidates([], []), /non-empty/)

  // ---- 2) 锦标赛：论文的 25 阈值与 >25 的 300 对抽样 ----
  const roundRobin = service.planTournament(ids)
  assert.equal(roundRobin.length, ids.length * (ids.length - 1), 'n<=25 must enumerate all ordered pairs')
  const unordered = new Set(roundRobin.map((p) => [p.a, p.b].sort().join('|')))
  assert.equal(unordered.size, 6, 'four candidates have exactly six unordered pairs')
  assert.equal(roundRobin.filter((p) => p.a === 'a' && p.b === 'b').length, 1, 'each direction appears once')
  assert.equal(roundRobin.filter((p) => p.a === 'b' && p.b === 'a').length, 1, 'the reverse direction also appears')
  const ids26 = Array.from({ length: 26 }, (_, i) => `c${i}`)
  const ids25 = ids26.slice(0, 25)
  assert.equal(service.planTournament(ids25).length, 25 * 24, 'the 25-entry boundary still uses full round robin')
  assert.equal(
    service.planTournament(ids26).length,
    300,
    'more than 25 candidates must sample the paper default of 300 pairwise comparisons',
  )
  assert.deepEqual(
    service.planTournament(ids26),
    service.planTournament(ids26),
    'default sampling must be deterministic across calls',
  )
  const sampleA = service.planTournament(ids26, { maxPairs: 40, seed: 11 })
  const sampleB = service.planTournament(ids26, { maxPairs: 40, seed: 11 })
  const sampleC = service.planTournament(ids26, { maxPairs: 40, seed: 12 })
  assert.equal(sampleA.length, 40, 'explicit maxPairs must cap the sample')
  assert.deepEqual(sampleA, sampleB, 'the same seed must reproduce the same sample')
  assert.notDeepEqual(sampleA, sampleC, 'a different seed must change the sample')
  assert.ok(
    sampleA.every((p) => p.a !== p.b && ids26.includes(p.a) && ids26.includes(p.b)),
    'sampled pairs must be distinct candidates drawn from the input',
  )
  assert.equal(new Set(sampleA.map((p) => `${p.a}>${p.b}`)).size, sampleA.length, 'sampled pairs must be unique')
  assert.throws(() => service.planTournament(['a']), /at least 2/)
  assert.throws(() => service.planTournament(ids26, { maxPairs: 0 }), /maxPairs/)

  // ---- 3) 多轨迹共识：覆盖率与方向一致率独立验算 ----
  const trajectories = [
    { id: 't1', findings: [{ key: 'A', direction: 'up' }, { key: 'B', direction: 'up' }, { key: 'C', direction: 'up' }] },
    { id: 't2', findings: [{ key: 'A', direction: 'up' }, { key: 'B', direction: 'down' }, { key: 'C', direction: 'up' }] },
    { id: 't3', findings: [{ key: 'A', direction: 'up' }, { key: 'B', direction: 'up' }, { key: 'D', direction: 'down' }] },
    { id: 't4', findings: [{ key: 'A', direction: 'down' }, { key: 'B', direction: 'down' }, { key: 'D', direction: 'down' }] },
    { id: 't5', findings: [{ key: 'A', direction: 'up' }, { key: 'B', direction: 'up' }] },
  ]
  const consensus = service.consensus(trajectories)
  assert.equal(consensus.trajectoryCount, 5)
  // A：up 4 / down 1，5/5 轨迹报告 → coverage 1，agreement 4/5
  assert.deepEqual(
    [
      consensus.perKey.A.direction,
      consensus.perKey.A.support,
      consensus.perKey.A.reportedBy,
      consensus.perKey.A.coverage,
      consensus.perKey.A.agreement,
    ],
    ['up', 4, 5, 1, 0.8],
  )
  // B：up 3 / down 2 → 0.6 方向一致率，仍高于阈值 0.5
  assert.deepEqual(
    [consensus.perKey.B.direction, consensus.perKey.B.support, consensus.perKey.B.reportedBy, consensus.perKey.B.agreement],
    ['up', 3, 5, 0.6],
  )
  // C：2/5 报告 → coverage 0.4 < 0.5 → 必须 divergent
  assert.deepEqual(
    [consensus.perKey.C.direction, consensus.perKey.C.reportedBy, consensus.perKey.C.coverage, consensus.perKey.C.agreement],
    ['up', 2, 0.4, 1],
  )
  // D：2/5 报告，down 2 → coverage 0.4 → divergent
  assert.deepEqual(
    [consensus.perKey.D.direction, consensus.perKey.D.reportedBy, consensus.perKey.D.coverage],
    ['down', 2, 0.4],
  )
  assert.deepEqual(consensus.consensus.map((x) => x.key).sort(), ['A', 'B'])
  assert.deepEqual(consensus.divergent.map((x) => x.key).sort(), ['C', 'D'])
  assert.equal(service.consensus(trajectories, { threshold: 0.9 }).consensus.length, 0, '0.9 threshold rejects 0.8/0.6')

  // 同一轨迹内重复的同一 key 只能计一次（否则 coverage/support 会被虚增）
  const duplicated = trajectories.map((t, i) =>
    i === 0 ? { ...t, findings: [...t.findings, { key: 'A', direction: 'up' }] } : t,
  )
  const dupResult = service.consensus(duplicated)
  assert.deepEqual(
    [dupResult.perKey.A.reportedBy, dupResult.perKey.A.support, dupResult.perKey.A.coverage],
    [5, 4, 1],
    'duplicate findings inside one trajectory must not inflate the counts',
  )

  // 方向翻转：A 变为 down 3 / up 2 → 多数方向与一致率都必须跟着输入变化
  const flipped = trajectories.map((t) =>
    t.id === 't1' || t.id === 't2' ? t : { ...t, findings: t.findings.map((f) => (f.key === 'A' ? { key: 'A', direction: 'down' } : f)) },
  )
  const flippedResult = service.consensus(flipped)
  assert.deepEqual(
    [flippedResult.perKey.A.direction, flippedResult.perKey.A.support, flippedResult.perKey.A.agreement],
    ['down', 3, 0.6],
  )
  assert.ok(flippedResult.consensus.some((x) => x.key === 'A'), 'A keeps 1.0 coverage and 0.6 agreement')
  assert.throws(() => service.consensus([]), /non-empty/)
  assert.throws(
    () => service.consensus([{ id: 't', findings: [{ key: 'k', direction: 'sideways' }] }]),
    /direction/,
  )

  // ---- 4) 专家偏好校准 judge 提示与一致率 ----
  const expertPairs = [
    { a: 'proposal alpha', b: 'proposal beta', preferred: 'a', rationale: 'stronger evidence' },
    { a: 'proposal gamma', b: 'proposal delta', preferred: 'b' },
  ]
  const prompt = service.buildJudgePrompt(expertPairs)
  for (const fragment of ['proposal alpha', 'proposal beta', 'Expert preference: A', 'stronger evidence', 'proposal delta', 'Expert preference: B', '{{A}}', '{{B}}']) {
    assert.ok(prompt.includes(fragment), `judge prompt must contain ${fragment}`)
  }
  assert.ok(/scientific rationale/i.test(prompt) && /A or B/.test(prompt), 'judge prompt must state the criteria and output format')
  const capped = service.buildJudgePrompt(expertPairs, { maxExamples: 1 })
  assert.ok(capped.includes('proposal alpha') && !capped.includes('proposal gamma'), 'maxExamples must cap calibration examples')
  assert.throws(() => service.buildJudgePrompt([]), /non-empty/)
  assert.throws(() => service.buildJudgePrompt([{ a: 'x', b: 'y', preferred: 'c' }]), /preferred/)

  // 3/4 与 0/2 独立验算
  const agreement = service.judgeAgreement(
    [{ choice: 'a' }, { choice: 'b' }, { choice: 'a' }, { choice: 'b' }],
    [{ choice: 'a' }, { choice: 'a' }, { choice: 'a' }, { choice: 'b' }],
  )
  assert.deepEqual([agreement.agreed, agreement.total], [3, 4])
  assert.ok(Math.abs(agreement.agreement - 0.75) < 1e-12, 'agreement must be 3/4')
  assert.deepEqual(
    service.judgeAgreement([{ choice: 'a' }, { choice: 'b' }], [{ choice: 'b' }, { choice: 'a' }]),
    { agreement: 0, agreed: 0, total: 2 },
  )
  assert.throws(() => service.judgeAgreement([{ choice: 'a' }], []), /equal length/)
  assert.throws(() => service.judgeAgreement([], []), /non-empty/)

  // ---- 5) 实验反馈登记：真实状态变化、轮次过滤与副本隔离 ----
  assert.equal(service.getExperimentalFeedback(7).length, 0, 'no round-7 feedback before recording')
  const record = service.recordExperimentalFeedback({
    round: 7,
    summary: 'Y-27632 increased phagocytosis over the DMSO control',
    hits: ['ripasudil'],
    misses: ['exendin-4'],
  })
  assert.ok(record && typeof record.id === 'string' && record.id.length > 0, 'recording must return a stored id')
  const round7 = service.getExperimentalFeedback(7)
  assert.equal(round7.length, 1)
  assert.equal(round7[0].summary, 'Y-27632 increased phagocytosis over the DMSO control')
  assert.deepEqual(round7[0].hits, ['ripasudil'])
  assert.deepEqual(round7[0].misses, ['exendin-4'])
  service.recordExperimentalFeedback({ round: 8, summary: 'RNA-seq confirmed ABCA1 upregulation after ripasudil' })
  assert.equal(service.getExperimentalFeedback(7).length, 1, 'round filter must isolate round 7')
  assert.equal(service.getExperimentalFeedback(8).length, 1, 'round filter must isolate round 8')
  assert.equal(service.getExperimentalFeedback().length, 2, 'unfiltered read returns exactly the recorded rounds')
  assert.throws(() => service.recordExperimentalFeedback({ round: 7 }), /summary/)
  assert.throws(() => service.recordExperimentalFeedback({ round: Number.NaN, summary: 'x' }), /round/)

  // ---- 6) 真实会话事件驱动的运行评价（tool/call 参数 + tool/result.isError + 事件时间） ----
  assert.equal(existsSync(MISSING), false, `probe path must not exist: ${MISSING}`)
  const cwd = process.cwd()
  const session = await ctx.sessions.create(undefined, { meta: { cwd } })
  let appended = 0
  const push = (type, data, options) => {
    session.append(type, data, options)
    appended += 1
  }
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  const calls = [
    ['c1', SELF, false],
    ['c2', SELF, false],
    ['c3', SELF, false],
    ['c4', MISSING, true],
  ]
  for (const [callId, path, isError] of calls) {
    push('tool/call', { turn: 1, step: 1, callId, name: 'read', arguments: JSON.stringify({ file_path: path }) })
    push(
      'tool/result',
      { turn: 1, step: 1, message: toolMessage(callId, isError), ...(isError ? { error: { name: 'ToolError', code: 'ENOENT' } } : {}) },
      { surfaceOp: 'append' },
    )
    // 事件时间由宿主生成；评价器必须从事件时间推导耗时，而不是本地计时器
    await new Promise((resolve) => setTimeout(resolve, 12))
  }
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const summary = service.summarizeSession(session.id)
  assert.ok(summary, 'real session events must be observed by the plugin service')
  const logged = Array.isArray(session.log) ? session.log.length : appended
  assert.equal(summary.eventCount, logged, 'every real session event must be retained')
  assert.equal(summary.toolCalls, 4, 'toolCalls must equal the four real tool/call events')
  assert.equal(summary.toolFailures, 1, 'the real isError tool/result must count as exactly one failure')
  assert.equal(summary.turns, 1, 'the real turn/start must be counted once')
  assert.equal(summary.repeatedToolCallCount, 1, 'only the three identical SELF reads form a repeat group')
  const repeated = summary.repeatedToolCalls[0]
  assert.equal(repeated.count, 3, 'three identical reads must be reported with count 3')
  assert.equal(
    repeated.signature,
    readSignature(SELF),
    `the repeat signature must be built from the real arguments path, got ${repeated.signature}`,
  )
  const elapsed = summary.elapsedMs ?? summary.durationMs
  assert.ok(Number.isFinite(elapsed) && elapsed >= 30, `elapsed must come from event timestamps, got ${elapsed}`)
  assert.deepEqual(service.summarizeSession(session.id), summary, 'evaluation must be deterministic for one session')
  // 反例：未知会话不得伪造报告
  assert.equal(service.summarizeSession(`missing-${Date.now()}`), null)

  // ---- 7) 接入形式：编排扩展服务，原生 Agent 工厂未被替换 ----
  assert.equal(typeof ctx.agents?.create, 'function', 'host must expose the public agents.create API')
  // agents.create 自行创建 session（传入已存在的 sessionId 会被拒绝）：不预建会话，只校验句柄契约。
  const created = await ctx.agents.create({ meta: { cwd } })
  assert.ok(created && created.agent, 'agents.create must return a native agent handle')
  for (const method of ['cancel', 'whenIdle', 'send', 'followup', 'steer', 'inject']) {
    assert.equal(typeof created.agent[method], 'function', `native agent must still expose ${method}`)
  }
  assert.equal(typeof created.dispose, 'function', 'agents.create must return a dispose handle')
  created.dispose()
  // 插件是唯一命名的服务扩展，不声明替换 agent-loop 工厂
  assert.equal(service !== undefined && typeof service.summarizeSession === 'function', true)
  assert.deepEqual(service.listSessions().includes(session.id), true, 'observed sessions are addressable through the service')

  return { service: SERVICE, toolCalls: summary.toolCalls, toolFailures: summary.toolFailures }
}

/**
 * 数据：全新真实 Profile 的 Agent 句柄、真实模型请求与会话事件；
 * 算法：用真实 read 工具回合并发故障驱动插件的运行评价，再把评价结果写回实验反馈供下一轮读取。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', `expected evaluationFeedback role, got ${role}`)
  const service = resolveService(ctx, assert, entryId)
  assert.equal(existsSync(MISSING), false, `probe path must not exist: ${MISSING}`)

  const marker = 'round-1: ripasudil enhanced RPE phagocytosis 1.89x vs DMSO'
  const prompt = 'Read the check module and then report the round-1 experimental feedback that was recorded.'
  const result = await runTask({
    prompt,
    responses: [
      { tool: 'read', arguments: { file_path: SELF } },
      { tool: 'read', arguments: { file_path: SELF } },
      { tool: 'read', arguments: { file_path: SELF } },
      { tool: 'read', arguments: { file_path: MISSING } },
      'Round-1 feedback: ripasudil enhanced RPE phagocytosis 1.89x vs DMSO (already recorded).',
    ],
    before(agent) {
      const stored = service.recordExperimentalFeedback({
        round: 1,
        summary: marker,
        hits: ['ripasudil'],
        misses: ['exendin-4'],
      })
      assert.ok(stored && stored.id, 'the real service must store the feedback that seeds this task')
      assert.equal(service.getExperimentalFeedback(1).length, 1)
      assert.ok(agent && typeof agent.send === 'function', 'runTask must provide a native agent handle')
    },
    after(agent, { requests, events }) {
      // 只读所选请求 messages[].content 中的文本块，不递归收集来源元数据里的重复副本
      const firstText = (requests[0].messages ?? [])
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .filter((block) => block && block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      assert.ok(requests.length >= 2, 'the deterministic tool responses must drive real model requests')
      assert.ok(firstText.includes('report the round-1 experimental feedback'), 'the task input must reach the model')

      const callEvents = events.filter((e) => e.type === 'tool/call' || e.type === 'tool/start')
      const callIds = new Set(callEvents.map((e) => e.data?.callId).filter(Boolean))
      assert.equal(callIds.size, 4, 'the task must execute four real tool calls')
      const failedResults = events.filter(
        (e) => e.type === 'tool/result' && (e.data?.message?.isError === true || e.data?.error !== undefined),
      )
      assert.equal(failedResults.length, 1, 'reading the absent probe must produce exactly one real failed result')
      assert.ok(events.some((e) => e.type === 'turn/start') && events.some((e) => e.type === 'turn/end'))

      const sessionId = agent.session?.id ?? agent.id
      const summary = service.summarizeSession(sessionId)
      assert.ok(summary, 'the plugin service must observe the real Agent session')
      assert.equal(summary.toolCalls, callEvents.length, 'evaluation must count every real tool call of this turn')
      assert.equal(summary.toolFailures, failedResults.length, 'evaluation must count the real failed tool result')
      assert.equal(summary.repeatedToolCallCount, 1, 'exactly the three identical reads are a repeat group')
      assert.equal(summary.repeatedToolCalls[0].count, 3)
      assert.equal(
        summary.repeatedToolCalls[0].signature,
        readSignature(SELF),
        'the repeat signature must be computed from the real read arguments, not a fixed module filename',
      )
      assert.ok(
        Number.isFinite(summary.elapsedMs) && summary.elapsedMs > 0,
        'evaluation must derive elapsed time from real session event timestamps',
      )

      // 评价结果回写为实验反馈：下一轮假设生成读取的是本次真实回合的观测
      const feedback = service.recordExperimentalFeedback({
        round: 2,
        summary: `evaluation: ${summary.toolCalls} tool calls, ${summary.toolFailures} failure`,
        hits: summary.toolFailures === 0 ? ['clean-run'] : ['tool-failure-observed'],
      })
      assert.ok(feedback && feedback.id)
      assert.equal(service.getExperimentalFeedback(2).length, 1, 'evaluated run must be registered as round-2 feedback')
      assert.ok(
        service.getExperimentalFeedback(2)[0].summary.includes(`failure`) &&
          service.getExperimentalFeedback(2)[0].summary.includes(String(summary.toolFailures)),
        'round-2 feedback must carry the observed failure count',
      )

      const stored = service.getExperimentalFeedback(1)
      assert.equal(stored.length, 1, 'feedback registered before the task must still be readable afterwards')
      assert.equal(stored[0].summary, marker)
    },
  })

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events))
  assert.ok(result.requests.length >= 2 && result.events.some((e) => e.type === 'turn/end'))

  // 证据登记表封装：读出副本不得让调用方改写已登记的评价证据（否则跨轮反馈可被读取方污染）。
  service.recordExperimentalFeedback({ round: 3, summary: 'probe', hits: ['ripasudil'] })
  service.getExperimentalFeedback(3)[0].hits.push('mutated-by-reader')
  assert.deepEqual(
    service.getExperimentalFeedback(3)[0].hits,
    ['ripasudil'],
    'feedback log must not expose mutable state: readers must not corrupt recorded evidence',
  )

  return { service: SERVICE, modelRequests: result.requests.length, events: result.events.length }
}