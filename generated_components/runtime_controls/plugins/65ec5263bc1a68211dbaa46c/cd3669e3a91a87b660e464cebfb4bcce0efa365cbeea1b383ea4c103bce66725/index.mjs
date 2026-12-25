// LOCKED: false
export const name = 'msm-mem-ctx'
export const inject = ['systemPrompt']
const NL = String.fromCharCode(10)
const DEFAULT_TOP_K = 10
const DEFAULT_TAU = 0.9
const DEFAULT_MIN_WORDS = 1

export function normalizeVector(vector) {
  if (!Array.isArray(vector) || vector.length === 0) return null
  const out = new Array(vector.length)
  let normSq = 0
  for (let i = 0; i < vector.length; i += 1) {
    const n = Number(vector[i])
    if (!Number.isFinite(n)) return null
    out[i] = n
    normSq += n * n
  }
  if (normSq === 0) return null
  const norm = Math.sqrt(normSq)
  for (let i = 0; i < out.length; i += 1) out[i] = out[i] / norm
  return out
}

export function cosinSimilarity(a, b) {
  const na = normalizeVector(a)
  const nb = normalizeVector(b)
  if (!na || !nb || na.length !== nb.length) return null
  let dot = 0
  for (let i = 0; i < na.length; i += 1) dot += na[i] * nb[i]
  return dot
}

function normalizeKeywords(value) {
  const out = []
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        const lower = item.trim().toLowerCase()
        if (lower) out.push(lower)
      }
    }
    return out
  }
  if (typeof value === 'string') {
    for (const chunk of value.split(/[,;]+/u)) {
      const lower = chunk.trim().toLowerCase()
      if (lower) out.push(lower)
    }
  }
  return out
}

export function createPolicy(config = {}) {
  const c = config && typeof config === 'object' ? config : {}
  const topKRaw = Number(c.topK)
  const minWordsRaw = Number(c.minWords)
  const tauRaw = Number(c.tau ?? c.threshold)
  return {
    topK: Number.isFinite(topKRaw) && topKRaw >= 0 ? Math.floor(topKRaw) : DEFAULT_TOP_K,
    minWords: Number.isFinite(minWordsRaw) && minWordsRaw >= 0 ? Math.floor(minWordsRaw) : DEFAULT_MIN_WORDS,
    threshold: Number.isFinite(tauRaw) ? tauRaw : DEFAULT_TAU,
    keywords: normalizeKeywords(c.keywords)
  }
}

export function createMemoryState() {
  return { subjects: new Map() }
}

export function peekSubject(state, subjectId) {
  if (!state || !(state.subjects instanceof Map)) return null
  return state.subjects.get(String(subjectId ?? 'default')) ?? null
}

export function ensureSubject(state, subjectId) {
  const key = String(subjectId ?? 'default')
  let memory = state.subjects.get(key)
  if (!memory) {
    memory = { epesodic: [], visual: [], semantic: null }
    state.subjects.set(key, memory)
  }
  return memory
}

export function countWords(text) {
  if (typeof text !== 'string') return 0
  const trimmed = text.trim()
  if (!trimmed) return 0
  return trimmed.split(/\s+/u).length
}

export function keywordHit(text, keywords) {
  if (!Array.isArray(keywords) || keywords.length === 0) return true
  if (typeof text !== 'string') return false
  const lower = text.toLowerCase()
  return keywords.some(item => lower.includes(String(item).toLowerCase()))
}

export function evaluateWriteback(memory, embedding, response, policy) {
  const active = policy && typeof policy === 'object' ? policy : createPolicy()
  const threshold = Number.isFinite(Number(active.threshold)) ? Number(active.threshold) : DEFAULT_TAU
  const minWords = Number.isFinite(Number(active.minWords)) ? Number(active.minWords) : DEFAULT_MIN_WORDS
  const keywords = Array.isArray(active.keywords) ? active.keywords : []
  const normalized = normalizeVector(embedding)
  if (!normalized) {
    return {
      written: false,
      reason: 'invalid_embedding',
      hasExperience: false,
      maxSim: null,
      novel: false,
      lengthOk: false,
      keywordOk: false,
      wordCount: countWords(response)
    }
  }
  let maxSim = null
  const entries = []
  if (memory && Array.isArray(memory.epesodic)) {
    for (const entry of memory.epesodic) entries.push(entry)
  }
  if (memory && Array.isArray(memory.visual)) {
    for (const entry of memory.visual) entries.push(entry)
  }
  for (const entry of entries) {
    const sim = cosinSimilarity(normalized, entry.embedding)
    if (sim !== null && (maxSim === null || sim > maxSim)) maxSim = sim
  }
  const novel = maxSim === null ? true : maxSim < threshold
  const wordCount = countWords(response)
  const lengthOk = wordCount >= minWords
  const keywordOk = keywordHit(response, keywords)
  const written = novel && lengthOk && keywordOk
  const reasons = []
  if (!novel) reasons.push('not_novel')
  if (!lengthOk) reasons.push('too_short')
  if (!keywordOk) reasons.push('no_keyword')
  return {
    written,
    reason: written ? 'ok' : reasons.join(','),
    hasExperience: maxSim !== null,
    maxSim,
    novel,
    lengthOk,
    keywordOk,
    wordCount
  }
}

export function updateSemantic(previous, response, outCome) {
  const base = previous && typeof previous === 'object' ? previous : { turns: 0, lines: [] }
  const turns = (Number.isFinite(Number(base.turns)) ? Number(base.turns) : 0) + 1
  const responseText = typeof response === 'string' ? response.trim() : ''
  const outComeText = typeof outCome === 'string' ? outCome.trim() : ''
  const line = 't' + turns + ': ' + responseText + (outComeText ? ' -> ' + outComeText : '')
  const lines = Array.isArray(base.lines) ? base.lines.concat([line]) : [line]
  return { turns, latestResponse: responseText, latestOutCome: outComeText, lines }
}

export function applyInteraction(state, subjectId, input, policy) {
  const memory = ensureSubject(state, subjectId)
  const response = typeof input?.response === 'string' ? input.response : null
  const outCome = typeof input?.outCome === 'string' ? input.outCome : ''
  if (response === null) {
    return { written: false, semanticUpdated: false, reason: 'invalid_response', decision: { written: false, reason: 'invalid_response' } }
  }
  const decision = evaluateWriteback(memory, input?.embedding, response, policy)
  if (decision.written) {
    const obsNorm = normalizeVector(input.embedding)
    const visualNorm = normalizeVector(input.visualEmbedding) ?? obsNorm
    memory.epesodic.push({
      embedding: obsNorm,
      text: response.trim(),
      query: typeof input.query === 'string' ? input.query.trim() : '',
      label: typeof input.label === 'string' ? input.label.trim() : ''
    })
    memory.visual.push({
      embedding: visualNorm,
      label: typeof input.label === 'string' && input.label.trim() ? input.label.trim() : (typeof input.query === 'string' ? input.query.trim() : '')
    })
  }
  memory.semantic = updateSemantic(memory.semantic, response, outCome)
  return { written: decision.written, semanticUpdated: true, reason: decision.reason, decision }
}

export function retrieveMemory(state, subjectId, embedding, topK) {
  const memory = peekSubject(state, subjectId)
  const normalized = normalizeVector(embedding)
  const kRaw = topK === undefined || topK === null ? DEFAULT_TOP_K : Number(topK)
  const k = Number.isFinite(kRaw) && kRaw > 0 ? Math.floor(kRaw) : 0
  const rank = (entries) => {
    if (!normalized || k === 0 || !Array.isArray(entries)) return []
    const scored = []
    for (const entry of entries) {
      const sim = cosinSimilarity(normalized, entry.embedding)
      if (sim !== null) {
        scored.push({
          text: typeof entry.text === 'string' ? entry.text : '',
          query: typeof entry.query === 'string' ? entry.query : '',
          label: typeof entry.label === 'string' ? entry.label : '',
          score: sim
        })
      }
    }
    scored.sort((left, right) => right.score - left.score)
    return scored.slice(0, k)
  }
  return {
    epesodic: rank(memory?.epesodic ?? []),
    visual: rank(memory?.visual ?? []),
    semantic: memory?.semantic ?? null
  }
}

export function renderMemoryPrompt(retrieved, query) {
  const r = retrieved && typeof retrieved === 'object' ? retrieved : {}
  const epesodic = Array.isArray(r.epesodic) ? r.epesodic : []
  const visual = Array.isArray(r.visual) ? r.visual : []
  const semantic = r.semantic && typeof r.semantic === 'object' ? r.semantic : null
  const parts = []
  if (semantic) {
    const lines = Array.isArray(semantic.lines) ? semantic.lines : []
    if (lines.length > 0) parts.push('[msmMem semantic]' + NL + lines.join(NL) + NL + '[/msmMem semantic]')
  }
  if (epesodic.length > 0) {
    const rows = epesodic.map(item => {
      const score = Number.isFinite(Number(item.score)) ? Number(item.score).toFixed(3) : '0.000'
      return '- [sim ' + score + '] ' + (typeof item.text === 'string' ? item.text : '')
    })
    parts.push('[msmMem epesodic]' + NL + rows.join(NL) + NL + '[/msmMem epesodic]')
  }
  if (visual.length > 0) {
    const rows = visual.map(item => {
      const score = Number.isFinite(Number(item.score)) ? Number(item.score).toFixed(3) : '0.000'
      return '- [sim ' + score + '] ' + (typeof item.label === 'string' ? item.label : '')
    })
    parts.push('[msmMem visual]' + NL + rows.join(NL) + NL + '[/msmMem visual]')
  }
  if (parts.length === 0) return ''
  const queryText = typeof query === 'string' ? query.trim() : ''
  if (queryText) parts.push('[msmMem query]' + NL + queryText + NL + '[/msmMem query]')
  return '[msmMem context]' + NL + parts.join(NL) + NL + '[/msmMem context]'
}

function extractText(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const chunks = []
    for (const item of value) {
      const text = extractText(item, depth + 1)
      if (text) chunks.push(text)
    }
    return chunks.join(' ')
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (typeof value.content === 'string') return value.content
    if (value.content !== undefined && value.content !== null) return extractText(value.content, depth + 1)
    if (value.message !== undefined && value.message !== null) return extractText(value.message, depth + 1)
  }
  return ''
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function pickEmbedding(source) {
  if (!source || typeof source !== 'object') return null
  if (source.embedding === undefined && source.vector === undefined) {
    for (const key of Object.keys(source)) {
      if (typeof key === 'string' && key.includes('embed') && source[key] !== undefined && source[key] !== null) {
        source = { ...source, embedding: source[key] }
      }
    }
  }
  const direct = source.embedding ?? source.vector ?? source.observation?.embedding ?? source.query?.embedding ?? source.context?.embedding
  if (Array.isArray(direct)) return direct
  if (direct && typeof direct === 'object') return pickEmbedding(direct)
  return null
}

function pickVisualEmbedding(source) {
  if (!source || typeof source !== 'object') return null
  const direct = source.visualEmbedding ?? source.perceptionEmbedding ?? source.observation?.visualEmbedding ?? source.context?.visualEmbedding
  if (Array.isArray(direct)) return direct
  if (direct && typeof direct === 'object') return pickVisualEmbedding(direct)
  return null
}

function pickQuery(source) {
  if (!source || typeof source !== 'object') return ''
  const direct = source.query ?? source.queryText ?? source.observation ?? source.userMessage ?? source.input ?? source.context?.query
  const text = extractText(direct).trim()
  if (text) return text
  return extractText(source.text).trim()
}

export function apply(ctx, config = {}) {
  const policy = createPolicy(config)
  const state = createMemoryState()
  const pendingBySubject = new Map()
  const sessionToSubject = new Map()
  let lastSubjectKey = null
  const sectionOrderRaw = Number(config?.sectionOrder)
  const sectionOrder = Number.isFinite(sectionOrderRaw) ? sectionOrderRaw : 40

  const keyFor = (input) => {
    if (!input || typeof input !== 'object') return 'default'
    const explicit = input.subjectId ?? input.patientId ?? input.subject
    if (explicit !== undefined && explicit !== null && String(explicit) !== '') return String(explicit)
    const sessionId = input.sessionId ?? input.session?.id ?? input.agent?.session?.id
    if (sessionId !== undefined && sessionId !== null && String(sessionId) !== '') {
      const sid = String(sessionId)
      return sessionToSubject.get(sid) ?? ('session:' + sid)
    }
    return 'default'
  }

  const linkSession = (input, key) => {
    if (!input || typeof input !== 'object') return
    const sessionId = input.sessionId ?? input.session?.id ?? input.agent?.session?.id
    if (sessionId !== undefined && sessionId !== null && String(sessionId) !== '') sessionToSubject.set(String(sessionId), key)
  }

  const assembleSubject = (assembleCtx) => {
    if (assembleCtx && typeof assembleCtx === 'object') {
      const explicit = assembleCtx.subjectId ?? assembleCtx.patientId ?? assembleCtx.subject ?? assembleCtx.variables?.subjectId ?? assembleCtx.variables?.patientId
      const sessionId = assembleCtx.sessionId ?? assembleCtx.session?.id ?? assembleCtx.agent?.session?.id ?? assembleCtx.variables?.sessionId
      if (explicit !== undefined && explicit !== null && String(explicit) !== '') {
        const key = String(explicit)
        if (sessionId !== undefined && sessionId !== null && String(sessionId) !== '') sessionToSubject.set(String(sessionId), key)
        return key
      }
      if (sessionId !== undefined && sessionId !== null && String(sessionId) !== '') {
        const sid = String(sessionId)
        return sessionToSubject.get(sid) ?? ('session:' + sid)
      }
    }
    return lastSubjectKey ?? 'default'
  }

  const setObservation = (payload = {}) => {
    const data = payload && typeof payload === 'object' ? payload : {}
    const key = keyFor(data)
    linkSession(data, key)
    pendingBySubject.set(key, {
      embedding: pickEmbedding(data),
      visualEmbedding: pickVisualEmbedding(data),
      query: pickQuery(data),
      label: cleanText(data.label)
    })
    lastSubjectKey = key
    return { ok: true, subjectId: key }
  }

  const recordInteraction = (payload = {}) => {
    const data = payload && typeof payload === 'object' ? payload : {}
    const key = keyFor(data)
    linkSession(data, key)
    const pending = pendingBySubject.get(key)
    const response = typeof data.response === 'string' ? data.response : (typeof data.text === 'string' ? data.text : null)
    if (response === null) return { written: false, semanticUpdated: false, reason: 'invalid_response' }
    const input = {
      embedding: pickEmbedding(data) ?? pending?.embedding ?? null,
      visualEmbedding: pickVisualEmbedding(data) ?? pending?.visualEmbedding ?? null,
      query: pickQuery(data) || pending?.query || '',
      label: cleanText(data.label) || pending?.label || '',
      response,
      outCome: extractText(data.outCome ?? data.outcome ?? data.decision ?? data.OutCome)
    }
    const result = applyInteraction(state, key, input, policy)
    lastSubjectKey = key
    return result
  }

  const retrieve = (payload = {}) => {
    const data = payload && typeof payload === 'object' ? payload : {}
    const key = keyFor(data)
    linkSession(data, key)
    const pending = pendingBySubject.get(key)
    const embedding = pickEmbedding(data) ?? pending?.embedding ?? null
    const query = pickQuery(data) || pending?.query || ''
    const retrieved = retrieveMemory(state, key, embedding, policy.topK)
    return { subjectId: key, ...retrieved, prompt: renderMemoryPrompt(retrieved, query) }
  }

  const getPolicy = () => ({
    topK: policy.topK,
    minWords: policy.minWords,
    threshold: policy.threshold,
    keywords: policy.keywords.slice()
  })

  const clearSubject = (payload = {}) => {
    const data = payload && typeof payload === 'object' ? payload : {}
    const key = keyFor(data)
    state.subjects.delete(key)
    pendingBySubject.delete(key)
    for (const [sid, mapped] of sessionToSubject) {
      if (mapped === key) sessionToSubject.delete(sid)
    }
    if (lastSubjectKey === key) lastSubjectKey = null
    return { ok: true, subjectId: key }
  }

  const clearSession = (payload = {}) => {
    const data = typeof payload === 'string' ? { sessionId: payload } : (payload && typeof payload === 'object' ? payload : {})
    const sessionId = data.sessionId ?? data.session?.id ?? data.id
    if (sessionId === undefined || sessionId === null || String(sessionId) === '') return { ok: false, reason: 'no_session_id' }
    const sid = String(sessionId)
    const mapped = sessionToSubject.get(sid)
    sessionToSubject.delete(sid)
    const key = mapped ?? ('session:' + sid)
    pendingBySubject.delete(key)
    if (key === 'session:' + sid) state.subjects.delete(key)
    if (lastSubjectKey === key) lastSubjectKey = null
    return { ok: true, sessionId: sid, subjectId: mapped ?? null }
  }

  const handleSessionEvent = (event) => {
    if (!event || typeof event !== 'object') return
    const ev = event.type === 'session/event' && event.event && typeof event.event === 'object' ? event.event : event
    const type = String(ev.type ?? ev.kind ?? ev.name ?? '')
    if (/session.*(end|close|delete|dispose)/i.test(type)) {
      const sessionId = ev.sessionId ?? ev.session?.id ?? event.sessionId ?? event.session?.id
      if (sessionId !== undefined && sessionId !== null) clearSession({ sessionId })
      return
    }
    const data = ev.data && typeof ev.data === 'object' ? ev.data : (ev.payload && typeof ev.payload === 'object' ? ev.payload : ev)
    const role = String(data.role ?? ev.role ?? '')
    if (/(user|tool|plugin|audit)/i.test(type + ' ' + role)) return
    if (!/(message|response|completion|output)/i.test(type)) return
    if (!/(assist|model)/i.test(type + ' ' + role)) return
    const sessionId = ev.sessionId ?? ev.session?.id ?? data.sessionId ?? data.session?.id
    const explicit = ev.subjectId ?? data.subjectId ?? ev.patientId ?? data.patientId
    let key = 'default'
    if (explicit !== undefined && explicit !== null && String(explicit) !== '') key = String(explicit)
    else if (sessionId !== undefined && sessionId !== null && String(sessionId) !== '') key = sessionToSubject.get(String(sessionId)) ?? ('session:' + String(sessionId))
    else if (lastSubjectKey) key = lastSubjectKey
    const response = extractText(data.message ?? data.text ?? data.content ?? data.response ?? data.output ?? ev.text)
    if (!response) return
    const pending = pendingBySubject.get(key)
    applyInteraction(state, key, {
      embedding: pickEmbedding(data) ?? pickEmbedding(ev) ?? pending?.embedding ?? null,
      visualEmbedding: pickVisualEmbedding(data) ?? pickVisualEmbedding(ev) ?? pending?.visualEmbedding ?? null,
      query: pickQuery(data) || pending?.query || '',
      label: cleanText(data.label) || pending?.label || '',
      response,
      outCome: extractText(data.outCome ?? data.outcome ?? data.decision ?? '')
    }, policy)
  }

  ctx.systemPrompt.section({
    name: 'msmMem-ctx',
    order: sectionOrder,
    text: (assembleCtx) => {
      const key = assembleSubject(assembleCtx)
      const ctxObj = assembleCtx && typeof assembleCtx === 'object' ? assembleCtx : {}
      const pending = pendingBySubject.get(key)
      const incomingEmbed = pickEmbedding(ctxObj) ?? pickEmbedding(ctxObj.context)
      const incomingQuery = pickQuery(ctxObj) || pickQuery(ctxObj.context)
      const embedding = incomingEmbed ?? pending?.embedding ?? null
      const query = incomingQuery || pending?.query || ''
      if (incomingEmbed || incomingQuery) {
        pendingBySubject.set(key, {
          embedding,
          visualEmbedding: pickVisualEmbedding(ctxObj) ?? pending?.visualEmbedding ?? null,
          query,
          label: cleanText(ctxObj.label) || pending?.label || ''
        })
      }
      lastSubjectKey = key
      const retrieved = retrieveMemory(state, key, embedding, policy.topK)
      return renderMemoryPrompt(retrieved, query)
    }
  })

  ctx.provide('msmMemCtx', {
    setObservation,
    recordInteraction,
    retrieve,
    getPolicy,
    clearSubject,
    clearSession
  })

  ctx.effect(() => {
    const disposer = ctx.on('session/event', handleSessionEvent)
    return () => {
      if (typeof disposer === 'function') disposer()
      else if (disposer && typeof disposer.dispose === 'function') disposer.dispose()
      pendingBySubject.clear()
      sessionToSubject.clear()
    }
  })
}
