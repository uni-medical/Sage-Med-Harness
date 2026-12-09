// LOCKED: false
/**
 * 独立验收（CASSIA 风格编排扩展）。
 *
 * 论文控制流程（Nature Communications 2026;17:389, Fig.1 / Methods）：
 *   Annotator → Validator（失败时携带反馈回传 Annotator，最多 3 次迭代，无论最终
 *   通过与否都进入 Formatting）→ Formatting（成功只取最终已校验交换；失败取全对话
 *   诊断）→ Scoring（0–100，基于完整对话历史）→ Reporter（汇总全过程）。
 *   低质量阈值 75：低于阈值的注释可进入 Annotation Boost 假设-查询-验证循环
 *   （广度优先生成假设 + 深度优先验证，最多 5 轮，直到收敛或达到上限）。
 *
 * 本 Entry 声明为“扩展服务（不替换 AgentFactory）”：注册 `cassiaPipeline` 服务，
 * 并通过 `ctx.systemPrompt.section` 注入编排上下文，使“当前流水线阶段与迭代计数
 * 在每次 assemble 时真实出现在 prompt 中”。因此独立验收分两层：
 *   1) runtimeCheck：以真实服务验证输入变化 → 状态变化（阶段推进、上限、反馈、
 *      低分门控、Boost 终止），并验证提示节真实注册、其正文随实时状态变化（声明
 *      的核心集成机制，不是静态文本）。
 *   2) integrationCheck：在真实 Agent 回合中，由 Annotator 记录结果 + Validator
 *      判定驱动状态机，验证“下一次模型请求”实际看到新的阶段/迭代/反馈，
 *      再验证通过后下一回合看到 Formatting 阶段且不再携带失败反馈。
 */

/** 数据：真实模型请求；算法：只取 messages[].content 的文本块，不递归收集整个对象。 */
function visibleText(requests) {
  const parts = []
  for (const request of requests ?? []) {
    for (const message of request?.messages ?? []) {
      const content = message?.content
      if (typeof content === 'string') {parts.push(content); continue}
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

/** 按行取“阶段行”与“迭代计数行”，用于避免把整段提示折叠成单行后误判。 */
function linesMentioning(text, keyword) {
  return text.split('\n').filter(line => new RegExp(keyword, 'i').test(line))
}

export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  assert.equal(role, 'orchestration')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided')

  // ---- 0. 先取“尚无流水线状态”时的提示节基线，供后续动态性对照 ----
  const sectionOf = (assembly) => (assembly?.sections ?? []).filter(s => typeof s.name === 'string' && s.name.startsWith('cassiaPipeline'))
  const baselineSections = sectionOf(await ctx.systemPrompt.assemble({}))
  assert.equal(baselineSections.length, 1, 'exactly one cassiaPipeline prompt section must be registered')
  const baselineText = baselineSections[0].text
  assert.ok(typeof baselineText === 'string' && baselineText.length > 0, 'prompt section must carry text')

  // ---- 1. 真实服务与配置 ----
  const service = ctx.reflect.get('cassiaPipeline')
  assert.ok(service && typeof service === 'object', 'real DSH context must expose the cassiaPipeline service')
  for (const method of ['startRun', 'recordAnnotation', 'recordValidation', 'recordFormatting', 'recordScore', 'recordReport', 'startBoost', 'advanceBoost', 'describe']) {
    assert.equal(typeof service[method], 'function', 'cassiaPipeline.' + method + ' must be callable')
  }
  assert.equal(service.config.maxValidationIterations, 3, 'paper: validation iterates at most three times')
  assert.equal(service.config.maxBoostIterations, 5, 'paper: annotation boost is bounded by five iterations')
  assert.equal(service.config.lowQualityThreshold, 75, 'paper: low-quality threshold is 75')
  assert.equal(service.config.maxMarkers, 50, 'paper: default marker list is the top 50 markers')

  // ---- 2. 标记列表输入变化确实改变运行状态 ----
  const markers = ['CD3D', ' cd3d ', '', 'MS4A1', 42, 'LYZ', 'NKG7']
  const prepared = service.startRun({species: 'human', tissue: 'blood', markers})
  assert.equal(prepared.stage, 'annotate', 'a new run starts at the annotate stage')
  assert.equal(prepared.markerCount, 4, 'blank, non-string and case-duplicate markers are dropped')
  const many = Array.from({length: 60}, (_, i) => 'GENE' + i)
  const truncated = service.startRun({species: 'mouse', tissue: 'brain', markers: many})
  assert.equal(truncated.markerCount, 50, 'marker list is truncated to the configured maximum of 50')

  // ---- 3. 顺序状态机：验证通过 → formatting ----
  const happy = service.startRun({species: 'human', tissue: 'blood', markers: ['CD3D', 'MS4A1']})
  service.recordAnnotation(happy.id, {label: 'T cell', keyMarkers: ['CD3D']})
  const passed = service.recordValidation(happy.id, {passed: true})
  assert.equal(passed.stage, 'format', 'passing validation advances to formatting')
  assert.equal(passed.validationPassed, true)
  assert.equal(passed.validationIterations, 0, 'a passing validation does not consume an iteration')

  // ---- 4. 验证器自身的一致性判定覆盖调用方的 passed 标记 ----
  const failing = service.startRun({species: 'human', tissue: 'lung', markers: ['CD3D']})
  service.recordAnnotation(failing.id, {label: 'T cell', keyMarkers: ['MS4A1']}) // MS4A1 不在输入列表
  const v1 = service.recordValidation(failing.id, {passed: true, feedback: 'key marker MS4A1 is absent from the input marker list'})
  assert.equal(v1.validationPassed, false, 'marker/cell-type inconsistency must override a positive verdict')
  assert.equal(v1.validationIterations, 1)
  assert.equal(v1.stage, 'annotate', 'a rejected annotation returns to the annotator for revision')

  // 迭代上限：最多 3 次后仍进入 formatting（论文：无论通过与否都交给 Formatting）
  service.recordAnnotation(failing.id, {label: 'T cell', keyMarkers: ['CD3D']})
  const v2 = service.recordValidation(failing.id, {passed: false, feedback: 'reasoning still weak'})
  assert.equal(v2.validationIterations, 2)
  assert.equal(v2.stage, 'annotate')
  service.recordAnnotation(failing.id, {label: 'T cell', keyMarkers: ['CD3D']})
  const v3 = service.recordValidation(failing.id, {passed: false, feedback: 'still inconsistent'})
  assert.equal(v3.validationIterations, 3, 'iteration cap is reached at three')
  assert.equal(v3.stage, 'format', 'after the cap the run is forwarded to formatting even on failure')

  // ---- 5. 阶段顺序不可跳步，且被拒绝的调用不改变状态 ----
  const fresh = service.startRun({markers: ['A']})
  assert.throws(() => service.recordScore(fresh.id, 50), Error, 'scoring before formatting must be rejected')
  assert.equal(service.describe(fresh.id).stage, 'annotate', 'a rejected out-of-order call must not advance the run')
  assert.throws(() => service.recordFormatting(fresh.id, {}), Error, 'formatting before validation must be rejected')
  assert.throws(() => service.describe('no-such-run'), Error, 'unknown runs must be rejected')

  // ---- 6. 成功路径 → 评分 → 报告；失败路径同样到达 formatting/评分 ----
  service.recordFormatting(happy.id, {label: 'T cell'})
  assert.throws(() => service.recordScore(happy.id, 101), RangeError, 'quality score must stay within 0..100')
  assert.equal(service.describe(happy.id).stage, 'score', 'an out-of-range score must not advance the run')
  const scored = service.recordScore(happy.id, 88)
  assert.equal(scored.stage, 'report')
  const reported = service.recordReport(happy.id, {summary: 'T cell, 88/100'})
  assert.equal(reported.stage, 'done')
  assert.equal(reported.finished, true)
  assert.equal(reported.score, 88)

  service.recordFormatting(failing.id, {label: 'T cell (diagnostic mode)'})
  const failingScored = service.recordScore(failing.id, 60)
  assert.equal(failingScored.stage, 'report', 'the failed-validation run still reaches scoring')
  service.recordReport(failing.id, {summary: 'diagnostic'})
  const failingDone = service.describe(failing.id)
  assert.equal(failingDone.finished, true, 'a run whose validation never passed still completes with a report')
  assert.equal(failingDone.validationPassed, false)

  // ---- 7. 低分门控（阈值 75）与 Boost 循环边界 ----
  assert.equal(service.startBoost(happy.id).started, false, 'a score of 88 is not eligible for annotation boost')
  const boostStart = service.startBoost(failing.id)
  assert.equal(boostStart.started, true, 'a score of 60 is below the low-quality threshold')
  assert.equal(boostStart.phase, 'hypothesize', 'boost starts with breadth-first hypothesis generation')

  const firstPhase = service.advanceBoost(failing.id, {}).phase
  const secondPhase = service.advanceBoost(failing.id, {}).phase
  const thirdPhase = service.advanceBoost(failing.id, {}).phase
  assert.deepEqual([firstPhase, secondPhase, thirdPhase], ['query', 'verify', 'hypothesize'],
    'boost cycles hypothesize -> query -> verify (breadth then depth)')

  let advances = 3
  let boostPhase = thirdPhase
  while (boostPhase !== 'done' && advances < 40) {
    boostPhase = service.advanceBoost(failing.id, {}).phase
    advances += 1
  }
  const boostEnd = service.describe(failing.id).boost
  assert.equal(boostPhase, 'done', 'the boost loop must terminate')
  assert.equal(boostEnd.phase, 'done')
  assert.equal(boostEnd.iterations, service.config.maxBoostIterations, 'the loop stops at the five-iteration cap')
  assert.ok(advances <= 3 * (service.config.maxBoostIterations + 1), 'the loop must not exceed its declared bound: ' + String(advances))

  // 收敛即终止，且不消耗迭代
  const converge = service.startRun({markers: ['CD3D']})
  service.recordAnnotation(converge.id, {label: 'T cell', keyMarkers: ['CD3D']})
  service.recordValidation(converge.id, {passed: true})
  service.recordFormatting(converge.id, {})
  service.recordScore(converge.id, 74)
  assert.equal(service.startBoost(converge.id).started, true, 'score 74 is one point below the threshold and must be boosted')
  const converged = service.advanceBoost(converge.id, {converged: true})
  assert.equal(converged.phase, 'done', 'a converged hypothesis terminates the boost loop immediately')
  assert.equal(converged.iterations, 0)

  // 阈值边界：75 本身不算低质量，74.9 算
  const boundary = service.startRun({markers: ['CD3D']})
  service.recordAnnotation(boundary.id, {label: 'T cell', keyMarkers: ['CD3D']})
  service.recordValidation(boundary.id, {passed: true})
  service.recordFormatting(boundary.id, {})
  service.recordScore(boundary.id, 75)
  assert.equal(service.startBoost(boundary.id).started, false, 'exactly 75 is not below the low-quality threshold')

  // ---- 8. 提示节：静态策略内容必须出现 ----
  assert.match(baselineText, /Maximum validation iterations: 3/, 'the assembled policy must state the three-iteration cap')
  assert.match(baselineText, /Scores below 75/, 'the assembled policy must state the 75-point low-quality threshold')
  assert.match(baselineText, /at most 5 iterations/i, 'the assembled policy must state the five-iteration boost bound')

  // ---- 9. 声明的核心集成机制：阶段与迭代计数必须来自实时流水线状态 ----
  const live = service.startRun({species: 'human', tissue: 'kidney', markers: ['CD3D', 'NKG7']})
  service.recordAnnotation(live.id, {label: 'T cell', keyMarkers: ['CD3D']})
  const liveValidation = service.recordValidation(live.id, {passed: false, feedback: 'cited marker CD3D does not support the claimed subtype'})
  assert.equal(liveValidation.stage, 'annotate')
  assert.equal(liveValidation.validationIterations, 1)

  const liveSections = sectionOf(await ctx.systemPrompt.assemble({}))
  assert.equal(liveSections.length, 1, 'the cassiaPipeline section must still assemble while a run is active')
  const liveText = liveSections[0].text
  const stageLines = linesMentioning(liveText, 'stage')
  assert.ok(stageLines.some(line => /annotate/i.test(line)),
    'declared contract: the assembled prompt must name the live pipeline stage "annotate"; got lines: ' + JSON.stringify(stageLines))
  const iterationLines = linesMentioning(liveText, 'iteration')
  assert.ok(iterationLines.some(line => /\b1\b/.test(line)),
    'declared contract: the assembled prompt must expose the live validation iteration count 1; got lines: ' + JSON.stringify(iterationLines))
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask} = {}) {
  assert.equal(role, 'orchestration')
  assert.ok(typeof entryId === 'string' && entryId.length > 0)
  const service = ctx.reflect.get('cassiaPipeline')
  assert.ok(service && typeof service.startRun === 'function', 'integration profile must load the cassiaPipeline service')

  let runId
  const feedback1 = 'cited marker NKG7 is absent from the supplied marker list'
  const feedback2 = 'label lacks the subtype required by the cited markers'

  // 回合 1：Annotator 记录注释，Validator 以失败+反馈回传 → 下一次模型请求必须处于 annotate 且携带反馈与迭代 1
  const turn1 = await runTask({
    prompt: '请依据编排策略继续该细胞簇的注释流程。',
    responses: ['已按当前阶段要求修订注释。'],
    before(agent) {
      const svc = agent.ctx.reflect.get('cassiaPipeline')
      assert.ok(svc && typeof svc.startRun === 'function', 'the real agent context must expose cassiaPipeline')
      const run = svc.startRun({species: 'human', tissue: 'lung', markers: ['CD3D', 'NKG7', 'MS4A1']})
      runId = run.id
      svc.recordAnnotation(run.id, {label: 'T cell', keyMarkers: ['CD3D']})
      const verdict = svc.recordValidation(run.id, {passed: false, feedback: feedback1})
      assert.equal(verdict.stage, 'annotate')
      assert.equal(verdict.validationIterations, 1)
    },
    after(agent, {requests, events}) {
      const svc = agent.ctx.reflect.get('cassiaPipeline')
      assert.equal(svc.describe(runId).validationIterations, 1, 'the real service state is visible after the turn')
      assert.ok(events.some(e => e.type === 'turn/start') && events.some(e => e.type === 'turn/end'), 'turn 1 must be a real Agent turn')
      const text = visibleText(requests)
      assert.ok(text.includes('CASSIA-style sequential multi-agent pipeline'), 'the orchestration policy must reach the model')
      const stageLines = linesMentioning(text, 'stage')
      assert.ok(stageLines.some(line => /annotate/i.test(line)),
        'turn 1: the model must see the live annotate stage; got: ' + JSON.stringify(stageLines))
      assert.ok(linesMentioning(text, 'iteration').some(line => /\b1\b/.test(line)),
        'turn 1: the model must see validation iteration 1')
      assert.ok(text.includes(feedback1), 'turn 1: validator feedback must be returned to the annotator in the next request')
    },
  })
  assert.ok(turn1.requests.length >= 1, 'turn 1 must produce a real model request')

  // 回合 2：再次失败 → 迭代计数必须前进到 2（计数真实驱动上下文，不是常量）
  const turn2 = await runTask({
    prompt: '请继续修订并说明当前处于第几次校验。',
    responses: ['已记录第二次校验失败并继续修订。'],
    before(agent) {
      const svc = agent.ctx.reflect.get('cassiaPipeline')
      svc.recordAnnotation(runId, {label: 'T cell', keyMarkers: ['CD3D']})
      const verdict = svc.recordValidation(runId, {passed: false, feedback: feedback2})
      assert.equal(verdict.validationIterations, 2)
      assert.equal(verdict.stage, 'annotate')
    },
    after(agent, {requests}) {
      const svc = agent.ctx.reflect.get('cassiaPipeline')
      assert.equal(svc.describe(runId).validationIterations, 2)
      const text = visibleText(requests)
      assert.ok(linesMentioning(text, 'iteration').some(line => /\b2\b/.test(line)),
        'turn 2: the model must see iteration 2')
      assert.ok(text.includes(feedback2), 'turn 2: the newest validator feedback must reach the model')
    },
  })
  assert.ok(turn2.requests.length >= 1)

  // 回合 3：校验通过 → 下一次模型请求必须进入 formatting，且不再携带失败反馈
  const turn3 = await runTask({
    prompt: '请按已通过的校验结果完成格式化并给出最终注释。',
    responses: ['最终注释：T cell，格式化完成。'],
    before(agent) {
      const svc = agent.ctx.reflect.get('cassiaPipeline')
      svc.recordAnnotation(runId, {label: 'T cell', keyMarkers: ['CD3D']})
      const verdict = svc.recordValidation(runId, {passed: true})
      assert.equal(verdict.stage, 'format')
      assert.equal(verdict.validationPassed, true)
    },
    after(agent, {requests, events}) {
      const svc = agent.ctx.reflect.get('cassiaPipeline')
      assert.equal(svc.describe(runId).stage, 'format', 'the service reflects the post-validation stage')
      const text = visibleText(requests)
      const stageLines = linesMentioning(text, 'stage')
      assert.ok(stageLines.some(line => /format/i.test(line)),
        'turn 3: passing validation must change the model-visible stage to formatting; got: ' + JSON.stringify(stageLines))
      assert.ok(!text.includes(feedback2), 'turn 3: a passing validation must not keep re-sending the stale failure feedback')
      assert.ok(events.some(e => e.type === 'turn/end'), 'turn 3 must be a real Agent turn')
    },
  })
  assert.ok(turn3.requests.length >= 1, 'turn 3 must produce a real model request')
}