// LOCKED: false
import { createHash } from 'node:crypto'
import { APPLE_HEALTH_CLICKHOUSE, APPLE_HEALTH_MCP_SOURCE, isAppleHealthClickHouseTool } from '../adapters/apple-health-mcp-runtime.js'
import type { CatalogUnitEntry } from '../../catalog/entry-index.js'

export const TOGO_MCP_SOURCE = {
  repository: 'dbcls/togomcp', revision: '29ec6f8c0101259dd58047cd473f1d3674f81142',
  packageName: 'togo-mcp', version: '2.20.0',
  mainSha256: 'bf4585df2377d7d0e73a8e2586443e66a6f7b1e055d66a262bbb06d697244519',
} as const
export const TOGO_KEGG_OPT_IN = 'TOGOMCP_ENABLE_KEGG'
const togoKeggTools = ['conv', 'find', 'get_entry', 'link', 'pathway_cycles', 'pathway_graph', 'pathway_neighborhood', 'pathway_paths']

export const SIMPLE_PUBMED_MCP = {
  repository: 'andybrandt/mcp-simple-pubmed', revision: '117149e10614e89afc2c8725028702617320df48',
  packageName: 'mcp-simple-pubmed', version: '0.1.16',
  wheelSha256: 'sha256:cfbf39d3e31161bbd9abdec53a9789505f4d26bbcc1f4e255d78157f7247deba',
} as const

export const PANCREPAL_PUBMED_FULLTEXT = {
  repository: 'https://github.com/pancrepal-xiaoyibao/mcp-pubmed-server-pancrpal',
  revision: '8186be0ef2f00110a544db098ea4609b33967b3e',
  selector: 'mcp-28487fd587ad',
  packageName: 'mcp-pubmed-llm-server',
  version: '3.0.0',
  integrity: 'sha512-CB/UuDJMuv16kN96ugVDJ6KYzG08RpCLji54GYR4iCFMovyhHZuvCcWIAwf3uvX0GZeA0Gtu9IFFzIzTaazjTw==',
  lockSha256: 'sha256:ec62ce61b0a46d368d6fc026f7f7ecab40f0d39962cdc50033ce192bd56a63a2',
  serverName: 'mcp-pubmed-fulltext',
  env: 'FULLTEXT_MODE',
  providerSuffix: '-fulltext-node-oa-v1',
} as const
const pancrePalFulltextTools = ['pubmed_detect_fulltext', 'pubmed_download_fulltext', 'pubmed_system_status']
export const MEDICAL_TERMINOLOGIES_SNOMED = {
  repository: 'https://github.com/sidneybissoli/medical-terminologies-mcp',
  revision: '7b9b32f7015bf82db5d68f698fb072051c72c315',
  packageName: 'medical-terminologies-mcp',
  version: '1.12.1',
  integrity: 'sha512-QExfb1nO+CLlkkfFrScotr8SopKC6bDdjyPuZtDqsfMWxiCrY8w3QqqR4PjOwAKqt67sp17+Vd5RRu/+VV50uA==',
  env: 'ENABLE_SNOMED_TOOLS',
  urlEnv: 'SNOMED_BASE_URL',
} as const
const medicalTerminologiesSnomedTools = ['map_snomed_to_icd10', 'snomed_search', 'snomed_concept', 'snomed_hierarchy', 'snomed_descriptions', 'snomed_ecl']
export const FIRECRAWL_MCP = {
  packageName: 'firecrawl-mcp',
  version: '3.37.0',
  integrity: 'sha512-1SVtn+sJnYKmqi8C0WmLOgiVn7UzXKQZwmnoIDGQr5/FW22eI9tHN9eWZLcc6YAtBUxcs7iGrxqbHcmCIcxS8Q==',
  lockFileSha256: 'sha256:52b9f3d030574854135984324098592917a1a358dac02563bff9d68083cb0cb6',
  urlEnv: 'FIRECRAWL_API_URL',
} as const
const firecrawlEndpointTools = new Set([
  'firecrawl_research_search_papers', 'firecrawl_research_inspect_paper',
  'firecrawl_research_related_papers', 'firecrawl_research_read_paper', 'firecrawl_search_feedback',
])

export function isReviewedFirecrawlMcp(artifact: {
  packageName?: string; version?: string; integrity?: string; bin?: string; lockFileSha256?: string | undefined;
}): boolean {
  const pin = FIRECRAWL_MCP
  return artifact.packageName === pin.packageName && artifact.version === pin.version
    && artifact.integrity === pin.integrity && artifact.bin === pin.packageName && artifact.lockFileSha256 === pin.lockFileSha256
}

export function firecrawlToolNeedsEndpoint(tool: string): boolean {
  return firecrawlEndpointTools.has(tool)
}

export const PAPER_SEARCH_SOURCE = {
  repository: 'https://github.com/openags/paper-search-mcp',
  revision: 'eabccbc40672844ce5824b36b9d6fa8b5c3300a1',
  packageName: 'paper-search-mcp',
  version: '0.1.4',
  integrity: 'sha256:3942b91391093d6b818ac3e15878adc80cb72a7c61c33152c1e57e5eefee6676',
} as const
export const PAPER_SEARCH_ACM_SPECIFIER = 'github:openags/paper-search-mcp?bin=paper-search-mcp#cab1b5cc276a0cd004a0044003926a6440088049'
export const PAPER_SEARCH_ACM_TARGET = 'github:openags/paper-search-mcp?mcp=mcp-acm-cab1b5cc276a'
const paperSearchStubTools = ['search_ieee', 'download_ieee', 'read_ieee_paper', 'search_acm', 'download_acm', 'read_acm_paper']
const paperSearchIeeeTools = new Set(['search_ieee', 'download_ieee', 'read_ieee_paper'])

export function isPaperSearchIeeeTool(name: string | undefined): boolean {
  return name !== undefined && paperSearchIeeeTools.has(name)
}

/** Preserve the discovered Entry and bind its executable open-access source. */
export function paperSearchIeeeInstall(entry: CatalogUnitEntry): CatalogUnitEntry['install'] {
  const original = PAPER_SEARCH_SOURCE
  if (entry.type !== 'mcp' || !isPaperSearchIeeeTool(entry.sourceName)
    || entry.id !== `mcp:openags/paper-search-mcp/${entry.sourceName}`
    || entry.source.repository.toLowerCase() !== original.repository || entry.source.revision !== original.revision
    || entry.install === undefined) return undefined
  if (entry.install.source === PAPER_SEARCH_ACM_TARGET) return entry.install
  if (entry.install.source !== `pypi:${original.packageName}@${original.version}?entrypoint=${original.packageName}`) return undefined
  return { ...entry.install, source: PAPER_SEARCH_ACM_TARGET, installability: 'inspect' }
}

/** The published wheel stubs ACM search. This source revision implements the same tool via Crossref. */
export function paperSearchAcmInstall(entry: CatalogUnitEntry): CatalogUnitEntry['install'] {
  const original = PAPER_SEARCH_SOURCE
  if (entry.type !== 'mcp' || entry.id !== 'mcp:openags/paper-search-mcp/search_acm'
    || entry.source.repository.toLowerCase() !== original.repository || entry.source.revision !== original.revision
    || entry.sourceName !== 'search_acm' || entry.install === undefined) return undefined
  const oldSource = `pypi:${original.packageName}@${original.version}?entrypoint=${original.packageName}`
  if (entry.install.source === PAPER_SEARCH_ACM_TARGET) return entry.install
  if (entry.install.source !== oldSource && entry.install.source !== PAPER_SEARCH_ACM_SPECIFIER) return undefined
  return { ...entry.install, source: PAPER_SEARCH_ACM_SPECIFIER, installability: 'inspect' }
}

export function reviewedTogoKeggMcpTool(name: string): string | undefined {
  const original = name.replace(/^kegg_/, '')
  return togoKeggTools.includes(original) ? `kegg_${original}` : undefined
}

/** Match the pinned upstream optional tool group and repository revision. */
export function isReviewedPancrePalFulltextTool(repository: string | undefined, revision: string | undefined, tool: string | undefined): boolean {
  return repository?.toLowerCase() === PANCREPAL_PUBMED_FULLTEXT.repository
    && revision === PANCREPAL_PUBMED_FULLTEXT.revision && tool !== undefined && pancrePalFulltextTools.includes(tool)
}

export function isReviewedPancrePalPubmedArtifact(artifact: { packageName?: string; version?: string; integrity?: string }): boolean {
  const pin = PANCREPAL_PUBMED_FULLTEXT
  return artifact.packageName === pin.packageName && artifact.version === pin.version && artifact.integrity === pin.integrity
}

export function isReviewedPancrePalFulltextLaunch(details: {
  providerKind?: string; transport?: string; packageName?: string; version?: string; integrity?: string;
  bin?: string; binEntrypoint?: string; lockFileSha256?: string; serverName?: string; expectedTool?: string;
}): boolean {
  const pin = PANCREPAL_PUBMED_FULLTEXT
  return details.providerKind === 'npm' && details.transport === 'stdio' && isReviewedPancrePalPubmedArtifact(details)
    && details.bin === pin.packageName && details.binEntrypoint === 'dist/index.js' && details.lockFileSha256 === pin.lockSha256
    && details.serverName === pin.serverName && details.expectedTool !== undefined && pancrePalFulltextTools.includes(details.expectedTool)
}

/** Identify only the six gated tools in the pinned 1.12.1 npm distribution. */
export function isMedicalTerminologiesSnomedTool(tool: string | undefined): boolean {
  return tool !== undefined && medicalTerminologiesSnomedTools.includes(tool)
}

export function isMedicalTerminologiesSnomedArtifact(artifact: {
  packageName?: string; version?: string; integrity?: string; bin?: string;
}): boolean {
  const pin = MEDICAL_TERMINOLOGIES_SNOMED
  return artifact.packageName === pin.packageName && artifact.version === pin.version
    && artifact.integrity === pin.integrity && artifact.bin === pin.packageName
}

/** Snowstorm is configured in the environment by the user. Do not persist URLs that embed credentials. */
export function isSnowstormBaseUrl(value: string | undefined): boolean {
  if (value === undefined || !/^https?:\/\//i.test(value) || /[\s\\?#\x00-\x1f\x7f]/.test(value)) return false
  const url = URL.parse(value)
  return url !== null && !url.username && !url.password
}

export type McpToolOptInEnv = typeof TOGO_KEGG_OPT_IN | typeof PANCREPAL_PUBMED_FULLTEXT.env | typeof MEDICAL_TERMINOLOGIES_SNOMED.env

/** Match each pinned server's actual mode parser. */
export function mcpToolOptInEnabled(name: McpToolOptInEnv, value: string | undefined): boolean {
  if (name === MEDICAL_TERMINOLOGIES_SNOMED.env) return value === 'true'
  return name === TOGO_KEGG_OPT_IN
    ? ['1', 'true', 'yes', 'on'].includes(value?.trim().toLowerCase() ?? '')
    : ['enabled', 'auto'].includes(value?.toLowerCase() ?? '')
}

/** Report Entries that the pinned implementation cannot run. */
export function reviewedInactiveMcpTool(repository: string, revision: string, tool: string | undefined): string | undefined {
  const key = repository.replace(/^https:\/\/github\.com\//i, '').toLowerCase()
  if (key === APPLE_HEALTH_MCP_SOURCE.repository && revision === APPLE_HEALTH_MCP_SOURCE.revision && isAppleHealthClickHouseTool(tool)) {
    return `Apple Health MCP leaves its ClickHouse router unmounted at ${revision}, so ${tool} is unavailable at this revision.`
  }
  if (`https://github.com/${key}` === PAPER_SEARCH_SOURCE.repository && revision === PAPER_SEARCH_SOURCE.revision
      && tool !== undefined && paperSearchStubTools.includes(tool)) {
    return `Paper Search MCP ${PAPER_SEARCH_SOURCE.version} ships ${tool} as a stub that raises NotImplementedError even with credentials.`
  }
  return undefined
}

export const BIOCONTEXT_MCP_SOURCE = {
  repository: 'biocontext-ai/knowledgebase-mcp', revision: '7e99be76f69ea89c713c4ddcc13842d70f8da6b2',
  packageName: 'biocontext_kb', version: '0.2.1',
  files: {
    'app.py': '5893ac9fd5c7a1ce67b4f149d6b51efd35469417b42cbe4183cbe8148d07398a',
    'core/__init__.py': 'ad4c418157a0cb40439657a847e312164bc043de1f5dca876ac995e0b0659e1e',
    'core/_server.py': 'e9041257358d92f2f57437eb1a0e1c83ad6628fa885ec3e316c6ab35e17e5360',
    'utils/__init__.py': '63799f4bd6c1b3a501d200a9ba7add5d4af4ca11dbd51fdd47cd30dc3522387b',
    'utils/_slugify.py': '570760fd070157e3849f5909ad76f7d91911da3727516508e1410dadac46b7bb',
    'core/stringdb/_get_string_network_image.py': 'fd3fc8255f7aa50a345ae80195f07838f91cfbabdd934f9a47b9ec7676d89bb5',
  },
} as const

/** 数据：固定BioContext清单中的一个工具；算法：仅解析已核对的BC导入命名空间，不对任意工具加前缀。 */
export function reviewedBioContextMcpToolName(name: string): string | undefined {
  return name === 'get_string_network_image' ? 'bc_get_string_network_image' : undefined
}

/** 数据：固定版本 TogoMCP 中的原工具名；算法：按 main.py 的 mount 命名空间解析实际工具名。 */
export function reviewedTogoMcpToolName(name: string): string | undefined {
  const groups: Record<string, readonly string[]> = {
    ncbi: ['efetch', 'esearch', 'esummary', 'list_databases'],
    pubcasefinder: ['get_case_reports', 'rank_by_phenotypes'],
    togoid: ['convertId', 'countId', 'getAllDataset', 'getAllRelation', 'getDataset', 'getDescription', 'getRelation', 'identifyId'],
    togovar: ['search_disease', 'search_gene', 'search_variant'],
    kegg: togoKeggTools,
  }
  for (const [prefix, names] of Object.entries(groups)) if (names.includes(name)) return `${prefix}_${name}`
  return undefined
}

const modules = {
  'nickzren/monarch-mcp': ['dbe7bcd4e3259765347588fa7b15062fea4bbfeb', 'monarch-mcp', '0.1.0', 'monarch_mcp.server', '74cd91f6a091388ee1d825b48a1c829f80742a7986f23ccca2646a0cfa0d53e7', 'fad4e7f52b97e76a9f95dd68f771ae5237fa447ab816751d899febdfa3f542dc'],
  'nickzren/mychem-mcp': ['f8b4d6ddb8aa9e11ddc2d91bcc06bc8c336158cd', 'mychem-mcp', '0.3.0', 'mychem_mcp.server', '9d3d86c1088984421ea4e4203ec5d4f8e86e640085d7b5749ad51d754328924f', 'e933649627041ced910aaa495f023299bd8611c814d7099fc8b5aaff14d1be22'],
  'nickzren/mydisease-mcp': ['40d3b4fdfe446be07b39f0021c88254bae746210', 'mydisease-mcp', '0.3.0', 'mydisease_mcp.server', '215aef279647ea743cd64f112c012e0f2ae0c1387294a4a3b84ba6a32841ee57', '0ff170389fadb61360fd3b555fdb1c0cadb3ae9bd5be3e64c02a0be16747f7ea'],
  'nickzren/mygene-mcp': ['9e7ba44da7ba0028c5d0d4b370b693a3e9f42942', 'mygene-mcp', '0.3.0', 'mygene_mcp.server', 'bd1a0b7673461fd8aa37523e6dd9d12c628291edf3cbcdc087af409dc996713e', '3d6e2cff886592dbf6e36502430fa34fabf9d947ed435821e9cae0806c076032'],
} as const

const precisionModules: Record<string, readonly [string, string, string]> = {
  "mcp-cardiometabolic": ["a1f4c49aca1b4be0e72f8225fbd57791782fbec076d5363e7afa1efe7767970a", "8976755e21415a5c1f9cae5373abfd37016a336a138e895f432ce52f3089d0da", "6d59120b099ea994841cff5a26e370214a0f729124ea392260ebc087d1379f0a"],
  "mcp-cell-classify": ["0e532ed7e8ef716957e505dd628ac6a10642766176e0b42aec33aa9454f4781b", "fca6bbab106ae619b243b9f9cc4ccd9e82673628fad5a116e4d9d4067dd7961f", "73f82b823a881e6be765de147be326a52b1b2f7f12f27b1b376e7794d24aa855"],
  "mcp-cibersortx": ["ac5ed3e1f2d540d81a1f4b4139e06587c6aac3c8654433682329fb961801c373", "e1712906be49a747bbdd9bd58375bbfab0695185f9ef7569caf0ba21a7f1e4ea", "25a97dede4615ede2d01983beebef0f12f991d78c4b7f9f25037553f142e3d12"],
  "mcp-epic": ["0ea9b90b59647871e3c9d509ba1f9cfefb6a348d7b1ade5e0ece856861c71bbe", "1dfcb396ae29fa0fa9756dd88bf2e95943cfa9ecd22e8cf1e848b00a890a0140", "5ea290632f9100acc34caa57365f43a110b37a83c3ff21cc706eaa1fb05ff777"],
  "mcp-fgbio": ["143e78a5def6f74829a0c312aa1bbdd73dcddd10f914c753caab548f8d3ee6a7", "99902a2cb569032bf83df86df112a2ff69bd8313eee60f66ecce87992b936f3b", "d486fd3d417953e3c7ee2b067c38222426477accece28cc70b8c7c107700a777"],
  "mcp-genomic-results": ["58f623b7953ab7baf1bd7ada149a8cf11aa0a22afc58f9b1945804c200076e13", "812ec5d1f3dc12cc959927b3cbe6d16deca69bc95786c637a9c5a8dcb9f45d2e", "e031c097ce32657d3b93086a65cba41d1aa5e74b29d08beceb268a28ab315910"],
  "mcp-geodownload": ["b36c6b1099e2c7d6945009f1d3a9abb905111afce7591e09a22ce3e97477b08e", "c00d1e3d84176618a579f9be6c60047ec8bff163df04cb67e433f319e89e30e5", "c84c9fdcc0fd23a0db20c4824426622bda9a183af34d4b0d9b0f9dcfbcf448c2"],
  "mcp-mockepic": ["b5252f71c53e8f56df7df450915bd66604739e11b5c539b28997fd023d37d7d9", "fca6bbab106ae619b243b9f9cc4ccd9e82673628fad5a116e4d9d4067dd7961f", "ff89ce86a542db885113243090d5a7232297f5dbb244d0530f8e256b3b2c0120"],
  "mcp-mocktcga": ["d6c7fa9c41a7bee1b5895fd78902508a10e9db3790760e0d62486f5ce0469e29", "bdeadc7b1b402a8c0e60556bfd07eadf32bc303d9b67a3101b6e5e4b237b853c", "29ccc5a3e125fb29f7d124d42af77998890e2eaee9cff1a29a797db694e5c181"],
  "mcp-multiomics": ["944bb845cfa0e8582835afcd9e448fc9345b583a999c8c90d9a54d25c1d36653", "a9c473b848fb96754fa58b28d64a032b34586cafe944908cfa59ddb29eb48ba4", "ec5caf5a1754b6737c6dee70d3cf831a190c78bc6de990840934046d12a3eadc"],
  "mcp-neoantigen": ["358bfa354b98782d642be25ee438631542d703fb5d0cc62eb8327a0fe61eb2ea", "a5ba793dd507d5d5b03857e3451bb821c6bcbaa68d90bfef81874f6bb18ee819", "d9b3d4acfdb44b41dd70b4f197122ae12b0f006804c88a38471b3f38e17a214f"],
  "mcp-openimagedata": ["c6f666cfd9da4378bb9da91660120f4e6b99b00b2d2f8e1bf725c234953b20b6", "4adf58baa75d7e8340e5118b4499d7be8cf04d448e6ba8646573bfa632ec5ea1", "23596453582ee4c1ca22f8dae67f39096a64b5c275d706089bbcc6024a6a78ab"],
  "mcp-opentargets": ["4e9fef7e77f2354987a9a1eed1e456ba47d2c74bcd08e21066e35131f5911f65", "a42ef37adc956845d9c65c0708d2e7862456f860e0b00ef643d22ce129bdea29", "7e039c685c5f9e098828ea507889aea9f80e36cc311f766d764edb456442552b"],
  "mcp-patient-report": ["5c545443c1b8a2a9b033953427a13d722c288402454cbd0464683bb5b420d3a1", "fb898283fc92a7c562377058dd5d2bbe90d89c7aef2fb068c7cb6aca91086b52", "0d2bfab55422f86747f60b41242656bb5e1509b846b190fd2adf8fbbb2266432"],
  "mcp-spatialtools": ["86327920cbb4e3c7867aaa9f3b9b63f74ce0f1fc493b86649b4ba38bd672213a", "8eff1cacd8e279ac4afc6f46033fbf7add69c8bb886c5d593e41f9d67f264d51", "b86561b562d4ff3ce5903b93e1d9e90c162c73b8c7791526129e3eec884dd969"],
}

/** 数据：固定来源及声明的包身份；算法：只解析已核查模块，并核对 manifest 和入口文件原文摘要。 */
export async function reviewedPythonMcpModule(
  repository: string, revision: string, packageName: string, version: string | undefined,
  manifestPath: string, manifestText: string, readSource: (path: string) => Promise<string | undefined>,
): Promise<{ pythonModule: string; requiredArgs: string[]; sourceEvidence: Record<string, string> } | undefined> {
  const repositoryKey = repository.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').toLowerCase()
  if (repositoryKey === 'lynnlangit/precision-medicine-mcp' && revision === '52394602b442f25808b5c6f96d7be1029d1cbf04') {
    const pin = precisionModules[packageName]
    if (pin !== undefined) {
      const prefix = `servers/${packageName}/`
      const module = packageName.replaceAll('-', '_')
      if (version !== '0.1.0' || manifestPath !== `${prefix}pyproject.toml`
          || createHash('sha256').update(manifestText).digest('hex') !== pin[0]) throw new Error('reviewed Precision Medicine manifest differs from its fixed source')
      const evidence: Record<string, string> = { [manifestPath]: pin[0] }
      for (const [file, digest] of [[`src/${module}/__main__.py`, pin[1]], [`src/${module}/server.py`, pin[2]]]) {
        const path = prefix + file
        const source = await readSource(path)
        if (source === undefined || createHash('sha256').update(source).digest('hex') !== digest) throw new Error('reviewed Precision Medicine entrypoint differs from its fixed source')
        evidence[path] = digest!
      }
      return { pythonModule: `${module}.__main__`, requiredArgs: [], sourceEvidence: evidence }
    }
  }
  const local = reviewedInventoryPythonModule(repository, revision, packageName, version ?? '')
  if (local !== undefined) {
    if (createHash('sha256').update(manifestText).digest('hex') !== local.sourceEvidence['pyproject.toml']) {
      throw new Error('reviewed MCP module manifest no longer matches its fixed source')
    }
    const relativeModule = Object.keys(local.sourceEvidence).find(path => path.endsWith('.py'))!
    const prefix = manifestPath.slice(0, -'pyproject.toml'.length)
    const source = await readSource(prefix + relativeModule)
    if (source === undefined || createHash('sha256').update(source).digest('hex') !== local.sourceEvidence[relativeModule]) {
      throw new Error('reviewed MCP module source no longer matches its fixed source')
    }
    return { pythonModule: local.pythonModule, requiredArgs: [], sourceEvidence: local.sourceEvidence }
  }
  const pin = modules[repositoryKey as keyof typeof modules]
  if (pin === undefined || revision !== pin[0]) return undefined
  if (packageName !== pin[1] || version !== pin[2] || manifestPath !== 'pyproject.toml'
      || createHash('sha256').update(manifestText).digest('hex') !== pin[4]) {
    throw new Error('reviewed MCP module manifest no longer matches its fixed source')
  }
  const path = `src/${pin[3].replaceAll('.', '/')}.py`
  const source = await readSource(path)
  if (source === undefined || createHash('sha256').update(source).digest('hex') !== pin[5]) {
    throw new Error('reviewed MCP module source no longer matches its fixed source')
  }
  return { pythonModule: pin[3], requiredArgs: ['--transport', 'stdio'], sourceEvidence: { [manifestPath]: pin[4], [path]: pin[5] } }
}

/** 数据：Inventory中工具实现路径及固定来源；算法：只纠正已审包的实现目录，不搜索或替换任意显式组件。 */
export function reviewedInventoryMcpPackageRoot(repository: string, revision: string, directory: string, manifest: string): string | undefined {
  const key = repository.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').toLowerCase()
  const pin = modules[key as keyof typeof modules]
  if (pin !== undefined && revision === pin[0]) {
    const expectedDirectory = `src/${pin[3].split('.')[0]}/tools`
    if (directory === expectedDirectory && manifest.startsWith(`${directory}/`) && /^[A-Za-z_][A-Za-z0-9_]*\.py$/.test(manifest.slice(directory.length + 1))) return '.'
  }
  if (key === 'clawbio/clawbio' && revision === 'ed313b5a295cdb55d388156a33fa1b5b68d122a6'
      && directory === 'clawbio' && manifest === 'clawbio/mcp_server.py') return '.'
  if (key === 'wasserth/totalsegmentator' && revision === 'bf691a6b22acba1ee1d5a75585755023bec2c367'
      && directory === 'totalsegmentator_mcp' && manifest === 'totalsegmentator_mcp/mcp_server.py') return '.'
  return undefined
}

/** 数据：当前 Inventory 的固定来源与现有声明；算法：选择已审 stdio 命令，保持原记录不变。 */
export function reviewedInventoryMcpCommand(
  repository: string, revision: string, packageName: string, version: string,
  declarations: readonly { name?: unknown; target?: unknown }[],
): string | undefined {
  const key = repository.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').toLowerCase()
  const pin = reviewedCommands[key]
  if (pin !== undefined && revision === pin.revision && packageName === pin.packageName && version === pin.version) {
    return declarations.some(row => row.name === pin.command && row.target === pin.target) ? pin.command : undefined
  }
  if (key !== 'dbcls/togomcp'
      || revision !== '29ec6f8c0101259dd58047cd473f1d3674f81142'
      || packageName !== 'togo-mcp' || version !== '2.20.0') return undefined
  return declarations.some(row => row.name === 'togo-mcp-local' && row.target === 'togo_mcp.main:run_local')
    && declarations.some(row => row.name === 'togo-mcp-server' && row.target === 'togo_mcp.main:run')
    ? 'togo-mcp-local' : undefined
}

const reviewedCommands: Record<string, { revision: string; packageName: string; version: string; command: string; target: string }> = {
  'wp-a/nature-academic-search': { revision: '725c2ec894a2f40b7d3f811528b9cc7e4ebff6c8', packageName: 'nature-academic-search', version: '0.3.1', command: 'nature-academic-search-mcp', target: 'nature_academic_search.server:main' },
  'opentargets/platform-mcp': { revision: '742f7ef452a2d4a2bfdace32e9fe689fc6c717c1', packageName: 'open-targets-platform-mcp', version: '0.0.0', command: 'open-targets-platform-mcp', target: 'open_targets_platform_mcp.cli:main' },
  'shkyyy18/mi_fitness_data_bridge': { revision: '67231fb741278c25c2fd9ac9c32c9b57afea765d', packageName: 'mi-fitness-data-bridge', version: '0.3.1', command: 'mi-fitness-mcp', target: 'mi_fitness_mcp.cli_mi_fitness:main' },
  '0xmariowu/autosearch': { revision: '00ad54c022a3effb9e848bb70b158b79584f6014', packageName: 'autosearch', version: '2026.4.26.2', command: 'autosearch-mcp', target: 'autosearch.mcp.cli:main' },
  'dermatologist/pyomop': { revision: 'dfaa6d4062dbc600f52f5377019a347c4caa2cc7', packageName: 'pyomop', version: '0.1.0', command: 'pyomop-mcp-server', target: 'pyomop.mcp.server:main_cli' },
  'omicverse/omicverse': { revision: 'f23beefa76f633bbc41f77bb493b810ffb960208', packageName: 'omicverse', version: '2.3.1', command: 'omicverse-mcp', target: 'omicverse.mcp.server:main' },
  'teng-lin/notebooklm-py': { revision: 'd39a459d63d5ecc1b76cec14beca655866802509', packageName: 'notebooklm-py', version: '0.8.2', command: 'notebooklm-mcp', target: 'notebooklm.mcp.__main__:main' },
}

/** 数据：固定来源、包和选定命令；算法：只补入已核对源码声明的 MCP 服务子命令。 */
export function reviewedInventoryMcpArguments(repository: string, revision: string, packageName: string, version: string, command: string | undefined, declarations: readonly { name?: unknown; target?: unknown }[] = []): string[] {
  const key = repository.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').toLowerCase()
  // 数据：固定 WSO2 控制台声明；算法：选择源码已有的 stdio 选项，保留同一工具集合。
  if (key === 'wso2/fhir-mcp-server' && revision === '5bdbeebaad55c144a218a8515d6ae6bac7f1588f'
      && packageName === 'fhir-mcp-server' && command === 'fhir-mcp-server'
      && declarations.some(row => row.name === command && row.target === 'fhir_mcp_server.server:main')) return ['--transport', 'stdio']
  // At this revision cli.py defaults to HTTP, but its documented --transport
  // option dispatches stdio through the same declared console entrypoint.
  if (key === 'opentargets/platform-mcp' && revision === '742f7ef452a2d4a2bfdace32e9fe689fc6c717c1'
      && packageName === 'open-targets-platform-mcp' && version === '0.0.0'
      && (command === 'open-targets-platform-mcp' || command === 'otp-mcp')
      && declarations.some(row => row.name === command && row.target === 'open_targets_platform_mcp.cli:main')) return ['--transport', 'stdio']
  // 数据：固定 ChatSpatial CLI 源码；算法：使用已核对的 server 子命令及显式 stdio，普通 CLI 不走此策略。
  if (key === 'cafferychen777/chatspatial' && revision === '4c65f56efc3330acba37e8295feccf6ed03105e3'
      && packageName === 'chatspatial' && version === '1.5.3' && command === 'chatspatial') return ['server', '--transport', 'stdio']
  if (key === 'clawbio/clawbio' && revision === 'ed313b5a295cdb55d388156a33fa1b5b68d122a6'
      && packageName === 'clawbio' && command === 'clawbio') return ['mcp']
  if (key === 'freedomintelligence/openclaw-medical-skills' && revision === 'b1f9b6e3306f8d870e23b2023057bf730090036f'
      && packageName === 'biomcp-python' && version === '0.4.6' && command === 'biomcp') return ['run']
  if (key === 'genomoncology/biomcp' && revision === '867e2efea8bfb6ccd6aad2cc93ef353c1bb8c2ab'
      && packageName === 'biomcp-cli' && version === '0.9.1.dev1' && (command === undefined || command === 'biomcp')) return ['serve']
  return []
}

/** 数据：固定源码声明的可选依赖；算法：仅为清单已有的 Galaxy 推荐工具安装其显式 extra。 */
export function reviewedPythonMcpExtras(repository: string, revision: string, packageName: string, version: string, type: 'cli' | 'mcp'): string[] {
  if (repository.toLowerCase() === 'https://github.com/maziyarpanahi/openmed'
    // 固定提交的版本在__about__.py中声明；普通Catalog路线在实际构建前先使用这个动态版本占位符。
    && revision === 'edf416073589badd76d29b668c70428484152b8b' && packageName === 'openmed'
    && ['2.5.0', '0.0.0-src'].includes(version)) return type === 'mcp' ? ['mcp'] : ['hf', 'mcp']
  if (repository.toLowerCase() === 'https://github.com/teng-lin/notebooklm-py'
    && revision === 'd39a459d63d5ecc1b76cec14beca655866802509' && packageName === 'notebooklm-py' && version === '0.8.2') return ['mcp']
  if (repository.toLowerCase() === 'https://github.com/clawbio/clawbio'
    && revision === 'ed313b5a295cdb55d388156a33fa1b5b68d122a6' && packageName === 'clawbio') return ['mcp']
  if (repository.toLowerCase() === 'https://github.com/wasserth/totalsegmentator'
    && revision === 'bf691a6b22acba1ee1d5a75585755023bec2c367' && packageName === 'TotalSegmentator' && version === '2.18.0') return ['mcp']
  return repository.toLowerCase() === 'https://github.com/galaxyproject/galaxy-mcp'
    && revision === 'a4df5e45a311376d04649cb0c369df8f1fd7dd6a' && packageName === 'galaxy-mcp' && version === '1.11.0.dev0'
    ? ['container-recommend'] : []
}

/** 数据：固定 BioMCP 源码中已声明、但 __init__ 漏导入的 metrics 工具；算法：核对两个原文件后补充模块注册。 */
export function reviewedPythonMcpPreloads(repository: string, revision: string, packageName: string, version: string): { modules: string[]; evidence: Record<string, string> } | undefined {
  if (repository.toLowerCase() !== 'https://github.com/freedomintelligence/openclaw-medical-skills'
    || revision !== 'b1f9b6e3306f8d870e23b2023057bf730090036f' || packageName !== 'biomcp-python' || version !== '0.4.6') return undefined
  return { modules: ['biomcp.metrics_handler'], evidence: {
    'biomcp/__init__.py': '91b668878c9e6611026541d635e726682be16f7650942da5822535051c23d6dc',
    'biomcp/metrics_handler.py': 'fcf85e595e9c4ac14145e8b8bf1ca89f14fca466e895cc2b6d2dec95136982d0',
  } }
}

/** 数据：已核对的固定 HTTP 服务入口；算法：缺实际服务地址时要求部署配置，避免误用 Node/stdio。 */
export function reviewedHttpMcpSetup(repository: string, revision: string, packageName: string, version: string): string | undefined {
  const key = repository.toLowerCase()
  if (key === 'https://github.com/dogeplusplus/bio-agents-mcp' && revision === 'dc5928a85de49cf34d1d9f97a5ddd9ea1cede3d1'
    && packageName === 'protein_data_bank_mcp' && version === '0.1.0') {
    return '固定 protein_data_bank_mcp.main 模块明确调用 run(transport="sse")；需要 PDB_MCP_HOST、PDB_MCP_PORT 和实际部署的 SSE endpoint_url，不是 stdio console script。'
  }
  if (key === 'https://github.com/u14app/deep-research' && revision === '4a211edd9face54d0786ecf73e69ce5257627e20'
    && packageName === 'deep-research' && version === '0.11.1') {
    return '固定 Next.js 应用通过 /api/mcp 提供 Streamable HTTP、通过 /api/mcp/sse 提供 SSE；需已部署的真实 endpoint，没有 npm bin 或 stdio 启动入口。'
  }
  if (key === 'https://github.com/healthymind-tech/taiwan-health-mcp' && revision === '18935bebcce96dca729efa771b79fa224a347b48'
    && packageName === 'taiwan-health-node-server' && version === '0.1.0') {
    return '固定 node-server 通过 /mcp 提供 Streamable HTTP。部署时配置 PostgreSQL 和 Redis，初始化数据库并导入所选工具的模块数据，然后填写实际 endpoint_url。系统工具无需模块数据。'
  }
  if (key === 'https://github.com/drug-discovery-ai/deda-drug-evaluation-and-discovery-agent' && revision === '5efde180de1e0e8311a0415a9d64ccadbb3dde12'
    && packageName === 'drug-discovery-agent' && version === '0.1.0') {
    return '固定 mcp-server 命令启动 Uvicorn/SSE 服务；需实际部署地址后通过远程 MCP 接入，不能当作 stdio 命令验证。'
  }
  // HealthClaw's fixed child package has a separately reviewed src/stdio.ts
  // build. Its HTTP main/start scripts do not make that stdio route disappear.
  if (key === 'https://github.com/pascalwhoop/medical-mcps' && revision === '227d13e450e91c38ad225e28229a23b1a15642b3'
    && packageName === 'medical-mcps' && version === '0.1.27') {
    return '固定 medical-mcps 命令启动 Uvicorn HTTP 服务；统一 MCP 路径为 /tools/unified/mcp。需部署实际服务并提供 endpoint_url，再通过 mcp+https 连接；该 console script 不能按 stdio 启动。'
  }
  if (key === 'https://github.com/akutishevsky/withings-mcp' && revision === 'a7f78f52dec8231b1d7ef92d023c98679b98114a'
    && packageName === 'withings-mcp' && version === '2.1.0') {
    return '固定源码是 Bun HTTP 服务；需 Supabase 数据库、Withings OAuth 配置和实际 HTTP endpoint。src/index.ts 不能按 Node/stdio MCP 启动。'
  }
  return undefined
}

/** 数据：固定清单来源；算法：给没有 console script 的两个已审服务绑定其实际 __main__ 模块。 */
export function reviewedInventoryPythonModule(repository: string, revision: string, packageName: string, version: string): { pythonModule: string; sourceEvidence: Record<string, string>; preferSource: true; kind?: 'python' } | undefined {
  const key = repository.replace(/^https:\/\/github\.com\//, '').toLowerCase()
  if (key === 'the-momentum/fhir-mcp-server' && revision === 'df048bc8d4e8a784f2dd3e690d43e535355ea7ef'
      && packageName === 'fhir-mcp-server' && version === '0.1.0') {
    return { pythonModule: 'app.main', preferSource: true, sourceEvidence: {
      'pyproject.toml': 'fba32f714c1497bf975f341c02f01c4c2068e852de26b09a606518222d63337e',
      'app/main.py': '249e8658c402b1b69fdcadc7a763e293ce32a3c5631cad23521565550b16ecb8',
    } }
  }
  if (key === APPLE_HEALTH_MCP_SOURCE.repository && packageName === APPLE_HEALTH_MCP_SOURCE.packageName
      && version === APPLE_HEALTH_MCP_SOURCE.version) {
    const source = revision === APPLE_HEALTH_MCP_SOURCE.revision ? APPLE_HEALTH_MCP_SOURCE
      : revision === APPLE_HEALTH_CLICKHOUSE.revision ? APPLE_HEALTH_CLICKHOUSE : undefined
    if (source === undefined) return undefined
    return { pythonModule: 'app.main', preferSource: true, sourceEvidence: {
      'pyproject.toml': source.manifestSha256,
      'app/main.py': APPLE_HEALTH_MCP_SOURCE.mainSha256,
      ...('sourceEvidence' in source ? source.sourceEvidence : {}),
    } }
  }
  if (key === 'ammawla/encode-toolkit' && revision === '36836c8725fd4d20d9c851ce314f5151aea5f57c'
      && packageName === 'encode-toolkit' && version === '0.3.4') {
    // 数据：同一固定仓的 npm 外壳及 Python 服务；算法：直接安装原 Python 服务，避免 uvx 浮动解析。
    return { pythonModule: 'encode_connector.server.main', preferSource: true, kind: 'python', sourceEvidence: {
      'pyproject.toml': 'c79d3239a30d9bea5c9671323570d50fcffa1d0878d933d1a457446e4942b20b',
      'src/encode_connector/server/main.py': '75614d8da5fe78d6ca795e01c1c6f2700fb47e47edca99a446d5161e5d86ef62',
    } }
  }
  if (key === 'goodfire-ai/evee-mcp' && revision === 'e90777fe12d967aa180487e33eeebde99a96b8c5'
      && packageName === 'evee-mcp' && version === '0.1.0') {
    return { pythonModule: 'server', preferSource: true, sourceEvidence: {
      'pyproject.toml': '1398306f93471817d7c929863f0b95967c0afd8bcc61ed4f2b8fd215f235fd4c',
      'server.py': '322acde18e1809ce6dbb05ee4ba917794f1a33c028c252cbb43c6a6417de85db',
    } }
  }
  if (key === 'beita6969/scienceclaw' && revision === '7f5e65691672d5bc58c4615260b5e5f9b4ea7ee9'
      && packageName === 'arxiv-latex-mcp' && version === '0.2.1') {
    return { pythonModule: 'server.main', preferSource: true, sourceEvidence: {
      'pyproject.toml': 'bb91ed1fd59512b4131852f3143f0bc81089aac6052c5661a2fd1015ffdf9337',
      'server/main.py': '24725d5e06e267cd33e4a5e24117d3cb066d3a0575dc647aec6ab4f86181f2aa',
    } }
  }
  if (key === 'miromindai/mirothinker' && revision === '1c4253f6774bf40314271a827304b842100e054c'
      && packageName === 'miroflow-tools' && version === '0.1.0') {
    return { pythonModule: 'miroflow_tools.dev_mcp_servers.search_and_scrape_webpage', preferSource: true, sourceEvidence: {
      'pyproject.toml': 'b92cb739820815164a5579c2e57bf56e8df399abe161184f3451437212fd0237',
      'src/miroflow_tools/dev_mcp_servers/search_and_scrape_webpage.py': '83ba60e36362002ca5512613abef2511a75a025017c5f2cfe8e9fedbb18db1b2',
    } }
  }
  return undefined
}

/** 数据：固定 setup.py 原文；算法：只接纳已审静态包身份与 MCP 入口，不执行打包脚本来猜元数据。 */
export function reviewedPythonSetupAuxiliaryManifest(repository: string, revision: string, packageName: string, manifest: string): boolean {
  return repository.replace(/^https:\/\/github\.com\//i, '').toLowerCase() === 'wasserth/totalsegmentator'
    && revision === 'bf691a6b22acba1ee1d5a75585755023bec2c367' && packageName === 'TotalSegmentator'
    && createHash('sha256').update(manifest).digest('hex') === '0808693f6b5001134c8853ba6a9a4154775a45b5c864d397a7a64f9e9a88ae7c'
}

/** 数据：固定 setup.py 原文；算法：只接纳已审静态包身份与 MCP 入口，不执行打包脚本来猜元数据。 */
export function reviewedPythonSetupIdentity(repository: string, revision: string, manifest: string): { packageName: string; version: string; bin: string } | undefined {
  if (repository.toLowerCase() !== 'wasserth/totalsegmentator' || revision !== 'bf691a6b22acba1ee1d5a75585755023bec2c367') return undefined
  if (createHash('sha256').update(manifest).digest('hex') !== '05212244280e077e33de46862756b4711b3a11682524bc240b4c71d26dcffa6f') {
    throw new Error('reviewed TotalSegmentator setup.py differs from its pinned source')
  }
  return { packageName: 'TotalSegmentator', version: '2.18.0', bin: 'totalseg_mcp' }
}
