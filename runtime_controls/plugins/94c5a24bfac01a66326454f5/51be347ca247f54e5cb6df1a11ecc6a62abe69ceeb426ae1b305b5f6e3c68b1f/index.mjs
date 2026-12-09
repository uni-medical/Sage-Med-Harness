// LOCKED: false
// LOCKED: false
//
// 多角色编排扩展服务（不替换 AgentFactory）。
//
// 机制：Manager 分解任务 → Dev 产出执行记录 → Critic 按可配置规则判定 →
// 缺口进入 Tool Creation 登记工具后回到 Dev，否则按缺陷回到 Dev 修订；
// 在 Critic 通过、耗尽 maxRounds 硬预算、或不可恢复错误时终止。
//
// 终止判定策略（单点、确定性）：
//   1. rounds >= maxRounds 先于“通过”判定：轮次预算是硬上限，最后一轮恰好通过
//      时状态记为 budget-exhausted，但该轮判定结果仍保留在 defects / lastJudgment，
//      因此“通过终止”与“预算终止”永远可区分；
//   2. 未达预算且 Critic 通过 → passed；
//   3. 未达预算且报告能力缺口 → 登记工具后回到 Dev；
//   4. 未达预算但有可操作缺陷 → 回到 Dev 修订；
//   5. 要求登记工具却缺少工具名 → 不可恢复错误（failed）。
import { randomUUID } from 'node:crypto'

export const name = 'stella-orchestration'
export const inject = ['systemPrompt']

/** 服务名与提示段前缀，确保不与其他插件冲突。 */
const PREFIX = 'stellaOrchestrator'
const SECTION_NAME = `${PREFIX}:state`

const RUNNING = 'running'
const PASSED = 'passed'
const BUDGET_EXHAUSTED = 'budget-exhausted'
const FAILED = 'failed'

const DEFAULT_MAX_ROUNDS = 3

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 校验并规范化任务描述。Manager 阶段的输入必须是可执行的自然语言文本。
 */
export function normalizeTask(task) {
  if (typeof task !== 'string') throw new TypeError('task must be a non-empty string')
  const text = task.trim()
  if (text === '') throw new TypeError('task must be a non-empty string')
  return text
}

/**
 * Manager 阶段：把任务分解为有序步骤（Reasoning Pathway）。
 * 每一步带稳定下标与状态，便于后续阶段按步修订。
 */
export function buildPathway(task, steps) {
  const text = normalizeTask(task)
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new TypeError('steps must be a non-empty array of non-empty strings')
  }
  const pathway = steps.map((step, index) => {
    if (typeof step !== 'string') throw new TypeError(`step ${index} must be a string`)
    const label = step.trim()
    if (label === '') throw new TypeError(`step ${index} must be a non-empty string`)
    return { index, text: label, status: 'pending' }
  })
  return { task: text, steps: pathway }
}

/**
 * Critic 阶段：依据可配置验收规则判定 Dev 产出。
 * 规则：必需产物键齐全、完成步骤数不少于 minSteps、无显式自报缺陷。
 * 返回结构化缺陷，供下一轮 Dev 修订或上游反馈。
 */
export function evaluateResult(result, rules) {
  if (!isPlainObject(result)) throw new TypeError('result must be an object')
  const policy = isPlainObject(rules) ? rules : {}
  const minSteps = Number.isInteger(policy.minSteps) && policy.minSteps > 0 ? policy.minSteps : 1
  const requiredArtifacts = Array.isArray(policy.requiredArtifacts) ? policy.requiredArtifacts : []

  const defects = []
  const artifacts = isPlainObject(result.artifacts) ? result.artifacts : {}
  const completedSteps = Array.isArray(result.completedSteps)
    ? result.completedSteps.filter((index) => Number.isInteger(index) && index >= 0)
    : []
  const reported = Array.isArray(result.selfReportedDefects)
    ? result.selfReportedDefects.filter((item) => typeof item === 'string' && item.trim() !== '')
    : []

  for (const key of requiredArtifacts) {
    if (!(key in artifacts)) {
      defects.push({ kind: 'missing-artifact', detail: `missing required artifact: ${key}` })
    }
  }
  if (completedSteps.length < minSteps) {
    defects.push({
      kind: 'insufficient-steps',
      detail: `completed ${completedSteps.length} steps, need at least ${minSteps}`,
    })
  }
  for (const item of reported) {
    defects.push({ kind: 'reported', detail: item.trim() })
  }

  const gap = result.capabilityGap === true
  const passed = defects.length === 0 && !gap
  return { passed, gap, defects: passed ? [] : defects }
}

/**
 * 状态机迁移：给定当前轮次与 Critic 判定，返回下一阶段与状态。
 * 轮次预算是硬上限，先于“通过”判定（见文件头终止策略）。
 */
export function nextPhase(state, criticOutcome, maxRounds) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object')
  if (!isPlainObject(criticOutcome)) throw new TypeError('criticOutcome must be an object')
  const rounds = Number.isInteger(state.rounds) ? state.rounds : 0
  const limit = Number.isInteger(maxRounds) && maxRounds > 0 ? maxRounds : DEFAULT_MAX_ROUNDS

  if (rounds >= limit) return { phase: 'done', status: BUDGET_EXHAUSTED, rounds }
  if (criticOutcome.passed === true) return { phase: 'done', status: PASSED, rounds }
  if (criticOutcome.gap === true) return { phase: 'tool-creation', status: RUNNING, rounds }
  return { phase: 'dev', status: RUNNING, rounds }
}

/**
 * Tool Creation 阶段：登记缺口所需工具名（去重、拒绝空名），
 * 返回新工具列表与本次是否新增，保证循环不重复登记同一能力。
 */
export function registerTool(tools, requestedTool) {
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array')
  const list = tools.filter((tool) => typeof tool === 'string' && tool.trim() !== '')
  if (typeof requestedTool !== 'string') throw new TypeError('requestedTool must be a non-empty string')
  const toolName = requestedTool.trim()
  if (toolName === '') throw new TypeError('requestedTool must be a non-empty string')
  const added = !list.includes(toolName)
  return { tools: added ? [...list, toolName] : list, name: toolName, added }
}

/**
 * 规范化验收规则：只接受明确、可判定的字段，非法值回落到保守默认。
 */
export function normalizeRules(input) {
  const raw = isPlainObject(input) ? input : {}
  const minSteps = Number.isInteger(raw.minSteps) && raw.minSteps > 0 ? raw.minSteps : 1
  const requiredArtifacts = Array.isArray(raw.requiredArtifacts)
    ? [...new Set(raw.requiredArtifacts
      .filter((key) => typeof key === 'string' && key.trim() !== '')
      .map((key) => key.trim()))]
    : []
  return { minSteps, requiredArtifacts }
}

/**
 * 渲染活动 run 的状态上下文：每个 run 只出现一次，含轮次、阶段与缺陷详情；
 * 没有活动 run 时返回空串，避免向 prompt 注入无关内容。
 */
export function renderState(runs) {
  const list = Array.isArray(runs) ? runs.filter(isPlainObject) : []
  const active = list.filter((run) => run.status === RUNNING)
  if (active.length === 0) return ''
  const lines = active.map((run) => {
    const details = Array.isArray(run.defects)
      ? run.defects
        .map((defect) => (isPlainObject(defect) && typeof defect.detail === 'string' ? defect.detail.trim() : ''))
        .filter((detail) => detail !== '')
        .join('; ')
      : ''
    const rounds = Number.isInteger(run.rounds) ? run.rounds : 0
    const phase = typeof run.phase === 'string' ? run.phase : 'unknown'
    return `- run ${run.id} round ${rounds} phase ${phase} status ${run.status} defects: ${details === '' ? 'none' : details}`
  })
  return `Active orchestration runs:\n${lines.join('\n')}`
}

function normalizeMaxRounds(value) {
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_ROUNDS
}

function markProgress(pathway, completedSteps) {
  const done = new Set(Array.isArray(completedSteps) ? completedSteps.filter((index) => Number.isInteger(index)) : [])
  for (const step of pathway) {
    if (done.has(step.index)) step.status = 'completed'
  }
}

/**
 * 编排器实例：保存 run 状态，暴露确定性的 start / submit / get / list。
 * 所有判定逻辑复用上面的纯函数，便于独立断言。
 */
export function createOrchestrator(config = {}) {
  const source = isPlainObject(config) ? config : {}
  const maxRounds = normalizeMaxRounds(source.maxRounds)
  const rules = Object.freeze(normalizeRules(source.rules))
  const runs = new Map()

  function snapshot(state) {
    return {
      id: state.id,
      task: state.task,
      pathway: state.pathway.map((step) => ({ ...step })),
      rounds: state.rounds,
      phase: state.phase,
      status: state.status,
      termination: state.termination,
      lastJudgment: state.lastJudgment,
      defects: state.defects.map((defect) => ({ ...defect })),
      toolsCreated: [...state.toolsCreated],
      trace: state.trace.map((entry) => ({ ...entry })),
    }
  }

  function start(task, steps) {
    const pathway = buildPathway(task, steps)
    const state = {
      id: randomUUID(),
      task: pathway.task,
      pathway: pathway.steps,
      rounds: 0,
      phase: 'dev',
      status: RUNNING,
      termination: null,
      lastJudgment: null,
      defects: [],
      toolsCreated: [],
      trace: [{ phase: 'manager', round: 0, steps: pathway.steps.length }],
    }
    runs.set(state.id, state)
    return snapshot(state)
  }

  function submit(id, result) {
    const state = runs.get(id)
    if (!state) throw new Error(`unknown run: ${id}`)
    if (state.status !== RUNNING) throw new Error(`run ${id} already finished`)

    const outcome = evaluateResult(result, rules)
    state.rounds += 1
    state.defects = outcome.defects
    state.lastJudgment = outcome.passed ? 'passed' : 'failed'
    state.trace.push({
      phase: 'critic',
      round: state.rounds,
      passed: outcome.passed,
      gap: outcome.gap,
      defects: outcome.defects.length,
    })
    markProgress(state.pathway, result.completedSteps)

    const next = nextPhase(state, outcome, maxRounds)
    state.phase = next.phase
    state.status = next.status

    if (next.phase === 'tool-creation') {
      const requested = typeof result.requestedTool === 'string' ? result.requestedTool.trim() : ''
      if (requested === '') {
        state.phase = 'done'
        state.status = FAILED
        state.termination = 'unrecoverable'
        state.trace.push({ phase: 'error', round: state.rounds, reason: 'capability-gap-without-tool' })
        return snapshot(state)
      }
      const registered = registerTool(state.toolsCreated, requested)
      state.toolsCreated = registered.tools
      state.trace.push({ phase: 'tool-creation', round: state.rounds, tool: registered.name, added: registered.added })
      state.phase = 'dev'
      state.status = RUNNING
      state.termination = null
      return snapshot(state)
    }

    if (next.phase === 'done') {
      state.termination = next.status === PASSED ? 'critic-pass' : 'max-rounds'
      state.trace.push({ phase: 'terminate', round: state.rounds, status: next.status })
    }
    return snapshot(state)
  }

  function get(id) {
    const state = runs.get(id)
    return state ? snapshot(state) : null
  }

  function list() {
    return [...runs.values()].map(snapshot)
  }

  return {
    start,
    submit,
    get,
    list,
    maxRounds,
    rules,
    renderState: () => renderState(list()),
  }
}

/**
 * 插件入口：注册带唯一前缀的编排服务，并注册动态状态上下文段。
 * 不替换 AgentFactory，也不接管 agent 生命周期。
 */
export function apply(ctx, config = {}) {
  const service = createOrchestrator(config)
  ctx.provide(PREFIX, service)
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 900,
      text: () => service.renderState(),
    })
  }
  return service
}