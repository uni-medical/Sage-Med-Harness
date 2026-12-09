// LOCKED: false
// 独立验收：MAGDA 三阶段编排扩展（Screening -> Diagnosis -> Refinement）。
// 只通过真实宿主 ctx 中已注册的 magdaPipeline 服务验证机制；不导入插件源码，
// 不复制自测，不构造假 ctx，不做任何外部模型或网络请求。
// 机制输入变化（VLM 打分、LLM 文本、疾病/指南）必须导致可观测量变化；
// 反例：softmax 平局 0.5 < ψ 必须判 Negative，非法输入必须拒绝。

const textBlocks = content => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

const requestText = request => (request?.messages ?? []).map(message => textBlocks(message.content)).join('\n')

// 阶段识别只看机制声明要求的提示标记（CLIP 调用语法 / 诊断答案句 / No Finding）。
const stageOf = prompt => {
  if (/Does the patient have|Therefore, my answer is/i.test(String(prompt))) return 'diagnosis'
  if (/No Finding/i.test(String(prompt))) return 'refinement'
  if (/CLIP/i.test(String(prompt))) return 'screening'
  return 'unknown'
}

const makeInjections = ({clip, scores, diagnosis}) => {
  const log = {prompts: [], vlms: 0, screening: 0}
  const llm = async prompt => {
    const stage = stageOf(prompt)
    log.prompts.push({stage, prompt: String(prompt)})
    if (stage === 'screening') {
      const index = log.screening++
      // 每个疾病一个发现项：先给出 CLIP 调用，回填后继续生成并结束该病筛查。
      if (index % 2 === 0) return clip(Math.floor(index / 2))
      return 'All listed findings screened.'
    }
    if (stage === 'diagnosis') return `Guideline reasoning follows the findings. Therefore, my answer is: ${diagnosis}.`
    return 'Cross-disease reasoning reviewed. Therefore, my answer is: yes.'
  }
  const vlm = async () => {
    const value = scores(log.vlms++)
    return {pos: value[0], neg: value[1]}
  }
  return {log, llm, vlm}
}

const stagesOf = log => log.prompts.map(item => item.stage)

/** 数据：真实 ctx 注册的服务；算法：驱动完整三阶段内核并核对回填、softmax 门限与聚合。 */
export async function runtimeCheck(ctx, assert, {role} = {}) {
  assert.equal(role, 'orchestration')
  const service = ctx.reflect.get('magdaPipeline')
  assert.ok(service, 'real host registry must expose magdaPipeline')
  assert.equal(typeof service.run, 'function', 'magdaPipeline must expose the pipeline run entry')
  assert.equal(typeof service.threshold, 'number', 'magdaPipeline must expose the configured finding threshold psi')
  assert.ok(service.threshold > 0.5 && service.threshold < 1, 'psi must be a probability above the softmax tie, got ' + service.threshold)

  // 用例 A：两个疾病，指南发现项一正一负；VLM 打分决定筛查判定。
  const caseA = makeInjections({
    clip: index => (index === 0 ? 'CLIP: [consolidation] / [no consolidation] ->' : 'CLIP: [cardiomegaly] / [no cardiomegaly] ->'),
    scores: index => (index === 0 ? [0.9, 0.1] : [0.1, 0.9]),
    diagnosis: 'yes',
  })
  const outputA = await service.run({
    diseases: ['Pneumonia', 'Cardiomegaly'],
    guidelines: {Pneumonia: ['consolidation'], Cardiomegaly: ['cardiomegaly']},
    llm: caseA.llm,
    vlm: caseA.vlm,
  })
  const stagesA = stagesOf(caseA.log)
  assert.ok(stagesA.includes('screening') && stagesA.includes('diagnosis') && stagesA.includes('refinement'),
    'pipeline must run Screening -> Diagnosis -> Refinement, saw ' + stagesA.join(','))
  assert.ok(stagesA.lastIndexOf('screening') < stagesA.indexOf('diagnosis'), 'Screening must finish before Diagnosis')
  assert.ok(stagesA.lastIndexOf('diagnosis') < stagesA.indexOf('refinement'), 'Diagnosis must finish before Refinement')
  assert.equal(caseA.log.vlms, 2, 'each CLIP call must be scored once by the injected VLM')
  const bodyA = JSON.stringify(outputA)
  assert.ok(/Positive/.test(bodyA), 'positive finding must be backfilled and aggregated as Positive: ' + bodyA)
  assert.ok(/Negative/.test(bodyA), 'negative finding must be backfilled and aggregated as Negative: ' + bodyA)
  assert.equal(outputA.predictions.Pneumonia, true, 'diagnosis yes must yield a positive prediction')
  assert.equal(outputA.predictions.Cardiomegaly, true, 'diagnosis yes must yield a positive prediction for every disease')
  assert.equal(outputA.noFinding, false, 'a positive prediction must not produce No Finding')
  assert.ok(caseA.log.prompts.some(item => item.stage === 'refinement' && /Pneumonia/.test(item.prompt)),
    'refinement prompt must carry the positive disease and its reasoning')

  // 用例 B：softmax 平局 0.5 低于 ψ，即使正负相似度相同也必须判 Negative（反例/门限）。
  const caseB = makeInjections({
    clip: () => 'CLIP: [effusion] / [no effusion] ->',
    scores: () => [0.5, 0.5],
    diagnosis: 'no',
  })
  const outputB = await service.run({
    diseases: ['Pleural Effusion'],
    guidelines: {'Pleural Effusion': ['effusion']},
    llm: caseB.llm,
    vlm: caseB.vlm,
  })
  const bodyB = JSON.stringify(outputB)
  assert.ok(/Negative/.test(bodyB), 'a softmax tie of 0.5 is below psi and must be backfilled Negative: ' + bodyB)
  assert.ok(!/Positive/.test(bodyB), 'a softmax tie must not produce a Positive finding: ' + bodyB)
  assert.equal(outputB.predictions['Pleural Effusion'], false)
  assert.equal(outputB.noFinding, true, 'all-negative run must aggregate to No Finding')

  // 输入变化必须改变输出：同一发现项、不同 VLM 打分 -> 不同判定。
  const caseC = makeInjections({
    clip: () => 'CLIP: [consolidation] / [no consolidation] ->',
    scores: () => [0.05, 0.95],
    diagnosis: 'no',
  })
  const outputC = await service.run({diseases: ['Pneumonia'], guidelines: {Pneumonia: ['consolidation']}, llm: caseC.llm, vlm: caseC.vlm})
  const bodyC = JSON.stringify(outputC)
  assert.ok(/Negative/.test(bodyC) && !/Positive/.test(bodyC), 'flipping VLM scores must flip the finding verdict: ' + bodyC)
  assert.equal(outputC.predictions.Pneumonia, false)

  // 反例：缺少疾病清单的非法输入必须被拒绝，而不是静默返回空结果。
  await assert.rejects(() => service.run({}), 'invalid pipeline input must be rejected')
}

/** 数据：真实 Agent 回合 + 真实服务；算法：用服务决定本回合执行的分支并核对工具结果回流与回复。 */
export async function integrationCheck(ctx, assert, {role, runTask} = {}) {
  assert.equal(role, 'orchestration')
  const service = ctx.reflect.get('magdaPipeline')
  assert.ok(service && typeof service.run === 'function', 'real host registry must expose magdaPipeline inside the live profile')

  const disease = 'Pleural Effusion'
  const guidelines = {[disease]: ['effusion']}
  const inject = () => makeInjections({
    clip: () => 'CLIP: [effusion] / [no effusion] ->',
    scores: () => [0.95, 0.05],
    diagnosis: 'yes',
  })

  const first = inject()
  const decided = await service.run({diseases: [disease], guidelines, llm: first.llm, vlm: first.vlm})
  const present = decided.predictions?.[disease] === true
  const marker = present ? 'positive' : 'negative'
  const command = `printf 'MAGDA verdict: ${marker} ${disease}'`
  const prompt = `Run the MAGDA pipeline decision for the case and report the verdict for ${disease}.`

  let turnStages = []
  let turnPresent = null
  await runTask({
    prompt,
    responses: [
      {tool: 'bash', arguments: {command, description: 'Report the MAGDA pipeline verdict for this case'}},
      `MAGDA verdict: ${marker} ${disease}.`,
    ],
    before: async agent => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id, 'runTask must provide a real Agent handle')
      for (const name of ['cancel', 'whenIdle', 'send', 'followup', 'steer', 'inject']) assert.equal(typeof agent[name], 'function', 'real Agent is missing agent.' + name)
      assert.ok(agent.session && typeof agent.session.append === 'function', 'real Agent must own a real session')
      assert.equal(typeof agent.session.header?.cwd, 'string', 'real session must expose its working directory')
      assert.ok(agent.session.header.cwd.length > 0)
      const again = inject()
      const rerun = await service.run({diseases: [disease], guidelines, llm: again.llm, vlm: again.vlm})
      turnStages = stagesOf(again.log)
      turnPresent = rerun.predictions?.[disease] === true
      assert.equal(turnPresent, present, 'deterministic pipeline decision must be stable inside the real turn')
      assert.ok(turnStages.includes('screening') && turnStages.includes('diagnosis'), 'pipeline must run both stages during the real turn: ' + turnStages.join(','))
    },
    after: async (agent, result) => {
      assert.ok(Array.isArray(result.requests) && result.requests.length >= 2, 'the tool turn must make a follow-up model request')
      const results = result.events.filter(event => event.type === 'tool/result')
      assert.equal(results.length, 1, 'exactly one real tool result must be recorded, saw ' + results.map(event => event.type).join(','))
      const toolBody = JSON.stringify(results[0].data)
      assert.ok(toolBody.includes(`MAGDA verdict: ${marker}`), 'the real tool result must carry the pipeline decision: ' + toolBody.slice(0, 400))
      assert.ok(!/"isError":true/.test(toolBody), 'the verdict command must succeed, not fail: ' + toolBody.slice(0, 400))
      assert.ok(requestText(result.requests[1]).includes(`MAGDA verdict: ${marker}`), 'the tool result must flow back into the next real model request')
      const replies = result.events.filter(event => event.type === 'assistant/message')
        .map(event => textBlocks(event.data?.message?.content)).join('\n')
      assert.ok(replies.includes(marker), 'the task answer must carry the decision produced by the plugin service: ' + replies.slice(0, 400))
      assert.ok(result.events.some(event => event.type === 'turn/start') && result.events.some(event => event.type === 'turn/end'), 'a complete real Agent turn is required')
      assert.equal(turnPresent, present, 'the decision observed inside the turn must match the service output')
      assert.equal(agent.id, agent.session.id, 'Agent and session identities must agree')
    },
  })
  assert.ok(turnStages.length > 0, 'the pipeline must actually execute during the integration task')
}