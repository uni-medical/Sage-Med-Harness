import {createHash} from 'node:crypto'

const binaries = new Map([
  ['linux-x64', {path:'bin/langcare-mcp-fhir-linux-amd64', sha256:'5b97ce412b8f69f175ad277af4318996d3f4023c1eb4f86777040d4eb09ac462'}],
  ['darwin-x64', {path:'bin/langcare-mcp-fhir-darwin-amd64', sha256:'b9b94030631f822ed7011de3365ce2ddc25fa243fc8e9e8e517b9aec364f5b42'}],
  ['darwin-arm64', {path:'bin/langcare-mcp-fhir-darwin-arm64', sha256:'ecf4521c09d7a2dcc28748a3ea24973c086d4bce321574030c3a7313fa7b05a0'}],
  ['win32-x64', {path:'bin/langcare-mcp-fhir-windows-amd64.exe', sha256:'d5c2e61a6e8d30f8781d8e5ff9b89a2cbada72085899b0eb627071de0fcd92aa'}],
])
const selectedTools = new Set(['fhir_create','fhir_explorer','fhir_read','fhir_search','fhir_update','patient_chart_review'])
const reference = 'LANGCARE_FHIR_CONFIG'

export function langCareBinary() {
  return binaries.get(`${process.platform}-${process.arch}`)
}

export function isReviewedLangCare(plan) {
  const d = plan?.details
  const platformEntrypoint = langCareBinary()?.path
  return plan?.type === 'mcp' && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.resolvedSource === 'npm:@langcare/langcare-mcp-fhir@2.5.0?bin=langcare-mcp-fhir'
    && d?.providerKind === 'npm' && d.transport === 'stdio' && d.serverName === 'langcare-mcp-fhir-82ab3b88'
    && d.packageName === '@langcare/langcare-mcp-fhir' && d.version === '2.5.0' && d.bin === 'langcare-mcp-fhir'
    && d.integrity === 'sha512-oT7el/WDaORXqR1IkEffoDQ4yOn1aivt/g8KEghiGheEyv1p6g+1BCXl3jUAJTMokF4KNYFiQT/OAfKhFqoebQ=='
    && d.lockFileSha256 === 'sha256:88ea914186156eba850d4813364d28108a727cb6564e74f41b1cbf2d54a034af'
    && (d.binEntrypoint === 'bin/langcare-mcp-fhir' || platformEntrypoint !== undefined && d.binEntrypoint === platformEntrypoint)
    && selectedTools.has(d.expectedTool) && Array.isArray(d.args) && d.args.length === 0
    && JSON.stringify(d.envRefs) === JSON.stringify([reference]) && JSON.stringify(d.requiredEnvRefs) === JSON.stringify([reference])
}

// The native installer owns the launcher. Bind its exact program and argv.
export function matchesLangCareLaunch(args, entrypoint) {
  return Array.isArray(args) && args.length === 4 && args[0] === '-e' && typeof args[1] === 'string' && args[2] === '--' && args[3] === entrypoint
    && createHash('sha256').update(args[1]).digest('hex') === '965a9c4ef187c763c3202933588776cda4f168f52f64c79acb3186aad4cc96a9'
}
