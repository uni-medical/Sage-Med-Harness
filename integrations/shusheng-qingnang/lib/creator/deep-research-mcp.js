const repository = 'https://github.com/u14app/deep-research'
const revision = '4a211edd9face54d0786ecf73e69ce5257627e20'
const source = `github:u14app/deep-research#${revision}`
const target = 'github:u14app/deep-research?mcp=mcp-17838bae8c9c'
const distribution = `github:u14app/deep-research?bin=deep-research#${revision}`
const tools = new Set(['deep-research', 'generate-SERP-query', 'search-task', 'write-final-report', 'write-research-plan'])
export const deepResearchEndpointEnv = 'DEEP_RESEARCH_MCP_URL'
export const deepResearchLoopbackRevision = 'deep-research-loopback'

/** Also serialized into bundles that use the saved local endpoint. */
export function deepResearchLoopbackUrl(value) {
  const endpoint = typeof value === 'string' ? value.trim() : ''
  if (!/^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?\/api\/mcp$/.test(endpoint)) return undefined
  return URL.parse(endpoint)?.href
}

function hasDeepResearchSource(plan) {
  return plan?.type === 'mcp' && plan.revision === revision && plan.resolvedSource === source
    && plan.details?.repository === repository && plan.details.packageName === 'deep-research' && plan.details.version === '0.11.1'
    && plan.details.serverName === 'deep-research-17838bae' && tools.has(plan.details.expectedTool)
}

export function isDeepResearchLoopbackPlan(plan) {
  return hasDeepResearchSource(plan) && plan.details.providerKind === 'remote' && plan.details.transport === 'streamable-http'
    && plan.details.sourceEntrypointKind === deepResearchLoopbackRevision
    && JSON.stringify(plan.details.envRefs) === JSON.stringify([deepResearchEndpointEnv])
    && JSON.stringify(plan.details.requiredEnvRefs) === JSON.stringify([deepResearchEndpointEnv])
    && (plan.details.url === undefined || deepResearchLoopbackUrl(plan.details.url) === plan.details.url)
}

export function isLegacyDeepResearchPlan(plan) {
  return hasDeepResearchSource(plan) && plan.details.providerKind === 'github-npm' && plan.details.transport === 'http'
    && plan.details.sourceEntrypointKind === 'http-service-app' && JSON.stringify(plan.details.requiredArgs) === '["endpoint_url"]'
}

export function matchesDeepResearchMarketPlan(plan, installSource, marketTarget) {
  return isDeepResearchLoopbackPlan(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && installSource === target && (marketTarget === target || marketTarget === distribution)
}
