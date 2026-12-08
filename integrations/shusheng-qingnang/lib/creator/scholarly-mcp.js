const repository = 'aringadre76/mcp-for-research'
const revision = 'ef88bce06931512cb4aa4a63739c53b2b0db1e56'
const packageName = 'scholarly-research-mcp'
const target = `github:${repository}?mcp=mcp-scholarly-source`
const tools = new Set(['citation_manager','paper_analysis','research_preferences','research_search','web_research'])
export const scholarlyStdioBuild = 'scholarly-locked-stdio-v1'

export function isReviewedScholarlyPlan(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.revision === revision && plan.resolvedSource === `github:${repository}#${revision}`
    && d?.providerKind === 'github-npm' && d.transport === 'stdio' && d.repository === `https://github.com/${repository}`
    && d.sourceManifest === 'package.json' && d.sourceBuildPolicy === scholarlyStdioBuild && d.upstreamBinDeclared === true
    && d.packageName === packageName && d.version === '2.0.3' && d.bin === packageName
    && d.serverName === 'scholarly-research-source' && tools.has(d.expectedTool)
    && d.sourceEvidence?.['package.json'] === 'c74d76766f94ccab37c85890d3c1310068baef71ccf23b0496f2a63daf13c066'
    && d.sourceEvidence?.['package-lock.json'] === '54ec27499e5cf579b6c148366a3905fe2b9e19c2b95bd00ebb2bde38fdae644f'
}

export function matchesScholarlyMarketPlan(plan, selected, legacySpecifier) {
  return selected === target && legacySpecifier === `npm:${packageName}@2.0.3?bin=${packageName}` && isReviewedScholarlyPlan(plan)
}
