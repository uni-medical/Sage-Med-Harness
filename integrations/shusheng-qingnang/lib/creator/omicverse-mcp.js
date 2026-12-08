import {matchesPypiMcpProvider} from './pypi-mcp-receipt.js'

const target = 'github:omicverse/omicverse?mcp=mcp-registry'
const specifier = 'pypi:omicverse@2.3.1?entrypoint=omicverse-mcp'
const revision = 'b4e7938e7c0e99925206f158749093c130f7cac0'
const integrity = 'sha256:e1e456c0a8a5c4ea0b257243fa660b8594913492a1efe232e3078640f597e1a9'
const tools = new Set(['ov.describe_tool', 'ov.list_tools', 'ov.search_tools'])

export function isOmicverseRegistryPlan(plan) {
  const d = plan?.details
  const pinnedTarget = plan?.requestedSource === target || plan?.requestedSource === `${target}#${revision}`
  return plan?.type === 'mcp' && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.revision === revision && pinnedTarget && plan.resolvedSource === specifier
    && d?.providerKind === 'pypi' && d.transport === 'stdio' && d.serverName === 'omicverse-registry'
    && d.packageName === 'omicverse' && d.version === '2.3.1' && d.entrypoint === 'omicverse-mcp' && d.integrity === integrity
    && Array.isArray(d.args) && d.args.length === 0
}

export function isOmicverseRegistryTool(plan, name) {
  return tools.has(name) && isOmicverseRegistryPlan(plan)
}

export function matchesOmicverseRegistryProvider(plan, receipt, options) {
  return isOmicverseRegistryPlan(plan) && matchesPypiMcpProvider(plan, receipt, tools, options)
}
