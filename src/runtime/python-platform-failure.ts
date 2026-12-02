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

/** Called only after a real installer error. It never suppresses an installation,
 * narrows a dependency range, or claims all future resolutions are unsupported. */
export function diagnoseReviewedNativeWindowsPythonFailure(plan: NativePythonFailureSubject, error: unknown, platform: string = process.platform): string | undefined {
  const d = plan.details
  const repository = d.repository?.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').toLowerCase()
  if (platform !== 'win32' || plan.type !== 'cli' || d.providerKind !== 'github-pypi'
      || repository !== 'pwwang/immunopipe'
      || plan.revision !== '41bef14338c0dd1683c87ed5d58778369787d0b3'
      || d.revision !== plan.revision || d.packageName !== 'immunopipe'
      || !['0.0.0-src', '2.6.1'].includes(d.version ?? '')
      || (d.subpath !== undefined && d.subpath !== '.')
      || d.bin !== 'immunopipe' || d.entrypoint !== 'immunopipe'
      || d.sourceManifest !== 'pyproject.toml'
      || d.sourceEvidence?.['pyproject.toml'] !== 'c3792ba6d51a2f3c6968d25c2797dd95138f05f80e9024b98538b8ee1b0a03b5'
      || !(error instanceof Error)
      || !/RuntimeError:\s+uvloop does not support Windows at the moment(?:\r?\n|$)/.test(error.message)
      || !/ERROR: Failed to build ['"]uvloop['"]/.test(error.message)) return undefined
  return 'native-windows-unsupported-dependency: The observed uvloop build explicitly rejects native Windows in this Immunopipe installation. This diagnoses the completed failed attempt; the original open dependency constraints are unchanged.'
}
