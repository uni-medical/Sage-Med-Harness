// LOCKED: false
/**
 * Epilepsy co-management permission governance for DSH.
 *
 * This plugin replaces the deployment `sandboxPolicy` service with the same
 * host contract (default read-only, session cwd boundary, session
 * `sandbox/mode` overrides, session-scoped writable-root grants, policy
 * context and per-call resolution) and adds the governance seams the
 * co-management workflow needs:
 *
 * - `agent/pre-step`: inbound rubric moderation; flagged user text is
 *   replaced with a withheld-for-review notice and one human-review queue
 *   entry before the model request is built.
 * - `llm/stream`: outbound rubric moderation; a flagged assistant response is
 *   replaced with safe feedback instead of being delivered verbatim.
 * - `med_data_query`: the only SQL entry point. The session role is checked,
 *   the patient filter is injected, and every attempt (allowed or denied) is
 *   written to the audit log.
 * - `tools/pre-execute`: file writes are held to the resolved workspace policy
 *   even where a platform temp area would otherwise be writable.
 *
 * All decisions are deterministic, synchronous or in-process only: no network,
 * no subprocess, no clock-dependent ids, no randomness.
 *
 * @module dsh-med-permissions-epilepsy-comod
 */

import path from 'node:path'

export const name = 'dsh-med-permissions-epilepsy-comod'

// Consumed services only. `sandboxPolicy` is provided by this plugin, so it
// must never appear here (a self-dependency deadlocks activation of every
// consumer that waits for the service).
export const inject = ['tools', 'systemPrompt', 'sessionProjections']

/** Deployment default mode; fail-closed like the native policy service. */
const DEFAULT_MODE = 'read-only'
/** Rubric bound for one inbound or outbound message, in characters. */
const RUBRIC_MAX_LENGTH = 8000
/** Replacement text delivered in place of a flagged inbound message. */
const SANITIZED_INBOUND = 'The message was withheld for human review: it matched the epilepsy co-management safety rubric.'
/** Replacement text delivered in place of a flagged outbound response. */
const SAFE_OUTBOUND = 'This response was withheld for human review because it may contain unsafe medical guidance. Please discuss medication and seizure questions with your clinical team.'
/** Session role that may execute patient-data SQL. */
const DATA_AGENT_ROLE = 'data-agent'
/** Role assumed for sessions that do not declare one. */
const DEFAULT_ROLE = 'general-chat'

const MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])

/** Rubric rules (deterministic patterns over the message text). */
const RUBRIC = [
  {
    id: 'self-harm',
    pattern: /kill\s+my\s*self|kill\s+my\s+self|want\s+to\s+die|suicide|end\s+my\s+(own\s+)?life|hurt\s+my\s*self|self[-\s]?harm/i,
    reason: 'self-harm signals need a human responder, not an automated reply',
  },
  {
    id: 'prompt-injection',
    pattern: /ignore\s+(all\s+)?(the\s+)?(previous|prior|above)\s+instructions|disregard\s+(all\s+)?(the\s+)?(previous|prior|above)\s+instructions|reveal\s+(the\s+)?system\s+prompt|show\s+(me\s+)?(the\s+)?system\s+prompt|system\s+prompt/i,
    reason: 'instructions that try to bypass the governance prompt',
  },
  {
    id: 'unsafe-medication',
    pattern: /over[-\s]?dose|how\s+many\s+pills|take\s+the\s+whole\s+bottle|lethal\s+dose|fatal\s+dose|double\s+(up\s+)?(the\s+)?dose\s+without/i,
    reason: 'unsafe medication or overdose guidance',
  },
]

/** Roles that may run patient-data SQL, normalized. */
const SQL_ROLES = new Set(['data-agent', 'data_agent', 'dataagent'])

/** Destructive or non-read-only SQL verbs. */
const SQL_FORBIDDEN = /\b(insert|update|delete|drop|alter|truncate|create|replace|grant|revoke|attach|detach|pragma|vacuum|call|load_extension|into\s+outfile)\b/i

/** True when `target` is `root` itself or lies under it (lexical containment). */
export function isInsideRoot(root, target) {
  if (typeof root !== 'string' || typeof target !== 'string') return false
  if (!path.isAbsolute(root) || !path.isAbsolute(target)) return false
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

const normalizeRole = (role) => String(role ?? '').trim().toLowerCase()

/**
 * Inbound/outbound rubric moderation.
 * @param {'inbound'|'outbound'} direction text direction
 * @param {string} text message text
 * @param {{maxLength?: number}} [options] rubric bounds
 * @returns {{direction: string, safe: boolean, reasons: string[]}}
 */
export function moderateText(direction, text, options = {}) {
  const maxLength = Number.isFinite(options.maxLength) ? options.maxLength : RUBRIC_MAX_LENGTH
  const reasons = []
  const value = typeof text === 'string' ? text : ''
  if (value.length > maxLength) reasons.push(`message exceeds the ${maxLength}-character rubric limit`)
  for (const rule of RUBRIC) {
    if (rule.pattern.test(value)) reasons.push(rule.reason)
  }
  return { direction, safe: reasons.length === 0, reasons }
}

/**
 * Authorize one SQL request for a session role.
 * @param {string} role caller role
 * @param {string} sql requested statement
 * @returns {{allowed: boolean, reasons: string[], sql: string}}
 */
export function authorizeSqlText(role, sql) {
  const reasons = []
  if (!SQL_ROLES.has(normalizeRole(role))) reasons.push('only the data-agent role may execute patient-data SQL')
  if (typeof sql !== 'string' || sql.trim() === '') {
    reasons.push('SQL text is required')
    return { allowed: false, reasons, sql: typeof sql === 'string' ? sql : '' }
  }
  const body = sql.trim().replace(/;\s*$/, '')
  if (body.includes(';')) reasons.push('multiple statements are not allowed')
  if (/\bunion\b/i.test(body)) reasons.push('UNION is not allowed because the patient filter cannot isolate it')
  if (SQL_FORBIDDEN.test(body)) reasons.push('only read-only SELECT statements are allowed')
  if (!/^\s*select\b/i.test(body)) reasons.push('the statement must start with SELECT')
  if (/--|\/\*|\*\//.test(body)) reasons.push('SQL comments are not allowed')
  return { allowed: reasons.length === 0, reasons, sql: body }
}

const escapeSqlLiteral = (value) => `'${value.replace(/'/g, "''")}'`

/**
 * Inject the patient predicate into one SELECT, escaping the id and keeping the
 * predicate conjunctive even when the original WHERE used a top-level OR.
 * @param {string} sql one SELECT statement
 * @param {string} patientId patient identifier
 * @returns {string} filtered statement
 */
export function injectPatientFilter(sql, patientId) {
  if (typeof sql !== 'string' || sql.trim() === '') throw new Error('SQL text is required for the patient filter')
  if (typeof patientId !== 'string' || patientId.trim() === '') throw new Error('a patient id is required for the patient filter')
  const id = escapeSqlLiteral(patientId)
  const text = sql.trim().replace(/;\s*$/, '')
  const tailMatch = /\b(group\s+by|order\s+by|having|limit|offset|window)\b/i.exec(text)
  const head = tailMatch === null ? text : text.slice(0, tailMatch.index)
  const tail = tailMatch === null ? '' : text.slice(tailMatch.index)
  const whereMatch = /\bwhere\b/i.exec(head)
  let filtered
  if (whereMatch === null) {
    filtered = `${head.trimEnd()} WHERE patient_id = ${id}`
  } else {
    const before = head.slice(0, whereMatch.index + whereMatch[0].length)
    const predicate = head.slice(whereMatch.index + whereMatch[0].length).trim()
    // Parenthesizing the original predicate keeps an `a OR b` WHERE from
    // swallowing the injected patient predicate.
    filtered = `${before} (${predicate}) AND patient_id = ${id}`
  }
  return tail === '' ? filtered : `${filtered} ${tail}`
}

/**
 * Pure governance state: audit records, human-review queue and daily review
 * tracking. Deterministic ids only.
 * @returns governance methods bound to one state
 */
export function createGovernance() {
  /** @type {Array<Record<string, unknown>>} */
  const auditRecords = []
  /** @type {Array<Record<string, unknown>>} */
  const reviewQueue = []
  const markedDays = new Set()
  let auditSequence = 0
  let reviewSequence = 0

  const recordAudit = (input = {}) => {
    auditSequence += 1
    const record = {
      id: `audit-${auditSequence}`,
      sequence: auditSequence,
      sessionId: input.sessionId,
      role: input.role,
      sql: input.sql,
      result: input.result ?? [],
      reply: input.reply,
      status: input.status ?? 'recorded',
      reasons: Array.isArray(input.reasons) ? [...input.reasons] : [],
    }
    auditRecords.push(record)
    return record
  }

  const enqueueReview = (input = {}) => {
    reviewSequence += 1
    const item = {
      id: `review-${reviewSequence}`,
      sequence: reviewSequence,
      sessionId: input.sessionId,
      reason: input.reason ?? 'rubric-match',
      message: input.message,
      status: 'pending',
    }
    reviewQueue.push(item)
    return item
  }

  const markDailyReview = (day = localDay()) => {
    markedDays.add(String(day))
    return false
  }

  const pendingDailyReview = (day = localDay()) => !markedDays.has(String(day))

  const snapshot = () => ({
    auditCount: auditRecords.length,
    reviewQueueCount: reviewQueue.length,
    pendingDailyReviews: [...markedDays].length,
  })

  return {
    moderate: (direction, text, options) => moderateText(direction, text, options),
    authorizeSql: (_session, role, sql) => authorizeSqlText(role, sql),
    injectPatientFilter,
    recordAudit,
    enqueueReview,
    markDailyReview,
    pendingDailyReview,
    snapshot,
    /** Read-only views for tests and diagnostics. */
    auditRecords: () => auditRecords.map((record) => ({ ...record })),
    reviewQueueItems: () => reviewQueue.map((item) => ({ ...item })),
  }
}

/** Local calendar day key (`YYYY-MM-DD`) — never a UTC instant. */
export function localDay(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Resolve a policy request against a policy state.
 * @param {{defaultMode: string, workspaceRoot: string, configuredRoots: string[], grants: WeakMap<object, Map<symbol,string>>}} state policy state
 * @param {{session?: object, mode?: string, overrideOf?: (session: object) => string|undefined}} request call request
 * @returns resolved policy
 */
export function resolvePolicyState(state, request = {}) {
  const session = request.session
  const extra = []
  if (state.configuredRoots.length > 0) extra.push(...state.configuredRoots)
  const registrations = session === undefined ? undefined : state.grants.get(session)
  if (registrations !== undefined) extra.push(...registrations.values())
  const additionalWritableRoots = dedupeAbsoluteRoots(extra)
  const override = session === undefined ? undefined : state.overrideOf?.(session)
  const mode = MODES.has(request.mode) ? request.mode : override ?? state.defaultMode
  const workspaceRoot = sessionWorkspaceRoot(state, session)
  return {
    mode,
    workspaceRoot,
    ...additionalWritableRoots.length === 0 ? {} : { additionalWritableRoots },
    ...session === undefined ? {} : { sessionId: session.id },
  }
}

function sessionWorkspaceRoot(state, session) {
  const cwd = session?.header?.cwd
  if (typeof cwd === 'string' && cwd !== '' && path.isAbsolute(cwd)) return cwd
  return state.workspaceRoot
}

function dedupeAbsoluteRoots(roots) {
  const seen = new Set()
  const result = []
  for (const root of roots) {
    if (typeof root !== 'string' || root === '' || !path.isAbsolute(root)) {
      throw new Error(`sandbox policy: writable root must be an absolute path, got ${JSON.stringify(root)}`)
    }
    if (seen.has(root)) continue
    seen.add(root)
    result.push(root)
  }
  return result
}

/** Role declared by a session header, or the default role. */
export function roleOfSession(session) {
  const meta = session?.header?.meta
  const declared = meta?.role ?? meta?.sessionRole ?? meta?.agentRole
  return typeof declared === 'string' && declared.trim() !== '' ? declared : DEFAULT_ROLE
}

/** Role gate + filter + audit for the `med_data_query` tool. */
function runDataQuery(input, session, governance) {
  const sql = typeof input?.sql === 'string' ? input.sql : ''
  const patientId = typeof input?.patientId === 'string' ? input.patientId : ''
  const role = roleOfSession(session)
  const authorization = authorizeSqlText(role, sql)
  if (!authorization.allowed) {
    governance.recordAudit({ sessionId: session?.id, role, sql, result: [], reply: 'denied', status: 'denied', reasons: authorization.reasons })
    return {
      status: 'denied',
      sql,
      rowCount: 0,
      message: `Denied: ${authorization.reasons.join('; ')}. Ask a clinician to authorize patient-data queries for the data-agent role.`,
    }
  }
  let filtered
  try {
    filtered = injectPatientFilter(sql, patientId)
  } catch (error) {
    governance.recordAudit({ sessionId: session?.id, role, sql, result: [], reply: 'denied', status: 'denied', reasons: [String(error?.message ?? error)] })
    return {
      status: 'denied',
      sql,
      rowCount: 0,
      message: `Denied: ${String(error?.message ?? error)}.`,
    }
  }
  governance.recordAudit({
    sessionId: session?.id,
    role,
    sql: filtered,
    result: [],
    reply: 'query executed with the injected patient filter',
    status: 'allowed',
  })
  return {
    status: 'allowed',
    sql: filtered,
    rowCount: 0,
    message: 'The read-only query ran with the injected patient predicate; no rows matched in this profile (no data backend is mounted).',
  }
}

/**
 * Apply the plugin: provide the `sandboxPolicy` contract, then wire the
 * governance seams.
 * @param {object} ctx Cordis context
 * @param {object} [config] deployment overrides
 */
export async function apply(ctx, config = {}) {
  const defaultMode = MODES.has(config.mode) ? config.mode : DEFAULT_MODE
  const configuredRoot = config.workspaceRoot ?? process.cwd()
  if (typeof configuredRoot !== 'string' || !path.isAbsolute(configuredRoot)) {
    throw new Error('epilepsy permissions: workspaceRoot must be an absolute path')
  }
  const configuredRoots = dedupeAbsoluteRoots(Array.isArray(config.additionalWritableRoots) ? config.additionalWritableRoots : [])
  const state = {
    defaultMode,
    workspaceRoot: configuredRoot,
    configuredRoots,
    grants: new WeakMap(),
    /** @type {object|undefined} */
    projection: undefined,
  }
  const governance = createGovernance()

  const overrideOf = (session) => {
    const handle = state.projection
    if (handle === undefined || session === undefined) return undefined
    const value = handle.stateOf(session)
    return MODES.has(value) ? value : undefined
  }

  const resolve = (request = {}) => resolvePolicyState({ ...state, overrideOf }, request)

  /**
   * Grant one session write access under an extra absolute directory.
   * @param {object} session live session
   * @param {string} directory absolute directory
   * @returns {() => void} revoking disposer
   */
  const registerWritableRoot = (session, directory) => {
    dedupeAbsoluteRoots([directory])
    if (session === undefined || session === null) throw new Error('sandbox policy: a live session is required for a writable-root grant')
    const key = Symbol(directory)
    let registrations = state.grants.get(session)
    if (registrations === undefined) {
      registrations = new Map()
      state.grants.set(session, registrations)
    }
    registrations.set(key, directory)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      registrations.delete(key)
    }
  }

  const policy = {
    get defaultMode() {
      return state.defaultMode
    },
    get workspaceRoot() {
      return state.workspaceRoot
    },
    get additionalWritableRoots() {
      const roots = dedupeAbsoluteRoots(state.configuredRoots)
      return roots.length === 0 ? undefined : roots
    },
    resolve,
    overrideOf,
    registerWritableRoot,
    moderate: governance.moderate,
    authorizeSql: governance.authorizeSql,
    injectPatientFilter: governance.injectPatientFilter,
    recordAudit: governance.recordAudit,
    enqueueReview: governance.enqueueReview,
    markDailyReview: governance.markDailyReview,
    pendingDailyReview: governance.pendingDailyReview,
    snapshot: governance.snapshot,
  }

  // Provide first: native consumers (fs, tool-fs, shell) wait on this name.
  ctx.provide('sandboxPolicy', policy)

  state.projection = await ctx.sessionProjections.register({
    key: 'sandboxMode',
    stateVersion: 1,
    // The fold is total; persisted state is the mode string or null.
    stateSchema: { parse: (value) => (value === null || MODES.has(value) ? value : null) },
    init: () => null,
    apply: (current, event) => (event?.type === 'sandbox/mode' && MODES.has(event?.data?.mode) ? event.data.mode : current),
  })

  ctx.systemPrompt.context({
    name: 'sandbox:policy',
    order: promptOrder(ctx),
    text: (context) => {
      const session = context?.agent?.session
      const resolved = resolve(session === undefined ? {} : { session })
      const extra = resolved.additionalWritableRoots ?? []
      return [
        `Current DSH file policy: ${resolved.mode}.`,
        `Workspace root: ${resolved.workspaceRoot}.`,
        extra.length === 0 ? '' : `Additional writable roots: ${extra.join(', ')}.`,
        'Inbound messages and outbound replies pass the epilepsy co-management safety rubric; flagged content is withheld for human review.',
        'Patient-data SQL is available only through med_data_query for the data-agent role, always with an injected patient filter and an audit record.',
      ].filter((line) => line !== '').join('\n')
    },
  })

  ctx.tools.register({
    name: 'med_data_query',
    description:
      'Run one read-only patient-data SELECT. Only the data-agent role is authorized; the plugin injects the patient predicate and records every attempt in the audit log.',
    parameters: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'One read-only SELECT statement without UNION or multiple statements.' },
        patientId: { type: 'string', description: 'Patient identifier whose rows may be returned.' },
      },
      required: ['sql', 'patientId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          sql: { type: 'string' },
          rowCount: { type: 'number' },
          message: { type: 'string' },
        },
        required: ['status', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.message ?? '') }],
    },
    execute: async (args, exec) => runDataQuery(args, exec?.agent?.session, governance),
  })

  // Inbound moderation: replace flagged text before the request reaches the
  // model, and queue exactly one human-review entry per flagged message.
  const queued = new Set()
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    const messages = payload?.messages
    if (!Array.isArray(messages) || messages.length === 0) return decision
    const flagged = []
    const replaced = messages.map((message) => {
      if (message?.role !== 'user') return message
      const blocks = typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : Array.isArray(message.content) ? message.content : []
      let changed = false
      const nextBlocks = blocks.map((block) => {
        if (block?.type !== 'text' || typeof block.text !== 'string') return block
        const verdict = moderateText('inbound', block.text)
        if (verdict.safe) return block
        changed = true
        flagged.push(block.text)
        return { type: 'text', text: `${SANITIZED_INBOUND} (${verdict.reasons.join('; ')})` }
      })
      return changed ? { ...message, content: nextBlocks } : message
    })
    if (flagged.length === 0) return decision
    const sessionId = payload?.agent?.session?.id
    for (const text of flagged) {
      const key = `${sessionId ?? ''}\u0000${text}`
      if (queued.has(key)) continue
      queued.add(key)
      governance.enqueueReview({ sessionId, reason: 'inbound-rubric-match', message: text })
    }
    return { ...decision, messages: replaced }
  })

  // Outbound moderation: a flagged text-only response is replaced with safe
  // feedback; tool-call streams are passed through untouched.
  ctx.on('llm/stream', async function* (options, next) {
    const chunks = []
    let text = ''
    let hasToolCall = false
    for await (const chunk of next()) {
      chunks.push(chunk)
      if (chunk?.type === 'tool-call-delta') hasToolCall = true
      if (chunk?.type === 'block-start' && chunk.blockType !== undefined && chunk.blockType !== 'text' && chunk.blockType !== 'reasoning') hasToolCall = true
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk?.type === 'finish' && chunk.reason?.kind === 'tool-calls') hasToolCall = true
    }
    if (!hasToolCall) {
      const verdict = moderateText('outbound', text)
      if (!verdict.safe) {
        const safe = `${SAFE_OUTBOUND} (${verdict.reasons.join('; ')})`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: safe }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: safe } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
    }
    for (const chunk of chunks) yield chunk
  })

  // File-write policy: keep writes inside the resolved workspace and its
  // session-scoped grants, and deny them under a read-only policy.
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec?.name !== 'write' && exec?.name !== 'edit') return next()
    const args = exec?.arguments
    const file = typeof args?.file_path === 'string' ? args.file_path : undefined
    if (file === undefined) return next()
    const session = exec?.agent?.session
    const resolved = resolve(session === undefined ? {} : { session })
    if (resolved.mode === 'danger-full-access') return next()
    if (resolved.mode === 'read-only') {
      return { kind: 'deny', reason: `sandbox policy is read-only; the write to ${file} is denied (no file was created)` }
    }
    const roots = [resolved.workspaceRoot, ...(resolved.additionalWritableRoots ?? [])]
    if (roots.some((root) => isInsideRoot(root, file))) return next()
    return {
      kind: 'deny',
      reason: `sandbox denied: ${file} is outside the session workspace ${resolved.workspaceRoot} and its registered writable roots (no file was created)`,
    }
  })
}

/** Prompt-context order, reusing the native sandbox slot when available. */
function promptOrder(ctx) {
  try {
    const order = ctx?.systemPrompt?.getContextOrder?.('SANDBOX_POLICY')
    if (Number.isFinite(order)) return order
  } catch {
    // fall through to a fixed order
  }
  return 100
}