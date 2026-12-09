// LOCKED: false
/**
 * 数据：已安装的 drugmcts-reward-feedback Entry、真实 DSH Profile 与真实 Agent 回合。
 * 算法：从 ctx.reflect 取得插件登记的前缀评价服务，独立复算相对奖励、绝对奖励、合并奖励、
 *       UCT 与反向传播；用真实 Session 的 append 事件确认账本按会话隔离；再以真实 Agent
 *       回合确认宿主算出的奖励统计实际进入模型请求，且数值随新一轮打分改变。
 * 判据：输入变化必须改变状态/输出，非法输入被拒绝且不污染账本，真实提示只携带一份当前统计。
 *       不导入插件源码或自测，不发起外部模型请求。
 */

const SERVICE_NAME = 'drugmctsRewardService'
const CONTEXT_PREFIX = 'drugmctsReward'

function textOfRequest(request) {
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

function occurrences(text, needle) {
  return text.split(needle).length - 1
}

/** 单个会话在提示统计中的整行文本；找不到返回空串。 */
function statsLine(text, sessionId) {
  const marker = 'session=' + sessionId
  return text.split('\n').find((line) => line.includes(marker) && line.includes('rollouts=')) ?? ''
}

function rewardContexts(assembled) {
  return (assembled?.contexts ?? []).filter(
    (context) => typeof context?.name === 'string' && context.name.startsWith(CONTEXT_PREFIX)
  )
}

function rewardServiceOf(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'plugin must register the prefixed service ' + SERVICE_NAME)
  for (const method of [
    'record',
    'stats',
    'reset',
    'relativeReward',
    'absoluteReward',
    'finalReward',
    'uctScore',
    'backpropagate',
  ]) {
    assert.equal(typeof service[method], 'function', SERVICE_NAME + '.' + method + ' must be callable')
  }
  return service
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', 'this Entry must be admitted for evaluationFeedback')
  assert.equal(typeof entryId, 'string', 'entryId must identify the frozen entry')

  const service = rewardServiceOf(ctx, assert)
  assert.ok(
    Number.isInteger(service.samples) && service.samples > 0,
    'the service must expose a positive sampling count for the modal-answer reward'
  )
  assert.ok(
    typeof service.exploration === 'number' && service.exploration >= 0,
    'the service must expose a non-negative UCT exploration weight'
  )

  // 真实会话：评分针对真实 Session 日志中的会话，而不是任意字符串。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.id === 'string' && typeof session.append === 'function')
  const appended = session.append([
    ['step/start', { turn: 0, step: 0 }],
    ['step/end', { turn: 0, step: 0 }],
  ])
  assert.equal(appended.length, 2, 'the real session log must accept the rollout session events')

  // 相对奖励 = 众数答案频率；平票按首次出现顺序确定。
  const relative = service.relativeReward(['P1', 'P1', 'P2', 'P1'])
  assert.equal(relative.modalAnswer, 'P1')
  assert.equal(relative.modalCount, 3)
  assert.equal(relative.total, 4)
  assert.equal(relative.reward, 0.75)

  const tie = service.relativeReward(['B', 'A', 'B', 'A'])
  assert.equal(tie.modalAnswer, 'B', 'ties must resolve deterministically to the first appearing answer')
  assert.equal(tie.reward, 0.5)

  // 绝对奖励 = 'yes' 判定比例（含布尔判定，大小写不敏感）。
  const absolute = service.absoluteReward(['yes', 'no', 'YES', true, false])
  assert.equal(absolute.yesCount, 3)
  assert.equal(absolute.total, 5)
  assert.equal(absolute.reward, 3 / 5)

  // 最终奖励 = 两者算术平均，并夹到 [0,1]。
  assert.equal(service.finalReward(0.75, 0.25), 0.5)
  assert.equal(service.finalReward(0.5, 0.25), 0.375)
  assert.equal(service.finalReward(2, 2), 1, 'combined reward must clamp to 1')
  assert.equal(service.finalReward(-1, 0), 0, 'combined reward must clamp to 0')

  // 一次真实评分：相对 0.75 + 绝对 0.75 => 0.75，沿祖先路径反向传播。
  const leaf = { visits: 0, value: 0 }
  const root = { visits: 0, value: 0 }
  const first = service.record(session.id, {
    answers: ['P1', 'P1', 'P2', 'P1'],
    verdicts: ['yes', 'no', 'yes', 'yes'],
    path: [leaf, root],
  })
  assert.equal(first.relative, 0.75)
  assert.equal(first.absolute, 0.75)
  assert.equal(first.reward, 0.75)
  assert.equal(first.modalAnswer, 'P1')
  assert.equal(first.yesCount, 3)
  assert.equal(first.samples, 4)
  assert.equal(leaf.visits, 1)
  assert.equal(leaf.value, 0.75)
  assert.equal(root.visits, 1)
  assert.equal(root.value, 0.75)

  // 第二次评分改变输入：相对 0.5、绝对 0 => 0.25；祖先累计访问与奖励。
  const second = service.record(session.id, {
    answers: ['P3', 'P3', 'P2', 'P1'],
    verdicts: ['no', 'no', 'no', 'no'],
    path: [leaf, root],
  })
  assert.equal(second.relative, 0.5)
  assert.equal(second.absolute, 0)
  assert.equal(second.reward, 0.25)
  assert.equal(leaf.visits, 2)
  assert.equal(root.visits, 2)
  assert.equal(root.value, 1, 'each ancestor must accumulate the clamped rollout reward')

  const stats = service.stats(session.id)
  assert.equal(stats.rollouts, 2)
  assert.equal(stats.meanReward, 0.5)
  assert.equal(stats.lastReward, 0.25)

  // 账本按真实会话隔离：另一会话的评分不改变当前会话统计。
  const otherSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(otherSession && otherSession.id !== session.id)
  const otherScored = service.record(otherSession.id, { answers: ['X', 'Y'], verdicts: ['no', 'no'] })
  assert.equal(otherScored.reward, 0.25)
  assert.equal(service.stats(otherSession.id).rollouts, 1)
  assert.equal(service.stats(otherSession.id).meanReward, 0.25)
  assert.equal(service.stats(session.id).rollouts, 2, 'ledgers must stay isolated per session')
  assert.equal(service.stats(session.id).meanReward, 0.5)

  // 真实提示装配：只出现一个前缀奖励上下文，并汇总当前账本数值。
  const assembled = await ctx.systemPrompt.assemble({})
  const contexts = rewardContexts(assembled)
  assert.ok(contexts.length >= 1, 'a prefixed reward prompt context must be registered')
  const matching = contexts.filter(
    (context) => typeof context.text === 'string' && context.text.includes('session=' + session.id)
  )
  assert.equal(matching.length, 1, 'exactly one reward context must summarize the recorded session')
  const line = statsLine(matching[0].text, session.id)
  assert.ok(line.length > 0, 'the reward context must describe the scored session')
  assert.match(line, /rollouts=2\b/)
  assert.match(line, /meanReward=0\.5000\b/)
  assert.match(line, /lastReward=0\.2500\b/)

  // UCT：未访问节点无穷大；已访问节点按 W/n + c*sqrt(ln N/n) 计算。
  assert.equal(service.uctScore({ visits: 0, value: 0 }, 10), Number.POSITIVE_INFINITY)
  const uct = service.uctScore({ visits: 4, value: 2 }, 16, 1)
  assert.ok(Math.abs(uct - (0.5 + Math.sqrt(Math.log(16) / 4))) < 1e-12, 'UCT exploit term must be mean value')
  const uctDefault = service.uctScore({ visits: 2, value: 1 }, 9)
  assert.ok(
    Math.abs(uctDefault - (0.5 + Math.SQRT2 * Math.sqrt(Math.log(9) / 2))) < 1e-12,
    'UCT must use the default sqrt(2) exploration weight'
  )
  assert.equal(service.uctScore({ visits: 2, value: 1 }, 0, 1), 0.5, 'no parent visits must remove exploration')

  // 反向传播同样夹住奖励。
  const clampedHigh = { visits: 0, value: 0 }
  service.backpropagate([clampedHigh], 5)
  assert.equal(clampedHigh.visits, 1)
  assert.equal(clampedHigh.value, 1, 'backpropagation must clamp rewards above 1')
  const clampedLow = { visits: 0, value: 0 }
  service.backpropagate([clampedLow], -3)
  assert.equal(clampedLow.visits, 1)
  assert.equal(clampedLow.value, 0, 'backpropagation must clamp rewards below 0')

  // 反例：非法评分输入必须被拒绝，且不能污染账本。
  assert.throws(() => service.relativeReward([]), TypeError)
  assert.throws(() => service.relativeReward(['']), TypeError)
  assert.throws(() => service.absoluteReward(['maybe']), TypeError)
  assert.throws(() => service.absoluteReward([1]), TypeError)
  assert.throws(() => service.finalReward('x', 0), TypeError)
  assert.throws(() => service.backpropagate([], 0.5), TypeError)
  assert.throws(() => service.uctScore({ visits: -1, value: 0 }, 1), TypeError)
  assert.throws(() => service.record(session.id, { answers: [], verdicts: ['yes'] }), TypeError)
  assert.throws(() => service.record(session.id, { answers: ['P1'], verdicts: ['maybe'] }), TypeError)
  assert.throws(() => service.record('', { answers: ['P1'], verdicts: ['yes'] }), TypeError)
  assert.throws(() => service.stats(''), TypeError)
  assert.equal(service.stats(session.id).rollouts, 2, 'rejected scoring input must not change the ledger')
  assert.equal(service.stats(session.id).meanReward, 0.5)

  // 重置只影响目标会话，提示统计随之归零。
  service.reset(session.id)
  const reset = service.stats(session.id)
  assert.equal(reset.rollouts, 0)
  assert.equal(reset.meanReward, 0)
  assert.equal(reset.lastReward, null)
  assert.equal(service.stats(otherSession.id).rollouts, 1, 'reset must not touch another session ledger')

  const assembledAfterReset = await ctx.systemPrompt.assemble({})
  const resetContext = rewardContexts(assembledAfterReset).find(
    (context) => typeof context.text === 'string' && context.text.includes('session=' + session.id)
  )
  assert.ok(resetContext, 'the reward context must still describe a reset session')
  const resetLine = statsLine(resetContext.text, session.id)
  assert.match(resetLine, /rollouts=0\b/)
  assert.match(resetLine, /meanReward=0\.0000\b/)
  assert.match(resetLine, /lastReward=(?:none|null|0\.0000)\b/)
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', 'this Entry must be admitted for evaluationFeedback')
  assert.equal(typeof entryId, 'string')
  const service = rewardServiceOf(ctx, assert)
  assert.equal(typeof runTask, 'function', 'integration must use the real Agent task runner')

  let firstSessionId

  // 第一回合：宿主在回合开始前写入一次真实评分，模型请求必须携带对应统计。
  await runTask({
    prompt: '报告当前运行时上下文中的奖励账本：会话、rollout 数、均值和最近一次奖励。',
    responses: ['已根据运行时上下文报告奖励账本。'],
    before(agent) {
      assert.equal(typeof agent.id, 'string')
      assert.equal(agent.session && agent.session.id, agent.id, 'the task must run in the native Agent session')
      const leaf = { visits: 0, value: 0 }
      const root = { visits: 0, value: 0 }
      const scored = service.record(agent.id, {
        answers: ['P1', 'P1', 'P1', 'P2'],
        verdicts: ['yes', 'yes', 'no', 'yes'],
        path: [leaf, root],
      })
      assert.equal(scored.reward, 0.75)
      assert.equal(leaf.visits, 1)
      assert.equal(root.value, 0.75)
      assert.equal(service.stats(agent.id).rollouts, 1)
    },
    async after(agent, { requests, events }) {
      firstSessionId = agent.id
      assert.ok(requests.length >= 1, 'the task must make a real model request')
      const text = textOfRequest(requests[0])
      const line = statsLine(text, agent.id)
      assert.ok(line.length > 0, 'the host-computed reward statistics must enter the real model request')
      assert.match(line, /rollouts=1\b/)
      assert.match(line, /meanReward=0\.7500\b/)
      assert.match(line, /lastReward=0\.7500\b/)
      assert.equal(occurrences(text, 'session=' + agent.id), 1, 'one request body must carry the statistics once')
      assert.equal(service.stats(agent.id).rollouts, 1, 'the Agent turn itself must not add rollouts')
      assert.ok(events.some((event) => event.type === 'turn/start'), 'the task must open a real turn')
      assert.ok(events.some((event) => event.type === 'turn/end'), 'the task must close a real turn')
      const assembled = await ctx.systemPrompt.assemble({})
      const merged = rewardContexts(assembled)
        .map((context) => (typeof context.text === 'string' ? context.text : ''))
        .join('\n')
      const assembledLine = statsLine(merged, agent.id)
      assert.ok(assembledLine.length > 0, 'the assembled prompt must summarize the same session')
      assert.equal(
        assembledLine.trim(),
        line.trim(),
        'model-visible reward text must equal the assembled context text'
      )
    },
  })

  // 第二回合：新的真实会话写入两次不同评分，模型请求必须反映更新后的账本而非陈旧统计。
  await runTask({
    prompt: '再次报告更新后的奖励账本：rollout 数、均值和最近一次奖励。',
    responses: ['已报告更新后的奖励账本。'],
    before(agent) {
      assert.ok(agent.id !== firstSessionId, 'each integration task must use a fresh real session')
      service.record(agent.id, {
        answers: ['P1', 'P1', 'P1', 'P2'],
        verdicts: ['yes', 'yes', 'no', 'yes'],
      })
      service.record(agent.id, {
        answers: ['P3', 'P3', 'P2', 'P1'],
        verdicts: ['no', 'no', 'no', 'no'],
      })
      assert.equal(service.stats(agent.id).rollouts, 2)
      assert.equal(service.stats(agent.id).meanReward, 0.5)
    },
    async after(agent, { requests }) {
      const text = textOfRequest(requests[0])
      const line = statsLine(text, agent.id)
      assert.ok(line.length > 0, 'updated reward statistics must enter the second real model request')
      assert.match(line, /rollouts=2\b/)
      assert.match(line, /meanReward=0\.5000\b/)
      assert.match(line, /lastReward=0\.2500\b/)
      assert.equal(occurrences(text, 'session=' + agent.id), 1, 'the updated statistics must appear once')
      assert.ok(
        !text.includes('session=' + agent.id + ' rollouts=1 '),
        'the second request must not reuse stale rollout counts'
      )
      assert.equal(service.stats(agent.id).rollouts, 2)
    },
  })
}