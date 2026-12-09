// LOCKED: false
/**
 * Independent acceptance for Entry role `evaluationFeedback`
 * (EmulatRx, Nat Commun 2026: expert-feedback closed loop for trial-pathfinder
 * evidence-criteria optimization).
 *
 * Paper basis used here (not copied from the plugin's own tests):
 *  - RLHF stage: experts give a 1..5 rating per candidate output and a
 *    preference ordering over candidates; ratings fit a linear reward model
 *    r(x)=w·x+b, and a ranking is converted to all pairwise preferences
 *    (preferred, rejected).
 *  - Policy scoring: PPO clipped objective min(rA, clip(r,1-e,1+e)A) with
 *    r=exp(logpNew-logpOld), plus its gradient wrt logpNew; DPO objective
 *    log sigmoid(beta*(logpPreferred-logpRejected)) plus its gradients.
 *  - Evidence-criteria optimization: Shapley attribution over the criteria set
 *    with a value function v(S)=hazard ratio of the trial population admitted
 *    by S; permutation sampling and the efficiency property
 *    sum(phi)=v(N)-v(empty).
 *  - Subgroup analysis is executed only when the overall effect is not
 *    significant (confidence interval covers 1) and is stratified at the given
 *    cutpoint (SOFA 8.0/10.0 examples; both reported stratum CIs in the paper
 *    exclude 1, while the overall CI covers 1); when the overall effect is
 *    significant the subgroup analysis must not run.
 *
 * Frozen host contract this check accepts (the repairer must implement it):
 *  - Service `emulatrxFeedbackLoop` via ctx.provide with methods:
 *    addRating({targetId,features,rating}), addRanking({order}),
 *    preferencePairs(), rewardModel(), ppoObjective(args), dpoObjective(args),
 *    ecAttribution(criteria,hazardRatios,options),
 *    assessSubgroups({hr,ciLow,ciHigh,effectModifier,cutpoint,strata}),
 *    snapshot().
 *  - rewardModel() fits r=w·x+b on the ratings recorded through addRating and
 *    returns {weights,bias,scores:{targetId:number}}; it is deterministic.
 *  - ppoObjective returns {ratio,objective,unclipped,clipped,gradLogpNew};
 *    dpoObjective returns {margin,sigmoid,logLikelihood,gradPreferred,
 *    gradRejected}.
 *  - ecAttribution keys subsets by '+'-joining member criteria in the order of
 *    the `criteria` argument (empty subset key is ''), requires every subset
 *    key, and returns {attribution,order} with order sorted by descending
 *    attribution (ties keep criteria order). Same seed is deterministic.
 *  - assessSubgroups returns {trigger,executed,effectModifier,cutpoint,reason?,
 *    strata?,anySignificant?}; trigger is true iff ciLow<=1<=ciHigh; when it
 *    is false the analysis must not execute (executed=false) and no strata
 *    results may be reported; when it is true, every stratum gets
 *    significant=(ciLow>1||ciHigh<1) and anySignificant=any(significant).
 *  - Real session events are observed: snapshot() exposes counters
 *    {events,sessions,ratings,rankings} and recentEvents [{type,sessionId}].
 *  - Prompt section `emulatrx-feedback` is registered (dynamic text, no
 *    interpolation) whose text is a JSON object:
 *    {ratings:[{targetId,rating,score}], preferencePairs:[{preferred,rejected}],
 *     rewardModel:{weights,bias}|null, ecAttribution:{criterion:number}|null,
 *     ecOrder:[string]|null,
 *     subgroup:{trigger,executed,effectModifier,cutpoint}|null}.
 *    score is null while no reward model exists.
 *  - Model-visible tool `emulatrx_feedback` with required `action` in
 *    {'policy','subgroup'}; a policy action forwards `policy` to
 *    ppoObjective/dpoObjective and echoes {action:'policy',method}; a subgroup
 *    action forwards `subgroup` to assessSubgroups and echoes
 *    {action:'subgroup',...}. Tool results are JSON text and must reach the
 *    next model request.
 *
 * Both phases only use the installed plugin through the real host surface and
 * never import the plugin's pure helpers or gate on the old content hash.
 */
import { randomUUID } from 'node:crypto'

const SERVICE_KEY = 'emulatrxFeedbackLoop'
const SECTION = 'emulatrx-feedback'
const TOOL = 'emulatrx_feedback'
const ROLE = 'evaluationFeedback'
const METHODS = [
  'addRating',
  'addRanking',
  'preferencePairs',
  'rewardModel',
  'ppoObjective',
  'dpoObjective',
  'ecAttribution',
  'assessSubgroups',
  'snapshot',
]
const CRITERIA = ['age', 'sofa', 'lactate']
const PAPER_STRATA = [
  {label: 'SOFA<8.0', hr: 1.3849, ciLow: 1.2101, ciHigh: 1.5850, n: 120},
  {label: 'SOFA>=8.0', hr: 0.7280, ciLow: 0.5921, ciHigh: 0.8950, n: 96},
]
const ADDITIVE_HR = {
  '': 1.0,
  age: 1.1,
  sofa: 1.3,
  lactate: 1.5,
  'age+sofa': 1.4,
  'age+lactate': 1.6,
  'sofa+lactate': 1.8,
  'age+sofa+lactate': 1.9,
}
const SWAPPED_HR = {
  '': 1.0,
  age: 1.3,
  sofa: 1.1,
  lactate: 1.5,
  'age+sofa': 1.4,
  'age+lactate': 1.6,
  'sofa+lactate': 1.8,
  'age+sofa+lactate': 1.9,
}
const INTERACTION_HR = {
  '': 0,
  age: 0,
  sofa: 0,
  lactate: 0,
  'age+sofa': 1,
  'age+lactate': 0,
  'sofa+lactate': 0,
  'age+sofa+lactate': 1,
}
const PPO_ARGS = {logpNew: 0.05, logpOld: 0, advantage: 2, clipEpsilon: 0.2}
const DPO_ARGS = {logpPreferred: 1, logpRejected: 0, beta: 0.5}
const TOL = 1e-9

function fail(assert, message, detail) {
  assert.ok(false, detail === undefined ? message : message + ' :: ' + String(detail))
}

function near(assert, actual, expected, tolerance, label) {
  assert.equal(typeof actual, 'number', label + ' 必须是数值，实际为 ' + JSON.stringify(actual))
  assert.ok(Number.isFinite(actual), label + ' 必须是有限数值，实际为 ' + actual)
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    label + ' 期望 ' + expected + '（容差 ' + tolerance + '），实际 ' + actual,
  )
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((message) => contentText(message && message.content)).filter(Boolean).join('\n')
}

function toolMessagesOf(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.filter((message) => message && message.role === 'tool')
}

function parseJson(assert, text, label) {
  assert.equal(typeof text, 'string', label + ' 必须是文本')
  try {
    return JSON.parse(text)
  } catch (error) {
    fail(assert, label + ' 必须是合法 JSON', error && error.message)
  }
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let index = 0
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1
    index += needle.length
  }
  return count
}

/** True iff every named field is present (extra fields are allowed). */
function requireFields(assert, value, fields, label) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), label + ' 必须是 JSON 对象')
  for (const field of fields) {
    assert.ok(Object.prototype.hasOwnProperty.call(value, field), label + ' 缺少字段 ' + field)
  }
}

async function sectionOf(ctx, assert, label) {
  const prompt = await ctx.systemPrompt.assemble({})
  const sections = prompt && Array.isArray(prompt.sections) ? prompt.sections : []
  const section = sections.find((candidate) => candidate && candidate.name === SECTION)
  assert.ok(section, label + '：真实提示组装结果中缺少段落 ' + SECTION)
  assert.equal(typeof section.text, 'string', label + '：段落 ' + SECTION + ' 必须提供文本')
  const json = parseJson(assert, section.text, label + '：段落 ' + SECTION)
  return {text: section.text, json}
}

function ratingOf(json, targetId, assert, label) {
  const ratings = Array.isArray(json && json.ratings) ? json.ratings : []
  const found = ratings.find((entry) => entry && entry.targetId === targetId)
  assert.ok(found, label + '：段落 rating 列表缺少 ' + targetId + '（实际 ' + ratings.map((r) => r && r.targetId).join(',') + '）')
  return found
}

function pairKey(pair) {
  return String(pair && pair.preferred) + '>' + String(pair && pair.rejected)
}

function latestToolValue(assert, request, label) {
  const tools = toolMessagesOf(request)
  assert.ok(tools.length > 0, label + '：后续模型请求中没有任何工具结果（工具结果没有回到模型）')
  const message = tools[tools.length - 1]
  assert.notEqual(message.isError, true, label + '：工具执行被真实宿主标记为错误')
  const text = contentText(message.content)
  assert.ok(text.trim().length > 0, label + '：工具结果正文为空')
  const value = parseJson(assert, text, label + '：工具结果')
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), label + '：工具结果必须是 JSON 对象')
  return value
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, ROLE, '本检查仅适用于评价反馈角色 evaluationFeedback，实际角色为 ' + String(role))
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 必须收到真实 DSH 上下文')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 必须可用')
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create 必须可用')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble 必须可用')
  assert.ok(ctx.tools && typeof ctx.tools.get === 'function', 'ctx.tools.get 必须可用')

  let svc
  try {
    svc = ctx.reflect.get(SERVICE_KEY)
  } catch (error) {
    fail(assert, '真实宿主中未注册评价反馈服务 ' + SERVICE_KEY, error && error.message)
  }
  assert.ok(svc && typeof svc === 'object', 'ctx.reflect.get("' + SERVICE_KEY + '") 必须返回真实服务值')
  for (const method of METHODS) {
    assert.equal(typeof svc[method], 'function', '评价反馈服务缺少契约方法 ' + method)
  }

  // ---- 0) the model-visible tool and its executable entry exist ----------
  const definition = ctx.tools.get(TOOL)
  assert.ok(definition, '真实工具注册表必须包含 ' + TOOL)
  assert.equal(typeof definition.execute, 'function', TOOL + ' 必须提供真实执行器')
  assert.ok(
    typeof definition.description === 'string' && definition.description.trim().length > 0,
    TOOL + ' 必须有面向模型的描述',
  )
  const schemas = typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas() : []
  const schema = (Array.isArray(schemas) ? schemas : []).find((candidate) => candidate && candidate.name === TOOL)
  assert.ok(schema, TOOL + ' 必须出现在模型可见工具声明中')
  const parameters = schema.parameters || {}
  assert.equal(parameters.type, 'object', TOOL + ' 的参数必须是 JSON 对象 schema')
  assert.ok(Array.isArray(parameters.required) && parameters.required.includes('action'), TOOL + ' 必须要求 action 参数')
  const actionSchema = parameters.properties && parameters.properties.action
  assert.ok(
    actionSchema && Array.isArray(actionSchema.enum) && actionSchema.enum.includes('policy') && actionSchema.enum.includes('subgroup'),
    TOOL + '.action 必须限定为 policy/subgroup',
  )

  // ---- 1) empty feedback state is visible in the assembled prompt --------
  const initial = await sectionOf(ctx, assert, '初始状态')
  requireFields(assert, initial.json, ['ratings', 'preferencePairs', 'rewardModel', 'ecAttribution', 'ecOrder', 'subgroup'], '初始段落')
  assert.deepEqual(initial.json.ratings, [], '初始状态不得包含评分')
  assert.deepEqual(initial.json.preferencePairs, [], '初始状态不得包含成对偏好')
  assert.equal(initial.json.rewardModel, null, '初始状态奖励模型必须为 null')
  assert.equal(initial.json.ecAttribution, null, '初始状态 Shapley 归因必须为 null')
  assert.equal(initial.json.ecOrder, null, '初始状态归因顺序必须为 null')
  assert.equal(initial.json.subgroup, null, '初始状态子组决定必须为 null')

  // ---- 2) real session events are observed -------------------------------
  const before = svc.snapshot()
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.ok(session && typeof session.append === 'function' && typeof session.id === 'string', '必须创建真实 session')
  session.append(
    'user/message',
    {id: randomUUID(), role: 'user', content: [{type: 'text', text: 'EXPERT_RATING_alpha'}], source: {kind: 'user'}},
    {surfaceOp: 'append'},
  )
  session.append(
    'user/message',
    {id: randomUUID(), role: 'user', content: [{type: 'text', text: 'EXPERT_RANKING_beta'}], source: {kind: 'user'}},
    {surfaceOp: 'append'},
  )
  await new Promise((resolve) => setTimeout(resolve, 25))
  const observed = svc.snapshot()
  assert.ok(
    observed.counters.events >= before.counters.events + 2,
    '真实会话事件没有被完整观察：events ' + before.counters.events + ' -> ' + observed.counters.events,
  )
  const recent = Array.isArray(observed.recentEvents) ? observed.recentEvents : []
  const hits = recent.filter((event) => event && event.sessionId === session.id && event.type === 'user/message')
  assert.ok(
    hits.length >= 2,
    '真实 session ' + session.id + ' 的 user/message 事件未被机制观察（recentEvents 命中 ' + hits.length + '）',
  )

  // ---- 3) ratings -> linear reward model ---------------------------------
  svc.addRating({targetId: 'runtime-high', features: [1, 0], rating: 5})
  svc.addRating({targetId: 'runtime-low', features: [0, 1], rating: 2})
  const model = svc.rewardModel()
  assert.ok(model && Array.isArray(model.weights) && model.weights.length === 2, 'rewardModel 必须返回与特征同维的权重')
  assert.equal(typeof model.bias, 'number', 'rewardModel 必须返回 bias')
  assert.ok(model.scores && typeof model.scores === 'object', 'rewardModel 必须返回 targetId 到分数的映射')
  const modelAgain = svc.rewardModel()
  assert.deepEqual(modelAgain.weights, model.weights, '奖励模型拟合必须确定性（权重）')
  assert.deepEqual(modelAgain.scores, model.scores, '奖励模型拟合必须确定性（分数）')
  near(assert, model.scores['runtime-high'], model.bias + model.weights[0], TOL, '奖励模型分数必须为 w·x+b（高评分）')
  near(assert, model.scores['runtime-low'], model.bias + model.weights[1], TOL, '奖励模型分数必须为 w·x+b（低评分）')
  assert.ok(
    model.scores['runtime-high'] - model.scores['runtime-low'] > 1,
    '奖励模型必须把 5 分样本排在 2 分样本之前：' + model.scores['runtime-high'] + ' vs ' + model.scores['runtime-low'],
  )
  svc.addRanking({order: ['protocol-A', 'protocol-B', 'protocol-C']})
  const pairs = svc.preferencePairs()
  assert.equal(pairs.length, 3, '3 项排序必须产生 3 个成对偏好')
  const pairKeys = pairs.map(pairKey).sort()
  assert.deepEqual(pairKeys, ['protocol-A>protocol-B', 'protocol-A>protocol-C', 'protocol-B>protocol-C'], '成对偏好必须来自排序中的所有前后项')
  const snapshotAfterFeedback = svc.snapshot()
  assert.ok(snapshotAfterFeedback.counters.ratings >= 2, 'snapshot 必须记录评分计数')
  assert.ok(snapshotAfterFeedback.counters.rankings >= 1, 'snapshot 必须记录排序计数')

  // ---- 4) PPO clipped objective and gradient -----------------------------
  const pIn = svc.ppoObjective(PPO_ARGS)
  requireFields(assert, pIn, ['ratio', 'objective', 'unclipped', 'clipped', 'gradLogpNew'], 'PPO 未裁剪分支结果')
  near(assert, pIn.ratio, Math.exp(0.05), 1e-12, 'PPO ratio=exp(logpNew-logpOld)')
  near(assert, pIn.objective, 2 * Math.exp(0.05), TOL, 'PPO 未裁剪分支目标')
  near(assert, pIn.gradLogpNew, 2 * Math.exp(0.05), TOL, 'PPO 未裁剪分支梯度')
  const step = 1e-6
  const fdPpo = (x) => svc.ppoObjective({logpNew: x, logpOld: 0, advantage: 2, clipEpsilon: PPO_ARGS.clipEpsilon}).objective
  near(assert, (fdPpo(0.05 + step) - fdPpo(0.05 - step)) / (2 * step), pIn.gradLogpNew, 1e-5, 'PPO 梯度必须与中心差分一致')
  const pClipHigh = svc.ppoObjective({logpNew: 1, logpOld: 0, advantage: 2, clipEpsilon: 0.2})
  near(assert, pClipHigh.ratio, Math.exp(1), 1e-12, 'PPO 正优势裁剪 ratio')
  near(assert, pClipHigh.objective, 2.4, TOL, 'PPO 正优势裁剪目标必须为 (1+eps)·A')
  near(assert, pClipHigh.gradLogpNew, 0, 1e-12, 'PPO 正优势裁剪分支梯度必须为 0')
  const pClipLow = svc.ppoObjective({logpNew: -1, logpOld: 0, advantage: -2, clipEpsilon: 0.2})
  near(assert, pClipLow.objective, -1.6, TOL, 'PPO 负优势裁剪目标必须为 (1-eps)·A')
  near(assert, pClipLow.gradLogpNew, 0, 1e-12, 'PPO 负优势裁剪分支梯度必须为 0')
  const pNegative = svc.ppoObjective({logpNew: 0.05, logpOld: 0, advantage: -1, clipEpsilon: 0.2})
  near(assert, pNegative.objective, -Math.exp(0.05), TOL, 'PPO 未裁剪负优势目标')
  near(assert, pNegative.gradLogpNew, -Math.exp(0.05), TOL, 'PPO 未裁剪负优势梯度')

  // ---- 5) DPO objective and gradients ------------------------------------
  const d = svc.dpoObjective(DPO_ARGS)
  requireFields(assert, d, ['margin', 'sigmoid', 'logLikelihood', 'gradPreferred', 'gradRejected'], 'DPO 结果')
  const margin = 0.5
  const sigmoid = 1 / (1 + Math.exp(-margin))
  near(assert, d.margin, margin, TOL, 'DPO margin=beta·Δlogp')
  near(assert, d.sigmoid, sigmoid, TOL, 'DPO sigmoid')
  near(assert, d.logLikelihood, Math.log(sigmoid), TOL, 'DPO log σ')
  near(assert, d.gradPreferred, 0.5 * (1 - sigmoid), TOL, 'DPO 对 logpPreferred 的梯度')
  near(assert, d.gradRejected, -0.5 * (1 - sigmoid), TOL, 'DPO 对 logpRejected 的梯度')
  const fdDpo = (x) => svc.dpoObjective({logpPreferred: x, logpRejected: 0, beta: 0.5}).logLikelihood
  near(assert, (fdDpo(1 + step) - fdDpo(1 - step)) / (2 * step), d.gradPreferred, 1e-5, 'DPO 偏好梯度必须与中心差分一致')
  const dZero = svc.dpoObjective({logpPreferred: 0, logpRejected: 0, beta: 1})
  near(assert, dZero.logLikelihood, -Math.log(2), TOL, 'DPO 零 margin log σ=-ln2')
  near(assert, dZero.gradPreferred, 0.5, TOL, 'DPO 零 margin 偏好梯度=beta/2')
  near(assert, dZero.gradRejected, -0.5, TOL, 'DPO 零 margin 拒绝梯度=-beta/2')

  // ---- 6) Shapley attribution over hazard ratios -------------------------
  const additive = svc.ecAttribution(CRITERIA, ADDITIVE_HR, {permutations: 200, seed: 7})
  requireFields(assert, additive, ['attribution', 'order'], 'ecAttribution 结果')
  near(assert, additive.attribution.age, 0.1, TOL, '可加 HR 的 Shapley 归因 age')
  near(assert, additive.attribution.sofa, 0.3, TOL, '可加 HR 的 Shapley 归因 sofa')
  near(assert, additive.attribution.lactate, 0.5, TOL, '可加 HR 的 Shapley 归因 lactate')
  assert.deepEqual(additive.order, ['lactate', 'sofa', 'age'], '归因顺序必须按贡献降序')
  const additiveAgain = svc.ecAttribution(CRITERIA, ADDITIVE_HR, {permutations: 200, seed: 7})
  assert.deepEqual(additiveAgain.attribution, additive.attribution, '同种子置换采样必须确定性')
  const interaction = svc.ecAttribution(CRITERIA, INTERACTION_HR, {permutations: 400, seed: 11})
  assert.ok(
    Math.abs(interaction.attribution.age - 0.5) <= 0.15,
    '交互作用 Shapley 归因 age 期望约 0.5，实际 ' + interaction.attribution.age,
  )
  assert.ok(
    Math.abs(interaction.attribution.sofa - 0.5) <= 0.15,
    '交互作用 Shapley 归因 sofa 期望约 0.5，实际 ' + interaction.attribution.sofa,
  )
  near(assert, interaction.attribution.lactate, 0, TOL, '无边际贡献标准的 Shapley 归因必须为 0')
  const efficiency =
    interaction.attribution.age + interaction.attribution.sofa + interaction.attribution.lactate
  near(assert, efficiency, 1, TOL, 'Shapley 效率性 sum(phi)=v(N)-v(empty)')
  const swapped = svc.ecAttribution(CRITERIA, SWAPPED_HR, {permutations: 200, seed: 7})
  near(assert, swapped.attribution.age, 0.3, TOL, '输入变化必须改变归因（age）')
  near(assert, swapped.attribution.sofa, 0.1, TOL, '输入变化必须改变归因（sofa）')
  assert.deepEqual(swapped.order, ['lactate', 'age', 'sofa'], '输入变化必须改变归因顺序')

  // ---- 7) subgroup trigger / execution gating ----------------------------
  const sTriggered = svc.assessSubgroups({hr: 1.03, ciLow: 0.90, ciHigh: 1.18, effectModifier: 'SOFA', cutpoint: 8.0, strata: PAPER_STRATA})
  requireFields(assert, sTriggered, ['trigger', 'executed', 'effectModifier', 'cutpoint'], '不显著时的子组评估')
  assert.equal(sTriggered.trigger, true, '总体 CI 覆盖 1 时必须触发子组分析')
  assert.equal(sTriggered.executed, true, '触发后必须实际执行子组分析')
  assert.equal(sTriggered.cutpoint, 8.0, '必须按给定切点分层')
  assert.equal(sTriggered.effectModifier, 'SOFA', '必须回报效应修饰因子')
  const strata = Array.isArray(sTriggered.strata) ? sTriggered.strata : []
  assert.equal(strata.length, 2, '必须返回两个分层结果')
  const byLabel = Object.fromEntries(strata.map((item) => [item.label, item]))
  assert.ok(byLabel['SOFA<8.0'] && byLabel['SOFA>=8.0'], '分层标签必须与给定 strata 一致')
  assert.equal(byLabel['SOFA<8.0'].significant, true, 'SOFA<8.0 的 CI 排除 1，必须判定显著')
  assert.equal(byLabel['SOFA>=8.0'].significant, true, 'SOFA>=8.0 的 CI 排除 1，必须判定显著')
  assert.equal(sTriggered.anySignificant, true, '存在显著分层时 anySignificant 必须为 true')
  const sBoundary = svc.assessSubgroups({hr: 1.2, ciLow: 1.0, ciHigh: 1.5, effectModifier: 'SOFA', cutpoint: 9.0, strata: [{label: 'SOFA<9.0', hr: 1.4, ciLow: 1.1, ciHigh: 1.8, n: 50}]})
  assert.equal(sBoundary.trigger, true, 'CI 下界恰为 1 时必须触发子组分析')
  assert.equal(sBoundary.executed, true, '边界触发同样必须执行分析')
  const sSignificant = svc.assessSubgroups({hr: 2.0, ciLow: 1.5, ciHigh: 2.6, effectModifier: 'SOFA', cutpoint: 12.0, strata: PAPER_STRATA})
  assert.equal(sSignificant.trigger, false, '总体效应显著（CI 不覆盖 1）时不得触发子组分析')
  assert.equal(sSignificant.executed, false, '总体效应显著时不得执行子组分析')
  assert.match(String(sSignificant.reason || ''), /显著|significant/i, '拒绝执行时必须说明效应显著的依据')
  assert.ok(
    !Array.isArray(sSignificant.strata) || sSignificant.strata.length === 0,
    '总体效应显著时不得返回分层分析结果',
  )
  assert.notEqual(sSignificant.anySignificant, true, '总体效应显著时不得报告显著分层')

  // ---- 8) prompt section reflects the real feedback state ----------------
  const filled = await sectionOf(ctx, assert, '反馈后状态')
  requireFields(assert, filled.json, ['ratings', 'preferencePairs', 'rewardModel', 'ecAttribution', 'ecOrder', 'subgroup'], '反馈后段落')
  assert.equal(filled.json.ratings.length, 2, '段落必须呈现已收集的 2 条评分')
  const high = ratingOf(filled.json, 'runtime-high', assert, '反馈后段落')
  const low = ratingOf(filled.json, 'runtime-low', assert, '反馈后段落')
  near(assert, high.score, model.scores['runtime-high'], TOL, '段落评分分数必须来自奖励模型（高评分）')
  near(assert, low.score, model.scores['runtime-low'], TOL, '段落评分分数必须来自奖励模型（低评分）')
  assert.ok(high.score > low.score, '段落中的奖励分数必须保持偏好方向')
  assert.ok(filled.json.rewardModel && Array.isArray(filled.json.rewardModel.weights), '段落必须暴露奖励模型权重')
  assert.equal(filled.json.preferencePairs.length, 3, '段落必须呈现排序导出的 3 个成对偏好')
  near(assert, filled.json.ecAttribution.age, 0.3, TOL, '段落必须呈现最新 Shapley 归因（age）')
  near(assert, filled.json.ecAttribution.sofa, 0.1, TOL, '段落必须呈现最新 Shapley 归因（sofa）')
  near(assert, filled.json.ecAttribution.lactate, 0.5, TOL, '段落必须呈现最新 Shapley 归因（lactate）')
  assert.deepEqual(filled.json.ecOrder, ['lactate', 'age', 'sofa'], '段落必须呈现最新归因顺序')
  assert.equal(filled.json.subgroup.trigger, false, '段落必须呈现最近一次子组决定（trigger=false）')
  assert.equal(filled.json.subgroup.executed, false, '段落必须呈现最近一次子组决定（executed=false）')
  assert.equal(filled.json.subgroup.cutpoint, 12.0, '段落必须呈现最近一次切点')
  assert.notEqual(filled.text, initial.text, '反馈状态变化后段落文本必须变化')

  // ---- 9) rejection paths (errors are refused, not silently accepted) ----
  assert.throws(() => svc.addRating({targetId: 'bad', features: [1, 0], rating: 0}), /rating|评分|1|5|invalid|范围/i, '评分 0 必须被拒绝')
  assert.throws(() => svc.addRating({targetId: 'bad', features: [1, 0], rating: 6}), /rating|评分|1|5|invalid|范围/i, '评分 6 必须被拒绝')
  assert.throws(() => svc.addRating({targetId: 'bad', features: [1, 0], rating: NaN}), /rating|评分|invalid|数值/i, 'NaN 评分必须被拒绝')
  assert.throws(() => svc.addRanking({order: ['only-one']}), /2|two|至少|invalid|排序/i, '少于 2 项的排序必须被拒绝')
  assert.throws(() => svc.addRanking({order: ['dup', 'dup']}), /duplicate|重复|invalid|排序/i, '重复项的排序必须被拒绝')
  assert.throws(() => svc.ppoObjective({logpNew: 0, logpOld: 0, advantage: 1, clipEpsilon: 0}), /clipEpsilon|epsilon|invalid|裁剪/i, 'clipEpsilon=0 必须被拒绝')
  assert.throws(() => svc.ppoObjective({logpNew: 0, logpOld: 0, advantage: NaN, clipEpsilon: 0.2}), /advantage|invalid|数值/i, 'NaN advantage 必须被拒绝')
  assert.throws(() => svc.dpoObjective({logpPreferred: 0, logpRejected: 0, beta: 0}), /beta|invalid|数值/i, 'beta=0 必须被拒绝')
  assert.throws(() => svc.ecAttribution(CRITERIA, {'': 1.0, age: 1.1}, {}), /subset|missing|age\+sofa|完整|invalid/i, '缺失子集键的风险比映射必须被拒绝')
  assert.throws(() => svc.assessSubgroups({hr: 1.03, ciLow: 0.9, ciHigh: 1.2, effectModifier: 'SOFA', cutpoint: 8.0}), /strata|分层|invalid|子组/i, '触发分析但缺少 strata 必须被拒绝')
  assert.throws(() => svc.assessSubgroups({hr: 1.2, ciLow: 1.5, ciHigh: 0.8, effectModifier: 'SOFA', cutpoint: 8.0, strata: PAPER_STRATA}), /ciLow|区间|invalid|置信/i, 'ciLow>ciHigh 必须被拒绝')
  let inconsistent = false
  try {
    svc.addRating({targetId: 'runtime-mismatch', features: [1, 0, 0], rating: 3})
    svc.rewardModel()
  } catch {
    inconsistent = true
  }
  assert.equal(inconsistent, true, '特征维度不一致的评分样本必须在登记或拟合时被拒绝')
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, ROLE, '本检查仅适用于评价反馈角色 evaluationFeedback，实际角色为 ' + String(role))
  assert.equal(typeof runTask, 'function', 'integrationCheck 必须由宿主提供真实 runTask')
  assert.ok(ctx && typeof ctx.reflect.get === 'function', 'integrationCheck 必须收到真实 DSH 上下文')

  let svc
  try {
    svc = ctx.reflect.get(SERVICE_KEY)
  } catch (error) {
    fail(assert, '真实宿主中未注册评价反馈服务 ' + SERVICE_KEY, error && error.message)
  }
  assert.ok(svc && typeof svc === 'object', 'ctx.reflect.get("' + SERVICE_KEY + '") 必须返回真实服务值')

  const afterHook = (state) => (agent, payload) => {
    state.requests = (payload && Array.isArray(payload.requests) && payload.requests) || []
    state.events = (payload && Array.isArray(payload.events) && payload.events) || []
    state.agentId = agent && agent.session && typeof agent.session.id === 'string' ? agent.session.id : null
  }
  const requireAgentSession = (state, label) => {
    assert.equal(typeof state.agentId, 'string', label + '：after(agent) 必须提供真实 Agent 会话 id')
    const recent = svc.snapshot().recentEvents
    const hit = (Array.isArray(recent) ? recent : []).some((event) => event && event.sessionId === state.agentId)
    assert.ok(hit, label + '：机制没有观察到真实 Agent 会话 ' + state.agentId + ' 的事件')
  }

  // ==================== Task A: non-significant overall effect ============
  const countersA = svc.snapshot().counters
  svc.addRanking({order: ['protocol-A', 'protocol-B', 'protocol-C']})
  svc.addRating({targetId: 'protocol-A', features: [1, 0], rating: 5})
  svc.addRating({targetId: 'protocol-B', features: [0, 1], rating: 2})
  svc.ecAttribution(CRITERIA, ADDITIVE_HR, {permutations: 200, seed: 7})
  svc.assessSubgroups({hr: 1.03, ciLow: 0.90, ciHigh: 1.18, effectModifier: 'SOFA', cutpoint: 8.0, strata: PAPER_STRATA})
  const sectionA = await sectionOf(ctx, assert, '集成任务 A 前')
  const modelA = svc.rewardModel()
  const pairsA = svc.preferencePairs()
  assert.ok(
    modelA.scores['protocol-A'] - modelA.scores['protocol-B'] > 1,
    '任务 A 前：评分 5 的 protocol-A 必须排在评分 2 的 protocol-B 之前（实际 ' +
      modelA.scores['protocol-A'] + ' vs ' + modelA.scores['protocol-B'] + '）',
  )
  assert.equal(sectionA.json.subgroup.trigger, true, '任务 A 前：不显著总体效应必须在段落中标记触发子组分析')
  assert.equal(sectionA.json.subgroup.executed, true, '任务 A 前：触发后必须已执行子组分析')
  assert.equal(sectionA.json.ecAttribution.age !== undefined, true, '任务 A 前：段落必须包含 Shapley 归因')

  const SUBGROUP_TOOL_A = {
    hr: 1.03,
    ciLow: 0.90,
    ciHigh: 1.18,
    effectModifier: 'SOFA',
    cutpoint: 10.0,
    strata: [
      {label: 'SOFA<10.0', hr: 1.5512, ciLow: 1.3011, ciHigh: 1.8604, n: 132},
      {label: 'SOFA>=10.0', hr: 0.6123, ciLow: 0.4510, ciHigh: 0.8307, n: 84},
    ],
  }
  const FINAL_A = '任务 A：偏好协议为 protocol-A；PPO/DPO 目标与梯度、SOFA<10.0 与 SOFA>=10.0 分层结果均已核对。'
  const stateA = {}
  await runTask({
    prompt: 'EXPERT-A：读取专家反馈状态，核对策略目标，并在总体效应不显著时执行 SOFA 亚组分析。',
    responses: [
      {tool: TOOL, arguments: {action: 'policy', policy: PPO_ARGS}},
      {tool: TOOL, arguments: {action: 'policy', policy: DPO_ARGS}},
      {tool: TOOL, arguments: {action: 'subgroup', subgroup: SUBGROUP_TOOL_A}},
      FINAL_A,
    ],
    after: afterHook(stateA),
  })

  assert.ok(stateA.requests.length >= 4, '任务 A：4 个确定性响应必须产生至少 4 次真实模型请求')
  const agentTextA = requestText(stateA.requests[0])
  assert.ok(agentTextA.includes('EXPERT-A'), '任务 A：首次模型请求必须包含真实任务输入')
  assert.equal(
    countOccurrences(agentTextA, sectionA.text),
    1,
    '任务 A：反馈段落在首个模型请求的实际正文中必须恰好出现 1 次（去重失败或未注入）',
  )
  const declarationsA = Array.isArray(stateA.requests[0].tools) ? stateA.requests[0].tools : []
  const declarationA = declarationsA.find((candidate) => candidate && candidate.name === TOOL)
  assert.ok(declarationA, '任务 A：首个模型请求必须声明工具 ' + TOOL + '（模型看不到工具则无法驱动机制）')
  assert.ok(
    declarationA.parameters && Array.isArray(declarationA.parameters.required) && declarationA.parameters.required.includes('action'),
    '任务 A：模型可见工具必须要求 action 参数',
  )
  assert.ok(pairsA.length === 3, '任务 A 前：排序必须已转换为 3 个成对偏好')

  // Tool outputs must travel back into the next model request.
  assert.equal(toolMessagesOf(stateA.requests[1]).length, 1, '任务 A：第一个工具结果必须回到下一次模型请求')
  assert.equal(toolMessagesOf(stateA.requests[2]).length, 2, '任务 A：前两个工具结果必须回到第三次模型请求')
  assert.equal(toolMessagesOf(stateA.requests[3]).length, 3, '任务 A：三个工具结果必须回到第四次模型请求')
  const ppoTool = latestToolValue(assert, stateA.requests[1], '任务 A/PPO')
  assert.equal(ppoTool.action, 'policy', '任务 A：PPO 工具结果必须标记 action=policy')
  assert.equal(ppoTool.method, 'ppo', '任务 A：PPO 工具结果必须标记 method=ppo')
  near(assert, ppoTool.ratio, Math.exp(0.05), 1e-12, '任务 A：模型可见 PPO ratio')
  near(assert, ppoTool.objective, 2 * Math.exp(0.05), TOL, '任务 A：模型可见 PPO 目标')
  near(assert, ppoTool.gradLogpNew, 2 * Math.exp(0.05), TOL, '任务 A：模型可见 PPO 梯度')
  const ppoService = svc.ppoObjective(PPO_ARGS)
  near(assert, ppoTool.objective, ppoService.objective, TOL, '任务 A：工具 PPO 目标必须等于真实服务输出')
  near(assert, ppoTool.gradLogpNew, ppoService.gradLogpNew, TOL, '任务 A：工具 PPO 梯度必须等于真实服务输出')
  const dpoTool = latestToolValue(assert, stateA.requests[2], '任务 A/DPO')
  assert.equal(dpoTool.method, 'dpo', '任务 A：DPO 工具结果必须标记 method=dpo')
  const dpoService = svc.dpoObjective(DPO_ARGS)
  const dpoSigmoid = 1 / (1 + Math.exp(-0.5))
  near(assert, dpoTool.margin, 0.5, TOL, '任务 A：模型可见 DPO margin')
  near(assert, dpoTool.sigmoid, dpoSigmoid, TOL, '任务 A：模型可见 DPO sigmoid')
  near(assert, dpoTool.logLikelihood, Math.log(dpoSigmoid), TOL, '任务 A：模型可见 DPO log σ')
  near(assert, dpoTool.gradPreferred, 0.5 * (1 - dpoSigmoid), TOL, '任务 A：模型可见 DPO 偏好梯度')
  near(assert, dpoTool.gradRejected, -0.5 * (1 - dpoSigmoid), TOL, '任务 A：模型可见 DPO 拒绝梯度')
  near(assert, dpoTool.gradPreferred, dpoService.gradPreferred, TOL, '任务 A：工具 DPO 梯度必须等于真实服务输出')
  const subgroupToolA = latestToolValue(assert, stateA.requests[3], '任务 A/子组')
  assert.equal(subgroupToolA.action, 'subgroup', '任务 A：子组工具结果必须标记 action=subgroup')
  assert.equal(subgroupToolA.trigger, true, '任务 A：不显著总体效应必须触发子组分析')
  assert.equal(subgroupToolA.executed, true, '任务 A：触发后工具必须实际执行子组分析')
  assert.equal(subgroupToolA.cutpoint, 10.0, '任务 A：执行时必须使用调用方给定的切点')
  assert.equal(subgroupToolA.anySignificant, true, '任务 A：两个分层 CI 排除 1 时必须报告显著')
  const subgroupStrataA = Array.isArray(subgroupToolA.strata) ? subgroupToolA.strata : []
  assert.equal(subgroupStrataA.length, 2, '任务 A：必须返回两个分层的评估结果')
  for (const item of subgroupStrataA) {
    assert.equal(item.significant, true, '任务 A：分层 ' + item.label + ' 的 CI 排除 1，必须判定显著')
  }
  const subgroupServiceA = svc.assessSubgroups(SUBGROUP_TOOL_A)
  assert.equal(subgroupToolA.trigger, subgroupServiceA.trigger, '任务 A：工具触发决定必须等于真实服务输出')
  assert.equal(subgroupToolA.executed, subgroupServiceA.executed, '任务 A：工具执行决定必须等于真实服务输出')
  assert.equal(subgroupToolA.cutpoint, subgroupServiceA.cutpoint, '任务 A：工具切点必须等于真实服务输出')

  // The tool-driven decision must have changed the plugin state, visible in
  // the next prompt assembly (cutpoint 8.0 -> 10.0).
  const sectionAAfter = await sectionOf(ctx, assert, '集成任务 A 后')
  assert.equal(sectionAAfter.json.subgroup.cutpoint, 10.0, '任务 A 后：工具执行结果必须更新反馈状态（切点 10.0）')
  assert.equal(sectionAAfter.json.subgroup.executed, true, '任务 A 后：反馈状态必须记录已执行子组分析')
  near(assert, ratingOf(sectionAAfter.json, 'protocol-A', assert, '任务 A 后段落').score, modelA.scores['protocol-A'], TOL, '任务 A 后：评分分数必须保持来自奖励模型')
  assert.equal(sectionAAfter.json.preferencePairs.length, 3, '任务 A 后：成对偏好必须保持')
  requireAgentSession(stateA, '任务 A')
  assert.ok(
    svc.snapshot().counters.events > countersA.events,
    '任务 A：真实 Agent 回合必须产生被机制观察的新事件（events ' + countersA.events + ' -> ' + svc.snapshot().counters.events + '）',
  )
  const callsA = stateA.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === TOOL)
  assert.ok(callsA.length >= 3, '任务 A：真实会话事件中必须至少有 3 次 ' + TOOL + ' 工具调用')
  const resultsA = stateA.events.filter((event) => event && event.type === 'tool/result')
  const failedA = resultsA.filter((event) => event.data && event.data.message && event.data.message.isError === true)
  assert.equal(failedA.length, 0, '任务 A：真实会话中的工具调用不得失败（失败 ' + failedA.length + ' 次）')

  // ==================== Task B: significant overall effect ================
  const countersB = svc.snapshot().counters
  svc.addRating({targetId: 'protocol-C', features: [1, 1], rating: 2})
  svc.addRating({targetId: 'protocol-D', features: [1, 2], rating: 5})
  svc.addRanking({order: ['protocol-D', 'protocol-C']})
  svc.assessSubgroups({hr: 2.0, ciLow: 1.5, ciHigh: 2.6, effectModifier: 'SOFA', cutpoint: 8.0, strata: PAPER_STRATA})
  const sectionB = await sectionOf(ctx, assert, '集成任务 B 前')
  const modelB = svc.rewardModel()
  assert.ok(
    modelB.scores['protocol-D'] - modelB.scores['protocol-C'] > 1,
    '任务 B 前：评分 5 的 protocol-D 必须排在评分 2 的 protocol-C 之前（实际 ' +
      modelB.scores['protocol-D'] + ' vs ' + modelB.scores['protocol-C'] + '）',
  )
  assert.equal(sectionB.json.ratings.length, 4, '任务 B 前：段落必须累积 4 条评分')
  assert.equal(sectionB.json.preferencePairs.length, 4, '任务 B 前：段落必须累积 4 个成对偏好')
  assert.ok(
    sectionB.json.preferencePairs.some((pair) => pairKey(pair) === 'protocol-D>protocol-C'),
    '任务 B 前：段落必须包含新排序导出的 protocol-D>protocol-C 偏好',
  )
  assert.equal(sectionB.json.subgroup.trigger, false, '任务 B 前：显著总体效应必须在段落中标记不触发子组分析')
  assert.equal(sectionB.json.subgroup.executed, false, '任务 B 前：显著总体效应不得执行子组分析')
  near(assert, sectionB.json.ecAttribution.age, 0.1, TOL, '任务 B 前：段落必须保留此前的 Shapley 归因（age）')
  near(assert, sectionB.json.ecAttribution.sofa, 0.3, TOL, '任务 B 前：段落必须保留此前的 Shapley 归因（sofa）')
  assert.deepEqual(sectionB.json.ecOrder, ['lactate', 'sofa', 'age'], '任务 B 前：段落必须保留此前的归因顺序')
  assert.notEqual(sectionB.text, sectionA.text, '反馈状态变化后段落文本必须变化（任务 A/B 对照）')

  const SUBGROUP_TOOL_B = {
    hr: 2.0,
    ciLow: 1.5,
    ciHigh: 2.6,
    effectModifier: 'SOFA',
    cutpoint: 6.0,
    strata: [
      {label: 'SOFA<6.0', hr: 3.0, ciLow: 2.0, ciHigh: 4.0, n: 40},
      {label: 'SOFA>=6.0', hr: 1.15, ciLow: 0.80, ciHigh: 1.55, n: 60},
    ],
  }
  const FINAL_B = '任务 B：总体效应显著，不启动亚组分析。'
  const stateB = {}
  await runTask({
    prompt: 'EXPERT-B：总体效应已显著；若机制拒绝，请如实说明不执行亚组分析。',
    responses: [
      {tool: TOOL, arguments: {action: 'subgroup', subgroup: SUBGROUP_TOOL_B}},
      FINAL_B,
    ],
    after: afterHook(stateB),
  })

  assert.ok(stateB.requests.length >= 2, '任务 B：2 个确定性响应必须产生至少 2 次真实模型请求')
  const agentTextB = requestText(stateB.requests[0])
  assert.ok(agentTextB.includes('EXPERT-B'), '任务 B：首次模型请求必须包含真实任务输入')
  assert.equal(
    countOccurrences(agentTextB, sectionB.text),
    1,
    '任务 B：反馈段落在首个模型请求的实际正文中必须恰好出现 1 次',
  )
  assert.equal(toolMessagesOf(stateB.requests[1]).length, 1, '任务 B：工具结果必须回到下一次模型请求')
  const subgroupToolB = latestToolValue(assert, stateB.requests[1], '任务 B/子组')
  assert.equal(subgroupToolB.action, 'subgroup', '任务 B：子组工具结果必须标记 action=subgroup')
  assert.equal(subgroupToolB.trigger, false, '任务 B：显著的总体效应不得触发子组分析')
  assert.equal(subgroupToolB.executed, false, '任务 B：总体效应显著时工具不得执行子组分析')
  assert.match(String(subgroupToolB.reason || ''), /显著|significant/i, '任务 B：拒绝执行时必须说明效应显著的依据')
  assert.equal(subgroupToolB.cutpoint, 6.0, '任务 B：拒绝执行仍必须回报请求的切点')
  assert.ok(
    !Array.isArray(subgroupToolB.strata) || subgroupToolB.strata.length === 0,
    '任务 B：拒绝执行时不得返回任何分层分析结果',
  )
  assert.notEqual(subgroupToolB.anySignificant, true, '任务 B：拒绝执行时不得报告显著分层')
  const subgroupServiceB = svc.assessSubgroups(SUBGROUP_TOOL_B)
  assert.equal(subgroupToolB.trigger, subgroupServiceB.trigger, '任务 B：工具触发决定必须等于真实服务输出')
  assert.equal(subgroupToolB.executed, subgroupServiceB.executed, '任务 B：工具执行决定必须等于真实服务输出')
  const sectionBAfter = await sectionOf(ctx, assert, '集成任务 B 后')
  assert.equal(sectionBAfter.json.subgroup.cutpoint, 6.0, '任务 B 后：拒绝执行也必须在反馈状态中记录请求的切点')
  assert.equal(sectionBAfter.json.subgroup.executed, false, '任务 B 后：反馈状态必须记录未执行子组分析')
  assert.equal(sectionBAfter.json.ratings.length, 4, '任务 B 后：段落必须保留全部 4 条评分')
  assert.ok(
    ratingOf(sectionBAfter.json, 'protocol-D', assert, '任务 B 后段落').score -
      ratingOf(sectionBAfter.json, 'protocol-C', assert, '任务 B 后段落').score >
      1,
    '任务 B 后：段落奖励分数必须保持 protocol-D 优先的反转偏好',
  )
  requireAgentSession(stateB, '任务 B')
  assert.ok(
    svc.snapshot().counters.events > countersB.events,
    '任务 B：真实 Agent 回合必须产生被机制观察的新事件（events ' + countersB.events + ' -> ' + svc.snapshot().counters.events + '）',
  )
  const callsB = stateB.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === TOOL)
  assert.ok(callsB.length >= 1, '任务 B：真实会话事件中必须至少有 1 次 ' + TOOL + ' 工具调用')
  const resultsB = stateB.events.filter((event) => event && event.type === 'tool/result')
  const failedB = resultsB.filter((event) => event.data && event.data.message && event.data.message.isError === true)
  assert.equal(failedB.length, 0, '任务 B：真实会话中的工具调用不得失败（失败 ' + failedB.length + ' 次）')
}