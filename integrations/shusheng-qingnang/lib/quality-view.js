/** Five-dimension view over the three independent evidence classes.
 * Honest framing: dimensions 1-4 interpret the static audit (12 domains) and
 * catalog facts; dimension 5 (installability) reports the install observation.
 * This is a DERIVED rollup, always labelled as such — never a new score. */

const STATIC_DOMAIN_TO_DIM = {
  identity_and_materials: ['source_artifact_integrity', 'instruction_prompt_integrity'],
  installation_and_permissions: ['secrets_token_handling', 'identity_authorization_agency'],
  interfaces_and_execution_scope: ['tool_schema_integrity', 'code_execution_host_impact'],
  code_and_sensitive_data_flow: ['phi_data_lifecycle', 'network_ssrf_exfiltration', 'persistence_destructive_behavior'],
}

export const DIMENSION_ORDER = [
  'identity_and_materials',
  'installation_and_permissions',
  'interfaces_and_execution_scope',
  'code_and_sensitive_data_flow',
  'installability',
]

/** Build the five-dimension view for one entry's quality record (already
 * verified to belong to this identity by the offline builder's binding). */
export function fiveDimensionView(quality, entry) {
  if (!quality) return null
  const dims = {}
  const st = quality.static
  if (st?.domainScores) {
    for (const [dim, domains] of Object.entries(STATIC_DOMAIN_TO_DIM)) {
      const scores = domains.map(d => st.domainScores[d]).filter(v => typeof v === 'number')
      if (scores.length) dims[dim] = { basis: 'static-domain-min', value: Math.min(...scores), domains }
    }
  }
  const j = quality.judge
  if (j) {
    // judge safety disclosure informs dimension 2 wording only; keep separate.
    dims.informational = { judgeRecommendation: j.recommendation ?? null }
  }
  const io = quality.installObservation
  if (io) {
    dims.installability = {
      basis: 'install-observation',
      installation: io.installation ?? null,
      startup: io.startup ?? null,
      observedAt: io.observedAt ?? null,
    }
  }
  if (!Object.keys(dims).length) return null
  return {
    derived: true,
    label: '五维视图 = 静态检测域映射 + 安装观察的派生解释（不是新的评分体系；证据原文见各分列区）',
    dimensions: dims,
  }
}

/** Compact judge view for renders. */
export function judgeView(quality) {
  const j = quality?.judge
  if (!j) return null
  return { dimensions: j.dimensions, recommendation: j.recommendation, scope: j.ratingScope }
}
