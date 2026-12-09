// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import type { InstallPlanDetails } from '../engine/types.js'

export const MEDICAL_MCPS_GWAS_POLICY = 'medical-mcps-gwas-catalog-v2'
export const MEDICAL_MCPS_API_POLICY = 'medical-mcps-pathway-commons-graph-v2'

export const MEDICAL_MCPS_NATIVE_SOURCE = {
  repository: 'https://github.com/pascalwhoop/medical-mcps', revision: '227d13e450e91c38ad225e28229a23b1a15642b3',
  packageName: 'medical-mcps', version: '0.1.27', manifestSha256: '0f849bcb8acba6c6fa1e897e7e5edb51eceba88eb997292e258063d67424ea76',
  files: {
    'medical_mcps/http_server.py': 'ab52bbe7052436cb200703d819122ce508da825ac300e7f2c4ac64fe08cc4667',
    'medical_mcps/med_mcp_server.py': '2f8346445defe08ff2dabfc4cab534a8cad2bf3ee845c92a0708d3671e313358',
    'medical_mcps/fastmcp_server.py': '7257dbe4678977844e6d872e629d75335ea0835796d9f9888216baba65b2a5e4',
    'medical_mcps/settings.py': 'dcc2bf31603a9a7ef97a8004957856468a7238b096bfc20ef9452bfa0817afe9',
    'medical_mcps/servers/uspto_odp_server.py': '4af393f57d6571777f90b09d802a012405c79e5507c9ba769fd43008e75b2150',
    'medical_mcps/usage_logging.py': 'dc508c6f0865cc1ee797a66dd2d475e95bac212294f469e8413a93163f2a8308',
  },
  adaptedFiles: {
    "medical_mcps/api_clients/chembl_client.py": "d430f4cb83a869363bcd5172687c322c09784a22d561da879bbe3731305efea3",
    "medical_mcps/api_clients/openfda_client.py": "4c4b92987f80c2e7119808f5ff478db4c6d36fe2ab2075a6106e93c0fb3b1d6e",
    "medical_mcps/api_clients/reactome_client.py": "35133bb7f9dfd84a573d67c92808ea99eeb0ca1977a7509274b046baac69913e",
    "medical_mcps/api_clients/pathwaycommons_client.py": "9784886729f7e31c0f848acb5930a3516ee4f7a94f444686542ec7c324205455",
    "medical_mcps/api_clients/patent_client.py": "86b5a5be378a03e9164856e6174ca6cfbc5a2b08267dc188ae4ac496dd4ddefa",
    "medical_mcps/api_clients/base_client.py": "809a303598482b5951fb8d317cc4b485b5683386d0894849b751c4a0f586b758",
    "medical_mcps/servers/reactome_server.py": "d381e9a4b9388b10de065b15594794c131c30fb45abb903076038c6a0c723fd3",
    "medical_mcps/api_clients/gwas_client.py": "0e70538b748bb487428ae290c9960ee67c5ee5459a44bb63b8438a6a28014657",
    "medical_mcps/servers/gwas_server.py": "fbccc45d418cdac77362e94b610f479e95155668d6bc393eb81690457245c2ff",
    "medical_mcps/servers/pathwaycommons_server.py": "33520590671e7626dfbbce7ad01b8def2c1fdcf8d1cfb6540599888bb001974f",
  },
} as const

export const EVERYCURE_MCP = {
  target: 'github:pascalwhoop/medical-mcps?mcp=mcp-everycure-neo4j',
  policy: 'medical-mcps-everycure-neo4j-v1',
  serverName: 'everycure-neo4j',
  entrypoint: 'everycure_kg_mcp',
  environment: ['EVERYCURE_KG_DEFAULT_DATABASE', 'EVERYCURE_KG_PASSWORD', 'EVERYCURE_KG_URI', 'EVERYCURE_KG_USERNAME'],
  biolinkSha256: '1dca3b47a97a95f6b1dcc6c8cdf634527a0e6b800c7cbcb80e3faf81363a381a',
  originalFiles: {
    'medical_mcps/api_clients/neo4j_client.py': 'b3b6cba3b8f47a6856a46ffb028765ffa1b72e4fe4b036431a646599faa21b28',
    'medical_mcps/api_clients/biolink_helpers.py': '3aa9a4173504de18624ee20882e874e1f7e79884136af233ca11316086c4b620',
    'medical_mcps/servers/neo4j_server.py': '4150854694611909d7102923cad0a2115bcfc8fb43227425e373851723dd85a6',
  },
  adaptedFiles: {
    'medical_mcps/api_clients/neo4j_client.py': '3c2d62336e5fbb0def7c3afdaa8f603efa580acbd0962d9d58107c28b3b99550',
    'medical_mcps/api_clients/biolink_helpers.py': 'a90cb26d5e9dcd420ed69464edb0d349ab546bb9c3aea949486105e82649b603',
    'medical_mcps/servers/neo4j_server.py': 'c2fb2cdb5b025fd0c537e1afe8fd779526f8c81f06778038fd8655bcc0725a1b',
  },
} as const

export const everyCureMcpTools: ReadonlySet<string> = new Set([
  'everycure_kg_execute_cypher', 'everycure_kg_find_diseases_for_drug', 'everycure_kg_find_drugs_for_disease',
  'everycure_kg_find_paths_by_custom_metapath', 'everycure_kg_find_paths_by_metapath', 'everycure_kg_get_neighborhood',
  'everycure_kg_get_neighborhood_stats', 'everycure_kg_get_schema', 'everycure_kg_get_stats',
  'everycure_kg_get_supported_types', 'everycure_kg_get_weighted_neighborhood',
])

export function isEveryCureMcpDistribution(entry: CatalogEntry): boolean {
  const source = MEDICAL_MCPS_NATIVE_SOURCE
  return entry.type === 'mcp' && entry.id === EVERYCURE_MCP.target && entry.providerRef === 'mcp:pascalwhoop/medical-mcps'
    && entry.source.repository.toLowerCase() === source.repository && entry.source.revision === source.revision
    && entry.install.specifier === `github:pascalwhoop/medical-mcps?bin=${EVERYCURE_MCP.entrypoint}#${source.revision}`
    && entry.install.serverName === EVERYCURE_MCP.serverName && (entry.install.args?.length ?? 0) === 0
    && [entry.install.envRefs, entry.install.requiredEnvRefs].every(names => JSON.stringify(names) === JSON.stringify(EVERYCURE_MCP.environment))
}

const MEDICAL_STDIO_SCRIPT = `import importlib, os, sys, tempfile
from types import SimpleNamespace
with tempfile.TemporaryDirectory(prefix="dsh-med-medical-mcps-") as cache:
    os.environ.setdefault("MEDICAL_MCPS_CACHE_DIR", cache)
    usage_logs = importlib.import_module("medical_mcps.usage_logging")
    usage_logs.sys = SimpleNamespace(stdout=sys.stderr)
    server = getattr(importlib.import_module("medical_mcps.http_server"), "unified_mcp")
    importlib.import_module("medical_mcps.servers.uspto_odp_server")
    server.run(transport="stdio")`

const EVERYCURE_STDIO_SCRIPT = `import os, sys, tempfile
from types import SimpleNamespace
with tempfile.TemporaryDirectory(prefix="dsh-med-everycure-") as cache:
    os.environ.setdefault("MEDICAL_MCPS_CACHE_DIR", cache)
    from medical_mcps import usage_logging
    usage_logging.sys = SimpleNamespace(stdout=sys.stderr)
    from medical_mcps.servers.neo4j_server import everycure_kg_mcp
    everycure_kg_mcp.run(transport="stdio")`

export function everyCureSourceRecipeKey(): string {
  return createHash('sha256').update(JSON.stringify({source: EVERYCURE_MCP, script: EVERYCURE_STDIO_SCRIPT})).digest('hex')
}

/** 数据：已核对的适配文件与启动代码；算法：生成缓存配方摘要，CLI只绑定API修复，MCP同时绑定stdio与日志通道。 */
export function medicalMcpsSourceRecipeKey(nativeTransport: boolean): string {
  return createHash('sha256').update(JSON.stringify({ api: MEDICAL_MCPS_NATIVE_SOURCE.adaptedFiles,
    ...(nativeTransport ? { source: MEDICAL_MCPS_NATIVE_SOURCE.files, script: MEDICAL_STDIO_SCRIPT } : {}) })).digest('hex')
}

// The previous fixed-source recipes identify installations eligible for an ownership-checked update.
export function previousMedicalMcpsSourceRecipeKeys(nativeTransport: boolean): readonly string[] {
  return nativeTransport ? [
    '9e1caa5ed04c787e74d854d6af9be7576ce47395b30471fb05e094854fdc78b8',
    '07d50eb6ac708618dcdac0d200eecd4e7084e6e2ce4a3991cbdd12704603dd7b',
  ] : [
    '62461d661afdb68039f6470eefd45a17d00dea2e328634feafe29daad98dfc35',
    'cc63a831cf3c09e9630b20f11ec8e53ad06b844a53578b2074808b86a7588adb',
  ]
}

export function isRepairedMedicalMcpsSource(details: InstallPlanDetails): boolean {
  return details.providerKind === 'github-pypi' && details.sourceBuildPolicy === MEDICAL_MCPS_API_POLICY && details.subpath === undefined
    && typeof details.revision === 'string'
    && reviewedPythonMcpNativeObject(details.repository ?? '', details.revision, details.packageName ?? '', details.version ?? '')
}

export function medicalMcpsPredecessorPaths(details: InstallPlanDetails, providerRoot: string): string[] {
  if (!isRepairedMedicalMcpsSource(details) || !Array.isArray(details.previousProviderPaths)) return []
  return details.previousProviderPaths.filter(path => {
    if (typeof path !== 'string' || !isAbsolute(path)) return false
    const directory = relative(providerRoot, path)
    return /^github-pypi-medical-mcps-[a-f0-9]{16}$/.test(directory) && path === join(providerRoot, directory)
  })
}

/** 数据：固定源码及包身份；算法：仅选取已核对的原生对象，CLI与其他来源不继承此策略。 */
export function reviewedPythonMcpNativeObject(repository: string, revision: string, packageName: string, version: string): boolean {
  const pin = MEDICAL_MCPS_NATIVE_SOURCE
  return repository.toLowerCase() === pin.repository && revision === pin.revision && packageName === pin.packageName && version === pin.version
}

/** 数据：实际安装的原文件；算法：核对原生对象注册及继承源码后，使用SDK自带stdio传输；不替换工具函数。 */
export async function medicalMcpsNativeLaunch(root: string, everyCure = false): Promise<{ args: string[]; sourceEvidence: Record<string, string> }> {
  const lib = join(root, 'venv', 'lib')
  const versions = (await readdir(lib).catch(() => [] as string[])).filter(name => /^python3\.\d+$/.test(name))
  const sites = process.platform === 'win32' ? [join(root, 'venv', 'Lib', 'site-packages')]
    : [join(lib, 'site-packages'), ...versions.map(version => join(lib, version, 'site-packages'))]
  const adapted = { ...MEDICAL_MCPS_NATIVE_SOURCE.adaptedFiles, ...(everyCure ? EVERYCURE_MCP.adaptedFiles : {}) }
  for (const [path, digest] of Object.entries({ ...MEDICAL_MCPS_NATIVE_SOURCE.files, ...adapted })) {
    let checked = false
    for (const site of sites) {
      const file = join(site, path)
      const info = await lstat(file).catch(error => { if (error.code === 'ENOENT') return undefined; throw error })
      if (info === undefined) continue
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Medical MCPs native object must be a regular installed source file')
      const bytes = await readFile(file)
      if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Medical MCPs native object differs from its fixed installed source')
      checked = true; break
    }
    if (!checked) throw new Error('Medical MCPs native object source is not installed')
  }
  return { args: ['-I', '-X', 'utf8', '-c', everyCure ? EVERYCURE_STDIO_SCRIPT : MEDICAL_STDIO_SCRIPT], sourceEvidence: { ...MEDICAL_MCPS_NATIVE_SOURCE.files,
    ...Object.fromEntries(Object.entries(adapted).map(([path, digest]) => [path + ':adapted', digest])),
    'dsh-med-native-recipe': everyCure ? everyCureSourceRecipeKey() : medicalMcpsSourceRecipeKey(true) } }
}
