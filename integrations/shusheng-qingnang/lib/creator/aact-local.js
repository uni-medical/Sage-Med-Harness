export const aactLocalRevision = 'aact-local-postgres-socket-v1'
const repository = 'navisbio/AACT_clinicaltrials_MCP'
const revision = '7999a7a03e4972bdb59bd5c7961f6a5388a28e72'
const packageName = 'mcp-server-aact'

export function isAactLocalPlan(plan) {
  const d = plan?.details
  if (plan?.revision !== revision || plan.verification !== 'catalog-reviewed' || plan.requiresAllowUnreviewed !== false
    || d?.providerKind !== 'github-pypi' || d.repository !== `https://github.com/${repository}`
    || d.packageName !== packageName || d.version !== '0.5.0' || d.entrypoint !== packageName
    || d.sourceBuildPolicy !== aactLocalRevision || !d.pythonRequirements?.includes('mcp==1.30.0')
    || d.sourceManifest !== 'pyproject.toml'
    || d.sourceEvidence?.['pyproject.toml'] !== '15c29fb6b3480fb27d5a4521dd88b6fdbc9c089906a69d85e4f20521beae47d2'
    || JSON.stringify(d.requiredEnvRefs) !== '["AACT_DB_SOCKET_DIR"]'
    || !d.envRefs?.includes('AACT_DB_USER')) return false
  return plan.type === 'cli' || plan.type === 'mcp' && d.transport === 'stdio' && d.serverName === 'mcp-aact-local'
}

export function isHostedAactPlan(plan) {
  const d = plan?.details
  const kind = plan?.type === 'cli' ? 'pypi-cli' : plan?.type === 'mcp' ? 'pypi' : undefined
  return kind !== undefined && d?.providerKind === kind && d.packageName === packageName
    && d.version === '0.5.0' && d.entrypoint === packageName
    && d.integrity === 'sha256:6fa74f1d92fc512f65a737c2b701ad95deb134ef9e97e0a8b5465c8d8cd04111'
}

/** The market snapshot still describes the hosted release for these same Entry IDs. */
export function matchesLocalAactMarketPlan(plan, requested, archivedSpecifier) {
  if (!isAactLocalPlan(plan) || plan.details.subpath !== undefined) return false
  const cli = plan.type === 'cli'
  const hosted = `pypi:${packageName}@0.5.0?${cli ? 'kind=cli&' : ''}entrypoint=${packageName}`
  const selected = `github:${repository}?${plan.type}=${plan.type}-aact-local`
  const resolved = `github:${repository}${cli ? `?bin=${packageName}` : ''}#${revision}`
  return archivedSpecifier === hosted && requested === selected && plan.resolvedSource === resolved
}
