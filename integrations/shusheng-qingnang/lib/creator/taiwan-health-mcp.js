const repository = 'healthymind-tech/taiwan-health-mcp'
const revision = '18935bebcce96dca729efa771b79fa224a347b48'
const source = `github:${repository}?path=node-server#${revision}`

export const taiwanHealthStdioRevision = 'taiwan-health-locked-stdio-v1'

function isTaiwanHealthPlan(plan) {
  const details = plan?.details
  return plan?.type === 'mcp' && plan.revision === revision && plan.resolvedSource === source
    && details?.repository === `https://github.com/${repository}` && details.providerKind === 'github-npm'
    && details.packageName === 'taiwan-health-node-server' && details.version === '0.1.0' && details.subpath === 'node-server'
    && details.sourceManifest === 'node-server/package.json'
    && /^[A-Za-z0-9_-]{1,80}$/.test(details.expectedTool ?? '')
}

export function isLegacyTaiwanHealthPlan(plan) {
  return isTaiwanHealthPlan(plan) && plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true
    && plan.details.transport === 'http' && JSON.stringify(plan.details.requiredArgs) === '["endpoint_url"]'
}

export function isReviewedTaiwanHealthPlan(plan) {
  return isTaiwanHealthPlan(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.details.transport === 'stdio' && plan.details.bin === 'taiwan-health-stdio' && plan.details.serverName === 'taiwan-health'
    && plan.details.sourceBuildPolicy === taiwanHealthStdioRevision
    && plan.details.sourceEvidence?.['node-server/package-lock.json'] === '2aa3fde7bc53168405c98f5ca10d54bfde40b6453c9be23552776e4ce669ba80'
    && JSON.stringify(plan.details.envRefs) === '["TAIWAN_HEALTH_DATABASE_URL","TAIWAN_HEALTH_REDIS_URL"]'
    && JSON.stringify(plan.details.requiredEnvRefs) === '["TAIWAN_HEALTH_DATABASE_URL"]'
}

export function validTaiwanHealthSetting(name,value) {
  const url=URL.parse(value.trim())
  if(!url || url.hash)return false
  if(name==='TAIWAN_HEALTH_DATABASE_URL')return ['postgres:','postgresql:'].includes(url.protocol)
  return name==='TAIWAN_HEALTH_REDIS_URL' && ['redis:','rediss:'].includes(url.protocol)
}
