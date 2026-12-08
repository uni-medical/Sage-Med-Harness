import { isAbsolute, join } from 'node:path'

export const toolUniverseOxoRevision = 'tooluniverse-oxo-config'
export const toolUniverseOxoConfigSha256 = '1be31c33695476373624be6aec0fb4670feb0c0d8789d1b13446bd0b0c610de2'
export const toolUniverseOxoTools = new Set(['OxO_get_ontology_mappings', 'OxO_search_ontology_mappings'])
const source = 'pypi:tooluniverse@1.5.1?entrypoint=tooluniverse'
const catalogTarget = 'github:mims-harvard/ToolUniverse?mcp=mcp-7d627abe7545'
const integrity = 'sha256:c3879d3c304616045bfbaa2557abcc60897166bfa44f907881debf68152bcc18'
const revision = '80b9a9331bdb336319c7c69f365e892aec342691'

function isToolUniverseOxoSelection(plan) {
  const details = plan?.details
  return plan?.type === 'mcp' && plan.resolvedSource === source && [source, catalogTarget].includes(plan.requestedSource)
    && details?.providerKind === 'pypi' && details.packageName === 'tooluniverse'
    && details.version === '1.5.1' && details.integrity === integrity
    && ['tooluniverse','tooluniverse-smcp-stdio'].includes(details.entrypoint)
    && details.selectionAdapter === 'tooluniverse-structured-config-v1'
    && details.launchEntrypoint === 'tooluniverse-smcp-stdio' && details.transport === 'stdio'
    && toolUniverseOxoTools.has(details.selectedTool) && details.expectedTool === details.selectedTool
    && (details.catalogMcpTool === undefined || details.catalogMcpTool === details.selectedTool)
}

export function isLegacyToolUniverseOxoPlan(plan) {
  return isToolUniverseOxoSelection(plan) && plan.verification === 'provider-metadata'
    && plan.requiresAllowUnreviewed === true && plan.details.serverName === 'tooluniverse-7d627abe'
    && JSON.stringify(plan.details.args) === JSON.stringify(['--tools-file', plan.details.selectionFile])
}

export function reviewedToolUniverseOxoConfig(plan) {
  if (!isToolUniverseOxoSelection(plan) || plan.verification !== 'catalog-reviewed' || plan.requiresAllowUnreviewed !== false
    || plan.revision !== revision || plan.details.serverName !== 'tooluniverse-oxo') return undefined
  const { runtimeDirectory, selectionFile, args } = plan.details
  if (typeof runtimeDirectory !== 'string' || !isAbsolute(runtimeDirectory)
    || selectionFile !== join(runtimeDirectory, 'selected-tools.txt')) return undefined
  const file = join(runtimeDirectory, 'oxo-tools.json')
  const expected = ['--tools-file', selectionFile, '--tool-config-files', `oxo:${file}`, '--no-search']
  return JSON.stringify(args) === JSON.stringify(expected) ? file : undefined
}
