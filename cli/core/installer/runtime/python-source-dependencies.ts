// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MEDICAL_MCPS_NATIVE_SOURCE } from './python-mcp-native-object.js'
import { prepareReviewedMedicalApiRepair } from '../adapters/medical-mcp-api-repair.js'
import { reviewedPythonPackagingPolicy } from './python-source-packaging.js'
import { prepareTogoHttpSource } from './python-togo-http.js'
import { APPLE_HEALTH_CLICKHOUSE, APPLE_HEALTH_MCP_SOURCE } from '../adapters/apple-health-mcp-runtime.js'
import { appleHealthClickHouseQueryPolicy, isFixedAppleHealthClickHouse, prepareAppleHealthClickHouseQueries } from './apple-health-clickhouse-queries.js'
import { adaptPubmedMcpPublicSource, isFixedPubmedMcpSource, PUBMED_MCP_PUBLIC } from '../adapters/pubmed-mcp-runtime.js'
import { AACT_LOCAL, adaptAactLocalDatabase, isAactSource } from '../adapters/aact-local-runtime.js'

export interface ReviewedPythonSourcePolicy {
  name: string
  manifestSha256: string
  constraints: string[]
  auxiliaryFiles?: Record<string, string>
  localPackages: { path: string; name: string; version: string; manifestSha256: string }[]
  localWheels?: { path: string; name: string; version: string; sha256: string }[]
}

const PUBMED_SEARCH_SDK1 = {
  policy: 'pubmed-search-sdk1-stderr', repository: 'https://github.com/wavelovey/pubmed_search',
  revision: 'f56aa71342adbc3725901532b5f0e464219d27c8', packageName: 'pubmed-search', version: '0.1.0',
  manifestSha256: 'b83980af8a422d3b56b4bd12f2479232cf4d69fbee12f37e62f4e4992f29d995',
  requirement: 'mcp==1.30.0',
  serverPath: 'src/pubmed_search/server.py',
  serverSha256: 'be8145dfed3e249801b7f24187f241352bee57d77f84aef3c130aa022e82ae7c',
  adaptedServerSha256: '6073a3a48491a6441b1ca12ce1b064badeb9714930440a4c55bdf1f05da37dcd',
}
export const PUBMED_SEARCH_SDK1_POLICY = PUBMED_SEARCH_SDK1.policy

export const AUTOSEARCH_MCP_SDK1 = {
  policy: 'autosearch-mcp-sdk1', repository: 'https://github.com/0xmariowu/autosearch',
  revision: '00ad54c022a3effb9e848bb70b158b79584f6014', packageName: 'autosearch', version: '2026.04.26.2',
  entrypoint: 'autosearch-mcp', manifestSha256: '3da7a5311d0e85ea4df8f5caf7313947d078c41508f0d56c0730fbbe38fc644b',
  requirement: 'mcp==1.30.0',
  sourceFiles: {
    'autosearch/mcp/server.py': '7b49e98119ab827559012e570311ad2677bec898cac2e61f4d714398ee160693',
    'autosearch/mcp/cli.py': '85e1615b9164189fdf0cd14ccffb66a9708d54fa19362fe35fbae850095e9643',
  },
} as const

export function reviewedAutosearchMcpSdk1(details: {
  providerKind?: string; repository?: string; revision?: string; packageName?: string; version?: string;
  entrypoint?: string; sourceBuildPolicy?: string; pythonRequirements?: string[];
}): boolean {
  const source = AUTOSEARCH_MCP_SDK1
  return details.providerKind === 'github-pypi' && details.repository?.toLowerCase() === source.repository
    && details.revision === source.revision && details.packageName === source.packageName
    && details.version === source.version && details.entrypoint === source.entrypoint
    && details.sourceBuildPolicy === source.policy && details.pythonRequirements?.includes(source.requirement) === true
}

export function reviewedPubmedSearchSdk1(details: {
  providerKind?: string; repository?: string; revision?: string; packageName?: string; version?: string;
  sourceBuildPolicy?: string; pythonRequirements?: string[];
}): boolean {
  return details.providerKind === 'github-pypi' && details.repository?.toLowerCase() === PUBMED_SEARCH_SDK1.repository
    && details.revision === PUBMED_SEARCH_SDK1.revision && details.packageName === PUBMED_SEARCH_SDK1.packageName
    && details.version === PUBMED_SEARCH_SDK1.version && details.sourceBuildPolicy === PUBMED_SEARCH_SDK1_POLICY
    && details.pythonRequirements?.includes(PUBMED_SEARCH_SDK1.requirement) === true
}

const DEEPCELL_DIRECTORY = 'servers/mcp-deepcell'
const DEEPCELL_SERVER_FILE = 'mcp_deepcell/server.py'
const DEEPCELL_SOURCE_SERVER = `src/${DEEPCELL_SERVER_FILE}`
const DEEPCELL_SERVER_SHA256 = 'e25bcbc892b4731a7ea97e0d34017b6230321675f6aef5ddaec81eaaf90e6645'
const DEEPCELL_OVERLAY_SERVER_SHA256 = 'fc7617448f29a05889ddf5d2b9d88f4666a3684f33f7f35b377243d5f3200060'
const DEEPCELL_SHARED_MODULES = {
  '__init__.py': '50f9099940908851ebd575c5e7ccdb2966fb11da3ff9f414eb7b83ae7767c987',
  'config.py': '56a495cbe719fb4b50bc8458398dee6f1dde9417e19eebfa1f7d60acf36b06e0',
  'dry_run.py': '748e03662869992fb31d0392c464a5e9e2753a32cff9d155dfc8bf42da42405f',
  'graded_result.py': 'e339d326ee847b6583611563cf93e909bae4a98c133222eabd2d5064a2f13075',
  'logging.py': '16d6595be8103293a804902927ec25c8cc6dc889f8625bf206d6126daa1432d6',
  'transport.py': 'ea82b2e408cd1ca195d90e0297c5fe18ce74fc350dd075c2556aa2346d9bb841',
  'validation.py': '4122b1ff676fcdab51ac42bef7a914bfeebd3cde1f47c95f87bee80e82b6366f',
}
const DEEPCELL_LAYOUT = {
  policy: 'deepcell-overlay-compatibility-v2',
  previousPolicy: 'deepcell-shared-sources-v1',
  pythonModule: 'mcp_deepcell.__main__',
  sourcePaths: [DEEPCELL_DIRECTORY, 'shared'],
  sourceEvidence: {
    [`${DEEPCELL_DIRECTORY}/pyproject.toml`]: '629ee32585ace33793c72ab5839523f354b135b549cf879a301364c3b9606d26',
    [`${DEEPCELL_DIRECTORY}/Dockerfile`]: '1eaeacb3d7754b2ecceda3445afb5983bece171087e3653a1b3d502b98e3f7e7',
    [`${DEEPCELL_DIRECTORY}/src/mcp_deepcell/__main__.py`]: 'fca6bbab106ae619b243b9f9cc4ccd9e82673628fad5a116e4d9d4067dd7961f',
    [`${DEEPCELL_DIRECTORY}/${DEEPCELL_SOURCE_SERVER}`]: DEEPCELL_SERVER_SHA256,
    'shared/pyproject.toml': '0be4a45dcb98d419666a2cb1b793bc341af6a1867fa6276c0f8976bc514d3ebf',
    ...Object.fromEntries(Object.entries(DEEPCELL_SHARED_MODULES).map(([name, digest]) => [`shared/common/${name}`, digest])),
  },
  // TensorFlow 2.8 needs NumPy 1 and protobuf <3.20. Use compatible GCS
  // libraries in the same environment without changing the upstream manifest.
  constraints: ['deepcell==0.12.10', 'tensorflow==2.8.4', 'numpy==1.26.4', 'opencv-python-headless==4.11.0.86',
    'protobuf==3.19.6', 'google-cloud-storage==3.4.0', 'google-api-core==2.24.1',
    'googleapis-common-protos==1.63.0', 'proto-plus==1.24.0', 'fastmcp==2.14.1', 'mcp<2'],
  requirements: ['pydantic-settings==2.13.1'],
}

/** The pinned upstream container stages shared/common as source in Python 3.10. */
export function reviewedDeepCellLayout(repository: string, revision: string, name: string, version: string, directory?: string): typeof DEEPCELL_LAYOUT | undefined {
  if (repository.toLowerCase() !== 'https://github.com/lynnlangit/precision-medicine-mcp'
    || revision !== '52394602b442f25808b5c6f96d7be1029d1cbf04'
    || name !== 'mcp-deepcell' || version !== '0.2.0' || directory !== DEEPCELL_DIRECTORY) return undefined
  return DEEPCELL_LAYOUT
}

export async function prepareDeepCellLayout(selected: string, work: string, layout: typeof DEEPCELL_LAYOUT) {
  for (const [path, digest] of Object.entries(layout.sourceEvidence)) await checkedSourceBytes(selected, path, digest)
  const common = join(work, 'src', 'common')
  await mkdir(common)
  for (const [name, digest] of Object.entries(DEEPCELL_SHARED_MODULES)) {
    const source = await checkedSourceBytes(selected, `shared/common/${name}`, digest)
    await writeFile(join(common, name), source, { flag: 'wx' })
  }
  const server = await checkedManifest(work, DEEPCELL_SOURCE_SERVER, DEEPCELL_SERVER_SHA256)
  // scikit-image exposes the boundary function under segmentation.
  const overlay = server.replace('from skimage import color, measure\n',
    'from skimage import color, measure\nfrom skimage.segmentation import find_boundaries\n')
    .replace('measure.find_boundaries(', 'find_boundaries(')
  const adaptedServerSha256 = createHash('sha256').update(overlay).digest('hex')
  if (adaptedServerSha256 !== DEEPCELL_OVERLAY_SERVER_SHA256) throw new Error('DeepCell overlay compatibility source differs from its reviewed build')
  await writeFile(join(work, DEEPCELL_SOURCE_SERVER), overlay, { encoding: 'utf8' })
  return { policy: layout.policy, sourceEvidence: layout.sourceEvidence, adaptedServerSha256,
    constraints: layout.constraints, requirements: layout.requirements }
}

export async function verifyInstalledDeepCellLayout(sitePackages: string): Promise<void> {
  for (const [name, digest] of Object.entries(DEEPCELL_SHARED_MODULES)) await checkedSourceBytes(sitePackages, `common/${name}`, digest)
  await checkedSourceBytes(sitePackages, DEEPCELL_SERVER_FILE, DEEPCELL_OVERLAY_SERVER_SHA256)
}

const RWA_REVISION = '51dcaa8a22b8ee54cdcc864a7d3e92d63f2c4a1d'
const PYOMOP_REVISION = 'dfaa6d4062dbc600f52f5377019a347c4caa2cc7'
const PYOMOP_MANIFEST = '1f0e1a65e93ec6ea6b049d2ba5512434082cdb724d5224ca83c4f75428f86137'
const PYOMOP_ARCHIVE_VERSION = '0.1.0'
const PYOMOP_HTTP_SERVER = 'e74df522a4f0ccadc01a439ab1e6bc07b402e4e8d636c4e599ac15e2a58138f9'
const PYOMOP_HTTP_CHANGES = [
  ['from starlette.routing import Route', 'from starlette.routing import Mount, Route\n        from starlette.responses import Response'],
  ['SseServerTransport("/messages")', 'SseServerTransport("/messages/")'],
  ['        async def handle_post(request):\n            return await sse.handle_post_message(request)\n', '            return Response()\n'],
  ['Route("/messages", endpoint=handle_post, methods=["POST"])', 'Mount("/messages/", app=sse.handle_post_message)'],
] as const

/** 数据：固定PyOMOP来源与具体HTTP命令；算法：摘要绑定ASGI修复配方，其他命令不继承缓存或适配。 */
export function pyomopHttpSourceRecipe(repository: string, revision: string, packageName: string, version: string, command?: string): string | undefined {
  if (repository.toLowerCase() !== 'https://github.com/dermatologist/pyomop' || revision !== PYOMOP_REVISION
      || packageName !== 'pyomop' || version !== PYOMOP_ARCHIVE_VERSION || command !== 'pyomop-mcp-server-http') return undefined
  return createHash('sha256').update(JSON.stringify({ manifest: PYOMOP_MANIFEST, server: PYOMOP_HTTP_SERVER, changes: PYOMOP_HTTP_CHANGES })).digest('hex')
}

/** The pinned PyOMOP manifest declares this version for builds from an archive without Git metadata. */
export function reviewedPyomopArchiveVersion(repository: string, revision: string, packageName: string, manifestSha256?: string): string | undefined {
  if (repository.toLowerCase() === 'https://github.com/dermatologist/pyomop' && revision === PYOMOP_REVISION
      && packageName === 'pyomop' && manifestSha256 === PYOMOP_MANIFEST) return PYOMOP_ARCHIVE_VERSION
  return undefined
}

/** 数据：固定共享包与遗漏的本地模块；算法：核对原文件后补打包包含项，保留依赖声明并返回审计摘要。 */
export async function prepareReviewedPythonLocalPackaging(repository: string, revision: string, selected: string, command?: string): Promise<Record<string, string> | undefined> {
  if (isFixedAppleHealthClickHouse(repository, revision)) return prepareAppleHealthClickHouseQueries(selected)
  if (isAactSource(repository, revision, AACT_LOCAL.packageName)) {
    await checkedManifest(selected, 'pyproject.toml', AACT_LOCAL.manifestSha256)
    const path = 'src/database.py'
    const original = await checkedManifest(selected, path, AACT_LOCAL.databaseSha256)
    const content = adaptAactLocalDatabase(original)
    const digest = createHash('sha256').update(content).digest('hex')
    if (digest !== AACT_LOCAL.adaptedDatabaseSha256) throw new Error('Unexpected reviewed AACT database module output')
    await writeFile(join(selected, path), content, 'utf8')
    return { policy: AACT_LOCAL.policy, [path]: digest }
  }
  if (isFixedPubmedMcpSource(repository, revision, PUBMED_MCP_PUBLIC.packageName)) {
    const source = PUBMED_MCP_PUBLIC
    await checkedManifest(selected, 'pyproject.toml', source.manifestSha256)
    const outputs = await Promise.all((Object.keys(source.sourceFiles) as (keyof typeof source.sourceFiles)[]).map(async path => {
      const original = await checkedManifest(selected, path, source.sourceFiles[path])
      const content = adaptPubmedMcpPublicSource(path, original)
      const digest = createHash('sha256').update(content).digest('hex')
      if (digest !== source.adaptedFiles[path]) throw new Error(`Unexpected reviewed PubMed MCP build output: ${path}`)
      return { path, content, digest }
    }))
    for (const { path, content } of outputs) await writeFile(join(selected, path), content, 'utf8')
    return { policy: source.policy, ...Object.fromEntries(outputs.map(({ path, digest }) => [path, digest])) }
  }
  const pubmed = PUBMED_SEARCH_SDK1
  if (repository.toLowerCase() === pubmed.repository && revision === pubmed.revision) {
    await checkedManifest(selected, 'pyproject.toml', pubmed.manifestSha256)
    const original = await checkedManifest(selected, pubmed.serverPath, pubmed.serverSha256)
    const adapted = original.replace("    handlers=[\n        logging.StreamHandler(sys.stderr),\n        logging.FileHandler('pubmed_search.log')\n    ]",
      '    handlers=[logging.StreamHandler(sys.stderr)]')
      .replace('logger.info(f"Configured Entrez with email: {email}")', 'logger.info("Configured Entrez contact email")')
    const adaptedSha256 = createHash('sha256').update(adapted).digest('hex')
    if (adaptedSha256 !== pubmed.adaptedServerSha256) throw new Error('reviewed PubMed Search logging differs from its fixed source')
    await writeFile(join(selected, pubmed.serverPath), adapted)
    return { policy: pubmed.policy, originalSha256: pubmed.serverSha256, adaptedSha256 }
  }
  const togo = await prepareTogoHttpSource(repository, revision, selected, command)
  if (togo !== undefined) return togo
  if (pyomopHttpSourceRecipe(repository, revision, 'pyomop', '0.1.0', command) !== undefined) {
    await checkedManifest(selected, 'pyproject.toml', PYOMOP_MANIFEST)
    const original = await checkedManifest(selected, 'src/pyomop/mcp/server.py', PYOMOP_HTTP_SERVER)
    let adapted = original
    for (const [before, after] of PYOMOP_HTTP_CHANGES) {
      if (adapted.split(before).length !== 2) throw new Error('PyOMOP HTTP repair anchor differs from its fixed source')
      adapted = adapted.replace(before, after)
    }
    await writeFile(join(selected, 'src/pyomop/mcp/server.py'), adapted)
    return { policy: 'pyomop-sse-asgi-v1', originalSha256: PYOMOP_HTTP_SERVER, adaptedSha256: createHash('sha256').update(adapted).digest('hex') }
  }
  const medical = await prepareReviewedMedicalApiRepair(repository, revision, selected)
  if (medical !== undefined) return medical
  if (repository.toLowerCase() === 'https://github.com/darkroaster/pubmearch'
      && revision === 'f71dd9424c75a566aff1b9d18ec6151dbc96040a') {
    await checkedManifest(selected, 'pyproject.toml', 'e25923def1dcc1b3167e3a88e0a9c6c031458bc61d971850e57f441a38acc6ba')
    const originalSha256 = 'b0494774c835a3c16415a581a1f8d6b0b55115ca0652c4d4797243e9835a6807'
    const original = await checkedManifest(selected, 'pubmearch/server.py', originalSha256)
    // SDK 1 使用 instructions；原 manifest 声明 main，但文件仅有 __main__ 分支。
    const adapted = original.replace('description="MCP server for analyzing PubMed search results"', 'instructions="MCP server for analyzing PubMed search results"')
      .replace('if __name__ == "__main__":\n    os.makedirs(results_dir, exist_ok=True)\n    pubmearch.run()',
        'def main():\n    os.makedirs(results_dir, exist_ok=True)\n    pubmearch.run()\n\nif __name__ == "__main__":\n    main()')
    await writeFile(join(selected, 'pubmearch', 'server.py'), adapted)
    return { policy: 'pubmearch-sdk1-console-v1', originalSha256, adaptedSha256: createHash('sha256').update(adapted).digest('hex') }
  }
  if (repository.toLowerCase() !== 'https://github.com/lynnlangit/precision-medicine-mcp'
      || revision !== '52394602b442f25808b5c6f96d7be1029d1cbf04') return undefined
  const originalSha256 = '0be4a45dcb98d419666a2cb1b793bc341af6a1867fa6276c0f8976bc514d3ebf'
  const moduleSha256 = '27e8e85dce097b0d1d3f2b99023a9b356cdbd86794aa942e942532c7f2769417'
  const costModuleSha256 = '94bd5eb4a9c6f899bdbf6c07ee1d3485bb7c3c351a91edbf0ef55348640034ba'
  const manifest = await checkedManifest(selected, 'shared/pyproject.toml', originalSha256)
  await checkedManifest(selected, 'shared/utils/api_retry.py', moduleSha256)
  await checkedManifest(selected, 'shared/utils/cost_tracking.py', costModuleSha256)
  const adapted = manifest + '\n[tool.hatch.build.targets.wheel.force-include]\n"utils/api_retry.py" = "api_retry.py"\n"utils/cost_tracking.py" = "cost_tracking.py"\n'
  await writeFile(join(selected, 'shared', 'pyproject.toml'), adapted)
  return { policy: 'precision-shared-utils-v1', originalSha256, moduleSha256, costModuleSha256,
    adaptedSha256: createHash('sha256').update(adapted).digest('hex') }
}
const RWA_MANIFESTS: Record<string, string> = {
  'research-workflow-assistant': '480f33f9e27f37330b85814a9ab8e8dcb0c623723ce542dde03679f76b5385a1',
  'bibliography-manager': '38852b22abc20eb0d2590c890ad2fb620364777792a79d1aa5799d7292deb145',
  'chat-exporter': '7eb58072331d05707ca2b32dc52ed22ef89f2874aa3ba5215114a6f4df9f988e',
  'crossref-server': '90ae3b9c0725f1e17edf5ea6a996e4859be96e43b0d236acd651ef85db97ba0c',
  'europe-pmc-server': '45d0fe751d418387477ad58b082b76f2bf1099016efb2da917c0e18f87e1ad94',
  'google-workspace-server': 'a416299dfc8c1e52c377ea5e07949bf164486091b9cd0bdca7af7cfd128f6056',
  'openalex-server': '89d7c7c8149d04f6b7837f5ae8c9838cfda7d00d660b06b61596cf819877ccf3',
  'prisma-tracker': 'fc4ef2308fbf2a51eebae67d778ca013c9865e66d576fdaf449abb768899357f',
  'project-tracker': '70ba54f30a4ef9379d6250ee26d24660189d4149bf34b40a138f65aa940da44c',
  'pubmed-mcp-server': 'b5b6111517d8fc2ac52692ce4e2a768a0a3afcf24ef0240d8b85f87166e33bf2',
  'semantic-scholar-server': '400570bc8f86b7acd6b5e978a9961834927688f2d7acfaf59471666ad9119287',
  'zotero-local-server': 'afa7975afefca2ceb39f346e69b1a0ded790dcf02e43cbae3fc9bb84c468aeca',
  'zotero-server': '0613906398999cebad9bfa12d119f95e447c444490d2946b64e658ea6bc6490a',
}
const RWA_SHARED_USERS = new Set(['research-workflow-assistant', 'bibliography-manager', 'chat-exporter', 'crossref-server', 'europe-pmc-server', 'openalex-server', 'pubmed-mcp-server', 'semantic-scholar-server', 'zotero-server'])

const OMICSCLAW_SOURCE = { repository: 'https://github.com/tiangzlab/omicsclaw',
  revision: '6fbd79f262e3fd3552efe9f675574ffb165019ab', packageName: 'omicsclaw' }
export const OMICSCLAW_INTERACTIVE_POLICY = 'omicsclaw-interactive-dependencies-v1'

export function reviewedOmicsClawInteractive(repository?: string, revision?: string, packageName?: string, bin?: string): boolean {
  return repository?.toLowerCase() === OMICSCLAW_SOURCE.repository && revision === OMICSCLAW_SOURCE.revision
    && packageName === OMICSCLAW_SOURCE.packageName && (bin === 'oc-chat' || bin === 'omicsclaw-chat')
}

/** Compatibility follows reviewed imports in an immutable source, never all MCP packages. */
export function reviewedPythonSourcePolicy(repository: string, revision: string, packageName: string, cliBin?: string): ReviewedPythonSourcePolicy | undefined {
  if (isAactSource(repository, revision, packageName)) {
    return { name: AACT_LOCAL.policy, manifestSha256: AACT_LOCAL.manifestSha256, constraints: ['mcp==1.30.0'],
      localPackages: [], auxiliaryFiles: { 'src/database.py': AACT_LOCAL.databaseSha256 } }
  }
  if (isFixedPubmedMcpSource(repository, revision, packageName)) {
    const source = PUBMED_MCP_PUBLIC
    return { name: source.policy, manifestSha256: source.manifestSha256, constraints: [source.sdk],
      localPackages: [], auxiliaryFiles: source.sourceFiles }
  }
  // In SDK 2 the low-level Server no longer exposes the list_tools/call_tool decorators.
  const pubmed = PUBMED_SEARCH_SDK1
  if (repository.toLowerCase() === pubmed.repository && revision === pubmed.revision && packageName === pubmed.packageName) {
    return { name: pubmed.policy, manifestSha256: pubmed.manifestSha256, constraints: [pubmed.requirement], localPackages: [],
      auxiliaryFiles: { [pubmed.serverPath]: pubmed.serverSha256 } }
  }
  const autosearch = AUTOSEARCH_MCP_SDK1
  if (repository.toLowerCase() === autosearch.repository && revision === autosearch.revision && packageName === autosearch.packageName
    && (cliBin === undefined || cliBin === autosearch.entrypoint)) {
    return { name: autosearch.policy, manifestSha256: autosearch.manifestSha256, constraints: [autosearch.requirement],
      localPackages: [], auxiliaryFiles: autosearch.sourceFiles }
  }
  if (isFixedAppleHealthClickHouse(repository, revision) && packageName === APPLE_HEALTH_MCP_SOURCE.packageName) {
    return { name: appleHealthClickHouseQueryPolicy, manifestSha256: APPLE_HEALTH_CLICKHOUSE.manifestSha256,
      constraints: ['chdb==4.5.1', 'chdb-core==26.11.1'], localPackages: [], auxiliaryFiles: APPLE_HEALTH_CLICKHOUSE.sourceEvidence }
  }
  // 数据：固定源码及其原 uv.lock；算法：按原锁定的直接依赖安装，保留 manifest 的 extras 和完整依赖声明。
  const medical = MEDICAL_MCPS_NATIVE_SOURCE
  if (repository.toLowerCase() === medical.repository && revision === medical.revision && packageName === medical.packageName) {
    return { name: 'medical-mcps-original-lock-v1', manifestSha256: medical.manifestSha256,
      constraints: ["mcp==1.21.0", "httpx==0.28.1", "starlette==0.50.0", "uvicorn==0.38.0", "pydantic-settings==2.12.0", "pydantic==2.12.4", "chembl-webresource-client==0.10.9", "curl-cffi==0.13.0", "hishel==1.1.5", "tenacity==9.1.2", "sentry-sdk==2.44.0", "pyyaml==6.0.3", "neo4j==6.0.3", "bmt==1.4.6", "h2==4.3.0"], localPackages: [] }
  }
  if (repository.toLowerCase() === OMICSCLAW_SOURCE.repository && revision === OMICSCLAW_SOURCE.revision && packageName === OMICSCLAW_SOURCE.packageName) {
    // The bundled runtime declares these dependencies in environment.yml. The interactive extra in pyproject.toml is empty.
    const interactive = reviewedOmicsClawInteractive(repository, revision, packageName, cliBin)
    return { name: interactive ? OMICSCLAW_INTERACTIVE_POLICY : 'omicsclaw-cli-yaml-dependency',
      manifestSha256: 'ffa0b96c97f89477eff58d895f87165c8b3a0dcc4ec6363e6db73e1ebe4dcc6b',
      constraints: ['PyYAML==6.0.3', ...(interactive ? [
        'rich==15.0.0', 'prompt-toolkit==3.0.53', 'questionary==2.1.1', 'aiosqlite==0.22.1',
        'requests==2.34.2', 'openai==2.26.0', 'httpx==0.28.1',
      ] : [])], localPackages: [], auxiliaryFiles: {
        'environment.yml': '6a5581b2318f160eb43c2f4b0aacbf0abcb3fdb58200da88589e85f9e9634cda',
        'scripts/build-backend-runtime.py': '83d36b9697f1c9054fb7f07ec91f80a4b9dc2dbdca58f6d22907f765173a42f7',
        ...(interactive ? {
          'omicsclaw/surfaces/cli/__init__.py': 'dbd858408f540060451cc08d5803406101053ca80bde2105e8651ecb470fc83a',
          'omicsclaw/surfaces/cli/interactive.py': '0b527f7b50d59632554f6eae2347e6ffdd29b588bfab73a9ca67086305955d39',
        } : {}),
      } }
  }
  // 固定源码的 scholarly 导入 bibtexparser.bibdatabase；该模块只存在于 BibTeXParser 1 系列。
  if (repository.toLowerCase() === 'https://github.com/biocontext-ai/knowledgebase-mcp'
      && revision === '7e99be76f69ea89c713c4ddcc13842d70f8da6b2' && packageName === 'biocontext_kb') {
    return { name: 'biocontext-scholarly-bibtexparser1-v1',
      manifestSha256: '68a32ed3bf1ff7ef02f5dc3df5b8a004711eb18f69f736e33727d66b54504e34',
      constraints: ['bibtexparser<2'], localPackages: [] }
  }
  // 数据：已核对的MIT包装与原科学wheel；算法：只有该不可变包装身份使用随包Scanpy，不从同版本Registry替代。
  if (repository.toLowerCase() === 'https://github.com/uni-medical/awesome-dsh-med-plugin'
      && revision === '98e3cb6efbde553cb61e2508f64b8891e543173a' && packageName === 'dsh-med-paper2agent-scanpy') {
    return { name: 'paper2agent-scanpy-fixed-scientific-wheel-v1',
      manifestSha256: 'f8644e2cb3aeaf71876aab83e41a1ffa2d5667dea2e7b75fc34079bd11eb1aa4', constraints: [], localPackages: [],
      localWheels: [{ path: 'capabilities/paper2agent-scanpy/vendor/scanpy-1.12.4-py3-none-any.whl', name: 'scanpy', version: '1.12.4',
        sha256: '9d0a805e6307c6b809a4c1f426665727221120fd779e898673d358d208c6dd2d' }] }
  }
  const cliSdk1 = [
    ['https://github.com/dermatologist/pyomop', PYOMOP_REVISION, 'pyomop', PYOMOP_MANIFEST],
    ['https://github.com/appsilon/tealflowmcp', '1e2b752559c844f5fac29d4c7a0a97969e551239', 'tealflow-mcp', '79a617957b36a23b3da16731e168512e1b5c09bf6e2fe54420c88a2b26ebe244'],
  ].find(row => row[0] === repository.toLowerCase() && row[1] === revision && row[2] === packageName)
  // 数据：固定源码的 SDK 1 导入和未设上界的声明；算法：在原范围内选择 SDK 1，保留其他依赖。
  if (cliSdk1 !== undefined) return { name: packageName + '-sdk1-v1', manifestSha256: cliSdk1[3]!, constraints: ['mcp>=1.26,<2'], localPackages: [] }
  const packaging = reviewedPythonPackagingPolicy(repository, revision, packageName)
  if (packaging !== undefined) {
    // Each verified entrypoint imports mcp.server.fastmcp, the SDK 1 API.
    return { name: `${packaging.policy}-sdk1`, manifestSha256: packaging.manifestSha256, constraints: ['mcp>=1.26,<2'], localPackages: [] }
  }
  if (repository.toLowerCase() === 'https://github.com/intersect-collaborations-llc/research-workflow-assistant'
      && revision === RWA_REVISION && Object.hasOwn(RWA_MANIFESTS, packageName)) {
    return { name: 'rwa-sdk1-and-local-shared-v1', manifestSha256: RWA_MANIFESTS[packageName]!, constraints: ['mcp>=1.26,<2'],
      localPackages: RWA_SHARED_USERS.has(packageName) ? [{ path: 'mcp-servers/_shared', name: 'rwa-shared', version: '0.2.0',
        manifestSha256: 'fdea8aee623f66ca9630a382656e88d06812e2f89d1dfb8ee079b98f64f090a9' }] : [] }
  }
  if (repository.toLowerCase() === 'https://github.com/darkroaster/pubmearch'
      && revision === 'f71dd9424c75a566aff1b9d18ec6151dbc96040a' && packageName === 'pubmearch') {
    // This source imports SDK 1 FastMCP. Older SDK 1.9 also imports a removed
    // private Pydantic helper, so preserve the SDK 1 API with a compatible floor.
    return { name: 'pubmearch-sdk1-v1', manifestSha256: 'e25923def1dcc1b3167e3a88e0a9c6c031458bc61d971850e57f441a38acc6ba', constraints: ['mcp>=1.26,<2'], localPackages: [] }
  }
  return undefined
}

/** Missing Settings dependency in FastMCP 2.14.1 is scoped to this exact source
 * and its reviewed declared requirements, not to all Python MCP providers. */
export function reviewedGithubPythonCompatibilityRequirements(repository: string, revision: string, sourceIntegrity: string, requirements: readonly string[]): string[] {
  if (repository.toLowerCase() !== 'https://github.com/suyashekhande/clinical-trial-gov-mcp'
      || revision !== '3045d689f1a3fe5656c190c3956ecac1b9dbfa6a'
      || sourceIntegrity !== 'sha256:0633eefb7b0dc9975eed25ef7ed655b5b09747b291e14b7eedee404a23e46f48') return []
  const declared = ['aiohttp==3.14.3', 'cachetools==7.1.7', 'fastmcp==2.14.1', 'pydantic==2.13.5'].sort()
  if (JSON.stringify([...requirements].sort()) !== JSON.stringify(declared)) throw new Error('reviewed Clinical Trial Python requirements differ from their pinned source policy')
  // FastMCP 2.14.1 settings.py imports Pydantic Settings 2, but its fixed wheel
  // fb3e365c... requires-dist omits the distribution. Its MCP imports use SDK 1.
  return ['pydantic-settings>=2,<3', 'mcp>=1.26,<2']
}

/** 数据：固定来源内的manifest或wheel；算法：检查完整普通路径及原字节摘要，不跟随符号链接或越界。 */
async function checkedSourceBytes(root: string, path: string, digest: string): Promise<Buffer> {
  const normalized = path.replaceAll('\\', '/')
  if (normalized.startsWith('/') || normalized.split('/').some(part => part === '..' || part.includes(':'))) throw new Error('reviewed local Python path is unsafe')
  const absoluteRoot = resolve(root)
  const rootInfo = await lstat(absoluteRoot)
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('reviewed local Python source root is not a safe directory')
  const target = resolve(root, normalized)
  if (target !== absoluteRoot && !target.startsWith(absoluteRoot + sep)) throw new Error('reviewed local Python path escapes the pinned source')
  let current = absoluteRoot
  for (const part of relative(absoluteRoot, target).split(sep).filter(Boolean)) {
    current = join(current, part)
    const info = await lstat(current)
    if (info.isSymbolicLink()) throw new Error('reviewed local Python path contains a symbolic link')
  }
  const info = await lstat(target)
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('reviewed local Python manifest is not a regular file')
  const content = await readFile(target)
  if (createHash('sha256').update(content).digest('hex') !== digest) throw new Error(`reviewed local Python manifest differs from its pinned source: ${normalized}`)
  return content
}

/** 数据：固定文本manifest；算法：复用原字节/路径检查后解码，不改变旧策略语义。 */
async function checkedManifest(root: string, path: string, digest: string): Promise<string> {
  return (await checkedSourceBytes(root, path, digest)).toString('utf8')
}

/** Verify every extra build input before pip executes it; keep dependency metadata intact. */
export async function verifyReviewedPythonSourcePolicy(selected: string, work: string, policy: ReviewedPythonSourcePolicy): Promise<{ policy: string; manifests: { path: string; sha256: string }[]; wheels?: NonNullable<ReviewedPythonSourcePolicy['localWheels']> }> {
  const workPath = relative(resolve(selected), resolve(work)).split(sep).join('/')
  const rootManifest = workPath === '' ? 'pyproject.toml' : `${workPath}/pyproject.toml`
  await checkedManifest(selected, rootManifest, policy.manifestSha256)
  const manifests = [{ path: rootManifest, sha256: policy.manifestSha256 }]
  for (const [path, sha256] of Object.entries(policy.auxiliaryFiles ?? {})) {
    await checkedSourceBytes(selected, path, sha256)
    manifests.push({ path, sha256 })
  }
  for (const project of policy.localPackages) {
    const path = `${project.path}/pyproject.toml`
    const content = await checkedManifest(selected, path, project.manifestSha256)
    if (!content.includes(`name = "${project.name}"`) || !content.includes(`version = "${project.version}"`)) throw new Error('reviewed local Python distribution identity does not match its source policy')
    manifests.push({ path, sha256: project.manifestSha256 })
  }
  const wheels = []
  for (const wheel of policy.localWheels ?? []) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(wheel.name) || !/^[A-Za-z0-9][A-Za-z0-9.!+_-]*$/.test(wheel.version)
      || !/^[a-f0-9]{64}$/.test(wheel.sha256) || !wheel.path.endsWith('.whl')) throw new Error('reviewed local wheel identity is invalid')
    await checkedSourceBytes(selected, wheel.path, wheel.sha256)
    wheels.push({ ...wheel })
  }
  return { policy: policy.name, manifests, ...(wheels.length === 0 ? {} : { wheels }) }
}

/** 数据：固定源码策略及其已校验wheel；算法：生成带摘要的本地PEP508定位符，保留根依赖声明并让原pip统一解析。 */
export async function reviewedPythonLocalWheelRequirements(selected: string, work: string, policy: ReviewedPythonSourcePolicy): Promise<string[]> {
  const proof = await verifyReviewedPythonSourcePolicy(selected, work, policy)
  return (proof.wheels ?? []).map(wheel => wheel.name + ' @ ' + pathToFileURL(resolve(selected, wheel.path)).href + '#sha256=' + wheel.sha256)
}
