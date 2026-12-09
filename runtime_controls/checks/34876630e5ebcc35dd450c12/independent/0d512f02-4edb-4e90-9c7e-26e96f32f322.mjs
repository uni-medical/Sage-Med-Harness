// LOCKED: false
/**
 * 独立验收：MAC 共识讨论编排（orchestration 角色）。
 *
 * 论文依据（Chen et al., npj Digit Med 2025;8:159）：
 * - admin 一次性给出病例与任务；1 个 supervisor 主持并监督讨论；
 * - N 个 doctor 无固定顺序轮流发言，每轮给出诊断推理、评论他人意见、修订输出；
 * - supervisor 判定共识或达到最大轮数（论文为 13 轮）时终止，并汇总最终诊断与建议检查。
 *
 * 控制流程结论：本机制负责决定“下一位模型发言者”与“是否终止对话”，属于会改变
 * 模型调用序列的控制算法，因此除服务状态机外，还必须在真实 Agent 回合中证明该
 * 决策实际驱动了后续模型请求与终止，而不是仅注册一个未被执行的服务或静态提示。
 *
 * 本文件只通过当前 Profile 中已加载的真实服务 / 真实宿主接口验证，不导入插件源码，
 * 不硬编码 Entry hash，也不复制安装自测。
 */

const SERVICE_KEY = 'macOrchestrator'

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== ''
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && (b.type === undefined || b.type === 'text') && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function messageText(message) {
  if (!message) return ''
  if (typeof message.content !== 'undefined') return contentText(message.content)
  return ''
}

function requestText(request) {
  const messages = Array.isArray(request) ? request : (request && request.messages) || []
  if (!Array.isArray(messages)) return ''
  return messages.map(messageText).filter(Boolean).join('\n')
}

function lastMessageText(request) {
  const messages = Array.isArray(request) ? request : (request && request.messages) || []
  if (!Array.isArray(messages) || messages.length === 0) return ''
  const text = messageText(messages[messages.length - 1])
  return isNonEmptyString(text) ? text : requestText(request)
}

function markerLine(text) {
  const line = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length >= 12)
  return line || ''
}

function eventList(events) {
  if (Array.isArray(events)) return events
  if (events && Array.isArray(events.events)) return events.events
  return []
}

function assistantCount(events) {
  return eventList(events).filter((e) => e && e.type === 'assistant/message').length
}

function rosterIds(roster) {
  return Array.isArray(roster) ? roster.map((r) => r && r.id).filter(isNonEmptyString) : []
}

function doctorIdsOf(state) {
  const ids = state && Array.isArray(state.doctorIds) ? state.doctorIds.filter(isNonEmptyString) : []
  if (ids.length > 0) return ids
  return (state && Array.isArray(state.roster) ? state.roster : [])
    .filter((r) => r && r.role === 'doctor' && isNonEmptyString(r.id))
    .map((r) => r.id)
}

/** 读取真实服务；服务必须由当前 Profile 的插件通过 ctx.provide 发布。 */
function orchestrator(ctx) {
  const service = ctx.reflect.get(SERVICE_KEY)
  if (!service) throw new Error(`service ${SERVICE_KEY} is not published by the installed plugin`)
  return service
}

/**
 * 真实宿主行为检查：直接调用已加载的编排服务，验证配置输入 → 状态/输出变化，
 * 并验证注册的 prompt section 进入真实系统提示。
 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration')
  const svc = orchestrator(ctx)

  assert.equal(typeof svc.start, 'function', 'service must expose start')
  assert.equal(typeof svc.nextSpeaker, 'function', 'service must expose nextSpeaker')
  assert.equal(typeof svc.advance, 'function', 'service must expose advance')
  assert.equal(typeof svc.shouldStop, 'function', 'service must expose shouldStop')
  assert.equal(typeof svc.summarize, 'function', 'service must expose summarize')

  // 配置输入 → roster 输出：doctor 数量必须由配置决定。
  const twoDoctors = svc.start({ doctorCount: 2, maxRounds: 4, consensusThreshold: 2, requireSupervisor: true })
  const threeDoctors = svc.start({ doctorCount: 3, maxRounds: 4 })
  assert.equal(doctorIdsOf(twoDoctors).length, 2, 'doctorCount=2 must produce two doctor speakers')
  assert.equal(doctorIdsOf(threeDoctors).length, 3, 'doctorCount=3 must produce three doctor speakers')
  const ids = doctorIdsOf(twoDoctors)
  assert.deepEqual(ids, ['doctor-1', 'doctor-2'], 'doctors must be identified deterministically')
  const roster = rosterIds(twoDoctors.roster)
  assert.equal(roster.filter((id) => id === 'admin').length, 1, 'roster must contain exactly one admin')
  assert.equal(roster.filter((id) => id === 'supervisor').length, 1, 'roster must contain exactly one supervisor')

  // 轮转调度：下一位发言者按轮次确定性轮转。
  assert.equal(svc.nextSpeaker(twoDoctors), ids[0], 'round 0 speaker must be the first doctor')
  assert.throws(
    () => svc.advance(twoDoctors, { speakerId: ids[1], reasoning: 'out of order' }),
    /speaker|doctor/i,
    'advancing a speaker that is not scheduled must be rejected',
  )
  let d = svc.advance(twoDoctors, { speakerId: ids[0], reasoning: 'first pass', claimsConsensus: false })
  assert.equal(d.round, 1, 'one utterance must advance exactly one round')
  assert.equal(svc.nextSpeaker(d), ids[1], 'round 1 speaker must rotate to the second doctor')
  assert.equal(svc.shouldStop(d).stop, false, 'discussion must continue before consensus or max rounds')

  // 共识累计 → 终止（阈值由配置决定，此处独立计算：2 个 doctor 都声明才停）。
  d = svc.advance(d, { speakerId: ids[1], reasoning: 'second pass', revision: 'rev-2', claimsConsensus: true })
  assert.equal(d.consensusCount, 1, 'one consensus claim out of two must be accumulated')
  assert.equal(d.shouldStop(d).stop, false, 'one of two claims must not stop the discussion')
  d = svc.advance(d, { speakerId: ids[0], reasoning: 'third pass', revision: 'rev-3', claimsConsensus: true })
  assert.equal(d.consensusCount, 2)
  assert.equal(d.stopped, true, 'reaching the consensus threshold must stop the discussion')
  assert.equal(d.stopReason, 'doctor-consensus')
  assert.equal(svc.nextSpeaker(d), null, 'a stopped discussion has no next speaker')
  assert.throws(() => svc.advance(d, { speakerId: ids[0], reasoning: 'after stop' }), /stop/i, 'stopped discussion must reject further turns')
  const summary = svc.summarize(d)
  assert.equal(summary.positions.length, 2, 'summary must contain one latest position per doctor')
  assert.equal(summary.positions.find((p) => p.doctorId === ids[0]).revision, 'rev-3', 'summary must keep the latest revision per doctor')
  assert.equal(summary.positions.find((p) => p.doctorId === ids[1]).revision, 'rev-2', 'summary must keep each doctor latest revision')

  // 最大轮数边界：maxRounds=2 且无共识时必须恰好第 2 轮终止。
  let capped = svc.start({ doctorCount: 1, maxRounds: 2, consensusThreshold: 1 })
  capped = svc.advance(capped, { speakerId: doctorIdsOf(capped)[0], reasoning: 'round one' })
  assert.equal(capped.stopped, false, 'round 1 of 2 must not stop')
  capped = svc.advance(capped, { speakerId: doctorIdsOf(capped)[0], reasoning: 'round two' })
  assert.equal(capped.stopped, true, 'reaching maxRounds must stop the discussion')
  assert.equal(capped.stopReason, 'max-rounds')

  // supervisor 终止判定 + 无 supervisor 配置的边界。
  let supervised = svc.start({ doctorCount: 2, maxRounds: 13, consensusThreshold: 2 })
  assert.equal(supervised.stopped, false, 'fresh discussion must be open')
  supervised = svc.declareConsensus(supervised)
  assert.equal(supervised.stopped, true, 'supervisor consensus must terminate the discussion')
  assert.equal(supervised.stopReason, 'supervisor-consensus')
  const noSupervisor = svc.start({ doctorCount: 1, maxRounds: 3, requireSupervisor: false })
  assert.equal(rosterIds(noSupervisor.roster).includes('supervisor'), false, 'supervisor must be absent when disabled')
  assert.throws(() => svc.declareConsensus(noSupervisor), /supervisor/i, 'supervisor consensus must be rejected when disabled')

  // 配置校验（反例）：非法配置不得被静默接受。
  assert.throws(() => svc.start({ maxRounds: 0 }), /maxRounds/)

  // 真实系统提示：带前缀的协议 section 必须进入组装结果，并反映当前配置的终止规则。
  const assembled = await ctx.systemPrompt.assemble({})
  const sections = (assembled && assembled.sections) || []
  const section = sections.find((s) => s && isNonEmptyString(s.name) && s.name.startsWith(SERVICE_KEY))
  assert.ok(section, `system prompt must expose a prefixed section for ${SERVICE_KEY}`)
  const activeConfig = (svc.start() || {}).config || svc.config
  assert.ok(activeConfig && Number.isInteger(activeConfig.maxRounds), 'service must expose the active round limit')
  assert.ok(Number.isInteger(activeConfig.doctorCount), 'service must expose the active doctor count')
  assert.ok(String(section.text).includes(String(activeConfig.maxRounds)), 'protocol prompt must state the configured round limit')
  assert.ok(String(section.text).includes(String(activeConfig.doctorCount)), 'protocol prompt must state the configured doctor count')
}

/**
 * 真实 Agent 集成检查：确定性模型只回复普通文本（不发工具调用），原生循环在单条
 * 文本后即结束回合。若编排机制真正驱动执行，则它必须按 MAC 协议唤醒后续发言者，
 * 使该回合出现多次模型请求，并在终止判定处停止。
 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration')
  const svc = orchestrator(ctx)
  const assembled = await ctx.systemPrompt.assemble({})
  const section = ((assembled && assembled.sections) || []).find(
    (s) => s && isNonEmptyString(s.name) && s.name.startsWith(SERVICE_KEY),
  )
  assert.ok(section, 'MAC protocol section must be registered in the real system prompt')
  const marker = markerLine(section.text)
  assert.ok(marker, 'MAC protocol section must carry text')

  // 由真实服务推导调度/终止参数，而不是硬编码本稿配置。
  const probe = svc.start()
  const cfg = (probe && probe.config) || svc.config
  assert.ok(cfg && Number.isInteger(cfg.maxRounds) && cfg.maxRounds >= 1, 'service must expose a valid round limit')
  const ids = doctorIdsOf(probe)
  assert.ok(ids.length >= 1, 'service must expose at least one doctor id')
  const maxRounds = cfg.maxRounds
  const responses = []
  for (let i = 0; i < maxRounds + 5; i += 1) {
    responses.push(`第${i + 1}轮会诊：考虑感染性疾病，建议完善血培养与影像学检查，并继续观察病情演变。`)
  }

  let beforeState = null
  const result = await runTask({
    prompt:
      '请按已加载的多智能体会诊协议处理以下病例：反复发热伴关节痛三周。'
      + '由各医生依次给出诊断推理、评论他人意见并修订输出，最终给出最可能诊断与建议检查。',
    responses,
    before(agent) {
      assert.ok(agent, 'runTask must provide the real agent')
      // 真实服务调用：确认编排器可为该回合建立讨论并给出首位发言者。
      beforeState = svc.start()
      assert.ok(doctorIdsOf(beforeState).length >= 1, 'orchestrator must be able to schedule a discussion')
    },
    after(agent, { requests, events }) {
      assert.ok(agent, 'runTask must provide the real agent to after()')
      const list = Array.isArray(requests) ? requests : []
      assert.ok(list.length >= 2, `MAC orchestration must drive more than one model request, got ${list.length}`)
      assert.ok(
        list.length <= maxRounds + 2,
        `driven requests (${list.length}) must respect the configured cap of ${maxRounds} rounds`,
      )
      assert.ok(list.length < responses.length, 'the termination decision must stop the turn before all deterministic responses are consumed')

      const texts = list.map(requestText)
      for (let i = 0; i < texts.length; i += 1) {
        assert.ok(texts[i].includes(marker), `request ${i + 1} must carry the MAC protocol context`)
      }

      // 调度：后续发言者的请求必须由编排器新注入（普通文本回合不会自发产生这些请求），
      // 且 roster 中每个 doctor 都必须被实际调度发言。
      const deltas = list.slice(1).map(lastMessageText)
      assert.ok(deltas.every(isNonEmptyString), 'each driven request must add a new orchestration message')
      assert.ok(new Set(deltas).size === deltas.length, 'driven requests must not repeat the same orchestration message')
      const injected = deltas.join('\n')
      for (const id of ids) {
        assert.ok(injected.includes(id), `doctor ${id} must be scheduled by the orchestrator during the turn`)
      }

      // 持久化：驱动出的多轮必须在真实会话事件中留下多条 assistant 消息。
      assert.ok(assistantCount(events) >= 2, 'driven turns must persist multiple assistant messages')
    },
  })

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 2, 'runTask must return the real model requests')
}