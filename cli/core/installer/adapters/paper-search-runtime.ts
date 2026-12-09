// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { venvPython } from '../engine/python.js'
import type { InstallPlan } from '../engine/types.js'
import type { run } from '../../shared/process.js'
import { providerEnvironment } from '../engine/shared.js'
import { isPaperSearchIeeeTool } from '../engine/mcp-source-entrypoints.js'
import { repoPath } from '../../shared/paths.js'

const pinnedSource = {
  repository: 'https://github.com/openags/paper-search-mcp',
  revision: 'cab1b5cc276a0cd004a0044003926a6440088049',
  packageName: 'paper-search-mcp',
  version: '0.1.4',
  manifest: '667114720469984a0a3c6b92ac9e5289432b41b9f860b7b09e0aa7a7239e056e',
  originalServer: '4932ba358e6fe74c26b83af19d646422919f2ffc33aa334781295a33145546f7',
} as const

export const PAPER_SEARCH_IEEE_RUNTIME = {
  policy: 'paper-search-ieee-open-access-v1',
  serverName: 'paper-search-ieee',
  providerSuffix: '-ieee-oa-v1',
  receipt: 'dsh-med-paper-search-ieee.json',
  editedServer: '45c0112482fd0ad3823c665043c6b16597d12830a390f85d07ae57463c6e45e2',
  adapterSha256: '899517f24d25ab37171043c3366f799545cc49ce8e01dd707e01320b21714462',
} as const

export const PAPER_SEARCH_ACM_RUNTIME = {
  policy: 'paper-search-acm-stdio-v1',
  serverName: 'paper-search-mcp',
  providerSuffix: '-acm-stdio-v1',
  receipt: 'dsh-med-paper-search-acm.json',
  editedServer: '2cdd5d5149788586d40976ff4d02ceb27905a26d956d3bc50925625dd62f78ee',
} as const

type PaperSearchRuntime = typeof PAPER_SEARCH_IEEE_RUNTIME | typeof PAPER_SEARCH_ACM_RUNTIME
const serverFile = 'paper_search_mcp/server.py'
const adapterFile = 'paper_search_mcp/academic_platforms/sagemed_ieee_open_access.py'
const sha = (input: string | Buffer): string => createHash('sha256').update(input).digest('hex')
function isPinnedPaperSearchSource(plan: InstallPlan): boolean {
  const pin = pinnedSource
  const details = plan.details
  return plan.type === 'mcp' && details.providerKind === 'github-pypi' && details.transport === 'stdio'
    && plan.revision === pin.revision && details.repository === pin.repository && details.packageName === pin.packageName
    && plan.resolvedSource === `github:openags/paper-search-mcp#${pin.revision}`
    && details.version === pin.version && details.entrypoint === pin.packageName && details.sourceManifest === 'pyproject.toml'
    && details.sourceEvidence?.['pyproject.toml'] === pin.manifest
}

export function bindReviewedPaperSearchRuntime(plan: InstallPlan, home: string): void {
  const details = plan.details
  const previousName = details.serverName
  const provider = details.providerPath
  const ieee = isPaperSearchIeeeTool(details.expectedTool)
  if (!ieee && (previousName !== PAPER_SEARCH_ACM_RUNTIME.serverName
    || details.expectedTool !== undefined && details.expectedTool !== 'search_acm')) return
  if (provider === undefined || !isPinnedPaperSearchSource(plan)) throw new Error('The Paper Search runtime requires its reviewed source and manifest')
  const runtime = ieee ? PAPER_SEARCH_IEEE_RUNTIME : PAPER_SEARCH_ACM_RUNTIME
  details.sourceBuildPolicy = runtime.policy
  details.providerPath = provider + runtime.providerSuffix
  details.sourceEvidence = { ...details.sourceEvidence, [serverFile]: pinnedSource.originalServer }
  if (ieee) {
    details.serverName = runtime.serverName
    details.runtimeDirectory = join(home, 'dsh-med', 'runtime', 'mcp', runtime.serverName)
    plan.actions = plan.actions.map(action => previousName === undefined ? action : action.replace(`'${previousName}'`, `'${runtime.serverName}'`))
  } else {
    details.previousProviderPath = provider
  }
}

export function isReviewedPaperSearchAcmRuntime(plan: InstallPlan): boolean {
  const { sourceBuildPolicy, serverName, expectedTool, sourceEvidence } = plan.details
  return sourceBuildPolicy === PAPER_SEARCH_ACM_RUNTIME.policy && serverName === PAPER_SEARCH_ACM_RUNTIME.serverName
    && (expectedTool === undefined || expectedTool === 'search_acm') && isPinnedPaperSearchSource(plan)
    && sourceEvidence?.[serverFile] === pinnedSource.originalServer
}

function reviewedPaperSearchPlan(plan: InstallPlan): PaperSearchRuntime | undefined {
  const { sourceBuildPolicy, serverName, expectedTool, sourceEvidence } = plan.details
  if (sourceBuildPolicy === PAPER_SEARCH_IEEE_RUNTIME.policy && serverName === PAPER_SEARCH_IEEE_RUNTIME.serverName
    && isPaperSearchIeeeTool(expectedTool) && isPinnedPaperSearchSource(plan) && sourceEvidence?.[serverFile] === pinnedSource.originalServer) {
    return PAPER_SEARCH_IEEE_RUNTIME
  }
  if (isReviewedPaperSearchAcmRuntime(plan)) return PAPER_SEARCH_ACM_RUNTIME
  if (sourceBuildPolicy === PAPER_SEARCH_IEEE_RUNTIME.policy || sourceBuildPolicy === PAPER_SEARCH_ACM_RUNTIME.policy) {
    throw new Error('The Paper Search runtime requires its reviewed source and launch identity')
  }
}

function patchIeeeRegistration(original: string): string {
  return original.replace(/^_ieee_api_key = get_env\("IEEE_API_KEY", ""\)\n[\s\S]+?(?=\n\n# ACM Digital Library)/m,
    `from .academic_platforms.sagemed_ieee_open_access import IEEEOpenAccessSearcher
ieee_searcher = IEEEOpenAccessSearcher()
ALL_SOURCES.append("ieee")`)
    .replace('Optional paid-platform connectors (disabled by default)\n# Set PAPER_SEARCH_MCP_IEEE_API_KEY to activate IEEE Xplore\n# (legacy IEEE_API_KEY is also supported).',
      'IEEE sources for the reviewed open-access installation.')
    .replace('Optional IEEE Xplore tools — registered only when API key is set', 'IEEE publication metadata and open-access PMC tools')
    .replace('Search IEEE Xplore for papers.  Requires PAPER_SEARCH_MCP_IEEE_API_KEY (or IEEE_API_KEY).',
      'Search the IEEE member record in Crossref without an API key. The result paper_id is a DOI.')
    .replace('List of paper dicts from IEEE Xplore.', 'List of paper dicts from Crossref deposits by IEEE.')
    .replace('IEEE metadata-only connector: direct PDF download is not implemented.',
      'Download an IEEE paper PDF available from the official PMC Open Access archive.')
    .replace('IEEE metadata-only connector: direct full-text reading is not implemented.',
      'Read PMC Open Access text for an IEEE DOI and store its published PDF.')
    .replaceAll('paper_id: IEEE Xplore paper identifier.', 'paper_id: IEEE DOI from search_ieee.')
    .replace(/    @mcp\.tool\(annotations=\{"readOnlyHint": True, "openWorldHint": True\}\)\n    async def read_ieee_paper/,
      '    @mcp.tool(annotations={"readOnlyHint": False, "openWorldHint": True})\n    async def read_ieee_paper')
    .replace('return ieee_searcher.read_paper(paper_id, save_path)', 'return await asyncio.to_thread(ieee_searcher.read_paper, paper_id, save_path)')
}

async function readOwnedFile(root: string, name: string): Promise<Buffer> {
  const parts = name.split('/')
  if (!parts.every(part => /^[A-Za-z0-9._-]+$/.test(part) && part !== '.' && part !== '..')) throw new Error('Unsafe Paper Search runtime file path')
  let path = root
  for (const [index, part] of parts.entries()) {
    path = join(path, part)
    const info = await lstat(path)
    if (index === parts.length - 1 ? !info.isFile() || info.size > 1_000_000 : !info.isDirectory()) {
      throw new Error('Unexpected file in the Paper Search runtime')
    }
  }
  return readFile(path)
}

export async function preparePaperSearchSource(plan: InstallPlan, work: string): Promise<void> {
  const runtime = reviewedPaperSearchPlan(plan)
  if (runtime === undefined) return
  const source = await readOwnedFile(work, serverFile)
  if (sha(source) !== pinnedSource.originalServer) throw new Error('Paper Search server.py differs from its pinned revision')
  // A live stdio host can itself be PID 1 inside a container.
  const watchdogFixed = source.toString('utf8').replace('        if ppid == 1 or ppid != original_ppid:', '        if ppid != original_ppid:')
  const adapted = runtime.policy === PAPER_SEARCH_IEEE_RUNTIME.policy ? patchIeeeRegistration(watchdogFixed) : watchdogFixed
  if (sha(adapted) !== runtime.editedServer) throw new Error('Paper Search runtime differs from its reviewed bytes')
  if (runtime.policy === PAPER_SEARCH_IEEE_RUNTIME.policy) {
    const module = await readFile(join(repoPath('installPythonOverlaysDir'), 'paper_search_ieee_open_access.py'))
    if (sha(module) !== runtime.adapterSha256) throw new Error('Paper Search IEEE overlay differs from its reviewed bytes')
    await writeFile(join(work, adapterFile), module, { flag: 'wx' })
  }
  await writeFile(join(work, serverFile), adapted)
}

export async function verifyPaperSearchRuntime(plan: InstallPlan, provider: string, runner: typeof run, mode: 'install' | 'reuse'): Promise<void> {
  const runtime = reviewedPaperSearchPlan(plan)
  if (runtime === undefined) return
  const expected: [string, string][] = [[serverFile, runtime.editedServer]]
  if (runtime.policy === PAPER_SEARCH_IEEE_RUNTIME.policy) expected.push([adapterFile, runtime.adapterSha256])
  const query = 'import importlib.metadata,json,sys; d=importlib.metadata.distribution(sys.argv[1]); print(json.dumps([str(d.locate_file(p)) for p in sys.argv[2:]]))'
  const result = await runner([venvPython(provider), '-I', '-B', '-c', query, pinnedSource.packageName, ...expected.map(([name]) => name)],
    { cwd: provider, env: providerEnvironment(), timeoutMs: 30_000, maxOutputBytes: 16_000 })
  if (result.exitCode !== 0) throw new Error('Cannot locate the fixed Paper Search installation')
  const paths = JSON.parse(result.stdout) as unknown
  if (!Array.isArray(paths) || paths.length !== expected.length) throw new Error('Paper Search reported unexpected installed files')
  const files = []
  for (const [index, [name, digest]] of expected.entries()) {
    const entry: unknown = paths[index]
    if (typeof entry !== 'string' || !isAbsolute(entry)) throw new Error('Installed Paper Search runtime path is invalid')
    const path = relative(provider, entry).split(sep).join('/')
    if (!path.startsWith('venv/') || !path.endsWith('/' + name)) throw new Error('Installed Paper Search runtime escaped the provider')
    if (sha(await readOwnedFile(provider, path)) !== digest) throw new Error('Installed Paper Search runtime differs from the reviewed overlay')
    files.push({ path, sha256: digest })
  }
  const witness = JSON.stringify({ schemaVersion: 1, policy: runtime.policy, revision: pinnedSource.revision, files }, null, 2) + '\n'
  if (mode === 'install') await writeFile(join(provider, runtime.receipt), witness, { flag: 'wx' })
  else if ((await readOwnedFile(provider, runtime.receipt)).toString('utf8') !== witness) throw new Error('Paper Search adaptation receipt differs from the reviewed installation')
}
