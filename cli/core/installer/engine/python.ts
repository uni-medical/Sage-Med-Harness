// LOCKED: false

import { createHash } from 'node:crypto'
import { pythonProviderEnvironment } from '../runtime/provider-process-environment.js'
import { access, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse, stringify } from 'yaml'
import { probeStdioMcpTools } from '../runtime/mcp.js'
import { ConfigureRequiredError, isConfigureFailure, isExactPythonVersion, missingEnvNames, missingRequiredArgs, type SourceFallbackPin } from './source-fallback.js'
import type { CatalogEntry, InstallStageReport } from '../../catalog/marketplace-types.js'
import { remainingProcessTimeout, run } from '../../shared/process.js'
import { inferEnvGroup, prewarmPythonEnvGroups, PYTHON_ENV_GROUPS } from '../runtime/env-groups.js'
import { selectPythonInterpreter } from '../runtime/python-interpreter-selection.js'
import { createInstallStageReport } from './install-stage-tracker.js'
import { InstallOptions, InstallPlan, WheelConsoleScript } from './types.js'
import { LEGACY_FASTMCP_IMPORT, PYTHON_CONSOLE_LAUNCH, SAFE_COMMAND, SOURCE_PYTHON_CONTRACT_LEDGERS, TOOLUNIVERSE_FASTMCP_PIN, assertOwnedPath, beginStartupCheck, completeStartupCheck, dshHome, emitInstallStages, installExecution, isSafeRegularFile, localUnitPathAliases, providerEnvironment, providerTreeIntegrity, safeRelativeSourcePaths, startupRequested } from './shared.js'

export function validateResolvedPythonWheels(names: string[], rootWheel: string, label: string): void {
  if (names.length === 0 || !names.includes(rootWheel)) throw new Error(`${label} dependency resolution omitted the reviewed root wheel`)
  if (names.some(name => !name.toLowerCase().endsWith('.whl'))) throw new Error(`${label} dependency resolution must produce wheels only`)
}

function venvRootFromPython(python: string): string {
  const scripts = dirname(python)
  const folder = basename(scripts).toLowerCase()
  return folder === 'scripts' || folder === 'bin' ? dirname(scripts) : scripts
}

export function venvSitePackages(python: string): string {
  const root = venvRootFromPython(python)
  return process.platform === 'win32' ? join(root, 'Lib', 'site-packages') : join(root, 'lib', 'site-packages')
}

export function providerVenvEnvironment(python: string): NodeJS.ProcessEnv {
  const env = pythonProviderEnvironment()
  env.VIRTUAL_ENV = venvRootFromPython(python)
  env.PYTHONNOUSERSITE = '1'
  env.PYTHONSAFEPATH = '1'
  env.PYTHONPATH = venvSitePackages(python)
  env.PIP_USER = '0'
  env.PIP_EXTRA_INDEX_URL = 'https://pypi.org/simple'
  return env
}

export function venvPipCommand(python: string, args: readonly string[]): string[] {
  return [python, '-m', 'pip', ...args.slice(0, 1), ...(args[0] === 'install' && !args.includes('--no-compile') ? ['--no-compile'] : []), ...args.slice(1)]
}

export async function ensureVenvPip(python: string, runner: typeof run, cwd: string): Promise<void> {
  await runner([python, '-m', 'ensurepip', '--upgrade'], { cwd, env: providerVenvEnvironment(python), timeoutMs: 120_000 })
}

export function envGroupBaseVenv(home: string, group: string): string {
  return join(home, 'dsh-med', 'env-bases', group, 'venv')
}

export async function cloneEnvGroupVenv(
  dest: string,
  home: string,
  requirements: readonly string[] = [],
  packageName?: string,
  runner?: typeof run,
): Promise<boolean> {
  const group = inferEnvGroup({
    type: 'mcp',
    pythonRequirements: requirements,
    ...(packageName === undefined || packageName === '' ? {} : { packageName, specifier: `pypi:${packageName}` }),
  })
  if (!PYTHON_ENV_GROUPS.has(group)) return false
  if (runner !== undefined && !(await prewarmPythonEnvGroups(home, [group], runner)).includes(group)) return false
  const source = envGroupBaseVenv(home, group)
  const python = process.platform === 'win32' ? join(source, 'Scripts', 'python.exe') : join(source, 'bin', 'python')
  if (!await isSafeRegularFile(python)) return false
  await rm(dest, { recursive: true, force: true }).catch(() => undefined)
  await cp(source, dest, { recursive: true })
  return await isSafeRegularFile(process.platform === 'win32' ? join(dest, 'Scripts', 'python.exe') : join(dest, 'bin', 'python'))
}

export async function isolatedVenvCwd(python: string): Promise<string> {
  const isolated = join(venvRootFromPython(python), '.dsh-pin-cwd')
  await mkdir(isolated, { recursive: true })
  return isolated
}

export async function currentPythonWheelTags(options: InstallOptions): Promise<Set<string>> {
  const runner = options.run ?? run
  const cwd = resolve(options.cwd ?? process.cwd())
  const python = await pythonCommand(runner, cwd)
  const script = "import json\ntry:\n from packaging.tags import sys_tags\nexcept ImportError:\n from pip._vendor.packaging.tags import sys_tags\nprint(json.dumps([str(tag) for tag in sys_tags()]))"
  const result = await runner([...python, '-c', script], { cwd, env: providerEnvironment(), timeoutMs: 30_000 })
  if (result.exitCode !== 0) throw new Error(`could not determine compatible Python wheel tags: ${result.stderr.trim() || result.stdout.trim()}`)
  let raw: unknown
  try { raw = JSON.parse(result.stdout) } catch { throw new Error('Python returned invalid wheel compatibility tags') }
  if (!Array.isArray(raw) || raw.length === 0 || raw.some(tag => typeof tag !== 'string' || !/^[A-Za-z0-9_.]+-[A-Za-z0-9_.]+-[A-Za-z0-9_.]+$/.test(tag))) throw new Error('Python returned invalid wheel compatibility tags')
  return new Set(raw as string[])
}

export function wheelMatchesTags(filename: string, supported: ReadonlySet<string>): boolean {
  if (!filename.toLowerCase().endsWith('.whl')) return false
  const fields = filename.slice(0, -4).split('-')
  if (fields.length < 5) return false
  const [pythonTags, abiTags, platformTags] = fields.slice(-3)
  return pythonTags!.split('.').some(python => abiTags!.split('.').some(abi => platformTags!.split('.').some(platform => supported.has(`${python}-${abi}-${platform}`))))
}

export async function selectPypiCliWheel(wheels: Record<string, unknown>[], packageName: string, version: string, options: InstallOptions): Promise<{ wheel: Record<string, unknown>; bytes: Uint8Array }> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-med-pypi-select-'))
  try {
    const runner = options.run ?? run
    const python = await pythonCommand(runner, directory)
    const selected = await runner([...python, '-m', 'pip', 'download', '--disable-pip-version-check', '--no-input', '--only-binary=:all:', '--no-deps', '--dest', directory, `${packageName}==${version}`], { cwd: directory, env: providerEnvironment(), timeoutMs: 600_000 })
    if (selected.exitCode !== 0) throw new Error(`PyPI does not publish a pip-compatible binary wheel: ${selected.stderr.trim() || selected.stdout.trim()}`)
    const names = (await readdir(directory)).filter(name => name.toLowerCase().endsWith('.whl'))
    if (names.length !== 1) throw new Error('pip did not select exactly one PyPI wheel')
    const wheel = wheels.find(candidate => candidate.filename === names[0])
    if (wheel === undefined) throw new Error('pip-selected wheel is missing from PyPI metadata')
    const info = await stat(join(directory, names[0]!))
    if (!info.isFile() || info.size > 128 * 1024 * 1024) throw new Error('PyPI CLI wheel exceeds 128 MiB')
    const bytes = await readFile(join(directory, names[0]!))
    return { wheel, bytes }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function inspectWheelConsoleScripts(bytes: Uint8Array, filename: string, options: InstallOptions): Promise<WheelConsoleScript[]> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-med-wheel-inspect-'))
  const path = join(directory, filename)
  try {
    await writeFile(path, bytes, { flag: 'wx' })
    const runner = options.run ?? run
    const python = await pythonCommand(runner, directory)
    const script = "import configparser,json,posixpath,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as wheel:\n infos=wheel.infolist()\n if len(infos)>10000 or sum(len(info.filename.encode('utf-8')) for info in infos)>4194304: raise SystemExit('wheel metadata exceeds safety limits')\n names=[info for info in infos if info.filename.endswith('.dist-info/entry_points.txt')]\n if len(names)>1: raise SystemExit('multiple entry_points.txt files')\n scripts={posixpath.basename(info.filename):None for info in infos if '.data/scripts/' in info.filename and not info.is_dir()}\n if names:\n  if names[0].file_size>1048576 or names[0].compress_size>1048576: raise SystemExit('entry_points.txt exceeds safety limits')\n  data=wheel.read(names[0]).decode('utf-8')\n  parser=configparser.ConfigParser(interpolation=None); parser.optionxform=str; parser.read_string(data)\n  if parser.has_section('console_scripts'):\n   for name,target in parser['console_scripts'].items(): scripts[name]=target.strip()\n print(json.dumps([{'name':name,'target':scripts[name]} for name in sorted(scripts)]))"
    const result = await runner([...python, '-c', script, path], { cwd: directory, env: providerEnvironment(), timeoutMs: 30_000 })
    if (result.exitCode !== 0) throw new Error(`could not inspect Python wheel console scripts: ${result.stderr.trim() || result.stdout.trim()}`)
    let raw: unknown
    try { raw = JSON.parse(result.stdout) } catch { throw new Error('Python wheel console script inspection returned invalid JSON') }
    if (!Array.isArray(raw) || raw.some(value => value === null || typeof value !== 'object' || Array.isArray(value)
      || typeof (value as { name?: unknown }).name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test((value as { name: string }).name)
      || ((value as { target?: unknown }).target !== null && typeof (value as { target?: unknown }).target !== 'string'))) throw new Error('Python wheel declares invalid console scripts')
    return (raw as Array<{ name: string; target: string | null }>).map(value => ({ name: value.name, ...(value.target === null ? {} : { target: value.target }) }))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export function mergedPythonRequirements(catalog?: CatalogEntry, pin?: SourceFallbackPin): string[] | undefined {
  const rows = [...new Set([
    ...(catalog?.install.pythonRequirements ?? []),
    ...(pin?.pythonRequirements ?? []),
  ].map(item => item.trim()).filter(item => item !== ''))]
  return rows.length === 0 ? undefined : rows
}

export function groupingPythonRequirements(manifest: string, selectedExtras: readonly string[] = []): string[] {
  return pyprojectDependencySpecs(manifest, selectedExtras).filter(item => /^(?:mcp|fastmcp|pydantic-ai|opentelemetry)\b/i.test(item.trim()))
}

export async function probeStdioMcpToolsOrConfigure(
  command: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ tools: string[] }> {
  if (!startupRequested()) return { tools: [] }
  beginStartupCheck()
  try {
    const result = await probeStdioMcpTools(command, args, options)
    completeStartupCheck(`mcp-initialize-tools-list:${command}`)
    return result
  } catch (error) {
    const blob = error instanceof Error ? error.message : String(error)
    const names = missingEnvNames(blob)
    const args = missingRequiredArgs(error)
    if (args.length > 0 || names.length > 0 && isConfigureFailure(error, names)) throw new ConfigureRequiredError(names, args)
    throw error
  }
}

export function isPythonStdioMcp(plan: InstallPlan): boolean {
  return plan.type === 'mcp' && ['github-python', 'github-pypi', 'pypi', 'generated-mcp'].includes(plan.details.providerKind ?? '')
}

export function isFastMcpIncompatibility(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)
  if (/\b(?:SyntaxError|IndentationError|TabError):/.test(text)) return false
  if (isStandaloneFastMcpFailure(error)) return false
  if (/AttributeError: 'Server' object has no attribute '(?:list_tools|call_tool|set_logging_level|get_capabilities|create_initialization_options)'/.test(text)) return true
  return /mcp\.server\.fastmcp|FastMCP was renamed|No module named 'mcp\.server\.fastmcp'|unexpected keyword argument 'description'|FastMCP\.__init__|AttributeError:? Meta|FastMCP is missing from|issubclass\(\) arg 1 must be a class|cannot import name 'McpError'|Did you mean MCPError/i.test(text)
}

export function isStandaloneFastMcpFailure(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)
  return /mcp\.server\.request_state|mcp\.shared\.tool_name_validation|Install `fastmcp`|fastmcp-slim\[server\]|FastMCP server support is not installed|SERVER_SUPPORT/i.test(text)
}

export function fastMcpStandalonePinForError(text: string): string | undefined {
  if (/cannot import name 'PrivateKeyJWTClientAuthenticator'/i.test(text)) return TOOLUNIVERSE_FASTMCP_PIN
  return undefined
}

export function assertPythonImportSyntax(result: { exitCode: number; stdout: string; stderr: string }): void {
  const details = `${result.stdout}\n${result.stderr}`
  if (result.exitCode !== 0 && /\b(?:SyntaxError|IndentationError|TabError):/.test(details)) {
    throw new Error(`Python provider import has invalid syntax: ${details.trim().slice(-6000)}`)
  }
}

export function preferredPythonRetry(error: string): '3.12' | '3.13' | undefined {
  if (/Requires-Python|requires a different Python/i.test(error) && /3\.13/.test(error)) return '3.13'
  if (/metadata-generation-failed|mesonbuild/i.test(error) && /numpy/i.test(error)) return '3.12'
  return undefined
}

export function relaxNumpyPinForCurrentPython(manifest: string, pythonMinor: number): string {
  if (pythonMinor < 13) return manifest
  return manifest
    .replace(/("numpy\s*>=\s*[^"]+),<\s*2(?:\.0)?"/gi, '$1"')
    .replace(/('numpy\s*>=\s*[^']+),<\s*2(?:\.0)?'/gi, "$1'")
}

export function mentionedPythonExtras(manifest: string, name: string): string[] {
  const escaped = normalizePythonName(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/-/g, '[-_.]')
  const match = manifest.match(new RegExp(`${escaped}\\[([^\\]]+)\\]`, 'i'))
  return match?.[1]?.split(',').map(item => item.trim()).filter(item => item !== '') ?? []
}

export function withPythonExtras(directory: string, extras: readonly string[]): string {
  return extras.length === 0 ? directory : `${directory}[${[...new Set(extras)].join(',')}]`
}

export function pyprojectProjectIdentity(manifest: string): { name?: string; version?: string } {
  const name = manifest.match(/(?:^|\n)\s*name\s*=\s*["']([A-Za-z0-9][A-Za-z0-9._-]*)["']/)?.[1]
  const declaredVersion = manifest.match(/(?:^|\n)\s*version\s*=\s*["']([^"']+)["']/)?.[1]
  const version = declaredVersion !== undefined && isExactPythonVersion(declaredVersion) ? declaredVersion : undefined
  return { ...(name === undefined ? {} : { name }), ...(version === undefined ? {} : { version }) }
}

export function pyprojectConsoleScripts(manifest: string): string[] {
  const block = manifest.match(/\[project\.scripts\]([\s\S]*?)(?:\n\[|\s*$)/)
  if (block === null) return []
  return [...(block[1] ?? '').matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/gm)].map(match => match[1]!)
}

/** A bounded reader for TOML arrays of dependency strings. Quoted marker
 * operands and brackets belong to their string, never to the array syntax. */
function pyprojectStringArraySpecs(manifest: string, key: string): string[] {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)[ \\t]*${escaped}[ \\t]*=[ \\t]*\\[`).exec(manifest)
  if (match === null) return []
  let index = match.index + match[0].length
  const specs: string[] = []
  const invalid = (): never => { throw new Error('invalid Python compatibility requirement: malformed TOML dependency array') }
  const whitespace = (): void => {
    while (index < manifest.length) {
      if (/\s/.test(manifest[index]!)) { index++; continue }
      if (manifest[index] === '#') {
        while (index < manifest.length && manifest[index] !== '\n') index++
        continue
      }
      break
    }
  }
  while (index < manifest.length) {
    whitespace()
    if (manifest[index] === ']') return specs
    const quote = manifest[index++]
    if (quote !== '"' && quote !== "'") return invalid()
    if (manifest.slice(index, index + 2) === quote.repeat(2)) invalid()
    let value = ''
    let closed = false
    while (index < manifest.length) {
      let character = manifest[index++]!
      if (character === quote) { closed = true; break }
      if (character === '\r' || character === '\n' || character === '\0') invalid()
      if (quote === '"' && character === '\\') {
        const escape = manifest[index++]
        const simple: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' }
        if (escape !== undefined && Object.hasOwn(simple, escape)) character = simple[escape]!
        else if (escape === 'u' || escape === 'U') {
          const length = escape === 'u' ? 4 : 8
          const hexadecimal = manifest.slice(index, index + length)
          if (hexadecimal.length !== length || !/^[a-f\d]+$/i.test(hexadecimal)) invalid()
          index += length
          const point = Number.parseInt(hexadecimal, 16)
          if (point > 0x10ffff || point >= 0xd800 && point <= 0xdfff) invalid()
          character = String.fromCodePoint(point)
        } else invalid()
      }
      value += character
    }
    if (!closed || /[\0\r\n]/.test(value)) invalid()
    if (value !== '') specs.push(value)
    whitespace()
    if (manifest[index] === ']') return specs
    if (manifest[index++] !== ',') invalid()
  }
  return invalid()
}

/** The effective declarations are the project base plus explicitly selected
 * extras. Tool tables and unrelated optional groups cannot trigger repairs. */
function pyprojectTableBody(manifest: string, table: string): string | undefined {
  const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|\\n)[ \\t]*\\[${escaped}\\][ \\t]*(?:#[^\\r\\n]*)?\\r?\\n([\\s\\S]*?)(?=\\n[ \\t]*\\[|$)`).exec(manifest)?.[1]
}

export function pyprojectDependencySpecs(manifest: string, selectedExtras: readonly string[] = []): string[] {
  const project = pyprojectTableBody(manifest, 'project')
    ?? (/^(?:[^\n]*\n)*?[ \t]*\[/.test(manifest) ? '' : manifest)
  for (const extra of selectedExtras) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(extra)) throw new Error('invalid selected Python extra')
  }
  return [...new Set([...pyprojectStringArraySpecs(project, 'dependencies'),
    ...selectedExtras.flatMap(extra => pyprojectOptionalSpecs(manifest, extra))])]
}

export function pyprojectOptionalSpecs(manifest: string, extra: string): string[] {
  return pyprojectStringArraySpecs(pyprojectTableBody(manifest, 'project.optional-dependencies') ?? '', extra)
}

/** A commit for the CLI itself does not pin Git URLs declared by that CLI.
 * Inspect the same direct dependencies selected for pip, before creating a build environment. */
export function assertSourceCliGitPins(plan: InstallPlan, manifest: string, extras: readonly string[]) {
  if (plan.type !== 'cli' || !plan.requiresAllowUnreviewed) return
  for (const spec of pyprojectDependencySpecs(manifest, [...extras, 'export', 'web', 'cli'])) {
    const direct = /^(?:[a-z0-9._-]+(?:\[[^\]]+\])?\s*@\s*)?git\+(\S+)/i.exec(spec.trim())
    if (!direct) continue
    const [location, fragment, extra] = direct[1]!.split('#')
    if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/[^@?#\\%]+@[a-f0-9]{40}$/i.test(location!) ||
        extra !== undefined || fragment !== undefined && (!/^subdirectory=[a-z0-9._/-]+$/i.test(fragment) ||
          fragment.slice('subdirectory='.length).split('/').some(part => !part || part === '.' || part === '..'))) {
      throw new Error('source-python-component: direct Git dependency in pyproject.toml requires a public HTTPS URL and full 40-character commit. Review a pinned upstream revision before retrying.')
    }
  }
}

export function missingPythonModuleSpec(text: string): string | undefined {
  const match = /No module named ['"]([A-Za-z][A-Za-z0-9_]*)['"]/.exec(text)
  if (match === null) return undefined
  const name = match[1]!
  if (/^(?:pydantic_ai|mcp|fastmcp)$/.test(name)) return undefined
  const mapped: Record<string, string> = {
    markdown: 'markdown>=3.5',
    fastapi: 'fastapi>=0.125.0',
    uvicorn: 'uvicorn>=0.38.0',
    dotenv: 'python-dotenv>=1.0',
    yaml: 'pyyaml',
    dateutil: 'python-dateutil',
    PIL: 'pillow',
    cv2: 'opencv-python',
    sklearn: 'scikit-learn',
    bs4: 'beautifulsoup4',
    tencentcloud: 'tencentcloud-sdk-python-common==3.1.184',
  }
  return mapped[name] ?? name.replaceAll('_', '-')
}

export function dropUnavailablePythonDependencies(manifest: string, names: readonly string[]): string {
  let next = manifest
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    next = next.replace(new RegExp(`^\\s*["']${escaped}(?:\\[[^\\]]+\\])?[^"']*["'],?\\s*\\r?\\n`, 'gmi'), '')
  }
  return next
}

export function unavailablePythonDependencyNames(errorText: string): string[] {
  const names: string[] = []
  if (/chdb-core|no matching distributions available[\s\S]*\bchdb\b|\bchdb\b[\s\S]*no matching distributions/i.test(errorText)) {
    names.push('chdb', 'chdb-core')
  }
  return [...new Set(names)]
}

export function pythonCompatibilityConstraints(requirements: readonly string[]): string[] {
  // Constraints constrain the repair resolver; they do not enable optional extras
  // or replace the project's explicitly declared dependency versions.
  return [...new Set(requirements.flatMap(value => {
    if (/[\r\n]/.test(value)) throw new Error('invalid Python compatibility requirement')
    const match = value.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[A-Za-z0-9,._-]+\])?\s*((?:[<>=!~].*)?)$/)
    if (match === null || match[2] === '') return []
    return [`${match[1]}${match[2]}`]
  }))].sort()
}

/** FastMCP 2's metadata predates MCP SDK 2 and the removal of the experimental
 * OpenTelemetry events API. Resolve its compatible closure before installation,
 * so the saved wheel set can actually replay the environment. */
export function legacyFastMcpResolutionRequirements(requirements: readonly string[]): string[] {
  const fixedLegacy = requirements.some(value => /^fastmcp(?:\[[^\]]+\])?\s*(?:==|~=)\s*2\./i.test(value.trim()))
  if (!fixedLegacy) return []
  return ['mcp<2', 'opentelemetry-api<1.44', 'opentelemetry-sdk<1.44']
}

/** 数据：源码声明的依赖；算法：在首次解析时应用既有 SDK 1/FastMCP 2 策略，避免先安装新版再留下重叠文件。 */
export function sourceFastMcpConstraints(requirements: readonly string[]): string[] {
  if (!requirements.some(requirement => /^fastmcp\b/i.test(requirement.trim()))
      || requirements.some(requirement => /^fastmcp\s*@\s*git\+/i.test(requirement.trim()))
      || requiresModernStandaloneFastMcp(requirements)) return []
  return ['mcp<2', 'fastmcp<3']
}

/** HTTPX deliberately leaves SOCKS support optional. Preserve the forwarded
 * proxy configuration and resolve its small adapter into the recorded wheel set. */
export function pythonProxyRequirements(environment: NodeJS.ProcessEnv): string[] {
  const socks = Object.entries(environment).some(([name, value]) =>
    /^(?:http|https|all)_proxy$/i.test(name) && /^socks5h?:\/\//i.test(value?.trim() ?? ''))
  return socks ? ['socksio==1.0.0', 'PySocks==1.7.1'] : []
}

/** Dependency resolution can use the remaining install budget. A standalone download retains its own limit. */
export async function resolvePythonDependencyWheels(
  python: readonly string[], staging: string, artifactDirectory: string, localWheels: readonly string[],
  requirements: readonly string[], label: 'CLI' | 'MCP', runner: typeof run,
): Promise<void> {
  const resolved = await runner([...python, '-m', 'pip', 'download', '--disable-pip-version-check', '--no-input',
    '--only-binary=:all:', ...localWheels, '--dest', artifactDirectory, ...requirements],
  { cwd: staging, env: providerEnvironment(), timeoutMs: remainingProcessTimeout() || 900_000 })
  if (resolved.exitCode === 0) return
  // A partial package list or an interrupted progress bar does not identify a missing distribution.
  const reason = resolved.limitError ?? (label === 'MCP'
    ? [resolved.stderr.trim(), resolved.stdout.trim().slice(-6000)].filter(Boolean).join('\n')
    : resolved.stderr.trim() || resolved.stdout.trim())
  throw new Error(`could not resolve Python ${label} wheel dependencies: ${reason}`.trim())
}

export async function verifyProxyWheel(directory: string, requirements: readonly string[]): Promise<void> {
  const adapters = [
    ['socksio==1.0.0', 'socksio-1.0.0-py3-none-any.whl', '95dc1f15f9b34e8d7b16f06d74b8ccf48f609af32ab33c608d08761c5dcbb1f3'],
    ['PySocks==1.7.1', 'PySocks-1.7.1-py3-none-any.whl', '2725bd0a9925919b9b51739eea5f9e2bae91e83288108a9ad338b2e3a4435ee5'],
  ] as const
  for (const [requirement, filename, digest] of adapters) {
    if (!requirements.includes(requirement)) continue
    const bytes = await readFile(join(directory, filename))
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('SOCKS adapter wheel differs from its reviewed hash')
  }
}

export async function hasFastMcpOnDisk(python: string): Promise<boolean> {
  const site = venvSitePackages(python)
  for (const candidate of [join(site, 'mcp', 'server', 'fastmcp.py'), join(site, 'mcp', 'server', 'fastmcp', '__init__.py')]) {
    try {
      await access(candidate)
      return true
    } catch {
      continue
    }
  }
  return false
}

export async function hasLegacyFastMcp(python: string, _cwd: string, runner: typeof run): Promise<boolean> {
  const isolated = await isolatedVenvCwd(python)
  const result = await runner([
    python, '-I', '-X', 'utf8', '-c',
    `${LEGACY_FASTMCP_IMPORT}\nimport mcp.server.fastmcp as fast\nimport mcp\nloc = pathlib.Path(getattr(mcp, "__file__", None) or fast.__file__).resolve()\nraise SystemExit(0 if root in loc.parents or loc.parent == root else 1)`,
  ], { cwd: isolated, env: providerVenvEnvironment(python), timeoutMs: 30_000 })
  assertPythonImportSyntax(result)
  return result.exitCode === 0
}

/** 数据：项目声明的 FastMCP 约束；算法：要求 3 或更高版本时禁止旧版兼容逻辑降级。 */
export function requiresModernStandaloneFastMcp(pythonRequirements: readonly string[]): boolean {
  return pythonRequirements.some(item => {
    const declaration = item.trim().split(';', 1)[0]!
    const match = /^fastmcp(?:\[[^\]]+\])?\s*(?=[<>=!~(]|$)(.*)$/i.exec(declaration)
    if (match === null) return false
    const specifiers = match[1]!.trim().replace(/^\((.*)\)$/, '$1')
    return specifiers.split(',').some(specifier =>
      /^(?:>=|==|~=)\s*(?:[3-9]|[1-9]\d+)(?:\.|\s|$)/i.test(specifier.trim()))
  })
}

export async function hasStandaloneFastMcpPackage(python: string): Promise<boolean> {
  try {
    await access(join(venvSitePackages(python), 'fastmcp'))
    return true
  } catch {
    return false
  }
}

export async function hasWorkingStandaloneFastMcp(python: string, runner: typeof run): Promise<boolean> {
  const isolated = await isolatedVenvCwd(python)
  const result = await runner([python, '-I', '-X', 'utf8', '-c', `${LEGACY_FASTMCP_IMPORT}\nimport fastmcp\nfrom fastmcp import FastMCP\nloc = pathlib.Path(fastmcp.__file__).resolve()\nraise SystemExit(0 if root in loc.parents else 1)`], { cwd: isolated, env: providerVenvEnvironment(python), timeoutMs: 30_000 })
  assertPythonImportSyntax(result)
  return result.exitCode === 0
}

export function normalizePythonName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-')
}

export async function pythonProjectName(directory: string): Promise<string | undefined> {
  const pyproject = await readFile(join(directory, 'pyproject.toml'), 'utf8').catch(() => '')
  const match = pyproject.match(/(?:^|\n)name\s*=\s*["']([A-Za-z0-9._-]+)["']/)
  return match?.[1]
}

export async function localPythonProjects(root: string): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  const queue = [root]
  let seen = 0
  while (queue.length > 0 && seen < 80) {
    const directory = queue.shift()!
    const names = await readdir(directory).catch(() => [] as string[])
    if (names.includes('pyproject.toml') || names.includes('setup.cfg') || names.includes('setup.py')) {
      const name = await pythonProjectName(directory)
      if (name !== undefined) found.set(normalizePythonName(name), directory)
      seen += 1
    }
    for (const name of names.sort()) {
      if (name === '.git' || name === '.venv' || name === 'venv' || name === 'node_modules') continue
      const path = join(directory, name)
      const info = await lstat(path).catch(() => undefined)
      if (info?.isDirectory() === true && !info.isSymbolicLink()) queue.push(path)
    }
  }
  return found
}

export function missingPipDistributions(error: string): string[] {
  return [...error.matchAll(/No matching distribution found for ([A-Za-z0-9._-]+)/g)].map(match => match[1]!)
}

export function siblingPythonInstallTargets(
  packageName: string,
  work: string,
  locals: ReadonlyMap<string, string>,
  manifest: string,
): string[] {
  const self = normalizePythonName(packageName)
  const mentioned: string[] = []
  for (const [name, directory] of locals) {
    if (name === self || directory === work) continue
    const pattern = new RegExp(`(?:^|["'\\s,\\[])${name.replace(/-/g, '[-_.]')}(?:$|["'\\s,\\]<>=!~])`, 'i')
    if (pattern.test(manifest)) mentioned.push(directory)
  }
  return mentioned
}

export function pydanticAiPinForError(text: string): string | undefined {
  if (/pydantic-ai-slim\[duckduckgo\]|WebSearch\(local=['"]duckduckgo['"]\)|requires the `duckduckgo` optional group/i.test(text)) {
    return 'pydantic-ai-slim[duckduckgo]>=1.74,<2'
  }
  if (/pydantic_ai\.capabilities|MCPServerStdio|MCPServerStreamableHTTP|cannot import name \S+ from ['"]pydantic_ai(?:\.mcp)?['"]/i.test(text)) {
    return 'pydantic-ai>=1.74,<2'
  }
  if (/No module named ['"]pydantic_ai(?:['"]|\.)/i.test(text)) return 'pydantic-ai>=1.74,<2'
  return undefined
}

export function relaxPydanticAiMajor2Pin(manifest: string): string {
  return manifest.replace(
    /(["']pydantic-ai(?:-slim)?(?:\[[^\]]+\])?\s*)>=\s*2(?:\.0(?:\.0)?)?(["'])/gi,
    '$1>=1.74,<2$2',
  )
}

export function isPythonProjectListing(names: readonly string[]): boolean {
  return names.includes('pyproject.toml') || names.includes('setup.py') || names.includes('setup.cfg')
}

export async function installableLocalUnitDirs(selected: string, localUnits: readonly string[]): Promise<string[]> {
  const directories: string[] = []
  if (localUnits.some(item => item === '.' || item === './')) {
    const names = await readdir(selected).catch(() => [])
    if (isPythonProjectListing(names)) directories.push(selected)
  }
  for (const unit of safeRelativeSourcePaths(localUnits)) {
    let found: string | undefined
    for (const candidate of localUnitPathAliases(unit)) {
      const directory = join(selected, candidate)
      const info = await lstat(directory).catch(() => undefined)
      if (info === undefined || info.isSymbolicLink()) continue
      if (!info.isDirectory()) continue
      const names = await readdir(directory)
      if (isPythonProjectListing(names)) {
        found = directory
        break
      }
    }
    if (found !== undefined) directories.push(found)
  }
  return directories
}

export async function sourcePythonContractLedgers(provider: string): Promise<Array<{ path: string; sha256: string }>> {
  const records: Array<{ path: string; sha256: string }> = []
  for (const path of SOURCE_PYTHON_CONTRACT_LEDGERS) {
    if (!await isSafeRegularFile(join(provider, path))) continue
    records.push({ path, sha256: createHash('sha256').update(await readFile(join(provider, path))).digest('hex') })
  }
  return records
}

export async function sourcePythonContractEnvironment(python: string, provider: string, runner: typeof run): Promise<{ platform: string; python: string }> {
  const result = await runner([python, '-I', '--version'], { cwd: provider, env: providerVenvEnvironment(python), timeoutMs: 30_000 })
  const version = /^Python ([0-9]+\.[0-9]+\.[0-9]+(?:[a-z0-9.]+)?)$/.exec((result.stdout.trim() || result.stderr.trim()))?.[1]
  if (result.exitCode !== 0 || version === undefined) throw new Error('source-python-dependency-contract-environment-unverified: interpreter version could not be verified')
  return { platform: `${process.platform}-${process.arch}`, python: version }
}

// Data: one structured process runner and a bounded working directory.
// Algorithm: validate Python 3 candidates, preferring a user-managed Darwin Python that supports copy-mode virtual environments.
export async function pythonCommand(runner: typeof run, cwd: string, prefer?: '3.11' | '3.12' | '3.13', requiresPython?: string): Promise<string[]> {
  const additionalCandidates = process.platform === 'linux' ? [['/usr/bin/python3.12'], ['/usr/bin/python3.13'], ['/usr/bin/python3.11'], ['/usr/bin/python3.10'], ['/usr/bin/python3']] : []
  const selected = await selectPythonInterpreter({ run: runner, cwd, env: { ...providerEnvironment(), ...(process.env.DSH_MED_PYTHON === undefined ? {} : { DSH_MED_PYTHON: process.env.DSH_MED_PYTHON }) }, additionalCandidates,
    ...(prefer === undefined ? {} : { prefer }), ...(requiresPython === undefined ? {} : { requiresPython }) })
  if (runner === run && process.platform !== 'win32') {
    const identity = await runner([...selected, '-c', 'import sys; print(sys.executable)'], { cwd, env: providerEnvironment(), timeoutMs: 15_000 })
    const executable = identity.stdout.trim()
    if (identity.exitCode === 0 && isAbsolute(executable)) return [await realpath(executable).catch(() => executable)]
  }
  return selected
}

export function venvPython(root: string): string {
  return process.platform === 'win32' ? join(root, 'venv', 'Scripts', 'python.exe') : join(root, 'venv', 'bin', 'python')
}

/** Data: managed venv and declared console entrypoint. Algorithm: resolve the entrypoint with persisted compatibility paths, without a QA-only PYTHONPATH. */
export function pythonConsoleLaunch(root: string, entrypoint: string, packageName = entrypoint, preloads: readonly string[] = [], strict = false, avoidUtf8Mode = false): { command: string; args: string[] } {
  if (preloads.some(module => !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(module))) throw new Error('Python preload module is invalid')
  const body = strict ? PYTHON_CONSOLE_LAUNCH.replace('def run_callable(target):', `if match is None or match.name != name:
    raise SystemExit(f"declared console script {name} is not installed")
sys.exit(match.load()())
def run_callable(target):`) : PYTHON_CONSOLE_LAUNCH
  const script = preloads.length === 0 ? body : 'DSH_PRELOAD_MODULES = ' + JSON.stringify(preloads) + '\n' + body
  return { command: venvPython(root), args: [...(avoidUtf8Mode ? ['-B', '-I'] : ['-B', '-I', '-X', 'utf8']), '-c', script, entrypoint, packageName] }
}

export function venvEntrypoint(root: string, entrypoint: string): string {
  return process.platform === 'win32' ? join(root, 'venv', 'Scripts', `${entrypoint}.exe`) : join(root, 'venv', 'bin', entrypoint)
}

/** 数据：已审核模块名与隔离环境；算法：保留兼容依赖路径，只执行指定模块的 __main__。 */
export function pythonModuleLaunch(root: string, module: string): { command: string; args: string[] } {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(module)) throw new Error('Python MCP module name is invalid')
  const script = `import pathlib, runpy, sys
module = sys.argv[1]
sys.argv = [module, *sys.argv[2:]]
${LEGACY_FASTMCP_IMPORT}
runpy.run_module(module, run_name="__main__", alter_sys=True)`
  return { command: venvPython(root), args: ['-B', '-I', '-X', 'utf8', '-c', script, module] }
}

export async function listVenvConsoleScripts(root: string): Promise<string[]> {
  const directory = process.platform === 'win32' ? join(root, 'venv', 'Scripts') : join(root, 'venv', 'bin')
  const names = await readdir(directory).catch(() => [] as string[])
  const blocked = new Set(['python', 'python3', 'pythonw', 'pip', 'pip3', 'activate', 'activate.bat', 'deactivate.bat', 'activate.ps1'])
  return names
    .map(name => name.replace(/\.exe$/i, ''))
    .filter(name => SAFE_COMMAND.test(name) && !blocked.has(name.toLowerCase()) && !name.startsWith('activate'))
}

export async function listPackageConsoleScripts(root: string, packageName: string, runner: typeof run): Promise<string[]> {
  const script = 'import importlib.metadata,json,sys\nname=sys.argv[1]\ntry:\n dist=importlib.metadata.distribution(name)\nexcept importlib.metadata.PackageNotFoundError:\n print("[]"); raise SystemExit(0)\nprint(json.dumps([ep.name for ep in dist.entry_points if ep.group=="console_scripts"]))'
  const result = await runner([venvPython(root), '-c', script, packageName], { cwd: root, env: providerEnvironment(), timeoutMs: 30_000 })
  if (result.exitCode !== 0) return []
  try {
    const raw = JSON.parse(result.stdout.trim()) as unknown
    return Array.isArray(raw) ? raw.filter((name): name is string => typeof name === 'string' && SAFE_COMMAND.test(name)) : []
  } catch {
    return []
  }
}

export async function inspectPythonWheelRequirements(wheel: string, python: string[], cwd: string, runner: typeof run): Promise<string[]> {
  const script = "import email.parser,json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as wheel:\n names=[name for name in wheel.namelist() if name.endswith('.dist-info/METADATA')]\n if len(names)!=1: raise SystemExit('wheel must contain exactly one METADATA file')\n metadata=email.parser.Parser().parsestr(wheel.read(names[0]).decode('utf-8'))\n print(json.dumps(metadata.get_all('Requires-Dist', [])))"
  const result = await runner([...python, '-c', script, wheel], { cwd, env: providerEnvironment(), timeoutMs: 30_000 })
  if (result.exitCode !== 0) throw new Error(`could not inspect Python MCP dependency metadata: ${result.stderr.trim() || result.stdout.trim()}`)
  let raw: unknown
  try { raw = JSON.parse(result.stdout) } catch { throw new Error('Python MCP dependency metadata inspection returned invalid JSON') }
  if (!Array.isArray(raw) || raw.some(value => typeof value !== 'string' || value.trim() === '' || value.length > 512) || raw.length > 512) throw new Error('Python MCP dependency metadata is invalid or too large')
  return [...new Set(raw as string[])]
}

export async function installPythonDependencyWheels(python: string, artifactDirectory: string, rootWheel: string, artifactNames: readonly string[], runner: typeof run, label: string): Promise<void> {
  const dependencies = artifactNames.filter(name => name !== rootWheel)
  if (dependencies.length === 0) return
  const requirementFile = join(artifactDirectory, '.dsh-med-wheel-list.txt')
  await writeFile(requirementFile, `${dependencies.join('\n')}\n`, 'utf8')
  try {
    const result = await runner(venvPipCommand(python, ['install', '--disable-pip-version-check', '--no-input', '--no-index', '--no-deps', '--find-links', artifactDirectory, '--requirement', requirementFile]), { cwd: artifactDirectory, env: providerVenvEnvironment(python), timeoutMs: 900_000 })
    if (result.exitCode !== 0) throw new Error(`${label} dependency wheel installation failed: ${result.stderr.trim() || result.stdout.trim()}`)
  } finally {
    await rm(requirementFile, { force: true })
  }
}

export async function verifyGithubPythonReceipt(root: string, plan: InstallPlan): Promise<void> {
  const receiptPath = join(root, 'dsh-med-receipt.json')
  const receiptInfo = await lstat(receiptPath).catch(() => undefined)
  if (receiptInfo?.isFile() !== true || receiptInfo.isSymbolicLink()) throw new Error('existing reviewed GitHub MCP provider has no safe integrity receipt')
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8')) as Record<string, unknown>
  if (receipt.kind !== 'github-python-mcp' || receipt.revision !== plan.revision || receipt.sourceIntegrity !== plan.details.sourceIntegrity
    || receipt.installedSourceIntegrity !== plan.details.installedSourceIntegrity
    || JSON.stringify(receipt.pythonRequirements) !== JSON.stringify(plan.details.pythonRequirements) || typeof receipt.treeIntegrity !== 'string') {
    throw new Error('existing reviewed GitHub MCP receipt does not match the catalog plan')
  }
  if (receipt.treeIntegrity !== await providerTreeIntegrity(root)) throw new Error('existing reviewed GitHub MCP provider content changed after installation')
}

/** Called only after source preparation has checked installed version, entrypoint and pip check. */
export async function completeSourcePythonCliPackage(plan: InstallPlan, installedPath: string, options: InstallOptions): Promise<void> {
  const context = installExecution.getStore()
  if (context === undefined) return
  const provider = plan.details.providerPath!
  await assertOwnedPath(dshHome(options), provider, 'CLI package milestone')
  const rel = relative(provider, installedPath)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !await isSafeRegularFile(installedPath)) throw new Error('CLI package milestone has an unsafe executable')
  const receiptPath = join(provider, 'dsh-med-receipt.json')
  if (!await isSafeRegularFile(receiptPath)) throw new Error('CLI package milestone has no completed source receipt')
  const bytes = await readFile(receiptPath)
  const receipt = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
  const expectedEntrypoint = plan.details.pythonModule ?? plan.details.entrypoint ?? plan.details.bin ?? plan.details.packageName
  const sourceEvidence = receipt.sourceEvidence as Record<string, unknown> | undefined
  if (receipt.schemaVersion !== 1 || receipt.kind !== 'github-pypi-mcp' || receipt.repository !== plan.details.repository
      || receipt.revision !== plan.revision || receipt.packageName !== plan.details.packageName || receipt.version !== plan.details.version
      || receipt.entrypoint !== expectedEntrypoint || Object.entries(plan.details.sourceEvidence ?? {}).some(([path, digest]) => sourceEvidence?.[path] !== digest)) {
    throw new Error('CLI package milestone receipt differs from the installed source identity')
  }
  const observation: InstallStageReport['installation'] = { status: 'passed',
    evidence: [receiptPath, installedPath, `provider-receipt-sha256:${createHash('sha256').update(bytes).digest('hex')}`, `pip-check-exit-0:${provider}`],
    reason: 'The selected source package, declared entrypoint and dependency consistency check completed; activation has not yet completed.' }
  context.cliPackage = { installedPath, providerPath: provider, observation }
  await emitInstallStages(createInstallStageReport(plan, { mode: context.mode, installedPath, observations: { installation: observation } }), plan, options)
}
