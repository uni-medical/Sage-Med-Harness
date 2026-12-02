// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MEDICAL_MCPS_NATIVE_SOURCE } from './python-mcp-native-object.js'
import { prepareReviewedMedicalApiRepair } from '../adapters/medical-mcp-api-repair.js'
import { reviewedPythonPackagingPolicy } from './python-source-packaging.js'
import { prepareTogoHttpSource } from './python-togo-http.js'

export interface ReviewedPythonSourcePolicy {
  name: string
  manifestSha256: string
  constraints: string[]
  localPackages: { path: string; name: string; version: string; manifestSha256: string }[]
  localWheels?: { path: string; name: string; version: string; sha256: string }[]
}

const RWA_REVISION = '51dcaa8a22b8ee54cdcc864a7d3e92d63f2c4a1d'
const PYOMOP_HTTP_REVISION = 'dfaa6d4062dbc600f52f5377019a347c4caa2cc7'
const PYOMOP_HTTP_MANIFEST = '1f0e1a65e93ec6ea6b049d2ba5512434082cdb724d5224ca83c4f75428f86137'
const PYOMOP_HTTP_SERVER = 'e74df522a4f0ccadc01a439ab1e6bc07b402e4e8d636c4e599ac15e2a58138f9'
const PYOMOP_HTTP_CHANGES = [
  ['from starlette.routing import Route', 'from starlette.routing import Mount, Route\n        from starlette.responses import Response'],
  ['SseServerTransport("/messages")', 'SseServerTransport("/messages/")'],
  ['        async def handle_post(request):\n            return await sse.handle_post_message(request)\n', '            return Response()\n'],
  ['Route("/messages", endpoint=handle_post, methods=["POST"])', 'Mount("/messages/", app=sse.handle_post_message)'],
] as const

/** 数据：固定PyOMOP来源与具体HTTP命令；算法：摘要绑定ASGI修复配方，其他命令不继承缓存或适配。 */
export function pyomopHttpSourceRecipe(repository: string, revision: string, packageName: string, version: string, command?: string): string | undefined {
  if (repository.toLowerCase() !== 'https://github.com/dermatologist/pyomop' || revision !== PYOMOP_HTTP_REVISION
      || packageName !== 'pyomop' || version !== '0.1.0' || command !== 'pyomop-mcp-server-http') return undefined
  return createHash('sha256').update(JSON.stringify({ manifest: PYOMOP_HTTP_MANIFEST, server: PYOMOP_HTTP_SERVER, changes: PYOMOP_HTTP_CHANGES })).digest('hex')
}

/** 数据：固定共享包与遗漏的本地模块；算法：核对原文件后补打包包含项，保留依赖声明并返回审计摘要。 */
export async function prepareReviewedPythonLocalPackaging(repository: string, revision: string, selected: string, command?: string): Promise<Record<string, string> | undefined> {
  const togo = await prepareTogoHttpSource(repository, revision, selected, command)
  if (togo !== undefined) return togo
  if (pyomopHttpSourceRecipe(repository, revision, 'pyomop', '0.1.0', command) !== undefined) {
    await checkedManifest(selected, 'pyproject.toml', PYOMOP_HTTP_MANIFEST)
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

/** Compatibility follows reviewed imports in an immutable source, never all MCP packages. */
export function reviewedPythonSourcePolicy(repository: string, revision: string, packageName: string): ReviewedPythonSourcePolicy | undefined {
  // 数据：固定源码及其原 uv.lock；算法：按原锁定的直接依赖安装，保留 manifest 的 extras 和完整依赖声明。
  const medical = MEDICAL_MCPS_NATIVE_SOURCE
  if (repository.toLowerCase() === medical.repository && revision === medical.revision && packageName === medical.packageName) {
    return { name: 'medical-mcps-original-lock-v1', manifestSha256: medical.manifestSha256,
      constraints: ["mcp==1.21.0", "httpx==0.28.1", "starlette==0.50.0", "uvicorn==0.38.0", "pydantic-settings==2.12.0", "pydantic==2.12.4", "chembl-webresource-client==0.10.9", "curl-cffi==0.13.0", "hishel==1.1.5", "tenacity==9.1.2", "sentry-sdk==2.44.0", "pyyaml==6.0.3", "neo4j==6.0.3", "bmt==1.4.6", "h2==4.3.0"], localPackages: [] }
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
    ['https://github.com/dermatologist/pyomop', 'dfaa6d4062dbc600f52f5377019a347c4caa2cc7', 'pyomop', '1f0e1a65e93ec6ea6b049d2ba5512434082cdb724d5224ca83c4f75428f86137'],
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
