// LOCKED: false
/**
 * 独立验收：Co-Scientist 评价反馈回路（evaluationFeedback）。
 *
 * 只使用真实宿主 ctx 与已安装实例；不 import 插件、不建 mock ctx、不请求模型。
 * 机制契约（来自论文 Methods 与 Entry 能力声明）：
 *  - Elo 初值 1200；比较后按胜/负/平更新；K 随已比较次数衰减；排名可读。
 *  - 两两比较对按新近度/排名/邻近相似度调度；初评被拒的假设不进入锦标赛；
 *    已比较对不立即重复；高排名对多轮辩论、低排名对单轮，比较记录带理由与轮次。
 *  - Reflection：无工具初评按阈值过滤并记录理由；分解子假设的深度验证标记
 *    致命/非致命缺陷，致命缺陷使假设退出后续比较。
 *  - Meta-review：聚合反复出现的缺陷类别，反馈进入后续提示上下文。
 *  - 服务经 ctx.provide 以插件前缀暴露，prompt section 名称带前缀。
 */

const SERVICE_NAME = 'coScientistEvalService'
const SECTION_NAME = 'coScientistEval.ranking'

function serviceOf(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(
    service && typeof service === 'object',
    `评价服务 ${SERVICE_NAME} 必须由插件通过 ctx.provide 暴露；ctx.reflect.get 实际返回 ${typeof service}`,
  )
  return service
}

function assertServiceSurface(service, assert) {
  for (const name of ['addHypothesis', 'reviewHypothesis', 'recordMatch', 'nextPair', 'snapshot']) {
    assert.equal(typeof service[name], 'function', `评价服务缺少真实可调用的 ${name}()`)
  }
}

function ratingOf(snapshot, id, assert) {
  const record = snapshot.hypotheses.find((h) => h.id === id)
  assert.ok(record, `快照中应包含假设 ${id}`)
  return record
}

/** 只读取所选请求 messages[].content 中的文本块，不递归收集元数据。 */
function requestText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') {
      parts.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1
}

function roundsOf(match) {
  return match?.rounds ?? match?.debateRounds ?? match?.comparisonRounds
}

/** 真实 Profile：真实服务与 prompt section 的行为、边界和反例。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', '此 Entry 的机制角色应为 evaluationFeedback')
  assert.ok(entryId, 'runtimeCheck 需要真实 entryId')

  const service = serviceOf(ctx, assert)
  assertServiceSurface(service, assert)

  // --- Elo 初值与评审门槛 -------------------------------------------------
  const h1 = service.addHypothesis({
    id: 'rt-ire1',
    text: 'IRE1alpha blockade reduces AML stem-like cell viability',
    plausibility: 0.9,
    novelty: 0.8,
    testability: 0.9,
  })
  assert.equal(h1.rating, 1200, '新假设 Elo 初值必须为 1200')
  assert.equal(h1.comparisons, 0)

  const passReview = service.reviewHypothesis('rt-ire1')
  assert.equal(passReview.pass, true, '高可信假设应通过无工具初评')
  assert.deepEqual(passReview.reasons, [])

  service.addHypothesis({
    id: 'rt-low1',
    text: 'A vague unverifiable claim about AML metabolism',
    plausibility: 0.05,
    novelty: 0.05,
    testability: 0.05,
    unsafe: true,
  })
  const lowReview = service.reviewHypothesis('rt-low1')
  assert.equal(lowReview.pass, false, '低于阈值的假设必须被初评拒绝')
  for (const reason of ['low_plausibility', 'low_novelty', 'low_testability', 'safety_flag']) {
    assert.ok(lowReview.reasons.includes(reason), `拒绝理由应包含 ${reason}，实际 ${JSON.stringify(lowReview.reasons)}`)
  }

  service.addHypothesis({
    id: 'rt-low2',
    text: 'Another vague claim about leukaemia signalling',
    plausibility: 0.05,
    novelty: 0.05,
    testability: 0.05,
  })
  const lowReview2 = service.reviewHypothesis('rt-low2')
  assert.equal(lowReview2.pass, false)

  // 反例/边界：空文本、重复 id、未知假设、自我比较必须被拒绝。
  assert.throws(() => service.addHypothesis({ text: '   ' }), TypeError, '空假设文本必须被拒绝')
  assert.throws(() => service.addHypothesis({ id: 'rt-ire1', text: 'duplicate id' }), RangeError, '重复 id 必须被拒绝')
  assert.throws(() => service.reviewHypothesis('missing-hypothesis'), RangeError, '未知假设必须被拒绝')
  assert.throws(() => service.recordMatch('rt-ire1', 'rt-ire1', 'a'), RangeError, '自我比较必须被拒绝')
  assert.throws(() => service.recordMatch('rt-ire1', 'rt-missing', 'a'), RangeError, '未知假设比较必须被拒绝')
  assert.throws(() => service.recordMatch('rt-ire1', 'rt-low1', 'x'), RangeError, '非法胜负值必须被拒绝')

  // --- Meta-review 聚合：反复缺陷类别进入真实 prompt section --------------
  let assembled = await ctx.systemPrompt.assemble({})
  let sections = assembled.sections.filter((s) => s.name === SECTION_NAME)
  assert.equal(sections.length, 1, `真实提示应恰好注册一个 ${SECTION_NAME} section，实际 ${sections.length}`)
  assert.equal(typeof sections[0].text, 'string')
  assert.ok(sections[0].text.includes('IRE1alpha blockade'), '排名 section 应包含当前假设文本')
  assert.ok(sections[0].text.includes('low_novelty x2'), `反馈应聚合 2 次 low_novelty；实际提示：${sections[0].text}`)
  assert.ok(sections[0].text.includes('low_plausibility x2'), '反馈应聚合 2 次 low_plausibility')

  // --- Elo 更新、零和与 K 衰减 -------------------------------------------
  service.addHypothesis({ id: 'rt-alpha', text: 'Alpha hypothesis on phage tail interaction', plausibility: 0.8, novelty: 0.7, testability: 0.8 })
  service.addHypothesis({ id: 'rt-beta', text: 'Beta hypothesis on capsid membrane fusion', plausibility: 0.8, novelty: 0.7, testability: 0.8 })
  const first = service.recordMatch('rt-alpha', 'rt-beta', 'a', 'debate: stronger mechanistic grounding')
  assert.ok(first.ratingA > 1200, '胜者 Elo 必须上升')
  assert.ok(first.ratingB < 1200, '败者 Elo 必须下降')
  assert.ok(Math.abs(first.ratingA + first.ratingB - 2400) < 1e-9, '等评分首次比较应为零和')
  assert.equal(first.rationale, 'debate: stronger mechanistic grounding')

  const second = service.recordMatch('rt-alpha', 'rt-beta', 'b', 'debate: beta rebuttal')
  const expectedA = 1 / (1 + Math.pow(10, (first.ratingB - first.ratingA) / 400))
  const k2 = (first.ratingA - second.ratingA) / expectedA
  const k1 = (first.ratingA - 1200) / 0.5
  assert.ok(Number.isFinite(k2) && k2 > 0, '第二次比较应产生有限的正 K 因子')
  assert.ok(k2 < k1, `K 因子应随已比较次数衰减：首次 ${k1}，第二次 ${k2}`)
  assert.ok(second.ratingA < first.ratingA, '负方 Elo 必须下降')
  assert.ok(second.ratingB > first.ratingB, '胜方 Elo 必须上升')
  assert.ok(
    Math.abs(second.ratingA + second.ratingB - (first.ratingA + first.ratingB)) < 1e-9,
    '相同比较次数下更新应保持评分总和不变',
  )

  // --- 调度：排除被拒假设、避免重复对、新近度优先 -------------------------
  let snapshot = service.snapshot()
  assert.ok(snapshot.matches.length >= 2, '快照应记录真实比较')
  assert.equal(snapshot.matches.at(-1).outcome, 'b')
  assert.ok(snapshot.hypotheses.some((h) => h.id === 'rt-low1'), '被拒假设仍可在快照中追溯')
  const monotonic = snapshot.hypotheses.every((h, i) => i === 0 || snapshot.hypotheses[i - 1].rating >= h.rating)
  assert.ok(monotonic, '快照假设必须按 Elo 降序排列')
  assert.equal(snapshot.hypotheses[0].id, 'rt-alpha', '当前最高分应排在首位')

  const pair = service.nextPair()
  assert.ok(pair && pair.a && pair.b, '存在两个以上候选时应调度比较对')
  assert.notEqual(pair.a.id, pair.b.id, '比较对成员不能相同')
  for (const rejected of ['rt-low1', 'rt-low2']) {
    assert.ok(pair.a.id !== rejected && pair.b.id !== rejected, `被拒假设 ${rejected} 不得进入锦标赛`)
  }
  const pairKey = [pair.a.id, pair.b.id].sort().join('|')
  assert.notEqual(pairKey, ['rt-alpha', 'rt-beta'].sort().join('|'), '已比较过的对不应立即重复')
  assert.equal(pair.a.id, 'rt-beta', '调度优先级应先选更新的假设作为比较方 a')

  // --- 深度验证：逐条子假设判定，致命缺陷过滤，非致命缺陷保留 -------------
  assert.equal(typeof service.deepVerify, 'function', '服务必须暴露假设分解式深度验证 deepVerify(id, subAssumptions)')
  service.addHypothesis({ id: 'rt-deep2', text: 'Epigenetic target hypothesis with a weak side assumption', plausibility: 0.9, novelty: 0.8, testability: 0.9 })
  assert.equal(service.reviewHypothesis('rt-deep2').pass, true)
  const nonFatal = service.deepVerify('rt-deep2', [
    { id: 'sub-weak', valid: false, fundamental: false },
    { id: 'sub-ok', valid: true },
  ])
  assert.equal(nonFatal.fatal, false, '仅非致命缺陷不应判定假设致命')
  assert.deepEqual(nonFatal.invalidating, [])
  assert.deepEqual(nonFatal.nonFundamental, ['sub-weak'])
  let deepPair = service.nextPair()
  assert.ok(deepPair && (deepPair.a.id === 'rt-deep2' || deepPair.b.id === 'rt-deep2'), '非致命缺陷假设仍应参与锦标赛')

  service.addHypothesis({ id: 'rt-deep', text: 'Hypothesis resting on an invalid fundamental assumption', plausibility: 0.9, novelty: 0.8, testability: 0.9 })
  assert.equal(service.reviewHypothesis('rt-deep').pass, true)
  const fatal = service.deepVerify('rt-deep', [
    { id: 'sub-core', valid: false, fundamental: true },
    { id: 'sub-minor', valid: false, fundamental: false },
    { id: 'sub-ok', valid: true },
  ])
  assert.equal(fatal.fatal, true, '存在 fundamental=false 的子假设必须判定为致命')
  assert.deepEqual(fatal.invalidating, ['sub-core'])
  assert.deepEqual(fatal.nonFundamental, ['sub-minor'])
  deepPair = service.nextPair()
  assert.ok(deepPair, '应仍有可调度比较对')
  assert.ok(deepPair.a.id !== 'rt-deep' && deepPair.b.id !== 'rt-deep', '致命缺陷假设必须退出后续比较调度')

  // --- 辩论轮次：高排名对多轮、低排名对单轮 -------------------------------
  service.addHypothesis({ id: 'rt-hi', text: 'High rank hypothesis on cf-PICI host range', plausibility: 0.9, novelty: 0.9, testability: 0.9 })
  service.addHypothesis({ id: 'rt-lo', text: 'Low rank hypothesis on unrelated metabolic noise', plausibility: 0.6, novelty: 0.3, testability: 0.5 })
  const boost = service.recordMatch('rt-hi', 'rt-lo', 'a', 'seed separation')
  assert.ok(boost.ratingA > boost.ratingB)
  const topMatch = service.recordMatch('rt-hi', 'rt-ire1', 'a', 'top ranked debate')
  const bottomMatch = service.recordMatch('rt-lo', 'rt-alpha', 'a', 'bottom ranked comparison')
  const topRounds = roundsOf(topMatch)
  const bottomRounds = roundsOf(bottomMatch)
  assert.ok(Number.isInteger(topRounds) && topRounds >= 1, `比较记录应暴露辩论轮次，实际 ${JSON.stringify(topMatch)}`)
  assert.ok(Number.isInteger(bottomRounds) && bottomRounds >= 1, `比较记录应暴露辩论轮次，实际 ${JSON.stringify(bottomMatch)}`)
  assert.equal(bottomRounds, 1, `低排名对必须使用单轮比较，实际 ${bottomRounds}`)
  assert.ok(topRounds >= 2, `高排名对必须使用多轮辩论式比较，实际 ${topRounds}`)
  assert.ok(topRounds > bottomRounds, '高排名对的辩论轮次必须多于低排名对')

  // --- 提示上下文随真实状态变化 ------------------------------------------
  assembled = await ctx.systemPrompt.assemble({})
  const updated = assembled.sections.filter((s) => s.name === SECTION_NAME)
  assert.equal(updated.length, 1)
  assert.notEqual(updated[0].text, sections[0].text, '真实状态变化后排名 section 文本必须更新')
  assert.ok(updated[0].text.includes('cf-PICI host range'), '更新后的提示应包含新假设')
  const topRating = snapshotRatingText(service, assert, 'rt-hi')
  assert.ok(updated[0].text.includes(topRating), `更新后的提示应显示最新 Elo ${topRating}；实际：${updated[0].text}`)

  snapshot = service.snapshot()
  assert.ok(snapshot.feedback.some((f) => f.reason === 'low_novelty' && f.count === 2), 'meta-review 应聚合真实缺陷计数')
  assert.ok(snapshot.matches.every((m) => typeof m.rationale === 'string'), '每场比赛应保留理由')
}

function snapshotRatingText(service, assert, id) {
  const snapshot = service.snapshot()
  const record = ratingOf(snapshot, id, assert)
  return `(${record.rating.toFixed(1)})`
}

/**
 * 新 Profile：真实 Agent 回合。before 用真实服务设定输入；after 核对机制
 * 实际改变了模型请求中的上下文，并且两回合之间状态变化会反映到后续回合。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', '此 Entry 的机制角色应为 evaluationFeedback')
  assert.ok(entryId, 'integrationCheck 需要真实 entryId')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask')

  const service = serviceOf(ctx, assert)
  assertServiceSurface(service, assert)

  let firstBody = ''
  let firstSection = ''

  await runTask({
    prompt: '读取当前假设排名与评审反馈，用一句话总结最需要改进的缺陷。',
    responses: ['当前最需要改进的是新颖性证据不足，已记录反馈。'],
    before: async () => {
      // 真实服务调用：写入两个候选并执行初评，其中一个被阈值拒绝。
      service.addHypothesis({
        id: 'int-ire1',
        text: 'IRE1alpha blockade restores AML differentiation',
        plausibility: 0.9,
        novelty: 0.8,
        testability: 0.9,
      })
      service.addHypothesis({
        id: 'int-mek',
        text: 'MEK inhibition sensitises AML blasts to chemotherapy',
        plausibility: 0.8,
        novelty: 0.05,
        testability: 0.7,
      })
      const passed = service.reviewHypothesis('int-ire1')
      assert.equal(passed.pass, true, '高可信假设应通过初评进入锦标赛')
      const rejected = service.reviewHypothesis('int-mek')
      assert.equal(rejected.pass, false, '低新颖度假设应被初评拒绝')
      assert.ok(rejected.reasons.includes('low_novelty'))

      const snapshot = service.snapshot()
      const mine = snapshot.hypotheses.filter((h) => String(h.id).startsWith('int-'))
      assert.equal(mine.length, 2, '真实服务状态应包含本检查写入的两个候选')
      assert.equal(ratingOf(snapshot, 'int-ire1', assert).rating, 1200)

      const assembled = await ctx.systemPrompt.assemble({})
      const sections = assembled.sections.filter((s) => s.name === SECTION_NAME)
      assert.equal(sections.length, 1, `${SECTION_NAME} 必须由真实插件注册`)
      assert.ok(sections[0].text.includes('IRE1alpha blockade'), '首回合提示应包含当前最佳假设')
      assert.ok(sections[0].text.includes('low_novelty x1'), '首回合提示应包含 meta-review 反馈')
      firstSection = sections[0].text
    },
    after: async (agent, { requests, events } = {}) => {
      assert.ok(requests.length >= 1, '真实 Agent 回合必须有模型请求')
      assert.ok(events.some((e) => e.type === 'turn/end'), '真实 Agent 回合应产生 turn/end 事件')
      assert.ok(agent && typeof agent.id === 'string', 'runTask 应提供真实 Agent')

      firstBody = requestText(requests[0])
      assert.ok(firstBody.includes('IRE1alpha blockade'), '模型实际请求正文必须包含评价 section 的假设文本')
      assert.ok(firstBody.includes('low_novelty x1'), '模型实际请求正文必须包含聚合后的评审反馈')
      assert.ok(firstBody.includes('(1200.0)'), '模型实际请求正文应显示初值 Elo 1200.0')
      assert.equal(
        countOccurrences(firstBody, 'IRE1alpha blockade'),
        1,
        '同一请求正文中该假设文本只能出现一次（重复注入）',
      )
      // 真实机制状态独立核对：回合本身不改变评审状态，被拒假设不得被调度。
      const snapshot = service.snapshot()
      assert.equal(ratingOf(snapshot, 'int-ire1', assert).rating, 1200)
      const scheduled = service.nextPair('int-ire1')
      assert.ok(
        !scheduled || (scheduled.a.id !== 'int-mek' && scheduled.b.id !== 'int-mek'),
        '被初评拒绝的假设不得进入锦标赛调度',
      )
    },
  })

  let expectedRating = 0

  await runTask({
    prompt: '排名已更新，请复述当前排名第一的假设及其 Elo。',
    responses: ['当前排名第一的假设是 IRE1alpha 相关假设，已按最新 Elo 复述。'],
    before: async () => {
      // 真实服务调用：锦标赛更新 Elo，使后续回合上下文发生变化。
      const match = service.recordMatch('int-ire1', 'int-mek', 'a', 'debate: mechanistic grounding and testability')
      assert.ok(match.ratingA > 1200, '锦标赛胜者 Elo 必须上升')
      assert.ok(match.ratingB < 1200, '锦标赛败者 Elo 必须下降')
      const snapshot = service.snapshot()
      expectedRating = ratingOf(snapshot, 'int-ire1', assert).rating
      assert.ok(expectedRating > 1200)

      const assembled = await ctx.systemPrompt.assemble({})
      const sections = assembled.sections.filter((s) => s.name === SECTION_NAME)
      assert.equal(sections.length, 1)
      assert.notEqual(sections[0].text, firstSection, '状态更新后提示 section 必须变化')
      assert.ok(
        sections[0].text.includes(`(${expectedRating.toFixed(1)})`),
        `更新后的提示应显示新的 Elo ${expectedRating.toFixed(1)}；实际：${sections[0].text}`,
      )
    },
    after: async (agent, { requests, events } = {}) => {
      assert.ok(requests.length >= 1, '第二回合必须有模型请求')
      assert.ok(events.some((e) => e.type === 'turn/end'))
      assert.ok(agent && typeof agent.id === 'string')
      const body = requestText(requests[0])
      assert.ok(body.includes('IRE1alpha blockade'), '第二回合正文应包含当前最佳假设')
      assert.ok(
        body.includes(`(${expectedRating.toFixed(1)})`),
        `第二回合正文应读取更新后的 Elo ${expectedRating.toFixed(1)}；实际正文：${body.slice(0, 1200)}`,
      )
      assert.ok(!body.includes('(1200.0)'), '第二回合正文不应保留过期 Elo 1200.0')
      assert.notEqual(body, firstBody, '两回合之间真实状态变化必须改变模型可见上下文')
      assert.equal(
        countOccurrences(body, 'IRE1alpha blockade'),
        1,
        '同一请求正文中该假设文本只能出现一次（重复注入）',
      )
      // 真实机制状态独立核对：比赛理由与排名保持可读。
      const snapshot = service.snapshot()
      const intMatch = snapshot.matches.filter((m) => m.rationale === 'debate: mechanistic grounding and testability')
      assert.equal(intMatch.length, 1, '应记录一场真实锦标赛比较')
      const mine = snapshot.hypotheses.filter((h) => String(h.id).startsWith('int-'))
      assert.equal(mine[0].id, 'int-ire1', '胜者应排到本检查候选的第一')
    },
  })
}