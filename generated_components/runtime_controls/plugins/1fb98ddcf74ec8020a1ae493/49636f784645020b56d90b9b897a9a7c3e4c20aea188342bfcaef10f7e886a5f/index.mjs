// LOCKED: false
export const name = 'pre-display-verification'
export const inject = ['tools']
function isFiniteNumber(value) {
  return typeof value === 'number' && value === value && value !== 1 / 0 && value !== -1 / 0
}
function isValidInterval(value) {
  return Array.isArray(value) && value.length === 2 && isFiniteNumber(value[0]) && isFiniteNumber(value[1]) && value[0] <= value[1]
}
export function verifyDraft(input) {
  if (input === null || typeof input !== 'object') throw new TypeError('input must be an object')
  const draft = input.draft
  const toolRows = input.toolRows
  const sourceSentences = input.sourceSentences
  if (draft === null || typeof draft !== 'object' || typeof draft.text !== 'string') throw new TypeError('draft.text must be a string')
  if (!Array.isArray(toolRows)) throw new TypeError('toolRows must be an array')
  if (!Array.isArray(sourceSentences)) throw new TypeError('sourceSentences must be an array')
  if (sourceSentences.some(item => typeof item !== 'string')) throw new TypeError('sourceSentences items must be strings')
  if (draft.terms !== undefined) {
    if (!Array.isArray(draft.terms) || draft.terms.some(item => typeof item !== 'string')) throw new TypeError('draft.terms must be an array of strings')
  }
  if (draft.comparisons !== undefined) {
    if (!Array.isArray(draft.comparisons)) throw new TypeError('draft.comparisons must be an array')
    for (const item of draft.comparisons) {
      if (item === null || typeof item !== 'object' || typeof item.left !== 'string' || typeof item.right !== 'string' || typeof item.claim !== 'string') throw new TypeError('each comparison requires string left, right and claim')
    }
  }
  const rowsByTag = new Map()
  const issues = []
  const sentencePool = sourceSentences.slice()
  const extraTerms = []
  for (const row of toolRows) {
    if (row === null || typeof row !== 'object') throw new TypeError('each toolRows item must be an object')
    if (typeof row.tag !== 'string' || row.tag.length === 0) throw new TypeError('row.tag must be a non-empty string')
    if (typeof row.value !== 'number' || !isFiniteNumber(row.value)) throw new TypeError('row.value must be a finite number')
    if (row.text !== undefined) {
      if (typeof row.text !== 'string') throw new TypeError('row.text must be a string')
      sentencePool.push(row.text)
    }
    if (row.terms !== undefined) {
      if (!Array.isArray(row.terms) || row.terms.some(term => typeof term !== 'string')) throw new TypeError('row.terms must be an array of strings')
      for (const term of row.terms) extraTerms.push(term)
    }
    if (row.n !== undefined && (typeof row.n !== 'number' || !isFiniteNumber(row.n))) throw new TypeError('row.n must be a finite number')
    if (row.interval !== undefined && !isValidInterval(row.interval)) throw new TypeError('row.interval must be [low, high]')
    if (rowsByTag.has(row.tag)) issues.push({ code: 'duplicate-tag', detail: { tag: row.tag } })
    else rowsByTag.set(row.tag, row)
  }
  const masked = draft.text.replace(/"[^"]*"/g, ' ').replace(/“[^”]*”/g, ' ')
  const tagTokens = masked.match(/-?\d+(?:\.\d+)?(?:\s*%)?\s*\[[A-Za-z0-9_.:-]+\]/g) ?? []
  for (const token of tagTokens) {
    const parts = token.match(/^(-?\d+(?:\.\d+)?)(?:\s*%)?\s*\[([A-Za-z0-9_.:-]+)\]$/)
    if (parts === null) continue
    const number = Number(parts[1])
    const tag = parts[2]
    const row = rowsByTag.get(tag)
    if (row === undefined) issues.push({ code: 'unknown-tag', detail: { number, tag } })
    else if (row.value !== number) issues.push({ code: 'number-mismatch', detail: { number, tag, expected: row.value } })
  }
  const residual = masked.replace(/-?\d+(?:\.\d+)?(?:\s*%)?\s*\[[A-Za-z0-9_.:-]+\]/g, ' ')
  const untagged = residual.match(/-?\d+(?:\.\d+)?/g) ?? []
  for (const token of untagged) issues.push({ code: 'untagged-number', detail: { value: Number(token) } })
  const quotes = []
  for (const token of draft.text.match(/"[^"]*"/g) ?? []) {
    const inner = token.slice(1, -1)
    if (inner.trim().length > 0) quotes.push(inner)
  }
  for (const token of draft.text.match(/“[^”]*”/g) ?? []) {
    const inner = token.slice(1, -1)
    if (inner.trim().length > 0) quotes.push(inner)
  }
  for (const quote of quotes) {
    if (!sentencePool.some(sentence => sentence.includes(quote))) issues.push({ code: 'quote-not-found', detail: { quote } })
  }
  const lowerSentences = sentencePool.map(sentence => sentence.toLowerCase())
  const lowerExtraTerms = extraTerms.map(term => term.toLowerCase())
  if (draft.terms !== undefined) {
    for (const term of draft.terms) {
      const termText = term.trim().toLowerCase()
      if (termText.length === 0) {
        issues.push({ code: 'empty-term', detail: { term } })
        continue
      }
      const attested = lowerSentences.some(sentence => sentence.includes(termText)) || lowerExtraTerms.some(item => item.includes(termText))
      if (!attested) issues.push({ code: 'term-not-found', detail: { term } })
    }
  }
  if (draft.comparisons !== undefined) {
    for (const item of draft.comparisons) {
      if (item.claim !== 'difference' && item.claim !== 'no-difference') {
        issues.push({ code: 'invalid-comparison-claim', detail: { claim: item.claim } })
        continue
      }
      const left = rowsByTag.get(item.left)
      const right = rowsByTag.get(item.right)
      let missing = false
      if (left === undefined) {
        issues.push({ code: 'comparison-unknown-tag', detail: { tag: item.left, side: 'left' } })
        missing = true
      }
      if (right === undefined) {
        issues.push({ code: 'comparison-unknown-tag', detail: { tag: item.right, side: 'right' } })
        missing = true
      }
      if (missing) continue
      if (left.n === undefined || right.n === undefined) {
        issues.push({ code: 'missing-post-count', detail: { tags: [item.left, item.right] } })
        continue
      }
      if (left.n < 10 || right.n < 10) {
        issues.push({ code: 'too-few-posts', detail: { tags: [item.left, item.right], n: [left.n, right.n] } })
        continue
      }
      if (left.interval === undefined || right.interval === undefined) {
        issues.push({ code: 'missing-interval', detail: { tags: [item.left, item.right] } })
        continue
      }
      const overlap = !(left.interval[1] < right.interval[0] || right.interval[1] < left.interval[0])
      if (item.claim === 'difference' && overlap) {
        issues.push({ code: 'difference-unsupported', detail: { tags: [item.left, item.right] } })
      }
      if (item.claim === 'no-difference' && !overlap) {
        issues.push({ code: 'no-difference-contradicted', detail: { tags: [item.left, item.right] } })
      }
    }
  }
  return { ok: issues.length === 0, issues }
}
export function stepVerification(input) {
  if (input === null || typeof input !== 'object') throw new TypeError('input must be an object')
  const enabled = input.enabled === undefined ? true : input.enabled
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
  const draft = input.draft
  if (draft === null || typeof draft !== 'object' || typeof draft.text !== 'string') throw new TypeError('draft.text must be a string')
  const used = input.state === undefined || input.state === null ? 0 : input.state.revisionsUsed
  if (typeof used !== 'number' || !isFiniteNumber(used) || Math.floor(used) !== used || used < 0 || used > 2) throw new TypeError('state.revisionsUsed must be an integer in 0..2')
  if (!enabled) {
    return { state: { revisionsUsed: 0, done: true }, status: 'passthrough', verified: false, unverified: false, revisionsUsed: 0, issues: [], delivery: { content: draft.text, unverified: false, marker: null } }
  }
  const result = verifyDraft(input)
  if (result.ok) {
    return { state: { revisionsUsed: used, done: true }, status: 'verified', verified: true, unverified: false, revisionsUsed: used, issues: [], delivery: { content: draft.text, unverified: false, marker: null } }
  }
  if (used < 2) {
    const next = used + 1
    return { state: { revisionsUsed: next, done: false }, status: 'revision-required', verified: false, unverified: false, revisionsUsed: next, issues: result.issues, delivery: null }
  }
  return { state: { revisionsUsed: used, done: true }, status: 'unverified', verified: false, unverified: true, revisionsUsed: used, issues: result.issues, delivery: { content: '[unverified]\n' + draft.text, unverified: true, marker: '[unverified]' } }
}
export function apply(ctx, config = {}) {
  const enabled = config?.enabled ?? true
  if (enabled === false) return
  const records = new Map()
  const scopeOf = exec => {
    const session = exec?.agent?.session
    if (session !== null && typeof session === 'object') {
      const id = session.id ?? session.sessionId
      if (typeof id === 'string' && id.length > 0) return id
    }
    return 'anon'
  }
  const keyOf = (exec, draftId) => scopeOf(exec) + '|' + draftId
  const present = (draftId, record) => ({ draftId, status: record.status, verified: record.status === 'verified', unverified: record.status === 'unverified', revisionsUsed: record.revisionsUsed, issues: record.issues, delivery: record.delivery })
  ctx.tools.register({
    name: 'preDisplayVerificationVerify',
    description: 'Verify a response draft before display against tagged tool rows and source sentences; track up to two revision rounds and return verified or unverified delivery state.',
    parameters: { type: 'object', properties: { draftId: { type: 'string' }, draft: { type: 'object', properties: { text: { type: 'string' }, terms: { type: 'array', items: { type: 'string' } }, comparisons: { type: 'array', items: { type: 'object', properties: { left: { type: 'string' }, right: { type: 'string' }, claim: { type: 'string' } }, required: ['left', 'right', 'claim'] } } }, required: ['text'] }, toolRows: { type: 'array', items: { type: 'object', properties: { tag: { type: 'string' }, value: { type: 'number' }, text: { type: 'string' }, terms: { type: 'array', items: { type: 'string' } }, n: { type: 'number' }, interval: { type: 'array', items: { type: 'number' } } }, required: ['tag', 'value'] } }, sourceSentences: { type: 'array', items: { type: 'string' } } }, required: ['draftId', 'draft', 'toolRows', 'sourceSentences'] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const draftId = args?.draftId
      if (typeof draftId !== 'string' || draftId.length === 0) throw new Error('draftId must be a non-empty string')
      const key = keyOf(exec, draftId)
      const existing = records.get(key)
      if (existing?.state?.done === true) return present(draftId, existing)
      const result = stepVerification({ draft: args.draft, toolRows: args.toolRows, sourceSentences: args.sourceSentences, state: existing?.state, enabled: true })
      records.set(key, result)
      return present(draftId, result)
    }
  })
  ctx.tools.register({
    name: 'preDisplayVerificationGate',
    description: 'Display gate for a draft id: block while revision is pending, return verified text unchanged, or return unverified text with the [unverified] marker.',
    parameters: { type: 'object', properties: { draftId: { type: 'string' } }, required: ['draftId'] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const draftId = args?.draftId
      if (typeof draftId !== 'string' || draftId.length === 0) throw new Error('draftId must be a non-empty string')
      const record = records.get(keyOf(exec, draftId))
      if (record === undefined) return { draftId, allowed: false, status: 'missing', verified: false, unverified: false, revisionsUsed: 0, issues: [], delivery: null }
      if (record.status === 'revision-required') return { draftId, allowed: false, status: 'revision-required', verified: false, unverified: false, revisionsUsed: record.revisionsUsed, issues: record.issues, delivery: null }
      return { draftId, allowed: true, status: record.status, verified: record.status === 'verified', unverified: record.status === 'unverified', revisionsUsed: record.revisionsUsed, issues: record.issues, delivery: record.delivery }
    }
  })
  const cleanupScope = session => {
    const id = session?.id ?? session?.sessionId
    if (typeof id !== 'string' || id.length === 0) return
    const prefix = id + '|'
    for (const key of [...records.keys()]) {
      if (key.startsWith(prefix)) records.delete(key)
    }
  }
  ctx.on('session/event', (session, event) => {
    const type = event?.type ?? event?.name
    if (type === 'session/end' || type === 'session/close' || type === 'session/dispose') cleanupScope(session)
  })
  ctx.effect(() => () => {
    records.clear()
  })
}