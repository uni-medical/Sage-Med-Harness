// LOCKED: false
import { usableEnvNames, CASE_SENSITIVE_ENV_NAMES } from '../../../dev-commands/forge/ecosystem/pipeline-fields.js'

export const REGISTRY_MISS_MARKERS = [
  'is not in this registry',
  'npm error 404',
  ' e404',
  'code e404',
  'etarget',
  'notarget',
  'no matching version found',
  '404 not found',
  'no matching distribution found',
  'could not find a version that satisfies',
  'pypi returned http 404',
] as const

const ENV_NAME_PATTERNS = [
  /\b([A-Z][A-Z0-9_]{2,63})\s+environment variable\s+(?:is required|must be set|is not set)/g,
  /Missing required env(?:ironment)? var(?:iable)?s?:\s*([A-Z][A-Z0-9_]+)/gi,
  /No ([A-Z][A-Z0-9_]{2,63}) found in environment variables/gi,
  /(?:environment variable|env(?:ironment)? var(?:iable)?)s?\s+['"`]?([A-Z][A-Z0-9_]{2,63})/gi,
  /['"`]?([A-Z][A-Z0-9_]{2,63})['"`]?\s+(?:is not set|is unset|must be set|not (?:set|found))/gi,
  /(?:set|use|export)[ \t]+(?:--[A-Za-z0-9_-]+[ \t]+or[ \t]+)?([A-Z][A-Z0-9_]{2,63})/gi,
] as const
const SECRET_FAILURE = /env(?:ironment)?(?:\s+var(?:iable)?s?)?|not (?:set|found)|must be set|required/i
const GALAXY_CONFIGURATION_FAILURE = /(?:^|\n|: )galaxy-mcp: set GALAXY_URL and GALAXY_API_KEY(?:\r?\n|$)/
const SHA = /^[a-f0-9]{40}$/
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const PYTHON_VERSION = /^(?:\d+!)?\d+(?:\.\d+){0,3}(?:(?:a|b|rc)\d+|\.post\d+|\.dev\d+)*(?:\+[a-z0-9]+(?:[._-][a-z0-9]+)*)?$/i

/** Data: a version string. Algorithm: accept only a fixed Python release identity, including PEP 440 pre/post releases. */
export function isExactPythonVersion(version: string): boolean {
  return VERSION.test(version) || PYTHON_VERSION.test(version)
}

export type QaOutcome = 'registry_ok' | 'source_ok' | 'configure' | 'failed'

export interface SourceFallbackPin {
  repository: string
  revision: string
  directory?: string
  packageName?: string
  version?: string
  bin?: string
  kind?: 'npm' | 'python' | 'cargo'
  localUnits?: string[]
  pythonRequirements?: string[]
  requiredArgs?: string[]
  pythonModule?: string
  sourceManifest?: string
  sourceEvidence?: Record<string, string>
  preferSource?: boolean
}

export class ConfigureRequiredError extends Error {
  readonly envRefs: string[]
  readonly requiredArgs: string[]

  constructor(envRefs: string[], requiredArgs: string[] = []) {
    const names = uniqueEnvNames(envRefs)
    const args = uniqueArgNames(requiredArgs)
    const parts = [
      ...(names.length > 0 ? [`environment variables: ${names.join(', ')}`] : []),
      ...(args.length > 0 ? [`arguments: ${args.join(', ')}`] : []),
    ]
    super(`installation requires ${parts.join('; ') || 'configuration'}`)
    this.name = 'ConfigureRequiredError'
    this.envRefs = names
    this.requiredArgs = args
  }
}

export function isRegistryMiss(error: unknown): boolean {
  const blob = ` ${errorText(error).toLowerCase()} `
  return REGISTRY_MISS_MARKERS.some(marker => blob.includes(marker))
}

export function isAlreadyInstalledConflict(error: unknown): boolean {
  return /managed MCP block .+ exists with different content|already managed by another installation/.test(errorText(error))
}

export function isRetryableInstallFailure(error: unknown): boolean {
  if (isRegistryMiss(error) || isGithubSourceMisreadAsRemote(error)) return true
  const blob = errorText(error).toLowerCase()
  return /resolutionimpossible|conflicting dependencies|could not resolve python mcp wheel|github-npm typescript compile failed|entrypoint is missing|pypi wheel does not declare console script|multiple or unknown (?:bins|console scripts)|fastmcp is missing from|attributeerror:? meta|fetch failed|enotfound|connect timeout|aborted due to timeout|http 403|source python version does not match|process timed out/.test(blob)
}

export function missingEnvNames(...parts: string[]): string[] {
  const blob = parts.join('\n')
  const names = new Set<string>()
  if (GALAXY_CONFIGURATION_FAILURE.test(blob)) {
    names.add('GALAXY_URL')
    names.add('GALAXY_API_KEY')
  }
  for (const match of blob.matchAll(/(?:must|need to) set (?:the )?([A-Z][A-Z0-9_, ]+) environment variable/gi)) {
    for (const name of match[1]!.match(/\b[A-Z][A-Z0-9_]*_[A-Z0-9_]+\b/g) ?? []) names.add(name)
  }
  // 数据：Botocore 的明确区域缺失异常；算法：记录 SDK 支持的配置名，不填入任意区域或凭据。
  if (/botocore\.exceptions\.NoRegionError: You must specify a region\./.test(blob)) names.add('AWS_DEFAULT_REGION')
  for (const pattern of ENV_NAME_PATTERNS) {
    pattern.lastIndex = 0
    for (const match of blob.matchAll(pattern)) {
      const name = match[1]!
      if (name === name.toUpperCase() || CASE_SENSITIVE_ENV_NAMES.has(name)) names.add(name)
    }
  }
  return usableEnvNames([...names])
}

export function mentionedEnvNames(blob: string, known: readonly string[]): string[] {
  return uniqueEnvNames(known).filter(name => blob.includes(name))
}

export function configureEnvNames(error: unknown, known: readonly string[] = []): string[] {
  const blob = errorText(error)
  return uniqueEnvNames([...missingEnvNames(blob), ...mentionedEnvNames(blob, known)])
}

export function isSkillSizeLimitError(error: unknown): boolean {
  return /Skill (?:exceeds the (?:file-count(?: or size)?|total size) limit|file exceeds \d+ MiB:)/i.test(errorText(error))
}

export function isConfigureFailure(error: unknown, known: readonly string[] = []): boolean {
  // 数据：完整失败日志；算法：可选变量的默认值警告不作为配置阻塞证据。
  const blob = errorText(error).split(/\r?\n/).filter(line => !/\bWARNING\b.*\b(?:not set|unset)\b.*\busing (?:the )?default\b/i.test(line)).join('\n')
  if (/metadata-generation-failed|error getting the version from source|building wheel .*did not run successfully|error\[E\d+\]|error: could not compile/i.test(blob)) return false
  if (/EADDRINUSE|address already in use/i.test(blob)) return false
  // CLI 和 MCP 都可能先输出可选依赖警告，再因真实的导入/API错误退出。
  if (/Traceback \(most recent call last\):/.test(blob)
      && /^(?:ImportError|ModuleNotFoundError|AttributeError|SyntaxError|NameError):/m.test(blob)) return false
  if (GALAXY_CONFIGURATION_FAILURE.test(blob)) return true
  if (/botocore\.exceptions\.NoRegionError: You must specify a region\./.test(blob)) return true
  if (missingRequiredArgs(error).length > 0) return true
  if (isSkillSizeLimitError(error)) return true
  if (/failed to (?:load|read) config|open configs?\/|config\.(?:ya?ml|json).*(?:cannot find|no such file)/i.test(blob)) return true
  if (/requires a different python|ignored:.*requires-python|requires-python\s*:?\s*>=\s*3\.1[3-9]/i.test(blob)) return true
  if (/MCP server exited before verification/i.test(blob)
      && /ImportError|ModuleNotFoundError|AttributeError|SyntaxError|TypeError|NameError|RuntimeError/i.test(blob)) return false
  if (/Cannot open database|database does not exist|duckdb\.IOException/i.test(blob)) return true
  const names = configureEnvNames(blob, known)
  return names.length > 0 && SECRET_FAILURE.test(blob)
}

const REQUIRED_ARG = /(?:the following arguments are required|required(?: argument)?):\s*['"]?([A-Za-z0-9_-]+)/gi

export function uniqueArgNames(names: readonly string[]): string[] {
  return [...new Set(names.map(item => item.trim().replace(/^-+/, '').replaceAll('-', '_')).filter(item => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(item)))]
}

export function missingRequiredArgs(error: unknown, known: readonly string[] = []): string[] {
  const blob = errorText(error)
  const found = new Set<string>()
  REQUIRED_ARG.lastIndex = 0
  for (const match of blob.matchAll(REQUIRED_ARG)) found.add(match[1]!)
  for (const name of known) {
    const dest = name.trim()
    if (dest !== '' && blob.includes(dest)) found.add(dest)
  }
  return uniqueArgNames([...found])
}

export function isGithubSourceMisreadAsRemote(error: unknown): boolean {
  return errorText(error).toLowerCase().includes('remote mcp installation requires smithery:')
}

export function uniqueEnvNames(names: readonly string[]): string[] {
  return usableEnvNames(names)
}

export function githubIdentity(repository: string, revision: string): { owner: string; repo: string; revision: string; repositoryUrl: string } | undefined {
  if (!SHA.test(revision)) return undefined
  const trimmed = repository.trim().replace(/\.git$/i, '')
  const fromUrl = trimmed.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)/i)
  const fromSlug = trimmed.match(/^([^/]+)\/([^/]+)$/)
  const owner = (fromUrl?.[1] ?? fromSlug?.[1] ?? '').trim()
  const repo = (fromUrl?.[2] ?? fromSlug?.[2] ?? '').trim()
  if (owner === '' || repo === '') return undefined
  return { owner, repo, revision, repositoryUrl: `https://github.com/${owner}/${repo}` }
}

export function sourceSpecifier(pin: SourceFallbackPin): string | undefined {
  const identity = githubIdentity(pin.repository, pin.revision)
  if (identity === undefined) return undefined
  const path = pin.directory !== undefined && pin.directory !== '' && pin.directory !== '.'
    ? `?path=${encodeURIComponent(pin.directory)}`
    : ''
  return `github:${identity.owner}/${identity.repo}${path}#${identity.revision}`
}

export function classifyQaOutcome(input: {
  registryPassed?: boolean
  sourcePassed?: boolean
  envRefs?: readonly string[]
  failed?: boolean
}): QaOutcome {
  if (input.failed === true && input.registryPassed !== true && input.sourcePassed !== true) return 'failed'
  if ((input.envRefs ?? []).length > 0 && (input.registryPassed === true || input.sourcePassed === true)) return 'configure'
  if (input.registryPassed === true) return 'registry_ok'
  if (input.sourcePassed === true) return 'source_ok'
  return 'failed'
}

export function exactPackageVersion(packageName: string, version: string, kind: 'npm' | 'python'): string {
  if (packageName.trim() === '' || !(kind === 'python' ? isExactPythonVersion(version) : VERSION.test(version))) throw new Error('landed identity must be an exact package@version')
  return kind === 'npm' ? `${packageName}@${version}` : `${packageName}==${version}`
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.message}\n${error.stack ?? ''}`
  return String(error)
}
