const repository = 'dbcls/togomcp'
const revision = '29ec6f8c0101259dd58047cd473f1d3674f81142'
const source = `github:${repository}#${revision}`
const keggTools = new Set(['conv', 'find', 'get_entry', 'link', 'pathway_cycles', 'pathway_graph', 'pathway_neighborhood', 'pathway_paths'])

export const togoKeggRevision = 'togo-kegg-reviewed-opt-in'
export const togoKeggOptIn = 'TOGOMCP_ENABLE_KEGG'

function matchesTogoKeggLaunch(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && plan.revision === revision && plan.resolvedSource === source
    && d?.repository === `https://github.com/${repository}` && d.providerKind === 'github-pypi'
    && d.packageName === 'togo-mcp' && d.version === '2.20.0' && d.entrypoint === 'togo-mcp-local'
    && d.sourceManifest === 'pyproject.toml' && d.sourceEvidence?.['pyproject.toml'] === 'cebf6e02439318417c7cbbebdc970e74e4769ea2cb10eb793672cb3eb9bfdf5f'
    && d.serverName === 'togo-mcp-kegg' && d.transport === 'stdio' && d.mcpToolOptInEnv === togoKeggOptIn
    && typeof d.expectedTool === 'string' && d.expectedTool.startsWith('kegg_') && keggTools.has(d.expectedTool.slice(5))
    && JSON.stringify(d.envRefs) === '["TOGOMCP_ENABLE_KEGG"]'
    && JSON.stringify(d.requiredEnvRefs) === '["TOGOMCP_ENABLE_KEGG"]'
}

export function isLegacyTogoKeggPlan(plan) {
  return matchesTogoKeggLaunch(plan) && plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true
}

export function isReviewedTogoKeggPlan(plan) {
  return matchesTogoKeggLaunch(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
}

export function validTogoKeggOptIn(value) {
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}
