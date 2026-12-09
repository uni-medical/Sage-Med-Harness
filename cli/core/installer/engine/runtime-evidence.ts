import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { CatalogEntry, ComponentType } from '../../catalog/marketplace-types.js'

export type RuntimeEvidenceLevel = 'installation' | 'protocol' | 'business'
export type RuntimeEvidenceOutcome = 'passed' | 'failed' | 'timeout'
export interface RuntimeEvidenceSubject {
  type: ComponentType
  /** Exact install specifier, not an Entry ID or catalog alias. */
  installSource: string
  repository: string
  revision: string
  artifactDigest?: string
}
export interface RuntimeEvidenceEnvironment {
  platform: string
  node?: string
  python?: string
  dependencyDigest?: string
}
export interface RuntimeEvidenceRecord {
  schemaVersion: 1
  id: string
  subject: RuntimeEvidenceSubject
  environment: RuntimeEvidenceEnvironment
  checkedAt: string
  expiresAt: string
  level: RuntimeEvidenceLevel
  outcome: RuntimeEvidenceOutcome
  /** References to actual receipts or assertions; never credentials or patient data. */
  evidence: string[]
  /** Required for MCP business evidence; installation/protocol do not prove a tool call. */
  toolNames?: string[]
}
export interface RuntimeEvidenceStoreOptions { directory?: string; dshHome?: string }
export type RuntimeEvidenceInput = Omit<RuntimeEvidenceRecord, 'schemaVersion' | 'id' | 'expiresAt'> & { id?: string; expiresAt?: string }
export type RuntimeEvidenceState = RuntimeEvidenceOutcome | 'unverified' | 'expired' | 'mismatch' | 'environment-unconfirmed' | 'superseded'
export interface RuntimeEvidenceAssessment {
  status: RuntimeEvidenceState
  recordId?: string
  checkedAt?: string
  expiresAt?: string
  environment?: RuntimeEvidenceEnvironment
  reason?: string
}
export interface SearchAvailability {
  platform: string
  /** ready describes an installation route; it is not an execution observation. */
  readyMeaning: 'installation-route-only'
  catalogReview?: { status: string; checkedAt: string; testedPlatforms: string[] }
  installation: RuntimeEvidenceAssessment
  protocol: RuntimeEvidenceAssessment
  business: RuntimeEvidenceAssessment
}

const LEVELS: RuntimeEvidenceLevel[] = ['installation', 'protocol', 'business']
const PLATFORM = /^(win32|linux|darwin)-(x64|arm64)$/
const DIGEST = /^(sha256:[a-f0-9]{64}|sha512-[A-Za-z0-9+/]+={0,2})$/

function object(value: unknown, keys: string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error(`${label} contains unknown fields`)
  return value as Record<string, unknown>
}
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${label} must be nonempty text without control characters`)
  return value
}
function timestamp(value: unknown, label: string): string {
  const result = text(value, label)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(result) || !Number.isFinite(Date.parse(result))) throw new Error(`${label} must be a UTC ISO timestamp`)
  if (new Date(result).toISOString() !== result.replace(/(?<=:\d{2})Z$/, '.000Z')) throw new Error(`${label} must be a real UTC date`)
  return result
}

/** Parse independently from Catalog: observations never modify Formal admission. */
export function parseRuntimeEvidence(value: unknown): RuntimeEvidenceRecord {
  const row = object(value, ['schemaVersion', 'id', 'subject', 'environment', 'checkedAt', 'expiresAt', 'level', 'outcome', 'evidence', 'toolNames'], 'runtime evidence')
  if (row.schemaVersion !== 1) throw new Error('unsupported runtime evidence schemaVersion')
  const id = text(row.id, 'runtime evidence.id')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw new Error('runtime evidence.id is invalid')
  const subject = object(row.subject, ['type', 'installSource', 'repository', 'revision', 'artifactDigest'], 'runtime evidence.subject')
  if (!['skill', 'cli', 'mcp', 'dsh-plugin'].includes(String(subject.type))) throw new Error('runtime evidence.subject.type is invalid')
  text(subject.installSource, 'runtime evidence.subject.installSource')
  const repository = new URL(text(subject.repository, 'runtime evidence.subject.repository'))
  if (repository.protocol !== 'https:' || repository.username !== '' || repository.password !== '' || repository.search !== '' || repository.hash !== '') throw new Error('runtime evidence.repository must be an HTTPS source identity without credentials')
  if (!/^[a-f0-9]{40}$/.test(String(subject.revision))) throw new Error('runtime evidence.revision must be a full immutable revision')
  if (subject.artifactDigest !== undefined && !DIGEST.test(text(subject.artifactDigest, 'runtime evidence.artifactDigest'))) throw new Error('runtime evidence.artifactDigest is invalid')
  const environment = object(row.environment, ['platform', 'node', 'python', 'dependencyDigest'], 'runtime evidence.environment')
  if (!PLATFORM.test(String(environment.platform))) throw new Error('runtime evidence.platform is invalid')
  for (const key of ['node', 'python']) if (environment[key] !== undefined && !/^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(text(environment[key], `runtime evidence.${key}`))) throw new Error(`runtime evidence.${key} must be an exact runtime version`)
  if (environment.dependencyDigest !== undefined && !/^sha256:[a-f0-9]{64}$/.test(text(environment.dependencyDigest, 'runtime evidence.dependencyDigest'))) throw new Error('runtime evidence.dependencyDigest is invalid')
  const checkedAt = timestamp(row.checkedAt, 'runtime evidence.checkedAt')
  const expiresAt = timestamp(row.expiresAt, 'runtime evidence.expiresAt')
  if (Date.parse(expiresAt) <= Date.parse(checkedAt)) throw new Error('runtime evidence.expiresAt must follow checkedAt')
  if (!LEVELS.includes(row.level as RuntimeEvidenceLevel)) throw new Error('runtime evidence.level is invalid')
  if (!['passed', 'failed', 'timeout'].includes(String(row.outcome))) throw new Error('runtime evidence.outcome is invalid')
  if (!Array.isArray(row.evidence) || row.evidence.length < 1 || row.evidence.length > 128) throw new Error('runtime evidence.evidence must be a nonempty bounded list')
  for (const item of row.evidence) text(item, 'runtime evidence.evidence[]')
  if (row.toolNames !== undefined) {
    if (!Array.isArray(row.toolNames) || row.toolNames.length < 1 || row.toolNames.length > 4096 || row.toolNames.some(item => typeof item !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(item)) || new Set(row.toolNames).size !== row.toolNames.length) throw new Error('runtime evidence.toolNames is invalid')
  }
  if (subject.type === 'mcp' && row.level === 'business' && row.outcome === 'passed' && row.toolNames === undefined) throw new Error('passed MCP business evidence requires actual toolNames')
  return row as unknown as RuntimeEvidenceRecord
}

export function runtimeEvidenceDirectory(options: RuntimeEvidenceStoreOptions = {}): string {
  return resolve(options.directory ?? join(options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'dsh-med', 'verification'))
}

async function assertNoSymlinkAncestors(directory: string): Promise<void> {
  let path = resolve(directory)
  while (true) {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (info?.isSymbolicLink()) throw new Error('runtime evidence path must not traverse a symlink')
    const parent = dirname(path)
    if (parent === path) break
    path = parent
  }
}

export async function writeRuntimeEvidence(record: RuntimeEvidenceRecord, options: RuntimeEvidenceStoreOptions = {}): Promise<string> {
  const checked = parseRuntimeEvidence(record)
  const directory = runtimeEvidenceDirectory(options)
  await assertNoSymlinkAncestors(directory)
  await mkdir(directory, { recursive: true })
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('runtime evidence directory must not be a symlink')
  const path = join(directory, `${checked.id}.json`)
  // Unique immutable observations prevent concurrent runs from overwriting receipts.
  const contents = `${JSON.stringify(checked, null, 2)}\n`
  if (Buffer.byteLength(contents) > 1024 * 1024) throw new Error('runtime evidence exceeds 1 MiB')
  await writeFile(path, contents, { encoding: 'utf8', flag: 'wx' })
  return path
}

export async function recordRuntimeEvidence(input: RuntimeEvidenceInput, options: RuntimeEvidenceStoreOptions = {}): Promise<{ record: RuntimeEvidenceRecord; path: string }> {
  const checkedAt = timestamp(input.checkedAt, 'runtime evidence.checkedAt')
  const record = parseRuntimeEvidence({ ...input, schemaVersion: 1, id: input.id ?? randomUUID(), expiresAt: input.expiresAt ?? new Date(Date.parse(checkedAt) + 30 * 86400_000).toISOString() })
  return { record, path: await writeRuntimeEvidence(record, options) }
}

/** Store a dependency snapshot outside the provider, preserving its installed-tree digest. */
export async function writeRuntimeDependencySnapshot(snapshot: unknown, options: RuntimeEvidenceStoreOptions = {}): Promise<{ digest: string; path: string }> {
  const contents = `${JSON.stringify(snapshot, null, 2)}\n`
  if (Buffer.byteLength(contents) > 32 * 1024 * 1024) throw new Error('dependency snapshot exceeds 32 MiB')
  const hash = createHash('sha256').update(contents).digest('hex')
  const directory = join(runtimeEvidenceDirectory(options), 'dependencies')
  await assertNoSymlinkAncestors(directory)
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${hash}.json`)
  try { await writeFile(path, contents, { encoding: 'utf8', flag: 'wx' }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || await readFile(path, 'utf8') !== contents) throw new Error('existing dependency snapshot does not match its digest')
  }
  return { digest: `sha256:${hash}`, path }
}

export async function loadRuntimeEvidence(options: RuntimeEvidenceStoreOptions = {}): Promise<{ records: RuntimeEvidenceRecord[]; warnings: string[] }> {
  const directory = runtimeEvidenceDirectory(options)
  const records: RuntimeEvidenceRecord[] = []
  const warnings: string[] = []
  let names: string[]
  try {
    await assertNoSymlinkAncestors(directory)
    if ((await lstat(directory)).isSymbolicLink()) throw new Error('runtime evidence directory must not be a symlink')
    names = await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records, warnings }
    return { records, warnings: [error instanceof Error ? error.message : String(error)] }
  }
  for (const name of names.filter(name => name.endsWith('.json')).sort()) {
    try {
      const path = join(directory, name)
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error('evidence must be a regular file of at most 1 MiB')
      records.push(parseRuntimeEvidence(JSON.parse(await readFile(path, 'utf8'))))
    } catch (error) { warnings.push(`${name}: ${error instanceof Error ? error.message : String(error)}`) }
  }
  return { records, warnings }
}

export function catalogEvidenceSubject(entry: CatalogEntry, platform = `${process.platform}-${process.arch}`): RuntimeEvidenceSubject {
  const artifactDigest = entry.install.integrities?.[platform] ?? entry.install.integrity ?? entry.install.sourceIntegrity
    ?? (entry.install.artifacts?.[platform as keyof NonNullable<CatalogEntry['install']['artifacts']>]?.sha256 === undefined ? undefined : `sha256:${entry.install.artifacts[platform as keyof NonNullable<CatalogEntry['install']['artifacts']>]!.sha256}`)
  return { type: entry.type, installSource: entry.install.specifier, repository: entry.source.repository, revision: entry.source.revision, ...(artifactDigest === undefined ? {} : { artifactDigest }) }
}

function repositoryIdentity(value: string): string {
  const url = new URL(value)
  // GitHub repository identity is case insensitive; other hosts may not be.
  const identity = `${url.origin}${url.pathname.replace(/\/$/, '').replace(/\.git$/i, '')}`
  return url.hostname === 'github.com' ? identity.toLowerCase() : identity
}

/** Fail closed on source/environment drift; never promote historical Catalog runtime labels. */
export function evaluateRuntimeEvidence(subject: RuntimeEvidenceSubject, records: readonly RuntimeEvidenceRecord[], options: RuntimeEvidenceEnvironment & { now?: string; toolName?: string }): SearchAvailability {
  const now = Date.parse(options.now ?? new Date().toISOString())
  if (!Number.isFinite(now)) throw new Error('runtime evidence evaluation time is invalid')
  const related = records.filter(row => row.subject.type === subject.type && row.subject.installSource === subject.installSource)
    .sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt) || b.id.localeCompare(a.id))
  const exact = related.filter(row => repositoryIdentity(row.subject.repository) === repositoryIdentity(subject.repository) && row.subject.revision === subject.revision && row.subject.artifactDigest === subject.artifactDigest && row.environment.platform === options.platform)
  const coversTool = (row: RuntimeEvidenceRecord): boolean => row.level === 'installation' || subject.type !== 'mcp' || options.toolName === undefined
    || row.toolNames?.includes(options.toolName) === true
    || (row.level === 'protocol' && row.outcome !== 'passed' && row.toolNames === undefined)
  const assess = (level: RuntimeEvidenceLevel): RuntimeEvidenceAssessment => {
    const record = exact.find(row => row.level === level && coversTool(row))
    if (record === undefined) return { status: related.some(row => row.level === level) ? 'mismatch' : 'unverified', reason: 'No observation matches the exact source, artifact, platform and tool scope.' }
    const base = { recordId: record.id, checkedAt: record.checkedAt, expiresAt: record.expiresAt, environment: record.environment }
    if (Date.parse(record.checkedAt) > now) return { ...base, status: 'mismatch', reason: 'Observation is dated in the future.' }
    if (Date.parse(record.expiresAt) <= now) return { ...base, status: 'expired' }
    for (const field of ['node', 'python', 'dependencyDigest'] as const) {
      if (record.environment[field] !== undefined && options[field] !== undefined && record.environment[field]!.replace(/^v/, '') !== options[field]!.replace(/^v/, '')) return { ...base, status: 'mismatch', reason: `${field} differs from the observed environment.` }
    }
    const newerFailure = exact.find(row => row.outcome !== 'passed' && coversTool(row) && LEVELS.indexOf(row.level) <= LEVELS.indexOf(level) && Date.parse(row.checkedAt) > Date.parse(record.checkedAt) && Date.parse(row.checkedAt) <= now)
    if (newerFailure !== undefined) return { ...base, status: 'superseded', reason: `Later ${newerFailure.level} ${newerFailure.outcome}: ${newerFailure.id}` }
    // Preserve failed/timeout outcomes rather than hiding them behind unknown runtime values.
    if (record.outcome !== 'passed') return { ...base, status: record.outcome }
    const unknown = (['node', 'python', 'dependencyDigest'] as const).filter(field => record.environment[field] !== undefined && options[field] === undefined)
    if (unknown.length > 0) return { ...base, status: 'environment-unconfirmed', reason: `Observed pass; current ${unknown.join(', ')} is unknown.` }
    return { ...base, status: 'passed' }
  }
  return { platform: options.platform, readyMeaning: 'installation-route-only', installation: assess('installation'), protocol: assess('protocol'), business: assess('business') }
}
