const tools = new Set(['map_snomed_to_icd10', 'snomed_search', 'snomed_concept', 'snomed_hierarchy', 'snomed_descriptions', 'snomed_ecl'])

export function isSnomedMode(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && d?.providerKind === 'npm' && d.transport === 'stdio'
    && d.serverName === 'medical-terminologies-snomed' && d.packageName === 'medical-terminologies-mcp'
    && d.version === '1.12.1' && d.bin === d.packageName && d.binEntrypoint === 'dist/index.js'
    && d.integrity === 'sha512-QExfb1nO+CLlkkfFrScotr8SopKC6bDdjyPuZtDqsfMWxiCrY8w3QqqR4PjOwAKqt67sp17+Vd5RRu/+VV50uA=='
    && tools.has(d.expectedTool) && d.mcpToolOptInEnv === 'ENABLE_SNOMED_TOOLS'
    && Array.isArray(d.requiredEnvRefs) && d.requiredEnvRefs.length === 2
    && d.requiredEnvRefs.includes('ENABLE_SNOMED_TOOLS') && d.requiredEnvRefs.includes('SNOMED_BASE_URL')
}

export function validSnomedSetting(name, value) {
  if (name === 'ENABLE_SNOMED_TOOLS') return value === 'true'
  if (name !== 'SNOMED_BASE_URL') return true
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\?#\x00-\x1f\x7f]/.test(value)) return false
  const url = URL.parse(value)
  return url !== null && !url.username && !url.password
}
