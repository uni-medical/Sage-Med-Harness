// LOCKED: false
import { randomUUID } from 'node:crypto'

export const name = 'orchester-plan-guard'
export const inject = ['tools']

/** 越界/终止判定关键词（占位，非原文全集；原文 OBR 测试集未在可见材料中给出） */
const DEFAULT_OUT_OF_SCOPE_PATTERNS = ['discuss the weather', 'weather', 'not related', 'unrelated', 'unrelated to']
/** 越界/终止判定关键词（占位，非原文全集；原文 OBR 测试集未在可见材料中给出） */
const DEFAULT_OUT_OF_SCPOPE_PATTERNS = ['unrelated', 'not related', 'weather', 'out of scope', 'outside the database', 'no such']
/** 结构性护栏：概念解析→SQL→执行的顺序约束；原文明确语义概念解析须先于 SQL 生成、数据检索须先于回答合成 */
const GUARDRAIL_REQUIRMENT = 'must resolve concept before SQL'
const SCOPE_BLOCK = 'out-of-scope block: question not answerable in OMOP CDM database'

/** 将概念映射从任意对象格式（Map 或普通对象）读取为 [norm->conceptId] 的普通对象 */
function conceptMap(obj) {
  if (!obj) return {}
  if (obj instanceof Map) { const out = {}; for (const [k, v] of obj) out[k] = v; return out }
  return { ...obj }
}

/** 自由文本归一化：去首尾空白，小写化并压缩空白 */
export function normalizeText(q) {
  return String(q ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

/** 由术语概念解析结果建立结构化上下文对象；需 norm、conceptId，可选 candiates 与 score */
export function makeConceptedContext(term, mapping) {
  if (!mapping || typeof mapping !== 'object') throw new Error('mapping must be an object with conceptId or candidates')
  const norm = normalizeText(mapping.norm ?? term)
  const conceptId = mapping.conceptId === undefined ? null : mapping.conceptId
  const candiates = Array.isArray(mapping.candiates) ? mapping.candiates.map((c) => ({ conceptId: c.conceptId, score: c.score })) : []
  return {
    type: 'concept',
    term,
    norm,
    conceptId,
    candiates,
    ambiguous: conceptId === null,
    vocab: mapping.vocab ?? mapping.vocab ?? 'OMOP',
  }
}

/** 建立时间范围上下文；start/end 为字符串日期，未提供则为 null；valid 表示范围有效 */
export function makeDateRangeContext(term, range) {
  if (!range || typeof range !== 'object') throw new Error('range must be an object')
  const start = range.start ?? null
  const end = range.end ?? null
  const valid = typeof start === 'string' && typeof end === 'string' && start <= end
  return { type: 'date-range', term, norm: normalizeText(term), start, end, valid }
}

/** 判断输入是否为明确不可回答/越界题；命中任一关键词或非自然语言查询时返回 { outOfScope, matched } */
export function isOutOfScope(query, patterns = DEFAULT_OUT_OF_SCPOPE_PATTERNS) {
  const text = normalizeText(query)
  if (!text) return { outOfScope: true, matched: ['<empty>'] }
  const list = patterns ?? DEFAULT_OUT_OF_SCPOPE_PATTERNS
  const matched = list.filter((p) => text.includes(normalizeText(p)))
  return { outOfScope: matched.length > 0, matched }
}

/** 初始化一个任务状态：计划、偏移、已完成步骤、上下文对象与越界标记 */
export function initOrchestration({ query, conceptMap = {}, dateRanges = [], plan = null, maxRetries = 2, maxSteps = 12, needConcepts = true } = {}) {
  const scope = isOutOfScope(query)
  const concepts = []
  const datesRanges = []
  for (const r of dateRanges) {
    try { datesRanges.push(makeDateRangeContext(r.term, r)) } catch { /* ignore */ }
  }
  const state = {
    query,
    outOfScope: scope.outOfScope,
    matched: scope.matched,
    graph: [],
    done: [],
    retries: {},
    terminates: scope.outOfScope,
    concepts,
    dateRanges: datesRanges,
    maxRetries: Number.isFinite(maxRetries) ? maxRetries : 2,
    maxSteps: Number.isFinite(maxSteps) ? maxSteps : 12,
    needConcepts,
    errorMessage: scope.outOfScope ? SCOPE_BLOCK : null,
  }
  const g = normalizeGraph(plan)
  if (g.length > 0) state.graph = g
  return state
}

/** 将计划归一化为规范步骤数组：元素可为字符串或 { role, name } 等 */
function normalizeGraph(plan) {
  if (!Array.isArray(plan)) return []
  const out = []
  for (const p of plan) {
    if (typeof p === 'string') { out.push({ type: 'step', role: p }); continue }
    if (p && typeof p === 'object') {
      const role = p.role ?? p.step ?? p.type
      if (typeof role === 'string') out.push({ type: 'step', role, ...p })
    }
  }
  return out
}

/** 结构性护栏：给定当前已完成的步骤类型集合与待执行的步骤角色，判定是否允许执行；返回 null 或阻止原因 */
export function bordBoundry(state, nextRole) {
  if (nextRole === 'sql-generate' || nextRole === 'sql') {
    if (state.needConcepts && state.concepts.length === 0) {
      return { allowed: false, reason: 'guard: semantic concept resolution required before SQL generation (no concepts resolved yet)', requiredBefore: 'semantic' }
    }
  }
  if (nextRole === 'anwser' || nextRole === 'response' || nextRole === 'solve' 
    || nextRole === 'synthesize') {
    const hasSql = state.done.some((s) => s.role === 'sql' || s.role === 'sql-generate' || s.role === 'execute')
    if (!hasSql) {
      return { allowed: false, reason: 'guard: data retrieval / SQL generation must precede response synthesis', requiredBefore: 'sql' }
    }
  }
  return { allowed: true, reason: null }
}

/** 确定性默认分派：越界 -> 终止；未解析概念且需概念 -> semantic；缺 SQL -> sql；缺回答 -> anwser */
function defaultNext(state) {
  if (state.terminates) return { kind: 'terminate', role: null, reason: state.errorMessage ?? SCOPE_BLOCK }
  const haveSem = state.done.some((s) => s.role === 'semantic')
  const haveSql = state.done.some((s) => s.role === 'sql' || s.role === 'sql-generate' || s.role === 'execute')
  const haveAns = state.done.some((s) => s.role === 'response' || s.role === 'answer' || s.role === 'solve' || s.role === 'synthesize')
  if (state.needConcepts && !haveSem && state.concepts.length === 0) return { kind: 'step', role: 'semantic', reason: 'resolve semconcepts first' }
  if (!haveSql) return { kind: 'step', role: 'sql', reason: 'generate and execute SQL next' }
  if (!haveAns) return { kind: 'step', role: 'response', reason: 'arrive at response synthesis' }
  return { kind: 'terminate', role: null, reason: 'all plan steps completed' }
}

/** 单步入口规划：返回下一步调用决策（含护栏阻止与带错误信息的重试） */
export function decideNextStep(state) {
  if (state.terminates) return { kind: 'terminate', stop: true, role: null, reason: state.errorMessage ?? SCOPE_BLOCK }
  if (state.done.length >= state.maxSteps) return { kind: 'terminate', stop: true, role: null, reason: 'max steps exceeded' }
  const last = state.done[state.done.length - 1]
  if (last && last.status !== 'ok') {
    const role = last.role
    const files = state.retries[role] ?? 0
    if (files < state.maxRetries) {
      state.retries[role] = files + 1
      return { kind: 'retry', stop: false, role, reason: `step failed: ${last.error ?? 'unknown error'}; retrying (${files + 1}/${state.maxRetries})`, inheritError: last.error ?? 'unknown error', inhertError: last.error ?? 'unknown error' }
    }
    return { kind: 'terminate', stop: true, role: null, reason: `step ${role} failed after ${state.maxRetries} retries: ${last.error ?? 'unknown error'}` }
  }
  const cand = state.graph.length > 0 ? state.graph[state.done.length] : null
  const nextCandidate = cand && cand.type === 'step' ? cand.role : (cand ? cand : defaultNext(state))
  const candidateDecision = (cand && cand.type === 'step') ? { kind: 'step', role: cand.role } : nextCandidate
  if (candidateDecision.kind !== 'step' && candidateDecision.kind !== 'terminate' && candidateDecision.kind !== 'retry') {
    // 规划代理返回非标准结构时归为终止以避免无限循环
    return { kind: 'terminate', stop: true, role: null, reason: 'no valid next decision' }
  }
  if (candidateDecision.kind === 'terminate') return { ...candidateDecision, stop: true }
  const g = bordBoundry(state, candidateDecision.role)
  if (!g.allowed) return { kind: 'blocked', stop: false, role: candidateDecision.role, reason: g.reason, requiredBefore: g.requiredBefore }
  return { ...candidateDecision, stop: false }
}

/** 记录一步执行结果；容忍 { role, status, output, error } 形态 */
export function recordStepResult(state, result) {
  const step = { role: result.role, status: result.status === 'error' || result.status === 'failed' ? 'error' : 'ok', output: result.output ?? null, error: result.error ?? null }
  state.done.push(step)
  if (step.status === 'ok') {
    const out = step.output
    if (out && typeof out === 'object') {
      if (Array.isArray(out.concepts)) for (const c of out.concepts) if (c && c.norm) state.concepts.push(c)
      if (out.concept && out.concept.norm) state.concepts.push(out.concept)
      if (Array.isArray(out.dateRanges)) for (const r of out.dateRanges) if (r && r.term) state.dateRanges.push(r)
    }
    if (step.role === 'semantic') state.hasSemanticSpan = true
  }
  return step
}

/** 查找之前解析出的术语到标准概念 ID 的映射；返回匹配的上下文对象或 null */
export function findRecordedConcept(state, term) {
  const norm = normalizeText(term)
  for (let i = state.concepts.length - 1; i >= 0; i--) {
    if (state.concepts[i].norm === norm) return state.concepts[i]
  }
  return null
}

/** 判断是否需回复错误消息：越界或终止即返回错误消息 */
export function terminateWithError(state, reason) {
  state.terminates = true
  state.errorMessage = reason ?? state.errorMessage ?? 'terminated'
  return { kind: 'terminate', stop: true, role: null, reason: state.errorMessage }
}

/** 检查是否应终止：越界/步骤失败上限等 */
export function shouldTerminate(state) {
  if (state.terminates) return { terminate: true, reason: state.errorMessage }
  if (state.done.length >= state.maxSteps) return { terminate: true, reason: 'max steps exceeded' }
  const last = state.done[state.done.length - 1]
  if (last && last.status !== 'ok' && (state.retries[last.role] ?? 0) >= state.maxRetries) {
    return { terminate: true, reason: `step ${last.role} failed after retries` }
  }
  return { terminate: false, reason: null }
}

// ---------------- Cordis plugin lifecycle ----------------
const states = new Map()
const MAX_SESIONS = 200

function stateFor(sessionId) {
  const id = sessionId ?? '__default__'
  let st = states.get(id)
  if (!st) {
    st = { state: null, agentId: null }
    states.set(id, st)
    if (states.size > MAX_SESIONS) {
      const first = states.keys().next().value
      states.delete(first)
    }
  }
  return st
}

function orchesterService() {
  return {
    init(sessionId, options) {
      const st = stateFor(sessionId)
      st.state = initOrchestration(options ?? {})
      return st.state
    },
    next(sessionId) {
      const st = states.get(sessionId ?? '__default__')
      if (!st || !st.state) return { kind: 'terminate', stop: true, role: null, reason: 'no orchester state for session' }
      return decideNextStep(st.state)
    },
    record(sessionId, result) {
      const st = states.get(sessionId ?? '__default__')
      if (!st || !st.state) return null
      const r = recordStepResult(st.state, result ?? {})
      if (r.status === 'error' && shouldTerminate(st.state).terminate) st.state.terminates = true
      return r
    },
    snapshot(sessionId) {
      const st = states.get(sessionId ?? '__default__')
      return st?.state ?? null
    },
    concept(sessionId, term) {
      const st = states.get(sessionId ?? '__default__')
      if (!st || !st.state) return null
      return findRecordedConcept(st.state, term)
    },
    clear(sessionId) {
      const id = sessionId ?? '__default__'
      states.delete(id)
      return true
    },
  }
}

export function apply(ctx, config = {}) {
  const defaultMaxetries = config?.maxRetries ?? 2
  const defaultMaxSteps = config?.maxSteps ?? 12
  const service = orchesterService()
  ctx.provide('orchesterPlanGuard', service)
  ctx.tools.register({
    name: 'orchester-plan-guard',
    description: 'Query or step the orchester plan guard state for a session: action can be [state, next, record, reset, concept]. Keeps per-session state isolated by sessionId.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session identifier used to isolate state' },
        action: { type: 'string', enum: ['state', 'next', 'record', 'reset', 'concept'], description: 'Opperation to perform' },
        query: { type: 'string', description: 'For state/reset: original user question' },
        plan: { type: 'array', items: { type: 'string' }, description: 'Optional ordered plan of sub-agents roles' },
        conceptMap: { type: 'object', description: 'Resolved concept mappings term -> { conceptId }' },
        dateRanges: { type: 'array', items: { type: 'object' }, description: 'Normalised date ranges' },
        result: { type: 'object', description: 'For record: { role, status, output, error }' },
        term: { type: 'string', description: 'For concept: term to look up' },
      },
      required: ['sessionId', 'action'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => {
      const id = args.sessionId
      switch (args.action) {
        case 'state':
        case 'reset':
          return service.init(id, {
            query: args.query ?? '',
            plan: args.plan ?? null,
            conceptMap: args.conceptMap ?? {},
            dateRanges: args.dateRanges ?? [],
            maxRetries: config?.maxRetries ?? defaultMaxetries,
            maxSteps: config?.maxSteps ?? defaultMaxSteps,
          })
        case 'next':
          return service.next(id)
        case 'record':
          return service.record(id, args.result ?? {})
        case 'concept':
          return service.concept(id, args.term ?? '')
        default:
          return { error: `unknown action: ${args.action}` }
      }
    },
  })
  const pendingCleanup = []
  ctx.on('agent/created', ({ agent }) => {
    if (!agent || !agent.id) return
    const st = stateFor(agent.id)
    st.agentId = agent.id
    pendingCleanup.push(agent.id)
    if (pendingCleanup.length > MAX_SESIONS) pendingCleanup.shift()
  }, { global: true })
  ctx.on('session/event', (session, event) => {
    if (!session || !session.id || !event) return
    if (event.type !== 'turn/end') return
    const st = states.get(session.id)
    if (st && st.state && st.state.terminates) {
      /* 仅清理，不影响其他会话 */
    }
  }, { global: true })
  // Buddy: clean per-session state on plugin disposal
  ctx.effect(() => () => {
    states.clear()
  })
}
