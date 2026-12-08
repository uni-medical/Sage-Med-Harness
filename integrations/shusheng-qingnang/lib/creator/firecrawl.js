const legacySpecifier = 'npm:firecrawl-mcp@3.25.2?bin=firecrawl-mcp'
const legacyIntegrity = 'sha512-Z0PWA9UD757p8w1ahAh6Fyqm28uDc8ng7OkTE3NE0x1F85vAeU4/MMmx1l+xtmDm8OSpybriMjNJZavca4ijfA=='
const reviewedSpecifier = 'npm:firecrawl-mcp@3.37.0?bin=firecrawl-mcp'
const reviewedIntegrity = 'sha512-1SVtn+sJnYKmqi8C0WmLOgiVn7UzXKQZwmnoIDGQr5/FW22eI9tHN9eWZLcc6YAtBUxcs7iGrxqbHcmCIcxS8Q=='
const tools = new Set(['firecrawl_search', 'firecrawl_research_search_papers', 'firecrawl_research_inspect_paper',
  'firecrawl_research_related_papers', 'firecrawl_research_read_paper', 'firecrawl_search_feedback'])

function matchesRelease(plan, specifier, version, integrity) {
  const d = plan?.details
  return plan?.type === 'mcp' && plan.resolvedSource === specifier
    && d?.providerKind === 'npm' && d.transport === 'stdio' && d.packageName === 'firecrawl-mcp' && d.bin === d.packageName
    && d.version === version && d.integrity === integrity && tools.has(d.expectedTool ?? d.selectedTool)
}

export function isLegacyFirecrawlPlan(plan) {
  return matchesRelease(plan, legacySpecifier, '3.25.2', legacyIntegrity) && plan.details.lockFileSha256 === undefined
}

export function isReviewedFirecrawlPlan(plan) {
  if (!matchesRelease(plan, reviewedSpecifier, '3.37.0', reviewedIntegrity)) return false
  const d = plan.details
  const required = (d.expectedTool ?? d.selectedTool) === 'firecrawl_search' ? [] : ['FIRECRAWL_API_URL']
  return plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false && d.serverName === 'firecrawl-search'
    && d.binEntrypoint === 'dist/index.js' && d.lockFileSha256 === 'sha256:52b9f3d030574854135984324098592917a1a358dac02563bff9d68083cb0cb6'
    && JSON.stringify(d.requiredEnvRefs) === JSON.stringify(required)
}

export function matchesFirecrawlMarketPlan(plan, selected, specifier) {
  return selected === 'github:firecrawl/firecrawl-mcp-server?mcp=mcp-search'
    && specifier === legacySpecifier && isReviewedFirecrawlPlan(plan)
}
