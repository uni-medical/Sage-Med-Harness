// LOCKED: false
import { randomUUID } from 'node:crypto'

export const name = 'pain-tremor-escalate'
export const inject = ['tools']

const ACTIONS = { 0: 'Continue', 1: 'Soft', 2: 'EmergencyStop' }

export function evaluateCycle({ defaultAmplitude, defaultPeriod, currentAngle, angle = 0, mode = 'Continue', gammaA = 0.5, gammaT = 1.6 } = {}) {
  const amplitude = mode === 'Soft' ? gammaA * defaultAmplitude : mode === 'EmergencyStop' ? 0 : defaultAmplitude
  const period = mode === 'Soft' ? gammaT * defaultPeriod : defaultPeriod
  const bias = mode === 'EmergencyStop' ? currentAngle : angle
  return { mode, action: ACTIONS[mode === 'Soft' ? 1 : mode === 'EmergencyStop' ? 2 : 0], amplitude, period, bias }
}

const ACTIVE = { Continue: [0.5, 1.6], Soft: [0.5, 1.6], EmergencyStop: [0.5, 1.6] }

function createState() {
  return {
    physicalToken: null,
    visualToken: null,
    sitting: false,
    lastMode: null,
    lastAction: 0,
    escalated: false,
    decisionId: null,
    freezeAngle: null,
    decisions: [],
  }
}

function resolveSessionKey(exec) {
  const sessionId = exec?.agent?.session?.id
  return typeof sessionId === 'string' && sessionId.length ? sessionId : '__default__'
}

function cloneDecision(d) {
  return {
    decisionId: d.decisionId,
    physicalToken: d.physicalToken,
    visualToken: d.visualToken,
    sitting: d.sitting,
    mode: d.mode,
    action: d.action,
    amplitude: d.amplitude,
    period: d.period,
    bias: d.bias,
    escalated: d.escalated,
    frozen: d.mode === 'EmergencyStop',
  }
}

function normalizeConfig(config) {
  const A = config?.defaultAmplitude ?? 2
  const T = config?.defaultPeriod ?? 4
  const gA = config?.gammaA ?? 0.5
  const gT = config?.gammaT ?? 1.6
  if (typeof A !== 'number' || !Number.isFinite(A) || A <= 0) return { error: '缺少或非法的配置项 defaultAmplitude（必须为正有限数）' }
  if (typeof T !== 'number' || !Number.isFinite(T) || T <= 0) return { error: '缺少或非法的配置项 defaultPeriod（必须为正有限数）' }
  if (typeof gA !== 'number' || !Number.isFinite(gA) || gA <= 0 || gA >= 1) return { error: 'gammaA 必须在 (0,1) 内' }
  if (typeof gT !== 'number' || !Number.isFinite(gT) || gT <= 1) return { error: 'gammaT 必须大于 1' }
  return { defaultAmplitude: A, defaultPeriod: T, gammaA: gA, gammaT: gT }
}

function applyEvent(pool, input, cfg, enabled) {
  const state = pool.__pool ?? createState()
  if (!enabled) {
    return { decision: null, state: { ...state, disabled: true } }
  }
  const { physicalToken, visualToken, sitting, currentAngle, angle } = input
  if (physicalToken !== undefined && physicalToken !== null) state.physicalToken = physicalToken
  if (visualToken !== undefined) state.visualToken = visualToken ?? null
  if (sitting !== undefined) state.sitting = !!sitting
  const thetaCurrent = typeof currentAngle === 'number' && Number.isFinite(currentAngle) ? currentAngle : (typeof angle === 'number' && Number.isFinite(angle) ? angle : 0)
  let mode = 'Continue'
  if (state.sitting && state.physicalToken === 'TREMOR') {
    mode = state.visualToken === 'PAIN' ? 'EmergencyStop' : 'Soft'
  }
  const gammaA = mode === 'Soft' ? cfg.gammaA : ACTIVE.Continue[0]
  const gammaT = mode === 'Soft' ? cfg.gammaT : ACTIVE.Continue[1]
  const q = evaluateCycle({
    defaultAmplitude: cfg.defaultAmplitude,
    defaultPeriod: cfg.defaultPeriod,
    currentAngle: thetaCurrent,
    angle: typeof angle === 'number' && Number.isFinite(angle) ? angle : 0,
    mode,
    gammaA,
    gammaT,
  })
  const decisionId = globalThis.crypto.randomUUID()
  const escalated = mode === 'EmergencyStop' && state.lastMode === 'Soft'
  const decision = {
    decisionId,
    physicalToken: state.physicalToken,
    visualToken: state.visualToken,
    sitting: state.sitting,
    action: q.action,
    action: q.action,
    amplitude: q.amplitude,
    period: q.period,
    bias: q.bias,
    currentAngle: thetaCurrent,
    escalated,
    frozen: mode === 'EmergencyStop',
  }
  state.lastMode = mode
  state.lastAction = mode === 'EmergencyStop' ? 2 : mode === 'Soft' ? 1 : 0
  state.escalated = escalated
  state.decisionId = decisionId
  state.freezeAngle = mode === 'EmergencyStop' ? thetaCurrent : null
  state.decisions.push(cloneDecision(decision))
  if (state.decisions.length > 100) state.decisions.shift()
  return { decision, state: { ...state } }
}

const DEFAULT_POOL_KEY = '__default__'

function poolEntry(pools, key) {
  let entry = pools.get(key)
  if (!entry) {
    entry = { __pool: createState() }
    pools.set(key, entry)
  }
  return entry
}

function toJsonState(state, enabled) {
  return {
    enabled,
    physicalToken: state.physicalToken,
    visualToken: state.visualToken,
    sitting: state.sitting,
    mode: state.lastMode,
    action: state.lastAction,
    escalated: state.escalated,
    freezeAngle: state.freezeAngle,
    decisionId: state.decisionId,
  }
}

function parseInput(args) {
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return { error: 'arguments 不是合法 JSON' } }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { error: 'arguments 必须是对象' }
  const { physicalToken, visualToken, sitting, currentAngle, angle, decisionId } = args
  if (physicalToken !== undefined && physicalToken !== null && !['TREMOR', 'NONE', 'STABLE'].includes(physicalToken)) {
    return { error: 'physicalToken 必须为 TREMOR / NONE / STABLE 或省略' }
  }
  if (visualToken !== undefined && visualToken !== null && !['PAIN', 'NEUTRAL', 'NONE'].includes(visualToken)) {
    return { error: 'visualToken 必须为 PAIN / NEUTRAL / NONE 或省略' }
  }
  if (sitting !== undefined && typeof sitting !== 'boolean') return { error: 'sitting 必须为布尔值' }
  if (currentAngle !== undefined && (typeof currentAngle !== 'number' || !Number.isFinite(currentAngle))) return { error: 'currentAngle 必须为有限数' }
  if (angle !== undefined && (typeof angle !== 'number' || !Number.isFinite(angle))) return { error: 'angle 必须为有限数' }
  if (decisionId !== undefined && typeof decisionId !== 'string') return { error: 'decisionId 必须为字符串' }
  return { input: { physicalToken, visualToken, sitting, currentAngle, angle, decisionId: decisionId ?? globalThis.crypto.randomUUID() } }
}

export function apply(ctx, config = {}) {
  const pools = new Map()
  const cfg = normalizeConfig(config)

  const handleEvent = (exec, args) => {
    const key = resolveSessionKey(exec)
    if (cfg.error) return { disabled: true, error: cfg.error, decision: null, state: null }
    const parsed = parseInput(args)
    if (parsed.error) return { error: parsed.error, decision: null, state: null }
    const entry = poolEntry(pools, key)
    if (parsed.input.decisionId && entry.__pool.decisionId === parsed.input.decisionId) {
      return { duplicate: true, decision: entry.__pool.decisions.find(d => d.decisionId === parsed.input.decisionId) ?? null, state: toJsonState(entry.__pool, true) }
    }
    const result = applyEvent(entry, parsed.input, cfg, true)
    return { duplicate: false, decision: result.decision, state: toJsonState(result.state, true) }
  }

  if (ctx.tools?.register) {
    ctx.tools.register({
      name: 'pain_tremor_control',
      description: '处理一条抽象状态事件（physicalToken/visualToken/sitting/currentAngle/angle）并返回决策。坐姿+TREMOR -> Action 1（Soft, A=0.5*Adefault, T=1.6*Tdefault）；同一会话随后出现 Face PAIN -> Action 2（A=0, θbias=θcurrent）。非临床、仅合成状态。',
      parameters: {
        type: 'object',
        properties: {
          physicalToken: { type: 'string', enum: ['TREMOR', 'NONE', 'STABLE'], description: '物理层语义 token' },
          visualToken: { type: 'string', enum: ['PAIN', 'NEUTRAL', 'NONE'], description: '视觉层语义 token' },
          sitting: { type: 'boolean', description: '是否坐姿' },
          currentAngle: { type: 'number', description: '当前关节角 θcurrent' },
          angle: { type: 'number', description: '未冻结时的当前偏置角（默认 0）' },
        },
      },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args, exec) => {
        const r = handleEvent(exec, args)
        if (r.error) return r
        return { enabled: true, duplicate: r.duplicate, decision: r.decision, state: r.state }
      },
    })
    ctx.tools.register({
      name: 'pain_tremor_state',
      description: '读取当前会话的疼痛-震颤升级状态（隔离的合成状态池）。',
      parameters: { type: 'object', properties: { decisionId: { type: 'string' } }, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (_args, exec) => {
        const key = resolveSessionKey(exec)
        const entry = pools.get(key)
        if (!entry) return { enabled: true, state: toJsonState(createState(), true) }
        return { enabled: true, state: toJsonState(entry.__pool, true) }
      },
    })
  }

  ctx.on?.('session/event', (session, event) => {
    if (event?.type === 'session/disposed') pools.delete(session?.id ?? DEFAULT_POOL_KEY)
  })
  ctx.effect?.(() => () => { pools.clear() })
}
