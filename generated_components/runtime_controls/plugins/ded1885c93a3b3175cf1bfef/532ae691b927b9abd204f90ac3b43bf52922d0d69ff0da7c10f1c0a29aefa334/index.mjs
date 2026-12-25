// LOCKED: false
export const name = 'auto-load-skills'
export const inject = ['systemPrompt']
export const MED_AUTO_LOAD_SECTION_NAME = 'medAutoLoadSkills/references'

/**
 * @param {unknown} inputs
 * @returns {{ok: boolean, missing: string[], reason: string | undefined}}
 */
export function validateAutoLoadInputs(inputs) {
  const missing = []
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
    return { ok: false, missing: ['inputs'], reason: 'inputs must be an object' }
  }
  if (typeof inputs.autoLoad !== 'boolean') missing.push('autoLoad')
  if (typeof inputs.context !== 'string') missing.push('context')
  if (!Array.isArray(inputs.skills)) {
    missing.push('skills')
  } else {
    for (let i = 0; i < inputs.skills.length; i += 1) {
      const module = inputs.skills[i]
      if (!module || typeof module !== 'object' || Array.isArray(module)) {
        missing.push(`skills[${i}]`)
        continue
      }
      if (typeof module.description !== 'string') missing.push(`skills[${i}].description`)
      if (module.content === undefined || module.content === null) missing.push(`skills[${i}].content`)
    }
  }
  if (missing.length > 0) {
    return { ok: false, missing, reason: 'missing or invalid required input fields' }
  }
  return { ok: true, missing: [] }
}

/**
 * @param {unknown} inputs
 * @param {unknown} matcher
 * @returns {{status: string, missing: string[], matchedIndices: number[], sectionText: string, reason?: string}}
 */
export function computeAutoLoad(inputs, matcher) {
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
    return { status: 'blocked', missing: ['inputs'], matchedIndices: [], sectionText: '', reason: 'inputs must be an object' }
  }
  if (typeof inputs.autoLoad !== 'boolean') {
    return { status: 'blocked', missing: ['autoLoad'], matchedIndices: [], sectionText: '', reason: 'autoLoad must be an explicit boolean' }
  }
  if (inputs.autoLoad === false) {
    return { status: 'disabled', missing: [], matchedIndices: [], sectionText: '' }
  }
  const validation = validateAutoLoadInputs(inputs)
  if (!validation.ok) {
    return { status: 'blocked', missing: validation.missing, matchedIndices: [], sectionText: '', reason: validation.reason }
  }
  if (typeof matcher !== 'function') {
    return { status: 'blocked', missing: ['matcher'], matchedIndices: [], sectionText: '', reason: 'host must supply a synchronous matcher function' }
  }
  const matched = []
  for (let i = 0; i < inputs.skills.length; i += 1) {
    const module = inputs.skills[i]
    let decision
    try {
      decision = matcher({ description: module.description, context: inputs.context })
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      return { status: 'blocked', missing: ['matcher'], matchedIndices: [], sectionText: '', reason: `matcher threw: ${message}` }
    }
    if (typeof decision !== 'boolean') {
      return { status: 'blocked', missing: ['matcher'], matchedIndices: [], sectionText: '', reason: 'matcher must return a boolean' }
    }
    if (decision) matched.push({ index: i, module })
  }
  if (matched.length === 0) {
    return { status: 'no-match', missing: [], matchedIndices: [], sectionText: '' }
  }
  try {
    const records = matched.map(({ module }) => {
      const record = {}
      if (typeof module.id === 'string') record.id = module.id
      if (typeof module.name === 'string') record.name = module.name
      record.description = module.description
      record.reference = module.content
      return record
    })
    const lines = records.map((record) => JSON.stringify(record))
    const sectionText = `<medAutoLoadSkills-references>\n${lines.join('\n')}\n</medAutoLoadSkills-references>`
    return { status: 'loaded', missing: [], matchedIndices: matched.map((item) => item.index), sectionText }
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    return { status: 'blocked', missing: ['skills'], matchedIndices: [], sectionText: '', reason: `content is not JSON-serializable: ${message}` }
  }
}

function resolveSessionId(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return 'default'
  if (typeof assembleCtx.sessionId === 'string' && assembleCtx.sessionId.length > 0) return assembleCtx.sessionId
  if (assembleCtx.session && typeof assembleCtx.session.id === 'string' && assembleCtx.session.id.length > 0) return assembleCtx.session.id
  if (assembleCtx.agent && assembleCtx.agent.session && typeof assembleCtx.agent.session.id === 'string' && assembleCtx.agent.session.id.length > 0) return assembleCtx.agent.session.id
  return 'default'
}

export function apply(ctx, config = {}) {
  const sessions = new Map()
  let matcher = typeof config?.matcher === 'function' ? config.matcher : null

  ctx.systemPrompt.section({
    name: MED_AUTO_LOAD_SECTION_NAME,
    order: 850,
    text: (assembleCtx) => {
      const sessionId = resolveSessionId(assembleCtx)
      const inputs = sessions.get(sessionId)
      if (!inputs) return ''
      return computeAutoLoad(inputs, matcher).sectionText
    },
  })

  ctx.provide('medAutoLoadSkills', {
    setMatcher(fn) {
      if (typeof fn !== 'function') {
        return { ok: false, missing: ['matcher'], reason: 'matcher must be a function' }
      }
      matcher = fn
      return { ok: true, missing: [] }
    },
    setInputs(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, missing: ['inputs'], reason: 'inputs must be an object' }
      }
      if (input.sessionId !== undefined && (typeof input.sessionId !== 'string' || input.sessionId.length === 0)) {
        return { ok: false, missing: ['sessionId'], reason: 'sessionId must be a non-empty string when provided' }
      }
      const validation = validateAutoLoadInputs(input)
      if (!validation.ok) {
        return { ok: false, missing: validation.missing, reason: validation.reason }
      }
      const sessionId = input.sessionId ?? 'default'
      sessions.set(sessionId, { autoLoad: input.autoLoad, context: input.context, skills: input.skills })
      if (input.autoLoad && typeof matcher !== 'function') {
        return { ok: true, sessionId, blocked: true, missing: ['matcher'], reason: 'autoLoad is enabled but no host matcher is configured' }
      }
      return { ok: true, sessionId, missing: [] }
    },
    clearSession(sessionId = 'default') {
      sessions.delete(sessionId)
      return { ok: true }
    },
    reset() {
      sessions.clear()
      matcher = null
      return { ok: true }
    },
  })
}