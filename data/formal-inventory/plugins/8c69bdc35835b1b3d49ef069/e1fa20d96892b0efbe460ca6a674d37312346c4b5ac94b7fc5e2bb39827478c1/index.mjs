// LOCKED: false
export const name = 'cassia-selective-memory'

export const inject = ['systemPrompt']

const PREFIX = 'cassia-selective-memory'
const ROLES = ['annotator', 'validator', 'scoring', 'formatting', 'reporter']
const MAX_ENTRIES_PER_UNIT = 512
const MAX_TEXT_LENGTH = 20000

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value
}

function assertRole(role) {
  if (!ROLES.includes(role)) {
    throw new TypeError(`unknown role: ${String(role)}; expected one of ${ROLES.join(', ')}`)
  }
  return role
}

function normalizeEntry(entry) {
  if (entry === null || typeof entry !== 'object') {
    throw new TypeError('entry must be an object')
  }
  const role = assertRole(entry.role)
  const text = assertNonEmptyString(entry.text, 'entry.text')
  if (text.length > MAX_TEXT_LENGTH) {
    throw new RangeError(`entry.text exceeds ${MAX_TEXT_LENGTH} characters`)
  }
  const status = entry.status === undefined ? 'ok' : entry.status
  if (status !== 'ok' && status !== 'failed') {
    throw new TypeError('entry.status must be "ok" or "failed"')
  }
  return { role, text, status }
}

/**
 * 纯函数：按消费者角色把某个分析单元的记录投影为上下文视图。
 * 不修改输入。
 */
export function projectView(entries, consumerRole, options = {}) {
  assertRole(consumerRole)
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array')
  }
  const validationPassed = options.validationPassed === true
  const normalized = entries.map(normalizeEntry)

  if (consumerRole === 'annotator' || consumerRole === 'validator') {
    return normalized.slice()
  }

  if (consumerRole === 'scoring' || consumerRole === 'reporter') {
    return normalized.slice()
  }

  // formatting
  if (validationPassed) {
    const lastAnnotator = findLastIndex(normalized, (e) => e.role === 'annotator')
    const lastValidator = findLastIndex(normalized, (e) => e.role === 'validator')
    if (lastAnnotator === -1 && lastValidator === -1) return []
    const picked = []
    if (lastAnnotator !== -1) picked.push(normalized[lastAnnotator])
    if (lastValidator !== -1) picked.push(normalized[lastValidator])
    return picked
  }
  return normalized.slice()
}

function findLastIndex(list, predicate) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (predicate(list[i], i)) return i
  }
  return -1
}

/**
 * 纯函数：把视图渲染为 prompt 文本。空视图返回空字符串。
 */
export function renderView(view, consumerRole) {
  assertRole(consumerRole)
  if (!Array.isArray(view)) {
    throw new TypeError('view must be an array')
  }
  if (view.length === 0) return ''
  const lines = view.map((entry, index) => {
    const normalized = normalizeEntry(entry)
    return `${index + 1}. [${normalized.role}${normalized.status === 'failed' ? '/failed' : ''}] ${normalized.text}`
  })
  return `Selective memory view for ${consumerRole} (${view.length} entr${view.length === 1 ? 'y' : 'ies'}):\n${lines.join('\n')}`
}

/**
 * 纯函数：计算某单元是否应被视为“验证通过”。
 * 规则：存在至少一条 validator 记录，且最后一条 validator 记录 status 为 ok。
 */
export function isValidationPassed(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array')
  }
  const normalized = entries.map(normalizeEntry)
  const lastValidator = findLastIndex(normalized, (e) => e.role === 'validator')
  if (lastValidator === -1) return false
  return normalized[lastValidator].status === 'ok'
}

/**
 * 纯函数：把多个单元的视图合并为带单元标签的文本，用于跨单元汇总（reporter 场景）。
 * 单元之间不共享内容，仅并列展示。
 */
export function renderMultiUnit(unitViews) {
  if (!Array.isArray(unitViews)) {
    throw new TypeError('unitViews must be an array')
  }
  const blocks = []
  for (const item of unitViews) {
    if (item === null || typeof item !== 'object') {
      throw new TypeError('unitViews item must be an object')
    }
    const unitId = assertNonEmptyString(item.unitId, 'unitViews.item.unitId')
    const role = assertRole(item.consumerRole)
    const text = renderView(item.view, role)
    if (text.length > 0) blocks.push(`## unit ${unitId}\n${text}`)
  }
  return blocks.join('\n\n')
}

/**
 * 有状态存储：按分析单元隔离的记录集合。
 */
export function createMemoryStore() {
  const units = new Map()

  function ensureUnit(unitId) {
    assertNonEmptyString(unitId, 'unitId')
    let unit = units.get(unitId)
    if (!unit) {
      unit = { entries: [], validationPassed: false }
      units.set(unitId, unit)
    }
    return unit
  }

  return {
    append(unitId, entry) {
      const unit = ensureUnit(unitId)
      const normalized = normalizeEntry(entry)
      if (unit.entries.length >= MAX_ENTRIES_PER_UNIT) {
        throw new RangeError(`unit ${unitId} exceeded ${MAX_ENTRIES_PER_UNIT} entries`)
      }
      unit.entries.push(normalized)
      if (normalized.role === 'validator') {
        unit.validationPassed = normalized.status === 'ok'
      }
      return unit.entries.length
    },
    view(unitId, consumerRole) {
      assertNonEmptyString(unitId, 'unitId')
      assertRole(consumerRole)
      const unit = units.get(unitId)
      if (!unit) return []
      return projectView(unit.entries, consumerRole, { validationPassed: unit.validationPassed })
    },
    text(unitId, consumerRole) {
      return renderView(this.view(unitId, consumerRole), consumerRole)
    },
    unitIds() {
      return Array.from(units.keys())
    },
    size(unitId) {
      assertNonEmptyString(unitId, 'unitId')
      const unit = units.get(unitId)
      return unit ? unit.entries.length : 0
    },
    clear(unitId) {
      assertNonEmptyString(unitId, 'unitId')
      return units.delete(unitId)
    },
    snapshot(unitId) {
      assertNonEmptyString(unitId, 'unitId')
      const unit = units.get(unitId)
      if (!unit) return { entries: [], validationPassed: false }
      return { entries: unit.entries.map((e) => ({ ...e })), validationPassed: unit.validationPassed }
    }
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required')
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required')
  }

  const defaultUnitId = typeof config.defaultUnitId === 'string' && config.defaultUnitId.trim().length > 0
    ? config.defaultUnitId.trim()
    : 'default'
  const consumerRole = config.consumerRole === undefined ? 'annotator' : assertRole(config.consumerRole)

  const store = createMemoryStore()
  const service = {
    append: (unitId, entry) => store.append(unitId, entry),
    view: (unitId, role) => store.view(unitId, role),
    text: (unitId, role) => store.text(unitId, role),
    unitIds: () => store.unitIds(),
    size: (unitId) => store.size(unitId),
    clear: (unitId) => store.clear(unitId),
    snapshot: (unitId) => store.snapshot(unitId),
    isValidationPassed: (unitId) => store.snapshot(unitId).validationPassed,
    renderMultiUnit: (items) => renderMultiUnit(items)
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}:memory`, service)
  }

  const contextName = `${PREFIX}:selective-view`
  const sectionName = `${PREFIX}:policy`

  ctx.systemPrompt.context({
    name: contextName,
    order: 40,
    text: () => {
      const unitId = defaultUnitId
      const body = store.text(unitId, consumerRole)
      if (body.length === 0) return ''
      return body
    }
  })

  ctx.systemPrompt.section({
    name: sectionName,
    order: 41,
    text: 'Selective memory policy: annotator and validator share the full conversation history of the current analysis unit; scoring reads the full record; formatting receives only the final validated exchange when validation passed, otherwise the full history; reporter reads the full record. Analysis units are isolated from one another.'
  })

  return service
}

export default { name, inject, apply }
