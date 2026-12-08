/** Match the installed wheel and its tool discovery for a reviewed stdio route. */
export function matchesPypiMcpProvider(plan, receipt, expectedTools, {discoveryDeferred = false} = {}) {
  const d = plan.details
  const discovered = receipt.tools
  const matchesDiscovery = Array.isArray(discovered) && (discoveryDeferred && discovered.length === 0
    || discovered.length === expectedTools.size && new Set(discovered).size === expectedTools.size
      && discovered.every(name => expectedTools.has(name)))
  return receipt.kind === 'pypi-mcp' && receipt.schemaVersion === 1
    && receipt.packageName === d.packageName && receipt.version === d.version
    && receipt.entrypoint === d.entrypoint && receipt.integrity === d.integrity
    && JSON.stringify(receipt.pythonRequirements) === JSON.stringify(d.pythonRequirements) && matchesDiscovery
}
