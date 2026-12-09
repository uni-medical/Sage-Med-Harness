import type { CatalogUnitEntry } from '../../catalog/entry-index.js'
import type { CatalogEntry } from '../../catalog/marketplace-types.js'

const repository = 'the-momentum/apple-health-mcp-server'
const repositoryUrl = `https://github.com/${repository}`

export const APPLE_HEALTH_MCP_SOURCE = {
  repository,
  packageName: 'apple-health-mcp-server',
  version: '0.1.0',
  revision: '638e05a2451a6fb6e5e619e9f49a3052e0e99985',
  manifestSha256: 'bfdddd38e5c7f4d935d61cb26019b555d9cdcb840da9756a03c355f479a16fd5',
  mainSha256: 'b7b3b4dd731be6713290b6c92667b693710f9df74c74ea4596dd6d83e3d79b74',
  routerSha256: '0e1637fa301b2e70189f1d8c72b05dee7bd1c3f0918bf2d7be945dc21c2ba2f1',
} as const

export const APPLE_HEALTH_CLICKHOUSE = {
  revision: '3c6bf3aba687c8d02284ab8eae41b6a1e74289c9',
  manifestSha256: 'a01b355cbca4f1f756f9bf0f191b262dea4ee967dc5b9ff1549eec2ae496b9e6',
  selector: 'mcp-clickhouse-3c6bf3ab',
  serverName: 'apple-health-clickhouse',
  sourceEvidence: {
    'app/mcp/v1/mcp.py': '350e59ba4728ca81be2837e05f98068044ffcb7a1c1f26fb2844b3ea6022fe2d',
    'app/mcp/v1/tools/ch_reader.py': 'bb999c6835872df83bf71c586ae8280b3fb25902cee5a6abdbfd766ed63d9b00',
    'app/services/health/clickhouse.py': 'adf561f178683ef0961c0eb53468fe375e10f527838c196695cddff6643a83d1',
    'app/services/ch_client.py': 'da64285456eba3a3600eb55029bdebe61bb2512084242db978c514f3715d124a',
  },
} as const

export const APPLE_HEALTH_DUCKDB = {
  selector: 'mcp-duckdb-638e05a2',
  serverName: 'apple-health-duckdb',
  specifier: `github:${repository}?path=.&bin=duckdb_reader_router#${APPLE_HEALTH_MCP_SOURCE.revision}`,
  module: 'app.mcp.v1.tools.duckdb_reader',
  object: 'duckdb_reader_router',
  sourceIntegrity: 'sha256:a634b0f42ea7d8df654395971bb434e1546aaf167946d42cdf5f02067f0eddac',
  installedSourceIntegrity: 'sha256:fc6e65a00aadbc653a9b51c2721ddbdd476fbc286433db4898faf1e333b32e52',
  queryPath: 'app/services/health/duckdb_queries.py',
  originalQuerySha256: '7cd6a01a3f0bc9d627ded29770d7a863f152c2d34ebb6b7dd2f8dde57577f126',
  reviewedQuerySha256: 'bfa69c393daf3f5a3cf0c91f496e50a35e60cb3cc108da3ef22655cb418e5ce5',
} as const

export const APPLE_HEALTH_ELASTICSEARCH = {
  selector: 'mcp-elasticsearch-638e05a2',
  serverName: 'apple-health-elasticsearch',
  specifier: `github:${repository}?path=.&bin=es_reader_router#${APPLE_HEALTH_MCP_SOURCE.revision}`,
  module: 'app.mcp.v1.tools.es_reader',
  object: 'es_reader_router',
  sourceIntegrity: 'sha256:b184bedf1e5a22a00ce9d61e0aba57ab3320b354995e12d8d460d1088160052a',
} as const

const clickHouseTools = new Set([
  'get_health_summary_ch', 'get_statistics_by_type_ch', 'get_trend_data_ch', 'search_health_records_ch', 'search_values_ch',
])
const xmlTools = new Set(['get_xml_by_type', 'get_xml_structure', 'search_xml_content'])
const duckDbTools = new Set([
  'get_health_summary_duckdb', 'get_statistics_by_type_duckdb', 'get_trend_data_duckdb',
  'search_health_records_duckdb', 'search_values_duckdb',
])
const elasticsearchTools = new Set([
  'get_health_summary_es', 'get_statistics_by_type_es', 'get_trend_data_es',
  'search_health_records_es', 'search_values_es',
])
const historicalComponentIds = new Set(['pypi', 'python'].map(kind => `${repository}:mcp:${kind}:${APPLE_HEALTH_MCP_SOURCE.packageName}`))

export const APPLE_HEALTH_CLICKHOUSE_TARGET = `github:${repository}?mcp=${APPLE_HEALTH_CLICKHOUSE.selector}`
const appleHealthXmlTarget = `github:${repository}?mcp=mcp-xml-638e05a2`

export function isAppleHealthClickHouseTool(name: string | undefined): boolean {
  return name !== undefined && clickHouseTools.has(name)
}

/** The Tool and backend Git blobs match across the two revisions. Keep the
 * inventory identity and explicitly select the revision that mounts the router. */
export function appleHealthClickHouseInstall(entry: CatalogUnitEntry): CatalogUnitEntry['install'] {
  if (entry.type !== 'mcp' || entry.install === undefined || entry.provider !== `mcp:${repository}`
    || entry.source.repository.toLowerCase() !== repositoryUrl || entry.source.revision !== APPLE_HEALTH_MCP_SOURCE.revision
    || !historicalComponentIds.has(entry.componentId)
    || !isAppleHealthClickHouseTool(entry.sourceName)) return undefined
  const installability = entry.install.verification === 'runtime-tested' && !entry.install.requiresAllowUnreviewed ? 'ready' : 'configure'
  return { ...entry.install, source: APPLE_HEALTH_CLICKHOUSE_TARGET, serverName: APPLE_HEALTH_CLICKHOUSE.serverName, installability }
}

export function isAppleHealthClickHouseDistribution(target: CatalogEntry): boolean {
  return target.type === 'mcp' && target.id === APPLE_HEALTH_CLICKHOUSE_TARGET
    && target.providerRef === `mcp:${repository}`
    && target.source.repository.toLowerCase() === repositoryUrl && target.source.revision === APPLE_HEALTH_CLICKHOUSE.revision
    && target.install.specifier === `github:${repository}#${APPLE_HEALTH_CLICKHOUSE.revision}`
    && target.install.serverName === APPLE_HEALTH_CLICKHOUSE.serverName
}

export function isAppleHealthXmlDistribution(target: CatalogEntry): boolean {
  return target.type === 'mcp' && target.id === appleHealthXmlTarget
    && target.providerRef === `mcp:${repository}`
    && target.source.repository.toLowerCase() === repositoryUrl && target.source.revision === APPLE_HEALTH_MCP_SOURCE.revision
    && target.install.specifier === `github:${repository}?path=.#${APPLE_HEALTH_MCP_SOURCE.revision}`
    && target.install.serverName === 'apple-health-xml'
    && target.install.pythonModule === 'app.mcp.v1.tools.xml_reader' && target.install.pythonObject === 'xml_reader_router'
}

export function isAppleHealthDuckDbDistribution(target: CatalogEntry): boolean {
  const distribution = APPLE_HEALTH_DUCKDB
  return target.type === 'mcp' && target.id === `github:${repository}?mcp=${distribution.selector}`
    && target.providerRef === `mcp:${repository}` && target.source.repository.toLowerCase() === repositoryUrl
    && target.source.revision === APPLE_HEALTH_MCP_SOURCE.revision && target.install.specifier === distribution.specifier
    && target.install.serverName === distribution.serverName && target.install.sourceIntegrity === distribution.sourceIntegrity
    && target.install.pythonModule === distribution.module && target.install.pythonObject === distribution.object
}

export function isAppleHealthElasticsearchDistribution(target: CatalogEntry): boolean {
  const distribution = APPLE_HEALTH_ELASTICSEARCH
  return target.type === 'mcp' && target.id === `github:${repository}?mcp=${distribution.selector}`
    && target.providerRef === `mcp:${repository}` && target.source.repository.toLowerCase() === repositoryUrl
    && target.source.revision === APPLE_HEALTH_MCP_SOURCE.revision && target.install.specifier === distribution.specifier
    && target.install.serverName === distribution.serverName && target.install.sourceIntegrity === distribution.sourceIntegrity
    && target.install.pythonModule === distribution.module && target.install.pythonObject === distribution.object
}

/** Bind only recognized tools from the matching inventory component to their isolated router. */
export function appleHealthCatalogTarget(repositoryName: string, revision: string, componentId: string,
  tool: string, targets: readonly CatalogEntry[]): CatalogEntry | undefined {
  if (repositoryName.toLowerCase() !== repository || revision !== APPLE_HEALTH_MCP_SOURCE.revision
    || !historicalComponentIds.has(componentId)) return undefined
  const matchesRouter = xmlTools.has(tool) ? isAppleHealthXmlDistribution
    : duckDbTools.has(tool) ? isAppleHealthDuckDbDistribution
    : elasticsearchTools.has(tool) ? isAppleHealthElasticsearchDistribution
    : clickHouseTools.has(tool) ? isAppleHealthClickHouseDistribution : undefined
  return matchesRouter === undefined ? undefined : targets.find(target => matchesRouter(target) && target.verification.runtimeToolNames?.includes(tool))
}

/** The pinned ClickHouse route needs chdb-core, which ships Linux and macOS wheels. */
export function appleHealthClickHousePlatformProblem(platform: string): string | undefined {
  if (!/^win32(?:-|$)/.test(platform)) return undefined
  return 'native-windows-missing-dependency-artifact: Apple Health ClickHouse requires chdb-core 26.11.1. This release has Linux and macOS wheels. On a Windows host, use the same pinned Entry in a Linux environment such as WSL2.'
}
