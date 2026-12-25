// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { loadCatalog } from '../../catalog/catalog.js'
import type { InstallOptions, InstallPlan } from './index.js'
import { run } from '../../shared/process.js'
import { catalogEvidenceSubject, recordRuntimeEvidence, writeRuntimeDependencySnapshot, type RuntimeEvidenceEnvironment, type RuntimeEvidenceOutcome, type RuntimeEvidenceRecord, type RuntimeEvidenceSubject } from './runtime-evidence.js'

export interface InstallationEvidenceContext {
  installedPath?: string
  receiptPath?: string
  tools?: string[]
  failureStage?: 'installation' | 'activation' | 'startup'
}

/** Source excerpts such as timeout=httpx.Timeout(...) are not timeout observations. */
export function isInstallationTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /\b(?:timed?\s+out|etimedout|time limit exceeded)\b/i.test(message)
    || /^\s*(?:[\w.]*\.)?(?:TimeoutError|TimeoutException|TimeoutExpired)\s*:/im.test(message)
    || /^\s*(?:error:\s*)?(?:(?:request|process|execution|operation|connection|read|connect|installation)\s+)?timeout(?:\s|:|$)/im.test(message)
}

/** An observation of a pinned source install does not confer Catalog review. */
function pinnedSourceSubject(plan: InstallPlan): RuntimeEvidenceSubject | undefined {
  const match = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\?[^#]*)?#([a-f0-9]{40})$/.exec(plan.resolvedSource)
  if (match === null) return undefined
  const repository = `https://github.com/${match[1]}`
  if (plan.revision !== match[2] || plan.details.revision !== match[2]
    || plan.details.repository?.toLowerCase() !== repository.toLowerCase()) {
    throw new Error('runtime evidence rejected: pinned source locator and installed identity differ')
  }
  let installSource = plan.resolvedSource
  if ((plan.type === 'skill' || plan.type === 'dsh-plugin') && !installSource.includes('?')) {
    const selector = plan.details.subpath !== undefined ? 'path=' + encodeURIComponent(plan.details.subpath)
      : plan.type === 'skill' && plan.details.skill !== undefined ? 'skill=' + encodeURIComponent(plan.details.skill) : undefined
    if (selector !== undefined) installSource = `github:${match[1]}?${selector}#${match[2]}`
  }
  return { type: plan.type, installSource, repository, revision: match[2]! }
}

async function regularFile(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  return info !== undefined && info.isFile() && !info.isSymbolicLink()
}

/** Verify an empty npm runtime graph against the pinned manifest and installed package directories. */
async function dependencyFreeNpmSource(plan: InstallPlan, provider: string, root: string, roots: readonly string[]): Promise<unknown> {
  const file = join(root, 'package.json')
  const path = relative(provider, file).split(sep).join('/')
  const sha256 = plan.details.sourceEvidence?.[path]
  if (path !== plan.details.sourceManifest || sha256 === undefined || !await regularFile(file) || (await lstat(file)).size > 4 * 1024 * 1024) return undefined
  const bytes = await readFile(file)
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) return undefined
  const manifest: unknown = JSON.parse(bytes.toString('utf8'))
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return undefined
  const row = manifest as Record<string, unknown>
  if (row.name !== plan.details.packageName || row.version !== plan.details.version) return undefined
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const value = row[field]
    if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 0)) return undefined
  }
  if (['bundleDependencies', 'bundledDependencies', 'workspaces'].some(field => row[field] !== undefined)) return undefined
  for (const directory of roots) {
    const modules = await lstat(join(directory, 'node_modules')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (modules !== undefined) return undefined
  }
  return { kind: 'npm-dependency-free-source', packageName: row.name, version: row.version, manifest: path, manifestSha256: sha256 }
}

/** 数据：npm实际生成的隐藏锁；算法：逐包核对目录集合与版本，不凭复制后失真的mtime或锁文件自报判定安装成功。 */
async function verifiedHiddenNpmLock(root: string): Promise<string | undefined> {
  const modules = join(root, 'node_modules'), file = join(modules, '.package-lock.json')
  const moduleDirectory = await lstat(modules).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (moduleDirectory === undefined) return undefined
  if (!moduleDirectory.isDirectory() || moduleDirectory.isSymbolicLink()) throw new Error('installed npm hidden lock package directory is unsafe')
  if (!await regularFile(file)) return undefined
  const info = await lstat(file)
  if (info.size > 32 * 1024 * 1024) throw new Error('installed dependency lock exceeds 32 MiB')
  const lock: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (lock === null || typeof lock !== 'object' || Array.isArray(lock)) throw new Error('installed npm hidden lock is invalid')
  const parsed = lock as { lockfileVersion?: unknown; packages?: unknown }
  if (parsed.lockfileVersion !== 3 || parsed.packages === null || typeof parsed.packages !== 'object' || Array.isArray(parsed.packages)) {
    throw new Error('installed npm hidden lock is invalid')
  }
  const packages = parsed.packages as Record<string, unknown>, actual = new Set<string>()
  const directory = async (path: string): Promise<void> => {
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('installed npm hidden lock package directory is unsafe')
  }
  const visit = async (path: string): Promise<void> => {
    await directory(path)
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const packagePath = join(path, entry.name)
      if (entry.name.startsWith('@')) {
        await directory(packagePath)
        for (const scoped of await readdir(packagePath)) await visitPackage(join(packagePath, scoped))
      } else await visitPackage(packagePath)
    }
  }
  const visitPackage = async (path: string): Promise<void> => {
    await directory(path)
    const key = relative(root, path).split('\\').join('/')
    const declared = packages[key]
    if (declared === null || typeof declared !== 'object' || Array.isArray(declared)) throw new Error('installed npm hidden lock omits a package')
    const record = declared as { version?: unknown; link?: unknown }
    const manifestPath = join(path, 'package.json')
    if (record.link === true || typeof record.version !== 'string' || !await regularFile(manifestPath)) throw new Error('installed npm hidden lock package metadata is invalid')
    const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (manifest === null || typeof manifest !== 'object' || (manifest as { version?: unknown }).version !== record.version) {
      throw new Error('installed npm hidden lock package version differs')
    }
    actual.add(key)
    const nested = join(path, 'node_modules')
    if (await lstat(nested).catch(() => undefined) !== undefined) await visit(nested)
  }
  await visit(modules)
  if (actual.size !== Object.keys(packages).length || Object.keys(packages).some(key => !actual.has(key))) {
    throw new Error('installed npm hidden lock references a missing or unsafe package')
  }
  return file
}

/** 数据：已安装 provider；算法：实测运行时与依赖快照，不要求已有 Catalog 身份，也不赋予准入资格。 */
export async function captureInstallationEnvironment(plan: InstallPlan, options: InstallOptions, outcome: RuntimeEvidenceOutcome, evidence: string[] = []): Promise<RuntimeEvidenceEnvironment> {
  const environment: RuntimeEvidenceEnvironment = { platform: `${process.platform}-${process.arch}` }
  const store = options.dshHome === undefined ? {} : { dshHome: options.dshHome }
  const provider = plan.details.providerPath
  const kind = plan.details.providerKind ?? ''
  const pythonProvider = /python|pypi/.test(kind) || plan.resolvedSource.startsWith('pypi:')
  const nodeProvider = /npm|node/.test(kind) || plan.resolvedSource.startsWith('npm:') || plan.type === 'dsh-plugin'
  if (nodeProvider) environment.node = process.version
  if (outcome === 'passed' && pythonProvider) {
    if (provider === undefined) throw new Error('Python evidence requires the installed provider directory')
    if (kind === 'generated-python' && plan.details.pythonWheelLockSha256 === undefined) {
      // The installer measured the exact interpreter with pythonHost before
      // starting the adapter. No private venv exists in this mode. Never
      // report the caller's unrelated site packages as locked dependencies.
      const runtime = plan.details.pythonRuntime
      const measured = typeof runtime === 'string' && /^(3\.\d+\.\d+)-[\w.]+-[\w.+ -]+$/.exec(runtime)
      if (!measured) throw new Error('Missing measured Python adapter runtime for installation evidence')
      environment.python = measured[1]!
      return environment
    }
    const executable = process.platform === 'win32' ? join(provider, 'venv', 'Scripts', 'python.exe') : join(provider, 'venv', 'bin', 'python')
    // POSIX venv interpreters are normally symlinks; the command is inside the
    // already installed provider and is not an arbitrary path from a receipt.
    const script = [
      'import sys,json,os',
      'overlay=os.path.join(sys.argv[1],"venv","lib","site-packages")',
      'sys.path.insert(0,overlay) if os.path.isdir(overlay) else None',
      'import importlib.metadata',
      'rows=sorted({(d.metadata["Name"].lower().replace("_","-"),d.version) for d in importlib.metadata.distributions() if d.metadata["Name"]})',
      'print(json.dumps({"python":".".join(map(str,sys.version_info[:3])),"distributions":[{"name":n,"version":v} for n,v in rows]}))',
    ].join(';')
    const result = await (options.run ?? run)([executable, '-I', '-B', '-c', script, provider], { cwd: provider, timeoutMs: 30_000 })
    if (result.exitCode !== 0) throw new Error('Python environment could not be captured for runtime evidence')
    let snapshot: unknown
    try { snapshot = JSON.parse(result.stdout) } catch { throw new Error('Python environment probe returned invalid JSON') }
    const parsed = snapshot as { python?: unknown; distributions?: unknown }
    if (snapshot === null || typeof snapshot !== 'object' || typeof parsed.python !== 'string' || !/^\d+\.\d+\.\d+$/.test(parsed.python) || !Array.isArray(parsed.distributions) || parsed.distributions.some(row => row === null || typeof row !== 'object' || typeof row.name !== 'string' || row.name === '' || typeof row.version !== 'string' || row.version === '')) throw new Error('Python environment probe returned invalid package metadata')
    environment.python = parsed.python
    const distributions = parsed.distributions.map(row => ({ name: row.name as string, version: row.version as string })).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
    const saved = await writeRuntimeDependencySnapshot({ kind: 'python-distributions', python: parsed.python, distributions }, store)
    environment.dependencyDigest = saved.digest
    evidence.push(saved.path)
  } else if (outcome === 'passed' && nodeProvider) {
    const subpath = provider === undefined || plan.details.subpath === undefined ? undefined : resolve(provider, plan.details.subpath)
    if (provider !== undefined && subpath !== undefined && (relative(provider, subpath).startsWith('..') || isAbsolute(relative(provider, subpath)))) throw new Error('provider dependency path escapes installation directory')
    const profile = plan.profile ?? 'web'
    if (plan.type === 'dsh-plugin' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile)) throw new Error('plugin evidence profile is invalid')
    const profileRoot = plan.type === 'dsh-plugin' ? join(options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'profiles', profile) : undefined
    const workspaceParents: string[] = []
    if (provider !== undefined && subpath !== undefined) {
      for (let cursor = dirname(subpath); cursor !== resolve(provider) && relative(provider, cursor) !== '' && !relative(provider, cursor).startsWith('..'); cursor = dirname(cursor)) workspaceParents.push(cursor)
    }
    const roots = [...new Set([subpath, ...workspaceParents, provider, profileRoot].filter((value): value is string => value !== undefined))]
    let lock: string | undefined
    for (const root of roots) if (await regularFile(join(root, 'package-lock.json'))) { lock = join(root, 'package-lock.json'); break }
    if (lock === undefined) for (const root of roots) if (await regularFile(join(root, 'pnpm-lock.yaml'))) { lock = join(root, 'pnpm-lock.yaml'); break }
    if (lock === undefined && kind === 'github-npm') for (const root of roots) {
      lock = await verifiedHiddenNpmLock(root)
      if (lock !== undefined) break
    }
    let snapshot: unknown
    if (lock === undefined) {
      snapshot = kind === 'github-npm' && provider !== undefined ? await dependencyFreeNpmSource(plan, provider, subpath ?? provider, roots) : undefined
      if (snapshot === undefined) throw new Error('Node provider evidence requires a dependency lock or a verified npm manifest without runtime dependencies')
    } else {
      const contents = await readFile(lock, 'utf8')
      if (Buffer.byteLength(contents) > 32 * 1024 * 1024) throw new Error('installed dependency lock exceeds 32 MiB')
      const pnpm = lock.endsWith('.yaml')
      const parsed = (pnpm ? parseYaml(contents) : JSON.parse(contents)) as { lockfileVersion?: unknown; packages?: unknown; importers?: unknown }
      if (parsed === null || typeof parsed !== 'object' || !/^\d+(?:\.\d+)?$/.test(String(parsed.lockfileVersion)) || (!pnpm && (parsed.packages === null || typeof parsed.packages !== 'object' || Array.isArray(parsed.packages))) || (pnpm && parsed.packages === undefined && parsed.importers === undefined)) throw new Error('installed dependency lock is invalid')
      snapshot = { kind: pnpm ? 'pnpm-lock' : 'npm-package-lock', lock: parsed }
    }
    const saved = await writeRuntimeDependencySnapshot(snapshot, store)
    environment.dependencyDigest = saved.digest
    evidence.push(saved.path)
  }
  return environment
}

/** Capture installation or explicitly tracked MCP protocol failures; never business evidence. */
export async function recordInstallationEvidence(plan: InstallPlan, options: InstallOptions, outcome: RuntimeEvidenceOutcome, context: InstallationEvidenceContext = {}): Promise<RuntimeEvidenceRecord[]> {
  if (outcome === 'passed' && context.failureStage !== undefined) throw new Error('runtime evidence failureStage requires a failed or timeout observation')
  // Activation and CLI startup belong to the existing stage report. Schema v1
  // has no corresponding runtime level; they must not invalidate installation.
  if (context.failureStage === 'activation' || context.failureStage === 'startup' && plan.type !== 'mcp') return []
  const level = context.failureStage === 'startup' ? 'protocol' : 'installation'
  const catalog = (await loadCatalog(options.catalogDirectory)).filter(entry => entry.type === plan.type)
  const target = catalog.find(entry => entry.id === plan.requestedSource)
    ?? catalog.find(entry => entry.install.specifier === plan.requestedSource)
    ?? catalog.find(entry => entry.install.specifier === plan.resolvedSource)
  const platform = `${process.platform}-${process.arch}`
  const subject = target === undefined ? pinnedSourceSubject(plan) : catalogEvidenceSubject(target, platform)
  if (subject === undefined) return []
  // A measured source-tree digest is not the same constraint as a registry
  // artifact digest, and a pinned Git source need not declare either one.
  const actualDigest = target?.install.sourceIntegrity !== undefined ? plan.details.sourceIntegrity
    : plan.details.integrity ?? (plan.details.sha256 === undefined ? undefined : `sha256:${plan.details.sha256.replace(/^sha256:/, '')}`)
  if (outcome === 'passed') {
    if (target !== undefined && plan.revision !== undefined && plan.revision !== target.source.revision) throw new Error('runtime evidence rejected: installed revision differs from Catalog')
    if (target === undefined && actualDigest !== undefined) subject.artifactDigest = actualDigest
    if (actualDigest !== undefined && subject.artifactDigest !== actualDigest) {
      const portableReviewed = subject.artifactDigest === undefined && /-py3-none-any\.whl$/.test(plan.details.wheelFilename ?? '') && Object.values(target?.install.integrities ?? {}).includes(actualDigest)
      if (!portableReviewed) throw new Error('runtime evidence rejected: installed artifact differs from Catalog')
      subject.artifactDigest = actualDigest
    }
    if (subject.artifactDigest !== undefined && actualDigest === undefined) throw new Error('runtime evidence rejected: actual artifact digest was not recorded')
  }
  const evidence = [context.receiptPath ?? `${level}-observation:${subject.type}:${plan.requestedSource}:${outcome}`]
  if (context.failureStage !== undefined) evidence.push(`failed-stage:${context.failureStage}`)
  if (plan.details.sourceIntegrity !== undefined) evidence.push(`source-tree-integrity:${plan.details.sourceIntegrity}`)
  if (outcome === 'passed' && plan.details.installedSourceIntegrity !== undefined) evidence.push(`installed-source-tree-integrity:${plan.details.installedSourceIntegrity}`)
  const environment = await captureInstallationEnvironment(plan, options, outcome, evidence)
  const store = options.dshHome === undefined ? {} : { dshHome: options.dshHome }
  const checkedAt = new Date().toISOString()
  const installation = await recordRuntimeEvidence({ subject, environment, checkedAt, level, outcome, evidence }, store)
  const records = [installation.record]
  if (outcome === 'passed' && plan.type === 'mcp' && context.tools !== undefined && context.tools.length > 0) {
    const protocol = await recordRuntimeEvidence({ subject, environment, checkedAt, level: 'protocol', outcome: 'passed', evidence: [...evidence, 'MCP initialize and tools/list completed; no tools/call is implied.'], toolNames: [...new Set(context.tools)].sort() }, store)
    records.push(protocol.record)
  }
  return records
}
