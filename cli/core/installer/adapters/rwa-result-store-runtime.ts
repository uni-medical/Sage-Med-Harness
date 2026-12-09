// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { my_logger } from '../../shared/my-logger.js'

export const RWA_RESULT_STORE_SOURCE = {
  repository: 'https://github.com/Intersect-Collaborations-LLC/research-workflow-assistant',
  revision: '51dcaa8a22b8ee54cdcc864a7d3e92d63f2c4a1d',
  packageName: 'research-workflow-assistant',
  version: '2026.06.30',
  manifestSha256: '480f33f9e27f37330b85814a9ab8e8dcb0c623723ce542dde03679f76b5385a1',
  sharedManifestSha256: 'fdea8aee623f66ca9630a382656e88d06812e2f89d1dfb8ee079b98f64f090a9',
  moduleSha256: 'e6f087d27135c385bb74eee5c60500a06354098cf8813ff02f449e1124c4e4a5',
} as const

const RWA_SERVER_DIRECTORIES = {
  'crossref-server': 'crossref-server',
  'europe-pmc-server': 'europe-pmc-server',
  'openalex-server': 'openalex-server',
  'pubmed-mcp-server': 'pubmed-server',
  'semantic-scholar-server': 'semantic-scholar-server',
  'zotero-local-server': 'zotero-local-server',
  'zotero-server': 'zotero-server',
} as const

/** Resolve each published Python subpackage to its own fixed manifest and console. */
export function reviewedRwaServerSpecifier(repository: string, revision: string, componentId: string, evidence: unknown): string | undefined {
  const pin = RWA_RESULT_STORE_SOURCE
  const slug = pin.repository.slice('https://github.com/'.length)
  const prefix = `${slug.toLowerCase()}:mcp:pypi:`
  if (repository.toLowerCase() !== slug.toLowerCase() || revision !== pin.revision || !componentId.toLowerCase().startsWith(prefix)) return undefined
  const distribution = componentId.slice(prefix.length)
  if (!Object.hasOwn(RWA_SERVER_DIRECTORIES, distribution)) return undefined
  const entrypoint = RWA_SERVER_DIRECTORIES[distribution as keyof typeof RWA_SERVER_DIRECTORIES]
  const directory = `mcp-servers/${entrypoint}`
  if (!Array.isArray(evidence) || !evidence.includes(`${directory}/pyproject.toml`)) return undefined
  return `github:${slug}?path=${encodeURIComponent(directory)}&bin=${entrypoint}#${revision}`
}

// This is our stdio host. Registration and every tool implementation remain
// the original library functions; it does not invent an upstream console script.
export const RWA_RESULT_STORE_HOST = 'from mcp.server.fastmcp import FastMCP;from rwa_result_store import register_result_store_tools;server=FastMCP("DSH reviewed RWA result store");register_result_store_tools(server);server.run(transport="stdio")'
export const RWA_RESULT_STORE_RECIPE = 'rwa-shared-registration-v1-' + createHash('sha256')
  .update(JSON.stringify(RWA_RESULT_STORE_SOURCE)).update('\0').update(RWA_RESULT_STORE_HOST).digest('hex')

/** 数据：来源、版本和组件目录；算法：仅选择已审根包，共享工具不能扩散到其他子服务或版本。 */
export function reviewedRwaResultStore(repository: string, revision: string, packageName: string, version: string, directory?: string): boolean {
  const normalized = repository.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').toLowerCase()
  return normalized === 'intersect-collaborations-llc/research-workflow-assistant'
    && revision === RWA_RESULT_STORE_SOURCE.revision && packageName === RWA_RESULT_STORE_SOURCE.packageName
    && version === RWA_RESULT_STORE_SOURCE.version && (directory === undefined || directory === '.')
}

/** 数据：受管环境中的原共享模块；算法：拒绝链接、缺失或摘要变化，验证后用 SDK 原注册函数提供 stdio。 */
export async function rwaResultStoreLaunch(root: string): Promise<{ command: string; args: string[]; sourceEvidence: Record<string, string> }> {
  const library = join(root, 'venv', 'lib')
  const versions = (await readdir(library).catch(() => [] as string[])).filter(name => /^python3\.\d+$/.test(name))
  const sites = process.platform === 'win32' ? [join(root, 'venv', 'Lib', 'site-packages')]
    : [join(library, 'site-packages'), ...versions.map(name => join(library, name, 'site-packages'))]
  const modules: string[] = []
  for (const site of sites) {
    const path = join(site, 'rwa_result_store', '__init__.py')
    const info = await lstat(path).catch(() => undefined)
    if (info === undefined) continue
    if (!info.isFile() || info.isSymbolicLink() || resolve(await realpath(path)) !== resolve(path)) throw new Error('reviewed RWA shared module is not a regular owned file')
    if (createHash('sha256').update(await readFile(path)).digest('hex') !== RWA_RESULT_STORE_SOURCE.moduleSha256) throw new Error('reviewed RWA shared module differs from its fixed source')
    modules.push(path)
  }
  if (modules.length !== 1) throw new Error('reviewed RWA shared module must be installed exactly once')
  new my_logger('rwa-result-store').info('verified-original-registration-library')
  return { command: process.platform === 'win32' ? join(root, 'venv', 'Scripts', 'python.exe') : join(root, 'venv', 'bin', 'python'),
    args: ['-I', '-B', '-c', RWA_RESULT_STORE_HOST], sourceEvidence: {
      'pyproject.toml': RWA_RESULT_STORE_SOURCE.manifestSha256,
      'mcp-servers/_shared/pyproject.toml': RWA_RESULT_STORE_SOURCE.sharedManifestSha256,
      'mcp-servers/_shared/src/rwa_result_store/__init__.py': RWA_RESULT_STORE_SOURCE.moduleSha256,
    } }
}
