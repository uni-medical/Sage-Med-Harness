// LOCKED: false
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { run } from '../shared/process.js'

interface PinnedArtifact {
  readonly filename: string
  readonly url: string
  readonly integrity: string
}

type ReviewedWheelPolicy = 'omicverse-2.3.1-asciitree-0.3.3-win313-reviewed-wheel-v1' | 'synergy-age-0.1.0-cli-win-unicode-console-0.5-reviewed-wheel-v1' | 'opengenes-0.2.0-cli-win-unicode-console-0.5-reviewed-wheel-v1' | 'pubmed-0.1.16-docopt-0.6.2-reviewed-wheel-v1' | 'biothings-0.1.6-win-unicode-console-0.5-reviewed-wheel-v1' | 'chatspatial-1.5.3-docrep-0.3.2-reviewed-wheel-v1' | 'gget-0.3.1-win-unicode-console-0.5-reviewed-wheel-v1'
interface ReviewedWheelRecipe {
  readonly policy: ReviewedWheelPolicy
  readonly root: { readonly packageName: string; readonly version: string; readonly integrity: string }
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly type?: 'cli' | 'mcp'
  readonly entrypoints?: readonly string[]
  readonly pythonMajorMinor?: string
  readonly source: PinnedArtifact
  readonly dependencyName: string
  readonly dependencyVersion: string
  readonly modulePath: string
  readonly wheelFilename: RegExp
}

const RECIPES: readonly ReviewedWheelRecipe[] = Object.freeze([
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
    source: Object.freeze({
      filename: 'docrep-0.3.2.tar.gz',
      url: 'https://files.pythonhosted.org/packages/44/8e/250fab1cafeea43f4eb11f1d64cd6313f639965ff62cb0d9da3883655781/docrep-0.3.2.tar.gz',
      integrity: 'sha256:ed8a17e201abd829ef8da78a0b6f4d51fb99a4cbd0554adbed3309297f964314',
    }),
    dependencyName: 'docrep', dependencyVersion: '0.3.2', modulePath: 'docrep/__init__.py',
    wheelFilename: /^docrep-0\.3\.2-(?:py3|py2\.py3)-none-any\.whl$/,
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
    platform: 'win32' as const, arch: 'x64', type: 'cli' as const,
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

async function downloadPinned(artifact: PinnedArtifact, directory: string, fetcher: typeof globalThis.fetch): Promise<string> {
  const response = await fetcher(artifact.url, { redirect: 'error', signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error(`could not download reviewed Python artifact ${artifact.filename}: HTTP ${response.status}`)
  const limit = 16 * 1024 * 1024
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) > limit) {
    await response.body?.cancel()
    throw new Error('reviewed Python artifact exceeds 16 MiB')
  }
  if (response.body === null) throw new Error('reviewed Python artifact body is empty')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new Error('reviewed Python artifact exceeds 16 MiB')
      }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const bytes = Buffer.concat(chunks)
  if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== artifact.integrity) throw new Error(`reviewed Python artifact SHA-256 mismatch: ${artifact.filename}`)
  const target = join(directory, artifact.filename)
  await writeFile(target, bytes, { flag: 'wx' })
  return target
}

function buildEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => !/^(?:PIP_|PYTHON|VIRTUAL_ENV$|SETUPTOOLS_|DISTUTILS_|_PYTHON)/i.test(name)))
  return { ...env, PIP_CONFIG_FILE: process.platform === 'win32' ? 'NUL' : '/dev/null', PIP_NO_INDEX: '1', PIP_NO_CACHE_DIR: '1', PYTHONNOUSERSITE: '1', SOURCE_DATE_EPOCH: '315532800' }
}

/** Match an actually inspected stable interpreter version to an audited minor. */
export function reviewedWheelRuntimeMatches(buildPython: string, requiredMinor: string): boolean {
  return /^Python ([0-9]+\.[0-9]+)\.[0-9]+$/.exec(buildPython.trim())?.[1] === requiredMinor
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
  const source = await downloadPinned(recipe.source, inputs, fetcher)
  const requirements: string[] = []
  for (const artifact of BUILD_REQUIREMENTS) requirements.push(await downloadPinned(artifact, inputs, fetcher))
  const runner = options.run ?? run
  const env = buildEnvironment(options.env ?? process.env)
  const commands: string[][] = []
  const execute = async (argv: readonly string[], label: string): Promise<string> => {
    commands.push([...argv])
    const result = await runner(argv, { cwd: buildRoot, env, timeoutMs: 300_000 })
    if (result.exitCode !== 0) throw new Error(`reviewed ${recipe.dependencyName} wheel ${label} failed: ${(result.stderr.trim() || result.stdout.trim()).slice(-6000)}`)
    return (result.stdout.trim() || result.stderr.trim())
  }
  const buildPython = await execute([...options.basePython, '-I', '--version'], 'interpreter inspection')
  if (recipe.pythonMajorMinor !== undefined && !reviewedWheelRuntimeMatches(buildPython, recipe.pythonMajorMinor)) {
    throw new Error(`reviewed ${recipe.dependencyName} wheel requires Python ${recipe.pythonMajorMinor}; observed ${buildPython}`)
  }
  const venv = join(buildRoot, 'venv')
  await execute([...options.basePython, '-I', '-m', 'venv', '--copies', venv], 'build environment creation')
  const python = join(venv, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python')
  const buildPip = await execute([python, '-I', '-m', 'pip', '--version'], 'pip inspection')
  const pip = [python, '-I', '-m', 'pip']
  const common = ['--disable-pip-version-check', '--no-input', '--no-index', '--no-cache-dir', '--no-deps']
  await execute([...pip, 'install', ...common, '--only-binary=:all:', ...requirements], 'backend installation')
  await execute([...pip, 'wheel', ...common, '--no-build-isolation', '--wheel-dir', output, source], 'offline build')
  const names = await readdir(output)
  if (names.length !== 1 || !recipe.wheelFilename.test(names[0]!)) throw new Error(`reviewed ${recipe.dependencyName} build produced unexpected wheel artifacts`)
  const filename = names[0]!
  const built = join(output, filename)
  const info = await lstat(built)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024 * 1024) throw new Error(`reviewed ${recipe.dependencyName} wheel is not a bounded regular file`)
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
    'print(sys.argv[2] + "==" + sys.argv[3] + " wheel metadata verified")',
  ].join('\n')
  await execute([python, '-I', '-c', inspect, built, recipe.dependencyName, recipe.dependencyVersion, recipe.modulePath], 'artifact inspection')
  const integrity = `sha256:${createHash('sha256').update(await readFile(built)).digest('hex')}`
  await copyFile(built, join(artifactDirectory, filename), constants.COPYFILE_EXCL)
  return [{
    policy: recipe.policy, root: { ...recipe.root }, source: { ...recipe.source },
    buildRequirements: BUILD_REQUIREMENTS.map(artifact => ({ ...artifact })), buildPython, buildPip,
    platform: `${process.platform}-${process.arch}`, sourceDateEpoch: 315532800,
    wheel: { filename, integrity }, commands,
  }]
}
