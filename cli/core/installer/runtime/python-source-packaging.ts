// LOCKED: false
import { createHash } from 'node:crypto'

interface ReviewedSourcePackaging {
  repository: string
  revision: string
  packageName: string
  version: string
  policy: string
  manifestSha256: string
  addition: string
  pythonModule: string
  files: Record<string, string>
}

// These sources have executable Python modules but omit the build backend's
// explicit file selection. The adapter preserves version and every dependency.
const POLICIES: readonly ReviewedSourcePackaging[] = [
  {
    repository: 'eigenbau/mcp-snomed-ct', revision: '8e0356f293bc2c047914b4202cb02ad9804850eb',
    packageName: 'snomed-ct-mcp', version: '0.1.0', policy: 'snomed-flat-hatch-module-v1',
    manifestSha256: 'd5d325ec89b90cad88d6e9ab5ffd7b89807adaf327ed5fccf61a06e03663b7d2',
    addition: '\n[tool.hatch.build.targets.wheel]\nonly-include = ["server.py"]\n', pythonModule: 'server',
    files: { 'server.py': '878e0fe72bda9047c55b438d494d46222b348ba68c9e322d113484229d258b42' },
  },
  {
    repository: 'gscfwid/nccn_guidelines_mcp', revision: 'dcc65a6392a67ba26eab697c1d87f446dc1cfc21',
    packageName: 'nccn-mcp', version: '0.1.0', policy: 'nccn-flat-setuptools-modules-v1',
    manifestSha256: 'ac42592bba5a106b78b911a5087428c8a9414ac92bb6b0021f3cf77d46d9b194',
    addition: '\n[tool.setuptools]\npy-modules = ["nccn_get_index", "nccn_login_downloader", "read_pdf", "server"]\n', pythonModule: 'server',
    files: {
      'nccn_get_index.py': '3ef9c0490759ae9997d37f0fae3d8daaff75b67c666adf354814852cb3fceea5',
      'nccn_login_downloader.py': '341e2c19601b01df9f1fa1093e4bd7bbf843971dd2c4a93a5209f8cea3b8abd7',
      'read_pdf.py': 'dd5326491936671dc63bd4c2b769b2e66fe8e358e977a5fb608bcb958826d03d',
      'server.py': 'c4f675f2676daceaf1c7d79643a01f16124ab13a0989d86935c94a59ed5979f6',
    },
  },
  {
    repository: 'jackkuo666/pubmed-mcp-server', revision: '2a254f418f431e7ee5c161e38c8144890d52c20b',
    packageName: 'mcp-server-pubmed', version: '0.1.0', policy: 'pubmed-flat-setuptools-modules-v1',
    manifestSha256: '65ab00ec7c96c4438b70d373f1346634577caabb86fc8053264e4d2ffb71486b',
    addition: '\n[tool.setuptools]\npy-modules = ["pubmed_server", "pubmed_web_search"]\n', pythonModule: 'pubmed_server',
    files: {
      'pubmed_server.py': 'a8aecbed9773cfe219e09641063869d02c6e46d56e630bfb3e973736a2658ae6',
      'pubmed_web_search.py': '42a94c60aa43fb48f9a0d2a97fd6e819a0c50aec2cab0565479dff6e8f8ea63a',
    },
  },
]

function sha256(text: string): string { return createHash('sha256').update(text).digest('hex') }

export function reviewedPythonPackagingPolicy(repository: string, revision: string, packageName: string): ReviewedSourcePackaging | undefined {
  const key = repository.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').toLowerCase()
  const policy = POLICIES.find(row => row.repository === key && row.revision === revision)
  if (policy !== undefined && policy.packageName !== packageName) throw new Error('reviewed Python packaging package identity differs from its pinned source')
  return policy === undefined ? undefined : { ...policy, files: { ...policy.files } }
}

/** Apply an audited build declaration only after checking the original bytes. */
export function reviewedPythonPackagingManifest(repository: string, revision: string, packageName: string, manifest: string): string {
  const policy = reviewedPythonPackagingPolicy(repository, revision, packageName)
  if (policy === undefined) return manifest
  if (sha256(manifest) !== policy.manifestSha256) throw new Error('reviewed Python packaging manifest differs from its pinned source')
  return manifest + policy.addition
}

/** Verify an existing source entrypoint; do not invent a console declaration. */
export async function reviewedPythonPackagingModule(
  repository: string, revision: string, packageName: string, version: string | undefined,
  manifestPath: string, manifestText: string, readSource: (path: string) => Promise<string | undefined>,
): Promise<{ pythonModule: string; requiredArgs: string[]; sourceEvidence: Record<string, string> } | undefined> {
  const policy = reviewedPythonPackagingPolicy(repository, revision, packageName)
  if (policy === undefined) return undefined
  if (version !== policy.version || manifestPath !== 'pyproject.toml' || sha256(manifestText) !== policy.manifestSha256) {
    throw new Error('reviewed Python module identity differs from its pinned source')
  }
  for (const [path, digest] of Object.entries(policy.files)) {
    const source = await readSource(path)
    if (source === undefined || sha256(source) !== digest) throw new Error(`reviewed Python module differs from its pinned source: ${path}`)
  }
  return { pythonModule: policy.pythonModule, requiredArgs: [], sourceEvidence: { 'pyproject.toml': policy.manifestSha256, ...policy.files } }
}
