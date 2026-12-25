// LOCKED: false
import { createHash } from 'node:crypto'
import type { InstallPlan } from '../engine/types.js'
import type { run } from '../../shared/process.js'

// Read only the pinned TOML with the interpreter already selected for this
// provider. Never invoke the build backend to decide whether to adapt it.
const CHECK_NAMED_CONTACT = String.raw`
import hashlib, pathlib, sys, tomllib
path, expected, offset, size, binary = sys.argv[1:]
data = pathlib.Path(path).read_bytes()
if hashlib.sha256(data).hexdigest() != expected:
    sys.exit(1)
start = int(offset)
original = tomllib.loads(data.decode("utf-8"))
adapted = tomllib.loads((data[:start] + data[start+int(size):]).decode("utf-8"))
build = original.get("build-system", {})
project = original.get("project", {})
if (build.get("build-backend") != "setuptools.build_meta" or "backend-path" in build
        or "dynamic" in project or not isinstance(project.get("scripts", {}).get(binary), str)):
    sys.exit(1)
invalid = []
for key in ("authors", "maintainers"):
    for i, person in enumerate(project.get(key, [])):
        if "email" not in person:
            continue
        if not isinstance(person["email"], str):
            sys.exit(1)
        if "@" not in person["email"]:
            if set(person) != {"name", "email"} or not person["name"].strip():
                sys.exit(1)
            invalid.append((key, i))
if len(invalid) != 1:
    sys.exit(1)
key, i = invalid[0]
del project[key][i]["email"]
if original == adapted:
    sys.stdout.write(f"project.{key}[{i}].email")
`

// A named PEP 621 contact can retain its full attribution without an
// unusable email. Never guess an address or rewrite the upstream checkout.
export async function checkedCliContactOmission(
  plan: InstallPlan, manifest: string, component: { work: string; sourceManifest: string; manifestSha256: string },
  python: string, runner: typeof run, env: NodeJS.ProcessEnv,
): Promise<{ manifest: string; field: string; originalSha256: string; adaptedSha256: string } | undefined> {
  const { bin, sourceEvidence, sourceManifest, providerKind, sourceBuildPolicy, localUnits } = plan.details
  if (plan.type !== 'cli' || providerKind !== 'github-pypi' || plan.verification !== 'provider-metadata'
    || !plan.requiresAllowUnreviewed || !/^[0-9a-f]{40}$/.test(plan.revision ?? '') || !bin
    || sourceBuildPolicy !== undefined || localUnits?.length || sourceManifest !== component.sourceManifest
    || !/(?:^|\/)pyproject\.toml$/.test(sourceManifest) || manifest.length > 256 * 1024) return
  // Only a single literal assignment. Ignore escapes, multi-line strings
  // and all address-like values, even if a particular backend rejects them.
  const fields = [...manifest.matchAll(/,[ \t]*email[ \t]*=[ \t]*(?:"[^"\\@\r\n]{0,320}"|'[^'\\@\r\n]{0,320}')(?=[ \t]*\})/g)]
  if (fields.length !== 1) return
  const digest = (content: string) => createHash('sha256').update(content).digest('hex')
  const original = digest(manifest)
  if (sourceEvidence?.[sourceManifest] !== original || component.manifestSha256 !== 'sha256:' + original) return
  const match = fields[0]!
  const prefix = manifest.slice(0, match.index)
  const adapted = prefix + manifest.slice(match.index! + match[0].length)
  const verdict = await runner([python, '-I', '-S', '-B', '-c', CHECK_NAMED_CONTACT, 'pyproject.toml',
    original, String(Buffer.byteLength(prefix)), String(Buffer.byteLength(match[0])), bin],
  { cwd: component.work, env, timeoutMs: 10_000, maxOutputBytes: 4096 })
  if (verdict.exitCode !== 0 || verdict.limitError || verdict.stderr !== ''
    || !/^project\.(?:authors|maintainers)\[\d{1,5}\]\.email$/.test(verdict.stdout)) return
  return { manifest: adapted, field: verdict.stdout, originalSha256: component.manifestSha256, adaptedSha256: 'sha256:' + digest(adapted) }
}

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
