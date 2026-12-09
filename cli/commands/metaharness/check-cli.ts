// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, readdir, realpath, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {assertIntakePath, readIntakeFile} from '../../core/shared/fs-lock.js'
import {providerProcessEnvironment} from '../../core/installer/runtime/provider-process-environment.js'
import {run} from '../../core/shared/process.js'
import {PACKAGE_ROOT} from '../../core/shared/paths.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {parseHarnessFlags} from './cli.js'
import {identifier, object, parseUnambiguousJson} from './manifest.js'
import {assemblePresetBundle, presetBundleDigest} from './preset-bundle.js'
import {runPresetProbe, type PresetProbeEvidence} from './preset-probe.js'
import {runtimePaths} from './runtime.js'
import {loadOptionalSettings} from './settings.js'
import {atomicWrite, harnessDirectory, loadStoredHarness, withHarnessLock} from './store.js'

export const metaharnessCheckHelp = `sagemed-cli check --scope metaharness [--runtime DIR] [--id ID] [--json]
省略 --id 时用固定归档 Skill 跑基础闭环。指定 Preset Harness ID 时试跑当前修订，通过后标记 trial-ready。
失败后按回执修改并复验，单次试跑循环最多五轮。临时 Profile 使用确定性模型响应。
--runtime 省略时使用 metaharness setup 配置的运行时目录。
`

const maxTrials = 5
type RuntimePaths = Awaited<ReturnType<typeof runtimePaths>>
type TrialStatus = 'running' | 'failed' | 'budget-exhausted' | 'trial-ready'
type TrialStage = 'assemble' | 'install' | 'agent' | 'revision'
interface TrialEnvironment {dshVersion: string; nodeVersion: string; platform: string; modelMode: 'deterministic-adapter'}
interface TrialReceipt {
  schemaVersion: 1; kind: 'dsh-med-preset-trial'; harnessId: string
  revision: number; manifestDigest: string; presetId: string; round: number; maxRounds: number
  status: TrialStatus; trialReady: boolean; startedAt: string; finishedAt?: string
  stage: TrialStage; environment: TrialEnvironment; bundleDirectory?: string; bundleDigest?: string
  evidence?: PresetProbeEvidence; error?: string
}

/** Use the published CLI entry points with isolated catalog and Harness storage. */
async function runBaseline(paths: RuntimePaths, workspace: string) {
  const harnessId = 'preset-agent-smoke', presetId = 'med-preset-agent-smoke'
  const instructions = 'Preset smoke instructions: read the bundled Skill without executing its examples.'
  const env = {...providerProcessEnvironment(), DSH_HOME: join(workspace, 'dsh-home'), DSH_TELEMETRY_DISABLED: '1',
    DSH_MED_METAHARNESS_HOME: join(workspace, 'harnesses'), DSH_MED_USER_INVENTORY: join(workspace, 'inventory'),
    DSH_MED_FORMAL_INVENTORY: join(workspace, 'formal-inventory')}
  const cli = resolve(PACKAGE_ROOT, 'dist/bin/sagemed-cli.js')
  const execute = async (args: string[], label: string) => {
    const result = await run([process.execPath, cli, 'metaharness', ...args], {cwd: workspace, env, timeoutMs: 120_000})
    assert.equal(result.exitCode, 0, label + ' failed\n' + (result.stderr || result.stdout).slice(-3800))
    return result.stdout
  }
  await execute(['generate', '--id', harnessId, '--preset', presetId, '--query', instructions,
    '--entry', 'skill:rrmaram2000/matlab-toolbox-skills/matlab-wavelet-toolbox-v2-7ca108ea'], 'Generate Harness')
  const bundle = JSON.parse(await execute(['assemble', '--id', harnessId], 'Export Preset Bundle')) as Awaited<ReturnType<typeof assemblePresetBundle>>
  assert(bundle.status === 'exported' && bundle.runtimeVerified === false && bundle.presetId === presetId
    && bundle.bundleDirectory === join(env.DSH_MED_METAHARNESS_HOME, harnessId, 'preset-bundles', 'v1'), 'invalid baseline export receipt')
  const evidence = await runPresetProbe(paths, workspace, bundle, instructions)
  assert.equal(evidence.skill, 'matlab-wavelet-toolbox-v2', 'baseline did not exercise the archived Skill')
  return {status: 'passed', ...evidence}
}

function readPriorTrial(bytes: Buffer, id: string): TrialReceipt {
  const previous = object(parseUnambiguousJson(bytes.toString('utf8')))
  assert(previous.kind === 'dsh-med-preset-trial' && previous.schemaVersion === 1 && previous.harnessId === id
    && typeof previous.round === 'number' && Number.isSafeInteger(previous.round) && previous.round >= 1 && previous.round <= maxTrials
    && ['running', 'failed', 'budget-exhausted', 'trial-ready'].includes(String(previous.status)), 'invalid Preset trial receipt')
  return previous as unknown as TrialReceipt
}

/** Count attempts under a Harness lock and publish readiness only for the revision that actually ran. */
async function runHarnessTrial(paths: RuntimePaths, workspace: string, id: string, environment: TrialEnvironment) {
  await loadStoredHarness(id)
  const directory = harnessDirectory(id)
  return withHarnessLock(join(directory, '.trial.lock'), async assertTrialOwned => {
    const harness = await loadStoredHarness(id)
    assert(harness.launch.mode === 'in-process' && harness.dsh.preset, 'Preset trial requires a Harness declared with --preset; use metaharness run for subprocess Harnesses')
    const trials = join(directory, 'trials')
    await assertIntakePath(trials)
    await mkdir(trials, {recursive: true})
    const receipts = (await readdir(trials)).filter(name => /^\d{8}\.json$/.test(name)).sort()
    const previousFile = receipts.at(-1)
    const previousPath = previousFile ? join(trials, previousFile) : undefined
    const previous = previousPath ? readPriorTrial((await readIntakeFile(previousPath, false, 128 * 1024))!, id) : undefined
    if (previous?.status === 'running' && previousPath) {
      previous.status = previous.round === maxTrials ? 'budget-exhausted' : 'failed'
      previous.finishedAt = new Date().toISOString()
      previous.error = 'Preset trial was interrupted before a verdict'
      await atomicWrite(previousPath, JSON.stringify(previous, null, 2) + '\n', assertTrialOwned)
    }
    const round = previous && previous.status !== 'trial-ready' ? previous.round + 1 : 1
    if (previous && round > maxTrials) return {...previous, status: 'budget-exhausted' as const, trialReady: false, report: previousPath}
    const number = Number(previousFile?.slice(0, -5) ?? '0') + 1
    assert(number <= 99999999, 'Preset trial receipt limit reached')
    const report = join(trials, String(number).padStart(8, '0') + '.json')
    const attempt: TrialReceipt = {
      schemaVersion: 1, kind: 'dsh-med-preset-trial', harnessId: id, revision: harness.revision,
      manifestDigest: snapshotDigest(harness), presetId: harness.dsh.preset, round, maxRounds: maxTrials,
      status: 'running', trialReady: false, startedAt: new Date().toISOString(), stage: 'assemble', environment,
    }
    const save = (receipt: TrialReceipt, beforeCommit = assertTrialOwned) => atomicWrite(report, JSON.stringify(receipt, null, 2) + '\n', beforeCommit)
    await save(attempt)
    let stage: TrialStage = 'assemble'
    let artifact: {bundleDigest: string; bundleDirectory: string} | undefined
    let completed: TrialReceipt
    try {
      const bundle = await assemblePresetBundle(harness)
      artifact = {bundleDigest: bundle.bundleDigest, bundleDirectory: bundle.bundleDirectory}
      const evidence = await runPresetProbe(paths, workspace, bundle, harness.task.instructions, step => {stage = step})
      stage = 'revision'
      completed = await withHarnessLock(join(directory, '.write.lock'), async assertWriteOwned => {
        assert(snapshotDigest(await loadStoredHarness(id)) === attempt.manifestDigest, 'Harness revision changed during trial; check the current revision')
        assert(await presetBundleDigest(bundle.bundleDirectory) === bundle.bundleDigest, 'Preset Bundle changed during trial')
        const ready: TrialReceipt = {...attempt, stage: 'agent', ...artifact, status: 'trial-ready', trialReady: true,
          finishedAt: new Date().toISOString(), evidence}
        await save(ready, async () => {await assertTrialOwned(); await assertWriteOwned()})
        return ready
      }, 15_000)
    } catch (error) {
      completed = {...attempt, stage, ...artifact, finishedAt: new Date().toISOString(),
        status: round === maxTrials ? 'budget-exhausted' : 'failed',
        error: (error instanceof Error ? error.message : String(error)).slice(0, 4000)}
      await save(completed)
    }
    return {...completed, report}
  }, 15_000)
}

export async function metaharnessCheckCommand(args: string[]) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {process.stdout.write(metaharnessCheckHelp); return}
  const flags = parseHarnessFlags(args, ['id', 'runtime'])
  const runtime = flags.optional('runtime') ?? (await loadOptionalSettings())?.runtime
  assert(runtime, 'DSH runtime required; pass --runtime DIR or use the runtime configured by metaharness setup')
  const paths = await runtimePaths({runtime: resolve(runtime)})
  const id = flags.optional('id')
  const {version} = JSON.parse(await readFile(join(paths.modules, '@deepseek-ai', 'dsh', 'package.json'), 'utf8'))
  const environment: TrialEnvironment = {
    dshVersion: version, nodeVersion: process.version, platform: `${process.platform}/${process.arch}`, modelMode: 'deterministic-adapter',
  }
  const workspace = await mkdtemp(join(await realpath(tmpdir()), 'sagemed-preset-agent-'))
  try {
    const result = id === undefined ? await runBaseline(paths, workspace) : await runHarnessTrial(paths, workspace, identifier(id), environment)
    process.stdout.write(JSON.stringify({scope: 'metaharness', ...environment, ...result}, null, 2) + '\n')
    if (result.status !== 'passed' && result.status !== 'trial-ready') process.exitCode = 2
  } finally {
    await rm(workspace, {recursive: true, force: true})
  }
}
