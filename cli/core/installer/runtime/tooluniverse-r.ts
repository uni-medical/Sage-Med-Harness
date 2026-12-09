import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { assertToolUniverseRPlatform, isToolUniverseRService, toolUniverseRLauncherFor, toolUniverseRRuntimeFor, toolUniverseRServices, type ToolUniverseRService } from '../adapters/tooluniverse-r-runtime.js'
import { providerTreeIntegrity } from '../engine/shared.js'
import { boundedBody } from '../../shared/http-body.js'
import type { run } from '../../shared/process.js'
import { toolUniverseRExtract } from './tooluniverse-r-archive.js'
import { repoPath } from '../../shared/paths.js'

const revision = '80b9a9331bdb336319c7c69f365e892aec342691'
const rawSource = 'https://raw.githubusercontent.com/mims-harvard/ToolUniverse/' + revision + '/'
const licenseSha256 = 'd0fd2a0c2969573ae74147b7400bbb57e6a5b334816beea15475f29fd5deeb49'
const rSourceRepositories: Readonly<Record<string, string>> = {
  monocle3: 'cole-trapnell-lab/monocle3',
  biglm: 'cran/biglm',
  grr: 'cran/grr',
  speedglm: 'cran/speedglm',
}
const rAssetPrefixes = ['usr/share/gdal/', 'usr/share/proj/', 'usr/share/xml/udunits/']
const shaPattern = /^[a-f0-9]{64}$/
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

type Artifact = {
  url: string
  filename: string
  sha256: string
  bytes: number
}
type DebianPackage = Artifact & {
  kind: 'deb'
  package: string
  version: string
  copies?: Record<string, string>
  links?: Record<string, string>
  assets?: string[]
}
type RSource = Artifact & { kind: 'source'; root: string; package: string; revision: string }
type ServiceArtifact = (DebianPackage | RSource) & { services: readonly ToolUniverseRService[] }

type RRuntimeReceipt = {
  policy: ReturnType<typeof toolUniverseRRuntimeFor>['policy']
  service: ToolUniverseRService
  lockSha256: string
  treeIntegrity: string
}

type Preparation = {
  service: ToolUniverseRService
  provider: string
  staging: string
  basePython: string[]
  fetch: typeof fetch
  run: typeof run
  env: NodeJS.ProcessEnv
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pathAllowed(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !/[\\:\r\n\0]/.test(value)
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function parseArchive(value: unknown): ServiceArtifact {
  if (!record(value) || typeof value.filename !== 'string' || basename(value.filename) !== value.filename
    || !/^[A-Za-z0-9._+~-]+\.(?:deb|tar\.gz)$/.test(value.filename)
    || typeof value.sha256 !== 'string' || !shaPattern.test(value.sha256)
    || typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes) || value.bytes <= 0 || value.bytes > 40_000_000
    || !Array.isArray(value.services) || value.services.length === 0 || value.services.length > 3
    || !value.services.every(service => typeof service === 'string' && isToolUniverseRService(service))
    || new Set(value.services).size !== value.services.length
    || typeof value.package !== 'string' || !/^[A-Za-z0-9.+-]{1,96}$/.test(value.package)
    || typeof value.url !== 'string') {
    throw new Error('Unexpected reviewed ToolUniverse R artifact lock record')
  }
  if (value.kind === 'deb') {
    const url = new URL(value.url)
    if (url.href !== value.url || url.hostname !== 'archive.ubuntu.com' || url.protocol !== 'https:'
      || !/^\/ubuntu\/pool\/[A-Za-z0-9/_.+~-]+\.deb$/.test(url.pathname)
      || url.username || url.password || url.port || url.search || url.hash
      || basename(url.pathname) !== value.filename || !value.filename.endsWith('.deb')
      || typeof value.version !== 'string' || !/^[A-Za-z0-9:~.+-]{1,100}$/.test(value.version)) {
      throw new Error('Unexpected reviewed Ubuntu R artifact')
    }
    if (value.copies !== undefined && (!record(value.copies) || Object.keys(value.copies).length === 0
      || Object.entries(value.copies).some(([name, path]) => !/^lib[A-Za-z0-9_.+-]+\.so(?:\.[0-9]+)*$/.test(name)
        || !pathAllowed(path) || !/^(?:usr\/lib\/|(?:usr\/)?lib\/x86_64-linux-gnu\/(?:(?:blas|lapack)\/)?)lib[A-Za-z0-9_.+-]+\.so(?:\.[0-9]+)*$/.test(path))
      || new Set(Object.values(value.copies)).size !== Object.keys(value.copies).length)) {
      throw new Error('Unexpected native library in the reviewed ToolUniverse R artifacts')
    }
    if (value.links !== undefined && (!record(value.links) || Object.entries(value.links)
      .some(([name, target]) => !pathAllowed(name) || typeof target !== 'string' || /[\\\r\n\0]/.test(target) || target.length > 1024))) {
      throw new Error('Unexpected omitted symbolic link in the reviewed ToolUniverse R artifacts')
    }
    if (value.assets !== undefined && (!Array.isArray(value.assets) || value.assets.length === 0
      || new Set(value.assets).size !== value.assets.length
      || !value.assets.every(prefix => typeof prefix === 'string' && rAssetPrefixes.includes(prefix)))) {
      throw new Error('Unexpected data directory in the reviewed ToolUniverse R artifacts')
    }
  } else if (value.kind !== 'source' || typeof value.revision !== 'string' || !/^[a-f0-9]{40}$/.test(value.revision)
    || value.root !== value.package + '-' + value.revision
    || value.filename !== value.root + '.tar.gz'
    || value.url !== 'https://codeload.github.com/' + (Object.hasOwn(rSourceRepositories, value.package)
      ? rSourceRepositories[value.package] : 'bioc/' + value.package) + '/tar.gz/' + value.revision) {
    throw new Error('Unexpected pinned Bioconductor source package')
  }
  return value as ServiceArtifact
}

async function lockedArchives(service: ToolUniverseRService): Promise<ServiceArtifact[]> {
  const config = toolUniverseRRuntimeFor(service)
  const file = join(repoPath('installPinnedDepsDir'), config.lockFilename)
  const bytes = await readFile(file)
  if (bytes.length > 512 * 1024 || sha256(bytes) !== config.lockSha256) {
    throw new Error('ToolUniverse R artifact lock differs from the reviewed file')
  }
  const lock: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!record(lock) || lock.schemaVersion !== 1 || lock.policy !== config.policy
    || !Array.isArray(lock.archives) || lock.archives.length < 3 || lock.archives.length > 350) {
    throw new Error('Invalid ToolUniverse R artifact lock')
  }
  const archives = lock.archives.map(parseArchive)
  if (new Set(archives.map(row => row.filename)).size !== archives.length) throw new Error('Duplicate R artifact')
  return archives.filter(row => row.services.includes(service))
}

async function fetchReviewed(fetcher: typeof fetch, url: string, digest: string, limit: number, exactSize?: number): Promise<Uint8Array> {
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error('Could not download reviewed ToolUniverse R artifact (HTTP ' + response.status + ')')
  const data = await boundedBody(response, limit, 'Reviewed ToolUniverse R artifact exceeds its byte limit')
  if ((exactSize !== undefined && data.length !== exactSize) || sha256(data) !== digest) {
    throw new Error('Downloaded ToolUniverse R artifact differs from the reviewed source')
  }
  return data
}

async function downloadArchives(archives: readonly Artifact[], directory: string, fetcher: typeof fetch): Promise<void> {
  for (let offset = 0; offset < archives.length; offset += 8) {
    const attempts = await Promise.allSettled(archives.slice(offset, offset + 8).map(async artifact => {
      const bytes = await fetchReviewed(fetcher, artifact.url, artifact.sha256, artifact.bytes, artifact.bytes)
      await writeFile(join(directory, artifact.filename), bytes, { flag: 'wx' })
    }))
    const rejected = attempts.find(attempt => attempt.status === 'rejected')
    if (rejected?.status === 'rejected') throw rejected.reason
  }
}

function rEnvironment(runtime: string, service: ToolUniverseRService, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const rHome = join(runtime, 'usr', 'lib', 'R')
  const rLibrary = join(rHome, 'site-library')
  return {
    ...env,
    R_HOME: rHome,
    RHOME: rHome,
    R_SHARE_DIR: join(runtime, 'usr', 'share', 'R', 'share'),
    R_INCLUDE_DIR: join(runtime, 'usr', 'share', 'R', 'include'),
    R_DOC_DIR: join(runtime, 'usr', 'share', 'R', 'doc'),
    R_LIBS: rLibrary,
    R_LIBS_SITE: rLibrary,
    R_LIBS_USER: rLibrary,
    LD_LIBRARY_PATH: join(rHome, 'lib') + ':' + join(runtime, 'native'),
    R_ENVIRON_USER: '/dev/null',
    R_PROFILE_USER: '/dev/null',
    R_ENVIRON: '/dev/null',
    R_PROFILE: '/dev/null',
    ...(service === 'monocle3' ? {
      PROJ_DATA: join(runtime, 'usr', 'share', 'proj'),
      GDAL_DATA: join(runtime, 'usr', 'share', 'gdal'),
      UDUNITS2_XML_PATH: join(runtime, 'usr', 'share', 'xml', 'udunits', 'udunits2.xml'),
      LIBRARY_PATH: join(runtime, 'native'),
    } : {}),
    OPENBLAS_NUM_THREADS: '1',
    OMP_NUM_THREADS: '1',
  }
}

function verifyPackagesExpression(service: ToolUniverseRService): string {
  const entries = Object.entries(toolUniverseRServices[service].packages)
  const checks = entries.map(([name, version]) =>
    'stopifnot(requireNamespace(' + JSON.stringify(name) + ', quietly=TRUE), as.character(packageVersion('
    + JSON.stringify(name) + ')) == ' + JSON.stringify(version) + ')')
  return ['stopifnot(as.character(getRversion()) == ' + JSON.stringify(toolUniverseRRuntimeFor(service).version) + ')', ...checks].join('\n')
}

export async function prepareToolUniverseRRuntime(options: Preparation): Promise<RRuntimeReceipt> {
  assertToolUniverseRPlatform()
  if (!(await lstat('/usr/bin/dpkg-deb').catch(() => undefined))?.isFile()) {
    throw new Error('The reviewed ToolUniverse R runtime requires /usr/bin/dpkg-deb')
  }
  const { service, provider, staging, basePython, run: runner, env } = options
  const config = toolUniverseRRuntimeFor(service)
  if (service === 'monocle3') {
    for (const command of ['make', 'gcc', 'g++', 'gfortran']) {
      const probe = await runner([command, '--version'], { cwd: staging, env, timeoutMs: 15_000 }).catch(() => undefined)
      if (probe?.exitCode !== 0) throw new Error('The reviewed Monocle3 installation requires ' + command)
    }
  }
  const assembly = join(staging, 'r-assembly')
  const downloads = join(assembly, 'downloads')
  const runtime = join(assembly, 'runtime')
  const planPath = join(assembly, 'artifacts.json')
  const rHome = join(runtime, 'usr', 'lib', 'R')
  const rLibrary = join(rHome, 'site-library')
  const archives = await lockedArchives(service)
  const debs = archives.filter(row => row.kind === 'deb')
  const sources = archives.filter(row => row.kind === 'source')
  await mkdir(assembly)
  await mkdir(downloads)
  await downloadArchives(archives, downloads, options.fetch)
  await writeFile(planPath, JSON.stringify({ debs, sources }), { flag: 'wx' })
  const extracted = await runner([...basePython, '-I', '-B', '-c', toolUniverseRExtract, assembly, downloads, planPath],
    { cwd: assembly, env, timeoutMs: 300_000 })
  if (extracted.exitCode !== 0) throw new Error('Could not assemble the reviewed ToolUniverse R runtime: ' + extracted.stderr.trim())
  const buildEnv = rEnvironment(runtime, service, env)
  if (service === 'monocle3') {
    // The managed runtime holds the versioned linker objects without needing system development symlinks.
    const makevars = join(assembly, 'monocle3.Makevars')
    await writeFile(makevars, 'BLAS_LIBS = -l:libblas.so.3\nLAPACK_LIBS = -l:liblapack.so.3\n', { flag: 'wx' })
    buildEnv.R_MAKEVARS_SITE = '/dev/null'
    buildEnv.R_MAKEVARS_USER = makevars
  }
  for (const source of sources) {
    const built = await runner([join(rHome, 'bin', 'R'), 'CMD', 'INSTALL', '--no-multiarch', '--library=' + rLibrary,
      join(assembly, 'sources', source.root)], { cwd: assembly, env: buildEnv, timeoutMs: 300_000 })
    if (built.exitCode !== 0) throw new Error('Could not build reviewed R package ' + source.package + ': ' + [built.stdout.trim(), built.stderr.trim()].filter(Boolean).join('\n').slice(-4000))
  }
  const launcher = join(runtime, 'rscript')
  await writeFile(launcher, toolUniverseRLauncherFor(service), { mode: 0o755, flag: 'wx' })
  const checked = await runner([launcher, '-e', verifyPackagesExpression(service)], { cwd: assembly, env, timeoutMs: 120_000 })
  if (checked.exitCode !== 0) throw new Error('Could not load the reviewed R packages: ' + (checked.stderr.trim() || checked.stdout.trim()))
  const tool = toolUniverseRServices[service]
  const helpers = join(runtime, 'helpers')
  await mkdir(helpers)
  const original = await fetchReviewed(options.fetch, rawSource + 'src/tooluniverse/remote/' + service + '/' + tool.script, tool.sourceSha256, 16_384)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(original)
  // The provider expects a JSON array even when a query has one cell.
  const adapted = service === 'singler'
    ? text.replace('predicted_labels = as.character(pred$labels),', 'predicted_labels = I(as.character(pred$labels)),')
    : text
  const bytes = Buffer.from(adapted)
  if (sha256(bytes) !== tool.installedSha256) throw new Error('ToolUniverse R helper differs from the reviewed installation')
  await writeFile(join(helpers, tool.script), bytes, { flag: 'wx' })
  await writeFile(join(helpers, 'LICENSE'), await fetchReviewed(options.fetch, rawSource + 'LICENSE', licenseSha256, 32_768), { flag: 'wx' })
  const treeIntegrity = await rTreeIntegrity(runtime, config)
  await rename(runtime, join(provider, config.directory))
  return { policy: config.policy, service, lockSha256: config.lockSha256, treeIntegrity }
}

async function rTreeIntegrity(path: string, config: ReturnType<typeof toolUniverseRRuntimeFor>): Promise<string> {
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('Managed ToolUniverse R runtime is missing or unsafe')
  return providerTreeIntegrity(path, config.maxFiles, config.maxBytes, false)
}

export async function verifyToolUniverseRRuntime(provider: string, service: ToolUniverseRService): Promise<void> {
  const receipt: unknown = JSON.parse(await readFile(join(provider, 'dsh-med-receipt.json'), 'utf8'))
  const runtime = record(receipt) ? receipt.rRuntime : undefined
  const config = toolUniverseRRuntimeFor(service)
  if (!record(runtime) || runtime.policy !== config.policy || runtime.service !== service
    || runtime.lockSha256 !== config.lockSha256 || typeof runtime.treeIntegrity !== 'string'
    || !/^sha256:[a-f0-9]{64}$/.test(runtime.treeIntegrity)
    || runtime.treeIntegrity !== await rTreeIntegrity(join(provider, config.directory), config)) {
    throw new Error('Existing ToolUniverse R runtime differs from its reviewed installation')
  }
}
