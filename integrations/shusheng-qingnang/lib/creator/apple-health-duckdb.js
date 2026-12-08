const repository = 'the-momentum/apple-health-mcp-server'
const commit = '638e05a2451a6fb6e5e619e9f49a3052e0e99985'
const defaultSource = `github:${repository}#${commit}`
const tools = new Set([
  'get_health_summary_duckdb', 'get_statistics_by_type_duckdb', 'get_trend_data_duckdb',
  'search_health_records_duckdb', 'search_values_duckdb',
])
export const appleHealthDuckDbRevision = 'apple-health-duckdb-standalone'
export const appleHealthDuckDbPreviousSource = defaultSource

function isDuckDbToolPlan(plan) {
  return plan?.type === 'mcp' && plan.revision === commit
    && plan.details?.repository === `https://github.com/${repository}`
    && tools.has(plan.details.expectedTool)
}

export function isLegacyAppleHealthDuckDbPlan(plan) {
  return isDuckDbToolPlan(plan) && plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true
    && plan.resolvedSource === defaultSource && plan.details.providerKind === 'github-pypi'
    && JSON.stringify(plan.details.requiredEnvRefs) === '["DUCKDB_FILENAME"]'
}

export function isReviewedAppleHealthDuckDbPlan(plan) {
  return isDuckDbToolPlan(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.resolvedSource === `github:${repository}?path=.&bin=duckdb_reader_router#${commit}`
    && plan.details.providerKind === 'github-python' && plan.details.serverName === 'apple-health-duckdb'
    && plan.details.pythonModule === 'app.mcp.v1.tools.duckdb_reader' && plan.details.pythonObject === 'duckdb_reader_router'
    && plan.details.sourceIntegrity === 'sha256:a634b0f42ea7d8df654395971bb434e1546aaf167946d42cdf5f02067f0eddac'
    && plan.details.installedSourceIntegrity === 'sha256:fc6e65a00aadbc653a9b51c2721ddbdd476fbc286433db4898faf1e333b32e52'
    && JSON.stringify(plan.details.envRefs) === '["DUCKDB_FILENAME"]' && JSON.stringify(plan.details.requiredEnvRefs) === '[]'
}
