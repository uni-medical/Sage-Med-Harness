const repository = 'the-momentum/apple-health-mcp-server'
const commit = '3c6bf3aba687c8d02284ab8eae41b6a1e74289c9'
const source = `github:${repository}#${commit}`
const policy = 'apple-health-clickhouse-bound-queries-2c555d1c976dc09d439eebc5c3cc79cb43f5ca163b9556abb8d897f2bb774d96'
const tools = new Set([
  'get_health_summary_ch', 'get_statistics_by_type_ch', 'get_trend_data_ch',
  'search_health_records_ch', 'search_values_ch',
])
export const appleHealthClickHouseRevision = 'apple-health-clickhouse-local-query'
export const appleHealthClickHouseAdaptedFiles = [
  ['app/services/health/clickhouse.py', '74de4d9559522d5c4674e45d44967896be5052d2c69b0ed3955f98bc69c658c5'],
  ['app/mcp/v1/mcp.py', 'bc7af25b269fead8969fb22923e876bdd59ef055484c309fb708b08230190d36'],
]

export function isAppleHealthClickHousePlan(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && plan.revision === commit && plan.resolvedSource === source
    && d?.repository === `https://github.com/${repository}` && d.providerKind === 'github-pypi'
    && d.packageName === 'apple-health-mcp-server' && d.version === '0.1.0' && d.entrypoint === 'start'
    && d.serverName === 'apple-health-clickhouse' && d.transport === 'stdio' && tools.has(d.expectedTool)
    && JSON.stringify(d.envRefs) === '["CH_DIRNAME"]'
}

export function isLegacyAppleHealthClickHousePlan(plan) {
  return isAppleHealthClickHousePlan(plan) && plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true
    && plan.details.sourceBuildPolicy === undefined && JSON.stringify(plan.details.requiredEnvRefs) === '["CH_DIRNAME"]'
}

export function isReviewedAppleHealthClickHousePlan(plan) {
  return isAppleHealthClickHousePlan(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.details.sourceBuildPolicy === policy && JSON.stringify(plan.details.requiredEnvRefs) === '[]'
}

export function matchesAppleHealthClickHouseDiscovery(plan, names) {
  // Preparation can stop after installing the provider. The DSH connection
  // then discovers the selected tool before registration.
  return Array.isArray(names) && (names.length === 0 || names.includes(plan.details.expectedTool))
}
