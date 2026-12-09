// LOCKED: false

import { createHash } from 'node:crypto'
import { reviewedCandidateMcpChannelFacts } from './candidate-mcp-source-channels.js'
import { reviewedCandidateCliChannelFacts } from './candidate-cli-source-channels.js'
import { paper2AgentRole, paper2AgentSource, reviewedGeneratedMcpEntry } from '../../commands/create/generated-mcp-binding.js'

import { entryInventorySemanticFacts } from './entry-inventory-semantic-evidence.js'
import { BIOCONTEXT_MCP_SOURCE } from '../installer/engine/mcp-source-entrypoints.js'
import { reviewedRwaResultStore } from '../installer/adapters/rwa-result-store-runtime.js'

export const ENTRY_INVENTORY_SCHEMA = 'entry-inventory-v1'
export const ENTRY_INVENTORY_DEMO_SCHEMA = 'entry-inventory-demo-v0.14'

type IntakeComponentType = 'dsh-plugin' | 'skill' | 'mcp' | 'cli'

export interface AdaptEntryInventoryOptions {
  entries?: unknown[]
  repositories?: Set<string>
  includeSemanticFacts?: boolean
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function repoName(value: unknown): string {
  return text(value).replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/$/, '').toLowerCase()
}

function isRepoId(value: string): boolean {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)
}

function isRevision(value: string): boolean {
  return /^[a-f0-9]{40}$/.test(value)
}

function isSha256(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value)
}

function safeSubpath(value: string): string | null {
  if (value === '.' || value === '') return '.'
  if (value.includes('\\') || /[\0\r\n]/.test(value) || value.startsWith('/')) return null
  if (value.split('/').some(segment => segment === '' || segment === '.' || segment === '..' || segment.includes(':'))) return null
  return value
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(item => item !== ''))].sort()
}

export function isEntryInventoryV1(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false
  const value = raw as Record<string, unknown>
  return (value.schema_version === ENTRY_INVENTORY_SCHEMA || value.schema_version === ENTRY_INVENTORY_DEMO_SCHEMA) && Array.isArray(value.entries)
}

function mapKind(raw: string): 'npm' | 'python' | 'remote-mcp' | 'cli' | 'github-source-mcp' | 'dsh-plugin' | 'skill' | null {
  if (raw === 'skill-directory') return 'skill'
  if (raw === 'npm' || raw === 'python' || raw === 'remote-mcp' || raw === 'cli' || raw === 'github-source-mcp' || raw === 'dsh-plugin' || raw === 'skill') return raw
  return null
}

function componentType(entryType: string, kind: string | null): IntakeComponentType | null {
  if (entryType === 'skill' || kind === 'skill') return 'skill'
  if (entryType === 'cli') return 'cli'
  if (entryType === 'dsh-plugin') return 'dsh-plugin'
  if (entryType === 'mcp-tool' || kind === 'npm' || kind === 'python' || kind === 'remote-mcp' || kind === 'github-source-mcp') return 'mcp'
  if (kind === 'cli') return 'cli'
  if (kind === 'dsh-plugin') return 'dsh-plugin'
  return null
}

function groupKey(entry: Record<string, unknown>, kind: string | null): string {
  const installation = object(entry.installation ?? {}, 'installation')
  const groupId = text(installation.group_id)
  if (groupId !== '') return groupId
  const pkg = text(installation.package) || text(entry.name) || 'unknown'
  const version = text(installation.version) || 'unversioned'
  const directory = text(installation.directory || installation.package_directory) || '.'
  return `${kind ?? entry.type}:${pkg}@${version}:${directory}`
}

function envRefs(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return uniqueStrings(value.map(item => text(item)).filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))
}

function entrypointsOf(value: unknown): Array<{ name: string; target: string | null }> {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const rows: Array<{ name: string; target: string | null }> = []
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    const name = text(row.name)
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    const target = text(row.target)
    rows.push({ name, target: target === '' ? null : target })
  }
  return rows.sort((left, right) => left.name.localeCompare(right.name))
}

function missingFrom(installation: Record<string, unknown>, required: string[]): string[] {
  const raw = Array.isArray(installation.missing_fields) ? installation.missing_fields.map(item => text(item)).filter(item => item !== '') : []
  return uniqueStrings([...raw, ...required])
}

function packageLock(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const path = safeSubpath(text(row.path))
  const sha256 = text(row.sha256)
  if (path === null || path === '.' || !isSha256(sha256)) return null
  const lockfileVersion = row.lockfile_version
  const validVersion = lockfileVersion === null
    || (typeof lockfileVersion === 'number' && Number.isSafeInteger(lockfileVersion) && lockfileVersion >= 1)
    || (typeof lockfileVersion === 'string' && /^\d+(?:\.\d+)?$/.test(lockfileVersion))
  if (!validVersion) return null
  return { path, manager: text(row.manager) || null, sha256, lockfile_version: lockfileVersion ?? null }
}

function npmRequirements(value: unknown): Array<{ name: string; requirement: string }> {
  if (!Array.isArray(value)) return []
  const rows: Array<{ name: string; requirement: string }> = []
  for (const item of value) {
    if (typeof item === 'string' && item.trim() !== '') {
      const [name, ...rest] = item.trim().split(/\s+/)
      if (name !== undefined) rows.push({ name, requirement: rest.join(' ') || name })
      continue
    }
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    const name = text(row.name)
    const requirement = text(row.requirement) || name
    if (name !== '') rows.push({ name, requirement })
  }
  return rows
}

function pythonRequirements(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return uniqueStrings(value.map(item => {
    if (typeof item === 'string') return item.trim()
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return ''
    const row = item as Record<string, unknown>
    return text(row.requirement) || text(row.name)
  }))
}

function pythonVersions(value: unknown): Array<{ name: string; version: string }> {
  if (!Array.isArray(value)) return []
  const rows: Array<{ name: string; version: string }> = []
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    const name = text(row.name)
    const version = text(row.version)
    if (name !== '' && version !== '') rows.push({ name, version })
  }
  return rows
}

function wheelsOf(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  const rows: Array<Record<string, unknown>> = []
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    try {
      const url = new URL(text(row.url))
      if (url.protocol !== 'https:' || url.hostname !== 'files.pythonhosted.org' || url.username !== '' || url.password !== '') continue
      const sha256 = text(row.sha256)
      const filename = text(row.filename)
      const pythonTag = text(row.python_tag)
      const abiTag = text(row.abi_tag)
      const platform = text(row.platform)
      if (!isSha256(sha256) || filename === '' || pythonTag === '' || abiTag === '' || platform === '') continue
      rows.push({ url: url.toString(), sha256, filename, python_tag: pythonTag, abi_tag: abiTag, platform })
    } catch {
      continue
    }
  }
  return rows
}

function platformArtifacts(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  const rows: Array<Record<string, unknown>> = []
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    try {
      const url = new URL(text(row.url))
      if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') continue
      const sha256 = text(row.sha256)
      const platform = text(row.platform)
      if (!isSha256(sha256) || platform === '') continue
      const artifact: Record<string, unknown> = { platform, url: url.toString(), sha256 }
      const entrypoint = text(row.entrypoint)
      if (entrypoint !== '' && safeSubpath(entrypoint) !== null) artifact.entrypoint = entrypoint
      rows.push(artifact)
    } catch {
      continue
    }
  }
  return rows
}

function integritySha512(value: unknown): string | null {
  const raw = text(value)
  return /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(raw) ? raw : null
}

function qaOutcomeOf(installation: Record<string, unknown>, linux?: Record<string, unknown>): string {
  const declared = text(installation.qa_outcome)
  if (declared === 'registry_ok' || declared === 'source_ok' || declared === 'configure' || declared === 'failed') return declared
  const env = envRefs(installation.environment_variable_refs)
  const status = text(linux?.status)
  const path = text(linux?.install_path)
  if (status !== 'passed') return status === 'failed' ? 'failed' : ''
  if (env.length > 0) return 'configure'
  if (path === 'source' || text(linux?.check_kind) === 'source-material-check') return 'source_ok'
  if (path === 'registry' || text(linux?.check_kind) === 'package-install') return 'registry_ok'
  return ''
}

function sandboxSidecar(installation: Record<string, unknown>): Record<string, unknown> | undefined {
  const linux = (installation.sandbox_preinstall as Record<string, unknown> | undefined)?.linux
    ?? (installation.sandbox_test as Record<string, unknown> | undefined)?.linux
  if (linux === undefined || typeof linux !== 'object' || Array.isArray(linux)) return undefined
  const row = linux as Record<string, unknown>
  const outcome = qaOutcomeOf(installation, row)
  return {
    linux_sandbox: {
      status: text(row.status) || null,
      check_kind: text(row.check_kind) || null,
      failure_class: text(row.failure_class) || null,
      environment_id: text(row.environment_id) || null,
      install_path: text(row.install_path) || null,
      qa_outcome: outcome || null,
      landed_package: text(installation.package) || null,
      landed_version: text(installation.version) || null,
      landed_revision: text(installation.revision) || text((installation.source_install as Record<string, unknown> | undefined)?.revision) || null,
    },
  }
}

function buildInstallFacts(
  kind: 'npm' | 'python' | 'remote-mcp' | 'cli' | 'github-source-mcp' | 'dsh-plugin',
  installation: Record<string, unknown>,
  source: Record<string, unknown>,
  repository: string,
): Record<string, unknown> {
  const pkg = text(installation.package) || null
  const version = text(installation.version) || null
  const entries = entrypointsOf(installation.entrypoints)
  const env = envRefs(installation.environment_variable_refs)
  const sourceUrl = text(installation.source) || text(source.url) || `https://github.com/${repository}`
  const revision = text(installation.revision) || text(source.revision)
  const required: string[] = []

  if (kind === 'npm') {
    const integrity = integritySha512(installation.integrity_sha512 ?? installation.artifact_integrity_sha512)
    const lock = packageLock(installation.package_lock)
    const deps = npmRequirements(installation.dependency_requirements)
    if (pkg === null) required.push('package')
    if (version === null) required.push('version')
    if (entries.length === 0 || entries.some(entry => entry.target === null)) required.push('entrypoints')
    if (integrity === null) required.push('integrity_sha512')
    if (deps.length > 0 && lock === null) required.push('package_lock')
    const missing = missingFrom(installation, required)
    return {
      kind, status: missing.length === 0 ? 'complete' : 'partial', missing_fields: missing,
      ...reviewedCandidateMcpChannelFacts(repository, revision, installation),
      package: pkg, version, entrypoints: entries, integrity_sha512: integrity,
      artifact_url: null, artifact_sha256: null, package_lock: lock,
      dependency_requirements: deps, server_name: text(installation.server_name) || null,
      environment_variable_refs: env,
    }
  }

  if (kind === 'python') {
    const wheels = wheelsOf(installation.wheels)
    const deps = pythonRequirements(installation.dependency_requirements)
    const versions = pythonVersions(installation.dependency_versions)
    if (pkg === null) required.push('package')
    if (version === null) required.push('version')
    if (wheels.length === 0) required.push('wheels')
    if (entries.length === 0 || entries.some(entry => entry.target === null)) required.push('entrypoints')
    if (deps.length > 0 && versions.length !== deps.length) required.push('dependency_versions')
    const missing = missingFrom(installation, required)
    return {
      kind, status: missing.length === 0 ? 'complete' : 'partial', missing_fields: missing,
      ...reviewedCandidateMcpChannelFacts(repository, revision, installation),
      package: pkg, version, entrypoints: entries, wheels,
      dependency_requirements: deps, dependency_versions: versions,
      server_name: text(installation.server_name) || null, environment_variable_refs: env,
    }
  }

  if (kind === 'remote-mcp') {
    const url = text(installation.endpoint_url) || text(installation.url) || null
    const serverName = text(installation.server_name) || null
    if (url === null) required.push('url')
    if (serverName === null) required.push('server_name')
    const missing = missingFrom(installation, required)
    return { kind, status: missing.length === 0 ? 'complete' : 'partial', missing_fields: missing, url, server_name: serverName, environment_variable_refs: env }
  }

  if (kind === 'cli') {
    const distributionKind = text(installation.distribution_kind) || (text(installation.kind) === 'npm' ? 'npm' : text(installation.kind) === 'python' ? 'pypi' : /cargo/i.test(text(installation.environment_id)) ? 'cargo' : 'source')
    const entry = entries[0] ?? null
    const artifacts = platformArtifacts(installation.platform_artifacts)
    if (version === null) required.push('version')
    if (entry === null || entry.target === null) required.push('entrypoint')
    if (artifacts.length === 0) required.push('platform_artifacts')
    const missing = missingFrom(installation, required)
    return {
      kind, status: missing.length === 0 ? 'complete' : 'partial', missing_fields: missing,
      ...reviewedCandidateCliChannelFacts(repository, revision, installation),
      distribution_kind: distributionKind, distribution: pkg,
      version, source: sourceUrl, revision,
      entrypoint: entry, platform_artifacts: artifacts,
      dependency_requirements: pythonRequirements(installation.dependency_requirements),
    }
  }

  if (kind === 'dsh-plugin') {
    const missing = missingFrom(installation, [])
    return {
      kind, status: missing.length === 0 ? 'complete' : 'partial', missing_fields: missing,
      source: sourceUrl, revision, entrypoints: entries,
    }
  }

  const missing = missingFrom(installation, ['install_distribution'])
  return {
    kind, status: 'partial', missing_fields: missing.length === 0 ? ['install_distribution'] : missing,
    source: sourceUrl, revision, entrypoints: entries, environment_variable_refs: env,
  }
}

function sourceSubmission(
  type: IntakeComponentType,
  kind: 'npm' | 'python' | 'remote-mcp' | 'cli' | 'github-source-mcp' | 'dsh-plugin' | 'skill',
  installation: Record<string, unknown>,
  source: Record<string, unknown>,
  repository: string,
  selection: string | null,
): Record<string, unknown> | undefined {
  const repoUrl = `https://github.com/${repository}`
  const pkg = text(installation.package)
  if (type === 'skill') {
    return { kind: 'skill', source: repoUrl, ...(selection === null || selection === '.' ? {} : { selection }) }
  }
  if (type === 'dsh-plugin') {
    return { kind: 'dsh-plugin', source: repoUrl, ...(selection === null || selection === '.' ? {} : { selection }) }
  }
  if (type === 'cli') {
    const linux = (installation.sandbox_preinstall as Record<string, unknown> | undefined)?.linux as Record<string, unknown> | undefined
    const outcome = qaOutcomeOf(installation, linux)
    const revision = text(installation.revision) || text((installation.source_install as Record<string, unknown> | undefined)?.revision) || text(source.revision)
    const directory = text(installation.directory || installation.package_directory || (installation.source_install as Record<string, unknown> | undefined)?.directory) || '.'
    // Missing package versions cannot select a registry artifact. Preserve the
    // observed source directory and immutable revision for inspect-only resolution.
    if ((outcome === 'source_ok' || text(installation.version) === '') && /^[a-f0-9]{40}$/.test(revision)) {
      return { kind: 'cli', source: `github:${repository}${directory === '.' ? '' : `?path=${encodeURIComponent(directory)}`}#${revision}`, ...(selection === null ? {} : { selection }) }
    }
    const distribution = text(installation.distribution_kind)
    const sourceValue = pkg !== '' && (kind === 'npm' || distribution === 'npm-cli') ? `npm:${pkg}`
      : pkg !== '' && (kind === 'python' || ['python-cli', 'pypi', 'python'].includes(distribution)) ? `pypi:${pkg}`
      : `github:${repository}${directory === '.' ? '' : `?path=${encodeURIComponent(directory)}`}#${revision}`
    return { kind: 'cli', source: sourceValue, ...(selection === null ? {} : { selection }) }
  }
  const linux = (installation.sandbox_preinstall as Record<string, unknown> | undefined)?.linux as Record<string, unknown> | undefined
  const outcome = qaOutcomeOf(installation, linux)
  const revision = text(installation.revision) || text((installation.source_install as Record<string, unknown> | undefined)?.revision) || text(source.revision)
  const directory = text(installation.directory || installation.package_directory || (installation.source_install as Record<string, unknown> | undefined)?.directory)
  const githubSource = revision !== '' && /^[a-f0-9]{40}$/.test(revision)
    ? `github:${repository}${directory !== '' && directory !== '.' ? `?path=${encodeURIComponent(directory)}` : ''}#${revision}`
    : ''
  if (kind === 'npm') {
    if (outcome === 'source_ok' && githubSource !== '') return { kind: 'npm-mcp', source: githubSource, ...(selection === null ? {} : { selection }) }
    return { kind: 'npm-mcp', source: pkg === '' ? `npm:${text(installation.package) || 'unknown'}` : `npm:${pkg}`, ...(selection === null ? {} : { selection }) }
  }
  if (kind === 'python') {
    if (outcome === 'source_ok' && githubSource !== '') return { kind: 'python-mcp', source: githubSource, ...(selection === null ? {} : { selection }) }
    return { kind: 'python-mcp', source: pkg === '' ? 'pypi:unknown' : `pypi:${pkg}`, ...(selection === null ? {} : { selection }) }
  }
  if (kind === 'remote-mcp') {
    const url = text(installation.endpoint_url) || text(installation.url)
    if (url === '') return undefined
    return { kind: 'remote-mcp', source: url, ...(selection === null ? {} : { selection }) }
  }
  return undefined
}

function securityReviewInputs(evidence: string[], revision: string, type: IntakeComponentType, tools: string[]): Record<string, unknown> {
  return {
    schema_version: 1,
    assessment_status: 'not-assessed',
    source: { repository_revision: revision, component_evidence: evidence, package_fingerprint: null },
    distribution: null,
    runtime_declarations: { environment_variable_refs: [], network_endpoints: [] },
    tool_interface: type === 'mcp' ? { tools: tools.map(name => ({ name })) } : null,
    missing_evidence: ['source.package_fingerprint'],
  }
}

function componentId(type: IntakeComponentType, kind: string, selection: string | null, pkg: string, directory: string): string {
  const slug = selection ?? (pkg !== '' ? pkg : directory !== '.' ? directory : 'component')
  if (type === 'mcp') return `mcp:${kind}:${slug}`
  if (type === 'cli') return `cli:${slug}`
  if (type === 'skill') return `skill:${slug}`
  return `dsh-plugin:${slug}`
}

function pluginPackageName(installation: Record<string, unknown>, name: string): string {
  const pkg = text(installation.package)
  if (pkg !== '') return pkg
  const entry = entrypointsOf(installation.entrypoints)[0]
  return entry?.name || name
}

function pluginPatchPath(evidence: string[], directory: string): string | undefined {
  const declared = evidence.find(item => /(^|\/)cordis\.patch\.yml$/i.test(item))
  const expected = directory === '' || directory === '.' ? 'cordis.patch.yml' : `${directory}/cordis.patch.yml`
  const raw = declared ?? (evidence.some(item => /(^|\/)package\.json$/i.test(item)) ? expected : '')
  const path = raw === '' ? null : safeSubpath(raw)
  return path === null || path === '.' ? undefined : path
}

function selectionOf(type: IntakeComponentType, installation: Record<string, unknown>, locator: Record<string, unknown>, name: string): string | null {
  const directory = safeSubpath(text(installation.directory || installation.package_directory || locator.definition_file))
  const pkg = text(installation.package)
  const server = text(installation.server_name)
  if (type === 'skill') {
    if (directory === null || directory === '.' ) {
      const file = text(locator.definition_file)
      if (file.toLowerCase() === 'skill.md' || file === '') return null
      const parent = file.replace(/\/?SKILL\.md$/i, '')
      return parent === '' ? null : safeSubpath(parent)
    }
    return directory === '.' ? null : directory
  }
  if (type === 'dsh-plugin') return directory === null || directory === '.' ? null : directory
  if (type === 'cli') {
    const entrypoints = entrypointsOf(installation.entrypoints)
    return (name !== '' && text(locator.definition_symbol) === name ? name : '') || entrypoints.find(entry => entry.name === name)?.name || (entrypoints.length === 1 ? entrypoints[0]!.name : name) || pkg || (directory !== null && directory !== '.' ? directory : null)
  }
  return server || pkg || name || (directory !== null && directory !== '.' ? directory : null)
}

export function adaptEntryInventoryV1(raw: unknown, options: AdaptEntryInventoryOptions = {}): Record<string, unknown> {
  const inventory = object(raw, 'entry inventory')
  if (!isEntryInventoryV1(inventory)) throw new Error('inventory must be a supported Entry inventory with entries[]')
  const snapshot = inventory.snapshot === undefined ? {} : object(inventory.snapshot, 'entry inventory.snapshot')
  const scannedOn = text(snapshot.source_scanned_on) || '2026-09-16'
  const selected = options.entries ?? (Array.isArray(inventory.entries) ? inventory.entries : [])
  const repoFilter = options.repositories

  const grouped = new Map<string, { repository: string; revision: string; type: IntakeComponentType; kind: 'npm' | 'python' | 'remote-mcp' | 'cli' | 'github-source-mcp' | 'dsh-plugin' | 'skill'; entries: Record<string, unknown>[] }>()
  for (const [index, value] of selected.entries()) {
    const entry = object(value, `entries[${index}]`)
    const source = object(entry.source ?? {}, `entries[${index}].source`)
    const repository = repoName(source.repository || source.url)
    if (!isRepoId(repository) || (repoFilter !== undefined && !repoFilter.has(repository))) continue
    const revision = text(source.revision)
    if (!isRevision(revision)) continue
    const installation = object(entry.installation ?? {}, `entries[${index}].installation`)
    const kind = mapKind(text(installation.kind) || text(entry.type))
    const type = componentType(text(entry.type), kind)
    if (type === null || kind === null) continue
    const key = `${repository}\0${type}\0${groupKey(entry, kind)}`
    const current = grouped.get(key)
    if (current === undefined) grouped.set(key, { repository, revision, type, kind, entries: [entry] })
    else current.entries.push(entry)
  }

  const repositories = new Map<string, Record<string, unknown>>()
  const candidateKeys = new Set<string>()
  let identified = 0
  let submissions = 0
  let installFactsCount = 0
  let securityCount = 0

  // Keep established IDs for unambiguous commands. A shared bin name is not
  // an implementation identity: npm wrappers, Python packages and initializers
  // in one repository must retain their own source and verification evidence.
  const cliIdentities = new Map<string, Set<string>>()
  for (const group of grouped.values()) {
    if (group.type !== 'cli') continue
    const entry = group.entries[0]!
    const installation = object(entry.installation ?? {}, 'installation')
    const selection = selectionOf('cli', installation, object(entry.locator ?? {}, 'locator'), text(entry.name))
    const key = `${group.repository}\0${selection}`
    const identities = cliIdentities.get(key) ?? new Set<string>()
    identities.add(groupKey(entry, group.kind))
    cliIdentities.set(key, identities)
  }

  for (const group of [...grouped.values()].sort((left, right) => left.repository.localeCompare(right.repository) || left.type.localeCompare(right.type))) {
    const representative = group.entries[0]!
    let installation = object(representative.installation ?? {}, 'installation')
    const generatedBindings = group.entries.map(reviewedGeneratedMcpEntry)
    if (generatedBindings.some(Boolean) && generatedBindings.some(value => value === undefined)) throw new Error('Generated MCP group contains inconsistent source/installation bindings')
    const generatedBinding = generatedBindings[0]
    const source = object(representative.source ?? {}, 'source')
    const locator = object(representative.locator ?? {}, 'locator')
    const name = text(representative.name)
    const selection = selectionOf(group.type, installation, locator, name)
    if (group.type === 'cli') {
      const details = object(representative.details ?? {}, 'CLI details')
      const declared = text(object(details.entrypoint ?? {}, 'CLI declared entrypoint').declaration)
      const selected = entrypointsOf(installation.entrypoints).find(entry => entry.name === selection)
        ?? (selection !== null && text(locator.definition_symbol) === selection && declared !== '' ? { name: selection, target: declared } : undefined)
      installation = { ...installation, entrypoints: selected === undefined ? [] : [selected] }
    }
    const evidence = uniqueStrings([
      text(locator.definition_file),
      ...group.entries.map(entry => text(object(entry.locator ?? {}, 'locator').definition_file)),
      ...(generatedBinding === undefined ? [text(installation.manifest)] : []),
    ]).map(item => item === '.' ? 'README.md' : item)
    const safeEvidence = evidence.length === 0 ? [group.type === 'skill' ? 'SKILL.md' : 'README.md'] : evidence
    const tools = uniqueStrings(group.entries.map(entry => text(entry.name)))
    const directory = text(installation.directory || installation.package_directory) || '.'
    const ambiguousCli = group.type === 'cli' && (cliIdentities.get(`${group.repository}\0${selection}`)?.size ?? 0) > 1
    let id = ambiguousCli ? `cli:${directory}:${text(installation.package)}:${selection}` : componentId(group.type, group.kind, selection, text(installation.package), directory)
    // 数据：已发布WSO2固定版本及原始稳定ID；算法：保留其历史pypi组件身份，避免Python安装路线改变产品/QA身份。
    if (group.repository === 'wso2/fhir-mcp-server' && group.revision === '5bdbeebaad55c144a218a8515d6ae6bac7f1588f'
      && group.type === 'mcp' && group.kind === 'python' && selection === 'fhir-mcp-server'
      && text(installation.package) === 'fhir-mcp-server' && group.entries.every(entry =>
        text(entry.stable_id) === `entry:wso2/fhir-mcp-server:mcp:pypi:fhir-mcp-server:${text(entry.name)}`
        && text(object(entry.installation, 'installation').group_id) === 'install:wso2/fhir-mcp-server:mcp:pypi:fhir-mcp-server')) {
      id = 'mcp:pypi:fhir-mcp-server'
    }
    const reviewedToolUniverse = group.repository === 'mims-harvard/tooluniverse' && group.type === 'mcp'
      && id === 'mcp:python:tooluniverse' && group.revision === '80b9a9331bdb336319c7c69f365e892aec342691'
      && tools.length === 2653 && group.entries.length === tools.length
    const componentEvidence = reviewedToolUniverse ? ['pyproject.toml'] : safeEvidence
    // Data: per-Tool source records. Algorithm: retain descriptions, schemas and
    // definition evidence for generic Providers as well as specialized ones.
    // This preserves source facts only and never grants installation trust.
    const sourceToolByName = new Map(group.entries.map(entry => [text(entry.name), entry]))
    const toolUniverseDigest = reviewedToolUniverse
      ? `sha256:${createHash('sha256').update(JSON.stringify(group.entries.map(entry => ({ name: text(entry.name), description: text(entry.description), locator: text(object(entry.locator ?? {}, 'locator').definition_file) })).sort((left, right) => left.name.localeCompare(right.name)))).digest('hex')}`
      : undefined
    let effectiveSelection = selection
    // 数据：两条已发布共享函数的稳定ID和定义位置；算法：保留其原pypi组件及空选择器，不让宿主适配改变工具身份。
    if (group.type === 'mcp' && group.kind === 'python'
      && reviewedRwaResultStore(group.repository, group.revision, text(installation.package), text(installation.version), directory)
      && group.entries.every(entry => ['get_stored_results', 'export_stored_bibliography'].includes(text(entry.name))
        && text(entry.stable_id) === `entry:Intersect-Collaborations-LLC/research-workflow-assistant:mcp:pypi:research-workflow-assistant:${text(entry.name)}`
        && text(object(entry.installation, 'installation').group_id) === 'install:Intersect-Collaborations-LLC/research-workflow-assistant:mcp:pypi:research-workflow-assistant'
        && text(object(entry.locator ?? {}, 'locator').definition_file) === 'mcp-servers/_shared/src/rwa_result_store/__init__.py'
        && text(object(entry.locator ?? {}, 'locator').definition_symbol) === text(entry.name))) {
      id = 'mcp:pypi:research-workflow-assistant'
      effectiveSelection = null
    }
    // 数据：该固定BioContext原始稳定ID与安装组；算法：保留已发布的pypi组件身份及空选择器，避免重新投影改变QA身份。
    if (group.repository === BIOCONTEXT_MCP_SOURCE.repository && group.revision === BIOCONTEXT_MCP_SOURCE.revision
      && group.type === 'mcp' && group.kind === 'python' && selection === BIOCONTEXT_MCP_SOURCE.packageName
      && text(installation.package) === BIOCONTEXT_MCP_SOURCE.packageName && tools.length === 1 && tools[0] === 'get_string_network_image'
      && group.entries.every(entry => text(entry.stable_id) === `entry:${BIOCONTEXT_MCP_SOURCE.repository}:mcp:pypi:biocontext_kb:get_string_network_image`
        && text(object(entry.installation, 'installation').group_id) === `install:${BIOCONTEXT_MCP_SOURCE.repository}:mcp:pypi:biocontext_kb`)) {
      id = 'mcp:pypi:biocontext_kb'
      effectiveSelection = null
    }
    // 数据：已发布Oath固定npm制品与唯一bin；算法：保留原仓库大小写及bin选择器，避免同一安装重投影漂移身份。
    const reviewedOath = group.repository === 'oath-md/oathmcp' && group.revision === '84640c5bbd11b9b8b73eafa1883e1814a26b8e5f'
      && group.type === 'mcp' && group.kind === 'npm' && text(installation.package) === '@oath-md/oath-mcp' && text(installation.version) === '0.2.1'
      && text(installation.artifact_integrity_sha512) === 'sha512-LDg1bs+G45oxsko5Kk7OnNbosnHd4kF3wL7yyjVaAhyirvKBytLR+Wor986awyXSoUFFaYSpf5mauGJ+p8kHCw=='
      && entrypointsOf(installation.entrypoints).length === 1 && entrypointsOf(installation.entrypoints)[0]!.name === 'oath-mcp'
      && entrypointsOf(installation.entrypoints)[0]!.target === 'dist/server/stdio.js'
      && group.entries.every(entry => text(entry.stable_id) === `entry:OATH-md/OathMCP:mcp:npm:@oath-md/oath-mcp:${text(entry.name)}`
        && text(object(entry.installation, 'installation').group_id) === 'install:OATH-md/OathMCP:mcp:npm:@oath-md/oath-mcp')
    if (reviewedOath) { id = 'mcp:npm:@oath-md/oath-mcp'; effectiveSelection = 'oath-mcp' }
    let serverName = text(installation.server_name) || (group.kind === 'remote-mcp' ? selection ?? '' : '')
    if (group.kind === 'remote-mcp' && (serverName === '' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(serverName))) {
      serverName = 'remote'
      effectiveSelection = 'remote'
    }
    let submission = sourceSubmission(group.type, group.kind, installation, source, group.repository, effectiveSelection)
    if (generatedBinding !== undefined) submission = { kind: 'python-mcp', source: paper2AgentSource, selection: effectiveSelection }
    if (submission !== undefined) {
      const kind = text(submission.kind)
      const sourceValue = text(submission.source).toLowerCase()
      let selectionValue = typeof submission.selection === 'string' ? submission.selection : null
      let candidateKey = JSON.stringify([kind, sourceValue, selectionValue])
      if (candidateKeys.has(candidateKey)) {
        selectionValue = `${selectionValue ?? text(installation.package) ?? 'component'}@${group.repository}`
        submission = { ...submission, selection: selectionValue }
        if (group.type !== 'skill' && group.type !== 'dsh-plugin') effectiveSelection = selectionValue
        candidateKey = JSON.stringify([kind, sourceValue, selectionValue])
      }
      candidateKeys.add(candidateKey)
    }
    const pluginName = group.type === 'dsh-plugin' ? pluginPackageName(installation, name) : ''
    const pluginPatch = group.type === 'dsh-plugin'
      ? pluginPatchPath(safeEvidence, text(installation.directory || installation.package_directory) || '.')
      : undefined
    const component: Record<string, unknown> = {
      component_id: id,
      type: group.type,
      confidence: 'distribution-confirmed',
      // Each Tool carries its own definition file below. Repeating every
      // provider file on every Tool would make the product index enormous.
      evidence: componentEvidence,
      selection: effectiveSelection,
      ...(serverName === '' ? {} : { server_name: serverName }),
      ...(group.type === 'cli' && selection !== null ? { entrypoint_name: selection } : {}),
      ...(group.type === 'dsh-plugin' ? {
        ...(pluginName === '' ? {} : { package_name: pluginName }),
        ...(pluginPatch === undefined ? {} : { patch_path: pluginPatch }),
      } : {}),
      ...(group.type === 'mcp' ? {
        distribution: text(installation.package) || null,
        distribution_kind: group.kind === 'npm' ? 'npm-mcp' : group.kind === 'python' ? 'python-mcp' : null,
        tool_inventory: {
          tool_names: tools,
          observed_tool_count: tools.length,
          status: 'observed',
          inventory_mode: reviewedToolUniverse ? 'specialized' : 'generic',
          ...(reviewedToolUniverse ? { source_adapter: 'tooluniverse-structured-config-v1', source_digest: toolUniverseDigest } : {}),
          tools: tools.map(tool => {
            const sourceEntry = sourceToolByName.get(tool)
            const locator = sourceEntry === undefined ? '' : text(object(sourceEntry.locator ?? {}, 'locator').definition_file)
            const toolInterface = sourceEntry === undefined ? {} : object(sourceEntry.interface ?? {}, 'Tool interface')
            const input = object(toolInterface.input ?? {}, 'Tool input')
            const output = object(toolInterface.output ?? {}, 'Tool output')
            return {
              name: tool,
              description: sourceEntry === undefined ? null : text(sourceEntry.description).replace(/\s+/g, ' ') || null,
              evidence: locator === '' ? [] : [locator],
              input_schema: input.schema ?? null,
              output_schema: output.schema ?? null,
            }
          }),
        },
      } : {}),
      ...(group.type === 'skill' ? {
        global_primary_source: true,
        global_skill_entity_id: `skill:${group.repository}:${selection ?? '.'}`,
      } : {}),
      ...(submission === undefined ? {} : { source_submission: submission }),
      security_review_inputs: securityReviewInputs(componentEvidence, group.revision, group.type, tools),
      diagnostics: sandboxSidecar(installation) ?? null,
    }
    if (options.includeSemanticFacts) {
      component.facts = entryInventorySemanticFacts(group.entries, group.repository, group.revision)
      if (text(representative.description) !== '') component.description = text(representative.description)
      const license = object(representative.license ?? {}, 'license')
      if (text(license.expression) !== '') component.license = text(license.expression)
      if (group.type === 'mcp') {
        const inventory = component.tool_inventory as Record<string, unknown>
        inventory.tools = (inventory.tools as Record<string, unknown>[]).map(tool => {
          const sourceEntry = group.entries.find(e => text(e.name) === tool.name)
          if (!sourceEntry) return tool
          const contract = object(sourceEntry.interface ?? {}, 'interface')
          const input = object(contract.input ?? {}, 'interface.input')
          const output = object(contract.output ?? {}, 'interface.output')
          return { ...tool, description: text(sourceEntry.description) || null, facts: entryInventorySemanticFacts([sourceEntry], group.repository, group.revision),
            ...(input.schema && typeof input.schema === 'object' ? { input_schema: input.schema } : {}),
            ...(output.schema && typeof output.schema === 'object' ? { output_schema: output.schema } : {}) }
        })
      }
    }
    if (group.type !== 'skill') {
      const factsKind = group.type === 'cli' ? 'cli' : group.type === 'dsh-plugin' ? 'dsh-plugin' : group.kind === 'skill' ? 'github-source-mcp' : group.kind
      component.install_facts = buildInstallFacts(factsKind, installation, source, group.repository)
      if (generatedBinding !== undefined) Object.assign(component.install_facts as Record<string, unknown>, {
        package: installation.package, version: installation.version, execution_role: structuredClone(paper2AgentRole),
      })
      else if (group.repository === 'scverse/scanpy' && group.entries.some(entry => String(entry.stable_id).startsWith('entry:scverse/scanpy:generated:paper2agent-scanpy:')))
        Object.assign(component.install_facts as Record<string, unknown>, { execution_role: { kind: 'unbound-paper2agent-scanpy' } })
    }
    const repo = repositories.get(group.repository) ?? {
      repository: group.repository,
      source: `https://github.com/${group.repository}`,
      revision: group.revision,
      scan_status: 'complete',
      screening_decision: 'pass',
      scope: 'repository',
      description: '',
      source_quality: { stars: 0 },
      domain_categories: [],
      components: { 'dsh-plugin': [], skill: [], mcp: [], cli: [] },
      unresolved_types: [],
    }
    if (reviewedOath) { repo.repository = 'OATH-md/OathMCP'; repo.source = 'https://github.com/OATH-md/OathMCP' }
    // Data: explicit generated-artifact evidence. Algorithm: selected-tool
    // verification does not imply a complete upstream scan or a screening Pass.
    const generatedTools = group.entries.some(entry => Array.isArray(entry.evidence)
      && entry.evidence.some(value => value !== null && typeof value === 'object' && !Array.isArray(value)
        && (value as Record<string, unknown>).kind === 'generated-mcp-provenance'))
    if (generatedTools) {
      repo.scan_status = 'partial'
      repo.screening_decision = 'review'
      repo.partial_reasons = ['Only selected generated MCP tools were reviewed; this is not a complete upstream repository scan.']
    }
    const components = repo.components as Record<IntakeComponentType, Record<string, unknown>[]>
    const existing = components[group.type].find(item => item.component_id === id)
    if (existing === undefined) {
      components[group.type].push(component)
      identified += 1
      securityCount += 1
      if (submission !== undefined) submissions += 1
      if (component.install_facts !== undefined) installFactsCount += 1
    } else if (group.type === 'cli' && JSON.stringify(existing.install_facts) !== JSON.stringify(component.install_facts)) {
      throw new Error(`Conflicting CLI implementation identity: ${group.repository}:${id}`)
    }
    repositories.set(group.repository, repo)
  }

  const repositoryRows = [...repositories.values()].sort((left, right) => String(left.repository).localeCompare(String(right.repository)))
  const byType = {
    'dsh-plugin': { unresolved_repositories: 0 },
    skill: { unresolved_repositories: 0 },
    mcp: { unresolved_repositories: 0 },
    cli: { unresolved_repositories: 0 },
  }
  return {
    _locked: false,
    schema_version: 8,
    artifact: 'dsh-med-component-inventory',
    scanned_on: scannedOn,
    screening: snapshot.screening ?? { branch: 'automation/dsh-med-catalog-input', commit: text((snapshot.screening as Record<string, unknown> | undefined)?.commit) || 'entry-inventory-v1', rule_version: 'entry-inventory-v1', screened_at: scannedOn },
    counts: {
      eligible_repository_count: repositoryRows.length,
      catalog_entity_count: identified,
      source_submission_count: submissions,
      complete_repository_scans: repositoryRows.filter(row => row.scan_status === 'complete').length,
      partial_repository_scans: repositoryRows.filter(row => row.scan_status === 'partial').length,
      by_type: byType,
      install_facts: { component_count: installFactsCount },
      security_review_inputs: { component_count: securityCount, not_assessed_count: securityCount },
    },
    repositories: repositoryRows,
  }
}
