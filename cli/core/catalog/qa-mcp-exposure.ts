// LOCKED: false
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { BIOCONTEXT_MCP_SOURCE, reviewedBioContextMcpToolName, TOGO_MCP_SOURCE, reviewedTogoMcpToolName } from '../installer/engine/mcp-source-entrypoints.js'
import { TU_CONNECTED_SOURCE, reviewedTuConnectedTool, tuConnectedExposure } from '../installer/adapters/tooluniverse-connected-runtime.js'

export interface ExposureEntry {
  name: string
  source?: { repository?: string; revision?: string }
  locator?: { definition_file?: string }
}
export interface ExposureIdentity {
  providerKind?: string
  repository?: string
  revision?: string
  packageName?: string
  version?: string
  integrity?: string
  providerPath?: string
}
export interface ToolExposure {
  category: 'credentials' | 'feature-configuration' | 'optional-dependency' | 'separate-service' | 'excluded-from-package' | 'inventory-not-a-tool' | 'name-mismatch'
  state: 'configure' | 'failed'
  reason: string
  evidence: string[]
  /** Alternatives; every variable in one alternative is needed. Values are never stored. */
  requiredEnvironment?: string[][]
  packages?: string[]
  expectedName?: string
}

const pins = {
  'oath-md/oathmcp': ['84640c5bbd11b9b8b73eafa1883e1814a26b8e5f', '@oath-md/oath-mcp', '0.2.1', 'sha512-LDg1bs+G45oxsko5Kk7OnNbosnHd4kF3wL7yyjVaAhyirvKBytLR+Wor986awyXSoUFFaYSpf5mauGJ+p8kHCw=='],
  'mims-harvard/tooluniverse': ['80b9a9331bdb336319c7c69f365e892aec342691', 'tooluniverse', '1.5.1', 'sha256:c3879d3c304616045bfbaa2557abcc60897166bfa44f907881debf68152bcc18'],
  'yeyuan98/biomcp-ts': ['624443b36a37bbb0d717b73347334e0b4fedb6d5', 'biomcp', '1.5.0', 'sha512-4WeV7VzRg7qMszPEwF4QNKkY7KdBT7+5ee6WGq5QBbI5XDDe1mjWcrpfcYzU9gTsAICzQU5YgUcw5/2mvc8H2w=='],
  'sidneybissoli/medical-terminologies-mcp': ['7b9b32f7015bf82db5d68f698fb072051c72c315', 'medical-terminologies-mcp', '1.12.1', 'sha512-QExfb1nO+CLlkkfFrScotr8SopKC6bDdjyPuZtDqsfMWxiCrY8w3QqqR4PjOwAKqt67sp17+Vd5RRu/+VV50uA=='],
  'openags/paper-search-mcp': ['eabccbc40672844ce5824b36b9d6fa8b5c3300a1', 'paper-search-mcp', '0.1.4', 'sha256:3942b91391093d6b818ac3e15878adc80cb72a7c61c33152c1e57e5eefee6676'],
  'firecrawl/firecrawl-mcp-server': ['1d0ca84e698fa6d5de98ebd452050b75906d6fb6', 'firecrawl-mcp', '3.25.2', 'sha512-Z0PWA9UD757p8w1ahAh6Fyqm28uDc8ng7OkTE3NE0x1F85vAeU4/MMmx1l+xtmDm8OSpybriMjNJZavca4ijfA=='],
  'longevity-genie/biothings-mcp': ['bbfb870f55ee18482200db8492915e59d70f5fe6', 'biothings-mcp', '0.1.6', 'sha256:3714ce79d19f70dfefcf0ef4cd71ffd04fc60ca54d99aac45af78564b6b8e807'],
} as const

/** Data: installed provider directory. Algorithm: locate exactly one Python package without importing upstream code. */
async function pythonPackage(provider: string, name: string): Promise<string> {
  if (process.platform === 'win32') return join(provider, 'venv', 'Lib', 'site-packages', name)
  const versions = (await readdir(join(provider, 'venv', 'lib'))).filter(version => /^python3\.\d+$/.test(version))
  if (versions.length !== 1) throw new Error('exposure diagnosis needs one installed Python version')
  return join(provider, 'venv', 'lib', versions[0]!, 'site-packages', name)
}

/** Data: installed bytes. Algorithm: retain a relative evidence path and digest, never process environment values. */
async function sourceEvidence(root: string, file: string): Promise<string> {
  return `${file} sha256:${createHash('sha256').update(await readFile(join(root, file))).digest('hex')}`
}

/** Data: fixed source, exact installed artifact and requested tools. Algorithm: explain only reviewed provider gates; unknown pins have no rule. */
export async function loadMcpExposureRules(entries: readonly ExposureEntry[], identity: ExposureIdentity): Promise<Map<string, ToolExposure>> {
  const rules = new Map<string, ToolExposure>()
  const repo = entries[0]?.source?.repository?.replace(/^https:\/\/github\.com\//, '').toLowerCase() ?? ''
  if (repo === BIOCONTEXT_MCP_SOURCE.repository && identity.providerKind === 'github-pypi'
      && identity.repository?.toLowerCase() === `https://github.com/${repo}`
      && identity.revision === BIOCONTEXT_MCP_SOURCE.revision && identity.packageName === BIOCONTEXT_MCP_SOURCE.packageName
      && identity.version === BIOCONTEXT_MCP_SOURCE.version && identity.providerPath
      && entries.every(entry => entry.source?.revision === BIOCONTEXT_MCP_SOURCE.revision
        && entry.source?.repository?.replace(/^https:\/\/github\.com\//, '').toLowerCase() === repo)) {
    const root = await pythonPackage(identity.providerPath, 'biocontext_kb'), evidence: string[] = []
    for (const [file, digest] of Object.entries(BIOCONTEXT_MCP_SOURCE.files)) {
      const proof = await sourceEvidence(root, file)
      if (proof !== `${file} sha256:${digest}`) throw new Error('BioContext installed namespace source differs from its reviewed revision')
      evidence.push(proof)
    }
    for (const entry of entries) {
      const expectedName = reviewedBioContextMcpToolName(entry.name)
      if (expectedName) rules.set(entry.name, { category: 'name-mismatch', state: 'failed', expectedName, evidence,
        reason: 'The fixed BioContext application imports the BC server under its explicit bc namespace; Inventory retains the original definition name.' })
    }
    return rules
  }
  if (repo === TOGO_MCP_SOURCE.repository && identity.providerKind === 'github-pypi'
      && identity.repository?.toLowerCase() === `https://github.com/${repo}`
      && identity.revision === TOGO_MCP_SOURCE.revision && identity.packageName === TOGO_MCP_SOURCE.packageName
      && identity.version === TOGO_MCP_SOURCE.version && identity.providerPath
      && entries.every(entry => entry.source?.revision === TOGO_MCP_SOURCE.revision
        && entry.source?.repository?.replace(/^https:\/\/github\.com\//, '').toLowerCase() === repo)) {
    const evidence = await sourceEvidence(await pythonPackage(identity.providerPath, 'togo_mcp'), 'main.py')
    if (evidence !== `main.py sha256:${TOGO_MCP_SOURCE.mainSha256}`) throw new Error('TogoMCP installed namespace source differs from its reviewed revision')
    for (const entry of entries) {
      const expectedName = reviewedTogoMcpToolName(entry.name)
      if (expectedName === undefined) continue
      const kegg = expectedName.startsWith('kegg_')
      rules.set(entry.name, { category: kegg ? 'feature-configuration' : 'name-mismatch', state: kegg ? 'configure' : 'failed',
        expectedName, evidence: [evidence],
        reason: kegg ? 'The pinned TogoMCP mounts KEGG only over stdio after an eligible operator explicitly enables TOGOMCP_ENABLE_KEGG; the default launch omits it.'
          : 'The pinned TogoMCP mounts this tool under an explicit namespace; Inventory retains the unprefixed definition name.',
        ...(kegg ? { requiredEnvironment: [['TOGOMCP_ENABLE_KEGG']] } : {}) })
    }
    return rules
  }
  const pin = pins[repo as keyof typeof pins]
  if (!pin || !identity.providerPath || entries.some(entry => entry.source?.revision !== pin[0]
    || entry.source?.repository?.replace(/^https:\/\/github\.com\//, '').toLowerCase() !== repo)
    || identity.packageName !== pin[1] || identity.version !== pin[2] || identity.integrity !== pin[3]) return rules
  const names = new Set(entries.map(entry => entry.name))
  const add = (name: string, rule: ToolExposure): void => { if (names.has(name)) rules.set(name, rule) }
  if (repo === 'mims-harvard/tooluniverse') {
    const root = await pythonPackage(identity.providerPath, 'tooluniverse')
    const loader = await sourceEvidence(root, 'execute_function.py')
    for (const file of (await readdir(join(root, 'data'))).filter(file => file.endsWith('.json')).sort()) {
      const configs: unknown = JSON.parse(await readFile(join(root, 'data', file), 'utf8'))
      if (!Array.isArray(configs)) continue
      for (const config of configs) {
        if (!config || typeof config.name !== 'string' || !names.has(config.name)) continue
        const evidence = [loader, await sourceEvidence(root, `data/${file}`)]
        const keys: unknown = config.required_api_keys
        if (Array.isArray(keys) && keys.length > 0 && keys.every(key => typeof key === 'string' && /^[A-Z][A-Z0-9_]+$/.test(key))) {
          const dependency = keys.includes('CELLXGENE_CENSUS_PACKAGE_INSTALLED')
          add(config.name, { category: dependency ? 'optional-dependency' : 'credentials', state: 'configure', evidence,
            reason: dependency ? 'CELLxGENE requires cellxgene_census and tiledbsoma, then its package-installed flag; the flag alone is not an installation.' : 'The installed ToolUniverse loader omits this tool unless all required service credentials are configured.',
            requiredEnvironment: [keys as string[]], ...(dependency ? { packages: ['cellxgene_census', 'tiledbsoma'] } : {}) })
        } else if (config.type === 'AgenticTool') {
          add(config.name, { category: 'credentials', state: 'configure', evidence: [...evidence, await sourceEvidence(root, 'agentic_tool.py')],
            reason: 'AgenticTool is omitted until at least one supported model service is configured.',
            requiredEnvironment: [['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_ENDPOINT'], ['OPENAI_API_KEY'], ['OPENROUTER_API_KEY'], ['GEMINI_API_KEY'], ['VLLM_SERVER_URL']] })
        }
      }
    }
    for (const entry of entries) {
      if (rules.has(entry.name)) continue
      const path = entry.locator?.definition_file ?? ''
      if (/^src\/tooluniverse\/data\/remote_tools\/[^/]+\.json$/.test(path)) {
        const connected = await tuConnectedExposure({ ...identity, revision: pin[0] }, root, entry.name)
        if (connected !== undefined) {
          add(entry.name, { category: 'name-mismatch', state: 'failed', expectedName: connected.exposedName, evidence: connected.evidence,
            reason: 'The original tu connect configuration preserves this reviewed scientific service under its explicit namespace.' })
          continue
        }
        add(entry.name, { category: 'separate-service', state: 'configure', evidence: [path, await sourceEvidence(root, 'remote_runtime.py')],
          ...(reviewedTuConnectedTool({ ...identity, revision: pin[0] }, entry.name) === undefined ? {} : { requiredEnvironment: [[TU_CONNECTED_SOURCE.environment]] }),
          reason: 'This definition belongs to a separately deployed ToolUniverse remote service; installing the main stdio package does not deploy or connect that service.' })
      } else if (/^src\/tooluniverse\/data\/broken_apis\/[^/]+\.json$/.test(path)) {
        add(entry.name, { category: 'excluded-from-package', state: 'failed', evidence: [path, await sourceEvidence(root, 'default_config.py')],
          reason: 'The pinned Inventory definition is under broken_apis and is absent from the installed wheel data and default loader.' })
      }
    }
    return rules
  }
  const npmRoot = join(identity.providerPath, 'node_modules', identity.packageName!)
  if (repo === 'oath-md/oathmcp') {
    const evidence = await sourceEvidence(npmRoot, 'dist/server/build-tools.js')
    if (evidence !== 'dist/server/build-tools.js sha256:612bcda09c58dc64e20b131b5f17527c883bc4d8ac8a6a14b147082757558c71') throw new Error('Oath MCP installed mode selector differs from its reviewed artifact')
    add('calculate', { category: 'feature-configuration', state: 'configure', evidence: [evidence], requiredEnvironment: [['OATH_MCP_MODE']],
      reason: 'calculate is registered only with OATH_MCP_MODE=compact. The default full mode exposes calculate_<id> instead; compact mode replaces those direct tools, so use a separate server configuration when both interfaces are needed.' })
  } else if (repo === 'yeyuan98/biomcp-ts') {
    const evidence = [await sourceEvidence(npmRoot, 'dist/cli.js')]
    for (const entry of entries) {
      const key = ['analysis_r_deseq2', 'analysis_r_edger', 'analysis_r_limma', 'analysis_r_session_info'].includes(entry.name) ? 'ANALYSIS_R'
        : ['analysis_bam_summary', 'analysis_bam_view_region', 'analysis_bcf_summary', 'analysis_bcf_view_region', 'analysis_bed_op', 'analysis_biowasm_cli', 'analysis_biowasm_convert', 'analysis_biowasm_session_info'].includes(entry.name) ? 'ANALYSIS_BIOWASM' : undefined
      if (key) add(entry.name, { category: 'feature-configuration', state: 'configure', evidence, requiredEnvironment: [[key]], reason: `BioMCP registers this optional analysis group only when ${key}=1. The setting must also be present in the user's launch configuration.` })
    }
    add('db_query', { category: 'feature-configuration', state: 'configure', evidence, requiredEnvironment: [['DB_TYPE']], reason: 'db_query requires DB_TYPE and an actual SQLite/MySQL database configuration.' })
  } else if (repo === 'sidneybissoli/medical-terminologies-mcp') {
    const evidence = [await sourceEvidence(npmRoot, 'dist/index.js')]
    for (const name of ['map_snomed_to_icd10', 'snomed_concept', 'snomed_descriptions', 'snomed_ecl', 'snomed_hierarchy', 'snomed_search']) add(name, {
      category: 'feature-configuration', state: 'configure', evidence, requiredEnvironment: [['ENABLE_SNOMED_TOOLS', 'SNOMED_BASE_URL']],
      reason: 'SNOMED requires ENABLE_SNOMED_TOOLS=true and a working operator-provided Snowstorm instance; enabling the flag alone does not supply the service.' })
  } else if (repo === 'openags/paper-search-mcp') {
    const evidence = [await sourceEvidence(await pythonPackage(identity.providerPath, 'paper_search_mcp'), 'server.py')]
    for (const name of ['search_ieee', 'download_ieee', 'read_ieee_paper', 'search_acm']) {
      const key = name === 'search_acm' ? 'ACM_API_KEY' : 'IEEE_API_KEY'
      add(name, { category: 'credentials', state: 'configure', evidence, requiredEnvironment: [[`PAPER_SEARCH_MCP_${key}`], [key]], reason: 'The paper-search server registers this tool only after its publisher API key is configured.' })
    }
  } else if (repo === 'firecrawl/firecrawl-mcp-server') {
    add('firecrawl_search_feedback', { category: 'feature-configuration', state: 'configure', evidence: [await sourceEvidence(npmRoot, 'dist/index.js')], requiredEnvironment: [['FIRECRAWL_API_KEY'], ['FIRECRAWL_API_URL']], reason: 'Search feedback is omitted in local keyless mode or when FIRECRAWL_NO_SEARCH_FEEDBACK/FIRECRAWL_DISABLE_SEARCH_FEEDBACK is enabled.' })
  } else if (repo === 'longevity-genie/biothings-mcp') {
    const root = await pythonPackage(identity.providerPath, 'biothings_mcp')
    for (const name of ['download_entrez_data', 'download_entrez_data_local']) add(name, { category: 'name-mismatch', state: 'failed', expectedName: `biothings_${name}`, evidence: [await sourceEvidence(root, 'server.py'), await sourceEvidence(root, 'download_api.py')], reason: 'DownloadTools registers the function with the default biothings_ prefix; the Inventory omitted that prefix.' })
  }
  return rules
}

/** Data: actual tools/list and reviewed source conditions. Algorithm: configuration findings never manufacture an exposed tool or a successful QA row. */
export function missingToolExposure(name: string, listed: readonly string[], rules: ReadonlyMap<string, ToolExposure>, env: NodeJS.ProcessEnv = process.env): ToolExposure | undefined {
  if (listed.includes(name)) return undefined
  const rule = rules.get(name)
  if (rule?.category === 'name-mismatch' && !listed.includes(rule.expectedName!)) return undefined
  if (rule?.category === 'credentials' && rule.requiredEnvironment?.some(alternative => alternative.every(key => Boolean(env[key])))) return undefined
  if (rule?.category === 'feature-configuration') {
    const keys = rule.requiredEnvironment?.flat() ?? []
    if (keys.includes('ANALYSIS_R') || keys.includes('ANALYSIS_BIOWASM')) {
      const value = env[keys[0]!]
      if (value && value !== '0' && value.toLowerCase() !== 'false') return undefined
    } else if (keys.includes('SNOMED_BASE_URL') && env.ENABLE_SNOMED_TOOLS === 'true' && env.SNOMED_BASE_URL) return undefined
    else if (keys.includes('TOGOMCP_ENABLE_KEGG') && /^(1|true|yes|on)$/i.test(env.TOGOMCP_ENABLE_KEGG?.trim() ?? '')) return undefined
    else if (keys.includes('DB_TYPE') && env.DB_TYPE) return undefined
    else if (keys.includes('OATH_MCP_MODE') && env.OATH_MCP_MODE === 'compact') return undefined
    else if (keys.includes('FIRECRAWL_API_KEY') && (env.FIRECRAWL_API_KEY || env.FIRECRAWL_API_URL)
      && ![env.FIRECRAWL_NO_SEARCH_FEEDBACK, env.FIRECRAWL_DISABLE_SEARCH_FEEDBACK].some(value => /^(1|true|yes|on)$/i.test(value ?? ''))) return undefined
  }
  return rule
}

/** 数据：原名称、真实 tools/list 和已核对规则；算法：仅在实际列表包含确切名称时承认映射成功。 */
export function exposedMcpToolName(name: string, listed: readonly string[], rules: ReadonlyMap<string, ToolExposure>): string | undefined {
  if (listed.includes(name)) return name
  const expected = rules.get(name)?.expectedName
  return expected !== undefined && listed.includes(expected) ? expected : undefined
}
