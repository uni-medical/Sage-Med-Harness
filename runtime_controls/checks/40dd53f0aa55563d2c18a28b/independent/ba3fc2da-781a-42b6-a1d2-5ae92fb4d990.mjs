// LOCKED: false
/**
 * 独立验收：healthcare-agent 的确定性 consultation planner 编排扩展。
 *
 * 论文控制流（Healthcare agent, npj AI 2025, Fig.1/Fig.3）：患者输入 -> Planner 判定
 * 任务（diagnosis / explanation / recommendation）与信息是否充分 -> diagnosis 且信息不足时
 * 走 Inquiry 并逐轮重算；信息充分 / 轮次预算耗尽 / 急症-伦理旗标时停止询问并转入直接回答。
 *
 * 本 Entry 声明为“编排扩展服务 + 前置提示段”，不替换 AgentFactory。因此：
 *  - runtimeCheck 在真实 Profile 中经 ctx.reflect.get 调用已注册服务，核对任务分类、
 *    coverage 阈值、急症优先级、轮次边界与有界询问循环的轮数/停止原因，并核对提示段注册。
 *  - integrationCheck 在另一个真实 Profile 中跑真实 Agent 回合，证明“当前计划”确实进入
 *    模型实际收到的系统提示（模型可见正文），且随真实对话变化、不残留上一任务计划，
 *    同时确认原生 Agent 句柄未被替换。
 *
 * 不导入旧源码纯函数、不构造 fake ctx、不发起外部模型请求。
 */

const SERVICE_NAME = 'healthcarePlanner'
const SECTION_NAME = 'healthcare-planner-plan'

/** 只读取模型请求 messages[].content 中的文本块，避免来源元数据或跨请求历史造成重复计数。 */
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

function countMatches(text, pattern) {
  const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'
  const global = new RegExp(pattern.source, flags)
  let count = 0
  while (global.exec(text)) count += 1
  return count
}

const TASK_RE = (label) => new RegExp('task["\']?\\s*[:=]\\s*["\']?' + label)
const INQUIRY_RE = (value) => new RegExp('needsInquiry["\']?\\s*[:=]\\s*["\']?' + value)
const STOP_RE = (reason) => new RegExp('stopReason["\']?\\s*[:=]\\s*["\']?' + reason)

function plannerService(ctx, assert) {
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'runtimeCheck/integrationCheck needs the real DSH ctx.reflect')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'orchestration service ' + SERVICE_NAME + ' must be registered in the live host registry')
  for (const method of ['plan', 'runLoop', 'render']) assert.equal(typeof service[method], 'function', 'registered planner service is missing ' + method + '()')
  assert.ok(service.config && Number.isInteger(service.config.minCoverage) && Number.isInteger(service.config.maxRounds), 'planner service must expose integer minCoverage/maxRounds config')
  assert.ok(service.config.minCoverage >= 1, 'coverage threshold must require at least one probe')
  assert.ok(service.config.maxRounds >= 1, 'round budget must be positive')
  return service
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration', 'entry role must stay orchestration')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the checked entry')

  const planner = plannerService(ctx, assert)

  // 1) diagnosis + 信息不足 -> 必须继续询问；coverage 逐项独立核算（“headache”只命中 location）。
  const inquiryPlan = planner.plan({latestMessage: 'I have a headache and fever.' })
  assert.equal(inquiryPlan.task, 'diagnosis', 'symptom description with fever must classify as diagnosis')
  assert.equal(inquiryPlan.needsInquiry, true, 'diagnosis with one coverage probe and threshold 2 must request inquiry')
  assert.equal(inquiryPlan.stopReason, 'insufficient-information')
  assert.equal(inquiryPlan.emergency, null)
  assert.equal(inquiryPlan.coverage.count, 1, 'coverage must count exactly the satisfied probes')
  assert.ok(inquiryPlan.coverage.satisfied.includes('location'), 'coverage must record the location probe satisfied by “headache”')
  assert.equal(inquiryPlan.scores.diagnosis, 2, 'diagnosis cues: ache + fever')

  // 2) 同一输入必须确定性；不同任务输入必须改变分类与是否询问。
  const repeat = planner.plan({latestMessage: 'I have a headache and fever.' })
  assert.deepEqual(repeat, inquiryPlan, 'planner must be deterministic for identical input')

  const explanationPlan = planner.plan({latestMessage: 'What does hypertension mean?' })
  assert.equal(explanationPlan.task, 'explanation')
  assert.equal(explanationPlan.needsInquiry, false)
  assert.equal(explanationPlan.stopReason, 'direct-answer')

  const recommendationPlan = planner.plan({latestMessage: 'What should I do to relieve a sore throat?' })
  assert.equal(recommendationPlan.task, 'recommendation')
  assert.equal(recommendationPlan.needsInquiry, false)
  assert.equal(recommendationPlan.stopReason, 'direct-answer')

  // 3) diagnosis + 信息充分 -> 停止询问。独立计数：duration(2 个模式) + severity + location + medication。
  const sufficientPlan = planner.plan({latestMessage: 'I have had a severe headache for 3 days, I am taking ibuprofen.' })
  assert.equal(sufficientPlan.task, 'diagnosis')
  assert.equal(sufficientPlan.coverage.count, 4, 'coverage must count duration/severity/location/medication once each')
  assert.ok(sufficientPlan.coverage.count >= planner.config.minCoverage)
  assert.equal(sufficientPlan.needsInquiry, false)
  assert.equal(sufficientPlan.stopReason, 'sufficient-information')

  // 4) 急症优先于任务类型与直接回答。
  const emergencyPlan = planner.plan({latestMessage: 'I have chest pain and cannot breathe.' })
  assert.equal(emergencyPlan.task, 'diagnosis')
  assert.equal(emergencyPlan.emergency, 'chest pain')
  assert.equal(emergencyPlan.needsInquiry, false)
  assert.equal(emergencyPlan.stopReason, 'emergency')
  const emergencyExplanation = planner.plan({latestMessage: 'What does chest pain mean?' })
  assert.equal(emergencyExplanation.task, 'explanation')
  assert.equal(emergencyExplanation.stopReason, 'emergency', 'emergency must win over the direct-answer branch')

  // 5) 轮次预算边界：maxRounds-1 继续询问，maxRounds 停止并标记预算耗尽。
  const maxRounds = planner.config.maxRounds
  const beforeBudget = planner.plan({latestMessage: 'I feel dizzy.', round: maxRounds - 1 })
  assert.equal(beforeBudget.coverage.count, 0)
  assert.equal(beforeBudget.needsInquiry, true, 'below the round budget with no coverage must keep inquiring')
  assert.equal(beforeBudget.stopReason, 'insufficient-information')
  const atBudget = planner.plan({latestMessage: 'I feel dizzy.', round: maxRounds })
  assert.equal(atBudget.needsInquiry, false, 'reaching maxRounds must stop inquiry')
  assert.equal(atBudget.stopReason, 'round-budget-exhausted')

  // 6) 有界询问循环：真正按轮重算 Planner 并给出可核算的轮数。
  let emergencyQuestions = 0
  const emergencyLoop = planner.runLoop({latestMessage: 'I have chest pain and cannot breathe.' }, () => { emergencyQuestions += 1; return 'Any other symptoms?' })
  assert.equal(emergencyQuestions, 0, 'emergency plan must stop the loop before asking another question')
  assert.equal(emergencyLoop.rounds, 0)
  assert.equal(emergencyLoop.transcript.length, 0)
  assert.equal(emergencyLoop.finalPlan.stopReason, 'emergency')

  let sufficientQuestions = 0
  const sufficientLoop = planner.runLoop({latestMessage: 'I have had a severe headache for 3 days, I am taking ibuprofen.' }, () => { sufficientQuestions += 1; return 'Any other symptoms?' })
  assert.equal(sufficientQuestions, 0, 'sufficient information must stop the loop before asking another question')
  assert.equal(sufficientLoop.rounds, 0)
  assert.equal(sufficientLoop.transcript.length, 0)
  assert.equal(sufficientLoop.finalPlan.stopReason, 'sufficient-information')

  const noQuestion = planner.runLoop({latestMessage: 'I have a headache.' }, () => null)
  assert.equal(noQuestion.rounds, 0)
  assert.equal(noQuestion.transcript.length, 1)
  assert.equal(noQuestion.transcript[0].stopped, 'no-question')
  assert.equal(noQuestion.finalPlan.needsInquiry, true, 'a null question must not fabricate a plan change')

  const noReply = planner.runLoop({latestMessage: 'I have a headache.' }, () => 'Can you tell me more?')
  assert.equal(noReply.rounds, 0)
  assert.equal(noReply.transcript.length, 2, 'a missing patient reply terminates with a no-reply record')
  assert.equal(noReply.transcript[1].stopped, 'no-reply')

  const progressing = planner.runLoop(
    {latestMessage: 'I have a headache.', replies: ['It has lasted for 3 days.'] },
    () => 'Can you tell me more?',
  )
  assert.equal(progressing.rounds, 1, 'one reply that completes coverage must end after exactly one loop round')
  assert.equal(progressing.transcript.length, 1)
  assert.equal(progressing.transcript[0].question, 'Can you tell me more?')
  assert.equal(progressing.transcript[0].plan.needsInquiry, true, 'round 0 plan must request inquiry before the reply')
  assert.equal(progressing.finalPlan.round, 1)
  assert.equal(progressing.finalPlan.coverage.count, 2, 'memory + reply must jointly satisfy duration and location')
  assert.equal(progressing.finalPlan.needsInquiry, false)
  assert.equal(progressing.finalPlan.stopReason, 'sufficient-information')

  const exhausting = planner.runLoop(
    {latestMessage: 'I feel dizzy.', replies: Array.from({length: maxRounds + 2}, () => 'It hurts.') },
    () => 'Can you tell me more?',
  )
  assert.equal(exhausting.rounds, maxRounds, 'loop must stop exactly at the configured maxRounds budget')
  assert.equal(exhausting.transcript.length, maxRounds, 'every budgeted round must record one planner decision')
  assert.ok(exhausting.transcript.every((entry) => entry.plan.needsInquiry === true), 'each round before the budget must re-run the planner and keep inquiring')
  assert.equal(exhausting.finalPlan.round, maxRounds)
  assert.equal(exhausting.finalPlan.needsInquiry, false)
  assert.equal(exhausting.finalPlan.stopReason, 'round-budget-exhausted')

  // 7) 渲染与错误边界。
  const rendered = planner.render(inquiryPlan)
  assert.equal(typeof rendered, 'string')
  assert.equal(countMatches(rendered, TASK_RE('diagnosis')), 1)
  assert.equal(countMatches(rendered, INQUIRY_RE('true')), 1)
  assert.equal(countMatches(rendered, STOP_RE('insufficient-information')), 1)
  assert.match(rendered, /coverage:\s*1/)

  assert.throws(() => planner.plan(null), TypeError)
  assert.throws(() => planner.plan({latestMessage: '   ' }), TypeError)
  assert.throws(() => planner.plan({latestMessage: 'hello', memory: 'not-an-array' }), TypeError)
  assert.throws(() => planner.plan({latestMessage: 'hello', memory: [1] }), TypeError)
  assert.throws(() => planner.runLoop(null, () => 'q'), TypeError)
  assert.throws(() => planner.runLoop({latestMessage: 'hello' }, 'not-a-function'), TypeError)
  assert.throws(() => planner.render(null), TypeError)

  // 8) 声明的提示段必须真实注册进宿主 systemPrompt；正文由运行时求值。
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(assembled.sections), 'systemPrompt.assemble must return sections')
  const section = assembled.sections.find((candidate) => candidate.name === SECTION_NAME)
  assert.ok(section, 'declared prompt section ' + SECTION_NAME + ' must be registered with the host')
  assert.equal(typeof section.text, 'string')
  assert.ok(section.text.length > 0, 'planner prompt section must render non-empty text')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'orchestration', 'entry role must stay orchestration')
  assert.ok(typeof entryId === 'string' && entryId.length > 0)
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real runTask driver')
  const planner = plannerService(ctx, assert)

  // 真实宿主服务调用：提示段注册于当前 Profile，且 planner 规则对同一患者输入给出确定答案。
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(assembled.sections), 'systemPrompt.assemble must run against the real host')
  const expected = planner.plan({latestMessage: 'I have a headache and fever.' })
  assert.equal(expected.task, 'diagnosis')
  assert.equal(expected.needsInquiry, true)

  const assertNativeAgent = (agent) => {
    assert.equal(typeof agent.id, 'string')
    assert.ok(agent.session && agent.session.id === agent.id, 'task must run on a real session-backed native Agent')
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) assert.equal(typeof agent[method], 'function', 'native Agent interface missing ' + method)
    assert.equal(ctx.agents.get(agent.id)?.id, agent.id, 'native Agent must be published in the host agent registry')
  }

  const runPlannedTask = async (prompt, reply, checkPrompt) => {
    return runTask({
      prompt,
      responses: [reply],
      before: async (agent) => {
        assertNativeAgent(agent)
      },
      after: async (agent, {requests, events}) => {
        assertNativeAgent(agent)
        assert.ok(requests.length > 0, 'turn must issue a real model request')
        assert.ok(events.some((event) => event.type === 'turn/start') && events.some((event) => event.type === 'turn/end'))
        const text = requestText(requests[0])
        assert.ok(text.length > 0, 'first model request must expose prompt text')
        checkPrompt(text, requests[0])
      },
    })
  }

  // 阶段 A：真实诊断性主诉。模型可见系统提示必须携带该轮 Planner 决策，且只出现一次。
  await runPlannedTask(
    'I have a headache and fever.',
    'Please tell me how long the headache has lasted.',
    (text, request) => {
      assert.equal(countMatches(text, TASK_RE('diagnosis')), 1, 'the diagnosis plan must reach the model exactly once: ' + text.slice(-800))
      assert.equal(countMatches(text, INQUIRY_RE('true')), 1, 'the pending-inquiry decision must reach the model exactly once')
      assert.equal(countMatches(text, STOP_RE('insufficient-information')), 1, 'the stop reason for pending inquiry must reach the model')
      assert.equal(countMatches(text, TASK_RE('explanation')), 0, 'unrelated task labels must not be injected')
      assert.ok(Array.isArray(request.tools), 'model request must carry the real tool declarations')
    },
  )

  // 阶段 B：真实解释类提问。计划必须随真实对话改变，不能沿用上一任务的 diagnosis 计划。
  await runPlannedTask(
    'What does hypertension mean?',
    'Hypertension means persistently elevated blood pressure.',
    (text) => {
      assert.equal(countMatches(text, TASK_RE('explanation')), 1, 'the explanation plan must reach the model: ' + text.slice(-800))
      assert.equal(countMatches(text, INQUIRY_RE('false')), 1, 'explanation must be planned as a direct answer')
      assert.equal(countMatches(text, STOP_RE('direct-answer')), 1)
      assert.equal(countMatches(text, TASK_RE('diagnosis')), 0, 'previous task plan must not leak into a new Agent turn')
      assert.equal(countMatches(text, STOP_RE('insufficient-information')), 0, 'stale inquiry plan must be replaced')
    },
  )

  // 阶段 C：真实急症主诉。Planner 的 emergency 旗标必须让模型看到停止询问并升级处理。
  await runPlannedTask(
    'I have chest pain and cannot breathe.',
    'This may be an emergency; please call emergency services now.',
    (text) => {
      assert.equal(countMatches(text, STOP_RE('emergency')), 1, 'emergency stop reason must reach the model: ' + text.slice(-800))
      assert.equal(countMatches(text, INQUIRY_RE('false')), 1, 'emergency must disable further inquiry')
      assert.match(text, /emergency["\']?\s*[:=]\s*["\']?chest pain/, 'the detected emergency cue must be surfaced')
    },
  )
}