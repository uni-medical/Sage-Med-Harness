// LOCKED: false

import { fetchGithubWithinBudget, GithubHttpError, GithubRequestBudgetError } from '../../shared/github-request-budget.js'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path'
import { parse, stringify } from 'yaml'
import { x as extractTar } from 'tar'
import { githubIdentity, isExactPythonVersion, type SourceFallbackPin } from './source-fallback.js'
import { matchingPythonPins } from '../runtime/python-resolution.js'
import type { CatalogEntry, ComponentType } from '../../catalog/marketplace-types.js'
import { npmArgv, run } from '../../shared/process.js'
import { isOptionalSkillDataset, SKILL_HTTP_TIMEOUT_MS, SKILL_MAX_FILES, SKILL_MAX_FILE_BYTES, SKILL_TREE_MAX_RESPONSE_BYTES } from './skill-limits.js'
import { safeSkillSourcePath } from './skill-source-paths.js'
import { reviewedHttpMcpSetup, reviewedPythonSetupAuxiliaryManifest } from './mcp-source-entrypoints.js'
import { reviewedRwaResultStore, RWA_RESULT_STORE_RECIPE } from '../adapters/rwa-result-store-runtime.js'
import { reviewedDedaNativeObject, dedaNativeRecipeKey } from '../adapters/deda-mcp-native.js'
import { BIOMCP_WHO, isBiomcpWhoSource } from '../adapters/biomcp-who-runtime.js'
import { EVERYCURE_MCP, MEDICAL_MCPS_API_POLICY, everyCureSourceRecipeKey, isEveryCureMcpDistribution, reviewedPythonMcpNativeObject, medicalMcpsSourceRecipeKey, previousMedicalMcpsSourceRecipeKeys } from '../runtime/python-mcp-native-object.js'
import { appleHealthClickHouseQueryPolicy, previousAppleHealthClickHouseQueryPolicy } from '../runtime/apple-health-clickhouse-queries.js'
import { nodeSourceLaunch, nodeSourceRuntime, reviewedNodeSourceEntrypoint, type NodeSourceRuntime } from '../runtime/node-source-entrypoints.js'
import { isTaiwanHealthMcpDistribution, TAIWAN_HEALTH_MCP } from '../runtime/taiwan-health-mcp.js'
import { reviewedNpmWorkspace, reviewedCliSourcePaths, reviewedCliPythonLauncher, reviewedWindowsUnsupportedCli } from './cli-source-adapters.js'
import { AUTOSEARCH_MCP_SDK1, OMICSCLAW_INTERACTIVE_POLICY, PUBMED_SEARCH_SDK1_POLICY, reviewedDeepCellLayout, reviewedPyomopArchiveVersion, reviewedPythonSourcePolicy, pyomopHttpSourceRecipe } from '../runtime/python-source-dependencies.js'
import { PUBMED_MCP_PUBLIC } from '../adapters/pubmed-mcp-runtime.js'
import { AACT_LOCAL } from '../adapters/aact-local-runtime.js'
import { togoHttpSourceRecipe } from '../runtime/python-togo-http.js'
import { pythonCliLookupRecipeKey } from '../runtime/python-cli-lookup-repair.js'
import { reviewedVendoredScanpyBuild } from '../runtime/python-source-version-evidence.js'
import { reviewedCandidateCliSourceFailure } from '../../catalog/candidate-cli-source-channels.js'
import { GithubLocator, GithubReleaseLocator, GithubTreeEntry, InstallOptions, InstallPlan, PluginInspection, ResolvedGithub, SourcePackageMissingError } from './types.js'
import { GITHUB_FETCH_ATTEMPTS, GITHUB_NAME, GITHUB_RETRY_DELAYS_MS, LEGACY_CATALOG_LOCATORS, NPM_PACKAGE, SAFE_COMMAND, SHA, USER_AGENT, VERSION, boundedBody, boundedJson, declaredProjectReadme, defaultFetch, defaultProxyFetch, describeFetchError, exactCatalogMatch, findSourceWorkdir, githubGitTreeCache, githubTreeJsonCache, isSafeRegularFile, nodeEntrypointArgs, normalizedCatalogLocator, platformBinaryCandidates, pluginRepoPath, providerEnvironment, providerTreeIntegrity, readVerifiedSourceBlob, safeRelativeSourcePaths, slug, sourceCargoExecutable, sourceFallbackPin, sourceNodeInterpreter, startupRequested, validateReviewedSourceTree } from './shared.js'
import { installableLocalUnitDirs, localPythonProjects, missingPipDistributions, normalizePythonName, providerVenvEnvironment, pyprojectDependencySpecs, pyprojectOptionalSpecs, pyprojectProjectIdentity, pythonCompatibilityConstraints, pythonProjectName, requiresModernStandaloneFastMcp, siblingPythonInstallTargets, sourceFastMcpConstraints, venvPipCommand, withPythonExtras } from './python.js'

// Data: one github: locator or GitHub tree/blob URL.
// Algorithm: parse one immutable repository plus an optional exact Skill path without accepting traversal or ambiguous selectors.
export function safeGithubSubpath(value: string): string | undefined {
  if (value === '.') return value
  if (value === '' || value.includes('\\') || /[\0\r\n]/.test(value) || value.startsWith('/')) return undefined
  const segments = value.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..' || segment.includes(':'))) return undefined
  return value
}

export function parseGithubLocator(input: string): GithubLocator | undefined {
  const trimmed = input.trim()
  if (trimmed.startsWith('github:')) {
    const raw = trimmed.slice('github:'.length)
    const hashAt = raw.indexOf('#')
    if (hashAt !== -1 && hashAt === raw.length - 1) return undefined
    const beforeHash = hashAt === -1 ? raw : raw.slice(0, hashAt)
    const ref = hashAt === -1 ? undefined : raw.slice(hashAt + 1)
    const queryAt = beforeHash.indexOf('?')
    if (queryAt !== -1 && queryAt === beforeHash.length - 1) return undefined
    const repository = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt)
    const query = queryAt === -1 ? '' : beforeHash.slice(queryAt + 1)
    const [owner, repo, ...extra] = repository.split('/')
    if (extra.length > 0 || owner === undefined || repo === undefined || !GITHUB_NAME.test(owner) || !GITHUB_NAME.test(repo)) return undefined
    const parameters = new URLSearchParams(query)
    if ([...parameters.keys()].some(key => key !== 'skill' && key !== 'path' && key !== 'bin')) return undefined
    const skills = parameters.getAll('skill')
    const paths = parameters.getAll('path')
    const bins = parameters.getAll('bin')
    if (skills.length > 1 || paths.length > 1 || bins.length > 1 || skills.length + paths.length > 1 || skills.some(value => value.trim() === '')) return undefined
    if (bins.length === 1 && !SAFE_COMMAND.test(bins[0]!)) return undefined
    const skill = skills[0]
    const bin = bins[0]
    const subpath = paths.length === 0 ? undefined : safeGithubSubpath(paths[0]!)
    if (paths.length === 1 && subpath === undefined) return undefined
    const expected = [
      ...(subpath === undefined ? [] : [`path=${encodeURIComponent(subpath)}`]),
      ...(skill === undefined ? [] : [`skill=${skill}`]),
      ...(bin === undefined ? [] : [`bin=${bin}`]),
    ].join('&')
    // Collected locators may spell safe path separators literally. Accept that
    // spelling and the existing encoded form while retaining canonical options.
    const literalSlashes = subpath === undefined ? expected
      : expected.replace(`path=${encodeURIComponent(subpath)}`, `path=${encodeURIComponent(subpath).replace(/%2F/g, '/')}`)
    if (query !== expected && query !== literalSlashes) return undefined
    return { owner, repo: repo.replace(/\.git$/, ''), ...(ref === undefined || ref === '' ? {} : { ref }), ...(skill === undefined ? {} : { skill }), ...(subpath === undefined ? {} : { subpath }), ...(bin === undefined ? {} : { bin }) }
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username !== '' || url.password !== '' || trimmed.includes('?') || trimmed.includes('#')) return undefined
  const segments = url.pathname.split('/').filter(Boolean)
  const owner = segments[0]
  const repo = segments[1]?.replace(/\.git$/, '')
  if (owner === undefined || repo === undefined || !GITHUB_NAME.test(owner) || !GITHUB_NAME.test(repo)) return undefined
  if (segments.length === 2) return { owner, repo }
  if (!['tree', 'blob'].includes(segments[2] ?? '') || segments[3] === undefined) return undefined
  return { owner, repo, ref: segments[3], ...(segments.length > 4 ? { subpath: segments.slice(4).join('/') } : {}) }
}

export function parseGithubReleaseLocator(input: string): GithubReleaseLocator | undefined {
  if (!input.startsWith('github:')) return undefined
  const raw = input.slice('github:'.length)
  if (raw.includes('#')) return undefined
  const queryAt = raw.indexOf('?')
  if (queryAt === -1) return undefined
  const [owner, repo, ...extra] = raw.slice(0, queryAt).split('/')
  if (extra.length > 0 || owner === undefined || repo === undefined || !GITHUB_NAME.test(owner) || !GITHUB_NAME.test(repo)) return undefined
  const parameters = new URLSearchParams(raw.slice(queryAt + 1))
  if ([...parameters.keys()].some(key => !['release', 'asset', 'entrypoint'].includes(key))) return undefined
  const release = parameters.getAll('release')
  const asset = parameters.getAll('asset')
  const entrypoint = parameters.getAll('entrypoint')
  if (release.length !== 1 || release[0]?.trim() === '' || asset.length > 1 || entrypoint.length > 1) return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(release[0]!)) throw new Error('GitHub Release tag is invalid')
  if (!VERSION.test(release[0]!.replace(/^v/, ''))) throw new Error('GitHub Release tag must contain an exact semantic version')
  return { owner, repo: repo.replace(/\.git$/, ''), release: release[0]!, ...(asset[0] === undefined ? {} : { asset: asset[0] }), ...(entrypoint[0] === undefined ? {} : { entrypoint: entrypoint[0] }) }
}

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT }
  const token = process.env.GITHUB_TOKEN?.trim()
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

export function isRetryableGithubFetchError(error: unknown): boolean {
  if (error instanceof TypeError) return true
  if (error instanceof Error) return error.name === 'AbortError' || error.name === 'TimeoutError'
  return false
}

async function githubFetch(
  fetcher: typeof fetch,
  url: URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const response = await fetchGithubWithinBudget(fetcher, url, init, timeoutMs, {
    budgetMs: 60_000, maximumAttempts: GITHUB_FETCH_ATTEMPTS, retryDelaysMs: GITHUB_RETRY_DELAYS_MS,
    retryableError: isRetryableGithubFetchError, describeError: describeFetchError,
  })
  if (!response.ok) void response.body?.cancel().catch(() => undefined)
  return response
}

export async function fetchJson(fetcher: typeof fetch, url: URL, timeoutMs = 10_000, maximum = 12 * 1024 * 1024): Promise<unknown> {
  const fetchBody = async (): Promise<unknown> => {
    const response = await githubFetch(fetcher, url, { headers: githubHeaders() }, timeoutMs)
    if (!response.ok) throw new GithubHttpError(response.status, `${url.hostname} returned HTTP ${response.status}`)
    return await boundedJson(response, url.hostname, maximum)
  }
  // A pinned tree is immutable. Reuse it when several Inventory groups share one repository revision.
  const sharedTree = url.hostname === 'api.github.com'
    && /\/git\/trees\/[a-f0-9]{40}$/.test(url.pathname)
    && (fetcher === globalThis.fetch || fetcher === defaultProxyFetch)
  if (!sharedTree) return await fetchBody()
  const key = url.href
  let pending = githubTreeJsonCache.get(key)
  if (pending === undefined) {
    pending = fetchBody()
    githubTreeJsonCache.set(key, pending)
    if (githubTreeJsonCache.size > 24) githubTreeJsonCache.delete(githubTreeJsonCache.keys().next().value!)
    pending.catch(() => { if (githubTreeJsonCache.get(key) === pending) githubTreeJsonCache.delete(key) })
  }
  return await pending
}

export async function resolveGithub(locator: GithubLocator, fetcher: typeof fetch): Promise<ResolvedGithub> {
  const requestedRef = locator.ref ?? 'HEAD'
  if (requestedRef.length > 200 || /[\0\r\n]/.test(requestedRef)) throw new Error('GitHub ref is invalid')
  if (SHA.test(requestedRef)) return { ...locator, revision: requestedRef, repositoryUrl: `https://github.com/${locator.owner}/${locator.repo}` }
  const url = new URL(`https://api.github.com/repos/${locator.owner}/${locator.repo}/commits/${encodeURIComponent(requestedRef)}`)
  const body = await fetchJson(fetcher, url)
  const revision = typeof (body as { sha?: unknown }).sha === 'string' ? (body as { sha: string }).sha : ''
  if (!SHA.test(revision)) throw new Error('GitHub did not return a full commit SHA')
  return { ...locator, revision, repositoryUrl: `https://github.com/${locator.owner}/${locator.repo}` }
}

export async function githubRaw(fetcher: typeof fetch, source: ResolvedGithub, path: string): Promise<string> {
  if (path.startsWith('/') || path.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) throw new Error('GitHub path is unsafe')
  const url = new URL(`https://raw.githubusercontent.com/${source.owner}/${source.repo}/${source.revision}/${path.split('/').map(encodeURIComponent).join('/')}`)
  const response = await githubFetch(fetcher, url, { headers: { 'User-Agent': USER_AGENT } }, 25_000)
  if (!response.ok) throw new GithubHttpError(response.status, `could not read ${path} at ${source.revision}: HTTP ${response.status}`)
  return new TextDecoder().decode(await boundedBody(response, 2 * 1024 * 1024, `${path} exceeds 2 MiB`))
}

export async function tryGithubRaw(fetcher: typeof fetch, source: ResolvedGithub, path: string, manifestRunner?: typeof run): Promise<string | undefined> {
  if (manifestRunner && process.env.DSH_MED_OFFLINE === '1' && process.env.DSH_GITHUB_SOURCE_TRANSPORT === 'git'
    && nativeGithubTransport(fetcher)) return pinnedGitManifest(source, path, manifestRunner)
  try { return await githubRaw(fetcher, source, path) } catch (error) {
    if (error instanceof GithubHttpError && error.status === 404) return undefined
    throw error
  }
}

export async function githubRawBytes(fetcher: typeof fetch, source: ResolvedGithub, path: string): Promise<Uint8Array> {
  if (path.startsWith('/') || path.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) throw new Error('GitHub path is unsafe')
  const url = new URL(`https://raw.githubusercontent.com/${source.owner}/${source.repo}/${source.revision}/${path.split('/').map(encodeURIComponent).join('/')}`)
  const response = await githubFetch(fetcher, url, { headers: { 'User-Agent': USER_AGENT } }, SKILL_HTTP_TIMEOUT_MS)
  if (!response.ok) throw new GithubHttpError(response.status, `could not read ${path} at ${source.revision}: HTTP ${response.status}`)
  return await boundedBody(response, SKILL_MAX_FILE_BYTES, `${path} exceeds ${SKILL_MAX_FILE_BYTES / 1024 / 1024} MiB`)
}

function assertPinnedTreeRequest(source: ResolvedGithub, paths: readonly string[]): void {
  if (!GITHUB_NAME.test(source.owner) || !GITHUB_NAME.test(source.repo) || !SHA.test(source.revision)) throw new Error('GitHub tree inspection requires a fixed commit')
  if (paths.some(path => path === '.' || safeGithubSubpath(path) !== path)) throw new Error('pinned GitHub layout path is unsafe')
}

async function inspectPinnedGitTree<T>(
  source: ResolvedGithub, paths: readonly string[], runner: typeof run,
  inspect: (entries: GithubTreeEntry[], directory: string, env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-med-tree-'))
  const started = performance.now()
  const timeout = (limit: number): number => {
    if (paths.length === 0) return limit
    const remaining = 60_000 - (performance.now() - started)
    if (remaining <= 0) throw new Error('pinned GitHub layout metadata exceeded its 60000ms budget')
    return Math.max(1, Math.ceil(Math.min(limit, remaining)))
  }
  try {
    const env = { ...providerEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' }
    for (const argv of [
      ['git', 'init', '--bare', '--template=', directory],
      ['git', '-C', directory, 'fetch', '--no-recurse-submodules', '--depth', '1', '--filter=blob:none', `https://github.com/${source.owner}/${source.repo}.git`, source.revision],
    ]) {
      const result = await runner(argv, { cwd: directory, env, timeoutMs: timeout(600_000) })
      if (result.exitCode !== 0) throw new Error(`could not fetch pinned GitHub tree: ${result.stderr.trim() || result.stdout.trim()}`)
    }
    const commit = await runner(['git', '-C', directory, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}'], { cwd: directory, env, timeoutMs: timeout(10_000) })
    if (commit.exitCode !== 0 || commit.stdout.trim().toLowerCase() !== source.revision.toLowerCase()) throw new Error('GitHub tree does not match the requested commit')
    const tree = await runner(['git', '-C', directory, 'ls-tree', '-r', '-z', '--full-tree', source.revision, ...(paths.length === 0 ? [] : ['--', ...paths])], {
      cwd: directory, env, timeoutMs: timeout(120_000), maxOutputBytes: paths.length === 0 ? SKILL_TREE_MAX_RESPONSE_BYTES : 12 * 1024 * 1024,
    })
    if (tree.exitCode !== 0) throw new Error(`could not list pinned GitHub tree: ${tree.stderr.trim()}`)
    const entries: GithubTreeEntry[] = []
    for (const line of tree.stdout.split('\0')) {
      const match = /^([0-7]{6}) (blob|commit) ([a-f0-9]{40})\t(.+)$/s.exec(line)
      if (match !== null) {
        const path = match[4]!
        if (paths.length > 0 && (safeGithubArchivePath(path) !== path || !paths.some(prefix => path === prefix || path.startsWith(prefix + '/')))) throw new Error('pinned GitHub layout tree escapes its selected paths')
        entries.push({ mode: match[1]!, type: match[2]!, sha: match[3]!, path })
      } else if (paths.length > 0 && line !== '') throw new Error('pinned GitHub layout tree has invalid metadata')
    }
    return await inspect(entries, directory, env)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function githubGitTreeEntries(source: ResolvedGithub, paths: readonly string[] = [], runner: typeof run = run): Promise<GithubTreeEntry[]> {
  assertPinnedTreeRequest(source, paths)
  const key = `${source.owner}/${source.repo}#${source.revision}${paths.length === 0 ? '' : '\0' + JSON.stringify(paths)}`
  let pending = runner === run ? githubGitTreeCache.get(key) : undefined
  if (pending === undefined) {
    pending = inspectPinnedGitTree(source, paths, runner, async entries => entries)
    if (runner === run) {
      githubGitTreeCache.set(key, pending)
      if (githubGitTreeCache.size > 12) githubGitTreeCache.delete(githubGitTreeCache.keys().next().value!)
      pending.catch(() => { if (githubGitTreeCache.get(key) === pending) githubGitTreeCache.delete(key) })
    }
  }
  return await pending
}

// In an offline git-backed replay the manifest must come from the same
// immutable commit as the build. Check the object ID after decoding, so
// truncation or a lossy conversion can never be mistaken for source bytes.
export async function pinnedGitManifest(source: ResolvedGithub, path: string, runner: typeof run = run): Promise<string | undefined> {
  assertPinnedTreeRequest(source, [path])
  return inspectPinnedGitTree(source, [path], runner, async (entries, directory, env) => {
    if (entries.length === 0) return undefined
    const entry = entries[0]!
    if (entries.length !== 1 || entry.path !== path || entry.type !== 'blob' || !entry.sha || !SHA.test(entry.sha)
      || !['100644', '100755'].includes(entry.mode)) {
      throw new Error('pinned GitHub manifest must be one regular file')
    }
    const result = await runner(['git', '-C', directory, 'cat-file', 'blob', entry.sha],
      { cwd: directory, env, timeoutMs: 25_000, maxOutputBytes: 2 * 1024 * 1024 })
    const bytes = Buffer.from(result.stdout, 'utf8')
    if (result.exitCode !== 0 || result.limitError || bytes.byteLength > 2 * 1024 * 1024
      || createHash('sha1').update('blob ' + bytes.byteLength + '\0').update(bytes).digest('hex') !== entry.sha)
      throw new Error('pinned GitHub manifest bytes do not match the selected object')
    return result.stdout
  })
}

function nativeGithubTransport(fetcher: typeof fetch): boolean {
  return fetcher === globalThis.fetch || fetcher === defaultProxyFetch
}

function githubTreeRateLimited(error: unknown): boolean {
  return error instanceof GithubHttpError && error.status === 429
    || error instanceof GithubRequestBudgetError && (error.status === 429 || error.status === 403 && error.requiredWaitMs !== undefined)
}

async function fetchGithubTreeJson(fetcher: typeof fetch, source: ResolvedGithub, maximum = 12 * 1024 * 1024, timeoutMs = 10_000): Promise<unknown[]> {
  const url = new URL(`https://api.github.com/repos/${source.owner}/${source.repo}/git/trees/${source.revision}`)
  url.searchParams.set('recursive', '1')
  const body = await fetchJson(fetcher, url, timeoutMs, maximum) as { truncated?: unknown; tree?: unknown }
  if (body.truncated === true || !Array.isArray(body.tree)) throw new Error('GitHub tree is missing or truncated')
  return body.tree
}

export async function githubTreeEntries(fetcher: typeof fetch, source: ResolvedGithub): Promise<GithubTreeEntry[]> {
  const nativeTransport = nativeGithubTransport(fetcher)
  if (process.env.DSH_GITHUB_SOURCE_TRANSPORT === 'git' && nativeTransport) return await githubGitTreeEntries(source)
  let tree: unknown[]
  try {
    tree = await fetchGithubTreeJson(fetcher, source, SKILL_TREE_MAX_RESPONSE_BYTES, SKILL_HTTP_TIMEOUT_MS)
  } catch (error) {
    if (!nativeTransport || !githubTreeRateLimited(error)) throw error
    return await githubGitTreeEntries(source)
  }
  const entries: GithubTreeEntry[] = []
  for (const raw of tree) {
    if (raw !== null && typeof raw === 'object' && ['blob', 'commit'].includes(String((raw as { type?: unknown }).type)) && typeof (raw as { path?: unknown }).path === 'string' && typeof (raw as { mode?: unknown }).mode === 'string') {
      const sha = (raw as { sha?: unknown }).sha
      entries.push({ path: (raw as { path: string }).path, mode: (raw as { mode: string }).mode, type: String((raw as { type?: unknown }).type), ...(typeof sha === 'string' ? { sha } : {}) })
    }
  }
  return entries
}

export async function githubTree(fetcher: typeof fetch, source: ResolvedGithub, gitPaths: readonly string[] = [], runner: typeof run = run): Promise<Set<string>> {
  const nativeTransport = nativeGithubTransport(fetcher)
  const readGitPaths = async (): Promise<Set<string>> =>
    new Set((await githubGitTreeEntries(source, gitPaths, runner)).filter(entry => entry.type === 'blob').map(entry => entry.path))
  if (process.env.DSH_GITHUB_SOURCE_TRANSPORT === 'git' && nativeTransport) return await readGitPaths()
  let tree: unknown[]
  try {
    tree = await fetchGithubTreeJson(fetcher, source)
  } catch (error) {
    if (!nativeTransport || !githubTreeRateLimited(error)) throw error
    return await readGitPaths()
  }
  const paths = new Set<string>()
  for (const raw of tree) {
    if (raw !== null && typeof raw === 'object' && (raw as { type?: unknown }).type === 'blob' && typeof (raw as { path?: unknown }).path === 'string') {
      paths.add((raw as { path: string }).path)
    }
  }
  return paths
}

export async function inspectPlugin(fetcher: typeof fetch, source: ResolvedGithub): Promise<PluginInspection> {
  const manifest = JSON.parse(await githubRaw(fetcher, source, pluginRepoPath(source, 'package.json'))) as unknown
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('package.json must be an object')
  const value = manifest as Record<string, unknown>
  const packageName = typeof value.name === 'string' ? value.name : ''
  const version = typeof value.version === 'string' && VERSION.test(value.version) ? value.version : undefined
  const dsh = value.dsh as { bundle?: { patch?: unknown } } | undefined
  const declared = typeof dsh?.bundle?.patch === 'string' ? dsh.bundle.patch.replace(/^\.\//, '') : ''
  const patch = declared === '' ? 'cordis.patch.yml' : declared
  if (!NPM_PACKAGE.test(packageName)) throw new Error('DSH Plugin package.json has an invalid package name')
  const peers = value.peerDependencies
  if (peers !== undefined && (peers === null || typeof peers !== 'object' || Array.isArray(peers))) throw new Error('DSH Plugin peerDependencies must be an object')
  const peerDependencies: Record<string, string> = Object.fromEntries(Object.entries(peers ?? {}).map(([name, range]) => {
    if (!NPM_PACKAGE.test(name) || typeof range !== 'string' || range.trim() === '' || range.length > 256 || /[\x00-\x1f\x7f]/.test(range)) {
      throw new Error('DSH Plugin package.json has an invalid peer dependency')
    }
    return [name, range]
  }))
  if (patch.includes('\\') || patch.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('package.json does not declare a safe dsh.bundle.patch')
  }
  const patchText = await githubRaw(fetcher, source, pluginRepoPath(source, patch))
  if (!patchText.includes('insert:')) throw new Error('DSH bundle patch has no insert operation')
  return { packageName, patch, ...(version === undefined ? {} : { version }),
    ...(Object.keys(peerDependencies).length === 0 ? {} : { peerDependencies }) }
}

export async function detectGithubType(fetcher: typeof fetch, source: ResolvedGithub): Promise<ComponentType> {
  if (source.skill !== undefined) return 'skill'
  const tree = await githubTree(fetcher, source)
  if (source.subpath !== undefined && tree.has(`${source.subpath}/SKILL.md`)) return 'skill'
  if (tree.has('package.json')) {
    try {
      await inspectPlugin(fetcher, source)
      return 'dsh-plugin'
    } catch {
      const manifest = JSON.parse(await githubRaw(fetcher, source, 'package.json')) as { bin?: unknown; keywords?: unknown }
      if (Array.isArray(manifest.keywords) && manifest.keywords.some(value => typeof value === 'string' && value.toLowerCase().includes('mcp'))) {
        return 'mcp'
      }
      if (manifest.bin !== undefined) throw new Error('GitHub CLI repositories are discoverable but not directly installable; use an exact npm:<package>@<version>?bin=<name> source')
    }
  }
  if (tree.has('SKILL.md') || [...tree].some(path => path.endsWith('/SKILL.md'))) return 'skill'
  if (tree.has('smithery.yaml') || tree.has('smithery.yml') || tree.has('.smithery.yaml')) return 'mcp'
  const pyprojectPath = source.subpath !== undefined && source.subpath !== '.'
    ? `${source.subpath}/pyproject.toml`
    : 'pyproject.toml'
  if (tree.has(pyprojectPath) || tree.has('pyproject.toml')) {
    const path = tree.has(pyprojectPath) ? pyprojectPath : 'pyproject.toml'
    const text = await tryGithubRaw(fetcher, source, path)
    if (text !== undefined && /(?:^|[\s"'[])(?:mcp|fastmcp)\b/i.test(text)) return 'mcp'
  }
  throw new Error('could not safely determine component type; pass --type after reviewing the repository')
}

export function catalogMatch(entries: CatalogEntry[], input: string, type?: ComponentType): CatalogEntry | undefined {
  const candidates = type === undefined ? entries : entries.filter(entry => entry.type === type)
  const exact = exactCatalogMatch(candidates, input)
  if (exact !== undefined) return exact
  const legacyKey = input.trim().replace(/\/$/, '').toLowerCase()
  const normalized = normalizedCatalogLocator(LEGACY_CATALOG_LOCATORS.get(legacyKey) ?? input)
  const matches = candidates.filter(entry => {
    // 数据：无打包清单的已审Python源码服务；算法：只复用完全相同的类型、固定Git定位符及源码安装计划。
    const fixedSource = parseGithubLocator(input)
    const reviewedSource = parseGithubLocator(entry.install.specifier)
    if (entry.install.sourcePaths !== undefined && fixedSource?.ref === entry.source.revision
        && reviewedSource?.ref === fixedSource.ref
        && fixedSource.owner.toLowerCase() === reviewedSource.owner.toLowerCase()
        && fixedSource.repo.toLowerCase() === reviewedSource.repo.toLowerCase()
        && (fixedSource.subpath ?? '.') === (reviewedSource.subpath ?? '.')
        && fixedSource.skill === reviewedSource.skill && fixedSource.bin === reviewedSource.bin) return true
    const repositoryIdentity = new URL(entry.source.repository).pathname.replace(/^\//, '').replace(/\.git$/, '')
    const aliases = [entry.source.repository, `${entry.type}:${repositoryIdentity}`]
    if (entry.type === 'dsh-plugin') aliases.push(entry.install.specifier.replace(/#[a-f0-9]{40}$/, ''))
    return aliases.some(value => normalizedCatalogLocator(value) === normalized)
  })
  if (matches.length > 1) throw new Error(`component source '${input}' is ambiguous; use one of: ${matches.map(entry => entry.id).sort().join(', ')}`)
  return matches[0]
}

export function pinnedGithubSourcePlan(
  type: ComponentType,
  requestedSource: string,
  effectiveSource: string,
  options: InstallOptions,
  catalog: CatalogEntry | undefined,
  home: string,
): InstallPlan | undefined {
  if (!requestedSource.startsWith('github:') && !effectiveSource.startsWith('github:')) return undefined
  const pin = sourceFallbackPin(options, catalog)
  if (pin === undefined) return undefined
  const github = parseGithubLocator(effectiveSource) ?? parseGithubLocator(requestedSource)
  // An explicit component must be inspected in that directory. A same-repository
  // fallback pin is not evidence for another ecosystem or a root package.
  if (github?.subpath !== undefined) return undefined
  const kind = pin.kind === 'python' || pin.kind === 'npm' || pin.kind === 'cargo'
    ? pin.kind
    : requestedSource.startsWith('pypi:') || effectiveSource.startsWith('pypi:')
      ? 'python'
      : 'npm'
  const directory = pin.directory ?? github?.subpath
  if (pin.packageName === undefined || pin.packageName === '' || pin.version === undefined || !(kind === 'python' ? isExactPythonVersion(pin.version) : VERSION.test(pin.version))) return undefined
  return githubSourcePackagePlan(type, requestedSource, {
    ...pin,
    kind,
    ...(directory === undefined ? {} : { directory }),
  }, kind, home, catalog)
}

export function githubSourcePackagePlan(
  type: ComponentType,
  requestedSource: string,
  pin: SourceFallbackPin,
  kind: 'npm' | 'python' | 'cargo',
  home: string,
  catalog: CatalogEntry | undefined,
): InstallPlan {
  const identity = githubIdentity(pin.repository, pin.revision)!
  const directory = pin.directory !== undefined && pin.directory !== '' && pin.directory !== '.' ? pin.directory : undefined
  const packageName = pin.packageName ?? catalog?.install.specifier.replace(/^(?:npm|pypi):/, '').split('@')[0]
  const scanpyBuild = kind === 'python' ? reviewedVendoredScanpyBuild(type, pin) : undefined
  const version = scanpyBuild?.version ?? pin.version
  if (packageName === undefined || packageName === '' || version === undefined || !(kind === 'python' ? isExactPythonVersion(version) : VERSION.test(version))) {
    throw new Error('source fallback needs the source package name and exact source version')
  }
  // Keep the provider identity of archives created while the version was resolved during installation.
  const archiveVersion = type === 'mcp' && kind === 'python' && version === '0.0.0-src' && directory === undefined && pin.sourceManifest === 'pyproject.toml'
    ? reviewedPyomopArchiveVersion(identity.repositoryUrl, identity.revision, packageName, pin.sourceEvidence?.[pin.sourceManifest]) : undefined
  const medicalSource = kind === 'python' && reviewedPythonMcpNativeObject(identity.repositoryUrl, identity.revision, packageName, version)
  const everyCure = type === 'mcp' && medicalSource && catalog !== undefined && isEveryCureMcpDistribution(catalog)
  const dedaSource = type === 'mcp' && kind === 'python' && reviewedDedaNativeObject(identity.repositoryUrl, identity.revision, packageName, version)
  const serverName = catalog?.install.serverName ?? (dedaSource ? 'deda' : slug(pin.bin ?? packageName).slice(0, 32))
  const nativePythonMcp = type === 'mcp' && (medicalSource || dedaSource)
  const rwaRegistrationHost = type === 'mcp' && kind === 'python'
    && reviewedRwaResultStore(identity.repositoryUrl, identity.revision, packageName, version, directory)
  const deepCell = type === 'mcp' && kind === 'python' ? reviewedDeepCellLayout(identity.repositoryUrl, identity.revision, packageName, version, directory) : undefined
  const localUnits = rwaRegistrationHost ? [...new Set([...(pin.localUnits ?? []), 'mcp-servers/_shared'])]
    : deepCell === undefined ? pin.localUnits : pin.localUnits?.filter(path => path !== 'shared')
  const pyomopHttpRecipe = type === 'cli' && kind === 'python' ? pyomopHttpSourceRecipe(identity.repositoryUrl, identity.revision, packageName, version, pin.bin) : undefined
  const togoHttpRecipe = type === 'cli' && kind === 'python' ? togoHttpSourceRecipe(identity.repositoryUrl, identity.revision, packageName, version, pin.bin) : undefined
  // 数据：同包的不同命令及各自安装收据；算法：Python CLI 与 Cargo 一样将入口绑定到 Provider，避免互用单入口收据。
  const lookupRecipe = kind === 'python' ? pythonCliLookupRecipeKey({ type, revision: identity.revision, details: { providerKind: 'github-pypi', repository: identity.repositoryUrl, packageName, version, entrypoint: pin.bin ?? packageName } }) : undefined
  const selectedCliBinary = kind === 'cargo' || (kind === 'python' && type === 'cli')
  const whoWorkspace = type === 'cli' && kind === 'python' && isBiomcpWhoSource({
    ...pin, repository: identity.repositoryUrl, revision: identity.revision, directory, packageName, version,
  })
  const fixedNodePolicy = kind === 'npm' ? reviewedNodeSourceEntrypoint(identity.repositoryUrl, identity.revision, packageName, version, type) : undefined
  const taiwanHealthStdio = fixedNodePolicy?.build?.id === TAIWAN_HEALTH_MCP.buildPolicy
    && catalog !== undefined && isTaiwanHealthMcpDistribution(catalog)
  const nodePolicy = fixedNodePolicy?.build?.id === TAIWAN_HEALTH_MCP.buildPolicy && !taiwanHealthStdio ? undefined : fixedNodePolicy
  const dependencyPolicy = kind === 'python'
    ? reviewedPythonSourcePolicy(identity.repositoryUrl, identity.revision, packageName, type === 'cli' ? pin.bin : undefined) : undefined
  const mcpSdk1Policy = dependencyPolicy !== undefined
    && [PUBMED_SEARCH_SDK1_POLICY, PUBMED_MCP_PUBLIC.policy, AUTOSEARCH_MCP_SDK1.policy].includes(dependencyPolicy.name) ? dependencyPolicy : undefined
  const interactivePolicy = dependencyPolicy?.name === OMICSCLAW_INTERACTIVE_POLICY ? dependencyPolicy : undefined
  const aactLocalPolicy = dependencyPolicy?.name === AACT_LOCAL.policy ? dependencyPolicy : undefined
  const clickHousePolicy = type === 'mcp' && dependencyPolicy?.name === appleHealthClickHouseQueryPolicy ? dependencyPolicy : undefined
  const explicitPolicy = mcpSdk1Policy ?? interactivePolicy ?? aactLocalPolicy
  const pythonRequirements = explicitPolicy === undefined ? pin.pythonRequirements
    : [...new Set([...(pin.pythonRequirements ?? []), ...explicitPolicy.constraints])]
  const dependencyIdentity = dependencyPolicy?.auxiliaryFiles === undefined ? '' : '\0python-source-policy:' + JSON.stringify(dependencyPolicy)
  const medicalRecipe = medicalSource ? '\0medical-recipe:' + medicalMcpsSourceRecipeKey(nativePythonMcp) : undefined
  const providerIdentity = `${identity.repositoryUrl}\0${identity.revision}\0${directory ?? '.'}\0${packageName}\0${version}\0${(localUnits ?? []).join('\0')}\0${(pin.pythonRequirements ?? []).join('\0')}${pin.pythonModule === undefined ? '' : '\0module:' + pin.pythonModule}${selectedCliBinary ? '\0bin:' + (pin.bin ?? packageName) : ''}${medicalRecipe ?? ''}${dedaSource ? '\0deda-native:' + dedaNativeRecipeKey() : ''}${pyomopHttpRecipe === undefined ? '' : '\0pyomop-http-recipe:' + pyomopHttpRecipe}${togoHttpRecipe === undefined ? '' : '\0togo-http-recipe:' + togoHttpRecipe}${nodePolicy?.build === undefined ? '' : '\0node-build:' + nodePolicy.build.id}${lookupRecipe === undefined ? '' : '\0lookup-recipe:' + lookupRecipe}${rwaRegistrationHost ? '\0registration-host:' + RWA_RESULT_STORE_RECIPE : ''}`
  const everyCureIdentity = everyCure ? '\0everycure-recipe:' + everyCureSourceRecipeKey() : ''
  const providerHash = (policy?: string, identitySuffix = dependencyIdentity, sourceIdentity = providerIdentity) => createHash('sha256')
    .update(sourceIdentity + (policy === undefined ? '' : '\0' + policy) + identitySuffix + everyCureIdentity).digest('hex').slice(0, 16)
  const providerKind = kind === 'npm' ? 'github-npm' : kind === 'cargo' ? 'github-cargo' : 'github-pypi'
  const providerId = `${providerKind}-${slug(packageName)}-${providerHash(deepCell?.policy ?? (whoWorkspace ? BIOMCP_WHO.policy : undefined))}`
  const providerRoot = join(home, 'dsh-med', 'providers', type === 'cli' ? 'cli' : 'mcp')
  const providerPath = join(providerRoot, providerId)
  const previousMedicalProviderPaths = medicalRecipe === undefined || everyCure ? undefined : previousMedicalMcpsSourceRecipeKeys(nativePythonMcp).map(recipe => {
    const previousIdentity = providerIdentity.replace(medicalRecipe, '\0medical-recipe:' + recipe)
    return join(providerRoot, `${providerKind}-${slug(packageName)}-${providerHash(undefined, dependencyIdentity, previousIdentity)}`)
  })
  // 数据：固定来源、子目录和已选 CLI；算法：保留命令身份，避免同包不同入口共享业务验证来源。
  const sourceQuery = [
    ...(directory === undefined ? [] : [`path=${encodeURIComponent(directory)}`]),
    ...(type === 'cli' && pin.bin !== undefined ? [`bin=${encodeURIComponent(pin.bin)}`] : []),
    ...(rwaRegistrationHost ? ['bin=mcp'] : []),
  ].join('&')
  const pathQuery = sourceQuery === '' ? '' : `?${sourceQuery}`
  const httpSetup = type === 'mcp' && !nativePythonMcp && !taiwanHealthStdio ? reviewedHttpMcpSetup(identity.repositoryUrl, identity.revision, packageName, version) : undefined
  const nonExecutableMcp = type === 'mcp' && nodePolicy?.kind === 'library'
  const dshPluginEntry = nonExecutableMcp ? nodePolicy?.dshPluginEntry : undefined
  const dshPluginAction = dshPluginEntry === undefined ? undefined : `Install ${dshPluginEntry} into an explicitly named DSH Profile.`
  const httpApplicationMcp = type === 'mcp' && nodePolicy?.kind === 'http-service-app'
  const sourceCliFailure = type === 'cli' ? reviewedCandidateCliSourceFailure({ ...pin, kind, packageName, version }) : undefined
  const windowsUnsupportedCli = type === 'cli' && kind === 'python'
    ? reviewedWindowsUnsupportedCli(identity.repositoryUrl, identity.revision, packageName, pin.bin) : undefined
  const cliRequiredEnv = type === 'cli' && kind === 'python' && pin.bin === 'start'
    ? reviewedCliPythonLauncher(identity.repositoryUrl, identity.revision, packageName)?.requiredEnvRefs : undefined
  const envRefs = catalog?.install.envRefs ?? cliRequiredEnv
  const requiredEnvRefs = catalog?.install.requiredEnvRefs ?? cliRequiredEnv
  if (httpApplicationMcp && pin.sourceManifest !== undefined && pin.sourceEvidence?.[pin.sourceManifest] !== undefined
    && pin.sourceEvidence[pin.sourceManifest] !== nodePolicy!.sourceEvidence[pin.sourceManifest]) {
    throw new Error('reviewed HTTP application source manifest differs from its fixed source')
  }
  return {
    type,
    ...(sourceCliFailure !== undefined || windowsUnsupportedCli !== undefined || dshPluginEntry !== undefined ? { installability: 'unsupported' }
      : httpSetup === undefined && !nonExecutableMcp ? {} : { installability: 'configure' }),
    requestedSource,
    resolvedSource: `github:${identity.owner}/${identity.repo}${pathQuery}#${identity.revision}`,
    revision: identity.revision,
    destination: type === 'mcp' ? join(home, 'cordis.patch.yml') : providerPath,
    verification: catalog === undefined ? 'provider-metadata' : 'catalog-reviewed',
    requiresAllowUnreviewed: catalog === undefined,
    actions: dshPluginAction !== undefined ? [dshPluginAction]
      : windowsUnsupportedCli !== undefined ? ['run this POSIX-only CLI on Linux, macOS, or Windows Subsystem for Linux (WSL2)']
      : sourceCliFailure !== undefined ? ['select a separately reviewed source revision containing the declared CLI entrypoint'] : nonExecutableMcp ? ['provide an explicit application MCP service entrypoint for this protocol library'] : httpApplicationMcp ? ['provide the actual deployed HTTP MCP endpoint before connection'] : [
      `fetch exact Git commit ${identity.revision}`,
      `install source ${packageName}@${archiveVersion ?? version} from ${identity.owner}/${identity.repo}`,
      ...(type === 'mcp' ? [httpSetup === undefined ? 'require MCP initialize and tools/list over stdio' : 'configure the actual HTTP MCP endpoint before connection'] : ['activate the source CLI entrypoint']),
    ],
    warnings: [...(rwaRegistrationHost ? ['Reviewed DSH stdio host invokes the original RWA shared registration function; mcp is a managed adapter selector, not an upstream declared console script.'] : []), ...(deepCell === undefined ? [] : ['DeepCell uses Python 3.10 and its fixed shared source modules as in the upstream container.']), ...(windowsUnsupportedCli === undefined ? [] : [windowsUnsupportedCli]), ...(sourceCliFailure === undefined ? [] : [sourceCliFailure.diagnostic]), ...(httpSetup === undefined ? [] : [httpSetup]), ...(nodePolicy?.diagnostic === undefined ? [] : [nodePolicy.diagnostic]),
      scanpyBuild === undefined ? 'Source-pin installation is an exact git SHA plus the source manifest version; it does not use a registry latest of a colliding name.'
        : `Scanpy will be built from the pinned vendored source as ${scanpyBuild.version}. The matched upstream commit ${scanpyBuild.upstreamRevision} derives ${scanpyBuild.upstreamVersion}.`],
    details: {
      providerKind,
      providerPath,
      ...(windowsUnsupportedCli === undefined ? {} : { unsupportedReason: windowsUnsupportedCli }),
      ...(sourceCliFailure === undefined ? {} : { unsupportedReason: sourceCliFailure.diagnostic, sourceEntrypointKind: sourceCliFailure.kind, missingSourceFiles: sourceCliFailure.missingSourceFiles }),
      ...(dshPluginEntry === undefined ? {} : { dshPluginEntry, unsupportedReason: `The fixed source is a DSH Plugin. ${dshPluginAction}` }),
      ...(dshPluginEntry === undefined || nodePolicy?.dshPluginTools === undefined ? {} : { dshPluginTools: [...nodePolicy.dshPluginTools] }),
      repository: identity.repositoryUrl,
      revision: identity.revision,
      packageName,
      version: archiveVersion ?? version,
      ...(directory === undefined ? {} : { subpath: directory, sourcePaths: [directory] }),
      ...(directory === undefined ? { sourcePaths: ['.'] } : {}),
      ...(pin.bin === undefined || httpApplicationMcp ? {} : { bin: pin.bin, entrypoint: pin.bin }),
      ...(rwaRegistrationHost ? { bin: 'mcp', entrypoint: 'mcp', sourceEntrypointKind: 'reviewed-shared-registration-host' } : {}),
      ...(dedaSource ? { bin: 'mcp-server', entrypoint: 'mcp-server', sourceEntrypointKind: 'reviewed-native-fastmcp-object' } : {}),
      ...(type === 'mcp' ? { transport: httpSetup === undefined ? 'stdio' : 'http', serverName, args: [...new Set([...(catalog?.install.args ?? []), ...(pin.requiredArgs ?? [])])] } : { providerId }),
      ...(envRefs === undefined ? {} : { envRefs }),
      ...(requiredEnvRefs === undefined ? {} : { requiredEnvRefs }),
      ...(localUnits === undefined || localUnits.length === 0 ? {} : { localUnits }),
      ...(pythonRequirements === undefined || pythonRequirements.length === 0 ? {} : { pythonRequirements }),
      ...(pin.pythonModule === undefined ? {} : { pythonModule: pin.pythonModule }),
      ...(pin.sourceManifest === undefined ? {} : { sourceManifest: pin.sourceManifest }),
      ...(pin.sourceEvidence === undefined ? {} : { sourceEvidence: pin.sourceEvidence }),
      ...(previousMedicalProviderPaths === undefined ? {} : { sourceBuildPolicy: MEDICAL_MCPS_API_POLICY, previousProviderPaths: previousMedicalProviderPaths }),
      ...(everyCure ? { sourceBuildPolicy: EVERYCURE_MCP.policy } : {}),
      ...(mcpSdk1Policy === undefined ? {} : {
        sourceBuildPolicy: mcpSdk1Policy.name,
        previousProviderPath: join(providerRoot, `${providerKind}-${slug(packageName)}-${providerHash(undefined, '')}`),
      }),
      ...(interactivePolicy === undefined ? {} : {
        sourceBuildPolicy: interactivePolicy.name,
        previousProviderPath: join(providerRoot, `${providerKind}-${slug(packageName)}-${providerHash(undefined,
          '\0python-source-policy:' + JSON.stringify(reviewedPythonSourcePolicy(identity.repositoryUrl, identity.revision, packageName)))}`),
      }),
      ...(aactLocalPolicy === undefined ? {} : { sourceBuildPolicy: aactLocalPolicy.name }),
      ...(clickHousePolicy === undefined ? {} : {
        sourceBuildPolicy: clickHousePolicy.name,
        previousProviderPath: join(providerRoot, `${providerKind}-${slug(packageName)}-${providerHash(undefined,
          '\0python-source-policy:' + JSON.stringify({ ...clickHousePolicy, name: previousAppleHealthClickHouseQueryPolicy }))}`),
      }),
      ...(whoWorkspace ? {
        sourceBuildPolicy: BIOMCP_WHO.policy,
        previousProviderPath: join(providerRoot, `${providerKind}-${slug(packageName)}-${providerHash()}`),
      } : {}),
      ...(deepCell === undefined ? {} : { sourcePaths: deepCell.sourcePaths, pythonModule: deepCell.pythonModule,
        sourceEvidence: { ...pin.sourceEvidence, ...deepCell.sourceEvidence }, sourceBuildPolicy: deepCell.policy,
        previousProviderPath: join(providerRoot, `${providerKind}-${slug(packageName)}-${providerHash(deepCell.previousPolicy)}`) }),
      ...(nodePolicy === undefined ? {} : {
        nodeRuntime: nodePolicy.runtime,
        sourceEntrypointKind: nodePolicy.kind,
        ...(nodePolicy.build === undefined ? {} : { sourceBuildPolicy: nodePolicy.build.id, upstreamBinDeclared: nodePolicy.build.upstreamBinDeclared ?? false }),
        sourceEvidence: { ...pin.sourceEvidence, ...nodePolicy.sourceEvidence },
        ...(nodePolicy.sourcePaths === undefined ? {} : { sourcePaths: [...nodePolicy.sourcePaths] }),
        ...(pin.bin !== undefined || nodePolicy.bin === '' ? {} : { bin: nodePolicy.bin, entrypoint: nodePolicy.bin }),
      }),
      ...(httpSetup === undefined ? {} : { requiredArgs: ['endpoint_url'] }),
      ...(nonExecutableMcp && dshPluginEntry === undefined ? { requiredArgs: ['mcp_server_entrypoint'] } : {}),
    },
  }
}

// The recursive Git tree endpoint truncates large repositories. Skills only
// need one selected directory, so walk the Contents API for that directory
// instead of rejecting an otherwise valid Skill in a large monorepo.
export async function githubSelectedSkillEntries(fetcher: typeof fetch, source: ResolvedGithub, prefix: string): Promise<GithubTreeEntry[]> {
  safeSkillSourcePath(prefix, true)
  const nativeTransport = nativeGithubTransport(fetcher)
  const readGitSelection = async (): Promise<GithubTreeEntry[]> => {
    const result = (await githubGitTreeEntries(source, prefix === '' ? [] : [prefix])).filter(entry => {
      if (prefix !== '' && !entry.path.startsWith(`${prefix}/`)) return false
      const relativePath = prefix === '' ? entry.path : entry.path.slice(prefix.length + 1)
      return !isOptionalSkillDataset(relativePath)
    })
    if (result.length > SKILL_MAX_FILES) throw new Error('Skill exceeds the file-count limit')
    return result
  }
  if (process.env.DSH_GITHUB_SOURCE_TRANSPORT === 'git' && nativeTransport) return await readGitSelection()
  const queue = [prefix]
  const directories = new Set(queue)
  const result: GithubTreeEntry[] = []
  while (queue.length > 0) {
    const current = queue.shift()!
    const url = new URL(`https://api.github.com/repos/${source.owner}/${source.repo}/contents/${current.split('/').map(encodeURIComponent).join('/')}`)
    url.searchParams.set('ref', source.revision)
    let body: unknown
    try {
      body = await fetchJson(fetcher, url, SKILL_HTTP_TIMEOUT_MS, SKILL_TREE_MAX_RESPONSE_BYTES)
    } catch (error) {
      if (!nativeTransport || !githubTreeRateLimited(error)) throw error
      return await readGitSelection()
    }
    if (!Array.isArray(body)) throw new Error(`GitHub Skill path is not a directory: ${current}`)
    for (const raw of body) {
      if (raw === null || typeof raw !== 'object' || typeof (raw as { path?: unknown }).path !== 'string' || typeof (raw as { type?: unknown }).type !== 'string') continue
      const item = raw as { path: string; type: string; mode?: string; sha?: string }
      const identity = typeof item.sha === 'string' ? { sha: item.sha } : {}
      if (!item.path.startsWith(prefix === '' ? '' : `${prefix}/`) && item.path !== prefix) throw new Error('GitHub Contents API returned a path outside the selected Skill')
      if (item.type === 'dir') {
        const relativePath = prefix === '' || item.path === prefix ? item.path : item.path.startsWith(`${prefix}/`) ? item.path.slice(prefix.length + 1) : item.path
        if (isOptionalSkillDataset(relativePath) || isOptionalSkillDataset(basename(item.path))) continue
        safeSkillSourcePath(item.path)
        const parent = item.path.slice(0, Math.max(0, item.path.lastIndexOf('/')))
        if (parent !== current || directories.has(item.path)) throw new Error('GitHub Skill directory traversal did not advance to a new direct child')
        if (directories.size >= SKILL_MAX_FILES) throw new Error('Skill exceeds the file-count limit')
        directories.add(item.path)
        queue.push(item.path)
      }
      else if (item.type === 'symlink' || item.type === 'submodule') result.push({ path: item.path, mode: item.type === 'submodule' ? '160000' : '120000', ...identity })
      else if (item.type === 'file') result.push({ path: item.path, mode: item.mode ?? '100644', ...identity })
      else throw new Error(`GitHub Contents API returned an unsupported Skill entry: ${item.type}`)
    }
    if (result.length > SKILL_MAX_FILES) throw new Error('Skill exceeds the file-count limit')
  }
  return result
}

export async function resolvePackageEntrypoint(packageRoot: string, relativePath: string, manifest: { main?: unknown; module?: unknown }): Promise<string> {
  const root = resolve(packageRoot)
  for (const candidate of [...githubNpmEntrypointCandidates(relativePath, manifest), ...platformBinaryCandidates(relativePath)]) {
    if (candidate.startsWith('/') || candidate.includes('\\') || candidate.split('/').some(part => part === '' || part === '.' || part === '..')) continue
    const path = resolve(root, candidate)
    if (!path.startsWith(`${root}${sep}`)) continue
    const info = await lstat(path).catch(() => undefined)
    if (info?.isSymbolicLink() === true) {
      const real = await realpath(path).catch(() => undefined)
      if (real === undefined || !real.startsWith(`${root}${sep}`)) continue
      const realInfo = await lstat(real).catch(() => undefined)
      if (realInfo?.isFile() === true) return real
      continue
    }
    if (info?.isFile() === true) return path
  }
  throw new Error('npm MCP entrypoint is missing or unsafe')
}

export async function locateGithubNpmDirectory(plan: InstallPlan, fetcher: typeof fetch): Promise<string | undefined> {
  const repository = plan.details.repository ?? ''
  const match = /github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(repository.replace(/\/+$/, ''))
  if (match === null || plan.revision === undefined || plan.details.packageName === undefined) return plan.details.subpath
  const source: ResolvedGithub = { owner: match[1]!, repo: match[2]!, revision: plan.revision, repositoryUrl: repository }
  const short = plan.details.packageName.replace(/^@[^/]+\//, '')
  const boundDirectory = parseGithubLocator(plan.requestedSource)?.subpath ?? plan.details.subpath
    ?? (plan.details.sourceManifest === 'package.json' ? '.' : undefined)
  const dirs = boundDirectory === undefined
    ? [...new Set([short, `src/${short}`, `packages/${short}`, '.'])]
    : [boundDirectory]
  for (const dir of dirs) {
    const path = dir === '.' ? 'package.json' : `${dir}/package.json`
    try {
      const raw = await githubRaw(fetcher, source, path)
      const manifest = JSON.parse(raw) as { name?: unknown; version?: unknown }
      if (boundDirectory !== undefined && plan.details.sourceEvidence?.[path] !== undefined
          && createHash('sha256').update(raw).digest('hex') !== plan.details.sourceEvidence[path]) {
        throw new Error('selected npm source manifest differs from the pinned evidence')
      }
      if (manifest.name === plan.details.packageName && (boundDirectory === undefined || manifest.version === plan.details.version)) return dir === '.' ? undefined : dir
    } catch (error) {
      if (boundDirectory !== undefined) throw error
      continue
    }
  }
  throw new SourcePackageMissingError(plan.details.packageName)
}

export function pinnedGithubSourcePaths(plan: InstallPlan): string[] {
  const reviewed = plan.type === 'cli' ? reviewedCliSourcePaths(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '') : undefined
  if (reviewed !== undefined) return reviewed
  const localUnits = Array.isArray(plan.details.localUnits) ? plan.details.localUnits : []
  if (plan.details.sourcePaths?.includes('.') || localUnits.includes('.') || reviewedNpmWorkspace(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '') !== undefined) return []
  return [...new Set([
    ...(plan.details.sourcePaths ?? []),
    plan.details.subpath,
    ...localUnits,
    ...(reviewedPythonSourcePolicy(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '')?.localPackages.map(project => project.path) ?? []),
  ].filter((path): path is string => typeof path === 'string' && path !== '' && path !== '.'))]
}

export function resolvedGithubFromPlan(plan: InstallPlan): ResolvedGithub | undefined {
  const repository = plan.details.repository
  const revision = plan.revision
  if (typeof repository !== 'string' || typeof revision !== 'string' || !SHA.test(revision)) return undefined
  const locator = parseGithubLocator(repository)
  if (locator === undefined) return undefined
  return { owner: locator.owner, repo: locator.repo, revision, repositoryUrl: repository }
}

async function githubSelectedSourceEntries(fetcher: typeof fetch, source: ResolvedGithub, prefix: string): Promise<GithubTreeEntry[]> {
  if (prefix !== '' && (prefix.startsWith('/') || prefix.split('/').some(part => part === '' || part === '.' || part === '..' || part.includes(':')))) {
    throw new Error('pinned GitHub source path is unsafe')
  }
  const queue = prefix === '' ? [''] : [prefix]
  const result: GithubTreeEntry[] = []
  while (queue.length > 0) {
    const current = queue.shift()!
    const url = new URL(`https://api.github.com/repos/${source.owner}/${source.repo}/contents/${current.split('/').map(encodeURIComponent).join('/')}`)
    url.searchParams.set('ref', source.revision)
    const body = await fetchJson(fetcher, url, SKILL_HTTP_TIMEOUT_MS, SKILL_TREE_MAX_RESPONSE_BYTES)
    if (!Array.isArray(body)) throw new Error(`GitHub source path is not a directory: ${current || '.'}`)
    for (const raw of body) {
      if (raw === null || typeof raw !== 'object' || typeof (raw as { path?: unknown }).path !== 'string' || typeof (raw as { type?: unknown }).type !== 'string') continue
      const item = raw as { path: string; type: string; mode?: string; sha?: unknown }
      if (prefix !== '' && item.path !== prefix && !item.path.startsWith(`${prefix}/`)) throw new Error('GitHub Contents API returned a path outside the pinned source')
      if (item.type === 'dir') queue.push(item.path)
      else if (item.type === 'file') {
        if (item.sha !== undefined && (typeof item.sha !== 'string' || !SHA.test(item.sha))) throw new Error('GitHub Contents API returned an invalid blob SHA')
        result.push({ path: item.path, mode: item.mode ?? '100644', ...(typeof item.sha === 'string' ? { sha: item.sha } : {}) })
      }
    }
    if (result.length > 10_000) throw new Error('pinned GitHub source exceeds the file-count limit')
  }
  return result
}

export async function materializePinnedGithubPaths(plan: InstallPlan, selected: string, paths: string[]): Promise<void> {
  const source = resolvedGithubFromPlan(plan)
  if (source === undefined) throw new Error('could not parse GitHub source repository')
  const fetcher = defaultFetch()
  const prefixes = paths.length === 0 ? [''] : paths
  const seen = new Set<string>()
  const entries: GithubTreeEntry[] = []
  for (const prefix of prefixes) {
    for (const entry of await githubSelectedSourceEntries(fetcher, source, prefix)) {
      if (seen.has(entry.path)) continue
      seen.add(entry.path)
      entries.push(entry)
    }
  }
  if (entries.length === 0) throw new Error('pinned GitHub source path selection is empty')
  let bytes = 0
  for (const entry of entries) {
    if (entry.path.split('/').some(part => part === '' || part === '.' || part === '..' || part.includes(':'))) throw new Error('pinned GitHub source contains an unsafe path')
    const info = await readVerifiedSourceBlob(entry.sha, () => githubRawBytes(fetcher, source, entry.path))
    bytes += info.byteLength
    if (bytes > 256 * 1024 * 1024) throw new Error('pinned GitHub source exceeds the size limit')
    const target = join(selected, entry.path)
    await mkdir(resolve(target, '..'), { recursive: true })
    await writeFile(target, info, { flag: 'wx' })
  }
}

/** 数据：固定 Git 树的 NUL 分隔记录；算法：只接受所选路径的普通 blob，省略链接并拒绝路径逃逸。 */
export function parseSourceExportTree(text: string, paths: readonly string[]): Array<{ path: string; sha: string; executable: boolean }> {
  const seen = new Set<string>()
  return text.split('\0').filter(Boolean).flatMap(row => {
    const match = /^(100644|100755|120000|160000) (blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(row)
    if (match === null) throw new Error('invalid pinned Git export record')
    const path = match[4]!
    if (safeGithubArchivePath(path) !== path || paths.length > 0 && !paths.some(prefix => path === prefix || path.startsWith(prefix + '/'))) throw new Error('pinned Git export path escapes the selection')
    const key = process.platform === 'win32' ? path.toLowerCase() : path
    if (seen.has(key)) throw new Error('pinned Git export contains duplicate paths')
    seen.add(key)
    if (match[1] === '120000' || match[1] === '160000') return []
    if (match[2] !== 'blob') throw new Error('pinned Git export file is not a blob')
    return [{ path, sha: match[3]!, executable: match[1] === '100755' }]
  })
}

export function resolveGithubRelativePath(directory: string | undefined, relativePath: string): string | undefined {
  const normalized = relativePath.replaceAll('\\', '/').replace(/^\.\//, '')
  if (normalized === '' || normalized.startsWith('/') || /[\0\r\n]/.test(normalized)) return undefined
  const base = directory === undefined || directory === '.' ? [] : directory.split('/')
  const stack = [...base]
  for (const part of normalized.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (stack.length === 0) return undefined
      stack.pop()
      continue
    }
    if (part.includes(':')) return undefined
    stack.push(part)
  }
  return stack.join('/')
}

export function githubLocalUnitTreePaths(directory?: string): string[] {
  const parent = directory === undefined || directory === '.' ? '' : directory.replace(/\/[^/]+$/, '')
  return ['shared', 'common', ...(parent === '' || parent === directory ? [] : [`${parent}/shared`, `${parent}/common`])]
}

export function inspectGithubLocalUnits(manifest: string, tree: Iterable<string>, directory?: string): string[] {
  const paths = new Set<string>()
  for (const match of manifest.matchAll(/path\s*=\s*["']([^"']+)["']/g)) {
    const resolved = resolveGithubRelativePath(directory, match[1]!)
    if (resolved !== undefined && resolved !== '' && resolved !== directory) paths.add(resolved)
  }
  for (const candidate of githubLocalUnitTreePaths(directory)) {
    if (githubTreeHasPrefix(tree, candidate)) paths.add(candidate)
  }
  return [...paths].filter(path => path !== directory && path !== '.').sort()
}

function githubTreeHasPrefix(tree: Iterable<string>, prefix: string): boolean {
  const needle = `${prefix}/`
  for (const path of tree) {
    if (path === prefix || path.startsWith(needle)) return true
  }
  return false
}

export function githubSourceArchivePaths(subpath?: string, localUnits: readonly string[] = []): string[] {
  const units = safeRelativeSourcePaths(localUnits)
  const packagePath = subpath === undefined || subpath === '' || subpath === '.'
    ? undefined
    : safeRelativeSourcePaths([subpath])[0]
  if (units.length === 0) return packagePath === undefined ? [] : [packagePath]
  return [...new Set([...(packagePath === undefined ? [] : [packagePath]), ...units])].sort()
}

export function githubCheckoutArchivePaths(subpath?: string, localUnits: readonly string[] = []): string[] {
  if (localUnits.some(item => item === '.' || item === './') || localUnits.length > 0) return []
  if (typeof subpath === 'string' && subpath.includes('/')) return []
  return githubSourceArchivePaths(subpath, localUnits).filter(path => path !== '.' )
}

/** Keep Windows `.\pyproject.toml` and hidden dirs; reject parent escapes. */
export function safeGithubArchivePath(path: string): string | undefined {
  const parts = path.replaceAll('\\', '/').split('/').filter(part => part !== '' && part !== '.')
  if (parts.length === 0) return undefined
  if (parts.some(part => part === '..' || part.includes(':'))) return undefined
  return parts.join('/')
}

/** 数据：源码中的直接 Git 依赖及同 revision 的 uv.lock；算法：只用同包、同 URL、同分支的完整 SHA 替换浮动引用。 */
export function pinLockedGithubDependencies(manifest: string, lock: string): { manifest: string; pins: string[] } {
  const pins: string[] = []
  for (const requirement of pyprojectDependencySpecs(manifest)) {
    const match = /^([A-Za-z0-9_.-]+)(\[[^\]]+\])?\s*@\s*git\+(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([A-Za-z0-9._/-]+)$/.exec(requirement)
    if (match === null || /^[a-f0-9]{40}$/.test(match[4]!)) continue
    const revisions = new Set<string>()
    for (const block of lock.split(/(?:^|\n)\[\[package\]\]\s*\n/)) {
      const name = /^name\s*=\s*"([^"]+)"/m.exec(block)?.[1]
      const git = /^source\s*=\s*\{\s*git\s*=\s*"([^"]+)"\s*\}/m.exec(block)?.[1]
      if (name === undefined || git === undefined || normalizePythonName(name) !== normalizePythonName(match[1]!)) continue
      let url: URL
      try { url = new URL(git) } catch { continue }
      if (url.username || url.password || url.origin + url.pathname !== match[3] || url.searchParams.get('rev') !== match[4]
          || !/^#[a-f0-9]{40}$/.test(url.hash)) continue
      revisions.add(url.hash.slice(1))
    }
    if (revisions.size !== 1) continue
    const pinned = match[1] + (match[2] ?? '') + ' @ git+' + match[3] + '@' + [...revisions][0]
    manifest = manifest.split(requirement).join(pinned)
    pins.push(pinned)
  }
  return { manifest, pins }
}

// pip prints its verdict on stderr and often puts the conflicting package
// constraints on stdout. Never replay an arbitrary build transcript, URLs,
// contact details or local paths as part of the extracted explanation.
function githubPipDiagnostic(result: {stderr: string; stdout: string}): string {
  const message = result.stderr.trim() || result.stdout.trim()
  const invalid = /(?:^|\n)[ \t]*configuration error: `(project\.(?:authors|maintainers)\[\d{1,5}\]\.email)` must be (?:idn-)?email\b/i.exec(message)
  if (invalid) return `invalid pyproject.toml metadata, ${invalid[1]} must be an email address. Review the pinned source metadata.`
  if (!/^(?:ERROR:\s*)?ResolutionImpossible\b/im.test(message)) return message
  const details = new Set<string>()
  const name = '[a-z0-9][a-z0-9._-]{0,99}'
  const release = '[0-9][a-z0-9.!+*-]{0,63}'
  const constraint = '(?:[=><!~]{1,3})' + release
  const rule = new RegExp('^(?:The user requested (?:\\(constraint\\) )?|' + name + ' ' + release + ' depends on )' +
    name + '(?:\\[' + name + '(?:,' + name + '){0,5}\\])?(?:' + constraint + '(?:,' + constraint + '){0,7})?$', 'i')
  for (const stream of [result.stdout, result.stderr]) {
    const conflict = /(?:^|\n)The conflict is caused by:[ \t]*\r?\n/.exec(stream)
    if (!conflict) continue
    const lines = stream.slice(conflict.index + conflict[0].length).split(/\r?\n/, 24)
    for (const line of lines) {
      if (!/^[ \t]+\S/.test(line) || details.size >= 6) break
      const item = line.trim()
      if (item.length <= 180 && rule.test(item) && !/\b(?:sk-|gh[pousr]_|github_pat_)/i.test(item)) details.add(item)
    }
  }
  if (!details.size) return message
  const lines = [...details]
  // pip also reports ResolutionImpossible when both pins agree but no artifact can be installed.
  const reason = matchingPythonPins(lines)
    ? '(matching pins). Check package availability for the selected Python, platform and index.'
    : '(conflicting dependencies).'
  return 'ERROR: ResolutionImpossible ' + reason + ' ' + lines.join(' | ')
}

export async function pipInstallGithubPython(
  python: string,
  work: string,
  selected: string,
  packageName: string,
  cwd: string,
  runner: typeof run,
  localUnits: string[] = [],
  extras: string[] = [],
  constraints: string[] = [],
  requirements: string[] = [],
  optionalInstallGroups: readonly string[] = ['export', 'web', 'cli'],
): Promise<void> {
  const locals = await localPythonProjects(selected)
  const target = work
  // A same-name sibling cannot replace the selected root or a missing-package retry.
  locals.set(normalizePythonName(packageName), target)
  const dependencyPins: Array<Record<string, unknown>> = []
  for (const directory of new Set([target, work, ...locals.values()])) {
    const manifestPath = join(directory, 'pyproject.toml')
    const original = await readFile(manifestPath, 'utf8').catch(() => '')
    if (original === '') continue
    const lockText = await readFile(join(directory, 'uv.lock'), 'utf8').catch(() => '')
    const locked = pinLockedGithubDependencies(original, lockText)
    if (locked.pins.length > 0) dependencyPins.push({ directory, pins: locked.pins,
      manifestSha256: createHash('sha256').update(original).digest('hex'), lockSha256: createHash('sha256').update(lockText).digest('hex') })
    // Preserve required dependency declarations. A host or resolver failure
    // cannot authorize deleting or relaxing an upstream requirement. The
    // same-source lock refinement above retains its explicit evidence ledger.
    if (locked.manifest !== original) await writeFile(manifestPath, locked.manifest, 'utf8')
    const readme = declaredProjectReadme(locked.manifest)
    if (readme !== undefined && !await isSafeRegularFile(join(directory, readme))) {
      await writeFile(join(directory, readme), `${packageName}\n`, 'utf8')
    }
  }
  if (dependencyPins.length > 0) await writeFile(join(cwd, 'dsh-med-dependency-pins.json'), JSON.stringify({ _locked: false, dependencyPins }, null, 2) + '\n')
  const manifest = await readFile(join(target, 'pyproject.toml'), 'utf8').catch(() => '')
  const first = siblingPythonInstallTargets(packageName, target, locals, manifest)
  const declared = (await installableLocalUnitDirs(selected, localUnits)).filter(item => item !== target)
  for (const directory of declared) {
    const name = await pythonProjectName(directory)
    if (name !== undefined && normalizePythonName(name) === normalizePythonName(packageName)) {
      throw new Error('source-python-component: a local dependency duplicates the selected package identity')
    }
  }
  const ordered = [...new Set([...declared, ...first])]
  // Keep local dependency declarations in package metadata. Explicit pinned
  // source targets participate together in the same pip resolver invocation.
  // 数据：导出的固定源码根；算法：阻止动态版本插件向上读取编排仓的 Git 元数据。
  const buildEnvironment: NodeJS.ProcessEnv = { ...providerVenvEnvironment(python), GIT_CEILING_DIRECTORIES: selected }
  if (/\bmaturin\b/i.test(manifest)) {
    const cargo = await sourceCargoExecutable()
    if (cargo !== undefined) {
      const cargoDir = dirname(cargo)
      const pathKey = process.platform === 'win32' ? 'PATH' : 'PATH'
      buildEnvironment[pathKey] = buildEnvironment[pathKey] ? `${cargoDir}${delimiter}${buildEnvironment[pathKey]}` : cargoDir
    }
  }
  const selectedExtras = [...new Set([...extras, ...optionalInstallGroups.filter(group => pyprojectOptionalSpecs(manifest, group).length > 0)])]
  const selectedRequirements = pyprojectDependencySpecs(manifest, selectedExtras)
  const effectiveConstraints = [...new Set([...constraints, ...pythonCompatibilityConstraints(selectedRequirements), ...sourceFastMcpConstraints(selectedRequirements)])]
  const constraintFile = join(cwd, 'dsh-med-source-constraints.txt')
  if (effectiveConstraints.length > 0) await writeFile(constraintFile, effectiveConstraints.join('\n') + '\n')
  const install = async (targets: string[]) => {
    const result = await runner(venvPipCommand(python, ['install', '--disable-pip-version-check', '--no-input', '--no-user', ...(effectiveConstraints.length === 0 ? [] : ['--constraint', constraintFile]), ...targets]), { cwd, env: buildEnvironment, timeoutMs: 2_400_000 })
    // A partial pip transcript is not a resolver verdict. Don't look for
    // sibling projects in it or bury the deadline below upstream Git output.
    if (result.limitError) {
      const step = targets[0] === '--no-deps' ? 'source build' : 'dependency installation'
      throw new Error(`github-pypi installation failed: ${result.limitError} (${step})`)
    }
    return result
  }
  // Resolve all selected extras alongside the source and its local dependencies.
  const installTarget = withPythonExtras(target, selectedExtras)
  const sourceTargets = [...ordered, installTarget]
  let localTargets = [...requirements, ...sourceTargets]
  const identity = await install(['--no-deps', ...sourceTargets])
  if (identity.exitCode !== 0) throw new Error(`github-pypi installation failed: ${githubPipDiagnostic(identity)}`)
  let result = await install(localTargets)
  if (result.exitCode !== 0) {
    const combined = `${result.stderr}\n${result.stdout}`
    const extraDirs = missingPipDistributions(combined)
      .map(name => locals.get(normalizePythonName(name)))
      .filter((directory): directory is string => directory !== undefined)
    if (extraDirs.length > 0) {
      localTargets = [...requirements, ...new Set([...ordered, ...extraDirs].filter(directory => directory !== target)), installTarget]
      result = await install(localTargets)
    }
  }
  if (result.exitCode !== 0) throw new Error(`github-pypi installation failed: ${githubPipDiagnostic(result)}`)
  if (selectedRequirements.some(requirement => /^fastmcp\b/i.test(requirement.trim()))
      && !selectedRequirements.some(requirement => /^fastmcp\s*@\s*git\+/i.test(requirement.trim()))
      && !requiresModernStandaloneFastMcp(selectedRequirements)) {
    // Resolve with the source projects and their declared dependencies together;
    // standalone range installs can replace a valid exact FastMCP/MCP pairing.
    const capped = await install([...localTargets, 'mcp<2', 'fastmcp<3'])
    if (capped.exitCode !== 0) throw new Error(`could not resolve compatible FastMCP 2 and MCP SDK 1: ${githubPipDiagnostic(capped)}`)
  }
}

export function githubNpmEntrypointCandidates(relative: string, manifest: { main?: unknown; module?: unknown }): string[] {
  const extras = [
    typeof manifest.main === 'string' ? manifest.main.replace(/^\.\//, '') : undefined,
    typeof manifest.module === 'string' ? manifest.module.replace(/^\.\//, '') : undefined,
    'dist/index.js',
    'dist/server.js',
    'dist/cli.js',
    'dist/mcp.js',
    'build/index.js',
    'build/server.js',
    'lib/index.js',
    'src/index.js',
    'src/index.ts',
    'src/server.js',
    'src/server.ts',
    'src/mcp.ts',
    'src/mcp.js',
    'src/cli.ts',
    'index.js',
    'index.ts',
    'server.js',
    'server.ts',
    'mcp.js',
    'mcp.ts',
    'bin/server.js',
    'bin/cli.js',
    'bin/index.js',
    'bin/mcp.js',
  ]
  return [relative, ...extras].filter((value, index, all): value is string => value !== undefined && all.indexOf(value) === index)
}

export async function recoverGithubNpmEntrypoint(work: string, relative: string, manifest: { main?: unknown; module?: unknown }): Promise<string> {
  for (const candidate of githubNpmEntrypointCandidates(relative, manifest)) {
    if (candidate.startsWith('/') || candidate.includes('\\') || candidate.split('/').some(part => part === '' || part === '.' || part === '..')) continue
    const path = resolve(work, candidate)
    if (!path.startsWith(`${resolve(work)}${sep}`)) continue
    if (await isSafeRegularFile(path)) return candidate
  }
  throw new Error('github-npm entrypoint is missing or unsafe')
}

export async function compileGithubNpmTypescript(work: string, runner: typeof run): Promise<void> {
  if (!await isSafeRegularFile(join(work, 'tsconfig.json'))) return
  const compiler = join(work, 'node_modules', 'typescript', 'bin', 'tsc')
  if (!await isSafeRegularFile(compiler)) {
    const installed = await runner(npmArgv('install', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund', 'typescript@5', '@types/node'), { cwd: work, env: providerEnvironment(), timeoutMs: 300_000 })
    if (installed.exitCode !== 0) throw new Error(`could not install TypeScript to recover github-npm entrypoint: ${installed.stderr.trim() || installed.stdout.trim()}`)
  }
  if (!await isSafeRegularFile(compiler)) throw new Error('TypeScript compiler is missing after install')
  const built = await runner([process.execPath, compiler, '-p', 'tsconfig.json', '--pretty', 'false', '--skipLibCheck'], { cwd: work, env: providerEnvironment(), timeoutMs: 300_000 })
  if (built.exitCode !== 0) throw new Error(`github-npm TypeScript compile failed: ${built.stderr.trim() || built.stdout.trim()}`)
}

export async function githubNodeSourceLaunch(work: string, entrypoint: string, plan: InstallPlan, runner: typeof run): Promise<{ command: string; args: string[] }> {
  const policy = reviewedNodeSourceEntrypoint(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.version ?? '', plan.type)
  if (startupRequested() && policy?.kind === 'deployment-app' && policy.cdkSynthesisTemplate === undefined) {
    throw new Error('the selected cdk-app is a deployment application; use installation verification to install its files without executing deployment logic')
  }
  const text = await readFile(entrypoint, 'utf8')
  // Keep the existing unreviewed TS path unchanged. Compatibility runtimes are
  // never inferred for arbitrary sources or selected after a startup failure.
  const hasShellOrBunShebang = /^#![^\r\n]*\b(?:bash|sh|bun)\b/.test(text)
  if (policy === undefined && !hasShellOrBunShebang) return { command: process.execPath, args: nodeEntrypointArgs(entrypoint) }
  const runtime: NodeSourceRuntime = nodeSourceRuntime(text, entrypoint, policy?.runtime)
  plan.details.nodeRuntime = runtime
  const executables: { node: string; tsxLoader?: string; bun?: string; bash?: string } = { node: process.execPath }
  if (runtime === 'tsx') {
    const loader = join(work, 'node_modules', 'tsx', 'dist', 'loader.mjs')
    const manifest = join(work, 'node_modules', 'tsx', 'package.json')
    const version = await readFile(manifest, 'utf8').then(value => (JSON.parse(value) as { version?: string }).version).catch(() => undefined)
    if (version !== '4.20.5' || !await isSafeRegularFile(loader)) {
      const installed = await runner(npmArgv('install', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund', 'tsx@4.20.5'), { cwd: work, env: providerEnvironment(), timeoutMs: 300_000 })
      if (installed.exitCode !== 0) throw new Error(`reviewed TypeScript runtime installation failed: ${installed.stderr.trim() || installed.stdout.trim()}`)
    }
    const installedVersion = await readFile(manifest, 'utf8').then(value => (JSON.parse(value) as { version?: string }).version).catch(() => undefined)
    if (installedVersion !== '4.20.5' || !await isSafeRegularFile(loader)) throw new Error('reviewed tsx@4.20.5 runtime is missing after installation')
    executables.tsxLoader = loader
    plan.details.nodeRuntimeVersion = '4.20.5'
  } else if (runtime === 'bun' || runtime === 'bash') {
    const managed = runtime === 'bun' && plan.type === 'cli' && policy?.managedLiteratureBun === true
      ? await (await import('./literature-bun.js')).prepareLiteratureBun(work, runner) : undefined
    const interpreter = managed?.command ?? await sourceNodeInterpreter(runtime)
    plan.details.runtimeRequirements = [runtime]
    plan.details.runtimeExecutablePresent = interpreter !== undefined
    if (managed !== undefined) {
      plan.details.nodeRuntimeVersion = managed.version
      plan.details.nodeRuntimeArtifact = managed.evidence
    }
    if (interpreter === undefined && startupRequested()) throw new Error(`source npm entrypoint requires the ${runtime === 'bun' ? 'Bun (bun)' : 'Bash (bash)'} runtime; installed source files do not prove runtime readiness`)
    // Installation scope records the unresolved command as a requirement. The
    // command is never run in that scope, and startup remains unverified.
    executables[runtime] = interpreter ?? runtime
  }
  return nodeSourceLaunch(entrypoint, runtime, executables)
}

/** Bind the root project to the selected component; local units remain dependencies. */
export function sourcePythonComponentDirectory(plan: InstallPlan): string | undefined {
  const requested = parseGithubLocator(plan.requestedSource)?.subpath
  const declared = plan.details.subpath
  if (requested !== undefined && declared !== undefined && requested !== declared) {
    throw new Error('source-python-component: requested and planned directories differ')
  }
  const manifest = plan.details.sourceManifest
  if (manifest !== undefined && (safeGithubSubpath(manifest) === undefined
    || !['pyproject.toml', 'setup.py', 'setup.cfg'].includes(basename(manifest)))) {
    throw new Error('source-python-component: unsupported or unsafe selected manifest')
  }
  const directory = requested ?? declared ?? (manifest === undefined ? undefined : dirname(manifest).split(sep).join('/'))
  if (directory !== undefined && safeGithubSubpath(directory) === undefined) throw new Error('source-python-component: unsafe selected directory')
  if (directory !== undefined && manifest !== undefined && dirname(manifest).split(sep).join('/') !== directory) {
    throw new Error('source-python-component: selected manifest does not belong to the selected directory')
  }
  return directory
}

export async function sourcePythonWorkdir(root: string, plan: InstallPlan): Promise<{ work: string; sourceDirectory: string; sourceManifest: string; manifestSha256: string }> {
  const directory = sourcePythonComponentDirectory(plan)
  // Only legacy plans without any directory or manifest binding may discover a project.
  const work = directory === undefined ? await findSourceWorkdir(root, 'python') : resolve(root, directory)
  const sourceDirectory = relative(resolve(root), work).split(sep).join('/') || '.'
  if (safeGithubSubpath(sourceDirectory) === undefined) throw new Error('source-python-component: directory escapes the source export')
  for (let path = work; path !== resolve(root); path = dirname(path)) {
    const info = await lstat(path).catch(() => undefined)
    if (info?.isDirectory() !== true || info.isSymbolicLink()) throw new Error('source-python-component: selected directory is missing or unsafe')
  }
  const names = plan.details.sourceManifest === undefined ? ['pyproject.toml', 'setup.py', 'setup.cfg'] : [basename(plan.details.sourceManifest)]
  let manifestName: string | undefined
  for (const name of names) if (await isSafeRegularFile(join(work, name))) { manifestName = name; break }
  if (manifestName === undefined) throw new Error('source-python-component: selected install manifest is missing or unsafe')
  if (manifestName !== 'pyproject.toml' && await isSafeRegularFile(join(work, 'pyproject.toml'))) {
    const auxiliary = await readFile(join(work, 'pyproject.toml'), 'utf8')
    if (!reviewedPythonSetupAuxiliaryManifest(plan.details.repository!, plan.revision!, plan.details.packageName!, auxiliary)) {
      throw new Error('source-python-component: selected setup manifest cannot authorize a different pyproject build manifest')
    }
    // 此固定 pyproject 只有 Ruff 配置；包身份与依赖仍来自下方核对的 setup.py。
    plan.details.sourceEvidence = { ...plan.details.sourceEvidence,
      [sourceDirectory === '.' ? 'pyproject.toml' : sourceDirectory + '/pyproject.toml']: createHash('sha256').update(auxiliary).digest('hex') }
  }
  const sourceManifest = sourceDirectory === '.' ? manifestName : `${sourceDirectory}/${manifestName}`
  const bytes = await readFile(join(work, manifestName))
  const digest = createHash('sha256').update(bytes).digest('hex')
  const expected = plan.details.sourceEvidence?.[sourceManifest]
  if (expected !== undefined && expected !== digest) throw new Error('source-python-component: selected manifest digest differs from the plan')
  if (manifestName !== 'setup.py') {
    const identity = pyprojectProjectIdentity(bytes.toString('utf8'))
    if (identity.name !== undefined && normalizePythonName(identity.name) !== normalizePythonName(plan.details.packageName!)) {
      throw new Error('source-python-component: selected manifest package does not match the plan')
    }
  }
  return { work, sourceDirectory, sourceManifest, manifestSha256: `sha256:${digest}` }
}

export async function checkoutReviewedGithubSource(plan: InstallPlan, destination: string, runner: typeof run): Promise<void> {
  const repository = join(destination, 'repository.git')
  const selected = join(destination, 'selected')
  const archive = join(destination, 'source.tar')
  await mkdir(repository)
  await mkdir(selected)
  for (const argv of [
    ['git', 'init', '--bare', repository],
    ['git', '-C', repository, 'remote', 'add', 'origin', plan.details.repository!],
    ['git', '-C', repository, 'fetch', '--depth', '1', 'origin', plan.revision!],
    ['git', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', '-c', 'core.protectNTFS=false', '-c', 'core.autocrlf=false', '-C', repository, 'archive', '--format=tar', `--output=${archive}`, 'FETCH_HEAD', '--', ...plan.details.sourcePaths!],
  ]) {
    // GitHub source archives can be large (especially Python MCP repositories).
    // Keep the operation bounded, but allow slow links enough time to finish.
    const result = await runner(argv, { cwd: destination, env: { ...providerEnvironment(), GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs: 900_000 })
    if (result.exitCode !== 0) throw new Error(`could not fetch reviewed GitHub MCP source: ${result.stderr.trim() || result.stdout.trim()}`)
  }
  await extractTar({ file: archive, cwd: selected, strict: true, preservePaths: false, filter: (path, entry) => {
    if (path.startsWith('/') || path.split('/').some(part => part === '..' || part.includes(':'))) throw new Error('reviewed GitHub MCP archive contains an unsafe path')
    if ('type' in entry ? entry.type !== 'File' && entry.type !== 'Directory' : !entry.isFile() && !entry.isDirectory()) throw new Error('reviewed GitHub MCP archive contains a link or unsupported entry')
    return true
  } })
  await validateReviewedSourceTree(selected)
  const integrity = await providerTreeIntegrity(selected)
  if (integrity !== plan.details.sourceIntegrity) throw new Error('reviewed GitHub MCP source tree no longer matches the catalog')
}

export async function verifyGithubSourcePackageReceipt(provider: string, plan: InstallPlan): Promise<void> {
  const expectedKind = plan.details.providerKind === 'github-npm' ? 'github-npm-mcp'
    : plan.details.providerKind === 'github-pypi' ? 'github-pypi-mcp'
      : 'github-cargo-cli'
  const path = join(provider, 'dsh-med-receipt.json')
  const info = await lstat(path).catch(() => undefined)
  if (info?.isFile() !== true || info.isSymbolicLink()) throw new Error('GitHub source provider has no safe receipt')
  const recorded = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  if (recorded.schemaVersion !== 1 || recorded.kind !== expectedKind || recorded.packageName !== plan.details.packageName || recorded.version !== plan.details.version || recorded.repository !== plan.details.repository || recorded.revision !== plan.revision) {
    throw new Error('GitHub source provider receipt does not match the installation')
  }
}
