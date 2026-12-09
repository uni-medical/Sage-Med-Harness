// LOCKED: false
/**
 * 独立行为验收：AI-HOPE 改编的对话式分析编排扩展（harness.role = orchestration）。
 *
 * 控制流程（论文依据）：自然语言筛选条件 → “属性-运算符-值”子句（and/or、嵌套括号）→ 按子句在表达式中的
 * 位置以后缀顺序求值（默认左结合，括号覆盖顺序）→ 划分 case/control → 固定步骤 Odds Ratio（2x2 + 卡方）
 * 与生存分析（KM、log-rank、Cox HR，单/多变量）→ 结构化报告。集成任务保持原生 Agent 循环，插件以
 * 唯一前缀的 ctx 服务 + prompt section + 模型可见工具接入；模型做出的筛选/分析决定由真实解析器与
 * 确定性统计执行，而不是静态提示或外部模型。
 *
 * 本文件只调用当前 Profile 中已安装的真实服务（ctx.reflect.get / systemPrompt.assemble / tools.definitions）
 * 与真实 Agent 回合，不导入插件源码、不构造伪 ctx、不请求外部模型，也不依赖旧 Entry 的 ID 或源码目录。
 * 所需公开契约（修复实现须满足）：
 *   ctx 服务名含唯一前缀（/(ai-?hope|orchestrat)/i），并提供
 *     parseCriteria(text) -> {clauses:[{attribute,operator,value}], expression}
 *     evaluateCriteria(text, rows) -> boolean[]（与 rows 等长）
 *     defineCohorts({case,control,rows}) -> {case:number[],control:number[]}
 *     oddsRatio({caseInside,caseOutside,controlInside,controlOutside}) -> {table:[[a,b],[c,d]],oddsRatio,chiSquare,pValue}
 *     survival({groups:{case:[{time,event,...}],control:[...]}, covariates?}) -> {kaplanMeier:{case:[[t,S]],control:[[t,S]]},logRankP,hazardRatio,covariateHazardRatios?}
 *   systemPrompt 段落名含唯一前缀，说明子句语法与固定步骤顺序；
 *   一个模型可见工具名含唯一前缀，参数含字符串 criteria，返回结构化报告（cohort 规模与统计量）。
 */

const PLUGIN_PREFIX = /(ai-?hope|orchestrat)/i

/** 数据：8 个样本的固定临床属性；算法：为子句求值、括号优先级与集合/区间/否定运算符提供可独立验算的真值表。 */
const ROWS = Object.freeze([
  {sample_id: 'S1', age: 35, gender: 'male', stage: 'I'},
  {sample_id: 'S2', age: 45, gender: 'female', stage: 'II'},
  {sample_id: 'S3', age: 55, gender: 'male', stage: 'III'},
  {sample_id: 'S4', age: 25, gender: 'female', stage: 'IV'},
  {sample_id: 'S5', age: 65, gender: 'male', stage: 'II'},
  {sample_id: 'S6', age: 45, gender: 'male', stage: 'IV'},
  {sample_id: 'S7', age: 55, gender: 'female', stage: 'I'},
  {sample_id: 'S8', age: 30, gender: 'female', stage: 'III'},
])

/** 2x2：case 12/18，control 9/48 → OR=3.5556，chi-square=6.2916，df=1 的 p≈0.0122。 */
const TABLE = {caseInside: 12, caseOutside: 18, controlInside: 9, controlOutside: 48}

const key = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

/** 数据：任意返回值；算法：深度遍历，收集“字段名-数值”对，用于容错读取统计结果。 */
function walk(value, visit, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return
  visit(value)
  for (const child of Object.values(value)) walk(child, visit, depth + 1)
}

function numberEntries(root) {
  const found = []
  walk(root, object => {
    for (const [name, value] of Object.entries(object)) {
      if (typeof value === 'number' && Number.isFinite(value)) found.push([name, value])
    }
  })
  return found
}

function numberField(root, names) {
  const entries = numberEntries(root)
  for (const wanted of names) {
    for (const [name, value] of entries) if (key(name) === wanted) return value
  }
}

function numberLike(root, pattern) {
  for (const [name, value] of numberEntries(root)) if (pattern.test(key(name))) return value
}

function tableOf(root) {
  let found
  walk(root, object => {
    if (found) return
    for (const value of Object.values(object)) {
      if (Array.isArray(value) && value.length === 2 && value.every(row => Array.isArray(row) && row.length === 2 && row.every(n => typeof n === 'number'))) found = value
    }
  })
  return found
}

function arrayField(root, names) {
  if (!root || typeof root !== 'object') return undefined
  for (const name of names) if (Array.isArray(root[name])) return root[name]
  return undefined
}

function indicesOf(value) {
  if (Array.isArray(value)) {
    if (value.every(item => Number.isInteger(item))) return value
    const nested = value.find(item => item && Array.isArray(item.indices))
    if (nested) return nested.indices
    return undefined
  }
  if (value && Array.isArray(value.indices)) return value.indices
  if (value && Array.isArray(value.samples)) return value.samples.every(item => Number.isInteger(item)) ? value.samples : undefined
}

function clausesOf(result) {
  const clauses = arrayField(result, ['clauses', 'criteria', 'conditions', 'filters', 'terms'])
  if (clauses) return clauses
  return Array.isArray(result) && result.every(item => item && typeof item === 'object') ? result : undefined
}

function clauseField(clause, names) {
  for (const name of names) if (clause[name] !== undefined) return clause[name]
  const keys = Object.keys(clause)
  for (const name of names) {
    const hit = keys.find(candidate => key(candidate) === key(name))
    if (hit) return clause[hit]
  }
}

function maskOf(result, length) {
  if (Array.isArray(result) && result.every(item => typeof item === 'boolean')) return result
  const mask = arrayField(result, ['matches', 'mask', 'result', 'selected', 'values', 'flags'])
  if (mask && mask.every(item => typeof item === 'boolean')) return mask
  const selected = arrayField(result, ['selected', 'indices'])
  if (selected && selected.every(item => Number.isInteger(item))) return Array.from({length}, (_, index) => selected.includes(index))
  return undefined
}

/** 数据：cm 值；算法：Karney 近似的互补误差函数，用于独立验算 df=1 的卡方 p 值（误差 < 1e-7）。 */
function erfc(value) {
  const z = Math.abs(value), t = 1 / (1 + z / 2), poly = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))))
  return value >= 0 ? poly : 2 - poly
}

function chiSquareP(chiSquare) {
  return erfc(Math.sqrt(Math.max(0, chiSquare) / 2))
}

/** 数据：任意值；算法：沿原型链收集方法，兼容 cordis Service（原型方法）与 ctx.provide 的普通对象。 */
function methodsOf(service) {
  const found = [], seen = new Set()
  let target = service
  while (target && target !== Object.prototype && target !== Function.prototype) {
    for (const name of Object.getOwnPropertyNames(target)) {
      if (seen.has(name) || name === 'constructor') continue
      seen.add(name)
      const descriptor = Object.getOwnPropertyDescriptor(target, name)
      if (typeof descriptor?.value === 'function') found.push([name, descriptor.value])
    }
    target = Object.getPrototypeOf(target)
  }
  return found
}

function bind(service, aliases) {
  const methods = methodsOf(service)
  for (const alias of aliases) {
    const exact = methods.find(([name]) => key(name) === key(alias))
    if (exact) return {name: exact[0], fn: exact[1].bind(service)}
  }
  for (const alias of aliases) {
    const pattern = new RegExp(alias, 'i')
    const loose = methods.find(([name]) => pattern.test(name))
    if (loose) return {name: loose[0], fn: loose[1].bind(service)}
  }
  return undefined
}

/** 数据：候选服务名；算法：优先用字符串属性名精确读取，再回退唯一前缀的常见名，不枚举 Symbol 存储。 */
function servicesUnderTest(ctx) {
  const names = new Set()
  for (const declared of Object.keys(ctx.reflect?.props ?? {})) if (PLUGIN_PREFIX.test(declared)) names.add(declared)
  for (const fallback of ['aihope.orchestrator', 'ai-hope.orchestrator', 'orchestration.aihope', 'aihope']) names.add(fallback)
  return [...names]
}

function locateService(ctx, assert) {
  const checked = []
  for (const name of servicesUnderTest(ctx)) {
    let value
    try { value = ctx.reflect.get(name) } catch (error) { checked.push(name + ':' + String(error?.message ?? error)); continue }
    if (!value || typeof value !== 'object') continue
    checked.push(name)
    const methods = methodsOf(value)
    if (methods.some(([method]) => /(criteria|clause|evaluate|cohort|odds|survival)/i.test(method))) return {name, value, methods}
  }
  assert.fail('未在当前真实 Profile 中找到带唯一前缀的编排服务；已检查: ' + (checked.length ? checked.join(', ') : '无匹配声明') + '。完整实现须注册唯一前缀的 ctx 服务（parseCriteria/evaluateCriteria/defineCohorts/oddsRatio/survival）。')
}

async function call(fn, attempts, label) {
  const errors = []
  for (const args of attempts) {
    try { return await fn(...args) } catch (error) { errors.push(String(error?.message ?? error)) }
  }
  throw new Error(label + ' 的所有调用形式均失败: ' + errors.join(' | '))
}

async function rejection(label, fn, attempts) {
  try {
    const result = await call(fn, attempts, label)
    return !!(result && (result.error || result.ok === false || result.rejected === true || result.valid === false))
  } catch {
    return true
  }
}

/** 数据：真实上下文；算法：注册服务与提示段落的运行时覆盖（子句解析、后缀顺序、队列划分、OR、生存）。 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration')
  assert.equal(typeof entryId, 'string')

  const {name: serviceName, value: service} = locateService(ctx, assert)
  assert.ok(serviceName, '服务名必须带唯一前缀')
  assert.match(serviceName, PLUGIN_PREFIX)

  const parse = bind(service, ['parseCriteria', 'parseClauses', 'parse'])
  const evaluate = bind(service, ['evaluateCriteria', 'matchSamples', 'evaluate', 'match'])
  const cohorts = bind(service, ['defineCohorts', 'selectCohorts', 'cohorts'])
  const odds = bind(service, ['oddsRatio', 'runOddsRatio', 'odds'])
  const survival = bind(service, ['survivalAnalysis', 'runSurvival', 'survival'])
  assert.ok(parse, serviceName + ' 缺少子句解析方法（parseCriteria）')
  assert.ok(evaluate, serviceName + ' 缺少子句求值方法（evaluateCriteria）')
  assert.ok(cohorts, serviceName + ' 缺少 case/control 划分方法（defineCohorts）')
  assert.ok(odds, serviceName + ' 缺少优势比方法（oddsRatio）')
  assert.ok(survival, serviceName + ' 缺少生存分析方法（survival）')

  // 1) 解析：每条子句必须是“属性-运算符-值”，且按源顺序给出。
  const parsed = await call(parse.fn, [
    ['(age is greater than 30) and ((gender is male) or (age is greater than 50))'],
    [{criteria: '(age is greater than 30) and ((gender is male) or (age is greater than 50))'}],
  ], 'parseCriteria')
  const clauses = clausesOf(parsed)
  assert.ok(Array.isArray(clauses) && clauses.length === 3, '解析结果应含 3 条子句，实际: ' + JSON.stringify(parsed))
  const attributes = clauses.map(clause => String(clauseField(clause, ['attribute', 'field', 'column', 'key', 'name'])).toLowerCase())
  assert.deepEqual(attributes, ['age', 'gender', 'age'])
  const first = clauses[0]
  assert.match(String(clauseField(first, ['operator', 'op', 'comparator', 'comparison'])), /greater|>|gt/i)
  assert.equal(Number(clauseField(first, ['value', 'values', 'threshold', 'operand'])), 30)

  // 2) 求值：默认按子句位置后缀（左结合）求值，括号覆盖顺序。
  const mask = await call(evaluate.fn, [
    ['(age is greater than 30) and (gender is male)', ROWS],
    [{criteria: '(age is greater than 30) and (gender is male)', rows: ROWS}],
  ], 'evaluateCriteria')
  const conjunction = maskOf(mask, ROWS.length)
  assert.ok(Array.isArray(conjunction), '求值结果应是布尔数组: ' + JSON.stringify(mask).slice(0, 400))
  assert.deepEqual(Array.from(conjunction), [true, false, true, false, true, true, false, false])

  // 左结合判别式：A or B and C 必须等于 (A or B) and C，而非 A or (B and C)。
  const leftToRight = maskOf(await call(evaluate.fn, [
    ['(age is greater than 30) or (gender is male) and (age is greater than 50)', ROWS],
    [{criteria: '(age is greater than 30) or (gender is male) and (age is greater than 50)', rows: ROWS}],
  ], 'evaluateCriteria'), ROWS.length)
  assert.deepEqual(Array.from(leftToRight), [false, false, true, false, true, false, true, false])

  const nested = maskOf(await call(evaluate.fn, [
    ['(age is greater than 30) and ((gender is male) or (age is greater than 50))', ROWS],
    [{criteria: '(age is greater than 30) and ((gender is male) or (age is greater than 50))', rows: ROWS}],
  ], 'evaluateCriteria'), ROWS.length)
  assert.deepEqual(Array.from(nested), [true, false, true, false, true, true, true, false])

  // 运算符覆盖：集合包含、区间、否定；边界为严格不等号。
  const setMask = maskOf(await call(evaluate.fn, [
    ['(stage is in {I, II})', ROWS],
    [{criteria: '(stage is in {I, II})', rows: ROWS}],
  ], 'evaluateCriteria'), ROWS.length)
  assert.deepEqual(Array.from(setMask), [true, true, false, false, true, false, true, false])

  const rangeMask = maskOf(await call(evaluate.fn, [
    ['(age from 40 to 60)', ROWS],
    [{criteria: '(age from 40 to 60)', rows: ROWS}],
  ], 'evaluateCriteria'), ROWS.length)
  assert.deepEqual(Array.from(rangeMask), [false, true, true, false, false, true, true, false])

  const negation = maskOf(await call(evaluate.fn, [
    ['(gender is not male)', ROWS],
    [{criteria: '(gender is not male)', rows: ROWS}],
  ], 'evaluateCriteria'), ROWS.length)
  assert.deepEqual(Array.from(negation), [false, true, false, true, false, false, true, true])

  const boundary = maskOf(await call(evaluate.fn, [
    ['(age is greater than 30)', [{age: 30}]],
    [{criteria: '(age is greater than 30)', rows: [{age: 30}]}],
  ], 'evaluateCriteria'), 1)
  assert.deepEqual(Array.from(boundary), [false])
  const above = maskOf(await call(evaluate.fn, [
    ['(age is greater than 30)', [{age: 31}]],
    [{criteria: '(age is greater than 30)', rows: [{age: 31}]}],
  ], 'evaluateCriteria'), 1)
  assert.deepEqual(Array.from(above), [true])

  // 3) 反例：括号不闭合与未知运算符必须被拒绝，不能静默放行。
  assert.ok(await rejection('括号不闭合', evaluate.fn, [
    ['(age is greater than 30', ROWS],
    [{criteria: '(age is greater than 30', rows: ROWS}],
  ]), '括号不闭合的条件被静默接受')
  assert.ok(await rejection('未知运算符', parse.fn, [
    ['age approximately 30'],
    [{criteria: 'age approximately 30'}],
  ]), '未知运算符被静默接受')

  // 4) case/control 队列：互斥且与真值表一致。
  const cohortResult = await call(cohorts.fn, [
    [{case: '(stage is in {III, IV})', control: '(stage is in {I, II})', rows: ROWS}],
    ['(stage is in {III, IV})', '(stage is in {I, II})', ROWS],
  ], 'defineCohorts')
  const caseIndices = indicesOf(cohortResult?.case ?? cohortResult?.cases ?? arrayField(cohortResult, ['case', 'cases']))
  const controlIndices = indicesOf(cohortResult?.control ?? cohortResult?.controls ?? arrayField(cohortResult, ['control', 'controls']))
  assert.deepEqual([...(caseIndices ?? [])].sort((a, b) => a - b), [2, 3, 5, 7])
  assert.deepEqual([...(controlIndices ?? [])].sort((a, b) => a - b), [0, 1, 4, 6])
  assert.equal((caseIndices ?? []).filter(index => (controlIndices ?? []).includes(index)).length, 0, 'case 与 control 必须互斥')

  // 5) Odds Ratio：2x2 列联表 + 卡方，数值独立验算。
  const oddsResult = await call(odds.fn, [
    [TABLE],
    [TABLE.caseInside, TABLE.caseOutside, TABLE.controlInside, TABLE.controlOutside],
    [{table: [[TABLE.caseInside, TABLE.caseOutside], [TABLE.controlInside, TABLE.controlOutside]]}],
  ], 'oddsRatio')
  const table = tableOf(oddsResult)
  assert.deepEqual(table, [[12, 18], [9, 48]])
  const [[a, b], [c, d]] = table
  const expectedOdds = (a * d) / (b * c)
  const expectedChi = ((a + b + c + d) * (a * d - b * c) ** 2) / ((a + b) * (c + d) * (a + c) * (b + d))
  const reportedOdds = numberField(oddsResult, ['oddsratio', 'or']) ?? numberLike(oddsResult, /oddsratio|^or$/)
  const reportedChi = numberField(oddsResult, ['chisquare', 'chi2', 'x2', 'chisq']) ?? numberLike(oddsResult, /chisquare|chi2|chisq/)
  const reportedP = numberField(oddsResult, ['pvalue', 'p']) ?? numberLike(oddsResult, /pvalue|pval|^p$/)
  assert.ok(Math.abs(reportedOdds - expectedOdds) < 1e-6, '优势比与 2x2 表不一致: ' + reportedOdds + ' != ' + expectedOdds)
  assert.ok(Math.abs(expectedOdds - 3.5556) < 0.01, '固定数据优势比应为 3.5556')
  assert.ok(Math.abs(reportedChi - expectedChi) < 1e-6, '卡方统计量与列联表不一致: ' + reportedChi + ' != ' + expectedChi)
  assert.ok(Math.abs(reportedP - chiSquareP(expectedChi)) < 1e-4, '卡方 p 值不是 df=1 的独立验算值: ' + reportedP + ' != ' + chiSquareP(expectedChi))

  // 6) 生存分析：KM、log-rank、Cox HR（单变量），完全分离的两组 HR 必须 > 1。
  const separated = {
    case: [{time: 2, event: 1, age: 60}, {time: 4, event: 1, age: 62}, {time: 6, event: 1, age: 64}, {time: 8, event: 1, age: 66}],
    control: [{time: 14, event: 1, age: 60}, {time: 16, event: 1, age: 62}, {time: 18, event: 1, age: 64}, {time: 20, event: 1, age: 66}],
  }
  const attemptsFor = (groups, covariates) => [
    [{groups: {case: groups.case, control: groups.control}, covariates}],
    [{groups: {case: groups.case, control: groups.control}}],
    [{case: groups.case, control: groups.control, covariates}],
    [groups.case, groups.control],
  ]
  const survivalResult = await call(survival.fn, attemptsFor(separated, undefined), 'survival')

  // KM 曲线：case 组在 2/4/6/8 全事件 → S = 0.75/0.5/0.25/0。
  const kmCurve = (() => {
    let curve
    walk(survivalResult, object => {
      if (curve) return
      for (const [name, value] of Object.entries(object)) {
        if (/kaplan|km|curve/i.test(key(name))) {
          const holder = value && typeof value === 'object' ? (value.case ?? value[0]) : undefined
          if (Array.isArray(holder)) curve = holder
          else if (Array.isArray(value)) curve = value
        }
      }
    })
    return curve
  })()
  assert.ok(Array.isArray(kmCurve) && kmCurve.length >= 4, '生存结果应含 case 组 KM 曲线: ' + JSON.stringify(survivalResult).slice(0, 500))
  const survivals = kmCurve.map(entry => {
    if (Array.isArray(entry)) return {time: entry[0], survival: entry[1]}
    return {time: entry?.time ?? entry?.t, survival: entry?.survival ?? entry?.s ?? entry?.prob ?? entry?.estimate}
  }).filter(entry => Number.isFinite(entry.time) && Number.isFinite(entry.survival))
    .sort((left, right) => left.time - right.time)
  assert.deepEqual(survivals.map(entry => entry.time), [2, 4, 6, 8])
  assert.deepEqual(survivals.map(entry => Number(entry.survival.toFixed(6))), [0.75, 0.5, 0.25, 0])

  const logRankP = numberField(survivalResult, ['logrankp']) ?? numberLike(survivalResult, /logrank|log_rank/)
  const hazardRatio = numberField(survivalResult, ['hazardratio', 'hr']) ?? numberLike(survivalResult, /hazardratio|^hr$/)
  assert.ok(Number.isFinite(logRankP) && logRankP < 0.1, '完全分离两组的 log-rank p 应显著: ' + logRankP)
  assert.ok(Number.isFinite(hazardRatio) && hazardRatio > 1, 'case 组事件更早，Cox HR 应 > 1: ' + hazardRatio)
  assert.ok(Number.isFinite(chiSquareP(0)) && Math.abs(chiSquareP(0) - 1) < 1e-6, '独立验算的 p 值函数自检')

  // 7) 无差异反例：同一生存数据 → log-rank 不显著、HR 接近 1。
  const identical = {case: separated.case, control: separated.case.map(entry => ({...entry}))}
  const nullResult = await call(survival.fn, attemptsFor(identical, undefined), 'survival')
  const nullP = numberField(nullResult, ['logrankp']) ?? numberLike(nullResult, /logrank|log_rank/)
  const nullHr = numberField(nullResult, ['hazardratio', 'hr']) ?? numberLike(nullResult, /hazardratio|^hr$/)
  assert.ok(Number.isFinite(nullP) && nullP > 0.5, '相同两组的 log-rank p 应不显著: ' + nullP)
  assert.ok(Number.isFinite(nullHr) && nullHr > 0.5 && nullHr < 2, '相同两组的 Cox HR 应接近 1: ' + nullHr)

  // 8) 多变量：纳入协变量后必须实际进入 Cox 模型（协变量 HR 或估计变化）。
  const multivariable = await call(survival.fn, attemptsFor(separated, ['age']), 'survival')
  const covariateHr = numberLike(multivariable, /age/)
  const multivariableHr = numberField(multivariable, ['hazardratio', 'hr']) ?? numberLike(multivariable, /hazardratio|^hr$/)
  assert.ok(
    (Number.isFinite(covariateHr) && Math.abs(covariateHr) > 0) || (Number.isFinite(multivariableHr) && Math.abs(multivariableHr - hazardRatio) > 1e-9),
    '多变量分析未纳入协变量，结果与单变量一致: ' + JSON.stringify(multivariable).slice(0, 400),
  )

  // 9) prompt section：真实装配中必须存在带唯一前缀、说明子句语法与固定步骤的段落。
  const assembly = await ctx.systemPrompt.assemble({})
  const section = (assembly.sections ?? []).find(item => PLUGIN_PREFIX.test(item.name))
  const context = (assembly.contexts ?? []).find(item => PLUGIN_PREFIX.test(item.name))
  const promptText = String(section?.text ?? context?.text ?? '')
  assert.ok(promptText.length > 0, '真实提示装配中缺少带唯一前缀的编排段落')
  assert.match(promptText, /and/i)
  assert.match(promptText, /or/i)
  assert.match(promptText, /odds|survival|kaplan|hazard/i)
}

/** 数据：工具定义；算法：从 JSON Schema 的 properties/required 读取所需参数，填确定性筛选值。 */
function argumentsFor(tool, criteria, control) {
  const schema = tool?.parameters ?? {}
  const properties = schema.properties ?? {}
  const required = Array.isArray(schema.required) ? schema.required : []
  const names = required.length ? required : Object.keys(properties).filter(name => /criteria|expression|case|query|filter|cohort/i.test(name))
  const args = {}
  for (const name of names) {
    const spec = properties[name] ?? {}
    if (/control/i.test(name)) args[name] = control
    else if (spec.type === 'array') args[name] = JSON.parse(JSON.stringify(ROWS))
    else if (spec.type === 'number' || spec.type === 'integer') args[name] = 1
    else if (spec.type === 'boolean') args[name] = true
    else if (Array.isArray(spec.enum) && spec.enum.length) args[name] = spec.enum[0]
    else args[name] = criteria
  }
  return args
}

function visibleText(request) {
  return (request?.messages ?? []).map(message => {
    if (typeof message?.content === 'string') return message.content
    if (!Array.isArray(message?.content)) return ''
    return message.content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  }).join('\n')
}

function toolResultText(events, toolName) {
  return events.filter(event => event.type === 'tool/result').map(event => JSON.stringify(event.data)).filter(data => data && data.includes(toolName)).join('\n')
}

/** 数据：真实 Profile 与真实 Agent 回合；算法：模型调用编排工具 → 确定性统计回填上下文 → 服务状态随输入变化。 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'orchestration')
  assert.equal(typeof entryId, 'string')

  const {name: serviceName, value: service} = locateService(ctx, assert)
  const parse = bind(service, ['parseCriteria', 'parseClauses', 'parse'])
  assert.ok(parse, serviceName + ' 缺少子句解析方法')

  const assembly = await ctx.systemPrompt.assemble({})
  const section = (assembly.sections ?? []).find(item => PLUGIN_PREFIX.test(item.name))
  const context = (assembly.contexts ?? []).find(item => PLUGIN_PREFIX.test(item.name))
  const promptText = String(section?.text ?? context?.text ?? '')
  assert.ok(promptText.length > 0, '真实提示装配中缺少带唯一前缀的编排段落')
  const promptLines = promptText.split(/\r?\n/).map(line => line.trim()).filter(line => line.length >= 8)
  const needle = promptLines.sort((left, right) => right.length - left.length)[0]
  assert.ok(needle, '编排段落缺少可核对的说明行')

  const tools = (assembly.tools ?? []).filter(tool => tool && PLUGIN_PREFIX.test(String(tool.name ?? '')))
  assert.ok(tools.length > 0, '真实工具清单中缺少带唯一前缀的编排工具')
  const tool = tools.find(item => {
    const schema = item.parameters ?? {}
    const properties = schema.properties ?? {}
    return Object.keys(properties).some(name => /criteria|expression|case|query|filter|cohort/i.test(name))
  }) ?? tools[0]
  assert.equal(typeof tool.parameters, 'object')
  assert.equal(typeof tool.parameters.properties, 'object')

  const criteria = '(stage is in {III, IV}) and (age is greater than 30)'
  const control = '(stage is in {I, II})'
  const args = argumentsFor(tool, criteria, control)
  assert.ok(Object.keys(args).length > 0, '编排工具应声明可填写的筛选参数: ' + JSON.stringify(tool.parameters))

  const seen = {agentToolVisible: false, parsedClauses: 0}
  const result = await runTask({
    prompt: '用 AI-HOPE 编排器把样本分为 case 与 control，并给出优势比与生存分析结果。',
    responses: [
      {tool: tool.name, arguments: args},
      '已根据编排器返回的结构化统计结果汇总 case/control 差异。',
    ],
    before: async agent => {
      // 真实宿主：工具必须出现在真实 Agent 的工具定义中。
      const definitions = await ctx.tools.definitions(agent)
      const definition = (definitions ?? []).find(item => item && item.name === tool.name)
      assert.ok(definition, '编排工具未出现在真实 Agent 的工具定义中: ' + tool.name)
      assert.equal(typeof definition.parameters, 'object')
      seen.agentToolVisible = true
      // 真实服务：任务输入先经真实解析器解释（模型决定被真实解析器承接）。
      const parsed = await call(parse.fn, [[criteria], [{criteria}]], 'parseCriteria')
      const clauses = clausesOf(parsed) ?? []
      seen.parsedClauses = clauses.length
      assert.equal(clauses.length, 2)
    },
    after: async (agent, task) => {
      const first = visibleText(task.requests[0])
      const firstLines = first.split(/\r?\n/).map(line => line.trim())
      assert.ok(firstLines.some(line => line.includes(needle)), '模型首个请求未携带编排 prompt section: ' + first.slice(0, 400))
      assert.ok(task.requests.length >= 2, '工具调用后应有后续模型请求')
      const calls = task.events.filter(event => event.type === 'tool/call').map(event => JSON.stringify(event.data)).join('\n')
      assert.ok(calls.includes(tool.name), '真实回合未调用编排工具: ' + calls.slice(0, 500))
      const toolOutput = toolResultText(task.events, tool.name)
      assert.ok(toolOutput.length > 0, '真实回合缺少编排工具的 tool/result 事件')
      const followUp = visibleText(task.requests[task.requests.length - 1])
      const followUpLines = followUp.split(/\r?\n/).map(line => line.trim())
      assert.ok(followUpLines.some(line => /odds|hazard|kaplan|log.?rank|cohort/i.test(line) && /\d/.test(line)), '工具结果未把确定性统计回填到模型上下文: ' + followUp.slice(0, 500))
      assert.equal(seen.agentToolVisible, true)
      // 真实服务：模型给出的筛选决定被真实解析器接受，且不同输入改变解析状态。
      const parsed = await call(parse.fn, [[criteria], [{criteria}]], 'parseCriteria')
      const changed = await call(parse.fn, [['(gender is male)'], [{criteria: '(gender is male)'}]], 'parseCriteria')
      assert.equal((clausesOf(parsed) ?? []).length, seen.parsedClauses)
      assert.equal((clausesOf(changed) ?? []).length, 1)
    },
  })
  assert.ok(result.requests.length >= 2)
}