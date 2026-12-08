import {createHash} from 'node:crypto'

const target = 'github:awbx/fhir-dsl?mcp=fhir-dsl-stdio'
const specifier = 'npm:@fhir-dsl/cli@1.2.2?bin=fhir-gen'
const revision = '4a485ddcd83aadc04153196efd7f9f91705105d2'
const discovery = '8ba22e259e1c7d92592754d8e4d205cc02e43cad'
const archivedSource = 'github:awbx/fhir-dsl?path=packages%2Fmcp'
const archivedTarget = 'github:awbx/fhir-dsl?mcp=mcp-9d827606349c'
const integrity = 'sha512-amGrm2ABya5i8fTkDHX2k23UT7SvV8mp4s/2W6nDqQQHjt7fQSSyufPXAPNtq9RicMRu107nCL6psoKhTfSTAg=='
const lockSha256 = 'sha256:750bfce00642f8ec2bc70d2e9b7e568257e16eb005763d299134092a18757a23'
const launcherSha256 = 'c8ab28578ed0261f59ebe8694b36fe70096fe186fb6e20e51e1fd9bebf68e13c'
const tools = new Set(['fhir.capabilities', 'fhir.history', 'fhir.operation', 'fhir.read', 'fhir.search', 'fhir.vread'])

export const fhirDslStdioRevision = 'fhir-dsl-stdio-v1'
export const fhirDslResourceTypesEnv = 'FHIR_RESOURCE_TYPES'
export const fhirDslLibrarySha256 = 'ff2970863d06fac4a6bfea506c4eb4af6a76515cabb17e6a4962c60b89d7de20'
export const fhirDslCliSha256 = '27833d1b84f395f862bc1a003fa08bc7cc1ab9dbcb35ffea78a4c46bae5c50b4'
const endpointEnv = 'FHIR_SERVER_URL'
const refs = JSON.stringify([fhirDslResourceTypesEnv, endpointEnv])

export function isReviewedFhirDslPlan(plan) {
  const d = plan?.details
  const pinnedTarget = [target, target + '#' + revision].includes(plan?.requestedSource)
  return plan?.type === 'mcp' && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && pinnedTarget && plan.resolvedSource === specifier && plan.revision === revision
    && d?.providerKind === 'npm' && d.transport === 'stdio' && d.serverName === 'fhir-dsl'
    && d.packageName === '@fhir-dsl/cli' && d.version === '1.2.2' && d.bin === 'fhir-gen' && d.binEntrypoint === 'dist/index.js'
    && d.integrity === integrity && d.lockFileSha256 === lockSha256 && Array.isArray(d.args) && d.args.length === 0
    && JSON.stringify(d.envRefs) === refs && JSON.stringify(d.requiredEnvRefs) === refs
    && tools.has(d.expectedTool) && (d.selectedTool ?? d.expectedTool) === d.expectedTool
    && (d.catalogMcpTool ?? d.expectedTool) === d.expectedTool
}

export function isLegacyFhirDslPlan(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true
    && plan.requestedSource === archivedTarget && plan.resolvedSource === archivedSource + '#' + discovery && plan.revision === discovery
    && d?.providerKind === 'github-npm' && d.transport === 'stdio' && d.sourceEntrypointKind === 'library'
    && d.packageName === '@fhir-dsl/mcp' && d.version === '1.2.2' && d.subpath === 'packages/mcp'
    && d.requiredArgs?.length === 1 && d.requiredArgs[0] === 'mcp_server_entrypoint' && tools.has(d.expectedTool)
}

export function matchesFhirDslMarketPlan(plan, selectedTarget, archived, tool) {
  return archived === archivedSource + '&bin=mcp#' + discovery && selectedTarget === target
    && isReviewedFhirDslPlan(plan) && plan.details.expectedTool === tool
}

export function matchesFhirDslLaunch(args, entrypoint) {
  return Array.isArray(args) && args.length === 4 && args[0] === '-e' && typeof args[1] === 'string'
    && createHash('sha256').update(args[1]).digest('hex') === launcherSha256 && args[2] === '--' && args[3] === entrypoint
}

export function validFhirDslSetting(name, value) {
  if (name === endpointEnv) {
    const text = value.trim()
    const url = URL.parse(text)
    return Boolean(url) && /^https?:\/\//i.test(text) && !url.username && !url.password && !/[?#\\\x00-\x1f\x7f]/.test(text)
  }
  return name === fhirDslResourceTypesEnv && value.split(',').every(part => /^[A-Z][A-Za-z0-9]{0,63}$/.test(part.trim()))
}
