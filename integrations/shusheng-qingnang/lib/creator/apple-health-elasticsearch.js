const repository = 'the-momentum/apple-health-mcp-server'
const commit = '638e05a2451a6fb6e5e619e9f49a3052e0e99985'
const defaultSource = `github:${repository}#${commit}`
const tools = new Set([
  'get_health_summary_es', 'get_statistics_by_type_es', 'get_trend_data_es',
  'search_health_records_es', 'search_values_es',
])
export const appleHealthElasticsearchRevision = 'apple-health-elasticsearch-standalone'

function isElasticsearchToolPlan(plan) {
  return plan?.type === 'mcp' && plan.revision === commit
    && plan.details?.repository === `https://github.com/${repository}`
    && tools.has(plan.details.expectedTool)
}

export function isLegacyAppleHealthElasticsearchPlan(plan) {
  return isElasticsearchToolPlan(plan) && plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true
    && plan.resolvedSource === defaultSource && plan.details.providerKind === 'github-pypi'
    && JSON.stringify(plan.details.requiredEnvRefs) === '["DUCKDB_FILENAME"]'
}

export function isReviewedAppleHealthElasticsearchPlan(plan) {
  return isElasticsearchToolPlan(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.resolvedSource === `github:${repository}?path=.&bin=es_reader_router#${commit}`
    && plan.details.providerKind === 'github-python' && plan.details.serverName === 'apple-health-elasticsearch'
    && plan.details.pythonModule === 'app.mcp.v1.tools.es_reader' && plan.details.pythonObject === 'es_reader_router'
    && plan.details.sourceIntegrity === 'sha256:b184bedf1e5a22a00ce9d61e0aba57ab3320b354995e12d8d460d1088160052a'
    && JSON.stringify(plan.details.envRefs) === '["ES_HOST","ES_INDEX","ES_PASSWORD","ES_PORT","ES_USER"]'
    && JSON.stringify(plan.details.requiredEnvRefs) === '[]'
}
