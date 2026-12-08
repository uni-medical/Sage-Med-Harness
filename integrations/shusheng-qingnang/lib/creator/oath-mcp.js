export const oathModeEnv = 'OATH_MCP_MODE'
export const oathCompactRevision = 'oath-mcp-reviewed-compact'

const compactTools = new Set(['calculate', 'calculate_panel', 'describe_calculator', 'find_calculator'])

function isReviewedOathPlan(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.requestedSource === 'github:OATH-md/OathMCP?mcp=mcp-adf2d0e7d714'
    && plan.resolvedSource === 'npm:@oath-md/oath-mcp@0.2.1?bin=oath-mcp'
    && d?.providerKind === 'npm' && d.transport === 'stdio' && d.packageName === '@oath-md/oath-mcp'
    && d.version === '0.2.1' && d.bin === 'oath-mcp' && d.binEntrypoint === 'dist/server/stdio.js'
    && d.integrity === 'sha512-LDg1bs+G45oxsko5Kk7OnNbosnHd4kF3wL7yyjVaAhyirvKBytLR+Wor986awyXSoUFFaYSpf5mauGJ+p8kHCw=='
    && d.lockFileSha256 === 'sha256:6f390f3638f16bea636ceddde7c0a7230821e75440e1db7f14fe230bffc17241'
    && Array.isArray(d.args) && d.args.length === 0 && compactTools.has(d.expectedTool)
}

export function isOathCompactPlan(plan) {
  return isReviewedOathPlan(plan) && plan.details.serverName === 'oath-compact'
}

export function isLegacyOathPlan(plan) {
  return isReviewedOathPlan(plan) && plan.details.serverName === 'oath-adf2d0e7'
    && JSON.stringify(plan.details.envRefs) === '["OATH_MCP_MODE"]'
    && JSON.stringify(plan.details.requiredEnvRefs) === '["OATH_MCP_MODE"]'
}
