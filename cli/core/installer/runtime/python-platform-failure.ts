import { APPLE_HEALTH_CLICKHOUSE, APPLE_HEALTH_MCP_SOURCE } from '../adapters/apple-health-mcp-runtime.js'

/** An observed failed attempt, not a permanent restriction on open dependencies. */
export interface NativePythonFailureSubject {
  type: string
  revision?: string
  details: {
    providerKind?: string
    repository?: string
    revision?: string
    packageName?: string
    version?: string
    subpath?: string
    bin?: string
    entrypoint?: string
    sourceManifest?: string
    sourceEvidence?: Readonly<Record<string, string>>
  }
}

export function reviewedMultiomicsRequiresR(plan: NativePythonFailureSubject, platform: string = process.platform): boolean {
  const d = plan.details
  const manifest = 'servers/mcp-multiomics/pyproject.toml'
  return platform !== 'win32' && plan.type === 'mcp' && d.providerKind === 'github-pypi'
    && d.repository?.toLowerCase() === 'https://github.com/lynnlangit/precision-medicine-mcp'
    && plan.revision === '52394602b442f25808b5c6f96d7be1029d1cbf04' && plan.revision === d.revision
    && d.packageName === 'mcp-multiomics' && d.version === '0.1.0' && d.subpath === 'servers/mcp-multiomics'
    && d.sourceManifest === manifest
    && d.sourceEvidence?.[manifest] === '944bb845cfa0e8582835afcd9e448fc9345b583a999c8c90d9a54d25c1d36653'
}

/** The tested R 4.2 and 4.3 runtimes lack symbols used by rpy2 3.6. */
export function multiomicsRCompatibilityRequirements(rVersion: string | undefined): string[] {
  return /^4\.[23]\.\d+$/.test(rVersion ?? '') ? ['rpy2==3.5.17'] : []
}

export function diagnoseReviewedMultiomicsMissingR(plan: NativePythonFailureSubject, error: unknown, platform: string = process.platform): string | undefined {
  if (!reviewedMultiomicsRequiresR(plan, platform) || !(error instanceof Error)
    || !error.message.includes('rpy2 in API mode cannot be built without R')
    || !error.message.includes('R home found: None')) return undefined
  return `missing-local-r-runtime: The pinned Multiomics package needs R for rpy2. Make the R executable available on PATH with the development files required to build rpy2.\n\n${error.message}`
}

/** Called only after a real installer error. It never suppresses an installation,
 * narrows a dependency range, or claims all future resolutions are unsupported. */
export function diagnoseReviewedNativeWindowsPythonFailure(plan: NativePythonFailureSubject, error: unknown, platform: string = process.platform): string | undefined {
  if (platform !== 'win32' || !(error instanceof Error)) return undefined
  const d = plan.details
  const repository = d.repository?.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').toLowerCase()
  if (d.providerKind !== 'github-pypi' || d.revision !== plan.revision || d.sourceManifest !== 'pyproject.toml'
      || (d.subpath !== undefined && d.subpath !== '.')) return undefined
  const appleSource = [APPLE_HEALTH_MCP_SOURCE, APPLE_HEALTH_CLICKHOUSE].find(source => source.revision === plan.revision)
  if ((plan.type === 'mcp' || plan.type === 'cli' && d.bin === 'start' && d.entrypoint === 'start' && appleSource === APPLE_HEALTH_MCP_SOURCE)
      && repository === APPLE_HEALTH_MCP_SOURCE.repository && appleSource !== undefined
      && d.packageName === APPLE_HEALTH_MCP_SOURCE.packageName && d.version === APPLE_HEALTH_MCP_SOURCE.version
      && d.sourceEvidence?.['pyproject.toml'] === appleSource.manifestSha256
      && (/(?:No matching distribution found for|Could not find a version that satisfies the requirement) chdb(?:-core)?(?=[<>=!~\s(]|$)/i.test(error.message)
        || /no matching distributions available for your environment:\r?\n\s*chdb-core(?:\r?\n|$)/i.test(error.message))) {
    return 'native-windows-missing-dependency-artifact: This Apple Health MCP installation found no compatible chdb dependency for native Windows. Install the pinned source in a Linux environment with Python 3.13 or newer, for example WSL2.'
  }
  if (plan.type !== 'cli'
      || repository !== 'pwwang/immunopipe'
      || plan.revision !== '41bef14338c0dd1683c87ed5d58778369787d0b3'
      || d.packageName !== 'immunopipe'
      || !['0.0.0-src', '2.6.1'].includes(d.version ?? '')
      || d.bin !== 'immunopipe' || d.entrypoint !== 'immunopipe'
      || d.sourceEvidence?.['pyproject.toml'] !== 'c3792ba6d51a2f3c6968d25c2797dd95138f05f80e9024b98538b8ee1b0a03b5'
      || !/RuntimeError:\s+uvloop does not support Windows at the moment(?:\r?\n|$)/.test(error.message)
      || !/ERROR: Failed to build ['"]uvloop['"]/.test(error.message)) return undefined
  return 'native-windows-unsupported-dependency: The observed uvloop build explicitly rejects native Windows in this Immunopipe installation. This diagnoses the completed failed attempt; the original open dependency constraints are unchanged.'
}
