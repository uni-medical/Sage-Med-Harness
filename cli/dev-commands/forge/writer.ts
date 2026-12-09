import { createHash } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { stableJson } from '../../core/shared/stable-json.js'
import { planFromSpec, resolveSafeArchive, resolveSafeBinary, resolveSafeScript, resolveSafeTarball } from './spec.js'
import { managerSource, pluginSource } from './templates.js'
import type { ForgeSpec, ProviderPlan, VerificationReport } from './types.js'

const DSH_TOOLS_RANGE = '^0.1.0-rc.6'
const CORDIS_RANGE = '^4.0.1'

async function ensureEmptyDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
  if ((await readdir(path)).length > 0) throw new Error(`output directory is not empty: ${path}`)
}

async function runtimeHash(spec: ForgeSpec, specDirectory: string): Promise<string> {
  const hash = createHash('sha256').update(stableJson(spec.provider.runtime))
  if (spec.provider.runtime.kind === 'python' && spec.provider.runtime.entrypoint.kind === 'script') {
    hash.update(await readFile(await resolveSafeScript(specDirectory, spec.provider.runtime.entrypoint.path)))
  }
  if (spec.provider.runtime.kind === 'npm-cli' && spec.provider.runtime.source.kind === 'tarball') {
    hash.update(await readFile(await resolveSafeTarball(specDirectory, spec.provider.runtime.source.path)))
  }
  if (spec.provider.runtime.kind === 'binary-cli') {
    for (const artifact of spec.provider.runtime.artifacts) {
      if (artifact.source.kind === 'file') hash.update(await readFile(await resolveSafeBinary(specDirectory, artifact.source.path)))
    }
  }
  if (spec.provider.runtime.kind === 'archive-cli') {
    for (const artifact of spec.provider.runtime.artifacts) {
      if (artifact.source.kind === 'file') hash.update(await readFile(await resolveSafeArchive(specDirectory, artifact.source.path)))
    }
  }
  return hash.digest('hex').slice(0, 16)
}

function packageManifest(spec: ForgeSpec): unknown {
  const providerBin = `${spec.provider.id}-provider`
  return {
    name: spec.package.name,
    version: spec.package.version,
    description: spec.package.description,
    license: spec.package.license,
    type: 'module',
    main: './lib/index.js',
    exports: { '.': './lib/index.js', './provider.json': './provider.json' },
    bin: { [providerBin]: './bin/provider.mjs' },
    files: ['artifacts', 'bin/provider.mjs', 'cordis.patch.yml', 'lib/index.js', 'provider.json', 'python', 'README.md'],
    engines: { node: '>=22.19' },
    dependencies: {
      ...(spec.provider.runtime.kind === 'archive-cli' ? { tar: '7.5.22' } : {}),
    },
    peerDependencies: {
      '@deepseek-ai/cordis': CORDIS_RANGE,
      '@deepseek-ai/dsh-tools': DSH_TOOLS_RANGE,
    },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
}

function patchFile(spec: ForgeSpec): string {
  return `- insert:\n    - id: ${spec.provider.id}-tools\n      name: '${spec.package.name}'\n      inject: [tools, subprocess]\n      config:\n        maxOutputBytes: 1048576\n        graceMs: 2000\n`
}

function bundleReadme(spec: ForgeSpec): string {
  const bin = `${spec.provider.id}-provider`
  return `# ${spec.package.name}\n\n${spec.package.description}\n\n## Install\n\n\`\`\`sh\ndsh plugin --profile <profile> add ${spec.package.name}@${spec.package.version}\ndsh plugin --profile <profile> exec ${bin} setup\ndsh plugin --profile <profile> exec ${bin} doctor\n\`\`\`\n\nThe npm install adds the DSH Bundle. \`setup\` explicitly creates or checks the provider runtime; it is not an npm postinstall hook. Python providers use a provider- and runtime-hash-specific virtual environment under \`$DSH_HOME/providers\` (or \`~/.dsh/providers\`). npm CLI providers use an isolated npm project there and install with lifecycle scripts disabled. Binary CLI providers install one platform-matched SHA-256-pinned executable into an isolated directory. Archive CLI providers audit and extract one platform-matched tar.gz into an isolated directory. External CLI providers use the declared system command and report that weaker isolation in their receipt.\n`
}

/** Generate one deterministic, npm-compatible DSH Bundle. */
export async function writeBundle(spec: ForgeSpec, specDirectory: string, outputDirectory: string): Promise<ProviderPlan> {
  const output = resolve(outputDirectory)
  await ensureEmptyDirectory(output)
  const hash = await runtimeHash(spec, specDirectory)
  const plan = planFromSpec(spec, hash)
  await mkdir(join(output, 'bin'), { recursive: true })
  await mkdir(join(output, 'lib'), { recursive: true })
  await writeFile(join(output, 'package.json'), stableJson(packageManifest(spec)))
  await writeFile(join(output, 'provider.json'), stableJson(plan))
  await writeFile(join(output, 'cordis.patch.yml'), patchFile(spec))
  await writeFile(join(output, 'lib', 'index.js'), pluginSource())
  await writeFile(join(output, 'bin', 'provider.mjs'), managerSource())
  await writeFile(join(output, 'README.md'), bundleReadme(spec))
  if (spec.provider.runtime.kind === 'python' && spec.provider.runtime.entrypoint.kind === 'script') {
    await mkdir(join(output, 'python'), { recursive: true })
    const source = await resolveSafeScript(specDirectory, spec.provider.runtime.entrypoint.path)
    await copyFile(source, join(output, 'python', 'tool.py'))
  }
  if (spec.provider.runtime.kind === 'npm-cli' && spec.provider.runtime.source.kind === 'tarball') {
    await mkdir(join(output, 'artifacts'), { recursive: true })
    const source = await resolveSafeTarball(specDirectory, spec.provider.runtime.source.path)
    const digest = createHash('sha256').update(await readFile(source)).digest('hex')
    if (digest !== spec.provider.runtime.source.sha256) throw new Error('npm tarball SHA-256 does not match provider.runtime.source.sha256')
    await copyFile(source, join(output, 'artifacts', 'cli.tgz'))
  }
  if (spec.provider.runtime.kind === 'binary-cli') {
    for (const artifact of spec.provider.runtime.artifacts) {
      if (artifact.source.kind !== 'file') continue
      const source = await resolveSafeBinary(specDirectory, artifact.source.path)
      const bytes = await readFile(source)
      if (bytes.byteLength > spec.provider.runtime.maxBytes) throw new Error(`binary artifact exceeds maxBytes for ${artifact.platform}`)
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (digest !== artifact.source.sha256) throw new Error(`binary artifact SHA-256 does not match for ${artifact.platform}`)
      const directory = join(output, 'artifacts', artifact.platform)
      await mkdir(directory, { recursive: true })
      await copyFile(source, join(directory, artifact.executable))
    }
  }
  if (spec.provider.runtime.kind === 'archive-cli') {
    for (const artifact of spec.provider.runtime.artifacts) {
      if (artifact.source.kind !== 'file') continue
      const source = await resolveSafeArchive(specDirectory, artifact.source.path)
      const bytes = await readFile(source)
      if (bytes.byteLength > spec.provider.runtime.maxArchiveBytes) throw new Error(`archive artifact exceeds maxArchiveBytes for ${artifact.platform}`)
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (digest !== artifact.source.sha256) throw new Error(`archive artifact SHA-256 does not match for ${artifact.platform}`)
      const directory = join(output, 'artifacts', artifact.platform)
      await mkdir(directory, { recursive: true })
      await copyFile(source, join(directory, 'archive.tar.gz'))
    }
  }
  const report: VerificationReport = {
    schemaVersion: 1,
    bundle: spec.package.name,
    conversion: { status: 'passed', checks: ['spec validated', 'fixed-path writer completed', `runtime plan ${hash}`] },
    artifact: { status: 'not-run', checks: [] },
    install: { status: 'not-run', checks: [] },
    runtime: { status: 'not-run', checks: [] },
    scientific: { status: 'not-run', checks: ['technical runtime verification does not establish scientific validity'] },
  }
  await writeFile(join(output, 'verification-report.json'), stableJson(report))
  const manager = await stat(join(output, 'bin', 'provider.mjs'))
  if (!manager.isFile()) throw new Error('generated provider manager is missing')
  return plan
}
