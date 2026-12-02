// LOCKED: false
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {CatalogEntry} from '../catalog/marketplace-types.js'

export const BIOMCP_ANALYSIS_RUNTIME = {
  packageName: 'biomcp', version: '1.5.0', bin: 'biomcp',
  integrity: 'sha512-4WeV7VzRg7qMszPEwF4QNKkY7KdBT7+5ee6WGq5QBbI5XDDe1mjWcrpfcYzU9gTsAICzQU5YgUcw5/2mvc8H2w==',
  peerName: 'webr', peerVersion: '0.6.0',
  reviewedLockSha256: 'sha256:10715f7b9e29bfbf8256b7d7099c32c32e6c012f2fab3d4e7d946fe4873bf2de',
  peerIntegrity: 'sha512-M2b8m3/ZBk7XMIR7LD97s5k/9jUla83Z0Hl4b+WnrK7XmSMpZdajCiP3XkSzHKHDUgscHKe+lVUvk3aym8q0bw==',
  peerUrl: 'https://registry.npmjs.org/webr/-/webr-0.6.0.tgz',
} as const

export const BIOMCP_ANALYSIS_TOOL_NAMES = ['analysis_bam_summary','analysis_bam_view_region','analysis_bcf_summary','analysis_bcf_view_region','analysis_bed_op','analysis_biowasm_cli','analysis_biowasm_convert','analysis_biowasm_session_info','analysis_r_deseq2','analysis_r_edger','analysis_r_limma','analysis_r_session_info','db_query'] as const
export const BIOMCP_ANALYSIS_SELECTOR = 'mcp-analysis-1-5-0'

// 数据：原Entry身份及独立可选能力安装定义；算法：只把固定13项绑定到已审锁定目标，旧核心工具继续使用原目标。
export function biomcpAnalysisCatalogTarget(repository:string,revision:string,componentId:string,toolName:string,targets:readonly CatalogEntry[]):CatalogEntry|undefined {
  if(repository.toLowerCase()!=='yeyuan98/biomcp-ts'||revision!=='624443b36a37bbb0d717b73347334e0b4fedb6d5'
    ||componentId!=='mcp:npm:biomcp'||!BIOMCP_ANALYSIS_TOOL_NAMES.some(name=>name===toolName))return undefined
  const fixed=BIOMCP_ANALYSIS_RUNTIME
  const selected=targets.filter(target=>target.type==='mcp'&&target.source.repository.toLowerCase()==='https://github.com/yeyuan98/biomcp-ts'
    &&target.source.revision===revision&&target.providerRef==='mcp:yeyuan98/biomcp-ts'
    &&target.install.selector===BIOMCP_ANALYSIS_SELECTOR&&target.install.specifier==='npm:biomcp@1.5.0?bin=biomcp'
    &&target.install.integrity===fixed.integrity&&target.install.lockSha256===fixed.reviewedLockSha256&&target.install.lockFile!==undefined
    &&target.verification.status==='runtime-tested'&&target.verification.runtimeTested
    &&target.verification.runtimeToolNames?.length===BIOMCP_ANALYSIS_TOOL_NAMES.length
    &&BIOMCP_ANALYSIS_TOOL_NAMES.every(name=>target.verification.runtimeToolNames?.includes(name)))
  if(selected.length>1)throw new Error('BioMCP optional analysis has ambiguous reviewed install targets')
  return selected[0]
}

// 数据：同一固定制品的历史核心目标与已审分析目标；算法：仅允许这两个显式选择器共存，不把重复来源当成通用别名。
export function reviewedBiomcpCatalogVariantPair(left: CatalogEntry, right: CatalogEntry): boolean {
  const core = left.install.selector === 'mcp-7c60af1e77c9' ? left : right
  const analysis = core === left ? right : left
  return core.type === 'mcp' && core.providerRef === 'mcp:yeyuan98/biomcp-ts'
    && core.source.repository.toLowerCase() === 'https://github.com/yeyuan98/biomcp-ts'
    && core.source.revision === '624443b36a37bbb0d717b73347334e0b4fedb6d5'
    && core.install.selector === 'mcp-7c60af1e77c9' && core.install.serverName === 'biomcp-7c60af1e'
    && core.install.specifier === 'npm:biomcp@1.5.0?bin=biomcp' && core.install.integrity === BIOMCP_ANALYSIS_RUNTIME.integrity
    && core.install.lockFile === undefined && core.install.lockSha256 === undefined
    && (core.install.args?.length ?? 0) === 0 && (core.install.requiredEnvRefs?.length ?? 0) === 0
    && analysis.install.serverName === 'biomcp-analysis-1-5-0' && (analysis.install.args?.length ?? 0) === 0
    && biomcpAnalysisCatalogTarget('yeyuan98/biomcp-ts', core.source.revision, 'mcp:npm:biomcp', 'db_query', [analysis]) === analysis
}

type Identity = { packageName?: string; version?: string; bin?: string; integrity?: string }

// 数据：固定npm制品身份；算法：只允许已核对版本及摘要继承运行依赖与环境配置。
export function reviewedBiomcpArtifact(identity: Identity): boolean {
  const fixed = BIOMCP_ANALYSIS_RUNTIME
  return identity.packageName === fixed.packageName && identity.version === fixed.version
    && identity.bin === fixed.bin && identity.integrity === fixed.integrity
}

// 数据：原功能开关；算法：遵循原项目对空值、0和false的禁用语义。
function enabled(value: string | undefined): boolean {
  return value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false'
}

// 数据：固定制品与显式环境；算法：启用R或使用已审依赖锁时补齐原声明范围内的固定peer，其他安装不增加依赖。
export function biomcpAnalysisPeerRequirements(identity: Identity, env: NodeJS.ProcessEnv, lockSha256?: string): string[] {
  return reviewedBiomcpArtifact(identity) && (enabled(env.ANALYSIS_R) || lockSha256 === BIOMCP_ANALYSIS_RUNTIME.reviewedLockSha256) ? [`${BIOMCP_ANALYSIS_RUNTIME.peerName}@${BIOMCP_ANALYSIS_RUNTIME.peerVersion}`] : []
}

// 数据：已审peer要求；算法：只为固定原制品接受原声明的webr，不放开任意npm根依赖。
export function biomcpAnalysisRootPeers(identity: Identity, requirements: readonly string[]): Record<string,string> {
  if(requirements.length===0)return {}
  const fixed=BIOMCP_ANALYSIS_RUNTIME
  if(!reviewedBiomcpArtifact(identity)||requirements.length!==1||requirements[0]!==`${fixed.peerName}@${fixed.peerVersion}`)throw new Error('npm runtime root dependencies do not match the reviewed BioMCP peer')
  return {[fixed.peerName]:fixed.peerVersion}
}

// 数据：固定peer版本和制品摘要；算法：把实际运行依赖纳入Provider身份，避免复用未安装peer的旧缓存。
export function biomcpAnalysisPeerIdentity(requirements: readonly string[]): string {
  return requirements.length === 0 ? '' : `biomcp-analysis-peer-v1\0${requirements.join('\0')}\0${BIOMCP_ANALYSIS_RUNTIME.peerIntegrity}`
}

// 数据：原功能开关与运行路径引用；算法：只转发启用功能实际读取的配置名，不将路径值写进安装定义。
export function biomcpAnalysisEnvironment(identity: Identity, env: NodeJS.ProcessEnv): string[] {
  if (!reviewedBiomcpArtifact(identity)) return []
  const refs: string[] = []
  if (enabled(env.ANALYSIS_BIOWASM)) refs.push('ANALYSIS_BIOWASM', 'ANALYSIS_BIOWASM_DATA_DIR', 'ANALYSIS_BIOWASM_MIRROR_URL', 'BIOMCP_CACHE_DIR')
  if (enabled(env.ANALYSIS_R)) refs.push('ANALYSIS_R', 'ANALYSIS_R_MIRROR_URL', 'BIOMCP_CACHE_DIR')
  if (env.DB_TYPE === 'sqlite') refs.push('DB_TYPE', 'DB_SQLITE_PATH')
  return [...new Set(refs)].sort()
}

// 数据：真实安装树与锁文件；算法：核对固定peer身份和原可选依赖声明，缓存重用时仍拒绝版本/摘要或链接篡改。
export async function verifyBiomcpAnalysisPeer(root: string, identity: Identity, requirements: readonly string[]): Promise<void> {
  if (requirements.length === 0) return
  const fixed = BIOMCP_ANALYSIS_RUNTIME
  if (!reviewedBiomcpArtifact(identity) || requirements.length !== 1 || requirements[0] !== `${fixed.peerName}@${fixed.peerVersion}`) {
    throw new Error('BioMCP analysis peer requirements do not match the reviewed artifact')
  }
  for (const path of ['node_modules', 'node_modules/biomcp', 'node_modules/webr']) {
    const info = await lstat(join(root, path))
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('BioMCP analysis peer directory is missing or unsafe')
  }
  const read = async (path: string) => {
    const file = join(root, path), info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('BioMCP analysis peer metadata is missing or unsafe')
    return JSON.parse(await readFile(file, 'utf8'))
  }
  const original = await read('node_modules/biomcp/package.json')
  const peer = await read('node_modules/webr/package.json')
  const lock = await read('package-lock.json')
  const entry = lock.packages?.['node_modules/webr']
  if (original.name !== fixed.packageName || original.version !== fixed.version
    || original.peerDependencies?.webr !== '>=0.6.0 <0.7' || original.peerDependenciesMeta?.webr?.optional !== true
    || peer.name !== fixed.peerName || peer.version !== fixed.peerVersion
    || entry?.version !== fixed.peerVersion || entry?.integrity !== fixed.peerIntegrity || entry?.resolved !== fixed.peerUrl || entry?.link === true) {
    throw new Error('BioMCP analysis peer does not match the original declaration and pinned registry artifact')
  }
}
