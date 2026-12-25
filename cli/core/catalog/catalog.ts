// LOCKED: false

import { assertNoIntakePublication } from './entry-intake-state.js'
import { createHash } from 'node:crypto'
import { BIOCONTEXT_MCP_SOURCE, reviewedBioContextMcpToolName, TOGO_MCP_SOURCE, reviewedTogoMcpToolName } from '../installer/engine/mcp-source-entrypoints.js'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { parse } from 'yaml'
import { readDataText, statDataFile } from '../shared/data-file.js'
import { CATALOG_INDEX_SOURCE, PACKAGE_ROOT, repoPath } from '../shared/paths.js'
import type { BinaryPlatform, CatalogCliArtifact, CatalogEntry, ComponentType, SearchResult } from './marketplace-types.js'
import { stableJson } from '../shared/stable-json.js'
import { isExactPythonVersion } from '../installer/engine/source-fallback.js'
import { catalogInstallTargetKey } from './catalog-locator.js'
import { reviewedBiomcpCatalogVariantPair } from '../installer/adapters/biomcp-analysis-runtime.js'
import { appleHealthClickHousePlatformProblem, isAppleHealthClickHouseDistribution } from '../installer/adapters/apple-health-mcp-runtime.js'

const COMPONENT_TYPES = new Set<ComponentType>(['dsh-plugin', 'skill', 'mcp', 'cli'])
const REVISION = /^[a-f0-9]{40}$/
const PROVIDER_REF = /^(dsh-plugin|skill|mcp|cli):[a-z0-9][a-z0-9._-]{0,127}\/[a-z0-9][a-z0-9._-]{0,127}$/
const GITHUB_REPOSITORY = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/
const GITHUB_SPECIFIER = /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[a-f0-9]{40}$/
const NPM_CLI_SPECIFIER = /^npm:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\?bin=[A-Za-z0-9][A-Za-z0-9._-]*$/
const SMITHERY_SPECIFIER = /^smithery:[A-Za-z0-9@_.-]+(?:\/[A-Za-z0-9@_.-]+)?$/
const NPM_MCP_SPECIFIER = /^npm:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\?bin=[A-Za-z0-9][A-Za-z0-9._-]*$/
const PYPI_MCP_SPECIFIER = /^pypi:[A-Za-z0-9][A-Za-z0-9._-]*@([^?]+)\?entrypoint=[A-Za-z0-9][A-Za-z0-9._-]*(?:&serverName=([A-Za-z0-9][A-Za-z0-9_-]{0,31}))?$/
const PYPI_CLI_SPECIFIER = /^pypi:[A-Za-z0-9][A-Za-z0-9._-]*@([^?]+)\?kind=cli&entrypoint=[A-Za-z0-9][A-Za-z0-9._-]*$/
const GITHUB_RELEASE_CLI_SPECIFIER = /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\?release=v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:&asset=[A-Za-z0-9][A-Za-z0-9._-]*)?(?:&entrypoint=[A-Za-z0-9][A-Za-z0-9._-]*)?$/
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
const PLATFORM = /^(?:win32|linux|darwin)-(?:x64|arm64)$/

/** Data: a PyPI install specifier. Algorithm: validate its fixed version with the installer's Python version rule. */
function isExactPypiSpecifier(specifier: string, type: 'mcp' | 'cli'): boolean {
  const match = (type === 'mcp' ? PYPI_MCP_SPECIFIER : PYPI_CLI_SPECIFIER).exec(specifier)
  return match !== null && isExactPythonVersion(match[1]!)
}

let defaultCatalogFingerprint: string | undefined
let defaultCatalogPromise: Promise<CatalogEntry[]> | undefined

function directRemoteMcpEndpoint(specifier: string): string | undefined {
  if (!specifier.startsWith('mcp+https://')) return undefined
  let endpoint: URL
  try {
    endpoint = new URL(specifier.slice('mcp+'.length))
  } catch {
    return undefined
  }
  if (endpoint.protocol !== 'https:' || endpoint.username !== '' || endpoint.password !== '' || endpoint.search !== '' || endpoint.hash !== '') return undefined
  return endpoint.toString()
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}.${key} is not supported`)
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} must be a non-empty string`)
  return value.trim()
}

function componentType(value: unknown, label: string): ComponentType {
  const result = text(value, label) as ComponentType
  if (!COMPONENT_TYPES.has(result)) throw new Error(`${label} is not a supported component type`)
  return result
}

function safeRepositorySubpath(value: string, label: string): string {
  if (value === '.') return value
  if (value === '' || value.includes('\\') || /[\0\r\n]/.test(value) || value.startsWith('/')) throw new Error(`${label} is unsafe`)
  const segments = value.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..' || segment.includes(':'))) throw new Error(`${label} is unsafe`)
  return value
}

function parseGithubSkillSpecifier(specifier: string, label: string): { selection?: string; path?: string } | undefined {
  const match = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\?([^#]+))?#([a-f0-9]{40})$/.exec(specifier)
  if (match === null) return undefined
  const query = match[2]
  if (query === undefined) return {}
  const parameters = new URLSearchParams(query)
  if ([...parameters.keys()].some(key => key !== 'skill' && key !== 'path')) return undefined
  const skills = parameters.getAll('skill')
  const paths = parameters.getAll('path')
  if (skills.length + paths.length !== 1) return undefined
  if (skills.length === 1) {
    const selection = skills[0]!
    if (!/^[A-Za-z0-9_.-]+$/.test(selection) || query !== `skill=${selection}`) return undefined
    return { selection }
  }
  const path = safeRepositorySubpath(paths[0]!, `${label}.path`)
  if (query !== `path=${encodeURIComponent(path)}`) return undefined
  return { path }
}

function parseGithubMcpSpecifier(specifier: string, label: string): { path: string; bin?: string } | undefined {
  const pin = parseGithubSourcePinSpecifier(specifier, label)
  return pin?.path === undefined ? undefined : { ...pin, path: pin.path }
}

/** GitHub source pin for Formal CLI / plugin / inspect-style MCP: `github:owner/repo(?path=)(?bin=)#sha`. */
function parseGithubSourcePinSpecifier(specifier: string, label: string): { path?: string; bin?: string } | undefined {
  const match = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\?([^#]+))?#([a-f0-9]{40})$/.exec(specifier)
  if (match === null) return undefined
  const query = match[2]
  if (query === undefined) return {}
  const parameters = new URLSearchParams(query)
  if ([...parameters.keys()].some(key => key !== 'path' && key !== 'bin')) return undefined
  const paths = parameters.getAll('path')
  const bins = parameters.getAll('bin')
  if (paths.length > 1 || bins.length > 1) return undefined
  const path = paths.length === 1 ? safeRepositorySubpath(paths[0]!, `${label}.path`) : undefined
  const bin = bins[0]
  if (bin !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(bin)) return undefined
  const expected = [
    ...(path === undefined ? [] : [`path=${encodeURIComponent(path)}`]),
    ...(bin === undefined ? [] : [`bin=${bin}`]),
  ].join('&')
  return query === expected ? { ...(path === undefined ? {} : { path }), ...(bin === undefined ? {} : { bin }) } : undefined
}

/** Only a caller holding the exact inventory version may resolve a private artifact.
 * Official catalog loaders never supply this binding and require public, pinned sources. */
export interface InventoryBinding { entryId: string; version: string; specifier: string }

export function parseCatalogEntry(raw: unknown, label = 'catalog entry', binding?: InventoryBinding): CatalogEntry {
  const source = object(raw, label)
  exactKeys(source, ['schema_version', 'type', 'provider_ref', 'name', 'category', 'description', 'source', 'install', 'verification'], label)
  if (source.schema_version !== 1) throw new Error(`${label}.schema_version must be 1`)
  const type = componentType(source.type, `${label}.type`)
  const providerRef = source.provider_ref === undefined ? undefined : text(source.provider_ref, `${label}.provider_ref`)
  if (providerRef !== undefined && (!PROVIDER_REF.test(providerRef) || !providerRef.startsWith(`${type}:`))) throw new Error(`${label}.provider_ref must use the entry type and owner/provider form`)

  const descriptionSource = object(source.description, `${label}.description`)
  exactKeys(descriptionSource, ['en', 'zh'], `${label}.description`)

  const repositorySource = object(source.source, `${label}.source`)
  exactKeys(repositorySource, ['repository', 'revision'], `${label}.source`)
  const repository = text(repositorySource.repository, `${label}.source.repository`).replace(/\/$/, '')
  const revision = text(repositorySource.revision, label + '.source.revision')
  const localKey = binding && /^(?:skill|cli|dsh-plugin):user\/added\/([a-f0-9]{24})$/.exec(binding.entryId)?.[1]
  if (binding && (!localKey || !binding.entryId.startsWith(type + ':') || !/^[a-f0-9]{64}$/.test(binding.version))) {
    throw new Error(label + ' needs an exact inventory Entry binding')
  }
  const privateSource = localKey && type !== 'cli' && repository === 'user-inventory:' + localKey
  if (privateSource) {
    if (revision !== binding!.version) throw new Error(label + '.source.revision must match the inventory version')
  } else {
    if (!GITHUB_REPOSITORY.test(repository)) throw new Error(label + '.source.repository must be a GitHub repository URL')
    if (!REVISION.test(revision)) throw new Error(label + '.source.revision must be a full lowercase Git commit')
  }
  const repositoryIdentity = privateSource ? repository : new URL(repository).pathname.replace(/^\//, '').replace(/\.git$/, '')
  const repositoryLocator = 'github:' + repositoryIdentity

  const installSource = object(source.install, `${label}.install`)
  exactKeys(installSource, ['kind', 'specifier', 'selector', 'profile', 'normalize_skill_manifest', 'integrity', 'lock_integrity', 'lock_file', 'lock_sha256', 'integrities', 'dependency_integrities', 'endpoint', 'server_name', 'args', 'env_refs', 'required_env_refs', 'python_requirements', 'python_dependency_policy', 'source_paths', 'source_integrity', 'python_path', 'python_module', 'python_object', 'runtime_directory_env', 'artifacts'], `${label}.install`)
  const installKind = componentType(installSource.kind, `${label}.install.kind`)
  if (installKind !== type) throw new Error(`${label}.install.kind must match type`)
  const specifier = text(installSource.specifier, `${label}.install.specifier`)
  const local = Boolean(binding && specifier.startsWith('user-'))
  if (binding) {
    const prefix = 'user-' + (type === 'dsh-plugin' ? 'plugin' : type) + ':' + localKey + '@'
    if (specifier !== binding.specifier || (local
      ? !specifier.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(specifier.slice(prefix.length)) || (type !== 'cli' && !privateSource)
      : type !== 'cli' || !specifier.startsWith('github:'))) throw new Error(label + '.install.specifier does not match its inventory Entry')
    // Private sources cannot opt into arbitrary provider launch parameters.
    exactKeys(installSource, ['kind', 'specifier', 'profile', 'lock_file', 'lock_sha256', 'env_refs', 'required_env_refs'], label + '.install')
  }
  const githubSourcePin = parseGithubSourcePinSpecifier(specifier, `${label}.install.specifier`)
  if (!local && type === 'dsh-plugin' && githubSourcePin === undefined && !GITHUB_SPECIFIER.test(specifier)) throw new Error(`${label}.install.specifier must pin a full Git commit`)
  if (!local && type === 'dsh-plugin' && !specifier.endsWith(`#${revision}`)) throw new Error(`${label}.install.specifier must use source.revision`)
  const skillSpecifier = type === 'skill' ? parseGithubSkillSpecifier(specifier, `${label}.install.specifier`) : undefined
  if (!local && type === 'skill' && skillSpecifier === undefined) throw new Error(`${label}.install.specifier must select a GitHub Skill at a full Git commit`)
  if (!local && type === 'skill' && !specifier.endsWith(`#${revision}`)) throw new Error(`${label}.install.specifier must use source.revision`)
  if (!local && (type === 'dsh-plugin' || type === 'skill')) {
    if (!specifier.startsWith(`github:${repositoryIdentity}#`) && !specifier.startsWith(`github:${repositoryIdentity}?`)) throw new Error(`${label}.install.specifier must use source.repository`)
  }
  if (type === 'cli' && GITHUB_RELEASE_CLI_SPECIFIER.test(specifier) && !specifier.startsWith(`github:${repositoryIdentity}?release=`)) throw new Error(`${label}.install.specifier must use source.repository`)
  const selector = installSource.selector === undefined ? undefined : text(installSource.selector, `${label}.install.selector`)
  if (selector !== undefined && (type === 'skill' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(selector))) throw new Error(`${label}.install.selector is invalid for this component type`)
  const id = binding ? binding.entryId : selector !== undefined
    ? `${repositoryLocator}?${type}=${encodeURIComponent(selector)}`
    : skillSpecifier?.selection !== undefined
    ? `${repositoryLocator}?skill=${skillSpecifier.selection}`
    : skillSpecifier?.path !== undefined
      ? `${repositoryLocator}?path=${encodeURIComponent(skillSpecifier.path)}`
      : repositoryLocator
  const directRemoteEndpoint = type === 'mcp' ? directRemoteMcpEndpoint(specifier) : undefined
  const githubMcpSpecifier = type === 'mcp' ? parseGithubMcpSpecifier(specifier, `${label}.install.specifier`) : undefined
  const pypiMcp = type === 'mcp' && isExactPypiSpecifier(specifier, 'mcp')
  const pypiCli = type === 'cli' && isExactPypiSpecifier(specifier, 'cli')
  if (type === 'mcp' && !SMITHERY_SPECIFIER.test(specifier) && !NPM_MCP_SPECIFIER.test(specifier) && !pypiMcp && githubMcpSpecifier === undefined && githubSourcePin === undefined && directRemoteEndpoint === undefined) {
    throw new Error(`${label}.install.specifier must be a Smithery, direct HTTPS, exact npm, exact PyPI, or reviewed GitHub MCP source`)
  }
  const githubMcp = githubMcpSpecifier !== undefined
  const githubSourceMcp = type === 'mcp' && githubSourcePin !== undefined
  if ((githubMcp || githubSourceMcp) && (!specifier.startsWith(`github:${repositoryIdentity}`) || !specifier.endsWith(`#${revision}`))) throw new Error(`${label}.install.specifier must use source.repository and source.revision`)
  if (!local && type === 'cli' && !NPM_CLI_SPECIFIER.test(specifier) && !pypiCli && !GITHUB_RELEASE_CLI_SPECIFIER.test(specifier) && githubSourcePin === undefined) throw new Error(`${label}.install.specifier must pin an exact npm, PyPI, GitHub Release, or GitHub source`)
  if (type === 'cli' && githubSourcePin !== undefined && (!specifier.startsWith(`github:${repositoryIdentity}`) || !specifier.endsWith(`#${revision}`))) throw new Error(`${label}.install.specifier must use source.repository and source.revision`)
  const integrity = installSource.integrity === undefined ? undefined : text(installSource.integrity, `${label}.install.integrity`)
  const npmMcp = type === 'mcp' && NPM_MCP_SPECIFIER.test(specifier)
  const npmCli = type === 'cli' && NPM_CLI_SPECIFIER.test(specifier)
  if ((npmCli || npmMcp) && (integrity === undefined || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(integrity))) throw new Error(`${label}.install.integrity must pin npm SHA-512 integrity`)
  if (!npmCli && !npmMcp && integrity !== undefined) throw new Error(`${label}.install.integrity is only valid for an npm CLI or npm MCP`)
  const lockIntegrity = installSource.lock_integrity === undefined ? undefined : text(installSource.lock_integrity, `${label}.install.lock_integrity`)
  // A lock hash is optional when no reviewed lock file is supplied. In that
  // case installation still pins the package version and integrity, while
  // npm resolves the dependency graph in the isolated provider.
  if (lockIntegrity !== undefined && !/^sha256:[a-f0-9]{64}$/.test(lockIntegrity)) throw new Error(`${label}.install.lock_integrity must pin the reviewed npm dependency graph`)
  if (!npmMcp && lockIntegrity !== undefined) throw new Error(`${label}.install.lock_integrity is only valid for an npm MCP`)
  const lockFile = installSource.lock_file === undefined ? undefined : text(installSource.lock_file, `${label}.install.lock_file`)
  const lockSha256 = installSource.lock_sha256 === undefined ? undefined : text(installSource.lock_sha256, `${label}.install.lock_sha256`)
  if ((lockFile === undefined) !== (lockSha256 === undefined)) throw new Error(`${label}.install.lock_file and lock_sha256 must be provided together`)
  if (lockFile !== undefined && local && type === 'cli') {
    const digest = /^sha256:([0-9a-f]{64})$/.exec(lockSha256!)?.[1]
    if (!digest || lockFile !== 'pinned_deps/' + digest + '.txt') {
      throw new Error(label + '.install.lock_file must match its reviewed Python wheel digest')
    }
  } else if (lockFile !== undefined) {
    if (!npmMcp) throw new Error(`${label}.install.lock_file is only valid for an npm MCP`)
    if (lockFile.includes('\\') || lockFile.startsWith('/') || !lockFile.endsWith('.package-lock.json') || lockFile.split('/').some(part => part === '' || part === '.' || part === '..' || part.includes(':'))) {
      throw new Error(`${label}.install.lock_file must be a safe package-lock path below data/locks`)
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(lockSha256!)) throw new Error(`${label}.install.lock_sha256 must pin the reviewed package-lock content`)
  }
  const integritiesSource = installSource.integrities === undefined ? undefined : object(installSource.integrities, `${label}.install.integrities`)
  const integrities: Record<string, string> = {}
  if (integritiesSource !== undefined) {
    for (const [platform, value] of Object.entries(integritiesSource)) {
      if (!PLATFORM.test(platform)) throw new Error(`${label}.install.integrities has unsupported platform ${platform}`)
      const digest = text(value, `${label}.install.integrities.${platform}`)
      if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error(`${label}.install.integrities.${platform} must pin SHA-256`)
      integrities[platform] = digest
    }
  }
  if ((pypiMcp || pypiCli) && Object.keys(integrities).length === 0) throw new Error(`${label}.install.integrities must pin at least one PyPI wheel`)
  if (!pypiMcp && !pypiCli && integritiesSource !== undefined) throw new Error(`${label}.install.integrities is only valid for a PyPI MCP or CLI`)
  const dependencyIntegritiesSource = installSource.dependency_integrities === undefined ? undefined : object(installSource.dependency_integrities, `${label}.install.dependency_integrities`)
  const dependencyIntegrities: Record<string, Record<string, string>> = {}
  if (dependencyIntegritiesSource !== undefined) {
    if (!pypiCli) throw new Error(`${label}.install.dependency_integrities is only valid for a PyPI CLI`)
    for (const [platform, rawFiles] of Object.entries(dependencyIntegritiesSource)) {
      if (!PLATFORM.test(platform)) throw new Error(`${label}.install.dependency_integrities has unsupported platform ${platform}`)
      const files = object(rawFiles, `${label}.install.dependency_integrities.${platform}`)
      if (Object.keys(files).length === 0) throw new Error(`${label}.install.dependency_integrities.${platform} must not be empty`)
      dependencyIntegrities[platform] = {}
      for (const [filename, rawDigest] of Object.entries(files)) {
        if (basename(filename) !== filename || !filename.toLowerCase().endsWith('.whl')) throw new Error(`${label}.install.dependency_integrities.${platform} has an unsafe wheel filename`)
        const digest = text(rawDigest, `${label}.install.dependency_integrities.${platform}.${filename}`)
        if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error(`${label}.install.dependency_integrities.${platform}.${filename} must pin SHA-256`)
        dependencyIntegrities[platform]![filename] = digest
      }
    }
  }
  const endpoint = installSource.endpoint === undefined ? undefined : text(installSource.endpoint, `${label}.install.endpoint`)
  if (type === 'mcp' && (SMITHERY_SPECIFIER.test(specifier) || directRemoteEndpoint !== undefined)) {
    let parsedEndpoint: URL
    try {
      parsedEndpoint = new URL(endpoint ?? '')
    } catch {
      throw new Error(`${label}.install.endpoint must pin the reviewed MCP HTTPS endpoint`)
    }
    if (parsedEndpoint.protocol !== 'https:' || parsedEndpoint.username !== '' || parsedEndpoint.password !== '' || parsedEndpoint.search !== '' || parsedEndpoint.hash !== '') throw new Error(`${label}.install.endpoint must pin the reviewed MCP HTTPS endpoint`)
    if (directRemoteEndpoint !== undefined && parsedEndpoint.toString() !== directRemoteEndpoint) throw new Error(`${label}.install.endpoint must match the direct MCP source`)
  } else if (endpoint !== undefined) throw new Error(`${label}.install.endpoint is only valid for a remote MCP`)
  const serverName = installSource.server_name === undefined ? undefined : text(installSource.server_name, `${label}.install.server_name`)
  if (type === 'mcp' && (serverName === undefined || !SERVER_NAME.test(serverName))) throw new Error(`${label}.install.server_name is required and must be a valid DSH MCP server name`)
  if (type !== 'mcp' && serverName !== undefined) throw new Error(`${label}.install.server_name is only valid for an MCP`)
  const pypiServerName = PYPI_MCP_SPECIFIER.exec(specifier)?.[2]
  if (pypiServerName !== undefined && pypiServerName !== serverName) {
    throw new Error(`${label}.install.specifier serverName must match install.server_name`)
  }
  let args: string[] | undefined
  if (installSource.args !== undefined) {
    if (type !== 'mcp' || !Array.isArray(installSource.args) || installSource.args.some(value => typeof value !== 'string' || /[\0\r\n]/.test(value))) throw new Error(`${label}.install.args must be a safe MCP argument array`)
    args = [...installSource.args] as string[]
  }
  let envRefs: string[] | undefined
  if (installSource.env_refs !== undefined) {
    if ((!binding && !npmMcp && !pypiMcp && !githubMcp && !githubSourceMcp) || !Array.isArray(installSource.env_refs) || installSource.env_refs.length === 0 || installSource.env_refs.some(value => typeof value !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(value)) || new Set(installSource.env_refs).size !== installSource.env_refs.length) {
      throw new Error(`${label}.install.env_refs must contain unique uppercase environment variable names for a local package MCP`)
    }
    envRefs = [...installSource.env_refs].sort() as string[]
  }
  let requiredEnvRefs: string[] | undefined
  if (installSource.required_env_refs !== undefined) {
    const required = installSource.required_env_refs
    if (!Array.isArray(required) || required.some(value => typeof value !== 'string' || !envRefs?.includes(value)) || new Set(required).size !== required.length) throw new Error(`${label}.install.required_env_refs must be a unique subset of env_refs`)
    requiredEnvRefs = [...required].sort() as string[]
  }
  let pythonRequirements: string[] | undefined
  if (installSource.python_requirements !== undefined) {
    if ((!pypiMcp && !githubMcp) || !Array.isArray(installSource.python_requirements) || installSource.python_requirements.length === 0 || installSource.python_requirements.length > 64 || installSource.python_requirements.some(value => typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*==\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value)) || new Set(installSource.python_requirements).size !== installSource.python_requirements.length) {
      throw new Error(`${label}.install.python_requirements must contain unique exact Python package versions for a PyPI or reviewed GitHub MCP`)
    }
    pythonRequirements = [...installSource.python_requirements].sort() as string[]
  }
  const pythonDependencyPolicy = installSource.python_dependency_policy === undefined ? undefined : text(installSource.python_dependency_policy, `${label}.install.python_dependency_policy`)
  if (pythonDependencyPolicy !== undefined && (type !== 'mcp' || !pypiMcp || providerRef !== 'mcp:mims-harvard/tooluniverse' || specifier !== 'pypi:tooluniverse@1.4.1?entrypoint=tooluniverse' || pythonDependencyPolicy !== 'tooluniverse-no-markitdown-all-v1')) {
    throw new Error(`${label}.install.python_dependency_policy is only valid for the reviewed ToolUniverse PyPI MCP`)
  }
  const reviewedGithubPython = githubMcp && (
    installSource.source_paths !== undefined
    || installSource.source_integrity !== undefined
    || installSource.python_path !== undefined
    || installSource.python_module !== undefined
    || installSource.python_object !== undefined
    || (installSource.python_requirements !== undefined && !pypiMcp)
  )
  let sourcePaths: string[] | undefined
  if (installSource.source_paths !== undefined) {
    if (!githubMcp || !Array.isArray(installSource.source_paths) || installSource.source_paths.length === 0 || installSource.source_paths.length > 64 || installSource.source_paths.some(value => typeof value !== 'string')) throw new Error(`${label}.install.source_paths is only valid for a reviewed GitHub MCP`)
    sourcePaths = [...new Set((installSource.source_paths as string[]).map(value => safeRepositorySubpath(value, `${label}.install.source_paths`)))].sort()
    if (sourcePaths.length !== installSource.source_paths.length) throw new Error(`${label}.install.source_paths must not contain duplicates`)
  } else if (reviewedGithubPython) throw new Error(`${label}.install.source_paths is required for a reviewed GitHub MCP`)
  const sourceIntegrity = installSource.source_integrity === undefined ? undefined : text(installSource.source_integrity, `${label}.install.source_integrity`)
  if (reviewedGithubPython && (sourceIntegrity === undefined || !/^sha256:[a-f0-9]{64}$/.test(sourceIntegrity))) throw new Error(`${label}.install.source_integrity must pin the reviewed GitHub source tree`)
  if (!reviewedGithubPython && sourceIntegrity !== undefined) throw new Error(`${label}.install.source_integrity is only valid for a reviewed GitHub MCP`)
  const pythonPath = installSource.python_path === undefined ? undefined : safeRepositorySubpath(text(installSource.python_path, `${label}.install.python_path`), `${label}.install.python_path`)
  const pythonModule = installSource.python_module === undefined ? undefined : text(installSource.python_module, `${label}.install.python_module`)
  const pythonObject = installSource.python_object === undefined ? undefined : text(installSource.python_object, `${label}.install.python_object`)
  if (reviewedGithubPython) {
    if (pythonRequirements === undefined || pythonPath === undefined || pythonModule === undefined || pythonObject === undefined) throw new Error(`${label}.install reviewed GitHub MCP requires exact Python requirements and one fixed module object`)
    if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(pythonModule) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(pythonObject)) throw new Error(`${label}.install Python module or object is invalid`)
    if (githubMcpSpecifier!.path !== pythonPath) throw new Error(`${label}.install.specifier path must match python_path`)
    if (githubMcpSpecifier!.bin !== undefined && githubMcpSpecifier!.bin !== pythonObject) throw new Error(`${label}.install.specifier bin must match python_object`)
    if (pythonPath !== '.' && !sourcePaths!.some(path => pythonPath === path || pythonPath.startsWith(`${path}/`) || path.startsWith(`${pythonPath}/`))) throw new Error(`${label}.install.python_path is not covered by source_paths`)
  } else if (sourcePaths !== undefined || pythonPath !== undefined || pythonModule !== undefined || pythonObject !== undefined) throw new Error(`${label}.install source launch fields are only valid for a reviewed GitHub MCP`)
  const runtimeDirectoryEnv = installSource.runtime_directory_env === undefined ? undefined : text(installSource.runtime_directory_env, `${label}.install.runtime_directory_env`)
  if (runtimeDirectoryEnv !== undefined && (type !== 'mcp' || !NPM_MCP_SPECIFIER.test(specifier) || !/^[A-Z][A-Z0-9_]{1,63}$/.test(runtimeDirectoryEnv))) {
    throw new Error(`${label}.install.runtime_directory_env is only valid for a local npm MCP and must be an uppercase environment variable`)
  }
  let artifacts: Partial<Record<BinaryPlatform, CatalogCliArtifact>> | undefined
  if (installSource.artifacts !== undefined) {
    if (type !== 'cli' || !GITHUB_RELEASE_CLI_SPECIFIER.test(specifier)) throw new Error(`${label}.install.artifacts is only valid for a GitHub Release CLI`)
    const sourceArtifacts = object(installSource.artifacts, `${label}.install.artifacts`)
    if (Object.keys(sourceArtifacts).length === 0) throw new Error(`${label}.install.artifacts must not be empty`)
    artifacts = {}
    const releaseMatch = GITHUB_RELEASE_CLI_SPECIFIER.exec(specifier)
    const releaseParameters = new URLSearchParams(specifier.slice(specifier.indexOf('?') + 1))
    const releaseTag = releaseParameters.get('release')!
    for (const [platform, rawArtifact] of Object.entries(sourceArtifacts)) {
      if (!PLATFORM.test(platform)) throw new Error(`${label}.install.artifacts has unsupported platform ${platform}`)
      const artifact = object(rawArtifact, `${label}.install.artifacts.${platform}`)
      exactKeys(artifact, ['kind', 'url', 'sha256', 'entrypoint', 'strip_components'], `${label}.install.artifacts.${platform}`)
      const kind = text(artifact.kind, `${label}.install.artifacts.${platform}.kind`)
      if (kind !== 'binary' && kind !== 'archive') throw new Error(`${label}.install.artifacts.${platform}.kind must be binary or archive`)
      const url = text(artifact.url, `${label}.install.artifacts.${platform}.url`)
      let parsedUrl: URL
      try { parsedUrl = new URL(url) } catch { throw new Error(`${label}.install.artifacts.${platform}.url must be HTTPS`) }
      if (parsedUrl.protocol !== 'https:' || parsedUrl.username !== '' || parsedUrl.password !== '' || parsedUrl.search !== '' || parsedUrl.hash !== '') throw new Error(`${label}.install.artifacts.${platform}.url must be a credential-free HTTPS URL without query or fragment`)
      const expectedPrefix = `/${repositoryIdentity}/releases/download/${encodeURIComponent(releaseTag)}/`
      if (releaseMatch === null || parsedUrl.hostname.toLowerCase() !== 'github.com' || !parsedUrl.pathname.startsWith(expectedPrefix) || basename(parsedUrl.pathname) === '') throw new Error(`${label}.install.artifacts.${platform}.url must belong to the declared GitHub repository and release tag`)
      const sha256 = text(artifact.sha256, `${label}.install.artifacts.${platform}.sha256`).toLowerCase()
      if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error(`${label}.install.artifacts.${platform}.sha256 must pin SHA-256`)
      const entrypoint = text(artifact.entrypoint, `${label}.install.artifacts.${platform}.entrypoint`)
      if (entrypoint.includes('\\') || entrypoint.startsWith('/') || entrypoint.split('/').some(part => part === '' || part === '.' || part === '..' || part.includes(':'))) throw new Error(`${label}.install.artifacts.${platform}.entrypoint is unsafe`)
      if (releaseParameters.has('asset') && basename(parsedUrl.pathname) !== releaseParameters.get('asset')) throw new Error(`${label}.install.specifier asset must match the artifact URL`)
      if (releaseParameters.has('entrypoint') && entrypoint !== releaseParameters.get('entrypoint')) throw new Error(`${label}.install.specifier entrypoint must match the artifact entrypoint`)
      if (kind === 'binary' && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entrypoint)) throw new Error(`${label}.install.artifacts.${platform}.entrypoint must be a single binary file name`)
      const strip = artifact.strip_components === undefined ? undefined : artifact.strip_components
      if (strip !== undefined && (!Number.isInteger(strip) || (strip as number) < 0 || (strip as number) > 16 || kind !== 'archive')) throw new Error(`${label}.install.artifacts.${platform}.strip_components is invalid`)
      artifacts[platform as BinaryPlatform] = { kind, url, sha256, entrypoint, ...(strip === undefined ? {} : { stripComponents: strip as number }) }
    }
  }
  if (type === 'cli' && GITHUB_RELEASE_CLI_SPECIFIER.test(specifier) && artifacts === undefined) throw new Error(`${label}.install.artifacts is required for a reviewed GitHub Release CLI`)
  const profile = installSource.profile === undefined ? undefined : text(installSource.profile, `${label}.install.profile`)
  if (profile !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile)) throw new Error(`${label}.install.profile has an invalid format`)
  if (type === 'dsh-plugin' && profile === undefined) throw new Error(`${label}.install.profile is required for a DSH Plugin`)
  if (type !== 'dsh-plugin' && profile !== undefined) throw new Error(`${label}.install.profile is only valid for a DSH Plugin`)
  const normalizeSkillManifest = installSource.normalize_skill_manifest === undefined ? undefined : installSource.normalize_skill_manifest
  if (normalizeSkillManifest !== undefined && (type !== 'skill' || normalizeSkillManifest !== true)) throw new Error(`${label}.install.normalize_skill_manifest must be true and is only valid for a Skill`)

  const verificationSource = object(source.verification, `${label}.verification`)
  exactKeys(verificationSource, ['status', 'checked_at', 'runtime_tested', 'tested_platforms', 'runtime_tool_names', 'runtime_tool_aliases', 'evidence'], `${label}.verification`)
  const status = text(verificationSource.status, `${label}.verification.status`)
  if (!['listed', 'source-reviewed', 'runtime-tested'].includes(status)) throw new Error(`${label}.verification.status is invalid`)
  if (typeof verificationSource.runtime_tested !== 'boolean') throw new Error(`${label}.verification.runtime_tested must be boolean`)
  const testedPlatforms = verificationSource.tested_platforms
  if (testedPlatforms !== undefined && (!Array.isArray(testedPlatforms) || testedPlatforms.length === 0 || testedPlatforms.some(value => typeof value !== 'string' || !PLATFORM.test(value)) || new Set(testedPlatforms).size !== testedPlatforms.length)) throw new Error(`${label}.verification.tested_platforms must contain unique supported platforms`)
  if (verificationSource.runtime_tested === true && testedPlatforms === undefined) throw new Error(`${label}.verification.tested_platforms is required when runtime_tested is true`)
  if (verificationSource.runtime_tested === false && testedPlatforms !== undefined) throw new Error(`${label}.verification.tested_platforms is only valid when runtime_tested is true`)
  if (status === 'runtime-tested' !== verificationSource.runtime_tested) throw new Error(`${label}.verification status and runtime_tested disagree`)
  const runtimeToolNames = verificationSource.runtime_tool_names
  if (runtimeToolNames !== undefined && (type !== 'mcp' || !Array.isArray(runtimeToolNames) || runtimeToolNames.length === 0 || runtimeToolNames.some(value => typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(value)) || new Set(runtimeToolNames).size !== runtimeToolNames.length)) throw new Error(`${label}.verification.runtime_tool_names is invalid`)
  const runtimeToolAliases = verificationSource.runtime_tool_aliases
  if (runtimeToolAliases !== undefined) {
    const toolUniverse = providerRef === 'mcp:mims-harvard/tooluniverse' && specifier === 'pypi:tooluniverse@1.5.1?entrypoint=tooluniverse'
    const togo = providerRef === `mcp:${TOGO_MCP_SOURCE.repository}` && repository.toLowerCase() === `https://github.com/${TOGO_MCP_SOURCE.repository}`
      && revision === TOGO_MCP_SOURCE.revision && specifier === `github:${TOGO_MCP_SOURCE.repository}?bin=togo-mcp-local#${TOGO_MCP_SOURCE.revision}`
    const biocontext = providerRef === `mcp:${BIOCONTEXT_MCP_SOURCE.repository}` && repository.toLowerCase() === `https://github.com/${BIOCONTEXT_MCP_SOURCE.repository}`
      && revision === BIOCONTEXT_MCP_SOURCE.revision && specifier === `github:${BIOCONTEXT_MCP_SOURCE.repository}#${BIOCONTEXT_MCP_SOURCE.revision}`
    if (type !== 'mcp' || !(toolUniverse || togo || biocontext)
      || status !== 'runtime-tested' || runtimeToolNames === undefined || runtimeToolAliases === null
      || typeof runtimeToolAliases !== 'object' || Array.isArray(runtimeToolAliases)) throw new Error(`${label}.verification.runtime_tool_aliases requires a reviewed fixed-source namespace target`)
    const aliases = Object.entries(runtimeToolAliases)
    if (aliases.length === 0 || aliases.some(([name, exposed]) => !runtimeToolNames.includes(name)
      || typeof exposed !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(exposed) || name === exposed
      || (togo && reviewedTogoMcpToolName(name) !== exposed) || (biocontext && reviewedBioContextMcpToolName(name) !== exposed))
      || new Set(aliases.map(([, exposed]) => exposed)).size !== aliases.length) throw new Error(`${label}.verification.runtime_tool_aliases is invalid`)
  }
  if (!Array.isArray(verificationSource.evidence) || verificationSource.evidence.length === 0 || verificationSource.evidence.some(item => typeof item !== 'string' || item.trim() === '')) {
    throw new Error(`${label}.verification.evidence must be a non-empty string array`)
  }
  const checkedAt = text(verificationSource.checked_at, `${label}.verification.checked_at`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checkedAt) || Number.isNaN(Date.parse(`${checkedAt}T00:00:00Z`)) || new Date(`${checkedAt}T00:00:00Z`).toISOString().slice(0, 10) !== checkedAt) {
    throw new Error(`${label}.verification.checked_at must be a real YYYY-MM-DD date`)
  }

  return {
    schemaVersion: 1,
    id,
    type,
    ...(providerRef === undefined ? {} : { providerRef }),
    name: text(source.name, `${label}.name`),
    ...(source.category === undefined ? {} : { category: text(source.category, `${label}.category`) }),
    description: {
      en: text(descriptionSource.en, `${label}.description.en`),
      zh: text(descriptionSource.zh, `${label}.description.zh`),
    },
    source: { repository, revision },
    install: {
      kind: installKind,
      specifier,
      ...(selector === undefined ? {} : { selector }),
      ...(profile === undefined ? {} : { profile }),
      ...(normalizeSkillManifest === undefined ? {} : { normalizeSkillManifest: true }),
      ...(integrity === undefined ? {} : { integrity }),
      ...(lockIntegrity === undefined ? {} : { lockIntegrity }),
      ...(lockFile === undefined ? {} : { lockFile, lockSha256: lockSha256! }),
      ...(integritiesSource === undefined ? {} : { integrities }),
      ...(dependencyIntegritiesSource === undefined ? {} : { dependencyIntegrities }),
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(serverName === undefined ? {} : { serverName }),
      ...(args === undefined ? {} : { args }),
      ...(envRefs === undefined ? {} : { envRefs }),
      ...(requiredEnvRefs === undefined ? {} : { requiredEnvRefs }),
      ...(pythonRequirements === undefined ? {} : { pythonRequirements }),
      ...(pythonDependencyPolicy === undefined ? {} : { pythonDependencyPolicy: 'tooluniverse-no-markitdown-all-v1' as const }),
      ...(sourcePaths === undefined ? {} : { sourcePaths }),
      ...(sourceIntegrity === undefined ? {} : { sourceIntegrity }),
      ...(pythonPath === undefined ? {} : { pythonPath }),
      ...(pythonModule === undefined ? {} : { pythonModule }),
      ...(pythonObject === undefined ? {} : { pythonObject }),
      ...(runtimeDirectoryEnv === undefined ? {} : { runtimeDirectoryEnv }),
      ...(artifacts === undefined ? {} : { artifacts }),
    },
    verification: {
      status: status as CatalogEntry['verification']['status'],
      checkedAt,
      runtimeTested: verificationSource.runtime_tested,
      ...(testedPlatforms === undefined ? {} : { testedPlatforms: [...testedPlatforms] as string[] }),
      ...(runtimeToolNames === undefined ? {} : { runtimeToolNames: [...runtimeToolNames] as string[] }),
      ...(runtimeToolAliases === undefined ? {} : { runtimeToolAliases: { ...runtimeToolAliases } as Record<string, string> }),
      evidence: verificationSource.evidence.map(item => (item as string).trim()),
    },
  }
}

export function defaultCatalogDirectory(): string {
  return repoPath('installSpecsDir')
}

export function defaultCatalogIndex(): string {
  return repoPath('generatedCatalogIndex')
}

export function validateCatalogEntries(entries: CatalogEntry[]): CatalogEntry[] {
  const seen = new Set<string>()
  const specifiers = new Map<string, CatalogEntry>()
  const mcpServerNames = new Set<string>()
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new Error(`catalog contains duplicate id: ${entry.id}`)
    const target = catalogInstallTargetKey(entry.type, entry.install.specifier)
    const previous = specifiers.get(target)
    if (previous !== undefined && !reviewedBiomcpCatalogVariantPair(previous, entry)) throw new Error(`catalog contains duplicate install specifier for ${entry.type}: ${entry.install.specifier}`)
    seen.add(entry.id)
    specifiers.set(target, entry)
    if (entry.type === 'mcp') {
      const serverName = entry.install.serverName!
      if (mcpServerNames.has(serverName)) throw new Error(`catalog contains duplicate MCP server_name: ${serverName}`)
      mcpServerNames.add(serverName)
    }
  }
  return entries
}

async function readCatalogDocuments(directory: string): Promise<{ entries: CatalogEntry[]; documents: Array<{ file: string; entry: unknown }>; digest: string }> {
  const directoryInfo = await lstat(directory)
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('catalog directory must be a real directory')
  const names = (await readdir(directory)).filter(name => name.endsWith('.yml') || name.endsWith('.yaml')).sort()
  const entries: CatalogEntry[] = []
  const documents: Array<{ file: string; entry: unknown }> = []
  const digest = createHash('sha256')
  const batchSize = 64
  for (let offset = 0; offset < names.length; offset += batchSize) {
    const batch = names.slice(offset, offset + batchSize)
    const loaded = await Promise.all(batch.map(async name => {
      const path = join(directory, name)
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink()) throw new Error(`${name} must be a regular catalog file`)
      const content = await readFile(path, 'utf8')
      const canonicalContent = content.replace(/\r\n?/g, '\n')
      const raw = parse(canonicalContent) as unknown
      return { name, content: canonicalContent, raw, entry: parseCatalogEntry(raw, name) }
    }))
    for (const item of loaded) {
      digest.update(item.name)
      digest.update(Uint8Array.of(0))
      digest.update(item.content)
      entries.push(item.entry)
      documents.push({ file: item.name, entry: item.raw })
    }
  }
  return { entries: validateCatalogEntries(entries), documents, digest: `sha256:${digest.digest('hex')}` }
}

async function loadCatalogIndex(path: string): Promise<CatalogEntry[]> {
  const raw = JSON.parse(await readDataText(path)) as unknown
  const index = object(raw, 'catalog index')
  exactKeys(index, ['schema_version', 'source', 'source_digest', 'entries'], 'catalog index')
  if (index.schema_version !== 1 || (index.source !== CATALOG_INDEX_SOURCE && index.source !== 'data/plugins')) throw new Error('catalog index has an unsupported identity')
  if (typeof index.source_digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(index.source_digest)) throw new Error('catalog index source_digest is invalid')
  if (!Array.isArray(index.entries)) throw new Error('catalog index entries must be an array')
  const entries = index.entries.map((rawItem, position) => {
    const item = object(rawItem, `catalog index entries[${position}]`)
    exactKeys(item, ['file', 'entry'], `catalog index entries[${position}]`)
    const file = text(item.file, `catalog index entries[${position}].file`)
    if (basename(file) !== file || (!file.endsWith('.yml') && !file.endsWith('.yaml'))) throw new Error(`catalog index entries[${position}].file is invalid`)
    return parseCatalogEntry(item.entry, file)
  })
  return validateCatalogEntries(entries)
}

/** Rebuild the deterministic runtime index from independently reviewable catalog files. */
export async function buildCatalogIndex(directory = defaultCatalogDirectory(), output = defaultCatalogIndex()): Promise<{ entries: number; sourceDigest: string }> {
  const loaded = await readCatalogDocuments(resolve(directory))
  const resolvedOutput = resolve(output)
  await mkdir(dirname(resolvedOutput), { recursive: true })
  await writeFile(resolvedOutput, stableJson({ schema_version: 1, source: CATALOG_INDEX_SOURCE, source_digest: loaded.digest, entries: loaded.documents }), 'utf8')
  return { entries: loaded.entries.length, sourceDigest: loaded.digest }
}

/** Load every catalog file deterministically. One invalid entry fails the catalog. */
export async function loadCatalog(directory = defaultCatalogDirectory()): Promise<CatalogEntry[]> {
  const resolvedDirectory = resolve(directory)
  await assertNoIntakePublication(resolvedDirectory === defaultCatalogDirectory() ? PACKAGE_ROOT : resolve(resolvedDirectory, '../..'))
  if (resolvedDirectory === defaultCatalogDirectory()) {
    const index = defaultCatalogIndex()
    const stat = await statDataFile(index).catch(() => undefined)
    if (stat !== undefined) {
      const { info } = stat
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('catalog index must be a regular file')
      const fingerprint = `${info.size}:${info.mtimeMs}`
      if (defaultCatalogPromise !== undefined && defaultCatalogFingerprint === fingerprint) return await defaultCatalogPromise
      defaultCatalogFingerprint = fingerprint
      defaultCatalogPromise = loadCatalogIndex(index)
      try {
        return await defaultCatalogPromise
      } catch (error) {
        defaultCatalogPromise = undefined
        defaultCatalogFingerprint = undefined
        throw error
      }
    }
  }
  return (await readCatalogDocuments(resolvedDirectory)).entries
}

function catalogComponentSelector(entry: CatalogEntry): string | undefined {
  if (entry.install.selector !== undefined) return entry.install.selector
  const query = entry.install.specifier.split('?', 2)[1]?.split('#', 1)[0]
  if (query === undefined) return undefined
  const parameters = new URLSearchParams(query)
  for (const name of ['path', 'skill', 'bin', 'entrypoint']) {
    const value = parameters.get(name)
    if (value !== null && value !== '') return value
  }
  return undefined
}

export function catalogResult(entry: CatalogEntry): SearchResult {
  return catalogResultForPlatform(entry, `${process.platform}-${process.arch}`)
}

/** Only names leave this boundary; optional forwarding references do not block readiness. */
export function missingRequiredEnvironmentNames(required: readonly string[], environment: NodeJS.ProcessEnv = process.env): string[] {
  return required.filter(name => environment[name] === undefined || environment[name]!.trim() === '')
}

export function catalogResultForPlatform(entry: CatalogEntry, platform: string, configuredEnvRefs?: ReadonlySet<string>): SearchResult {
  // A package version and tarball integrity pin the root npm package, but an
  // npm MCP without a reviewed lock still lets npm choose transitive versions.
  // Keep it visible for inspection, not as a default one-click Formal target.
  const dependencyGraphUnpinned = (entry.type === 'cli' && entry.install.artifacts === undefined && !entry.install.specifier.startsWith('pypi:') && entry.verification.status !== 'runtime-tested')
    || (entry.type === 'mcp' && entry.install.specifier.startsWith('npm:') && entry.install.lockFile === undefined)
  const missingArtifact = (entry.type === 'mcp' && entry.install.integrities !== undefined && entry.install.integrities[platform] === undefined) || (entry.type === 'cli' && entry.install.integrities !== undefined && entry.install.integrities[platform] === undefined) || (entry.type === 'cli' && entry.install.artifacts !== undefined && entry.install.artifacts[platform as BinaryPlatform] === undefined)
  const platformProblem = isAppleHealthClickHouseDistribution(entry) ? appleHealthClickHousePlatformProblem(platform) : undefined
  const unsupportedReason = platformProblem ?? (missingArtifact ? `no reviewed artifact for ${platform}` : undefined)
  const componentSelector = catalogComponentSelector(entry)
  const requiredEnvRefs = entry.install.requiredEnvRefs ?? []
  const missingRequiredEnvRefs = configuredEnvRefs === undefined
    ? missingRequiredEnvironmentNames(requiredEnvRefs)
    : requiredEnvRefs.filter(name => !configuredEnvRefs.has(name))
  return {
    id: entry.id,
    type: entry.type,
    name: entry.name,
    description: entry.description.zh,
    provider: 'biomedical-catalog',
    source: entry.source.repository,
    installSource: entry.id,
    verification: entry.verification.status,
    installability: unsupportedReason !== undefined ? 'unsupported' : missingRequiredEnvRefs.length > 0 ? 'configure' : dependencyGraphUnpinned ? 'inspect' : 'ready',
    ...(requiredEnvRefs.length === 0 ? {} : { requiredEnvRefs: [...requiredEnvRefs], missingRequiredEnvRefs }),
    requiresAllowUnreviewed: dependencyGraphUnpinned,
    categories: entry.category === undefined ? [] : [entry.category],
    score: 0,
    metadata: {
      revision: entry.source.revision,
      sourceLocator: entry.id,
      ...(entry.providerRef === undefined ? {} : { providerRef: entry.providerRef }),
      descriptionEn: entry.description.en,
      ...(componentSelector === undefined ? {} : { componentSelector }),
      ...(entry.verification.testedPlatforms === undefined ? {} : { testedPlatforms: entry.verification.testedPlatforms.join(',') }),
      verificationEvidence: entry.verification.evidence.join(' | '),
      verificationCheckedAt: entry.verification.checkedAt,
      readyMeaning: 'installation-route-only',
      ...(unsupportedReason === undefined ? {} : { unsupportedReason }),
      ...(entry.install.profile === undefined ? {} : { profile: entry.install.profile }),
    },
  }
}
