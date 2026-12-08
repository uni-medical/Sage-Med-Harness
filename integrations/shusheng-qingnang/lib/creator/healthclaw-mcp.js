const repository = 'aks129/healthclawguardrails'
const revision = '4f9e7f0ad2d35e3e7470d6b5a13a08cc377fd4c1'
const manifest = 'services/agent-orchestrator/package.json'
const source = `github:${repository}?path=services%2fagent-orchestrator#${revision}`

export const healthClawBackendRevision = 'healthclaw-backend-url'
export const healthClawBackendUrl = 'FHIR_BASE_URL'
export const healthClawLegacyEnvRefs = ['INTERNAL_TOKEN_MINT_SECRET', 'READ_TOKEN_AUTOMINT', 'SHL_BASE', 'SHL_SERVER_URL', 'TENANT_ID']

function matchesHealthClawSource(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && plan.revision === revision
    && typeof plan.resolvedSource === 'string' && plan.resolvedSource.toLowerCase() === source
    && d?.providerKind === 'github-npm' && typeof d.repository === 'string'
    && d.repository.toLowerCase() === `https://github.com/${repository}`
    && d.packageName === 'fhir-mcp-guardrails' && d.version === '1.10.0' && d.serverName === 'fhir-mcp-guardrails'
    && d.sourceManifest === manifest
    && d.sourceEvidence?.[manifest] === '99c8ba26726b08b3b25f6604219545f7a8c652966d7617ba01bc3d57c7c076d8'
    && d.sourceEvidence?.['services/agent-orchestrator/src/stdio.ts'] === '4af2921a8d563b8d151ccf53d1e3e43588d4770471f92d5580deb79bd917ced5'
}

export function isLegacyHealthClawPlan(plan) {
  if (!matchesHealthClawSource(plan)) return false
  const d = plan.details
  if (plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true) {
    return d.envRefs === undefined || Array.isArray(d.envRefs) && d.envRefs.length === 0
  }
  return plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && JSON.stringify(d.envRefs) === JSON.stringify(healthClawLegacyEnvRefs)
}

function matchesHealthClawBackend(plan) {
  return matchesHealthClawSource(plan)
    && plan.details.transport === 'stdio' && plan.details.sourceBuildPolicy === 'healthclaw-locked-stdio-v2'
    && JSON.stringify(plan.details.envRefs) === JSON.stringify([healthClawBackendUrl, ...healthClawLegacyEnvRefs])
    && JSON.stringify(plan.details.requiredEnvRefs) === '[]'
}

export function isReviewedHealthClawBackendPlan(plan) {
  return matchesHealthClawBackend(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
}

export function isHealthClawCareGapsReviewPlan(plan) {
  return matchesHealthClawBackend(plan) && plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true
    && typeof plan.requestedSource === 'string' && plan.requestedSource.toLowerCase() === `github:${repository}?mcp=fhir-mcp-guardrails`
    && plan.details.expectedTool === 'care_gaps'
}

export function validHealthClawBackendUrl(value) {
  if (!/^https?:\/\//i.test(value) || /[\s\\?#]/.test(value)) return false
  const url = URL.parse(value)
  return url !== null && !url.username && !url.password
}
