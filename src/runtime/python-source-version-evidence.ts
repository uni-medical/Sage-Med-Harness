import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { readIntakeFile } from '../entry/entry-intake-state.js'
import { providerTreeIntegrity } from '../install/shared.js'
import type { SourceFallbackPin } from '../install/source-fallback.js'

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

const REPOSITORY = 'mdbabumiamssm/llms-universal-life-science-and-clinical-skills-'
const DIRECTORY = 'Skills/Genomics/Single_Cell/scverse_Ecosystem/scanpy/repo'
const REVISION = '9b94a3cde1d03e30639d2469d3d8672749898a8a'
const MANIFEST_SHA256 = 'sha256:75b935dda933ef62c10bc6bcb6fe097c81d1c42168c2f0b0e8a1c0878304db3b'

// The packaged src tree matches the official commit after accounting for vendored attribution.
// Hatch reports the upstream version below with Git metadata. The archive gets its own local label.
const SCANPY_BUILD = Object.freeze({
  version: '1.13.0.dev18+vendored.g9b94a3cd',
  upstreamRepository: 'https://github.com/scverse/scanpy',
  upstreamRevision: '28a1ed4fb6b1d04ba314763a72e28d64556176df',
  upstreamVersion: '1.13.0.dev18+g28a1ed4fb',
  sourceTreeIntegrity: 'sha256:5fbc9b0546333611a9306de04a996b902b71d246bf371f5812f978760e87a8e3',
  hatchConfigSha256: 'sha256:8973f15380251427ba5e7dd991f51c1a086449521935c325658ce7f0600a5117',
  licenseSha256: 'sha256:fb02749e4f251401f2c4023b7a30e71f40a21e138b87025036f74c980cfa63b2',
  manifestSha256: MANIFEST_SHA256,
  buildManifestSha256: 'sha256:a0aecadbbd6996ea295d728bbd21edbb81d02d65465feb61e38e1b874fe4e84e',
})

function repositoryName(repository: string | undefined): string | undefined {
  return repository?.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').toLowerCase()
}

export function reviewedVendoredScanpyBuild(type: string, pin: Partial<SourceFallbackPin>): typeof SCANPY_BUILD | undefined {
  if (type !== 'cli' || repositoryName(pin.repository) !== REPOSITORY || pin.revision !== REVISION
    || pin.packageName !== 'scanpy' || (pin.bin ?? pin.packageName) !== 'scanpy'
    || (pin.version !== '0.0.0-src' && pin.version !== SCANPY_BUILD.version)
    || pin.directory !== DIRECTORY || pin.sourceManifest !== `${DIRECTORY}/pyproject.toml`
    || pin.sourceEvidence?.[pin.sourceManifest] !== MANIFEST_SHA256.slice('sha256:'.length)) return undefined
  return SCANPY_BUILD
}

export async function prepareVendoredScanpyBuildManifest(work: string, manifest: string): Promise<string> {
  const digest = (bytes: Buffer | string) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`
  if (digest(manifest) !== MANIFEST_SHA256) throw new Error('reviewed Scanpy build manifest differs from its pinned source')
  const root = await realpath(work)
  const source = join(root, 'src')
  if (!(await lstat(source)).isDirectory()) throw new Error('reviewed Scanpy src is not a regular directory')
  const [tree, hatch, license] = await Promise.all([
    providerTreeIntegrity(source, 500, 32 * 1024 * 1024, false),
    readIntakeFile(join(root, 'hatch.toml'), false, 64 * 1024),
    readIntakeFile(join(root, 'LICENSE'), false, 64 * 1024),
  ])
  if (tree !== SCANPY_BUILD.sourceTreeIntegrity || hatch === undefined || digest(hatch) !== SCANPY_BUILD.hatchConfigSha256
    || license === undefined || digest(license) !== SCANPY_BUILD.licenseSha256) {
    throw new Error('reviewed Scanpy build inputs differ from their pinned source')
  }
  const versionScheme = 'raw-options.version_scheme = "release-branch-semver"\n'
  const buildManifest = manifest.replace(versionScheme, `${versionScheme}raw-options.fallback_version = "${SCANPY_BUILD.version}"\n`)
  if (digest(buildManifest) !== SCANPY_BUILD.buildManifestSha256) throw new Error('reviewed Scanpy build manifest has an unexpected digest')
  return buildManifest
}

/** Only an observed backend failure at the exact checked component qualifies.
 * Never infer a Scanpy version from the enclosing Skills repo or template tags. */
export function reviewedSourcePythonVersionFailure(error: unknown, identity: SourcePythonVersionFailureIdentity): Error | undefined {
  const repository = repositoryName(identity.repository)
  if (identity.type !== 'cli' || repository !== REPOSITORY
    || identity.revision !== REVISION || identity.packageName !== 'scanpy' || identity.version !== '0.0.0-src'
    || identity.sourceDirectory !== DIRECTORY || identity.sourceManifest !== `${DIRECTORY}/pyproject.toml`
    || identity.manifestSha256 !== MANIFEST_SHA256 || !(error instanceof Error)) return undefined
  if (!error.message.includes('metadata-generation-failed') || !error.message.includes('Error getting the version from source `vcs`')) return undefined
  const location = /setuptools-scm was unable to detect version for ([^\r\n]+)\r?\n/.exec(error.message)?.[1]
  // Match the failed root, not a dependency or a same-name nested project.
  if (location === undefined || location.replace(/\.$/, '').replaceAll('\\', '/') !== identity.work.replaceAll('\\', '/')) return undefined
  return new Error(`source-python-version-evidence-missing: scanpy at ${repository}#${REVISION}:${DIRECTORY} failed to derive its dynamic version from the selected source. Manifest ${MANIFEST_SHA256} is verified, but the observed Hatch VCS build has no usable original Scanpy SCM/archive version metadata. The enclosing Skills commit and cookiecutter template tag are not Scanpy versions. Preserve the source and obtain authoritative component version provenance before retrying; no version or dependency has been changed.\n\n${error.message}`, { cause: error })
}
