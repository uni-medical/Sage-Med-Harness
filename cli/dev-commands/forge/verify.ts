import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { dshArgv, npmArgv, run } from '../../core/shared/process.js'
import { stableJson } from '../../core/shared/stable-json.js'
import type { ProviderPlan, VerificationLayer, VerificationReport } from './types.js'

function passed(...checks: string[]): VerificationLayer {
  return { status: 'passed', checks }
}

function failed(error: unknown, ...checks: string[]): VerificationLayer {
  return { status: 'failed', checks, error: error instanceof Error ? error.message : String(error) }
}

async function assertFiles(bundle: string, plan: ProviderPlan): Promise<string[]> {
  const visit = async (directory: string, prefix = ''): Promise<string[]> => {
    const entries = await readdir(directory, { withFileTypes: true })
    const files: string[] = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw new Error(`generated bundle contains a symlink: ${join(prefix, entry.name)}`)
      const relative = join(prefix, entry.name).replaceAll('\\', '/')
      if (entry.isDirectory()) files.push(...await visit(join(directory, entry.name), relative))
      else if (entry.isFile()) files.push(relative)
      else throw new Error(`generated bundle contains an unsupported file: ${relative}`)
    }
    return files
  }
  const actual = (await visit(bundle)).sort()
  const expected = [
    'README.md',
    'bin/provider.mjs',
    'cordis.patch.yml',
    'lib/index.js',
    'package.json',
    'provider.json',
    'verification-report.json',
    ...(plan.runtime.kind === 'python' && plan.runtime.entrypoint.kind === 'script' ? ['python/tool.py'] : []),
    ...(plan.runtime.kind === 'npm-cli' && plan.runtime.source.kind === 'tarball' ? ['artifacts/cli.tgz'] : []),
    ...(plan.runtime.kind === 'binary-cli'
      ? plan.runtime.artifacts.filter(artifact => artifact.source.kind === 'file').map(artifact => `artifacts/${artifact.platform}/${artifact.executable}`)
      : []),
    ...(plan.runtime.kind === 'archive-cli'
      ? plan.runtime.artifacts.filter(artifact => artifact.source.kind === 'file').map(artifact => `artifacts/${artifact.platform}/archive.tar.gz`)
      : []),
  ].sort()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`bundle file allowlist mismatch: ${actual.join(', ')}`)
  return actual
}

async function verifyArtifact(bundle: string, plan: ProviderPlan): Promise<VerificationLayer> {
  try {
    const files = await assertFiles(bundle, plan)
    const manifest = JSON.parse(await readFile(join(bundle, 'package.json'), 'utf8')) as Record<string, unknown>
    const dsh = manifest.dsh as { bundle?: { patch?: unknown } } | undefined
    if (dsh?.bundle?.patch !== './cordis.patch.yml') throw new Error('package.json does not declare dsh.bundle.patch')
    const packed = await run(npmArgv('pack', '--dry-run', '--json'), { cwd: bundle })
    if (packed.exitCode !== 0) throw new Error(`npm pack failed: ${packed.stderr.trim()}`)
    const packData = JSON.parse(packed.stdout) as Array<{ files?: Array<{ path: string }> }>
    const packedFiles = packData[0]?.files?.map(file => file.path).sort()
    if (packedFiles === undefined || packedFiles.includes('verification-report.json')) throw new Error('npm pack file list is missing or includes the local verification report')
    return passed(`file allowlist passed (${files.length} files)`, `npm pack dry-run passed (${packedFiles.length} published files)`)
  } catch (error) {
    return failed(error)
  }
}

async function verifyInstall(bundle: string, dshHome: string): Promise<VerificationLayer> {
  try {
    const env = { ...process.env, DSH_HOME: dshHome }
    const dsh = await dshArgv(bundle)
    const install = await run([...dsh, 'plugin', '--profile', 'forge-verify', 'add', bundle], { cwd: bundle, env, timeoutMs: 300_000 })
    if (install.exitCode !== 0) throw new Error(`fresh-profile install failed: ${install.stderr.trim() || install.stdout.trim()}`)
    const dump = await run([...dsh, '--profile', 'forge-verify', '--dump-config'], { cwd: bundle, env })
    if (dump.exitCode !== 0) throw new Error(`fresh-profile config load failed: ${dump.stderr.trim() || dump.stdout.trim()}`)
    const manifest = JSON.parse(await readFile(join(bundle, 'package.json'), 'utf8')) as { name: string }
    if (!dump.stdout.includes(manifest.name)) throw new Error('fresh-profile config does not contain the generated bundle plugin')
    const profileDirectory = join(dshHome, 'profiles', 'forge-verify')
    const load = await run([
      process.execPath,
      '--input-type=module',
      '--eval',
      `await import(${JSON.stringify(manifest.name)})`,
    ], { cwd: profileDirectory, env })
    if (load.exitCode !== 0) throw new Error(`installed plugin module failed to load: ${load.stderr.trim() || load.stdout.trim()}`)
    return passed('installed into an empty temporary DSH_HOME', 'composed config contains generated plugin', 'installed Cordis plugin module loaded')
  } catch (error) {
    return failed(error)
  }
}

async function verifyRuntime(bundle: string, dshHome: string, installed: boolean): Promise<VerificationLayer> {
  try {
    const env = { ...process.env, DSH_HOME: dshHome }
    const manifest = JSON.parse(await readFile(join(bundle, 'package.json'), 'utf8')) as { bin?: Record<string, string> }
    const providerBin = Object.keys(manifest.bin ?? {})[0]
    let setupArgv: string[]
    let doctorArgv: string[]
    if (installed) {
      if (providerBin === undefined) throw new Error('generated package does not declare a provider manager bin')
      const dsh = await dshArgv(bundle)
      setupArgv = [...dsh, 'plugin', '--profile', 'forge-verify', 'exec', providerBin, 'setup']
      doctorArgv = [...dsh, 'plugin', '--profile', 'forge-verify', 'exec', providerBin, 'doctor']
    } else {
      const manager = join(bundle, 'bin', 'provider.mjs')
      setupArgv = [process.execPath, manager, 'setup']
      doctorArgv = [process.execPath, manager, 'doctor']
    }
    const setup = await run(setupArgv, { cwd: bundle, env, timeoutMs: 600_000 })
    if (setup.exitCode !== 0) throw new Error(`provider setup failed: ${setup.stderr.trim() || setup.stdout.trim()}`)
    const doctor = await run(doctorArgv, { cwd: bundle, env, timeoutMs: 120_000 })
    if (doctor.exitCode !== 0) throw new Error(`provider doctor failed: ${doctor.stderr.trim() || doctor.stdout.trim()}`)
    return passed('provider setup completed in temporary DSH_HOME', 'declared smoke tool completed successfully')
  } catch (error) {
    return failed(error)
  }
}

/** Verify artifact packaging and optionally a fresh DSH install and real provider smoke call. */
export async function verifyBundle(bundleDirectory: string, options: { install: boolean; runtime: boolean }): Promise<VerificationReport> {
  const bundle = resolve(bundleDirectory)
  const reportPath = join(bundle, 'verification-report.json')
  const existing = JSON.parse(await readFile(reportPath, 'utf8')) as VerificationReport
  const plan = JSON.parse(await readFile(join(bundle, 'provider.json'), 'utf8')) as ProviderPlan
  const temporaryHome = await mkdtemp(join(tmpdir(), 'dsh-forge-verify-'))
  try {
    const artifact = await verifyArtifact(bundle, plan)
    const install = options.install ? await verifyInstall(bundle, temporaryHome) : { status: 'not-run', checks: [] } satisfies VerificationLayer
    let runtime: VerificationLayer = { status: 'not-run', checks: [] }
    if (options.runtime) {
      if (plan.runtime.kind === 'archive-cli' && !options.install) {
        runtime = failed(new Error('archive-cli runtime verification requires --install --runtime so the generated Bundle dependency is present'))
      } else if (options.install && install.status !== 'passed') {
        runtime = failed(new Error('runtime verification requires a successful fresh-profile install'))
      } else {
        runtime = await verifyRuntime(bundle, temporaryHome, options.install)
      }
    }
    const report: VerificationReport = {
      ...existing,
      artifact,
      install,
      runtime,
    }
    await writeFile(reportPath, stableJson(report))
    return report
  } finally {
    await rm(temporaryHome, { recursive: true, force: true })
  }
}

/** Return true only when every requested verification layer passed. */
export function reportPassed(report: VerificationReport, options: { install: boolean; runtime: boolean }): boolean {
  return report.conversion.status === 'passed'
    && report.artifact.status === 'passed'
    && (!options.install || report.install.status === 'passed')
    && (!options.runtime || report.runtime.status === 'passed')
}
