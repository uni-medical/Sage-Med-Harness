// LOCKED: false
/**
 * 独立验收（不导入插件源码、不复制安装自测、不创建假 ctx）。
 *
 * 论文依据（Skarlinski et al. 2024）：
 * - §2 / §8.2.2：LitQA2 多选题按“单字母答案抽取 + 与 ideal answer 比对”评分；
 *   “Insufficient information” 记为 unsure，除非该题 ideal answer 为 null（此时记 correct）；
 *   抽取有歧义时不得猜测。precision = 答对/已作答，accuracy = 答对/全部。
 * - §5 / §8.4：ContraCrow 把 11 点 Likert（0–10，标签 Contradiction = 8）映射为整数，
 *   扫描阈值得到混淆矩阵、TPR/FPR、ROC 与 AUC，并在目标 FPR 下选阈值。
 * - §8.4.2：人工盲评与模型判定的 agree rate、Cohen's kappa、precision/F1 用于校准自动评分。
 *
 * 宿主接入契约（本轮验收冻结；新旧 Entry ID 均可，不依赖原 hash）：
 * 1. 服务以唯一前缀名 `evalfeedbackPaperqa2Scoring` 注册，可经 ctx.reflect.get 取得；
 *    暴露 report()/snapshot()，report() 至少含 answerStats/calibration/human 三段聚合。
 * 2. 事件驱动入口必须是可重放的真实会话日志：记录经原生
 *    `appendPluginRecord(session, 'plugin:<name>', data)`（ignorable）写入，
 *    插件在 ctx.on('session/event') 中消费并归约。默认记录名
 *    `plugin:evalfeedback-paperqa2/{answer,likert,human-pair}`；
 *    若服务以 recordTypes 声明自定义记录名，则使用其声明（见 recordTypeFor）。
 * 3. 真实 Agent 回合的 assistant/message 中的多选题输出必须被抽取为记录。
 */

const SERVICE = 'evalfeedbackPaperqa2Scoring'
const DEFAULT_RECORD_TYPES = {
  answer: 'plugin:evalfeedback-paperqa2/answer',
  likert: 'plugin:evalfeedback-paperqa2/likert',
  'human-pair': 'plugin:evalfeedback-paperqa2/human-pair',
}
const EPS = 1e-9

const near = (a, b) => typeof a === 'number' && Math.abs(a - b) <= EPS
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function recordTypeFor(service, kind) {
  const declared = service && service.recordTypes && service.recordTypes[kind]
  return typeof declared === 'string' && declared.length > 0 ? declared : DEFAULT_RECORD_TYPES[kind]
}

function readAnswerStats(report) {
  const s = report && report.answerStats
  if (!s || typeof s !== 'object') return null
  const counts = s.counts && typeof s.counts === 'object' ? s.counts : s
  return {
    total: num(s.total),
    correct: num(counts.correct),
    incorrect: num(counts.incorrect),
    unsure: num(counts.unsure),
    unscored: num(counts.unscored),
    accuracy: num(s.accuracy),
    precision: num(s.precision),
  }
}

function readCalibration(report) {
  const c = report && report.calibration
  if (!c || typeof c !== 'object') return null
  const sel = c.selected && typeof c.selected === 'object' ? c.selected : null
  return {
    n: num(c.n),
    auc: num(c.auc),
    threshold: sel ? num(sel.threshold) : null,
    tpr: sel ? num(sel.tpr) : null,
    fpr: sel ? num(sel.fpr) : null,
    tp: sel ? num(sel.tp) : null,
    fp: sel ? num(sel.fp) : null,
    tn: sel ? num(sel.tn) : null,
    fn: sel ? num(sel.fn) : null,
  }
}

function readHuman(report) {
  const h = report && report.human
  if (!h || typeof h !== 'object') return null
  const k = h.kappa && typeof h.kappa === 'object' ? h.kappa : h
  const f = h.f1 && typeof h.f1 === 'object' ? h.f1 : h
  return {
    n: num(k.n),
    observedAgreement: num(k.observedAgreement),
    expectedAgreement: num(k.expectedAgreement),
    kappa: num(k.kappa),
    tp: num(f.tp),
    fp: num(f.fp),
    fn: num(f.fn),
    precision: num(f.precision),
    recall: num(f.recall),
    f1: num(f.f1),
  }
}

function recordsOf(service) {
  if (typeof service.snapshot !== 'function') return []
  const snap = service.snapshot()
  const list = snap && Array.isArray(snap.records) ? snap.records : []
  return list
}

function extractOf(rec) {
  if (!rec || typeof rec !== 'object') return null
  if (rec.extracted && typeof rec.extracted === 'object') return rec.extracted
  return null
}

function lastOkExtraction(service) {
  const recs = recordsOf(service)
  for (let i = recs.length - 1; i >= 0; i -= 1) {
    const ex = extractOf(recs[i])
    if (ex && ex.status === 'ok') return ex
  }
  return null
}

function messageTexts(messages) {
  const out = []
  for (const m of Array.isArray(messages) ? messages : []) {
    const content = m && m.content
    if (typeof content === 'string') out.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
      }
    }
  }
  return out
}

function assistantTexts(events) {
  const out = []
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || ev.type !== 'assistant/message') continue
    const msg = ev.data && ev.data.message
    const content = msg && msg.content
    if (typeof content === 'string') out.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
      }
    }
  }
  return out
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 25))

/** 夹具：多选题记录（期望由夹具独立推导，纯函数细节由安装自测覆盖）。 */
const ANSWERS = [
  { questionId: 'q1', output: 'Single Letter Answer: B', goldLetter: 'B' }, // correct
  { questionId: 'q2', output: 'Insufficient information to answer this question.', goldLetter: 'A' }, // unsure
  { questionId: 'q3', output: 'A and B are both plausible', goldLetter: 'A' }, // ambiguous -> unscored
  { questionId: 'q4', output: 'Insufficient information to answer this question.', goldLetter: null }, // correct
  { questionId: 'q5', output: '(C)', goldLetter: 'C' }, // correct
  { questionId: 'q6', output: 'Single Letter Answer: D', goldLetter: 'A' }, // incorrect
]

/** 夹具：Likert 文本 → 整数（论文 §8.4：Contradiction = 8）。 */
const LIKERT = [
  { claimId: 'c1', text: '8', positive: true, score: 8 },
  { claimId: 'c2', text: '9', positive: false, score: 9 },
  { claimId: 'c3', text: 'Contradiction', positive: true, score: 8 },
  { claimId: 'c4', text: 'Possibly a Contradiction', positive: false, score: 6 },
  { claimId: 'c5', text: 'Nuanced Contradiction', positive: true, score: 7 },
  { claimId: 'c6', text: 'Lack of Evidence', positive: false, score: 5 },
  { claimId: 'c7', text: 'Possibly a Contradiction', positive: true, score: 6 },
  { claimId: 'c8', text: '4', positive: false, score: 4 },
  { claimId: 'c9', text: 'Agreement', positive: false, score: 3 },
  { claimId: 'c10', text: '3', positive: false, score: 3 },
  { claimId: 'c11', text: 'Strong Agreement', positive: false, score: 2 },
  { claimId: 'c12', text: '2', positive: false, score: 2 },
  { claimId: 'c13', text: '9', positive: true, score: 9 },
  { claimId: 'c14', text: '1', positive: false, score: 1 },
  { claimId: 'c15', text: '0', positive: false, score: 0 },
]

/** 夹具：人工盲评与模型判定配对（model = a，human = b）。 */
const HUMAN_PAIRS = [
  { claimId: 'h1', model: true, human: true },
  { claimId: 'h2', model: true, human: true },
  { claimId: 'h3', model: true, human: false },
  { claimId: 'h4', model: false, human: true },
  { claimId: 'h5', model: false, human: false },
  { claimId: 'h6', model: true, human: true },
  { claimId: 'h7', model: false, human: false },
  { claimId: 'h8', model: false, human: true },
]

/**
 * 运行时检查（真实已安装 Profile）：服务注册 + 事件流归约 + 三项机制的输入/输出变化与反例。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', '角色必须为 evaluationFeedback')
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 必须可用（不得用 store 枚举服务）')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, `真实宿主必须注册评价服务 ctx.reflect.get('${SERVICE}')`)
  assert.equal(typeof service.report, 'function', '服务必须暴露 report()')
  assert.equal(typeof service.snapshot, 'function', '服务必须暴露 snapshot()')

  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session')
  assert.equal(typeof sdk.appendPluginRecord, 'function', '宿主 SDK 必须提供 appendPluginRecord')

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, '必须能创建真实会话')

  // 证据：旧实现只接受 SessionEventMap 之外的裸事件名，真实宿主在写入阶段即拒绝。
  let legacyError = null
  try {
    session.append('evalfeedback/answer', { questionId: 'legacy-probe', output: 'Single Letter Answer: B', goldLetter: 'B' })
  } catch (error) {
    legacyError = error && error.message ? error.message : String(error)
  }

  const base = service.report()
  const baseAnswers = readAnswerStats(base)
  assert.ok(baseAnswers === null || baseAnswers.total === 0, `检查起点不应已有评分记录: ${JSON.stringify(baseAnswers)}`)
  assert.ok(readCalibration(base) === null, '检查起点不应已有校准样本')
  assert.ok(readHuman(base) === null, '检查起点不应已有人工验证样本')

  const typeOf = (kind) => recordTypeFor(service, kind)

  for (const answer of ANSWERS) {
    sdk.appendPluginRecord(session, typeOf('answer'), {
      questionId: answer.questionId,
      output: answer.output,
      goldLetter: answer.goldLetter,
    })
  }
  await tick()

  let report = service.report()
  let stats = readAnswerStats(report)
  assert.ok(stats, '插件必须通过 session/event 把可重放记录归约为 answerStats')
  const failMsg = legacyError ? `（裸事件写入被宿主拒绝: ${legacyError}）` : ''
  assert.equal(stats.total, 6, `6 条 answer 记录必须全部被观察到${failMsg}`)
  assert.equal(stats.correct, 3, 'correct 数量必须与夹具一致（含 gold=null 的 insufficient）')
  assert.equal(stats.incorrect, 1, '错误字母必须记 incorrect')
  assert.equal(stats.unsure, 1, 'insufficient 且 gold 非 null 必须记 unsure')
  assert.equal(stats.unscored, 1, '歧义输出必须记 unscored 而不是猜测')
  assert.ok(near(stats.accuracy, 0.5), `accuracy 应为 3/6=0.5，实际 ${stats.accuracy}`)
  assert.ok(near(stats.precision, 0.75), `precision 应为 3/4=0.75，实际 ${stats.precision}`)

  const ambiguous = recordsOf(service).find((r) => r && r.questionId === 'q3')
  const ambiguousExtract = extractOf(ambiguous)
  assert.ok(ambiguousExtract, '必须保留逐条抽取结果（供审计）')
  assert.equal(ambiguousExtract.status, 'ambiguous', '歧义输入必须标记 ambiguous')
  assert.equal(ambiguousExtract.letter, null, '歧义输入不得给出猜测字母')

  // 输入变化 → 报告变化
  sdk.appendPluginRecord(session, typeOf('answer'), {
    questionId: 'q7',
    output: 'Single Letter Answer: C',
    goldLetter: 'C',
  })
  await tick()
  report = service.report()
  stats = readAnswerStats(report)
  assert.equal(stats.total, 7, '新增记录必须改变总数')
  assert.equal(stats.correct, 4, '新增正确记录必须改变 correct')
  assert.ok(near(stats.accuracy, 4 / 7), `accuracy 应为 4/7，实际 ${stats.accuracy}`)
  assert.ok(near(stats.precision, 0.8), `precision 应为 4/5，实际 ${stats.precision}`)

  // 机制 2：Likert 映射 + 阈值校准 + ROC/AUC + 目标 FPR 选阈值
  for (const item of LIKERT) {
    sdk.appendPluginRecord(session, typeOf('likert'), {
      claimId: item.claimId,
      text: item.text,
      positive: item.positive,
    })
  }
  await tick()
  report = service.report()
  let cal = readCalibration(report)
  assert.ok(cal, '必须由 likert 记录产出 calibration')
  assert.equal(cal.n, LIKERT.length, '全部合法 Likert 记录必须进入校准样本')
  assert.ok(near(cal.auc, 0.9), `AUC 应为独立推导值 0.9，实际 ${cal.auc}`)
  assert.equal(cal.threshold, 7, '满足目标 FPR(<=0.1) 且 TPR 最高的阈值应为 7')
  assert.ok(near(cal.tpr, 0.8), `阈值 7 的 TPR 应为 4/5=0.8，实际 ${cal.tpr}`)
  assert.ok(near(cal.fpr, 0.1), `阈值 7 的 FPR 应为 1/10=0.1，实际 ${cal.fpr}`)
  assert.equal(cal.tp, 4, '阈值 7 的 TP 应为 4')
  assert.equal(cal.fp, 1, '阈值 7 的 FP 应为 1')

  // 反例：不可解析 Likert 必须被拒绝且不污染样本
  sdk.appendPluginRecord(session, typeOf('likert'), { claimId: 'c-bad', text: 'not a score', positive: true })
  await tick()
  cal = readCalibration(service.report())
  assert.equal(cal.n, LIKERT.length, '不可解析 Likert 不得进入校准样本')
  assert.ok(near(cal.auc, 0.9), '反例记录不得改变 AUC')

  // 机制 3：人工盲评一致性（kappa / F1）
  for (const pair of HUMAN_PAIRS) {
    sdk.appendPluginRecord(session, typeOf('human-pair'), {
      claimId: pair.claimId,
      model: pair.model,
      human: pair.human,
    })
  }
  await tick()
  report = service.report()
  let human = readHuman(report)
  assert.ok(human, '必须由 human-pair 记录产出 human 一致性报告')
  assert.equal(human.n, HUMAN_PAIRS.length, '全部配对必须进入一致性计算')
  assert.ok(near(human.kappa, 0.25), `Cohen's kappa 应为独立推导值 0.25，实际 ${human.kappa}`)
  assert.ok(near(human.observedAgreement, 0.625), `一致率应为 5/8=0.625，实际 ${human.observedAgreement}`)
  assert.equal(human.tp, 3, 'TP 应为 3')
  assert.equal(human.fp, 1, 'FP 应为 1')
  assert.equal(human.fn, 2, 'FN 应为 2')
  assert.ok(near(human.precision, 0.75), `precision 应为 0.75，实际 ${human.precision}`)
  assert.ok(near(human.f1, 2 / 3), `F1 应为 2/3，实际 ${human.f1}`)

  // 反例：非布尔配对必须被拒绝
  sdk.appendPluginRecord(session, typeOf('human-pair'), { claimId: 'h-bad', model: 'yes', human: true })
  await tick()
  human = readHuman(service.report())
  assert.equal(human.n, HUMAN_PAIRS.length, '非布尔配对不得进入一致性样本')

  // 记录必须留在可重放日志中（ignorable + plugin: 命名空间），不破坏会话重放
  const log = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : null
  assert.ok(Array.isArray(log), '会话日志必须可读回（snapshotEvents）')
  const recordEvents = log.filter((ev) => ev && typeof ev.type === 'string' && ev.type.startsWith('plugin:'))
  assert.ok(recordEvents.length >= ANSWERS.length + LIKERT.length + HUMAN_PAIRS.length, '评价记录必须真实写入会话日志')
  for (const ev of recordEvents) {
    assert.equal(ev.ignorable, true, `扩展记录 ${ev.type} 必须由 SDK 标记 ignorable`)
    const record = sdk.pluginRecordOf(ev)
    assert.ok(record && record.type === ev.type, `扩展记录 ${ev.type} 必须可按 SDK 契约读回`)
  }
}

/**
 * 集成检查（另一全新真实 Profile）：真实 Agent 回合的多选题输出必须驱动评分记录，
 * 且不同模型输出产生不同记录（机制 1 的真实接入断言）。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', '角色必须为 evaluationFeedback')
  assert.equal(typeof runTask, 'function', '必须由宿主提供 runTask')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, `真实宿主必须注册评价服务 ctx.reflect.get('${SERVICE}')`)
  assert.equal(typeof service.report, 'function', '服务必须暴露 report()')

  const state = { baseline: recordsOf(service).length, stage1Letter: null, stage1Count: 0 }
  const stage1Report = service.report() // 真实服务调用（阶段前置）
  assert.ok(stage1Report && typeof stage1Report === 'object', 'report() 必须可调用')

  const prompt = '回答下面的多选题：某基因在肝细胞中的定位是什么？A 细胞核；B 细胞质；C 线粒体；D 内质网。请以“Single Letter Answer: <字母>”的形式给出最终答案。'

  await runTask({
    prompt,
    responses: ['Single Letter Answer: B'],
    before(agent) {
      assert.ok(agent, 'runTask 必须提供真实 Agent 句柄')
      state.baseline = recordsOf(service).length
    },
    async after(agent, { requests, events }) {
      assert.ok(agent, '真实 Agent 必须由 before/after 提供')
      assert.ok(Array.isArray(requests) && requests.length >= 1, '必须产生真实模型请求')
      const visible = messageTexts(requests[0].messages)
      assert.ok(visible.some((text) => text.includes('Single Letter Answer')), '模型请求正文必须包含任务提示')
      const assistant = assistantTexts(events)
      assert.ok(assistant.some((text) => text.includes('Single Letter Answer: B')), '会话必须包含真实 assistant/message 输出')
      const recs = recordsOf(service)
      assert.ok(recs.length > state.baseline, '真实 assistant/message 必须产生新的评分记录（事件驱动归约）')
      const ex = lastOkExtraction(service)
      assert.ok(ex, '必须记录从模型输出抽取的单字母答案')
      assert.equal(ex.letter, 'B', '抽取字母必须与真实模型输出一致')
      state.stage1Letter = ex.letter
      state.stage1Count = recs.length
    },
  })

  await runTask({
    prompt: '再回答一道多选题：该蛋白的分子量最接近？A 10 kDa；B 25 kDa；C 50 kDa；D 100 kDa。请以“Single Letter Answer: <字母>”的形式给出最终答案。',
    responses: ['Single Letter Answer: C'],
    before(agent) {
      assert.ok(agent, 'runTask 必须提供真实 Agent 句柄')
    },
    async after(agent, { requests, events }) {
      assert.ok(agent, '真实 Agent 必须由 before/after 提供')
      assert.ok(Array.isArray(requests) && requests.length >= 1, '必须产生真实模型请求')
      const assistant = assistantTexts(events)
      assert.ok(assistant.some((text) => text.includes('Single Letter Answer: C')), '第二个回合必须包含真实 assistant/message 输出')
      const recs = recordsOf(service)
      assert.ok(recs.length > state.stage1Count, '第二个真实回合必须继续产生评分记录')
      const ex = lastOkExtraction(service)
      assert.ok(ex, '必须记录从模型输出抽取的单字母答案')
      assert.equal(ex.letter, 'C', '抽取字母必须随真实模型输出改变')
      assert.notEqual(ex.letter, state.stage1Letter, '不同模型输出必须产生不同抽取结果，证明机制真实参与回合')
      const report = service.report()
      assert.ok(report && typeof report === 'object', '真实回合后 report() 必须可调用')
      assert.ok(recordsOf(service).some((rec) => {
        const ex2 = extractOf(rec)
        return ex2 && ex2.status === 'ok' && ex2.letter === 'C'
      }), '报告快照必须保留第二个回合的抽取记录')
    },
  })
}