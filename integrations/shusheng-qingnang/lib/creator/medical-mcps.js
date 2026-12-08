const repository = 'pascalwhoop/medical-mcps'
const commit = '227d13e450e91c38ad225e28229a23b1a15642b3'
const gwasTools = new Set([
  'gwas_get_association', 'gwas_get_study', 'gwas_get_trait', 'gwas_get_variant',
  'gwas_search_associations', 'gwas_search_studies', 'gwas_search_traits', 'gwas_search_variants',
])
export const medicalMcpsGwasRevision = 'medical-mcps-gwas-catalog-v2'
export const medicalMcpsGraphRevision = 'medical-mcps-pathway-commons-graph-v2'
export const everyCureNeo4jRevision = 'medical-mcps-everycure-neo4j-v1'
const everyCureEnvs = ['EVERYCURE_KG_DEFAULT_DATABASE', 'EVERYCURE_KG_PASSWORD', 'EVERYCURE_KG_URI', 'EVERYCURE_KG_USERNAME']

function isMedicalMcpsPlan(plan) {
  const details = plan?.details
  return plan?.type === 'mcp' && plan.revision === commit && plan.resolvedSource === `github:${repository}#${commit}`
    && details?.repository === `https://github.com/${repository}` && details.providerKind === 'github-pypi'
    && details.packageName === 'medical-mcps' && details.version === '0.1.27'
    && details.transport === 'stdio'
}

function isPublicMedicalMcpsToolPlan(plan) {
  return isMedicalMcpsPlan(plan) && plan.details.serverName === 'medical-mcps-4b8f20e2' && !plan.details.requiredEnvRefs?.length
}

function isLegacyPlan(plan) {
  return plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true
}

function isReviewedPlan(plan) {
  return plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && Array.isArray(plan.details.requiredEnvRefs) && plan.details.requiredEnvRefs.length === 0
}

export function isLegacyMedicalMcpsGwasPlan(plan) {
  return isPublicMedicalMcpsToolPlan(plan) && gwasTools.has(plan.details.expectedTool) && isLegacyPlan(plan)
    && plan.details.sourceBuildPolicy === undefined
}

export function isReviewedMedicalMcpsGwasPlan(plan) {
  return isPublicMedicalMcpsToolPlan(plan) && gwasTools.has(plan.details.expectedTool) && isReviewedPlan(plan)
    && [medicalMcpsGwasRevision, medicalMcpsGraphRevision].includes(plan.details.sourceBuildPolicy)
}

export function isLegacyMedicalMcpsGraphPlan(plan) {
  return isPublicMedicalMcpsToolPlan(plan) && plan.details.expectedTool === 'pathwaycommons_graph' && isLegacyPlan(plan)
    && [undefined, medicalMcpsGwasRevision].includes(plan.details.sourceBuildPolicy)
}

export function isReviewedMedicalMcpsGraphPlan(plan) {
  return isPublicMedicalMcpsToolPlan(plan) && plan.details.expectedTool === 'pathwaycommons_graph' && isReviewedPlan(plan)
    && plan.details.sourceBuildPolicy === medicalMcpsGraphRevision
}

function everyCureDatabaseTool(name) {
  return typeof name === 'string' && /^everycure_kg_[a-z_]+$/.test(name) && name !== 'everycure_kg_get_supported_metapaths'
}

export function isLegacyEveryCurePlan(plan) {
  return isPublicMedicalMcpsToolPlan(plan) && isLegacyPlan(plan) && everyCureDatabaseTool(plan.details.expectedTool)
    && [undefined, medicalMcpsGwasRevision, medicalMcpsGraphRevision].includes(plan.details.sourceBuildPolicy)
}

export function isReviewedEveryCurePlan(plan) {
  return isMedicalMcpsPlan(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.details.sourceBuildPolicy === everyCureNeo4jRevision && plan.details.serverName === 'everycure-neo4j'
    && plan.details.entrypoint === 'everycure_kg_mcp' && everyCureDatabaseTool(plan.details.expectedTool)
    && [plan.details.envRefs, plan.details.requiredEnvRefs].every(refs => JSON.stringify(refs) === JSON.stringify(everyCureEnvs))
}
