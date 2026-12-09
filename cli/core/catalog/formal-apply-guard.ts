// LOCKED: false

import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import type { CatalogUnitEntry } from './entry-index.js'
import { catalogLocatorKey } from './catalog-locator.js'
import { BIOCONTEXT_MCP_SOURCE, reviewedBioContextMcpToolName, TOGO_MCP_SOURCE, reviewedTogoMcpToolName } from '../installer/engine/mcp-source-entrypoints.js'
import { generatedMcpPlanIssue, reviewedGeneratedMcpEntry } from '../../commands/create/generated-mcp-binding.js'
import { TU_CONNECTED_SOURCE, verifiedTuConnectedAlias } from '../installer/adapters/tooluniverse-connected-runtime.js'

/** Directories the 96 / incremental Formal pipeline must never write. Downstream already has Entry-grain Formal and standardization. */
export const FORMAL_APPLY_FORBIDDEN_RELATIVE = [
  'domain_resources/semantics',
  'dist/indexes/search-index.json',
  'domain_resources/install/patches',
  'data/standardization',
  'data/entries',
  'data/search-index.json',
  'data/taxonomy',
  'data/sources',
] as const

/** Reuse a Formal catalog row only when the install specifier is identical. Same-repo fallback collapses distinct packages. */
export function existingCatalogBySpecifier<T extends { type?: string; install: { specifier: string } }>(
  catalog: readonly T[],
  specifier: string,
  type?: string,
): T | undefined {
  const matches = catalog.filter(entry => (type === undefined || entry.type === type) && catalogLocatorKey(entry.install.specifier) === catalogLocatorKey(specifier))
  return matches.length === 1 ? matches[0] : undefined
}

/** Data: existing target and current Inventory identity. Algorithm: allow reuse only for the same source revision and install target. */
export function sameFormalCatalogIdentity(
  existing: { type: string; source: { repository: string; revision: string }; install: { specifier: string } },
  expected: { type: string; repository: string; revision: string; specifier: string },
): boolean {
  return existing.type === expected.type
    && existing.source.repository.toLowerCase() === expected.repository.toLowerCase()
    && existing.source.revision === expected.revision
    && catalogLocatorKey(existing.install.specifier) === catalogLocatorKey(expected.specifier)
}

/** Data: one Inventory Entry identity and type. Algorithm: reserve special verification only for ToolUniverse MCP tools. */
export function isToolUniverseMcpInventoryEntry(type: string, stableId: string): boolean {
  return (type === 'mcp-tool' || type === 'mcp')
    && /^entry:mims-harvard\/tooluniverse:mcp:/i.test(stableId)
}

export type FormalQaEvidence = {
  status?: string
  qa_outcome?: string
  sourceRevision?: string
  specifier?: string
  tools?: string[]
  toolExposure?: { state?: string } | null
  toolVerification?: string
  exposedName?: string
  toolNameResolution?: { inventoryName: string; exposedName: string; evidence: string[] } | null
  plan?: { type?: string; revision?: string; resolvedSource?: string; details?: Record<string, unknown> }
  landed?: { revision?: string }
}

/** 数据：实际 QA 成功的 MCP 计划；算法：保存启动参数原顺序及重复项，拒绝非字符串或多行参数。 */
export function formalMcpArguments(qa: FormalQaEvidence): string[] {
  const args = qa.plan?.details?.args ?? []
  if (!Array.isArray(args) || args.length > 128 || args.some(value => typeof value !== 'string' || /[\0\r\n]/.test(value))) {
    throw new Error('QA MCP arguments are invalid')
  }
  return [...args] as string[]
}

/** 数据：逐条 QA 和固定来源；算法：匹配真实工具名，或核对已审来源专用映射及源码摘要。 */
export function verifiedFormalMcpToolName(qa: FormalQaEvidence, expected: { repository: string; revision: string; toolName: string }): string | undefined {
  if (qa.tools?.includes(expected.toolName)) return expected.toolName
  const repository = expected.repository.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').toLowerCase()
  const details = qa.plan?.details
  const proof = qa.toolNameResolution
  if (repository === TU_CONNECTED_SOURCE.repository && expected.revision === TU_CONNECTED_SOURCE.revision
    && proof?.inventoryName === expected.toolName && proof.exposedName === qa.exposedName && qa.tools?.includes(proof.exposedName)) {
    return verifiedTuConnectedAlias({ ...details, revision: expected.revision }, expected.toolName, proof.exposedName, proof.evidence)
  }
  if (repository === BIOCONTEXT_MCP_SOURCE.repository) {
    const alias = reviewedBioContextMcpToolName(expected.toolName)
    if (expected.revision !== BIOCONTEXT_MCP_SOURCE.revision || details?.providerKind !== 'github-pypi'
      || details.repository !== `https://github.com/${repository}` || details.revision !== expected.revision
      || details.packageName !== BIOCONTEXT_MCP_SOURCE.packageName || details.version !== BIOCONTEXT_MCP_SOURCE.version
      || alias === undefined || proof?.inventoryName !== expected.toolName || proof.exposedName !== alias || qa.exposedName !== alias
      || Object.entries(BIOCONTEXT_MCP_SOURCE.files).some(([file, digest]) => !proof.evidence.includes(`${file} sha256:${digest}`))
      || !qa.tools?.includes(alias)) return undefined
    return alias
  }
  const alias = reviewedTogoMcpToolName(expected.toolName)
  if (repository !== TOGO_MCP_SOURCE.repository || expected.revision !== TOGO_MCP_SOURCE.revision
      || details?.providerKind !== 'github-pypi' || details.repository !== `https://github.com/${repository}`
      || details.revision !== expected.revision || details.packageName !== TOGO_MCP_SOURCE.packageName
      || details.version !== TOGO_MCP_SOURCE.version || alias === undefined
      || proof?.inventoryName !== expected.toolName || proof.exposedName !== alias || qa.exposedName !== alias
      || !proof.evidence.includes(`main.py sha256:${TOGO_MCP_SOURCE.mainSha256}`) || !qa.tools?.includes(alias)) return undefined
  return alias
}

/** Data: an Inventory component ID. Algorithm: fold its repository prefix only; preserve case-sensitive paths and executable names. */
export function componentIdentityKey(componentId: string): string {
  const separator = componentId.indexOf(':')
  return separator < 0 ? componentId : componentId.slice(0, separator).toLowerCase() + componentId.slice(separator)
}

/** Data: a requested Entry and its QA receipt. Algorithm: reject success attributed to another type, path, revision or MCP tool. */
export function formalQaEvidenceIssue(
  qa: FormalQaEvidence,
  expected: { type: string; repository: string; revision: string; directory: string; toolName: string; inventoryEntry?: Record<string, unknown> },
): string | undefined {
  if (qa.sourceRevision && qa.sourceRevision !== expected.revision) return 'QA source revision differs from current Inventory revision'
  if (qa.toolExposure != null || qa.toolVerification === 'not-exposed') return 'MCP tool exposure remains unresolved; configuration diagnosis is not Formal evidence'
  if (qa.status !== 'installed' || !['source_ok', 'registry_ok', 'installed'].includes(qa.qa_outcome ?? '')) return 'QA has no successful installation evidence'
  if (qa.plan?.type !== expected.type) return 'QA plan is missing or belongs to another component type'
  const generated = expected.inventoryEntry && reviewedGeneratedMcpEntry(expected.inventoryEntry)
  if (String(expected.inventoryEntry?.stable_id).startsWith('entry:scverse/scanpy:generated:paper2agent-scanpy:') && !generated)
    return 'Generated source/installation binding is missing or changed'
  if (generated) {
    if (expected.type !== 'mcp' || expected.repository.replace(/^https:\/\/github\.com\//, '').toLowerCase() !== generated.scientific_source.repository
      || expected.revision !== generated.scientific_source.revision || expected.toolName !== expected.inventoryEntry!.name
      || qa.sourceRevision !== expected.revision) return 'QA scientific Entry identity differs from the generated binding'
    const issue = generatedMcpPlanIssue(expected.inventoryEntry!, qa.plan)
    if (issue) return issue
  }
  const revision = qa.landed?.revision ?? qa.plan.revision
  if (revision && revision !== (generated ? generated.wrapper_source.revision : expected.revision)) return 'QA installed revision differs from current Inventory revision'
  if (expected.type === 'skill') {
    if (verifiedSkillDirectory(qa.specifier ?? '', expected.repository, expected.revision, expected.directory) === undefined
      || (qa.plan.details?.subpath ?? '.') !== expected.directory) return 'QA installed Skill directory differs from current Inventory directory'
  }
  if (expected.type === 'mcp' && verifiedFormalMcpToolName(qa, expected) === undefined) return 'QA tools/list does not contain the requested MCP tool or a verified fixed-source alias'
  return undefined
}

/** Data: a declared registry dependency and its successful QA receipt. Reuse the identical typed artifact, preserving the caller's discovery repository. */
export function observedRegistryTargetMatches(
  existing: { type: string; install: { specifier: string; integrity?: string; integrities?: Record<string, string> } },
  qa: FormalQaEvidence,
  expected: { type: string; packageName: string; version: string; platform: string },
): boolean {
  const plan = qa.plan
  if (qa.status !== 'installed' || qa.qa_outcome !== 'registry_ok' || plan?.type !== expected.type || existing.type !== expected.type) return false
  if (expected.packageName === '' || plan.details?.packageName !== expected.packageName || plan.details?.version !== expected.version) return false
  if (plan.resolvedSource !== existing.install.specifier || !/^(npm|pypi):/.test(plan.resolvedSource)) return false
  const integrity = plan.details?.integrity
  const reviewed = existing.install.integrity ?? existing.install.integrities?.[expected.platform]
  return typeof integrity === 'string' && integrity !== '' && integrity === reviewed
}

/** Data: a persisted per-Entry QA binding and the reviewed target. Require the same discovery revision, Tool, artifact and checksum on every Intake. */
export function hasVerifiedRegistryBinding(
  entry: Pick<CatalogUnitEntry, 'type' | 'source' | 'name' | 'sourceName' | 'install'>,
  target: { type: string; install: { specifier: string; integrity?: string; integrities?: Record<string, string> } } | undefined,
): boolean {
  const proof = entry.install?.verifiedArtifact
  if (proof === undefined || target === undefined || proof.type !== entry.type || target.type !== entry.type
    || proof.repository.toLowerCase() !== entry.source.repository.toLowerCase() || proof.revision !== entry.source.revision
    || proof.specifier !== target.install.specifier || !/^(npm|pypi):/.test(proof.specifier)
    || (entry.type === 'mcp' && proof.toolName !== (entry.sourceName ?? entry.name))) return false
  return proof.integrity === target.install.integrity || Object.values(target.install.integrities ?? {}).includes(proof.integrity)
}

/** Data: 04's actual Skill directory and 05 QA source. Algorithm: accept only one identical, canonical, fixed-revision path. */
export function verifiedSkillDirectory(
  qaSpecifier: string,
  repository: string,
  revision: string,
  directory: string,
): string | undefined {
  if (directory === '.') {
    const root = /^github:([^?#]+)#([a-f0-9]{40})$/i.exec(qaSpecifier)
    return root !== null && root[1]!.toLowerCase() === repository.toLowerCase() && root[2]!.toLowerCase() === revision.toLowerCase()
      ? directory
      : undefined
  }
  if (directory === '' || directory.startsWith('/') || directory.includes('\\')
    || directory.split('/').some(part => part === '' || part === '.' || part === '..')) return undefined
  const match = /^github:([^?#]+)\?([^#]+)#([a-f0-9]{40})$/i.exec(qaSpecifier)
  if (match === null || match[1]!.toLowerCase() !== repository.toLowerCase() || match[3]!.toLowerCase() !== revision.toLowerCase()) return undefined
  const parameters = new URLSearchParams(match[2]!)
  if (parameters.getAll('path').length !== 1 || [...parameters.keys()].some(key => key !== 'path')) return undefined
  return match[2] === `path=${encodeURIComponent(directory)}` ? directory : undefined
}

/** A newer Skill may take over an occupied catalog identity only after an exact-path install at its fixed revision. */
export function canReplaceSkillRevision(
  oldEntry: { id: string; type: string; source: { repository: string; revision: string }; install: { specifier: string } },
  newEntry: { id: string; type: string; source: { repository: string; revision: string }; install: { specifier: string } },
  qa: { status?: string; qaOutcome?: string; specifier?: string; landedRevision?: string },
  directory: string,
): boolean {
  if (oldEntry.type !== 'skill' || newEntry.type !== 'skill' || oldEntry.id.toLowerCase() !== newEntry.id.toLowerCase()) return false
  if (oldEntry.source.repository.toLowerCase() !== newEntry.source.repository.toLowerCase()
    || oldEntry.source.revision === newEntry.source.revision) return false
  if (qa.status !== 'installed' || qa.qaOutcome !== 'source_ok' || qa.landedRevision !== newEntry.source.revision
    || qa.specifier !== newEntry.install.specifier) return false
  const repository = new URL(newEntry.source.repository).pathname.replace(/^\//, '').replace(/\.git$/, '')
  if (verifiedSkillDirectory(newEntry.install.specifier, repository, newEntry.source.revision, directory) !== directory) return false
  if (verifiedSkillDirectory(oldEntry.install.specifier, repository, oldEntry.source.revision, directory) !== directory) return false
  return /^[a-f0-9]{40}$/.test(oldEntry.source.revision) && /^[a-f0-9]{40}$/.test(newEntry.source.revision)
}

export function isForbiddenFormalApplyPath(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target)).replace(/\\/g, '/')
  if (rel.startsWith('..') || rel === '') return true
  return FORMAL_APPLY_FORBIDDEN_RELATIVE.some(prefix => rel === prefix || rel.startsWith(`${prefix}/`))
}

export async function digestTree(directory: string): Promise<Record<string, string>> {
  const output: Record<string, string> = {}
  const walk = async (dir: string) => {
    const names = await readdir(dir).catch(() => [])
    for (const name of names.sort()) {
      const path = join(dir, name)
      const info = await stat(path)
      if (info.isDirectory()) await walk(path)
      else if (info.isFile()) {
        const bytes = await readFile(path)
        output[path] = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
      }
    }
  }
  await walk(directory)
  return output
}

export function assertDigestsUnchanged(before: Record<string, string>, after: Record<string, string>, label: string): void {
  const missing = Object.keys(before).filter(path => after[path] === undefined)
  if (missing.length > 0) throw new Error(`${label} files were removed: ${missing.slice(0, 8).join(', ')}`)
  const changed = Object.keys(before).filter(path => after[path] !== before[path])
  if (changed.length > 0) throw new Error(`${label} files were rewritten: ${changed.slice(0, 8).join(', ')}`)
}

/** Existing Formal Entries stay byte-identical. Only Candidate Entries in `promoteIds` flip to Formal. */
export function promoteCandidateEntriesOnly<T extends { id: string; trust: 'formal' | 'candidate' }>(
  entries: readonly T[],
  promoteIds: ReadonlySet<string>,
  patch: (entry: T) => T,
): T[] {
  return entries.map(entry => {
    if (entry.trust === 'formal') return entry
    if (!promoteIds.has(entry.id)) return entry
    return patch(entry)
  })
}

export function unchangedEntryIds(before: readonly CatalogUnitEntry[], after: readonly CatalogUnitEntry[], except: ReadonlySet<string>): string[] {
  const afterById = new Map(after.map(entry => [entry.id, entry]))
  const broken: string[] = []
  for (const entry of before) {
    if (except.has(entry.id) && entry.trust !== 'formal') continue
    const next = afterById.get(entry.id)
    if (next === undefined) {
      broken.push(entry.id)
      continue
    }
    if (JSON.stringify(entry) !== JSON.stringify(next)) broken.push(entry.id)
  }
  return broken
}
