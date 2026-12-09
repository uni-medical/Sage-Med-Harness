// LOCKED: false
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { run } from '../../shared/process.js'

export interface SourcePythonBootstrapIdentity {
  type: 'cli' | 'mcp' | 'skill' | 'dsh-plugin'
  repository: string
  revision: string
  packageName: string
  version: string
  manifestSha256: string
}

const KOSMOS_PIP = Object.freeze({
  policy: 'kosmos-fixed-source-windows-cp311-pip-26.2.1-v1',
  python: '3.11',
  version: '26.2.1',
  filename: 'pip-26.2.1-py3-none-any.whl',
  url: 'https://files.pythonhosted.org/packages/f3/6e/1736e5b4ae2b778ef2f81c47d797de9f891d4d8acb047a24ca37a60294dd/pip-26.2.1-py3-none-any.whl',
  sha256: '71138adf1f4ca900cdb7d289c21b7494329f2332b6d85f0e1c42108c0384ed3e',
  metadataUrl: 'https://pypi.org/pypi/pip/26.2.1/json',
})

/** Apply only to an independently validated immutable source and platform. */
export function reviewedSourcePythonPipBootstrap(
  identity: SourcePythonBootstrapIdentity,
  platform: NodeJS.Platform = process.platform,
  arch = process.arch,
): typeof KOSMOS_PIP | undefined {
  return platform === 'win32' && arch === 'x64' && identity.type === 'cli'
    && identity.repository.toLowerCase() === 'https://github.com/jimmc414/kosmos'
    && identity.revision === '6cfe7f690dec3730cf0bc1b4bf09bbd0f0d33e24'
    && identity.packageName === 'kosmos-ai-scientist' && identity.version === '0.2.0'
    && identity.manifestSha256 === '47f2c574bdf82dbed2ddb5725c198d252b6d232712dacda900cceab5e73e989c'
    ? KOSMOS_PIP : undefined
}

const PROBE = 'import json,sys,importlib.metadata as m; print(json.dumps({"python":str(sys.version_info.major)+"."+str(sys.version_info.minor),"pip":m.version("pip")}))'
interface PythonPipIdentity { python: string; pip: string }
function parseIdentity(stdout: string): PythonPipIdentity {
  const value: unknown = JSON.parse(stdout)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('source Python pip bootstrap returned invalid identity')
  const identity = value as Record<string, unknown>
  if (typeof identity.python !== 'string' || !/^\d+\.\d+$/.test(identity.python)
    || typeof identity.pip !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(identity.pip)) throw new Error('source Python pip bootstrap returned invalid versions')
  return { python: identity.python, pip: identity.pip }
}

/** No global pip upgrade: bootstrap only this newly created provider venv. */
export async function bootstrapReviewedSourcePythonPip(options: {
  identity: SourcePythonBootstrapIdentity
  python: string
  cwd: string
  env: NodeJS.ProcessEnv
  fetch: typeof globalThis.fetch
  run?: typeof run
}): Promise<void> {
  const policy = reviewedSourcePythonPipBootstrap(options.identity)
  if (policy === undefined) return
  const runner = options.run ?? run
  const probe = async (): Promise<PythonPipIdentity> => {
    const result = await runner([options.python, '-I', '-X', 'utf8', '-c', PROBE], {
      cwd: options.cwd, env: options.env, timeoutMs: 30_000,
    })
    if (result.exitCode !== 0) throw new Error('could not verify source Python pip bootstrap identity')
    return parseIdentity(result.stdout.trim())
  }
  const before = await probe()
  if (before.python !== policy.python) return
  const response = await options.fetch(policy.url, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`could not download reviewed source pip bootstrap wheel: HTTP ${response.status}`)
  const maximum = 3 * 1024 * 1024
  const declaredLength = response.headers.get('content-length')
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > maximum)) {
    await response.body?.cancel()
    throw new Error('reviewed source pip bootstrap wheel exceeds its size bound')
  }
  if (response.body === null) throw new Error('reviewed source pip bootstrap wheel has no body')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      length += chunk.value.byteLength
      if (length > maximum) { await reader.cancel(); throw new Error('reviewed source pip bootstrap wheel exceeds its size bound') }
      chunks.push(chunk.value)
    }
  } finally { reader.releaseLock() }
  const bytes = Buffer.concat(chunks)
  if (createHash('sha256').update(bytes).digest('hex') !== policy.sha256) throw new Error('reviewed source pip bootstrap wheel SHA-256 mismatch')
  const artifacts = join(options.cwd, 'artifacts')
  await mkdir(artifacts, { recursive: true })
  const directory = await mkdtemp(join(artifacts, 'pip-bootstrap-'))
  const wheel = join(directory, policy.filename)
  await writeFile(wheel, bytes, { flag: 'wx' })
  const installed = await runner([options.python, '-I', '-X', 'utf8', '-m', 'pip', 'install', '--no-index', '--no-deps',
    '--disable-pip-version-check', '--no-input', '--no-user', '--no-compile', wheel], {
    cwd: options.cwd, env: options.env, timeoutMs: 120_000,
  })
  if (installed.exitCode !== 0) throw new Error(`reviewed source pip bootstrap installation failed: ${installed.stderr.trim() || installed.stdout.trim()}`)
  const after = await probe()
  if (after.python !== before.python || after.pip !== policy.version) throw new Error('reviewed source pip bootstrap installed identity does not match the reviewed artifact')
  await writeFile(join(options.cwd, 'dsh-med-source-pip-bootstrap.json'), JSON.stringify({ _locked: false,
    source: options.identity, policy: policy.policy, python: after.python, previousPip: before.pip, installedPip: after.pip,
    artifact: { filename: policy.filename, url: policy.url, sha256: policy.sha256, metadataUrl: policy.metadataUrl },
    dependenciesModified: false,
  }, null, 2) + '\n')
}
