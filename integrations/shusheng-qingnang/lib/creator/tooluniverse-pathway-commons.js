import {createHash} from 'node:crypto'
import {isAbsolute,join} from 'node:path'

export const pathwayCommonsPreparationRevision = 'tooluniverse-pathway-commons'
export const pathwayCommonsTarget = 'github:mims-harvard/tooluniverse?mcp=mcp-pathway-commons'
const archivedTarget = 'github:mims-harvard/ToolUniverse?mcp=mcp-7d627abe7545'
const legacySpecifier = 'pypi:tooluniverse@1.5.1?entrypoint=tooluniverse'
const specifier = 'pypi:tooluniverse@1.5.1?entrypoint=tooluniverse-smcp-stdio'
const revision = '80b9a9331bdb336319c7c69f365e892aec342691'
const integrity = 'sha256:c3879d3c304616045bfbaa2557abcc60897166bfa44f907881debf68152bcc18'
const launchSha256 = 'af47433ebbde2a8b8c79630dcda080ca11a1aee4cf6441787516441937efa847'
export const pathwayCommonsModuleSha256 = '8457488f3d48dd4ddf2aec0980312398fdeb503114a79a0c74b695728e0d5117'
export const pathwayCommonsTools = new Set(['pc_get_interactions','pc_search_pathways'])

function matchesArtifact(plan) {
  const d = plan?.details
  return plan?.type==='mcp' && d?.providerKind==='pypi' && d.transport==='stdio'
    && d.packageName==='tooluniverse' && d.version==='1.5.1' && d.integrity===integrity
}

export function isReviewedPathwayCommonsPlan(plan) {
  if(!matchesArtifact(plan))return false
  const d=plan.details
  return plan.verification==='catalog-reviewed' && plan.requiresAllowUnreviewed===false
    && [pathwayCommonsTarget,pathwayCommonsTarget+'#'+revision].includes(plan.requestedSource)
    && plan.resolvedSource===specifier && plan.revision===revision && d.entrypoint==='tooluniverse-smcp-stdio'
    && d.serverName==='tooluniverse-pathway-commons' && d.selectionAdapter===undefined
    && JSON.stringify(d.pythonRequirements)==='["mcp==1.30.0"]' && Array.isArray(d.args) && d.args.length===0
    && pathwayCommonsTools.has(d.expectedTool) && (d.catalogMcpTool??d.expectedTool)===d.expectedTool
}

export function isLegacyPathwayCommonsPlan(plan) {
  if(!matchesArtifact(plan))return false
  const d=plan.details
  return plan.verification==='provider-metadata' && plan.requiresAllowUnreviewed===true
    && [legacySpecifier,archivedTarget].includes(plan.requestedSource) && plan.resolvedSource===legacySpecifier
    && d.entrypoint==='tooluniverse' && d.serverName==='tooluniverse-7d627abe'
    && d.selectionAdapter==='tooluniverse-structured-config-v1' && d.launchEntrypoint==='tooluniverse-smcp-stdio'
    && pathwayCommonsTools.has(d.selectedTool) && d.selectedTool===d.expectedTool
    && typeof d.runtimeDirectory==='string' && isAbsolute(d.runtimeDirectory)
    && d.selectionFile===join(d.runtimeDirectory,'selected-tools.txt')
    && JSON.stringify(d.args)===JSON.stringify(['--tools-file',d.selectionFile])
}

export function matchesPathwayCommonsMarketPlan(plan, selectedSource, archivedSource, name) {
  return archivedSource===legacySpecifier && selectedSource===pathwayCommonsTarget
    && isReviewedPathwayCommonsPlan(plan) && plan.details.expectedTool===name
}

export function matchesPathwayCommonsLaunch(args) {
  return Array.isArray(args) && args.length===6 && args[0]==='-B' && args[1]==='-I' && args[2]==='-X'
    && args[3]==='utf8' && args[4]==='-c' && typeof args[5]==='string'
    && createHash('sha256').update(args[5]).digest('hex')===launchSha256
}
