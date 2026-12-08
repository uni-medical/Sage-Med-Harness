export const pancrePalModeEnv = 'FULLTEXT_MODE'
export const pancrePalFulltextDefaultRevision = 'pancrepal-node-fulltext'
export const pancrePalFulltextFiles = [
  'dist/config.js',
  'dist/services/fulltext.js',
  'dist/tools/handlers.js',
  'dist/tools/definitions.js',
  'dist/dsh-med/runtime/pancrepal-open-access.js',
  'dist/dsh-med/shared/public-https.js',
]

export function isPancrePalFulltextPlan(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && d?.providerKind === 'npm' && d.transport === 'stdio'
    && plan.resolvedSource === 'npm:mcp-pubmed-llm-server@3.0.0?bin=mcp-pubmed-llm-server'
    && d.packageName === 'mcp-pubmed-llm-server' && d.version === '3.0.0' && d.bin === d.packageName && d.binEntrypoint === 'dist/index.js'
    && d.integrity === 'sha512-CB/UuDJMuv16kN96ugVDJ6KYzG08RpCLji54GYR4iCFMovyhHZuvCcWIAwf3uvX0GZeA0Gtu9IFFzIzTaazjTw=='
    && d.lockFileSha256 === 'sha256:ec62ce61b0a46d368d6fc026f7f7ecab40f0d39962cdc50033ce192bd56a63a2'
    && d.serverName === 'mcp-pubmed-fulltext' && d.mcpToolOptInEnv === pancrePalModeEnv
    && ['pubmed_detect_fulltext','pubmed_download_fulltext','pubmed_system_status'].includes(d.expectedTool)
}

export function isLegacyPancrePalFulltextPlan(plan) {
  return isPancrePalFulltextPlan(plan) && JSON.stringify(plan.details.requiredEnvRefs) === '["FULLTEXT_MODE"]'
}

export function isReviewedPancrePalFulltextDefault(plan) {
  return isPancrePalFulltextPlan(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && /(?:^|[/\\])npm-mcp-pubmed-llm-server-[a-f\d]{16}-fulltext-node-oa-v1$/.test(plan.details.providerPath ?? '')
    && JSON.stringify(plan.details.envRefs) === '["FULLTEXT_MODE"]'
    && Array.isArray(plan.details.requiredEnvRefs) && plan.details.requiredEnvRefs.length === 0
}

export const validPancrePalMode = value => ['enabled','auto'].includes(value?.toLowerCase())
