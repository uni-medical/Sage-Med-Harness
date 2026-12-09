// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const TU_CONNECTED_SOURCE = {
  repository: 'mims-harvard/tooluniverse', revision: '80b9a9331bdb336319c7c69f365e892aec342691',
  version: '1.5.1', integrity: 'sha256:c3879d3c304616045bfbaa2557abcc60897166bfa44f907881debf68152bcc18',
  environment: 'TOOLUNIVERSE_CONNECTIONS_FILE',
  files: {
    'remote_connections.py': '9ecf53765390cf39bb7e199007654dca3f15b610ded919ce96b92829c46f43bb',
    'mcp_tool_registry.py': '5b4167e32d2e826faae3390578b00767baf4cf2198b2b89bb6b0232c494bdece',
  },
} as const
const tools = {
  run_scrublet_doublets: { label: 'dsh_scrublet', path: 'remote/scrublet/scrublet_tool.py', sha256: 'de1f8ef7b3020461d5659f4a0aa1e5eca2a38dee0331ff8bfff7a92f7da33798' },
  run_harmony_integrate: { label: 'dsh_harmony', path: 'remote/harmony/harmony_tool.py', sha256: '1294e455e2c2ad1e44a1bbab63b7c70ad0c98c62f1de9ae91ffc7d9721441b37' },
  run_paga_trajectory: { label: 'dsh_paga', path: 'remote/paga/paga_tool.py', sha256: '8b2369cb2859a68e0a1349525d08040bbdd9939a7a900debb5a1e60ca079250a' },
  run_cellrank_fate: { label: 'dsh_cellrank', path: 'remote/cellrank/cellrank_tool.py', sha256: '181d35bd851433c1aad6f282c6e3aa8b622fabcb94dae4ac2fda5dd8a5c12f62' },
  run_mofa_factors: { label: 'dsh_mofa', path: 'remote/mofa/mofa_tool.py', sha256: '8a6ce333efd3afe99571c88913ad46b15c08c0647038b3384871f004e724bc3b' },
  run_squidpy_nhood_enrichment: { label: 'dsh_squidpy', path: 'remote/squidpy/squidpy_tool.py', sha256: '2a9e3896132372820644e01b8b140a817fe3232010ee3335c0b0e53b1d8b8931' },
  run_liana_cellphonedb: { label: 'dsh_liana', path: 'remote/liana/liana_tool.py', sha256: 'b16acb0a9d69318a2d3c4dda67c5228cf85ede7fc3f01aea611cdd96cbae75f4' },
  run_scvelo_velocity: { label: 'dsh_scvelo', path: 'remote/scvelo/scvelo_tool.py', sha256: '3e805040480e15923e09db24014fdf361d39748c70ccc19e98dd72c7e021f79f' },
  run_scvi_integration: { label: 'dsh_scvi', path: 'remote/scvi/scvi_tool.py', sha256: 'a3b153e8bd598e162907ab856b97b3bead2273f791e0bc3f9475b8fadfeedd80' },
  run_scvi_differential_expression: { label: 'dsh_scvi', path: 'remote/scvi/scvi_tool.py', sha256: 'a3b153e8bd598e162907ab856b97b3bead2273f791e0bc3f9475b8fadfeedd80' },
} as const
type Identity = { revision?: string | undefined; providerKind?: string; packageName?: string; version?: string; integrity?: string }
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

// 数据：固定ToolUniverse制品和原工具名；算法：只识别已核验的具名HTTP科学服务及原tu connect命名空间。
export function reviewedTuConnectedTool(identity: Identity, name: string): { label: string; path: string; sha256: string; exposedName: string } | undefined {
  if (identity.providerKind !== 'pypi' || identity.packageName !== 'tooluniverse' || identity.version !== TU_CONNECTED_SOURCE.version
    || identity.revision !== TU_CONNECTED_SOURCE.revision || identity.integrity !== TU_CONNECTED_SOURCE.integrity || !Object.hasOwn(tools, name)) return undefined
  const tool = tools[name as keyof typeof tools]
  return { ...tool, exposedName: tool.label + '_' + name }
}

// 数据：操作者明确提供的原连接JSON；算法：核对名称/前缀及无凭据URL，不清空原命名空间，不读全局用户配置。
export async function tuConnectedConfiguration(name: string, filename = process.env[TU_CONNECTED_SOURCE.environment]): Promise<{ exposedName: string; loaderName: string; evidence: string } | undefined> {
  if (!Object.hasOwn(tools, name) || !filename?.trim()) return undefined
  const info = await lstat(filename).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
  if (info === undefined) return undefined
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error('ToolUniverse connection configuration must be a regular JSON file no larger than 1 MiB')
  const bytes = await readFile(filename), raw: unknown = JSON.parse(bytes.toString())
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('ToolUniverse connection configuration must be a versioned object')
  const record = raw as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.connections) || record.connections.some(c => c === null || typeof c !== 'object' || Array.isArray(c))) throw new Error('ToolUniverse connection configuration has an invalid version or connection list')
  const tool = tools[name as keyof typeof tools], rows = record.connections as Record<string, unknown>[]
  const matches = rows.filter(c => c.name === tool.label)
  if (matches.length === 0) return undefined
  if (matches.length !== 1) throw new Error('ToolUniverse scientific connection name is ambiguous')
  const connection = matches[0]!, prefix = tool.label + '_'
  if (connection.kind !== 'mcp' || connection.prefix !== prefix || rows.filter(c => c.prefix === prefix).length !== 1) throw new Error('ToolUniverse scientific connection namespace differs from the reviewed tu connect name')
  if (typeof connection.url !== 'string') throw new Error('ToolUniverse scientific connection URL is missing')
  const url = new URL(connection.url)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/mcp')) throw new Error('ToolUniverse scientific connection requires a credential-free MCP URL')
  if (connection.auth_env) throw new Error('This reviewed scientific connection uses the original unauthenticated HTTP service; credential forwarding has not been verified')
  return { exposedName: prefix + name, loaderName: `connected_mcp_${rows.indexOf(connection)}`, evidence: `${TU_CONNECTED_SOURCE.environment} sha256:${sha(bytes)}` }
}

// 数据：固定制品、Entry名及已审暴露名；算法：依原连接顺序选择上游加载器，普通工具保持原名，不依靠默认Profile预加载。
export async function tuConnectedSelectionName(identity: Identity, name: string, expectedName: string | undefined): Promise<string> {
  const tool = reviewedTuConnectedTool(identity, name)
  if (tool === undefined || expectedName !== tool.exposedName) return name
  return (await tuConnectedConfiguration(name))?.loaderName ?? name
}

// 数据：实际安装的固定原包；算法：逐个核对命名空间及该工具的原实现摘要，再接受连接文件给出的前缀映射。
export async function tuConnectedExposure(identity: Identity, packageRoot: string, name: string): Promise<{ exposedName: string; evidence: string[] } | undefined> {
  const tool = reviewedTuConnectedTool(identity, name)
  if (tool === undefined) return undefined
  const connection = await tuConnectedConfiguration(name)
  if (connection === undefined) return undefined
  const evidence: string[] = []
  for (const [path, digest] of Object.entries({ ...TU_CONNECTED_SOURCE.files, [tool.path]: tool.sha256 })) {
    const file = join(packageRoot, path), info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || sha(await readFile(file)) !== digest) throw new Error('ToolUniverse connected service source differs from its reviewed wheel')
    evidence.push(`${path} sha256:${digest}`)
  }
  return { exposedName: connection.exposedName, evidence: [...evidence, connection.evidence] }
}

// 数据：固定原包和实际QA映射；算法：只允许已审的明确前缀，要求原源码及连接文件摘要证据，未知工具/制品不继承。
export function verifiedTuConnectedAlias(identity: Identity, name: string, exposed: string | undefined, evidence: readonly string[]): string | undefined {
  const tool = reviewedTuConnectedTool(identity, name)
  if (tool === undefined || exposed !== tool.exposedName) return undefined
  if (Object.entries({ ...TU_CONNECTED_SOURCE.files, [tool.path]: tool.sha256 }).some(([path, digest]) => !evidence.includes(`${path} sha256:${digest}`))
    || !evidence.some(e => new RegExp(`^${TU_CONNECTED_SOURCE.environment} sha256:[a-f0-9]{64}$`).test(e))) return undefined
  return exposed
}
