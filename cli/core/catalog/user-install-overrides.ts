// LOCKED: false
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assertIntakePath, readIntakeFile, withIntakeFileLock } from '../shared/fs-lock.js'
import { defaultUserInventoryRoot } from './user-inventory.js'
import { entryQaIdentity, entryQaOutcome, type EntryQaPolicy, type EntryQaRecord } from './entry-qa-policy.js'
import type { CatalogUnitEntry, EntryIndex, EntryTrust } from './entry-index.js'
import type { CatalogEntry, ComponentType } from './marketplace-types.js'

const MAX_OVERRIDES_BYTES = 16 * 1024 * 1024
const COMPONENT_TYPES = new Set<ComponentType>(['dsh-plugin', 'skill', 'mcp', 'cli'])
const TRUST_VALUES = new Set<EntryTrust>(['formal', 'candidate'])
const QA_STATUS_VALUES = new Set(['installed', 'configure', 'failed'] as const)
const VERIFICATION_MODES = new Set(['installation', 'startup'] as const)
const RECEIPT_LAYERS = new Set(['system', 'user'] as const)
const STAGE_VALUES = new Set(['passed', 'failed', 'timeout', 'configure', 'requires-credentials', 'unverified', 'skipped', 'not-applicable', 'not-run'] as const)
const HISTORY_ACTIONS = new Set([
  'demote',
  'promote',
  'repair-attempt',
  'repair-succeeded',
  'repair-failed',
  'reset',
] as const)

export type UserInstallQaStatus = 'installed' | 'configure' | 'failed'
export type UserInstallStageStatus = 'passed' | 'failed' | 'timeout' | 'configure' | 'requires-credentials' | 'unverified' | 'skipped' | 'not-applicable' | 'not-run'
export type InstallReceiptLayer = 'system' | 'user'
export type UserInstallOverrideAction =
  | 'demote'
  | 'promote'
  | 'repair-attempt'
  | 'repair-succeeded'
  | 'repair-failed'
  | 'reset'

/** User-saved installation parameters used as local fallback when the system layer cannot install on this machine. */
export interface UserInstallOverrideSpec {
  source?: string
  type?: ComponentType
  profile?: string
  skill?: string
  bin?: string
  asset?: string
  entrypoint?: string
  version?: string
  sha256?: string
  stripComponents?: number
  serverName?: string
  headerEnvs?: string[]
  headerPrefixes?: string[]
  requiredEnvRefs?: string[]
  installOnly?: boolean
  notes?: string
}

/** Observed real local installation / startup outcome recorded in the user's own file. */
export interface UserInstallQaObservation {
  layer?: InstallReceiptLayer
  status: UserInstallQaStatus
  observedAt: string
  verificationMode: 'installation' | 'startup'
  installation: UserInstallStageStatus
  activation: UserInstallStageStatus
  startup: UserInstallStageStatus
  installationId?: string
  installedPath?: string
  receiptSha256?: string
  tools?: string[]
  error?: string
}

/** Per-entry user-local trust & install override bound strictly to one pinned official source revision. */
export interface UserInstallOverrideRow {
  id: string
  source: { repository: string; revision: string }
  componentId: string
  officialTrust: EntryTrust
  trust: EntryTrust
  /** True when demoted automatically by an install failure rather than an explicit manual `repair demote`. */
  autoDemoted?: boolean
  install?: UserInstallOverrideSpec
  qa?: UserInstallQaObservation
  reason: string
  updatedAt: string
  attempts: number
}

export interface UserInstallOverrideHistory {
  at: string
  id: string
  action: UserInstallOverrideAction
  previousTrust: EntryTrust
  nextTrust: EntryTrust
  reason: string
  qa?: UserInstallQaObservation
  install?: UserInstallOverrideSpec
}

export interface UserInstallOverridesPolicy {
  _locked: false
  schemaVersion: 1
  kind: 'dsh-med-user-install-overrides'
  entries: UserInstallOverrideRow[]
  history: UserInstallOverrideHistory[]
}

/** Snapshot of the 3 official system-layer files for one Entry (entry-index, install/specs, entry-qa-policy). */
export interface SystemLayerInstallRecord {
  entryId: string
  officialTrust: EntryTrust
  entryIndexPresent: boolean
  pluginSpecId: string | null
  pluginSpecSpecifier: string | null
  pluginSpecPresent: boolean
  qaPolicyIdentity: string
  qaPolicyRecord: EntryQaRecord | null
  qaPolicyEligible: boolean
  /** True only when all 3 system files agree this Entry is formal and installable through the system layer. */
  systemReady: boolean
  requiredEnvRefs: string[]
}

const emptyPolicy = (): UserInstallOverridesPolicy => ({
  _locked: false,
  schemaVersion: 1,
  kind: 'dsh-med-user-install-overrides',
  entries: [],
  history: [],
})

/** Default path for the user's own local install overrides & receipts file, separate from official repo files. */
export function defaultUserInstallOverridesPath(userRoot = defaultUserInventoryRoot()): string {
  return resolve(process.env.DSH_MED_USER_INSTALL_OVERRIDES ?? resolve(userRoot, 'install-overrides.json'))
}

function normalizeRepository(repository: string): string {
  return repository.trim().toLowerCase().replace(/\.git\/?$/, '').replace(/\/$/, '')
}

function assertSafeText(value: unknown, field: string, maxLength = 2000): string {
  assert(typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength && !/[\0\r\n]/.test(value), `invalid ${field}`)
  return value
}

function assertSafeOptionalText(value: unknown, field: string, maxLength = 2000): string | undefined {
  if (value === undefined) return undefined
  return assertSafeText(value, field, maxLength)
}

function assertStringArray(value: unknown, field: string, maxItems = 64, maxLength = 500): string[] | undefined {
  if (value === undefined) return undefined
  assert(Array.isArray(value) && value.length <= maxItems, `invalid ${field}`)
  return value.map(item => assertSafeText(item, field, maxLength))
}

/** Strict parser for user-saved install parameter overrides (never stores secret values or arbitrary shell). */
export function parseUserInstallOverrideSpec(raw: unknown): UserInstallOverrideSpec {
  assert(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'install override spec must be an object')
  const row = raw as Record<string, unknown>
  const allowed = new Set([
    'source', 'type', 'profile', 'skill', 'bin', 'asset', 'entrypoint',
    'version', 'sha256', 'stripComponents', 'serverName', 'headerEnvs',
    'headerPrefixes', 'requiredEnvRefs', 'installOnly', 'notes',
  ])
  for (const key of Object.keys(row)) assert(allowed.has(key), `unsupported install override field: ${key}`)

  const spec: UserInstallOverrideSpec = {}
  const source = assertSafeOptionalText(row.source, 'install.source', 2000)
  if (source !== undefined) spec.source = source
  if (row.type !== undefined) {
    assert(typeof row.type === 'string' && COMPONENT_TYPES.has(row.type as ComponentType), 'invalid install.type')
    spec.type = row.type as ComponentType
  }
  const profile = assertSafeOptionalText(row.profile, 'install.profile', 200)
  if (profile !== undefined) spec.profile = profile
  const skill = assertSafeOptionalText(row.skill, 'install.skill', 300)
  if (skill !== undefined) spec.skill = skill
  const bin = assertSafeOptionalText(row.bin, 'install.bin', 300)
  if (bin !== undefined) spec.bin = bin
  const asset = assertSafeOptionalText(row.asset, 'install.asset', 500)
  if (asset !== undefined) spec.asset = asset
  const entrypoint = assertSafeOptionalText(row.entrypoint, 'install.entrypoint', 500)
  if (entrypoint !== undefined) spec.entrypoint = entrypoint
  const version = assertSafeOptionalText(row.version, 'install.version', 200)
  if (version !== undefined) spec.version = version
  const sha256 = assertSafeOptionalText(row.sha256, 'install.sha256', 128)
  if (sha256 !== undefined) {
    assert(/^[a-f0-9]{64}$/i.test(sha256), 'install.sha256 must be a 64-character hex digest')
    spec.sha256 = sha256.toLowerCase()
  }
  if (row.stripComponents !== undefined) {
    assert(typeof row.stripComponents === 'number' && Number.isInteger(row.stripComponents) && row.stripComponents >= 0 && row.stripComponents <= 16, 'invalid install.stripComponents')
    spec.stripComponents = row.stripComponents
  }
  const serverName = assertSafeOptionalText(row.serverName, 'install.serverName', 200)
  if (serverName !== undefined) spec.serverName = serverName
  const headerEnvs = assertStringArray(row.headerEnvs, 'install.headerEnvs')
  if (headerEnvs !== undefined) spec.headerEnvs = headerEnvs
  const headerPrefixes = assertStringArray(row.headerPrefixes, 'install.headerPrefixes')
  if (headerPrefixes !== undefined) spec.headerPrefixes = headerPrefixes
  if (row.requiredEnvRefs !== undefined) {
    const refs = assertStringArray(row.requiredEnvRefs, 'install.requiredEnvRefs', 32, 128)!
    assert(new Set(refs).size === refs.length && refs.every(name => /^[A-Z][A-Z0-9_]{1,127}$/.test(name)), 'install.requiredEnvRefs must contain unique uppercase environment variable names')
    if (refs.length > 0) spec.requiredEnvRefs = refs
  }
  if (row.installOnly !== undefined) {
    assert(typeof row.installOnly === 'boolean', 'invalid install.installOnly')
    spec.installOnly = row.installOnly
  }
  const notes = assertSafeOptionalText(row.notes, 'install.notes', 4000)
  if (notes !== undefined) spec.notes = notes
  return spec
}

/** Strict parser for local QA observation records. */
export function parseUserInstallQaObservation(raw: unknown): UserInstallQaObservation {
  assert(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'QA observation must be an object')
  const row = raw as Record<string, unknown>
  assert(typeof row.status === 'string' && QA_STATUS_VALUES.has(row.status as UserInstallQaStatus), 'invalid qa.status')
  const observedAt = assertSafeText(row.observedAt, 'qa.observedAt', 64)
  assert(Number.isFinite(Date.parse(observedAt)), 'qa.observedAt must be a valid ISO timestamp')
  assert(typeof row.verificationMode === 'string' && VERIFICATION_MODES.has(row.verificationMode as 'installation' | 'startup'), 'invalid qa.verificationMode')
  assert(typeof row.installation === 'string' && STAGE_VALUES.has(row.installation as UserInstallStageStatus), 'invalid qa.installation')
  assert(typeof row.activation === 'string' && STAGE_VALUES.has(row.activation as UserInstallStageStatus), 'invalid qa.activation')
  assert(typeof row.startup === 'string' && STAGE_VALUES.has(row.startup as UserInstallStageStatus), 'invalid qa.startup')

  const qa: UserInstallQaObservation = {
    status: row.status as UserInstallQaStatus,
    observedAt,
    verificationMode: row.verificationMode as 'installation' | 'startup',
    installation: row.installation as UserInstallStageStatus,
    activation: row.activation as UserInstallStageStatus,
    startup: row.startup as UserInstallStageStatus,
  }
  if (row.layer !== undefined) {
    assert(typeof row.layer === 'string' && RECEIPT_LAYERS.has(row.layer as InstallReceiptLayer), 'invalid qa.layer')
    qa.layer = row.layer as InstallReceiptLayer
  }
  const installationId = assertSafeOptionalText(row.installationId, 'qa.installationId', 300)
  if (installationId !== undefined) qa.installationId = installationId
  const installedPath = assertSafeOptionalText(row.installedPath, 'qa.installedPath', 2000)
  if (installedPath !== undefined) qa.installedPath = installedPath
  const receiptSha256 = assertSafeOptionalText(row.receiptSha256, 'qa.receiptSha256', 128)
  if (receiptSha256 !== undefined) {
    assert(/^[a-f0-9]{64}$/.test(receiptSha256), 'qa.receiptSha256 must be a 64-character lowercase hex digest')
    qa.receiptSha256 = receiptSha256
  }
  const tools = assertStringArray(row.tools, 'qa.tools', 512, 200)
  if (tools !== undefined) qa.tools = tools
  if (row.error !== undefined) {
    assert(typeof row.error === 'string' && row.error.length <= 8000 && !/[\0]/.test(row.error), 'invalid qa.error')
    qa.error = row.error
  }
  return qa
}

/** True only when a local QA observation proves installation succeeded and startup passed, is not applicable, or is gated strictly on user credentials. */
export function isPassingUserInstallQa(qa: UserInstallQaObservation | undefined): boolean {
  return qa !== undefined && entryQaOutcome(qa) !== 'unverified'
}

/** Completing an explicitly requested install stage does not confer trust. */
export function completedInstallOnly(qa: UserInstallQaObservation): boolean {
  return qa.verificationMode === 'installation' && qa.status === 'installed' &&
    ['passed', 'not-applicable'].includes(qa.installation) &&
    ['passed', 'not-applicable', 'skipped', 'not-run', 'unverified'].includes(qa.startup)
}

/** Validate the user's install-overrides.json document at its parser boundary. */
export function parseUserInstallOverrides(raw: unknown): UserInstallOverridesPolicy {
  assert(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'invalid user install overrides policy')
  const doc = raw as Record<string, unknown>
  assert(
    doc._locked === false &&
    doc.schemaVersion === 1 &&
    doc.kind === 'dsh-med-user-install-overrides' &&
    Array.isArray(doc.entries) &&
    Array.isArray(doc.history),
    'invalid user install overrides schema',
  )

  const seen = new Set<string>()
  const entries: UserInstallOverrideRow[] = []
  for (const item of doc.entries) {
    assert(item !== null && typeof item === 'object' && !Array.isArray(item), 'invalid user install override row')
    const row = item as Record<string, unknown>
    const id = assertSafeText(row.id, 'row.id', 400)
    assert(!seen.has(id), `duplicate user install override id: ${id}`)
    seen.add(id)
    assert(row.source !== null && typeof row.source === 'object' && !Array.isArray(row.source), 'invalid row.source')
    const sourceObj = row.source as Record<string, unknown>
    const repository = assertSafeText(sourceObj.repository, 'row.source.repository', 500)
    const revision = assertSafeText(sourceObj.revision, 'row.source.revision', 128)
    const componentId = assertSafeText(row.componentId, 'row.componentId', 400)
    assert(typeof row.officialTrust === 'string' && TRUST_VALUES.has(row.officialTrust as EntryTrust), 'invalid row.officialTrust')
    assert(typeof row.trust === 'string' && TRUST_VALUES.has(row.trust as EntryTrust), 'invalid row.trust')
    const reason = assertSafeText(row.reason, 'row.reason', 4000)
    const updatedAt = assertSafeText(row.updatedAt, 'row.updatedAt', 64)
    assert(Number.isFinite(Date.parse(updatedAt)), 'invalid row.updatedAt')
    assert(typeof row.attempts === 'number' && Number.isInteger(row.attempts) && row.attempts >= 0 && row.attempts <= 10_000, 'invalid row.attempts')

    const install = row.install === undefined ? undefined : parseUserInstallOverrideSpec(row.install)
    const qa = row.qa === undefined ? undefined : parseUserInstallQaObservation(row.qa)
    if (row.autoDemoted !== undefined) assert(typeof row.autoDemoted === 'boolean', 'invalid row.autoDemoted')
    if (row.officialTrust === 'candidate' && row.trust === 'formal') {
      assert(isPassingUserInstallQa(qa), `cannot mark candidate entry ${id} as formal without passing local QA evidence`)
    }
    entries.push({
      id,
      source: { repository, revision },
      componentId,
      officialTrust: row.officialTrust as EntryTrust,
      trust: row.trust as EntryTrust,
      ...(row.autoDemoted === true ? { autoDemoted: true } : {}),
      ...(install === undefined ? {} : { install }),
      ...(qa === undefined ? {} : { qa }),
      reason,
      updatedAt,
      attempts: row.attempts,
    })
  }

  const history: UserInstallOverrideHistory[] = []
  for (const item of doc.history) {
    assert(item !== null && typeof item === 'object' && !Array.isArray(item), 'invalid user install override history item')
    const row = item as Record<string, unknown>
    const at = assertSafeText(row.at, 'history.at', 64)
    assert(Number.isFinite(Date.parse(at)), 'invalid history.at')
    const id = assertSafeText(row.id, 'history.id', 400)
    assert(typeof row.action === 'string' && HISTORY_ACTIONS.has(row.action as UserInstallOverrideAction), 'invalid history.action')
    assert(typeof row.previousTrust === 'string' && TRUST_VALUES.has(row.previousTrust as EntryTrust), 'invalid history.previousTrust')
    assert(typeof row.nextTrust === 'string' && TRUST_VALUES.has(row.nextTrust as EntryTrust), 'invalid history.nextTrust')
    const reason = assertSafeText(row.reason, 'history.reason', 4000)
    const qa = row.qa === undefined ? undefined : parseUserInstallQaObservation(row.qa)
    const install = row.install === undefined ? undefined : parseUserInstallOverrideSpec(row.install)
    history.push({
      at,
      id,
      action: row.action as UserInstallOverrideAction,
      previousTrust: row.previousTrust as EntryTrust,
      nextTrust: row.nextTrust as EntryTrust,
      reason,
      ...(qa === undefined ? {} : { qa }),
      ...(install === undefined ? {} : { install }),
    })
  }

  return {
    _locked: false,
    schemaVersion: 1,
    kind: 'dsh-med-user-install-overrides',
    entries,
    history,
  }
}

/** Load user-local install overrides. Missing file returns an empty policy; symlinks or corrupt JSON fail closed. */
export async function loadUserInstallOverrides(path = defaultUserInstallOverridesPath()): Promise<UserInstallOverridesPolicy> {
  const bytes = await readIntakeFile(path, true, MAX_OVERRIDES_BYTES)
  if (!bytes) return emptyPolicy()
  return parseUserInstallOverrides(JSON.parse(bytes.toString('utf8')))
}

async function renameWithRetry(source: string, target: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await rename(source, target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt === 7) throw error
      await delay(50 * (attempt + 1))
    }
  }
}

/** Atomically mutate the user's install-overrides.json under an exclusive file lock. */
export async function updateUserInstallOverrides<T>(
  mutator: (policy: UserInstallOverridesPolicy) => { next: UserInstallOverridesPolicy; result: T },
  path = defaultUserInstallOverridesPath(),
): Promise<T> {
  const target = resolve(path)
  await mkdir(dirname(target), { recursive: true })
  await assertIntakePath(target)
  return withIntakeFileLock(target + '.lock', async () => {
    const current = await loadUserInstallOverrides(target)
    const { next, result } = mutator(structuredClone(current))
    const validated = parseUserInstallOverrides(next)
    const content = JSON.stringify(validated, null, 2) + '\n'
    assert(Buffer.byteLength(content) <= MAX_OVERRIDES_BYTES, 'user install overrides exceed 16 MiB')
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, content, { flag: 'wx' })
      assert(JSON.stringify(await loadUserInstallOverrides(target)) === JSON.stringify(current), 'user install overrides changed concurrently; retry')
      await renameWithRetry(temporary, target)
    } finally {
      await unlink(temporary).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    }
    return result
  })
}

/** Check all 3 official system-layer files (entry-index, install/specs, entry-qa-policy) for one Entry. */
export function resolveSystemInstallRecord(
  entry: CatalogUnitEntry,
  catalog: readonly CatalogEntry[],
  qaPolicy: EntryQaPolicy | undefined,
): SystemLayerInstallRecord {
  const src = entry.install?.source
  const pluginSpec = src === undefined ? undefined : catalog.find(item => item.id === src || item.install.specifier === src)
  const qaPolicyIdentity = entryQaIdentity(entry)
  const qaPolicyRecord = qaPolicy?.records[qaPolicyIdentity] ?? null
  const qaPolicyEligible = qaPolicyRecord?.eligible === true
  const isNativeOrUser = entry.componentId.startsWith('dsh-native:') || entry.id.startsWith('dsh-plugin:user/added/')
  const pluginSpecPresent = isNativeOrUser ? true : pluginSpec !== undefined
  const systemReady = entry.trust === 'formal'
    && (isNativeOrUser || (pluginSpecPresent && (qaPolicy === undefined || qaPolicyEligible)))
  return {
    entryId: entry.id,
    officialTrust: entry.trust,
    entryIndexPresent: true,
    pluginSpecId: pluginSpec?.id ?? null,
    pluginSpecSpecifier: pluginSpec?.install.specifier ?? null,
    pluginSpecPresent,
    qaPolicyIdentity,
    qaPolicyRecord,
    qaPolicyEligible,
    systemReady,
    requiredEnvRefs: [...(entry.install?.requiredEnvRefs ?? [])],
  }
}

/** Return the matching user override only if it binds to the exact same Entry ID, repository, and pinned revision. */
export function matchingUserInstallOverride(
  policy: UserInstallOverridesPolicy,
  entry: Pick<CatalogUnitEntry, 'id' | 'source' | 'componentId'>,
): UserInstallOverrideRow | undefined {
  const row = policy.entries.find(item => item.id === entry.id)
  if (!row) return undefined
  if (normalizeRepository(row.source.repository) !== normalizeRepository(entry.source.repository)) return undefined
  if (row.source.revision !== entry.source.revision) return undefined
  if (row.componentId !== entry.componentId) return undefined
  return row
}

/** Project one official CatalogUnitEntry with the user's own local overrides applied (never mutates official file). */
export function applyUserInstallOverridesToEntry(
  entry: CatalogUnitEntry,
  policy: UserInstallOverridesPolicy,
): CatalogUnitEntry {
  const override = matchingUserInstallOverride(policy, entry)
  if (!override) return entry

  const mergedRequiredEnvRefs = override.install?.requiredEnvRefs?.length
    ? [...new Set([...(entry.install?.requiredEnvRefs ?? []), ...override.install.requiredEnvRefs])].sort()
    : entry.install?.requiredEnvRefs

  const nextInstall = entry.install === undefined
    ? (override.install?.source === undefined
      ? undefined
      : {
          source: override.install.source,
          installability: override.trust === 'formal' ? ('ready' as const) : ('configure' as const),
          verification: override.trust === 'formal' ? ('runtime-tested' as const) : ('listed' as const),
          requiresAllowUnreviewed: override.trust !== 'formal',
          ...(override.install.profile === undefined ? {} : { profile: override.install.profile }),
          ...(override.install.serverName === undefined ? {} : { serverName: override.install.serverName }),
          ...(mergedRequiredEnvRefs === undefined ? {} : { requiredEnvRefs: mergedRequiredEnvRefs }),
        })
    : {
        ...entry.install,
        ...(override.install?.source === undefined ? {} : { source: override.install.source }),
        ...(override.install?.profile === undefined ? {} : { profile: override.install.profile }),
        ...(override.install?.serverName === undefined ? {} : { serverName: override.install.serverName }),
        ...(mergedRequiredEnvRefs === undefined ? {} : { requiredEnvRefs: mergedRequiredEnvRefs }),
        ...(override.trust === 'formal'
          ? {
              installability: entry.install.installability === 'unsupported' ? ('ready' as const) : entry.install.installability,
              verification: isPassingUserInstallQa(override.qa) ? ('runtime-tested' as const) : entry.install.verification,
              requiresAllowUnreviewed: false,
            }
          : {
              installability: entry.install.installability === 'ready' ? ('configure' as const) : entry.install.installability,
              requiresAllowUnreviewed: true,
            }),
      }

  return {
    ...entry,
    trust: override.trust,
    ...(nextInstall === undefined ? {} : { install: nextInstall }),
  }
}

/** Project an EntryIndex with the user's own local overrides applied and reconcile all Formal/Candidate counts. */
export function applyUserInstallOverridesToIndex(
  index: EntryIndex,
  policy: UserInstallOverridesPolicy,
): EntryIndex {
  if (!policy.entries.length) return index
  let changed = false
  const entries = index.entries.map(entry => {
    const projected = applyUserInstallOverridesToEntry(entry, policy)
    if (projected !== entry) changed = true
    return projected
  })
  if (!changed) return index

  const counts = structuredClone(index.counts)
  for (const type of ['dsh-plugin', 'skill', 'mcp', 'cli'] as const) {
    const selected = entries.filter(entry => entry.type === type)
    const formal = selected.filter(entry => entry.trust === 'formal').length
    counts.byType[type] = { entries: selected.length, formal, candidate: selected.length - formal }
  }
  const formalEntries = entries.filter(entry => entry.trust === 'formal').length
  counts.entries = entries.length
  counts.formalEntries = formalEntries
  counts.candidateEntries = entries.length - formalEntries
  const mcp = entries.filter(entry => entry.type === 'mcp')
  counts.mcp.toolEntries = mcp.length
  counts.mcp.formalToolEntries = counts.byType.mcp.formal
  counts.mcp.formalProviders = new Set(mcp.filter(entry => entry.trust === 'formal').map(entry => entry.componentId)).size
  return { ...index, entries, counts }
}

/** Demote an Entry to `candidate` in the user's own file (official maintained catalog remains untouched). */
export async function recordUserInstallDemotion(options: {
  entry: CatalogUnitEntry
  officialTrust: EntryTrust
  reason: string
  qa?: UserInstallQaObservation
  install?: UserInstallOverrideSpec
  incrementAttempt?: boolean
  autoDemoted?: boolean
  action?: 'demote' | 'repair-failed'
  overridesPath?: string
}): Promise<{ row: UserInstallOverrideRow; path: string }> {
  const path = resolve(options.overridesPath ?? defaultUserInstallOverridesPath())
  const now = new Date().toISOString()
  const row = await updateUserInstallOverrides(policy => {
    const existing = matchingUserInstallOverride(policy, options.entry)
    const previousTrust = existing?.trust ?? options.officialTrust
    const mergedInstall = options.install !== undefined
      ? parseUserInstallOverrideSpec({ ...(existing?.install ?? {}), ...options.install })
      : existing?.install
    const nextRow: UserInstallOverrideRow = {
      id: options.entry.id,
      source: { repository: options.entry.source.repository, revision: options.entry.source.revision },
      componentId: options.entry.componentId,
      officialTrust: options.officialTrust,
      trust: 'candidate',
      ...(options.autoDemoted === true ? { autoDemoted: true } : {}),
      ...(mergedInstall === undefined ? {} : { install: mergedInstall }),
      ...(options.qa !== undefined ? { qa: options.qa } : existing?.qa !== undefined ? { qa: existing.qa } : {}),
      reason: options.reason,
      updatedAt: now,
      attempts: (existing?.attempts ?? 0) + (options.incrementAttempt ? 1 : 0),
    }
    const next: UserInstallOverridesPolicy = {
      ...policy,
      entries: [...policy.entries.filter(item => item.id !== options.entry.id), nextRow].sort((a, b) => a.id.localeCompare(b.id)),
      history: [
        ...policy.history,
        {
          at: now,
          id: options.entry.id,
          action: options.action ?? 'demote',
          previousTrust,
          nextTrust: 'candidate',
          reason: options.reason,
          ...(options.qa === undefined ? {} : { qa: options.qa }),
          ...(mergedInstall === undefined ? {} : { install: mergedInstall }),
        },
      ],
    }
    return { next, result: nextRow }
  }, path)
  return { row, path }
}

/** Promote or restore an Entry to `formal` in the user's own file (strictly requires passing local QA evidence). */
export async function recordUserInstallPromotion(options: {
  entry: CatalogUnitEntry
  officialTrust: EntryTrust
  reason: string
  qa?: UserInstallQaObservation
  install?: UserInstallOverrideSpec
  incrementAttempt?: boolean
  action?: 'promote' | 'repair-succeeded'
  overridesPath?: string
}): Promise<{ row: UserInstallOverrideRow; path: string }> {
  const path = resolve(options.overridesPath ?? defaultUserInstallOverridesPath())
  const now = new Date().toISOString()
  const row = await updateUserInstallOverrides(policy => {
    const existing = matchingUserInstallOverride(policy, options.entry)
    const effectiveQa = options.qa ?? existing?.qa
    assert(
      effectiveQa !== undefined && isPassingUserInstallQa(effectiveQa),
      `cannot promote ${options.entry.id} to formal without verified passing installation and startup QA evidence; run 'sagemed-cli-dev repair run ${options.entry.id}' first`,
    )
    const previousTrust = existing?.trust ?? options.officialTrust
    const mergedInstall = options.install !== undefined
      ? parseUserInstallOverrideSpec({ ...(existing?.install ?? {}), ...options.install })
      : existing?.install
    const nextRow: UserInstallOverrideRow = {
      id: options.entry.id,
      source: { repository: options.entry.source.repository, revision: options.entry.source.revision },
      componentId: options.entry.componentId,
      officialTrust: options.officialTrust,
      trust: 'formal',
      ...(mergedInstall === undefined ? {} : { install: mergedInstall }),
      qa: effectiveQa,
      reason: options.reason,
      updatedAt: now,
      attempts: (existing?.attempts ?? 0) + (options.incrementAttempt ? 1 : 0),
    }
    const next: UserInstallOverridesPolicy = {
      ...policy,
      entries: [...policy.entries.filter(item => item.id !== options.entry.id), nextRow].sort((a, b) => a.id.localeCompare(b.id)),
      history: [
        ...policy.history,
        {
          at: now,
          id: options.entry.id,
          action: options.action ?? 'promote',
          previousTrust,
          nextTrust: 'formal',
          reason: options.reason,
          qa: effectiveQa,
          ...(mergedInstall === undefined ? {} : { install: mergedInstall }),
        },
      ],
    }
    return { next, result: nextRow }
  }, path)
  return { row, path }
}

/** Remove a user override for one Entry, reverting back to the official system-layer baseline. */
export async function resetUserInstallOverride(options: {
  id: string
  officialTrust: EntryTrust
  reason?: string
  overridesPath?: string
}): Promise<{ removed: boolean; previous: UserInstallOverrideRow | null; path: string }> {
  const path = resolve(options.overridesPath ?? defaultUserInstallOverridesPath())
  const now = new Date().toISOString()
  const result = await updateUserInstallOverrides<{ removed: boolean; previous: UserInstallOverrideRow | null }>(policy => {
    const existing = policy.entries.find(item => item.id === options.id) ?? null
    if (!existing) return { next: policy, result: { removed: false, previous: null } }
    const next: UserInstallOverridesPolicy = {
      ...policy,
      entries: policy.entries.filter(item => item.id !== options.id),
      history: [
        ...policy.history,
        {
          at: now,
          id: options.id,
          action: 'reset',
          previousTrust: existing.trust,
          nextTrust: options.officialTrust,
          reason: options.reason ?? 'reset to official system-layer baseline',
        },
      ],
    }
    return { next, result: { removed: true, previous: existing } }
  }, path)
  return { ...result, path }
}
