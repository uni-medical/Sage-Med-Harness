import { lstat, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { ArchiveArtifactSpec, ArgvPart, BinaryArtifactSpec, BinaryPlatform, ForgeSpec, ParameterSpec, ProviderPlan, ToolSpec } from './types.js'

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const PROVIDER_ID = /^[a-z][a-z0-9-]{1,62}$/
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const PYTHON_MODULE = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/
const PINNED_REQUIREMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9_,.-]+\])?==[^\s=]+$/
const SHA256 = /^[a-f0-9]{64}$/
const EXECUTABLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const BINARY_PLATFORMS = new Set<BinaryPlatform>(['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'])

function safeArchivePath(value: unknown, label: string): string {
  const path = text(value, label)
  if (path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) throw new Error(`${label} must be a relative POSIX path`)
  const segments = path.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) throw new Error(`${label} contains an unsafe path segment`)
  return path
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}.${key} is not supported`)
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty string`)
  return value
}

function optionalTexts(value: unknown, label: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error(`${label} must be an array of strings`)
  return value
}

function parseParameter(value: unknown, label: string): ParameterSpec {
  const source = record(value, label)
  exactKeys(source, ['type', 'description', 'required', 'items'], label)
  const type = text(source.type, `${label}.type`)
  if (!['string', 'number', 'integer', 'boolean', 'json', 'array'].includes(type)) throw new Error(`${label}.type is not supported`)
  if (source.required !== undefined && source.required !== true) throw new Error(`${label}.required must be true when present`)
  const result: ParameterSpec = { type: type as ParameterSpec['type'] }
  if (source.description !== undefined) result.description = text(source.description, `${label}.description`)
  if (source.required === true) result.required = true
  if (source.items !== undefined) {
    if (type !== 'array') throw new Error(`${label}.items is only valid for array parameters`)
    const items = record(source.items, `${label}.items`)
    exactKeys(items, ['type'], `${label}.items`)
    const itemType = text(items.type, `${label}.items.type`)
    if (!['string', 'number', 'integer', 'boolean', 'json'].includes(itemType)) throw new Error(`${label}.items.type is not supported`)
    result.items = { type: itemType as Exclude<ParameterSpec['type'], 'array'> }
  }
  return result
}

function parseArgv(value: unknown, parameters: Record<string, ParameterSpec>, label: string): ArgvPart {
  const source = record(value, label)
  const kind = text(source.kind, `${label}.kind`)
  if (kind === 'literal') {
    exactKeys(source, ['kind', 'value'], label)
    return { kind, value: text(source.value, `${label}.value`) }
  }
  if (kind === 'positional') {
    exactKeys(source, ['kind', 'argument'], label)
    const argument = text(source.argument, `${label}.argument`)
    if (parameters[argument] === undefined) throw new Error(`${label}.argument references unknown parameter ${argument}`)
    return { kind, argument }
  }
  if (kind === 'option' || kind === 'flag') {
    exactKeys(source, ['kind', 'name', 'argument'], label)
    const argument = text(source.argument, `${label}.argument`)
    if (parameters[argument] === undefined) throw new Error(`${label}.argument references unknown parameter ${argument}`)
    if (kind === 'flag' && parameters[argument]?.type !== 'boolean') throw new Error(`${label}.argument must reference a boolean parameter`)
    return { kind, name: text(source.name, `${label}.name`), argument }
  }
  throw new Error(`${label}.kind is not supported`)
}

function parseTool(value: unknown, index: number): ToolSpec {
  const label = `provider.tools[${index}]`
  const source = record(value, label)
  exactKeys(source, ['name', 'description', 'parameters', 'argv', 'output', 'timeoutMs'], label)
  const name = text(source.name, `${label}.name`)
  if (!TOOL_NAME.test(name)) throw new Error(`${label}.name is invalid`)
  const parameterSource = record(source.parameters, `${label}.parameters`)
  const parameters = Object.fromEntries(Object.entries(parameterSource).map(([key, child]) => {
    if (!TOOL_NAME.test(key)) throw new Error(`${label}.parameters.${key} has an invalid name`)
    return [key, parseParameter(child, `${label}.parameters.${key}`)]
  }))
  if (!Array.isArray(source.argv)) throw new Error(`${label}.argv must be an array`)
  const output = text(source.output, `${label}.output`)
  if (output !== 'text' && output !== 'json') throw new Error(`${label}.output must be text or json`)
  const tool: ToolSpec = {
    name,
    description: text(source.description, `${label}.description`),
    parameters,
    argv: source.argv.map((part, argvIndex) => parseArgv(part, parameters, `${label}.argv[${argvIndex}]`)),
    output,
  }
  if (source.timeoutMs !== undefined) {
    if (!Number.isInteger(source.timeoutMs) || (source.timeoutMs as number) < 1) throw new Error(`${label}.timeoutMs must be a positive integer`)
    tool.timeoutMs = source.timeoutMs as number
  }
  return tool
}

/** Parse and validate one Forge specification value. */
export function parseForgeSpec(raw: unknown): ForgeSpec {
  const source = record(raw, 'spec')
  exactKeys(source, ['schemaVersion', 'package', 'provider', 'verification'], 'spec')
  if (source.schemaVersion !== 1) throw new Error('schemaVersion must be 1')
  const packageSource = record(source.package, 'package')
  exactKeys(packageSource, ['name', 'version', 'description', 'license'], 'package')
  const packageName = text(packageSource.name, 'package.name')
  if (!PACKAGE_NAME.test(packageName)) throw new Error('package.name is not a valid npm package name')
  const version = text(packageSource.version, 'package.version')
  if (!VERSION.test(version)) throw new Error('package.version must be an explicit semantic version')

  const providerSource = record(source.provider, 'provider')
  exactKeys(providerSource, ['id', 'runtime', 'tools'], 'provider')
  const providerId = text(providerSource.id, 'provider.id')
  if (!PROVIDER_ID.test(providerId)) throw new Error('provider.id must be a lowercase hyphenated identifier')
  const runtimeSource = record(providerSource.runtime, 'provider.runtime')
  const kind = text(runtimeSource.kind, 'provider.runtime.kind')
  let runtime: ForgeSpec['provider']['runtime']
  if (kind === 'cli') {
    exactKeys(runtimeSource, ['kind', 'command', 'prefixArgs'], 'provider.runtime')
    runtime = { kind, command: text(runtimeSource.command, 'provider.runtime.command') }
    const prefixArgs = optionalTexts(runtimeSource.prefixArgs, 'provider.runtime.prefixArgs')
    if (prefixArgs.length > 0) runtime.prefixArgs = prefixArgs
  } else if (kind === 'python') {
    exactKeys(runtimeSource, ['kind', 'python', 'requirements', 'entrypoint'], 'provider.runtime')
    const requirements = optionalTexts(runtimeSource.requirements, 'provider.runtime.requirements')
    for (const requirement of requirements) if (!PINNED_REQUIREMENT.test(requirement)) throw new Error(`provider.runtime.requirements contains an unpinned requirement: ${requirement}`)
    const entrypointSource = record(runtimeSource.entrypoint, 'provider.runtime.entrypoint')
    const entrypointKind = text(entrypointSource.kind, 'provider.runtime.entrypoint.kind')
    if (entrypointKind === 'script') {
      exactKeys(entrypointSource, ['kind', 'path'], 'provider.runtime.entrypoint')
      runtime = { kind, python: text(runtimeSource.python, 'provider.runtime.python'), requirements, entrypoint: { kind: entrypointKind, path: text(entrypointSource.path, 'provider.runtime.entrypoint.path') } }
    } else if (entrypointKind === 'module') {
      exactKeys(entrypointSource, ['kind', 'module'], 'provider.runtime.entrypoint')
      const module = text(entrypointSource.module, 'provider.runtime.entrypoint.module')
      if (!PYTHON_MODULE.test(module)) throw new Error('provider.runtime.entrypoint.module is invalid')
      if (requirements.length === 0) throw new Error('a Python module entrypoint requires at least one pinned requirement')
      runtime = { kind, python: text(runtimeSource.python, 'provider.runtime.python'), requirements, entrypoint: { kind: entrypointKind, module } }
    } else {
      throw new Error('provider.runtime.entrypoint.kind is not supported')
    }
  } else if (kind === 'npm-cli') {
    exactKeys(runtimeSource, ['kind', 'source', 'bin'], 'provider.runtime')
    const npmSource = record(runtimeSource.source, 'provider.runtime.source')
    const sourceKind = text(npmSource.kind, 'provider.runtime.source.kind')
    const name = text(npmSource.name, 'provider.runtime.source.name')
    if (!PACKAGE_NAME.test(name)) throw new Error('provider.runtime.source.name is not a valid npm package name')
    const npmVersion = text(npmSource.version, 'provider.runtime.source.version')
    if (!VERSION.test(npmVersion)) throw new Error('provider.runtime.source.version must be an explicit semantic version')
    if (sourceKind === 'registry') {
      exactKeys(npmSource, ['kind', 'name', 'version'], 'provider.runtime.source')
      runtime = { kind, source: { kind: sourceKind, name, version: npmVersion }, bin: text(runtimeSource.bin, 'provider.runtime.bin') }
    } else if (sourceKind === 'tarball') {
      exactKeys(npmSource, ['kind', 'name', 'version', 'path', 'sha256'], 'provider.runtime.source')
      const sha256 = text(npmSource.sha256, 'provider.runtime.source.sha256')
      if (!SHA256.test(sha256)) throw new Error('provider.runtime.source.sha256 must be a lowercase SHA-256 digest')
      runtime = {
        kind,
        source: { kind: sourceKind, name, version: npmVersion, path: text(npmSource.path, 'provider.runtime.source.path'), sha256 },
        bin: text(runtimeSource.bin, 'provider.runtime.bin'),
      }
    } else {
      throw new Error('provider.runtime.source.kind must be registry or tarball')
    }
  } else if (kind === 'binary-cli') {
    exactKeys(runtimeSource, ['kind', 'maxBytes', 'downloadTimeoutMs', 'artifacts', 'prefixArgs'], 'provider.runtime')
    if (!Number.isInteger(runtimeSource.maxBytes) || (runtimeSource.maxBytes as number) < 1) throw new Error('provider.runtime.maxBytes must be a positive integer')
    if (!Number.isInteger(runtimeSource.downloadTimeoutMs) || (runtimeSource.downloadTimeoutMs as number) < 1) throw new Error('provider.runtime.downloadTimeoutMs must be a positive integer')
    if (!Array.isArray(runtimeSource.artifacts) || runtimeSource.artifacts.length === 0) throw new Error('provider.runtime.artifacts must be a non-empty array')
    const artifacts = runtimeSource.artifacts.map((value, index): BinaryArtifactSpec => {
      const label = `provider.runtime.artifacts[${index}]`
      const artifact = record(value, label)
      exactKeys(artifact, ['platform', 'executable', 'source'], label)
      const platform = text(artifact.platform, `${label}.platform`)
      if (!BINARY_PLATFORMS.has(platform as BinaryPlatform)) throw new Error(`${label}.platform is not supported`)
      const executable = text(artifact.executable, `${label}.executable`)
      if (!EXECUTABLE_NAME.test(executable)) throw new Error(`${label}.executable must be a filename without path separators`)
      const binarySource = record(artifact.source, `${label}.source`)
      const binarySourceKind = text(binarySource.kind, `${label}.source.kind`)
      const sha256 = text(binarySource.sha256, `${label}.source.sha256`)
      if (!SHA256.test(sha256)) throw new Error(`${label}.source.sha256 must be a lowercase SHA-256 digest`)
      if (binarySourceKind === 'file') {
        exactKeys(binarySource, ['kind', 'path', 'sha256'], `${label}.source`)
        return { platform: platform as BinaryPlatform, executable, source: { kind: binarySourceKind, path: text(binarySource.path, `${label}.source.path`), sha256 } }
      }
      if (binarySourceKind === 'url') {
        exactKeys(binarySource, ['kind', 'url', 'sha256'], `${label}.source`)
        const url = text(binarySource.url, `${label}.source.url`)
        let parsed: URL
        try { parsed = new URL(url) } catch { throw new Error(`${label}.source.url is invalid`) }
        if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') throw new Error(`${label}.source.url must be HTTPS, credential-free, and without query or fragment`)
        return { platform: platform as BinaryPlatform, executable, source: { kind: binarySourceKind, url, sha256 } }
      }
      throw new Error(`${label}.source.kind must be file or url`)
    })
    if (new Set(artifacts.map(artifact => artifact.platform)).size !== artifacts.length) throw new Error('provider.runtime.artifacts contains duplicate platforms')
    runtime = { kind, maxBytes: runtimeSource.maxBytes as number, downloadTimeoutMs: runtimeSource.downloadTimeoutMs as number, artifacts }
    const prefixArgs = optionalTexts(runtimeSource.prefixArgs, 'provider.runtime.prefixArgs')
    if (prefixArgs.length > 0) runtime.prefixArgs = prefixArgs
  } else if (kind === 'archive-cli') {
    exactKeys(runtimeSource, ['kind', 'format', 'maxArchiveBytes', 'maxExtractedBytes', 'downloadTimeoutMs', 'stripComponents', 'artifacts', 'prefixArgs'], 'provider.runtime')
    if (runtimeSource.format !== 'tar.gz') throw new Error('provider.runtime.format must be tar.gz')
    for (const field of ['maxArchiveBytes', 'maxExtractedBytes', 'downloadTimeoutMs'] as const) {
      if (!Number.isInteger(runtimeSource[field]) || (runtimeSource[field] as number) < 1) throw new Error(`provider.runtime.${field} must be a positive integer`)
    }
    if (!Number.isInteger(runtimeSource.stripComponents) || (runtimeSource.stripComponents as number) < 0) throw new Error('provider.runtime.stripComponents must be a non-negative integer')
    if (!Array.isArray(runtimeSource.artifacts) || runtimeSource.artifacts.length === 0) throw new Error('provider.runtime.artifacts must be a non-empty array')
    const artifacts = runtimeSource.artifacts.map((value, index): ArchiveArtifactSpec => {
      const label = `provider.runtime.artifacts[${index}]`
      const artifact = record(value, label)
      exactKeys(artifact, ['platform', 'executable', 'source'], label)
      const platform = text(artifact.platform, `${label}.platform`)
      if (!BINARY_PLATFORMS.has(platform as BinaryPlatform)) throw new Error(`${label}.platform is not supported`)
      const executable = safeArchivePath(artifact.executable, `${label}.executable`)
      const archiveSource = record(artifact.source, `${label}.source`)
      const archiveSourceKind = text(archiveSource.kind, `${label}.source.kind`)
      const sha256 = text(archiveSource.sha256, `${label}.source.sha256`)
      if (!SHA256.test(sha256)) throw new Error(`${label}.source.sha256 must be a lowercase SHA-256 digest`)
      if (archiveSourceKind === 'file') {
        exactKeys(archiveSource, ['kind', 'path', 'sha256'], `${label}.source`)
        const path = text(archiveSource.path, `${label}.source.path`)
        if (!path.endsWith('.tgz') && !path.endsWith('.tar.gz')) throw new Error(`${label}.source.path must end with .tgz or .tar.gz`)
        return { platform: platform as BinaryPlatform, executable, source: { kind: archiveSourceKind, path, sha256 } }
      }
      if (archiveSourceKind === 'url') {
        exactKeys(archiveSource, ['kind', 'url', 'sha256'], `${label}.source`)
        const url = text(archiveSource.url, `${label}.source.url`)
        let parsed: URL
        try { parsed = new URL(url) } catch { throw new Error(`${label}.source.url is invalid`) }
        if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') throw new Error(`${label}.source.url must be HTTPS, credential-free, and without query or fragment`)
        return { platform: platform as BinaryPlatform, executable, source: { kind: archiveSourceKind, url, sha256 } }
      }
      throw new Error(`${label}.source.kind must be file or url`)
    })
    if (new Set(artifacts.map(artifact => artifact.platform)).size !== artifacts.length) throw new Error('provider.runtime.artifacts contains duplicate platforms')
    runtime = {
      kind,
      format: 'tar.gz',
      maxArchiveBytes: runtimeSource.maxArchiveBytes as number,
      maxExtractedBytes: runtimeSource.maxExtractedBytes as number,
      downloadTimeoutMs: runtimeSource.downloadTimeoutMs as number,
      stripComponents: runtimeSource.stripComponents as number,
      artifacts,
    }
    const prefixArgs = optionalTexts(runtimeSource.prefixArgs, 'provider.runtime.prefixArgs')
    if (prefixArgs.length > 0) runtime.prefixArgs = prefixArgs
  } else {
    throw new Error('provider.runtime.kind must be cli, python, npm-cli, binary-cli, or archive-cli')
  }
  if (!Array.isArray(providerSource.tools) || providerSource.tools.length === 0) throw new Error('provider.tools must be a non-empty array')
  const tools = providerSource.tools.map(parseTool)
  if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error('provider.tools contains duplicate names')

  const verificationSource = record(source.verification, 'verification')
  exactKeys(verificationSource, ['smoke'], 'verification')
  const smokeSource = record(verificationSource.smoke, 'verification.smoke')
  exactKeys(smokeSource, ['tool', 'arguments'], 'verification.smoke')
  const smokeTool = text(smokeSource.tool, 'verification.smoke.tool')
  if (!tools.some(tool => tool.name === smokeTool)) throw new Error('verification.smoke.tool does not name a declared tool')
  const smokeArguments = record(smokeSource.arguments, 'verification.smoke.arguments')

  const spec: ForgeSpec = {
    schemaVersion: 1,
    package: {
      name: packageName,
      version,
      description: text(packageSource.description, 'package.description'),
      license: text(packageSource.license, 'package.license'),
    },
    provider: { id: providerId, runtime, tools },
    verification: { smoke: { tool: smokeTool, arguments: smokeArguments } },
  }
  return spec
}

/** Parse and validate a Forge JSON file without executing referenced code. */
export async function loadSpec(path: string): Promise<{ spec: ForgeSpec; specDirectory: string }> {
  const raw = JSON.parse(await readFile(path, 'utf8')) as unknown
  return { spec: parseForgeSpec(raw), specDirectory: dirname(resolve(path)) }
}

async function resolveSafeFile(specDirectory: string, path: string, label: string): Promise<string> {
  if (isAbsolute(path)) throw new Error(`${label} path must be relative to the spec file`)
  const candidate = resolve(specDirectory, path)
  const rel = relative(specDirectory, candidate)
  if (rel === '..' || rel.startsWith(`..\\`) || rel.startsWith('../')) throw new Error(`${label} path escapes the spec directory`)
  const info = await lstat(candidate)
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`${label} must be a regular non-symlink file`)
  const root = await realpath(specDirectory)
  const actual = await realpath(candidate)
  const actualRel = relative(root, actual)
  if (actualRel === '..' || actualRel.startsWith(`..\\`) || actualRel.startsWith('../')) throw new Error(`${label} resolves outside the spec directory`)
  return actual
}

/** Resolve a script only when it is a regular, non-symlink file inside the spec directory. */
export async function resolveSafeScript(specDirectory: string, path: string): Promise<string> {
  return await resolveSafeFile(specDirectory, path, 'Python script')
}

/** Resolve a pinned npm tarball only when it is a regular file inside the spec directory. */
export async function resolveSafeTarball(specDirectory: string, path: string): Promise<string> {
  if (!path.endsWith('.tgz')) throw new Error('npm tarball path must end with .tgz')
  return await resolveSafeFile(specDirectory, path, 'npm tarball')
}

/** Resolve a local binary only when it is a regular, non-symlink file inside the spec directory. */
export async function resolveSafeBinary(specDirectory: string, path: string): Promise<string> {
  return await resolveSafeFile(specDirectory, path, 'binary artifact')
}

/** Resolve a local archive only when it is a regular, non-symlink file inside the spec directory. */
export async function resolveSafeArchive(specDirectory: string, path: string): Promise<string> {
  return await resolveSafeFile(specDirectory, path, 'archive artifact')
}

/** Narrow a validated spec into the runtime plan written to the bundle. */
export function planFromSpec(spec: ForgeSpec, runtimeHash: string): ProviderPlan {
  let runtime: ProviderPlan['runtime']
  if (spec.provider.runtime.kind === 'cli') {
    runtime = spec.provider.runtime
  } else if (spec.provider.runtime.kind === 'binary-cli') {
    runtime = {
      ...spec.provider.runtime,
      artifacts: spec.provider.runtime.artifacts.map(artifact => artifact.source.kind === 'file'
        ? { ...artifact, source: { ...artifact.source, path: `artifacts/${artifact.platform}/${artifact.executable}` } }
        : artifact),
    }
  } else if (spec.provider.runtime.kind === 'archive-cli') {
    runtime = {
      ...spec.provider.runtime,
      artifacts: spec.provider.runtime.artifacts.map(artifact => artifact.source.kind === 'file'
        ? { ...artifact, source: { ...artifact.source, path: `artifacts/${artifact.platform}/archive.tar.gz` } }
        : artifact),
    }
  } else if (spec.provider.runtime.kind === 'npm-cli') {
    runtime = spec.provider.runtime.source.kind === 'tarball'
      ? { ...spec.provider.runtime, source: { ...spec.provider.runtime.source, path: 'artifacts/cli.tgz' } }
      : { ...spec.provider.runtime, source: spec.provider.runtime.source }
  } else if (spec.provider.runtime.entrypoint.kind === 'script') {
    runtime = { ...spec.provider.runtime, entrypoint: { kind: 'script', path: 'python/tool.py' } }
  } else {
    runtime = { ...spec.provider.runtime, entrypoint: spec.provider.runtime.entrypoint }
  }
  return {
    schemaVersion: 1,
    providerId: spec.provider.id,
    runtimeHash,
    runtime,
    tools: spec.provider.tools,
    smoke: spec.verification.smoke,
  }
}
