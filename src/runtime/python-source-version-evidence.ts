/** A post-failure explanation for one reviewed vendored source, not a version recipe. */
export interface SourcePythonVersionFailureIdentity {
  type: string
  repository: string
  revision: string
  packageName: string
  version: string
  sourceDirectory: string
  sourceManifest: string
  manifestSha256: string
  work: string
}

const DIRECTORY = 'Skills/Genomics/Single_Cell/scverse_Ecosystem/scanpy/repo'
const REVISION = '9b94a3cde1d03e30639d2469d3d8672749898a8a'
const MANIFEST_SHA256 = 'sha256:75b935dda933ef62c10bc6bcb6fe097c81d1c42168c2f0b0e8a1c0878304db3b'

/** Only an observed backend failure at the exact checked component qualifies.
 * Never infer a Scanpy version from the enclosing Skills repo or template tags. */
export function reviewedSourcePythonVersionFailure(error: unknown, identity: SourcePythonVersionFailureIdentity): Error | undefined {
  const repository = identity.repository.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').toLowerCase()
  if (identity.type !== 'cli' || repository !== 'mdbabumiamssm/llms-universal-life-science-and-clinical-skills-'
    || identity.revision !== REVISION || identity.packageName !== 'scanpy' || identity.version !== '0.0.0-src'
    || identity.sourceDirectory !== DIRECTORY || identity.sourceManifest !== `${DIRECTORY}/pyproject.toml`
    || identity.manifestSha256 !== MANIFEST_SHA256 || !(error instanceof Error)) return undefined
  if (!error.message.includes('metadata-generation-failed') || !error.message.includes('Error getting the version from source `vcs`')) return undefined
  const location = /setuptools-scm was unable to detect version for ([^\r\n]+)\r?\n/.exec(error.message)?.[1]
  // Match the failed root, not a dependency or a same-name nested project.
  if (location === undefined || location.replace(/\.$/, '').replaceAll('\\', '/') !== identity.work.replaceAll('\\', '/')) return undefined
  return new Error(`source-python-version-evidence-missing: scanpy at ${repository}#${REVISION}:${DIRECTORY} failed to derive its dynamic version from the selected source. Manifest ${MANIFEST_SHA256} is verified, but the observed Hatch VCS build has no usable original Scanpy SCM/archive version metadata. The enclosing Skills commit and cookiecutter template tag are not Scanpy versions. Preserve the source and obtain authoritative component version provenance before retrying; no version or dependency has been changed.\n\n${error.message}`, { cause: error })
}
