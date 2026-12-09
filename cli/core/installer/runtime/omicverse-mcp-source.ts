// LOCKED: false
import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import type { CatalogUnitEntry } from '../../catalog/entry-index.js'
import type { InstallPlan, InstallPlanDetails } from '../engine/types.js'

export const OMICVERSE_REGISTRY = {
  repository: 'https://github.com/omicverse/omicverse',
  revision: 'b4e7938e7c0e99925206f158749093c130f7cac0',
  cliRevision: 'f23beefa76f633bbc41f77bb493b810ffb960208',
  cliTarget: 'github:omicverse/omicverse?cli=omicverse-mcp',
  cliSpecifier: 'pypi:omicverse@2.3.1?kind=cli&entrypoint=omicverse-mcp',
  target: 'github:omicverse/omicverse?mcp=mcp-registry',
  specifier: 'pypi:omicverse@2.3.1?entrypoint=omicverse-mcp',
  packageName: 'omicverse',
  version: '2.3.1',
  entrypoint: 'omicverse-mcp',
  serverName: 'omicverse-registry',
  integrity: 'sha256:e1e456c0a8a5c4ea0b257243fa660b8594913492a1efe232e3078640f597e1a9',
  tools: ['ov.describe_tool', 'ov.list_tools', 'ov.search_tools'],
} as const

export function isOmicverseMcpArtifact(details: Pick<InstallPlanDetails, 'packageName' | 'version' | 'entrypoint' | 'integrity'>): boolean {
  const pin = OMICVERSE_REGISTRY
  return details.packageName === pin.packageName && details.version === pin.version
    && details.entrypoint === pin.entrypoint && details.integrity === pin.integrity
}

export function isOmicverseRegistryTool(name: string | undefined): boolean {
  return OMICVERSE_REGISTRY.tools.some(tool => tool === name)
}

export function isOmicverseRegistryDistribution(entry: CatalogEntry): boolean {
  const pin = OMICVERSE_REGISTRY
  return entry.type === 'mcp' && entry.id === pin.target && entry.source.repository === pin.repository
    && entry.source.revision === pin.revision && entry.install.specifier === pin.specifier
    && entry.install.serverName === pin.serverName && entry.install.integrities?.['linux-x64'] === pin.integrity
    && (entry.install.args?.length ?? 0) === 0
}

export function isOmicverseRegistryEntry(entry: CatalogUnitEntry): boolean {
  const pin = OMICVERSE_REGISTRY
  return entry.type === 'mcp' && entry.source.repository === pin.repository && entry.source.revision === pin.revision
    && entry.install?.source === pin.target && isOmicverseRegistryTool(entry.sourceName)
}

export function isOmicverseRegistryPlan(plan: InstallPlan): boolean {
  const pin = OMICVERSE_REGISTRY
  const details = plan.details
  const pinnedTarget = plan.requestedSource === pin.target || plan.requestedSource === `${pin.target}#${pin.revision}`
  return plan.type === 'mcp' && plan.verification === 'catalog-reviewed' && !plan.requiresAllowUnreviewed
    && plan.revision === pin.revision && pinnedTarget && plan.resolvedSource === pin.specifier
    && details.providerKind === 'pypi' && details.transport === 'stdio' && details.serverName === pin.serverName
    && (details.args?.length ?? 0) === 0 && isOmicverseMcpArtifact(details)
}

/** Reuse the wheel's stdio server and limit its callable surface to registry queries. */
export function omicverseRegistryLaunch(command: string, plan: InstallPlan) {
  if (!isOmicverseRegistryPlan(plan)) return undefined
  const script = `import contextlib
import sys

with contextlib.redirect_stdout(sys.stderr):
    from omicverse.mcp.server import RegistryMcpServer

    registry_tools = ${JSON.stringify(OMICVERSE_REGISTRY.tools)}

    class RegistryQueries(RegistryMcpServer):
        def list_tools(self):
            return [tool for tool in super().list_tools() if tool['name'] in registry_tools]

        async def call_tool_async(self, name, arguments):
            if name not in registry_tools:
                raise ValueError('Tool is outside the OmicVerse registry-query selection')
            return await super().call_tool_async(name, arguments)

    server = RegistryQueries(phase='P0')

server.run_stdio()`
  return { command, args: ['-B', '-I', '-X', 'utf8', '-c', script] }
}
