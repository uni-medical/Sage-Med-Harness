// LOCKED: false
import { createHash } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { run } from '../../shared/process.js'
import { toolUniverseBoltzEngine } from '../adapters/tooluniverse-boltz.js'
import { toolUniverseBlitzGseaSource } from '../adapters/tooluniverse-milo.js'
import { toolUniverseBorzoiIntervaltreeSource } from '../adapters/tooluniverse-sequence-models.js'
import { toolUniverseCykhashSource, toolUniverseMacs3BuildWheels, toolUniverseMacs3Source } from '../adapters/tooluniverse-macs3-build.js'
import { cell2locationHeadlessEdit, cell2locationHeadlessRequirement, cell2locationHeadlessSourceScript, cell2locationSourceRoot, toolUniverseCell2locationSource } from '../adapters/tooluniverse-scvi-runtime.js'

interface PinnedArtifact {
  readonly filename: string
  readonly url: string
  readonly integrity: string
  readonly bytes?: number
  readonly downloadTimeoutMs?: number
  readonly downloadParts?: number
}

type ReviewedWheelPolicy = 'omicverse-2.3.1-asciitree-0.3.3-win313-reviewed-wheel-v1' | 'synergy-age-0.1.0-cli-win-unicode-console-0.5-reviewed-wheel-v1' | 'opengenes-0.2.0-cli-win-unicode-console-0.5-reviewed-wheel-v1' | 'pubmed-0.1.16-docopt-0.6.2-reviewed-wheel-v1' | 'biothings-0.1.6-win-unicode-console-0.5-reviewed-wheel-v1' | 'chatspatial-1.5.3-docrep-0.3.2-reviewed-wheel-v1' | 'gget-0.3.1-win-unicode-console-0.5-reviewed-wheel-v1' | 'tooluniverse-macs3-3.0.4-cp313-linux-x64-v1' | 'tooluniverse-scanvi-cp313-linux-x64-v1' | 'tooluniverse-scanvi-cp313-win32-x64-v1' | 'tooluniverse-cell2location-cp313-linux-x64-v1' | 'tooluniverse-cell2location-cp313-win32-x64-v1' | 'tooluniverse-milo-cp313-linux-x64-v1' | 'tooluniverse-milo-cp313-win32-x64-v1' | 'tooluniverse-borzoi-cp313-linux-x64-v1' | 'tooluniverse-borzoi-cp313-win32-x64-v1' | 'tooluniverse-boltz-cp312-linux-x64-v1' | 'tooluniverse-boltz-win32-x64-v1'
interface ReviewedSourceWheel {
  readonly source: PinnedArtifact
  readonly dependencyName: string
  readonly dependencyVersion: string
  readonly modulePath: string
  readonly wheelFilename: RegExp
  readonly sourceEdit?: typeof cell2locationHeadlessEdit
}
interface ReviewedWheelRecipe extends ReviewedSourceWheel {
  readonly policy: ReviewedWheelPolicy
  readonly root: { readonly packageName: string; readonly version: string; readonly integrity: string }
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly type?: 'cli' | 'mcp'
  readonly entrypoints?: readonly string[]
  readonly pythonMajorMinor?: string | readonly string[]
  readonly serverName?: string
  readonly buildRequirements?: readonly PinnedArtifact[]
  readonly prerequisites?: readonly ReviewedSourceWheel[]
}

const DOCREP_WHEEL: ReviewedSourceWheel = Object.freeze({
  source: Object.freeze({
    filename: 'docrep-0.3.2.tar.gz',
    url: 'https://files.pythonhosted.org/packages/44/8e/250fab1cafeea43f4eb11f1d64cd6313f639965ff62cb0d9da3883655781/docrep-0.3.2.tar.gz',
    integrity: 'sha256:ed8a17e201abd829ef8da78a0b6f4d51fb99a4cbd0554adbed3309297f964314',
  }),
  dependencyName: 'docrep', dependencyVersion: '0.3.2', modulePath: 'docrep/__init__.py',
  wheelFilename: /^docrep-0\.3\.2-(?:py3|py2\.py3)-none-any\.whl$/,
})

const TOOLUNIVERSE_PYTHON_BUILD = {
  root: Object.freeze({
    packageName: 'tooluniverse',
    version: '1.5.1',
    integrity: 'sha256:c3879d3c304616045bfbaa2557abcc60897166bfa44f907881debf68152bcc18',
  }),
  platform: 'linux', arch: 'x64', type: 'mcp',
  entrypoints: Object.freeze(['tooluniverse-smcp-stdio']),
  pythonMajorMinor: '3.13',
} as const

const TOOLUNIVERSE_PYTHON_BUILD_WIN = {
  ...TOOLUNIVERSE_PYTHON_BUILD,
  platform: 'win32',
} as const

const BOLTZ_SOURCE_SPEC = Object.freeze({
  root: { packageName: toolUniverseBoltzEngine.packageName, version: toolUniverseBoltzEngine.version, integrity: toolUniverseBoltzEngine.integrity },
  arch: 'x64', type: 'cli' as const,
  entrypoints: ['boltz'],
  // ModelCIF source e313592af0e7a402eb494ff52ab98dfb388259aa
  source: {
    filename: 'modelcif-1.2.tar.gz',
    url: 'https://files.pythonhosted.org/packages/25/e5/b1596a04070d7ac975534fef4e6e5f924a166b90558521f1912827906a87/modelcif-1.2.tar.gz',
    integrity: 'sha256:517d2a7be67c96fd56dcc3b50cf7bb0b130958c325653d9925f9a5dbfe151d78',
  },
  dependencyName: 'modelcif', dependencyVersion: '1.2', modulePath: 'modelcif/__init__.py',
  wheelFilename: /^modelcif-1\.2-(?:py3|py2\.py3)-none-any\.whl$/,
  prerequisites: [
    {
      // ANTLR source e4c1a74c66bd5290364ea2b36c97cd724b247357
      source: {
        filename: 'antlr4-python3-runtime-4.9.3.tar.gz',
        url: 'https://files.pythonhosted.org/packages/3e/38/7859ff46355f76f8d19459005ca000b6e7012f2f1ca597746cbcd1fbfe5e/antlr4-python3-runtime-4.9.3.tar.gz',
        integrity: 'sha256:f224469b4168294902bb1efa80a8bf7855f24c99aef99cbefc1bcd3cce77881b',
      },
      dependencyName: 'antlr4_python3_runtime', dependencyVersion: '4.9.3', modulePath: 'antlr4/__init__.py',
      wheelFilename: /^antlr4_python3_runtime-4\.9\.3-(?:py3|py2\.py3)-none-any\.whl$/,
    },
    {
      // FairScale source 50b06d251730ca6e9a7d0aea9fbba3ad9391c0d4
      source: {
        filename: 'fairscale-0.4.13.tar.gz',
        url: 'https://files.pythonhosted.org/packages/c1/08/b3334d7b543ac10dcb129cef4f84723ab696725512f18d69ab3a784b0bf5/fairscale-0.4.13.tar.gz',
        integrity: 'sha256:1b797825c427f5dba92253fd0d8daa574e8bd651a2423497775fab1b30cfb768',
      },
      dependencyName: 'fairscale', dependencyVersion: '0.4.13', modulePath: 'fairscale/__init__.py',
      wheelFilename: /^fairscale-0\.4\.13-(?:py3|py2\.py3)-none-any\.whl$/,
    },
  ],
})

const RECIPES: readonly ReviewedWheelRecipe[] = Object.freeze([
  Object.freeze({
    policy: 'tooluniverse-boltz-cp312-linux-x64-v1' as const,
    platform: 'linux' as const,
    pythonMajorMinor: '3.12',
    ...BOLTZ_SOURCE_SPEC,
  }),
  Object.freeze({
    policy: 'tooluniverse-boltz-win32-x64-v1' as const,
    platform: 'win32' as const,
    pythonMajorMinor: ['3.12', '3.11'],
    ...BOLTZ_SOURCE_SPEC,
  }),
  Object.freeze({
    policy: 'tooluniverse-borzoi-cp313-linux-x64-v1' as const,
    ...TOOLUNIVERSE_PYTHON_BUILD,
    serverName: 'tooluniverse-borzoi',
    source: toolUniverseBorzoiIntervaltreeSource,
    dependencyName: 'intervaltree', dependencyVersion: '3.1.0', modulePath: 'intervaltree/__init__.py',
    wheelFilename: /^intervaltree-3\.1\.0-(?:py3|py2\.py3)-none-any\.whl$/,
  }),
  Object.freeze({
    policy: 'tooluniverse-borzoi-cp313-win32-x64-v1' as const,
    ...TOOLUNIVERSE_PYTHON_BUILD_WIN,
    serverName: 'tooluniverse-borzoi',
    source: toolUniverseBorzoiIntervaltreeSource,
    dependencyName: 'intervaltree', dependencyVersion: '3.1.0', modulePath: 'intervaltree/__init__.py',
    wheelFilename: /^intervaltree-3\.1\.0-(?:py3|py2\.py3)-none-any\.whl$/,
  }),
  Object.freeze({
    policy: 'tooluniverse-milo-cp313-linux-x64-v1' as const,
    ...TOOLUNIVERSE_PYTHON_BUILD,
    serverName: 'tooluniverse-milo',
    source: toolUniverseBlitzGseaSource,
    dependencyName: 'blitzgsea', dependencyVersion: '1.3.54', modulePath: 'blitzgsea/__init__.py',
    wheelFilename: /^blitzgsea-1\.3\.54-py3-none-any\.whl$/,
  }),
  Object.freeze({
    policy: 'tooluniverse-milo-cp313-win32-x64-v1' as const,
    ...TOOLUNIVERSE_PYTHON_BUILD_WIN,
    serverName: 'tooluniverse-milo',
    source: toolUniverseBlitzGseaSource,
    dependencyName: 'blitzgsea', dependencyVersion: '1.3.54', modulePath: 'blitzgsea/__init__.py',
    wheelFilename: /^blitzgsea-1\.3\.54-py3-none-any\.whl$/,
  }),
  Object.freeze({
    policy: 'tooluniverse-macs3-3.0.4-cp313-linux-x64-v1' as const,
    ...TOOLUNIVERSE_PYTHON_BUILD,
    serverName: 'tooluniverse-macs3',
    source: toolUniverseMacs3Source,
    dependencyName: 'macs3', dependencyVersion: '3.0.4', modulePath: 'MACS3/__init__.py',
    wheelFilename: /^macs3-3\.0\.4-cp313-cp313-linux_x86_64\.whl$/,
    buildRequirements: toolUniverseMacs3BuildWheels,
    prerequisites: [Object.freeze({
      source: toolUniverseCykhashSource,
      dependencyName: 'cykhash', dependencyVersion: '2.0.1', modulePath: 'cykhash/__init__.py',
      wheelFilename: /^cykhash-2\.0\.1-cp313-cp313-linux_x86_64\.whl$/,
    })],
  }),
  Object.freeze({
    policy: 'tooluniverse-scanvi-cp313-linux-x64-v1' as const,
    ...TOOLUNIVERSE_PYTHON_BUILD,
    ...DOCREP_WHEEL,
    serverName: 'tooluniverse-scanvi',
  }),
  Object.freeze({
    policy: 'tooluniverse-scanvi-cp313-win32-x64-v1' as const,
    ...TOOLUNIVERSE_PYTHON_BUILD_WIN,
    ...DOCREP_WHEEL,
    serverName: 'tooluniverse-scanvi',
  }),
  Object.freeze({
    policy: 'tooluniverse-cell2location-cp313-linux-x64-v1' as const,
    ...TOOLUNIVERSE_PYTHON_BUILD,
    serverName: 'tooluniverse-cell2location',
    source: toolUniverseCell2locationSource,
    sourceEdit: cell2locationHeadlessEdit,
    dependencyName: 'cell2location', dependencyVersion: '0.1.5', modulePath: 'cell2location/__init__.py',
    wheelFilename: /^cell2location-0\.1\.5-py3-none-any\.whl$/,
    prerequisites: [DOCREP_WHEEL],
  }),
  Object.freeze({
    policy: 'tooluniverse-cell2location-cp313-win32-x64-v1' as const,
    ...TOOLUNIVERSE_PYTHON_BUILD_WIN,
    serverName: 'tooluniverse-cell2location',
    source: toolUniverseCell2locationSource,
    sourceEdit: cell2locationHeadlessEdit,
    dependencyName: 'cell2location', dependencyVersion: '0.1.5', modulePath: 'cell2location/__init__.py',
    wheelFilename: /^cell2location-0\.1\.5-py3-none-any\.whl$/,
    prerequisites: [DOCREP_WHEEL],
  }),
  Object.freeze({
    policy: 'omicverse-2.3.1-asciitree-0.3.3-win313-reviewed-wheel-v1' as const,
    root: Object.freeze({ packageName: 'omicverse', version: '2.3.1', integrity: 'sha256:e1e456c0a8a5c4ea0b257243fa660b8594913492a1efe232e3078640f597e1a9' }),
    platform: 'win32' as const, arch: 'x64', type: 'mcp' as const,
    entrypoints: Object.freeze(['omicverse']), pythonMajorMinor: '3.13',
    source: Object.freeze({
      filename: 'asciitree-0.3.3.tar.gz',
      url: 'https://files.pythonhosted.org/packages/2d/6a/885bc91484e1aa8f618f6f0228d76d0e67000b0fdd6090673b777e311913/asciitree-0.3.3.tar.gz',
      integrity: 'sha256:4aa4b9b649f85e3fcb343363d97564aa1fb62e249677f2e18a96765145cc0f6e',
    }),
    dependencyName: 'asciitree', dependencyVersion: '0.3.3', modulePath: 'asciitree/__init__.py',
    wheelFilename: /^asciitree-0\.3\.3-py3-none-any\.whl$/,
  }),
  Object.freeze({
    policy: 'synergy-age-0.1.0-cli-win-unicode-console-0.5-reviewed-wheel-v1' as const,
    root: Object.freeze({ packageName: 'synergy-age-mcp', version: '0.1.0', integrity: 'sha256:c791eec125d6d6531e917695feea8ce2fb81f987407d8e0784ff6a9eaa10e900' }),
    platform: 'win32' as const, arch: 'x64', type: 'cli' as const,
    entrypoints: Object.freeze(['server', 'sse', 'stdio', 'synergy-age-mcp']),
    source: Object.freeze({
      filename: 'win_unicode_console-0.5.zip',
      url: 'https://files.pythonhosted.org/packages/89/8d/7aad74930380c8972ab282304a2ff45f3d4927108bb6693cabcc9fc6a099/win_unicode_console-0.5.zip',
      integrity: 'sha256:d4142d4d56d46f449d6f00536a73625a871cba040f0bc1a2e305a04578f07d1e',
    }),
    dependencyName: 'win_unicode_console', dependencyVersion: '0.5', modulePath: 'win_unicode_console/__init__.py',
    wheelFilename: /^win_unicode_console-0\.5-(?:py3|py2\.py3)-none-any\.whl$/,
  }),
  Object.freeze({
    policy: 'opengenes-0.2.0-cli-win-unicode-console-0.5-reviewed-wheel-v1' as const,
    root: Object.freeze({ packageName: 'opengenes-mcp', version: '0.2.0', integrity: 'sha256:65ddc7ad501c12e1b5779b8bf62e04d2a95fc226fe16f8fea3ca2cd524858837' }),
    platform: 'win32' as const, arch: 'x64', type: 'cli' as const,
    entrypoints: Object.freeze(['opengenes-mcp', 'opengenes-mcp-run', 'opengenes-mcp-sse', 'opengenes-mcp-stdio']),
    source: Object.freeze({
      filename: 'win_unicode_console-0.5.zip',
      url: 'https://files.pythonhosted.org/packages/89/8d/7aad74930380c8972ab282304a2ff45f3d4927108bb6693cabcc9fc6a099/win_unicode_console-0.5.zip',
      integrity: 'sha256:d4142d4d56d46f449d6f00536a73625a871cba040f0bc1a2e305a04578f07d1e',
    }),
    dependencyName: 'win_unicode_console', dependencyVersion: '0.5', modulePath: 'win_unicode_console/__init__.py',
    wheelFilename: /^win_unicode_console-0\.5-(?:py3|py2\.py3)-none-any\.whl$/,
  }),
  Object.freeze({
    policy: 'chatspatial-1.5.3-docrep-0.3.2-reviewed-wheel-v1' as const,
    root: Object.freeze({ packageName: 'chatspatial', version: '1.5.3', integrity: 'sha256:1db25c41b709559917bf635d0b116e44e68f21294fa043ded1c7909058d19dd1' }),
    ...DOCREP_WHEEL,
  }),
  Object.freeze({
    policy: 'pubmed-0.1.16-docopt-0.6.2-reviewed-wheel-v1' as const,
    root: Object.freeze({ packageName: 'mcp-simple-pubmed', version: '0.1.16', integrity: 'sha256:cfbf39d3e31161bbd9abdec53a9789505f4d26bbcc1f4e255d78157f7247deba' }),
    source: Object.freeze({
      filename: 'docopt-0.6.2.tar.gz',
      url: 'https://files.pythonhosted.org/packages/a2/55/8f8cab2afd404cf578136ef2cc5dfb50baa1761b68c9da1fb1e4eed343c9/docopt-0.6.2.tar.gz',
      integrity: 'sha256:49b3a825280bd66b3aa83585ef59c4a8c82f2c8a522dbe754a8bc8d08c85c491',
    }),
    dependencyName: 'docopt', dependencyVersion: '0.6.2', modulePath: 'docopt.py',
    wheelFilename: /^docopt-0\.6\.2-(?:py3|py2\.py3)-none-any\.whl$/,
  }),
  Object.freeze({
    policy: 'biothings-0.1.6-win-unicode-console-0.5-reviewed-wheel-v1' as const,
    root: Object.freeze({ packageName: 'biothings-mcp', version: '0.1.6', integrity: 'sha256:3714ce79d19f70dfefcf0ef4cd71ffd04fc60ca54d99aac45af78564b6b8e807' }),
    platform: 'win32' as const,
    source: Object.freeze({
      filename: 'win_unicode_console-0.5.zip',
      url: 'https://files.pythonhosted.org/packages/89/8d/7aad74930380c8972ab282304a2ff45f3d4927108bb6693cabcc9fc6a099/win_unicode_console-0.5.zip',
      integrity: 'sha256:d4142d4d56d46f449d6f00536a73625a871cba040f0bc1a2e305a04578f07d1e',
    }),
    dependencyName: 'win_unicode_console', dependencyVersion: '0.5', modulePath: 'win_unicode_console/__init__.py',
    wheelFilename: /^win_unicode_console-0\.5-(?:py3|py2\.py3)-none-any\.whl$/,
  }),
  Object.freeze({
    policy: 'gget-0.3.1-win-unicode-console-0.5-reviewed-wheel-v1' as const,
    root: Object.freeze({ packageName: 'gget-mcp', version: '0.3.1', integrity: 'sha256:a7a4e28df2614d9e59940a269b36de9f4972a6c011c6b90090189219c6ff63bb' }),
    platform: 'win32' as const, arch: 'x64',
    entrypoints: Object.freeze(['gget-mcp', 'server', 'stdio', 'sse']),
    source: Object.freeze({
      filename: 'win_unicode_console-0.5.zip',
      url: 'https://files.pythonhosted.org/packages/89/8d/7aad74930380c8972ab282304a2ff45f3d4927108bb6693cabcc9fc6a099/win_unicode_console-0.5.zip',
      integrity: 'sha256:d4142d4d56d46f449d6f00536a73625a871cba040f0bc1a2e305a04578f07d1e',
    }),
    dependencyName: 'win_unicode_console', dependencyVersion: '0.5', modulePath: 'win_unicode_console/__init__.py',
    wheelFilename: /^win_unicode_console-0\.5-(?:py3|py2\.py3)-none-any\.whl$/,
  }),
])
const BUILD_REQUIREMENTS: readonly PinnedArtifact[] = Object.freeze([
  Object.freeze({
    filename: 'setuptools-80.9.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/a3/dc/17031897dae0efacfea57dfd3a82fdd2a2aeb58e0ff71b77b87e44edc772/setuptools-80.9.0-py3-none-any.whl',
    integrity: 'sha256:062d34222ad13e0cc312a4c02d73f059e86a4acbfbdea8f8f76b28c99f306922',
  }),
  Object.freeze({
    filename: 'wheel-0.45.1-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/0b/2c/87f3254fd8ffd29e4c02732eee68a83a1d3c346ae39bc6822dcbcb697f2b/wheel-0.45.1-py3-none-any.whl',
    integrity: 'sha256:708e7481cc80179af0e556bbf0cc00b8444c7321e2700b8d8580231d13017248',
  }),
])

export interface ReviewedPythonWheelEvidence {
  policy: ReviewedWheelPolicy
  root: { packageName: string; version: string; integrity: string }
  source: PinnedArtifact
  sourceEdit?: typeof cell2locationHeadlessEdit
  buildRequirements: readonly PinnedArtifact[]
  buildPython: string
  buildPip: string
  platform: string
  sourceDateEpoch: number
  wheel: { filename: string; integrity: string }
  commands: string[][]
}

export interface ReviewedPythonWheelOptions {
  type?: string
  entrypoint?: string
  serverName?: string
  packageName: string
  version: string
  integrity: string
  basePython: readonly string[]
  cwd: string
  artifactDirectory: string
  fetch?: typeof globalThis.fetch
  run?: typeof run
  env?: NodeJS.ProcessEnv
}

function isChild(root: string, child: string): boolean {
  const path = relative(root, child)
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

async function checkedArtifactDirectory(cwd: string, artifactDirectory: string): Promise<void> {
  if (!isChild(cwd, artifactDirectory)) throw new Error('reviewed Python wheel artifacts must be inside staging cwd')
  const root = await lstat(cwd)
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('reviewed Python wheel staging cwd must be a real directory')
  let directory = cwd
  for (const part of relative(cwd, artifactDirectory).split(sep)) {
    directory = join(directory, part)
    await mkdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('reviewed Python wheel artifact directory must not contain symlinks')
  }
  if (!isChild(await realpath(cwd), await realpath(artifactDirectory))) throw new Error('reviewed Python wheel artifact directory escapes staging cwd')
}

async function* checkedArtifactChunks(response: Response, filename: string, limit: number, expectedSize?: number) {
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`could not download reviewed Python artifact ${filename}: HTTP ${response.status}`)
  }
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) > limit) {
    await response.body?.cancel()
    throw new Error(`reviewed Python artifact exceeds the byte limit: ${filename}`)
  }
  const body = response.body
  if (body === null) throw new Error('reviewed Python artifact body is empty')
  const reader = body.getReader()
  let size = 0
  let finished = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        finished = true
        break
      }
      size += value.byteLength
      if (size > limit) throw new Error(`reviewed Python artifact exceeds the byte limit: ${filename}`)
      yield value
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  if (expectedSize !== undefined && size !== expectedSize) throw new Error(`reviewed Python artifact size mismatch: ${filename}`)
}

// A failed producer can reject pipeline() before the asynchronous file
// open completes. Wait for close before cleanup so that a later open cannot
// recreate a partial file after removal. Never remove another writer's file.
async function writeArtifactChunks(chunks: AsyncIterable<Uint8Array>, target: string) {
  const output = createWriteStream(target, { flags: 'wx', mode: 0o600 })
  let created = false
  output.once('open', () => { created = true })
  const closed = new Promise<void>(resolve => output.once('close', resolve))
  try {
    await pipeline(chunks, output)
  } catch (error) {
    await closed
    if (created) await rm(target, { force: true })
    throw error
  }
}

export async function writeVerifiedArtifact(chunks: AsyncIterable<Uint8Array>, artifact: Pick<PinnedArtifact,'integrity'|'filename'>, target: string) {
  async function* verified() {
    const hash = createHash('sha256')
    for await (const chunk of chunks) {
      hash.update(chunk)
      yield chunk
    }
    if (`sha256:${hash.digest('hex')}` !== artifact.integrity) throw new Error(`reviewed Python artifact SHA-256 mismatch: ${artifact.filename}`)
  }
  await writeArtifactChunks(verified(), target)
}

function isTransientDownloadError(error: unknown, deadline: AbortSignal): boolean {
  if (deadline.aborted) return false
  // Source validation (including a rejected release redirect) and local
  // filesystem failures cannot be resolved by repeating the HTTP request.
  if (error instanceof Error && 'code' in error &&
      ['ERR_ASSERTION', 'EEXIST', 'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'ENOENT', 'ENOTDIR'].includes(String(error.code))) return false
  const message = error instanceof Error ? error.message : String(error)
  if (/unexpected byte range|exceeds the byte limit|SHA-256 mismatch|HTTP 4\d\d/i.test(message)) return false
  return true
}

async function downloadReviewedArtifactParts(
  artifact: PinnedArtifact & { readonly bytes: number; readonly downloadParts: number },
  directory: string, target: string, fetcher: typeof globalThis.fetch, deadline: AbortSignal,
) {
  const { bytes, downloadParts: count } = artifact
  if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(count) || count < 2 || count > 16 || bytes < count) {
    throw new Error('Invalid reviewed Python artifact range configuration')
  }
  const ranges = Array.from({ length: count }, (_, index) => ({
    start: Math.floor(index * bytes / count),
    end: Math.floor((index + 1) * bytes / count) - 1,
  }))
  const controller = new AbortController()
  const signal = AbortSignal.any([deadline, controller.signal])
  const request = ({ start, end }: (typeof ranges)[number]) => fetcher(artifact.url, {
    redirect: 'error', signal, headers: { Range: `bytes=${start}-${end}` },
  })
  let first: Response | undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      first = await request(ranges[0]!)
      break
    } catch (error) {
      if (attempt === 2 || !isTransientDownloadError(error, deadline)) throw error
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)))
    }
  }
  if (first!.status === 200) {
    await writeVerifiedArtifact(checkedArtifactChunks(first!, artifact.filename, bytes, bytes), artifact, target)
    return
  }
  const temporary = await mkdtemp(join(directory, '.reviewed-parts-'))
  const parts = ranges.map((_, index) => join(temporary, String(index)))
  try {
    let cursor = 0
    const workerCount = Math.min(4, ranges.length)
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (!controller.signal.aborted) {
        const index = cursor++
        if (index >= ranges.length) return
        const range = ranges[index]!
        const size = range.end - range.start + 1
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const response = index === 0 && attempt === 0 ? first! : await request(range)
            if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${range.start}-${range.end}/${bytes}`) {
              await response.body?.cancel()
              throw new Error(`reviewed Python artifact returned an unexpected byte range: ${artifact.filename}`)
            }
            await writeArtifactChunks(checkedArtifactChunks(response, artifact.filename, size, size), parts[index]!)
            break
          } catch (error) {
            if (attempt === 2 || !isTransientDownloadError(error, deadline) || controller.signal.aborted) {
              controller.abort(error)
              return
            }
            await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)))
          }
        }
      }
    }))
    controller.signal.throwIfAborted()
    async function* assembled() {
      for (const part of parts) yield* createReadStream(part)
    }
    await writeVerifiedArtifact(assembled(), artifact, target)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

export async function downloadReviewedPythonArtifact(artifact: PinnedArtifact, directory: string, fetcher: typeof globalThis.fetch): Promise<string> {
  if (!artifact.filename || artifact.filename === '.' || artifact.filename === '..' || /[\\/\0:]/.test(artifact.filename)) {
    throw new Error('Invalid reviewed Python artifact filename')
  }
  const limit = artifact.bytes ?? 16 * 1024 * 1024
  const timeout = artifact.downloadTimeoutMs ?? (limit > 64 * 1024 * 1024 ? 600_000 : 120_000)
  const signal = AbortSignal.timeout(timeout)
  const target = join(directory, artifact.filename)
  if (artifact.downloadParts !== undefined) {
    if (artifact.bytes === undefined) throw new Error('Reviewed Python artifact ranges require an exact byte count')
    await downloadReviewedArtifactParts({ ...artifact, bytes: artifact.bytes, downloadParts: artifact.downloadParts },
      directory, target, fetcher, signal)
  } else {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetcher(artifact.url, { redirect: 'error', signal })
        await writeVerifiedArtifact(checkedArtifactChunks(response, artifact.filename, limit, artifact.bytes), artifact, target)
        break
      } catch (error) {
        if (attempt === 2 || !isTransientDownloadError(error, signal)) throw error
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)))
      }
    }
  }
  return target
}

function buildEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => !/^(?:PIP_|PYTHON|VIRTUAL_ENV$|SETUPTOOLS_|DISTUTILS_|_PYTHON)/i.test(name)))
  return { ...env, PIP_CONFIG_FILE: process.platform === 'win32' ? 'NUL' : '/dev/null', PIP_NO_INDEX: '1', PIP_NO_CACHE_DIR: '1', PYTHONNOUSERSITE: '1', SOURCE_DATE_EPOCH: '315532800' }
}

/** Match an actually inspected stable interpreter version to an audited minor. */
export function reviewedWheelRuntimeMatches(buildPython: string, requiredMinor: string | readonly string[]): boolean {
  const actual = /^Python ([0-9]+\.[0-9]+)\.[0-9]+$/.exec(buildPython.trim())?.[1]
  return actual !== undefined && (Array.isArray(requiredMinor) ? requiredMinor.includes(actual) : actual === requiredMinor)
}

/**
 * A narrow, source-reviewed exception to wheel-only dependency resolution.
 * This does not accept caller-provided source recipes or build dependencies.
 * The caller owns staging cleanup and records the returned evidence in its receipt.
 */
export async function prepareReviewedPythonWheels(options: ReviewedPythonWheelOptions): Promise<ReviewedPythonWheelEvidence[]> {
  const recipe = RECIPES.find(candidate => options.packageName === candidate.root.packageName
    && options.version === candidate.root.version && options.integrity === candidate.root.integrity
    && (candidate.platform === undefined || candidate.platform === process.platform)
    && (candidate.arch === undefined || candidate.arch === process.arch)
    && (candidate.type === undefined || candidate.type === options.type)
    && (candidate.serverName === undefined || candidate.serverName === options.serverName)
    && (candidate.entrypoints === undefined || candidate.entrypoints.includes(options.entrypoint ?? '')))
  if (recipe === undefined) return []
  if (options.basePython.length === 0 || options.basePython.some(arg => !arg || arg.includes('\0'))) throw new Error('reviewed Python wheel build requires a Python command')
  const cwd = resolve(options.cwd)
  const artifactDirectory = resolve(options.artifactDirectory)
  await checkedArtifactDirectory(cwd, artifactDirectory)
  const buildRoot = await mkdtemp(join(cwd, `reviewed-${recipe.dependencyName}-`))
  const inputs = join(buildRoot, 'inputs')
  const output = join(buildRoot, 'wheelhouse')
  await mkdir(inputs)
  await mkdir(output)
  const fetcher = options.fetch ?? globalThis.fetch
  // Verify every executable input before starting the interpreter or backend.
  const builds = [...(recipe.prerequisites ?? []), recipe]
  const sources: string[] = []
  for (const build of builds) sources.push(await downloadReviewedPythonArtifact(build.source, inputs, fetcher))
  const buildRequirements = recipe.buildRequirements ?? BUILD_REQUIREMENTS
  const requirements: string[] = []
  for (const artifact of buildRequirements) requirements.push(await downloadReviewedPythonArtifact(artifact, inputs, fetcher))
  const runner = options.run ?? run
  const env = buildEnvironment(options.env ?? process.env)
  const commands: string[][] = []
  const execute = async (argv: readonly string[], label: string, timeoutMs = 300_000): Promise<string> => {
    commands.push([...argv])
    const result = await runner(argv, { cwd: buildRoot, env, timeoutMs })
    if (result.exitCode !== 0) throw new Error(`reviewed ${recipe.dependencyName} wheel ${label} failed: ${(result.stderr.trim() || result.stdout.trim()).slice(-6000)}`)
    return (result.stdout.trim() || result.stderr.trim())
  }
  const buildPython = await execute([...options.basePython, '-I', '--version'], 'interpreter inspection')
  if (recipe.pythonMajorMinor !== undefined && !reviewedWheelRuntimeMatches(buildPython, recipe.pythonMajorMinor)) {
    const expectedMinor = Array.isArray(recipe.pythonMajorMinor) ? recipe.pythonMajorMinor.join('/') : recipe.pythonMajorMinor
    throw new Error(`reviewed ${recipe.dependencyName} wheel requires Python ${expectedMinor}; observed ${buildPython}`)
  }
  const venv = join(buildRoot, 'venv')
  await execute([...options.basePython, '-I', '-m', 'venv', '--copies', venv], 'build environment creation')
  const python = join(venv, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python')
  const buildPip = await execute([python, '-I', '-m', 'pip', '--version'], 'pip inspection')
  const pip = [python, '-I', '-m', 'pip']
  const common = ['--disable-pip-version-check', '--no-input', '--no-index', '--no-cache-dir', '--no-deps']
  await execute([...pip, 'install', ...common, '--only-binary=:all:', ...requirements], 'backend installation')
  const inspect = [
    'import email, pathlib, stat, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as archive:',
    '    names = archive.namelist()',
    '    assert len(names) == len(set(names)), "duplicate wheel members"',
    '    for item in archive.infolist():',
    '        path = pathlib.PurePosixPath(item.filename)',
    '        assert not path.is_absolute() and ".." not in path.parts and "\\\\" not in item.filename and ":" not in item.filename, "unsafe wheel member"',
    '        assert not stat.S_ISLNK(item.external_attr >> 16), "wheel symlink"',
    '    metadata = email.message_from_bytes(archive.read(sys.argv[2] + "-" + sys.argv[3] + ".dist-info/METADATA"))',
    '    assert metadata["Name"].lower().replace("-", "_") == sys.argv[2] and metadata["Version"] == sys.argv[3], "wrong wheel identity"',
    '    assert sys.argv[4] in names, "missing reviewed dependency module"',
    '    if len(sys.argv) == 6:',
    '        opencv = [req.replace(" ", "") for req in metadata.get_all("Requires-Dist", []) if req.lower().startswith("opencv-python")]',
    '        assert opencv == [sys.argv[5]], "unexpected OpenCV dependency in the cell2location wheel"',
    'print(sys.argv[2] + "==" + sys.argv[3] + " wheel metadata verified")',
  ].join('\n')
  const evidence: ReviewedPythonWheelEvidence[] = []
  for (const [index, build] of builds.entries()) {
    const timeoutMs = recipe.policy === 'tooluniverse-macs3-3.0.4-cp313-linux-x64-v1' ? 600_000 : 300_000
    let source = sources[index]!
    if (build.sourceEdit === cell2locationHeadlessEdit) {
      const edited = join(buildRoot, 'cell2location-headless')
      await execute([python, '-I', '-c', cell2locationHeadlessSourceScript, source, edited], 'source adaptation')
      source = join(edited, cell2locationSourceRoot)
    }
    await execute([...pip, 'wheel', ...common, '--no-build-isolation', '--wheel-dir', output, source], 'offline build', timeoutMs)
    const names = (await readdir(output)).filter(name => !evidence.some(row => row.wheel.filename === name))
    if (names.length !== 1 || !build.wheelFilename.test(names[0]!)) throw new Error(`reviewed ${build.dependencyName} build produced unexpected wheel artifacts`)
    const filename = names[0]!
    const built = join(output, filename)
    const info = await lstat(built)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024 * 1024) throw new Error(`reviewed ${build.dependencyName} wheel is not a bounded regular file`)
    const requirements = build.sourceEdit === cell2locationHeadlessEdit ? [cell2locationHeadlessRequirement] : []
    await execute([python, '-I', '-c', inspect, built, build.dependencyName, build.dependencyVersion, build.modulePath, ...requirements], 'artifact inspection')
    const integrity = `sha256:${createHash('sha256').update(await readFile(built)).digest('hex')}`
    await copyFile(built, join(artifactDirectory, filename), constants.COPYFILE_EXCL)
    evidence.push({
      policy: recipe.policy, root: { ...recipe.root }, source: { ...build.source },
      ...(build.sourceEdit === undefined ? {} : { sourceEdit: build.sourceEdit }),
      buildRequirements: buildRequirements.map(artifact => ({ ...artifact })), buildPython, buildPip,
      platform: `${process.platform}-${process.arch}`, sourceDateEpoch: 315532800,
      wheel: { filename, integrity }, commands,
    })
    if (index + 1 < builds.length) {
      await execute([...pip, 'install', ...common, '--only-binary=:all:', built], 'install reviewed build prerequisite')
    }
  }
  return evidence
}
