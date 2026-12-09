// LOCKED: false
/**
 * 独立验收：SkeMex Assess 阶段的窗口级技能效用估值。
 *
 * 原则（与旧隔离夹具检查不同）：
 * - 不导入插件自测 tests.mjs，不伪造 ctx，不创建模拟插件，不读取插件内部字段。
 * - runtimeCheck 只通过真实 Profile 中登记的服务，按论文 §3.5 公式独立重算期望值
 *   （α=0.2 的类别 EMA 基线、默认基线 0.5、λ+=1.0、λ−=0.1、λharm=0.5、ε=0.05、
 *   余弦预热/衰减学习率 0.05→0.20→0.05、窗口 30、minSamples=3、效用裁剪 [0,1]）。
 * - integrationCheck 使用真实完整 Agent 回合：真实会话由宿主产生 turn/start…turn/end，
 *   评分器在真实回合内通过真实 ctx 登记奖励与采纳，回合结束后以真实服务结算并核对公式。
 *   旧检查用 session.append('step/end', {reward…}) 伪造隔离夹具，导致持久化日志
 *   SESSION_QUERY_CORRUPT_SESSION；本检查不注入任何生命周期事件，只读取真实事件与真实持久化日志。
 */

const SERVICE_NAME = 'skemexUtilityValuationService'
const TOL = 1e-9

// 论文 §3.5 超参数（只作为独立重算的输入，不读取插件内部字段）。
const LAMBDA_PLUS = 1.0
const LAMBDA_MINUS = 0.1
const LAMBDA_HARM = 0.5
const EPSILON = 0.05
const ALPHA = 0.2
const BASE_LR = 0.05
const MAX_LR = 0.2
const WARMUP_STEPS = 5
const DECAY_STEPS = 20
const MIN_SAMPLES = 3
const DEFAULT_BASELINE = 0.5
const INITIAL_UTILITY = 0.5
const WINDOW_SIZE = 30

/** 论文 §3.5 Eq.8：η 以累计采纳次数做余弦预热（0.05→0.20），再余弦衰减回 0.05。 */
function learningRate(count) {
  if (count < WARMUP_STEPS) {
    return BASE_LR + (MAX_LR - BASE_LR) * (1 - Math.cos(Math.PI * count / WARMUP_STEPS)) / 2
  }
  const over = count - WARMUP_STEPS
  if (over >= DECAY_STEPS) return BASE_LR
  return BASE_LR + (MAX_LR - BASE_LR) * (1 + Math.cos(Math.PI * over / DECAY_STEPS)) / 2
}

/** 正向采纳贡献 c = λ+·Aτ。 */
function positiveContribution(advantage) {
  return LAMBDA_PLUS * advantage
}

/** 负向采纳贡献 c = −(λ− + λharm·max(0,−Aτ)) − ε·u_i。 */
function negativeContribution(advantage, utility) {
  return -(LAMBDA_MINUS + LAMBDA_HARM * Math.max(0, -advantage)) - EPSILON * utility
}

function near(assert, actual, expected, label, tolerance = TOL) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}：期望 ${expected}，实际 ${actual}`,
  )
}

function resolveService(ctx, assert) {
  assert.ok(ctx && typeof ctx.reflect === 'object' && ctx.reflect !== null, '真实 Profile 应提供 ctx.reflect')
  let svc
  try {
    svc = ctx.reflect.get(SERVICE_NAME)
  } catch (error) {
    assert.fail(`读取真实宿主登记的 ${SERVICE_NAME} 失败：${String(error)}`)
  }
  assert.ok(svc && typeof svc === 'object', `真实 Profile 应登记唯一前缀评价服务 ${SERVICE_NAME}`)
  for (const method of ['record', 'flush', 'utilityOf', 'snapshot']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE_NAME}.${method} 应为真实可调用方法`)
  }
  assert.equal(typeof svc.config, 'object', `${SERVICE_NAME}.config 应在真实宿主中可读`)
  return svc
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback')
  const svc = resolveService(ctx, assert)
  const record = (trajectory) => svc.record(trajectory)
  const flush = () => svc.flush()
  const snapshot = () => svc.snapshot()
  const tag = Math.random().toString(36).slice(2, 8)

  flush()
  const empty = flush()
  assert.ok(Array.isArray(empty.advantages) && empty.advantages.length === 0, '空窗口结算不应产生轨迹优势')

  // 1. 冷启动门控：样本不足时基线取默认 0.5；结算后样本数与该样本均值以观测值公布。
  {
    const category = `cold-${tag}`
    record({ category, reward: 0.9 })
    const result = flush()
    assert.equal(result.advantages.length, 1, '一个轨迹应产生一个优势记录')
    assert.equal(result.advantages[0].category, category, '优势记录应保留类别')
    near(assert, result.advantages[0].reward, 0.9, '闭集奖励原样保留')
    near(assert, result.advantages[0].advantage, 0.9 - DEFAULT_BASELINE, '冷启动基线应为 0.5')
    const entry = snapshot().baselines[category]
    assert.ok(entry, '结算后应公布类别基线')
    assert.equal(entry.count, 1, '首个观测后基线样本数应为 1')
    near(assert, entry.mean, 0.9, '首个观测应直接作为类别均值')
  }

  // 2. 跨窗口 EMA：已成熟基线必须跨窗口延续，并按 α=0.2 融合新样本。
  {
    const category = `ema-${tag}`
    for (let i = 0; i < 4; i += 1) record({ category, reward: 1 })
    flush()
    record({ category, reward: 0 })
    const result = flush()
    near(assert, result.advantages[0].advantage, -1, '跨窗口应沿用成熟类别基线 1.0（若回落 0.5 则基线未维护）')
    const entry = snapshot().baselines[category]
    assert.equal(entry.count, 5, '基线样本数应累计到 5')
    near(assert, entry.mean, 1.0 + ALPHA * (0 - 1.0), 'α=0.2 的 EMA 应为 0.8')
  }

  // 3. minSamples 边界：第 3 条样本之前用默认基线，达到 3 条后改用类别均值。
  {
    const category = `min-samples-${tag}`
    record({ category, reward: 1 })
    record({ category, reward: 0 })
    flush()
    record({ category, reward: 0.5 })
    const gate = flush()
    near(assert, gate.advantages[0].advantage, 0, `${MIN_SAMPLES - 1} 条样本时仍应使用默认基线 0.5`)
    const meanAfterThree = 0.8 + ALPHA * (0.5 - 0.8)
    record({ category, reward: 0.5 })
    const warmed = flush()
    near(assert, warmed.advantages[0].advantage, 0.5 - meanAfterThree, `${MIN_SAMPLES} 条样本后应改用类别均值 ${meanAfterThree}`)
  }

  // 4. 奖励归一化：闭集 rubric 分数裁剪到 [0,1] 后再算优势。
  {
    const high = `clamp-high-${tag}`
    record({ category: high, reward: 1.4 })
    near(assert, flush().advantages[0].advantage, 1 - DEFAULT_BASELINE, '奖励 1.4 应裁剪为 1.0')
    const low = `clamp-low-${tag}`
    record({ category: low, reward: -3 })
    near(assert, flush().advantages[0].advantage, 0 - DEFAULT_BASELINE, '奖励 -3 应裁剪为 0')
  }

  // 5. 学习率调度：以隔离的技能累计采纳次数反推 η，必须命中余弦预热/衰减锚点。
  {
    const counts = [1, WARMUP_STEPS, 10, WARMUP_STEPS + DECAY_STEPS]
    const observed = new Map()
    for (const count of counts) {
      const category = `lr-${count}-${tag}`
      const skill = `lr-skill-${count}`
      for (let i = 0; i < 4; i += 1) record({ category, reward: 0 })
      flush()
      for (let i = 1; i < count; i += 1) {
        record({ category, reward: 0, adoptions: [{ skillId: skill, branch: 'general', status: 'IGNORED' }] })
        flush()
      }
      record({ category, reward: 1, adoptions: [{ skillId: skill, branch: 'general', status: 'ADOPTED_POSITIVE' }] })
      flush()
      const rise = svc.utilityOf('general', skill, category) - INITIAL_UTILITY
      near(assert, rise, learningRate(count) * positiveContribution(1), `第 ${count} 次采纳应按余弦学习率更新`)
      observed.set(count, rise)
    }
    assert.ok(observed.get(1) < observed.get(WARMUP_STEPS), '预热阶段学习率应上升')
    assert.ok(observed.get(WARMUP_STEPS) > observed.get(10), '预热后学习率应开始衰减')
    assert.ok(observed.get(10) > observed.get(WARMUP_STEPS + DECAY_STEPS), '衰减阶段学习率应持续下降')
    assert.ok(observed.get(WARMUP_STEPS) <= MAX_LR + TOL, '学习率不应超过 0.20 上界')
    near(assert, observed.get(WARMUP_STEPS + DECAY_STEPS), BASE_LR, '衰减结束后学习率应回到 0.05')
  }

  // 6. 同一技能的多条采纳按事件数取均值（不是求和），学习率按该技能的累计采纳次数取。
  {
    const categoryA = `agg-a-${tag}`
    const categoryB = `agg-b-${tag}`
    for (const category of [categoryA, categoryB]) {
      for (let i = 0; i < 4; i += 1) record({ category, reward: 0 })
      flush()
    }
    // 先给 A 组技能 1 次采纳，使 A/B 两组在测量窗口都处于第 2 次采纳（同一学习率）。
    record({ category: categoryA, reward: 0, adoptions: [{ skillId: 'agg-single', branch: 'general', status: 'IGNORED' }] })
    flush()
    record({
      category: categoryA,
      reward: 0.8,
      adoptions: [{ skillId: 'agg-single', branch: 'general', status: 'ADOPTED_POSITIVE' }],
    })
    flush()
    record({
      category: categoryB,
      reward: 0.8,
      adoptions: [
        { skillId: 'agg-pair', branch: 'general', status: 'ADOPTED_POSITIVE' },
        { skillId: 'agg-pair', branch: 'general', status: 'IGNORED' },
      ],
    })
    flush()
    const single = svc.utilityOf('general', 'agg-single', categoryA) - INITIAL_UTILITY
    const pair = svc.utilityOf('general', 'agg-pair', categoryB) - INITIAL_UTILITY
    near(assert, single, learningRate(2) * positiveContribution(0.8), '单条正向采纳增量应为 η(2)·λ+·Aτ')
    near(assert, pair, learningRate(2) * ((positiveContribution(0.8) + 0) / 2), '多条采纳贡献应按事件数取均值')
    near(assert, pair, single / 2, 'POS+IGNORED 的增量应为单 POS 的一半（若求和则会相等）')
  }

  // 7. 负向采纳：Aτ>0 只扣 λ−+ε·u；Aτ<0 叠加 λharm·|Aτ|；IGNORED 贡献恒为 0。
  {
    const plain = `neg-plain-${tag}`
    for (let i = 0; i < 4; i += 1) record({ category: plain, reward: 0 })
    flush()
    record({
      category: plain,
      reward: 0.8,
      adoptions: [{ skillId: 'neg-plain-skill', branch: 'general', status: 'ADOPTED_NEGATIVE' }],
    })
    flush()
    const dropPlain = INITIAL_UTILITY - svc.utilityOf('general', 'neg-plain-skill', plain)
    near(assert, dropPlain, learningRate(1) * -negativeContribution(0.8, INITIAL_UTILITY), 'Aτ>0 的负向采纳应扣 λ−+ε·u')

    const harm = `neg-harm-${tag}`
    for (let i = 0; i < 4; i += 1) record({ category: harm, reward: 1 })
    flush()
    record({
      category: harm,
      reward: 0.2,
      adoptions: [{ skillId: 'neg-harm-skill', branch: 'general', status: 'ADOPTED_NEGATIVE' }],
    })
    flush()
    const dropHarm = INITIAL_UTILITY - svc.utilityOf('general', 'neg-harm-skill', harm)
    near(assert, dropHarm, learningRate(1) * -negativeContribution(-0.8, INITIAL_UTILITY), 'Aτ<0 的负向采纳应叠加 λharm·|Aτ|')
    assert.ok(dropHarm > 4 * dropPlain, `Aτ<0 的负向采纳扣减应显著更大（实际 ${dropHarm} vs ${dropPlain}）`)

    const posNeg = `neg-pos-${tag}`
    for (let i = 0; i < 4; i += 1) record({ category: posNeg, reward: 1 })
    flush()
    record({
      category: posNeg,
      reward: 0.2,
      adoptions: [
        { skillId: 'pos-neg-skill', branch: 'general', status: 'ADOPTED_POSITIVE' },
        { skillId: 'ignored-skill', branch: 'general', status: 'IGNORED' },
      ],
    })
    flush()
    near(
      assert,
      INITIAL_UTILITY - svc.utilityOf('general', 'pos-neg-skill', posNeg),
      learningRate(1) * -positiveContribution(-0.8),
      'Aτ<0 时正向采纳的 λ+·Aτ 为负，效用应下降',
    )
    near(assert, svc.utilityOf('general', 'ignored-skill', posNeg), INITIAL_UTILITY, 'IGNORED 采纳贡献应为 0')
  }

  // 8. 分支效用键：general 按临床类别隔离，task_level/action_level 跨类别共享全局效用。
  {
    const resp = `branch-resp-${tag}`
    const card = `branch-card-${tag}`
    record({
      category: resp,
      reward: 0.5,
      adoptions: [
        { skillId: 'g-skill', branch: 'general', status: 'ADOPTED_NEGATIVE' },
        { skillId: 't-skill', branch: 'task_level', status: 'ADOPTED_NEGATIVE' },
      ],
    })
    record({
      category: card,
      reward: 0.5,
      adoptions: [{ skillId: 't-skill', branch: 'task_level', status: 'ADOPTED_NEGATIVE' }],
    })
    flush()
    assert.ok(svc.utilityOf('general', 'g-skill', resp) < INITIAL_UTILITY - TOL, 'general 分支在 resp 类别负向采纳后应下降')
    near(assert, svc.utilityOf('general', 'g-skill', card), INITIAL_UTILITY, 'general 分支按类别隔离，未采纳类别应保持初始 0.5')
    near(assert, svc.utilityOf('task_level', 't-skill', resp), svc.utilityOf('task_level', 't-skill', card), 'task_level 分支应跨类别共享同一全局效用')
    assert.ok(svc.utilityOf('task_level', 't-skill', resp) < INITIAL_UTILITY - TOL, 'task_level 负向采纳应降低全局效用')
    near(assert, svc.utilityOf('action_level', 'a-skill', resp), INITIAL_UTILITY, '未出现的 action_level 技能应保持初始效用')
  }

  // 9. 窗口边界：第 29 条不结算，第 30 条自动结算并清空待处理窗口。
  {
    flush()
    const category = `window-${tag}`
    const before = snapshot().windowsProcessed
    for (let i = 1; i <= WINDOW_SIZE - 1; i += 1) {
      assert.equal(record({ category, reward: 0.5 }), i, '未满窗口时待处理条数应逐条累积')
    }
    assert.equal(snapshot().windowsProcessed, before, `${WINDOW_SIZE - 1} 条轨迹不应触发结算`)
    assert.equal(snapshot().pendingWindow, WINDOW_SIZE - 1, '待处理窗口应等于已录入轨迹数')
    assert.equal(record({ category, reward: 0.5 }), 0, `第 ${WINDOW_SIZE} 条应触发自动结算并清空待处理窗口`)
    assert.equal(snapshot().windowsProcessed, before + 1, `第 ${WINDOW_SIZE} 条应触发一次结算`)
    assert.equal(snapshot().pendingWindow, 0, '自动结算后待处理窗口应为空')
  }

  // 10. 效用裁剪：长期正向采纳封顶 1，长期负向采纳封底 0。
  {
    const up = `clip-up-${tag}`
    for (let i = 0; i < 4; i += 1) record({ category: up, reward: 0 })
    flush()
    for (let i = 0; i < 20; i += 1) {
      record({ category: up, reward: 1, adoptions: [{ skillId: 'up-skill', branch: 'general', status: 'ADOPTED_POSITIVE' }] })
      flush()
    }
    const upper = svc.utilityOf('general', 'up-skill', up)
    near(assert, upper, 1, '长期正向采纳应被裁剪到上界 1')
    assert.ok(upper <= 1 + TOL, '效用不应超过 1')

    const down = `clip-down-${tag}`
    for (let i = 0; i < 4; i += 1) record({ category: down, reward: 1 })
    flush()
    for (let i = 0; i < 20; i += 1) {
      record({ category: down, reward: 0, adoptions: [{ skillId: 'down-skill', branch: 'general', status: 'ADOPTED_NEGATIVE' }] })
      flush()
    }
    const lower = svc.utilityOf('general', 'down-skill', down)
    near(assert, lower, 0, '长期负向采纳应被裁剪到下界 0')
    assert.ok(lower >= -TOL, '效用不应低于 0')
  }

  // 11. 非法输入被拒绝而不是静默污染待结算窗口。
  {
    const pending = snapshot().pendingWindow
    assert.throws(() => record({ category: '', reward: 1 }), '空类别应被拒绝')
    assert.throws(() => record({ category: `bad-nan-${tag}`, reward: Number.NaN }), '非有限奖励应被拒绝')
    assert.throws(() => record({ category: `bad-string-${tag}`, reward: 'high' }), '非数字奖励应被拒绝')
    assert.equal(snapshot().pendingWindow, pending, '被拒绝的非法输入不应进入待结算窗口')
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback')
  const svc = resolveService(ctx, assert)
  const category = `integration-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const skill = 'history-taking-integration'
  const marker = `INTEGRATION-MARKER-${category}`
  let sessionId = null

  const result = await runTask({
    prompt: `请用一句中文说明你会如何按窗口记录本次会话的技能采纳结果（标记 ${marker}）。`,
    responses: ['我会按窗口汇总采纳事件，并按论文公式更新技能效用。'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, '真实完整回合应暴露 Agent 会话标识')
      sessionId = agent.id
      const live = ctx.reflect.get(SERVICE_NAME)
      assert.ok(live && typeof live.record === 'function', '真实回合进行中应可取得已登记的评价服务')
      // 宿主侧评分器（评估反馈的真实生产者）在真实回合内登记一条奖励轨迹。
      live.record({
        category,
        reward: 1,
        adoptions: [
          { skillId: skill, branch: 'general', status: 'ADOPTED_POSITIVE' },
          { skillId: `${skill}-ignored`, branch: 'general', status: 'IGNORED' },
        ],
      })
      assert.ok(live.snapshot().pendingWindow >= 1, '回合内登记的轨迹应进入待结算窗口')
      near(assert, live.utilityOf('general', skill, category), INITIAL_UTILITY, '结算前效用必须保持初始值')
    },
    async after(agent, { requests, events }) {
      const list = Array.isArray(events) ? events : []
      const types = list.map((event) => event && event.type)
      for (const type of ['turn/start', 'turn/end', 'step/end']) {
        assert.ok(types.includes(type), `真实完整回合应产生 ${type}`)
      }
      for (const event of list.filter((item) => item && item.type === 'step/start')) {
        assert.ok(event.data && Number.isInteger(event.data.turn), '真实 step/start 载荷应携带 turn')
      }
      const stepEnds = list.filter((event) => event && event.type === 'step/end')
      assert.ok(stepEnds.length >= 1, '真实回合应至少关闭一个 step')
      for (const event of stepEnds) {
        assert.ok(
          event.data && Number.isInteger(event.data.turn) && Number.isInteger(event.data.step),
          '真实 step/end 载荷应携带 turn/step',
        )
        assert.ok(!('reward' in event.data), '真实 step/end 不含评分字段（伪造生命周期事件才会破坏日志）')
      }
      for (const event of list.filter((item) => item && item.type === 'turn/end')) {
        assert.ok(event.data && Number.isInteger(event.data.turn), '真实 turn/end 载荷应携带 turn')
        assert.ok(event.data.reason && typeof event.data.reason === 'object', '真实 turn/end 应携带结束原因')
        assert.ok(!('reward' in event.data), '真实 turn/end 不含评分字段')
      }

      // 真实模型请求包含本回合提示，证明这是完整真实回合而非夹具回放。
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合应产生模型请求')
      const texts = []
      for (const message of requests[0].messages || []) {
        const content = message && message.content
        if (typeof content === 'string') texts.push(content)
        else if (Array.isArray(content)) {
          for (const block of content) {
            if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
          }
        }
      }
      assert.ok(texts.join('\n').includes(marker), '模型真实收到的请求应包含本回合提示文本')

      // 真实会话日志：旧检查注入伪造 step/end 会触发 SESSION_QUERY_CORRUPT_SESSION；
      // 这里读取真实宿主记录的日志，必须可解析并保留完整 turn 生命周期。
      assert.ok(sessionId, '真实完整回合应记录会话标识')
      const stored = await ctx.sessionQuery.readSession(sessionId)
      assert.ok(stored && Array.isArray(stored.events) && stored.events.length > 0, '真实会话日志应可完整读回')
      assert.ok(stored.events.some((event) => event && event.type === 'turn/end'), '真实会话日志应保留完整 turn 生命周期')

      // 反馈：回合内登记的估值在真实回合结束后仍保留，并以论文公式结算。
      const live = ctx.reflect.get(SERVICE_NAME)
      assert.ok(live && typeof live.flush === 'function', '真实回合结束后应仍可取得评价服务')
      assert.ok(live.snapshot().pendingWindow >= 1, '待结算轨迹应跨真实回合保留（内存估值未被回合重置）')
      const flushed = live.flush()
      const entry = (Array.isArray(flushed.advantages) ? flushed.advantages : []).find(
        (item) => item && item.category === category,
      )
      assert.ok(entry, '结算结果应包含回合内登记的类别轨迹')
      near(assert, entry.reward, 1, '闭集奖励应保持 1')
      near(assert, entry.advantage, 1 - DEFAULT_BASELINE, '冷启动默认基线 0.5 时优势应为 0.5')
      const expected = INITIAL_UTILITY + learningRate(1) * positiveContribution(entry.advantage)
      near(assert, live.utilityOf('general', skill, category), expected, '真实回合登记的采纳应按论文公式更新技能效用')
      near(assert, live.utilityOf('general', `${skill}-ignored`, category), INITIAL_UTILITY, 'IGNORED 采纳不应改变效用')
    },
  })

  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask 应返回真实会话事件')
}